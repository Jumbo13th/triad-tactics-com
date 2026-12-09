import { fieldedSides, type ReplayModel } from '../../domain/replayFormat';

export type Marks = {
	lanes: string[];
	kills: { at: number; lane: number; side: string }[];
	freezes: { from: number; to: number; hard: boolean }[];
	resumes: number[];
	captures: { at: number; side: string; zid: number }[];
};

export const MAX_LANES = 3;

/** Everything the scrubber marks, read once per replay: one kill lane per side that fought. */
export function collectMarks(model: ReplayModel): Marks {
	const lanes = fieldedSides(model)
		.slice(0, MAX_LANES)
		.map((side) => side.key);
	const kills: Marks['kills'] = [];
	const freezes: Marks['freezes'] = [];
	const resumes: number[] = [];
	const captures: Marks['captures'] = [];
	let open: { from: number; hard: boolean } | null = null;
	for (const event of model.events) {
		if (event.type === 'flow') {
			const starts = event.flow === 'freeze' || event.flow === 'hardfreeze';
			const ends = event.flow === 'freeze-end' || event.flow === 'hardfreeze-end';
			if (starts && open === null) open = { from: event.t, hard: event.flow === 'hardfreeze' };
			if (ends && open !== null) {
				freezes.push({ ...open, to: event.t });
				open = null;
			}
		} else if (event.type === 'resume') {
			resumes.push(event.t);
		} else if (event.type === 'capture') {
			captures.push({ at: event.t, side: event.side, zid: event.zid });
		} else if (event.type === 'kill' && event.killer !== null && event.killer !== event.victim) {
			const side = model.entities.get(event.killer)?.side;
			if (!side) continue;
			const lane = lanes.indexOf(side);
			// Sides beyond the last lane share it, each tick still in its own side's colour.
			if (lane >= 0) kills.push({ at: event.t, lane, side });
			else if (lanes.length === MAX_LANES) kills.push({ at: event.t, lane: MAX_LANES - 1, side });
		}
	}
	if (open !== null) freezes.push({ ...open, to: model.duration });
	return { lanes, kills, freezes, resumes, captures };
}
