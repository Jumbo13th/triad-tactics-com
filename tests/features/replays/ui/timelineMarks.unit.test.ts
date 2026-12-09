import { describe, expect, it } from 'vitest';
import { addSegment, emptyModel, fieldedSides } from '@/features/replays/domain/replayFormat';
import { collectMarks, MAX_LANES } from '@/features/replays/ui/viewer/timelineMarks';

// The header as the hosts write it: every faction the mods define, the two that fought last.
const HEADER = [
	'LLR 1',
	'H session 20261209-183455-lanes',
	'H segment 1',
	'H mission "Lanes"',
	'H world "Worlds/Kunar/Lanes.ent"',
	'H bounds 0 0 1000 1000',
	'H started 1796842264',
	'H side TF_RF "TF RF" da0807',
	'H side TF_US "TF US" 048de7',
	'H side US "#AR-Faction_US" 048de7',
	'H side FIA "#AR-Faction_FIA" 007014',
	'H side CIV "#AR-Faction_CIV" 64289f',
	'H side USSR "#AR-Faction_USSR" da0807',
	'H side Mujahideen "#TTA-Faction_Mujahideen" 007014',
	'H end',
	'U 1796842264 0',
];

function model(lines: string[]) {
	const m = emptyModel();
	addSegment(m, [...HEADER, ...lines, ''].join('\n'));
	return m;
}

const TWO_SIDES = [
	'E 1 man USSR - Character_USSR_Rifleman "#AR-Role_Rifleman"',
	'E 2 man USSR - Character_USSR_Rifleman "#AR-Role_Rifleman"',
	'E 3 man Mujahideen - Character_Muj_Rifleman "#AR-Role_Rifleman"',
	'E 4 man Mujahideen - Character_Muj_Rifleman "#AR-Role_Rifleman"',
	'T 100',
	'K 3 1 enemy kinetic - 50',
	'T 200',
	'K 2 4 enemy kinetic - 80',
	'T 300',
	'K 4 4 none kinetic - 0',
];

describe('fieldedSides', () => {
	it('keeps only the sides that had soldiers, in the recording order', () => {
		expect(fieldedSides(model(TWO_SIDES)).map((side) => side.key)).toEqual(['USSR', 'Mujahideen']);
	});
});

describe('collectMarks', () => {
	it('gives the kill lanes to the sides that fought, not the first sides listed', () => {
		const marks = collectMarks(model(TWO_SIDES));
		expect(marks.lanes).toEqual(['USSR', 'Mujahideen']);
		expect(marks.kills).toEqual([
			{ at: 100, lane: 0, side: 'USSR' },
			{ at: 200, lane: 1, side: 'Mujahideen' },
		]);
	});

	it('puts a fourth side in the last lane under its own colour', () => {
		const marks = collectMarks(
			model([
				'E 1 man US - Character_US_Rifleman "#AR-Role_Rifleman"',
				'E 2 man FIA - Character_FIA_Rifleman "#AR-Role_Rifleman"',
				'E 3 man USSR - Character_USSR_Rifleman "#AR-Role_Rifleman"',
				'E 4 man Mujahideen - Character_Muj_Rifleman "#AR-Role_Rifleman"',
				'T 100',
				'K 1 4 enemy kinetic - 50',
			])
		);
		expect(marks.lanes).toEqual(['US', 'FIA', 'USSR']);
		expect(marks.kills).toEqual([{ at: 100, lane: MAX_LANES - 1, side: 'Mujahideen' }]);
	});
});
