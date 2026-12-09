import type { AdminGameMissionDetail } from '@/features/games/domain/api';

type SlottingSource = Pick<AdminGameMissionDetail, 'slotting' | 'slottingRevision' | 'episodeSlottings'>;

/** The slotting JSON being edited, with the text and revision it was loaded from. */
export type SlottingDraft = { episodeNumber: number; text: string; loadedText: string; loadedRevision: number };

/** `outdated`: the episode moved past the loaded revision. `episodeGone`: the episode was deleted. */
export type SlottingDraftState = 'current' | 'outdated' | 'episodeGone';

export const EMPTY_SLOTTING_DRAFT: SlottingDraft = { episodeNumber: 1, text: '', loadedText: '', loadedRevision: 0 };

function episodeSlottingOf(mission: SlottingSource, episodeNumber: number) {
	const episode = mission.episodeSlottings?.find((e) => e.episodeNumber === episodeNumber);
	return { slotting: episode?.slotting ?? mission.slotting, revision: episode?.slottingRevision ?? mission.slottingRevision };
}

function hasEpisode(mission: SlottingSource, episodeNumber: number): boolean {
	const episodes = mission.episodeSlottings ?? [];
	// Without episode rows the mission's own slotting stands for episode 1.
	return episodes.length === 0 ? episodeNumber === 1 : episodes.some((e) => e.episodeNumber === episodeNumber);
}

export function slottingDraftFor(mission: SlottingSource, episodeNumber: number): SlottingDraft {
	const { slotting, revision } = episodeSlottingOf(mission, episodeNumber);
	const text = JSON.stringify(slotting, null, 2);
	return { episodeNumber, text, loadedText: text, loadedRevision: revision };
}

export function isSlottingDraftEdited(draft: SlottingDraft): boolean {
	return draft.text !== draft.loadedText;
}

// Edited text keeps both its text and the revision it was loaded at, so saving it over a newer
// slotting is still refused by the revision check. A deleted episode's text stays to be copied
// rather than being swapped for another episode's slotting.
export function adoptSlottingUpdate(draft: SlottingDraft, mission: SlottingSource, episodeNumber: number): SlottingDraft {
	if (isSlottingDraftEdited(draft) || !hasEpisode(mission, episodeNumber)) return draft;
	return slottingDraftFor(mission, episodeNumber);
}

export function slottingDraftState(draft: SlottingDraft, mission: SlottingSource): SlottingDraftState {
	if (!hasEpisode(mission, draft.episodeNumber)) return 'episodeGone';
	return draft.loadedRevision === episodeSlottingOf(mission, draft.episodeNumber).revision ? 'current' : 'outdated';
}
