import { z } from 'zod';

export type SlottingUpdate = { episodeNumber: number; slottingRevision: number };

/** Slotting revision per episode number, as the page currently shows them. */
export type EpisodeRevisions = ReadonlyMap<number, number>;

export const SLOTTING_RELOAD_MIN_DELAY_MS = 500;
export const SLOTTING_RELOAD_MAX_DELAY_MS = 3_000;
export const SLOTTING_RELOAD_COOLDOWN_MS = 5_000;
export const SLOTTING_RELOAD_TIMEOUT_MS = 15_000;

const slottingUpdateEventSchema = z.object({
	type: z.literal('slotting_updated'),
	slottingRevision: z.number(),
	episodeNumber: z.number().default(1)
});

export function parseSlottingUpdate(data: unknown): SlottingUpdate | null {
	if (typeof data !== 'string') return null;
	let json: unknown;
	try {
		json = JSON.parse(data);
	} catch {
		return null;
	}
	const parsed = slottingUpdateEventSchema.safeParse(json);
	if (!parsed.success) return null;
	return { episodeNumber: parsed.data.episodeNumber, slottingRevision: parsed.data.slottingRevision };
}

export function episodeRevisions(mission: {
	slottingRevision: number;
	episodeSlottings?: ReadonlyArray<{ episodeNumber: number; slottingRevision: number }> | null;
}): EpisodeRevisions {
	const episodes = mission.episodeSlottings ?? [];
	// Without episode rows the server reports episode 1 under the mission's own revision.
	if (episodes.length === 0) return new Map([[1, mission.slottingRevision]]);
	return new Map(episodes.map((episode) => [episode.episodeNumber, episode.slottingRevision]));
}

// Revisions are counted per episode, so a mission-wide number says nothing about another episode.
function isUnseenUpdate(update: SlottingUpdate, known: EpisodeRevisions): boolean {
	const knownRevision = known.get(update.episodeNumber);
	return knownRevision === undefined || update.slottingRevision > knownRevision;
}

/** True when `candidate` holds an older revision than `shown` for an episode both know. */
export function hasOlderEpisode(candidate: EpisodeRevisions, shown: EpisodeRevisions): boolean {
	for (const [episodeNumber, revision] of candidate) {
		const shownRevision = shown.get(episodeNumber);
		if (shownRevision !== undefined && revision < shownRevision) return true;
	}
	return false;
}

// Only data applied while a reload was in flight can be newer than its answer. Comparing revisions
// outside that window would misread an episode deleted and added again, whose revision restarts at 1.
export function isStaleReloadAnswer(input: {
	appliedDuringReload: boolean;
	answer: EpisodeRevisions;
	shown: EpisodeRevisions;
}): boolean {
	return input.appliedDuringReload && hasOlderEpisode(input.answer, input.shown);
}

/** `stale`: the answer was older than the page and was dropped; another reload follows the cooldown. */
export type SlottingReloadOutcome = void | 'stale';

export type SlottingReloadSchedulerOptions = {
	knownRevisions: () => EpisodeRevisions;
	/** Resolves once the reloaded data is on screen. */
	reload: () => Promise<SlottingReloadOutcome>;
	isVisible: () => boolean;
	random?: () => number;
	now?: () => number;
};

export type SlottingReloadScheduler = {
	notify: (update: SlottingUpdate) => void;
	visibilityChanged: () => void;
	dispose: () => void;
};

// A slot rush sends every open page every claim: one reload per burst, spread at random and never
// closer than the cooldown, bounds that load while the page still settles within seconds.
export function createSlottingReloadScheduler(options: SlottingReloadSchedulerOptions): SlottingReloadScheduler {
	const random = options.random ?? Math.random;
	const now = options.now ?? Date.now;
	const pending = new Map<number, number>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let reloadGuard: ReturnType<typeof setTimeout> | null = null;
	let inFlight = false;
	let reloadAgain = false;
	let lastFinishedAt = Number.NEGATIVE_INFINITY;
	let disposed = false;

	const dropSeen = () => {
		const known = options.knownRevisions();
		for (const [episodeNumber, slottingRevision] of pending) {
			if (!isUnseenUpdate({ episodeNumber, slottingRevision }, known)) pending.delete(episodeNumber);
		}
	};

	const schedule = () => {
		if (disposed || timer !== null || inFlight || (pending.size === 0 && !reloadAgain) || !options.isVisible()) return;
		const spread = SLOTTING_RELOAD_MIN_DELAY_MS + random() * (SLOTTING_RELOAD_MAX_DELAY_MS - SLOTTING_RELOAD_MIN_DELAY_MS);
		const delay = Math.max(spread, lastFinishedAt + SLOTTING_RELOAD_COOLDOWN_MS - now());
		timer = setTimeout(fire, delay);
	};

	const fire = () => {
		timer = null;
		if (disposed || inFlight) return;
		// The page may have caught up on its own (an action of the viewer's, a manual refresh).
		dropSeen();
		if ((pending.size === 0 && !reloadAgain) || !options.isVisible()) return;

		// The reload reads everything already announced; only updates arriving while it runs can be missing.
		pending.clear();
		reloadAgain = false;
		inFlight = true;
		let settled = false;
		const settle = (outcome?: SlottingReloadOutcome) => {
			if (settled) return;
			settled = true;
			if (reloadGuard !== null) clearTimeout(reloadGuard);
			reloadGuard = null;
			if (outcome === 'stale') reloadAgain = true;
			inFlight = false;
			lastFinishedAt = now();
			if (!disposed) {
				dropSeen();
				schedule();
			}
		};
		// A reload that never settles (a refresh that fell back to a full navigation) must not stop live updates.
		reloadGuard = setTimeout(() => settle(), SLOTTING_RELOAD_TIMEOUT_MS);
		void (async () => {
			let outcome: SlottingReloadOutcome = undefined;
			try {
				outcome = await options.reload();
			} catch {
				// Not retried on a timer: a failing server would get every open page back every cooldown.
			} finally {
				settle(outcome);
			}
		})();
	};

	return {
		notify(update) {
			if (disposed || !isUnseenUpdate(update, options.knownRevisions())) return;
			const previous = pending.get(update.episodeNumber);
			if (previous === undefined || update.slottingRevision > previous) {
				pending.set(update.episodeNumber, update.slottingRevision);
			}
			schedule();
		},
		visibilityChanged() {
			if (disposed || !options.isVisible()) return;
			dropSeen();
			schedule();
		},
		dispose() {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
			if (reloadGuard !== null) clearTimeout(reloadGuard);
			timer = null;
			reloadGuard = null;
			reloadAgain = false;
			pending.clear();
		}
	};
}
