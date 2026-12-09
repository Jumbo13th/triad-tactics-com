import { describe, expect, it } from 'vitest';
import type { CanonicalSlotting } from '@/features/games/domain/slotting';
import {
	adoptSlottingUpdate,
	isSlottingDraftEdited,
	isSlottingDraftOutdated,
	slottingDraftFor
} from '@/features/games/ui/slottingDraft';

function slotting(sideName: string): CanonicalSlotting {
	return {
		sides: [{ id: 'a', name: sideName, color: '#ff0000', squads: [] }]
	} as unknown as CanonicalSlotting;
}

function mission(episodes: Array<{ episodeNumber: number; name: string; revision: number }>) {
	return {
		slotting: slotting('mission'),
		slottingRevision: 100,
		episodeSlottings: episodes.map((e) => ({ episodeNumber: e.episodeNumber, slotting: slotting(e.name), slottingRevision: e.revision }))
	};
}

describe('slotting draft', () => {
	it('loads the text and revision of the chosen episode', () => {
		const draft = slottingDraftFor(mission([{ episodeNumber: 1, name: 'one', revision: 3 }, { episodeNumber: 2, name: 'two', revision: 7 }]), 2);
		expect(draft.episodeNumber).toBe(2);
		expect(draft.loadedRevision).toBe(7);
		expect(JSON.parse(draft.text).sides[0].name).toBe('two');
		expect(isSlottingDraftEdited(draft)).toBe(false);
	});

	it('falls back to the mission slotting for an episode without its own row', () => {
		const draft = slottingDraftFor(mission([]), 1);
		expect(draft.loadedRevision).toBe(100);
		expect(JSON.parse(draft.text).sides[0].name).toBe('mission');
	});

	it('takes an update into text nobody has edited', () => {
		const loaded = slottingDraftFor(mission([{ episodeNumber: 1, name: 'before', revision: 3 }]), 1);
		const updated = mission([{ episodeNumber: 1, name: 'after', revision: 4 }]);

		const next = adoptSlottingUpdate(loaded, updated, 1);

		expect(next.loadedRevision).toBe(4);
		expect(JSON.parse(next.text).sides[0].name).toBe('after');
		expect(isSlottingDraftOutdated(next, updated)).toBe(false);
	});

	it('leaves edited text and the revision it was loaded at untouched by an update', () => {
		const loaded = slottingDraftFor(mission([{ episodeNumber: 1, name: 'before', revision: 3 }]), 1);
		const edited = { ...loaded, text: loaded.text.replace('before', 'my edit') };
		const updated = mission([{ episodeNumber: 1, name: 'after', revision: 4 }]);

		const next = adoptSlottingUpdate(edited, updated, 1);

		expect(next).toBe(edited);
		expect(next.text).toContain('my edit');
		expect(next.loadedRevision).toBe(3);
		expect(isSlottingDraftOutdated(next, updated)).toBe(true);
	});

	it('is not outdated by an update to another episode', () => {
		const loaded = slottingDraftFor(mission([{ episodeNumber: 1, name: 'one', revision: 3 }, { episodeNumber: 2, name: 'two', revision: 9 }]), 1);
		const updated = mission([{ episodeNumber: 1, name: 'one', revision: 3 }, { episodeNumber: 2, name: 'two changed', revision: 10 }]);
		expect(isSlottingDraftOutdated(loaded, updated)).toBe(false);
	});

	it('loads the episode selected when the update is applied', () => {
		const loaded = slottingDraftFor(mission([{ episodeNumber: 1, name: 'one', revision: 3 }, { episodeNumber: 2, name: 'two', revision: 9 }]), 1);
		const updated = mission([{ episodeNumber: 1, name: 'one', revision: 3 }, { episodeNumber: 2, name: 'two', revision: 9 }]);
		const next = adoptSlottingUpdate(loaded, updated, 2);
		expect(next.episodeNumber).toBe(2);
		expect(next.loadedRevision).toBe(9);
	});
});
