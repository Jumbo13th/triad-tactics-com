import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createSlottingReloadScheduler,
	episodeRevisions,
	hasOlderEpisode,
	isStaleReloadAnswer,
	parseSlottingUpdate,
	SLOTTING_RELOAD_COOLDOWN_MS,
	SLOTTING_RELOAD_MAX_DELAY_MS,
	SLOTTING_RELOAD_MIN_DELAY_MS,
	SLOTTING_RELOAD_TIMEOUT_MS
} from '@/features/games/ui/slottingUpdateSchedule';

type HarnessOptions = {
	known?: Array<[number, number]>;
	reloadMs?: number;
	random?: () => number;
	visible?: boolean;
	failReloads?: boolean;
};

// The server holds the real revisions; a reload copies what the server had when the reload started.
function createHarness(options: HarnessOptions = {}) {
	const server = new Map<number, number>(options.known ?? [[1, 1]]);
	const page = new Map<number, number>(server);
	const reloadStarts: number[] = [];
	const reloadEnds: number[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	let visible = options.visible ?? true;

	const scheduler = createSlottingReloadScheduler({
		knownRevisions: () => page,
		isVisible: () => visible,
		random: options.random ?? (() => 0),
		reload: async () => {
			reloadStarts.push(Date.now());
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			const snapshot = new Map(server);
			await new Promise((resolve) => setTimeout(resolve, options.reloadMs ?? 200));
			inFlight -= 1;
			reloadEnds.push(Date.now());
			if (options.failReloads) throw new Error('reload failed');
			page.clear();
			for (const [episodeNumber, revision] of snapshot) page.set(episodeNumber, revision);
		}
	});

	return {
		scheduler,
		server,
		page,
		reloadStarts,
		reloadEnds,
		maxInFlight: () => maxInFlight,
		setVisible(next: boolean) {
			visible = next;
			scheduler.visibilityChanged();
		},
		// A slotting change on the server, announced to the page.
		change(episodeNumber: number) {
			const revision = (server.get(episodeNumber) ?? 0) + 1;
			server.set(episodeNumber, revision);
			scheduler.notify({ episodeNumber, slottingRevision: revision });
		}
	};
}

describe('slotting reload scheduler', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('groups a burst of updates into one reload, started at the shortest spread after the first', async () => {
		const h = createHarness({ random: () => 0 });
		const start = Date.now();
		for (let i = 0; i < 20; i++) {
			h.change(1);
			await vi.advanceTimersByTimeAsync(20);
		}
		await vi.advanceTimersByTimeAsync(10_000);

		expect(h.reloadStarts).toEqual([start + SLOTTING_RELOAD_MIN_DELAY_MS]);
		expect(h.page.get(1)).toBe(h.server.get(1));
	});

	it('starts the reload at the longest spread when the random draw is at its top', async () => {
		const h = createHarness({ random: () => 1 });
		const start = Date.now();
		h.change(1);
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_MAX_DELAY_MS - 1);
		expect(h.reloadStarts).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(h.reloadStarts).toEqual([start + SLOTTING_RELOAD_MAX_DELAY_MS]);
	});

	it('ignores updates the page already shows', async () => {
		const h = createHarness({ known: [[1, 5]] });
		h.scheduler.notify({ episodeNumber: 1, slottingRevision: 5 });
		h.scheduler.notify({ episodeNumber: 1, slottingRevision: 3 });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);
	});

	it('compares revisions per episode, not against another episode', async () => {
		const h = createHarness({ known: [[1, 10], [2, 3]] });
		h.scheduler.notify({ episodeNumber: 1, slottingRevision: 4 });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);

		h.change(2);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(1);
		expect(h.page.get(2)).toBe(4);
	});

	it('counts an update for an episode the page does not know as unseen, without reloading forever', async () => {
		const h = createHarness({ known: [[1, 1]] });
		// e.g. the announcement of an episode that was deleted again: the server never has it.
		h.scheduler.notify({ episodeNumber: 3, slottingRevision: 1 });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.reloadStarts).toHaveLength(1);
	});

	it('never starts a reload sooner than the cooldown after the previous one finished', async () => {
		const h = createHarness({ reloadMs: 1_000 });
		h.change(1);
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_MIN_DELAY_MS + 1_000);
		expect(h.reloadEnds).toHaveLength(1);

		h.change(1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(h.reloadStarts).toHaveLength(2);
		expect(h.reloadStarts[1] - h.reloadEnds[0]).toBe(SLOTTING_RELOAD_COOLDOWN_MS);
	});

	it('keeps one reload in flight and follows up on updates that arrived during it', async () => {
		const h = createHarness({ reloadMs: 2_000 });
		const start = Date.now();
		h.change(1);
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_MIN_DELAY_MS + 500);
		h.change(1);
		h.change(2);
		await vi.advanceTimersByTimeAsync(30_000);

		expect(h.maxInFlight()).toBe(1);
		expect(h.reloadStarts).toEqual([
			start + SLOTTING_RELOAD_MIN_DELAY_MS,
			start + SLOTTING_RELOAD_MIN_DELAY_MS + 2_000 + SLOTTING_RELOAD_COOLDOWN_MS
		]);
		expect([...h.page]).toEqual([...h.server]);
	});

	it('re-checks when the timer fires and skips the reload if the page caught up meanwhile', async () => {
		const h = createHarness({ random: () => 1 });
		h.change(1);
		await vi.advanceTimersByTimeAsync(1_000);
		h.page.set(1, h.server.get(1)!);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);
	});

	it('does not reload a hidden tab and reloads once when it is shown again', async () => {
		const h = createHarness({ visible: false });
		for (let i = 0; i < 10; i++) {
			h.change(1);
			await vi.advanceTimersByTimeAsync(2_000);
		}
		expect(h.reloadStarts).toHaveLength(0);

		const shownAt = Date.now();
		h.setVisible(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(1);
		expect(h.reloadStarts[0] - shownAt).toBeLessThanOrEqual(SLOTTING_RELOAD_MAX_DELAY_MS);
		expect(h.page.get(1)).toBe(h.server.get(1));
	});

	it('does not reload when a tab is shown without updates having arrived', async () => {
		const h = createHarness({ visible: false });
		h.setVisible(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);
	});

	it('holds a timer that fires while hidden until the tab is shown', async () => {
		const h = createHarness({ random: () => 1 });
		h.change(1);
		h.setVisible(false);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);

		h.setVisible(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(1);
	});

	it('shows the final state within 10 s of the last update of a sustained rush', async () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed / 2_147_483_647;
		};
		const h = createHarness({ random, reloadMs: 1_500 });
		const rushMs = 60_000;
		let updates = 0;
		for (let elapsed = 0; elapsed < rushMs; elapsed += 100) {
			h.change(updates % 3 === 0 ? 2 : 1);
			updates += 1;
			await vi.advanceTimersByTimeAsync(100);
		}
		const lastUpdateAt = Date.now() - 100;

		await vi.advanceTimersByTimeAsync(10_000 - 100);
		expect([...h.page]).toEqual([...h.server]);
		expect(h.reloadEnds[h.reloadEnds.length - 1]).toBeLessThanOrEqual(lastUpdateAt + 10_000);
		// One reload per cooldown window at most, against 600 announced updates.
		expect(h.reloadStarts.length).toBeLessThanOrEqual(Math.ceil(rushMs / (SLOTTING_RELOAD_COOLDOWN_MS + 1_500)) + 1);
		expect(h.maxInFlight()).toBe(1);
	});

	it('lets a later update reload again after a failed reload', async () => {
		const h = createHarness({ failReloads: true });
		h.change(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(1);

		h.change(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(2);
	});

	it('stops after dispose', async () => {
		const h = createHarness();
		h.change(1);
		h.scheduler.dispose();
		h.change(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.reloadStarts).toHaveLength(0);
	});

	it('stops waiting for a reload that never settles and keeps live updates going', async () => {
		const page = new Map([[1, 1]]);
		const starts: number[] = [];
		const scheduler = createSlottingReloadScheduler({
			knownRevisions: () => page,
			isVisible: () => true,
			random: () => 0,
			reload: () => {
				starts.push(Date.now());
				if (starts.length === 1) return new Promise<void>(() => {});
				page.set(1, 3);
				return Promise.resolve();
			}
		});
		const start = Date.now();

		scheduler.notify({ episodeNumber: 1, slottingRevision: 2 });
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_MIN_DELAY_MS + 1_000);
		scheduler.notify({ episodeNumber: 1, slottingRevision: 3 });
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_TIMEOUT_MS + SLOTTING_RELOAD_COOLDOWN_MS - 1_001);
		expect(starts).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(30_000);
		expect(starts).toEqual([
			start + SLOTTING_RELOAD_MIN_DELAY_MS,
			start + SLOTTING_RELOAD_MIN_DELAY_MS + SLOTTING_RELOAD_TIMEOUT_MS + SLOTTING_RELOAD_COOLDOWN_MS
		]);
		expect(page.get(1)).toBe(3);
		scheduler.dispose();
	});

	it('ignores a given-up reload that settles late, keeping one reload in flight', async () => {
		const page = new Map([[1, 1]]);
		const starts: number[] = [];
		let releaseFirst: () => void = () => {};
		const scheduler = createSlottingReloadScheduler({
			knownRevisions: () => page,
			isVisible: () => true,
			random: () => 0,
			reload: () => {
				starts.push(Date.now());
				if (starts.length === 1) return new Promise<void>((resolve) => (releaseFirst = resolve));
				return new Promise<void>((resolve) => setTimeout(resolve, 8_000));
			}
		});
		const start = Date.now();
		const secondStart = start + SLOTTING_RELOAD_MIN_DELAY_MS + SLOTTING_RELOAD_TIMEOUT_MS + SLOTTING_RELOAD_COOLDOWN_MS;

		scheduler.notify({ episodeNumber: 1, slottingRevision: 2 });
		await vi.advanceTimersByTimeAsync(SLOTTING_RELOAD_MIN_DELAY_MS + 100);
		scheduler.notify({ episodeNumber: 1, slottingRevision: 3 });
		await vi.advanceTimersByTimeAsync(secondStart - Date.now() + 500);
		expect(starts).toEqual([start + SLOTTING_RELOAD_MIN_DELAY_MS, secondStart]);

		// The first reload finally settles while the second is still running.
		releaseFirst();
		scheduler.notify({ episodeNumber: 1, slottingRevision: 4 });
		await vi.advanceTimersByTimeAsync(secondStart + 8_000 - Date.now() - 1);
		expect(starts).toHaveLength(2);

		await vi.advanceTimersByTimeAsync(30_000);
		expect(starts).toEqual([start + SLOTTING_RELOAD_MIN_DELAY_MS, secondStart, secondStart + 8_000 + SLOTTING_RELOAD_COOLDOWN_MS]);
		scheduler.dispose();
	});
});

describe('stale reload answers', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('reloads once more after an answer was dropped as stale', async () => {
		const page = new Map([[1, 1]]);
		const starts: number[] = [];
		const scheduler = createSlottingReloadScheduler({
			knownRevisions: () => page,
			isVisible: () => true,
			random: () => 0,
			reload: async () => {
				starts.push(Date.now());
				if (starts.length === 1) return 'stale';
				page.set(1, 2);
			}
		});
		const start = Date.now();

		scheduler.notify({ episodeNumber: 1, slottingRevision: 2 });
		await vi.advanceTimersByTimeAsync(60_000);

		expect(starts).toEqual([start + SLOTTING_RELOAD_MIN_DELAY_MS, start + SLOTTING_RELOAD_MIN_DELAY_MS + SLOTTING_RELOAD_COOLDOWN_MS]);
		expect(page.get(1)).toBe(2);
		scheduler.dispose();
	});
});

describe('older reload answers', () => {
	it('spots an episode older than the one on screen', () => {
		expect(hasOlderEpisode(new Map([[1, 4], [2, 9]]), new Map([[1, 5], [2, 9]]))).toBe(true);
	});

	it('accepts equal or newer revisions', () => {
		expect(hasOlderEpisode(new Map([[1, 5], [2, 10]]), new Map([[1, 5], [2, 9]]))).toBe(false);
	});

	it('does not compare episodes only one side knows', () => {
		expect(hasOlderEpisode(new Map([[1, 5], [3, 1]]), new Map([[1, 5], [2, 9]]))).toBe(false);
	});

	it('drops an older answer only when the page applied data while the reload was in flight', () => {
		const answer = new Map([[1, 4], [2, 9]]);
		const shown = new Map([[1, 5], [2, 9]]);
		expect(isStaleReloadAnswer({ appliedDuringReload: true, answer, shown })).toBe(true);
		expect(isStaleReloadAnswer({ appliedDuringReload: false, answer, shown })).toBe(false);
	});

	it('accepts an episode deleted and added again, whose revision restarted, when nothing raced the reload', () => {
		const answer = new Map([[1, 5], [3, 1]]);
		const shown = new Map([[1, 5], [3, 7]]);
		expect(isStaleReloadAnswer({ appliedDuringReload: false, answer, shown })).toBe(false);
	});

	it('keeps a current answer even when the page applied data meanwhile', () => {
		const answer = new Map([[1, 6], [2, 9]]);
		const shown = new Map([[1, 5], [2, 9]]);
		expect(isStaleReloadAnswer({ appliedDuringReload: true, answer, shown })).toBe(false);
	});
});

describe('slotting update parsing', () => {
	it('reads the episode and revision of a slotting event', () => {
		expect(
			parseSlottingUpdate(
				JSON.stringify({ type: 'slotting_updated', shortCode: 'OP-1', slottingRevision: 7, episodeNumber: 2, timestamp: 'x' })
			)
		).toEqual({ episodeNumber: 2, slottingRevision: 7 });
	});

	it('defaults a missing episode to the first', () => {
		expect(parseSlottingUpdate(JSON.stringify({ type: 'slotting_updated', slottingRevision: 3 }))).toEqual({
			episodeNumber: 1,
			slottingRevision: 3
		});
	});

	it('rejects other events and malformed data', () => {
		expect(parseSlottingUpdate(JSON.stringify({ type: 'other', slottingRevision: 3 }))).toBeNull();
		expect(parseSlottingUpdate(JSON.stringify({ type: 'slotting_updated' }))).toBeNull();
		expect(parseSlottingUpdate('not json')).toBeNull();
		expect(parseSlottingUpdate('null')).toBeNull();
		expect(parseSlottingUpdate(undefined)).toBeNull();
	});
});

describe('episode revisions', () => {
	it('maps each episode to its own revision', () => {
		const revisions = episodeRevisions({
			slottingRevision: 40,
			episodeSlottings: [
				{ episodeNumber: 1, slottingRevision: 12 },
				{ episodeNumber: 2, slottingRevision: 3 }
			]
		});
		expect([...revisions]).toEqual([
			[1, 12],
			[2, 3]
		]);
	});

	it('falls back to the mission revision for episode 1 without episode rows', () => {
		expect([...episodeRevisions({ slottingRevision: 9, episodeSlottings: [] })]).toEqual([[1, 9]]);
	});
});
