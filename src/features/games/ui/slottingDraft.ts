import type { AdminGameMissionDetail } from '@/features/games/domain/api';

type SlottingSource = Pick<AdminGameMissionDetail, 'slotting' | 'slottingRevision' | 'episodeSlottings'>;

/** The slotting JSON being edited, with the text and revision it was loaded from. */
export type SlottingDraft = { episodeNumber: number; text: string; loadedText: string; loadedRevision: number };

export const EMPTY_SLOTTING_DRAFT: SlottingDraft = { episodeNumber: 1, text: '', loadedText: '', loadedRevision: 0 };

function episodeSlottingOf(mission: SlottingSource, episodeNumber: number) {
	const episode = mission.episodeSlottings?.find((e) => e.episodeNumber === episodeNumber);
	return { slotting: episode?.slotting ?? mission.slotting, revision: episode?.slottingRevision ?? mission.slottingRevision };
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
// slotting is still refused by the revision check.
export function adoptSlottingUpdate(draft: SlottingDraft, mission: SlottingSource, episodeNumber: number): SlottingDraft {
	return isSlottingDraftEdited(draft) ? draft : slottingDraftFor(mission, episodeNumber);
}

export function isSlottingDraftOutdated(draft: SlottingDraft, mission: SlottingSource): boolean {
	return draft.loadedRevision !== episodeSlottingOf(mission, draft.episodeNumber).revision;
}
