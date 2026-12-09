import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApplicationRecord } from '../../../../fixtures/application';
import { getDb } from '../../../../fixtures/dbOperations';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import { createSteamSession } from '../../../../fixtures/steamSession';

const ADMIN_STEAM_ID = '76561198012345678';

async function loadHarness() {
	const { dbOperations } = await import('../../../../fixtures/dbOperations');
	const { GET: getMe } = await import('@/app/api/me/route');
	const { GET: getStatsVisibility } = await import('@/app/api/stats/visibility/route');
	const { GET: getCurrentGame } = await import('@/app/api/games/current/route');
	const { parseMeStatus } = await import('@/features/users/domain/api');
	const { NextRequest } = await import('next/server');
	return { dbOperations, getMe, getStatsVisibility, getCurrentGame, parseMeStatus, NextRequest };
}

type Harness = Awaited<ReturnType<typeof loadHarness>>;

function insertApplication(h: Harness, steamId64: string, callsign: string): number {
	const inserted = h.dbOperations.insertApplication(
		buildTestApplicationRecord({ email: `${callsign}@example.com`, steamid64: steamId64, callsign })
	);
	if (!inserted.success) throw new Error('Expected application insert to succeed');
	return Number(inserted.id);
}

function confirm(h: Harness, steamId64: string, callsign: string, opts: { armaGuid: boolean }) {
	const applicationId = insertApplication(h, steamId64, callsign);
	const confirmed = h.dbOperations.confirmApplication(applicationId, ADMIN_STEAM_ID);
	if (!confirmed.success) throw new Error('Expected confirmation to succeed');
	const user = h.dbOperations.getUserBySteamId64(steamId64);
	if (!user?.id) throw new Error('Expected confirmed user to exist');
	if (opts.armaGuid) h.dbOperations.setArmaGuidByUserId({ userId: user.id, armaGuid: `test-guid-${steamId64}` });
	return user.id;
}

function session(h: Harness, steamId64: string): string {
	return createSteamSession(h.dbOperations, { steamid64: steamId64, redirectPath: '/en' });
}

type AccountState = {
	name: string;
	// Whether the account gate lets this session reach /api/stats/visibility and /api/games/current.
	reachesShellEndpoints: boolean;
	setup: (h: Harness) => string | null;
};

const ACCOUNT_STATES: AccountState[] = [
	{ name: 'signed out', reachesShellEndpoints: true, setup: () => null },
	{
		name: 'rename required',
		reachesShellEndpoints: false,
		setup: (h) => {
			const steamId64 = '76561198000000501';
			confirm(h, steamId64, 'RenameMe', { armaGuid: true });
			h.dbOperations.setUserRenameRequiredBySteamId64({ steamid64: steamId64, requestedBySteamId64: ADMIN_STEAM_ID, reason: 'Policy' });
			return session(h, steamId64);
		}
	},
	{ name: 'application required', reachesShellEndpoints: false, setup: (h) => session(h, '76561198000000502') },
	{
		name: 'awaiting confirmation',
		reachesShellEndpoints: false,
		setup: (h) => {
			insertApplication(h, '76561198000000503', 'Applicant');
			return session(h, '76561198000000503');
		}
	},
	{
		name: 'Arma ID required',
		reachesShellEndpoints: false,
		setup: (h) => {
			confirm(h, '76561198000000504', 'NoGuid', { armaGuid: false });
			return session(h, '76561198000000504');
		}
	},
	{
		name: 'banned',
		reachesShellEndpoints: false,
		setup: (h) => {
			const userId = confirm(h, '76561198000000505', 'Banned', { armaGuid: true });
			getDb()
				.prepare(
					`INSERT INTO sanctions (user_id, type, reason, expires_at, created_by_steamid64, auto_generated)
					 VALUES (?, 'site_ban', 'Test ban', datetime('now', '+7 days'), ?, 0)`
				)
				.run(userId, ADMIN_STEAM_ID);
			return session(h, '76561198000000505');
		}
	},
	{
		name: 'confirmed',
		reachesShellEndpoints: true,
		setup: (h) => {
			confirm(h, '76561198000000506', 'Confirmed', { armaGuid: true });
			return session(h, '76561198000000506');
		}
	},
	{
		name: 'admin',
		reachesShellEndpoints: true,
		setup: (h) => {
			confirm(h, ADMIN_STEAM_ID, 'Admin', { armaGuid: true });
			return session(h, ADMIN_STEAM_ID);
		}
	}
];

function insertPublishedMission() {
	getDb()
		.prepare(
			`INSERT INTO missions (short_code, status, title, description, starts_at, server_name, server_host, server_port, slotting_json)
			 VALUES (?, 'published', ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			'OP-SHELL',
			'Operation Shell',
			JSON.stringify({ en: 'Hold the bridge.', ru: '', uk: '', ar: '' }),
			'2026-12-13T14:45:00.000Z',
			'Triad Server',
			'203.0.113.15',
			2001,
			JSON.stringify({ sides: [] })
		);
}

function setStatsHidden(hidden: boolean) {
	getDb()
		.prepare(`INSERT INTO stats_settings (id, hidden) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET hidden = excluded.hidden`)
		.run(hidden ? 1 : 0);
}

async function readShellAndEndpoints(h: Harness, sid: string | null) {
	const init = sid ? { headers: { cookie: `tt_steam_session=${sid}` } } : undefined;
	const meRes = await h.getMe(new h.NextRequest('http://localhost/api/me', init));
	const visibilityRes = await h.getStatsVisibility(new h.NextRequest('http://localhost/api/stats/visibility', init));
	const currentRes = await h.getCurrentGame(new h.NextRequest('http://localhost/api/games/current', init));

	const meJson: unknown = await meRes.json();
	const visibilityJson = (await visibilityRes.json()) as { success?: boolean; hidden?: boolean };
	const currentJson = (await currentRes.json()) as { success?: boolean; current?: unknown };

	// What the shell used to derive from each endpoint: a refused or failed request showed nothing.
	const endpointStatsVisible = visibilityRes.status === 200 && visibilityJson.success === true && visibilityJson.hidden === false;
	const endpointCurrentGame = currentRes.status === 200 && currentJson.success === true ? (currentJson.current ?? null) : null;

	return { meRes, meJson, parsed: h.parseMeStatus(meJson), endpointStatsVisible, endpointCurrentGame, visibilityRes, currentRes };
}

describe('/api/me shell (integration)', () => {
	beforeAll(async () => {
		await setupIsolatedDb({ prefix: 'triad-tactics-me-shell-test', adminSteamIds: ADMIN_STEAM_ID });
	});

	beforeEach(async () => {
		const { dbOperations } = await import('../../../../fixtures/dbOperations');
		dbOperations.clearAll();
	});

	for (const state of ACCOUNT_STATES) {
		it(`agrees with the stats-visibility and current-game endpoints when ${state.name}`, async () => {
			const h = await loadHarness();
			insertPublishedMission();
			const sid = state.setup(h);

			const r = await readShellAndEndpoints(h, sid);

			expect(r.meRes.status).toBe(200);
			expect(r.parsed).not.toBeNull();
			expect((r.meJson as { shell?: unknown }).shell).toEqual({
				statsVisible: r.endpointStatsVisible,
				currentGame: r.endpointCurrentGame
			});
			expect(r.parsed?.shell).toEqual({ statsVisible: r.endpointStatsVisible, currentGame: r.endpointCurrentGame });

			// Guards against both sides agreeing by accident.
			expect(r.visibilityRes.status === 200).toBe(state.reachesShellEndpoints);
			expect(r.currentRes.status === 200).toBe(state.reachesShellEndpoints);
			if (state.reachesShellEndpoints) {
				expect(r.parsed?.shell.statsVisible).toBe(true);
				expect(r.parsed?.shell.currentGame).toMatchObject({ shortCode: 'OP-SHELL', title: 'Operation Shell' });
			} else {
				expect(r.parsed?.shell).toEqual({ statsVisible: false, currentGame: null });
			}
		});
	}

	it('reports hidden statistics and no current game the same way the endpoints do', async () => {
		const h = await loadHarness();
		setStatsHidden(true);

		for (const sid of [null, ACCOUNT_STATES.find((s) => s.name === 'confirmed')!.setup(h)]) {
			const r = await readShellAndEndpoints(h, sid);
			expect(r.visibilityRes.status).toBe(200);
			expect(r.parsed?.shell).toEqual({ statsVisible: false, currentGame: null });
			expect(r.parsed?.shell).toEqual({ statsVisible: r.endpointStatsVisible, currentGame: r.endpointCurrentGame });
		}
	});

	it('keeps the shell for signed-out visitors through the client parser', async () => {
		const h = await loadHarness();
		const r = await readShellAndEndpoints(h, null);
		expect(r.parsed).toEqual({ connected: false, shell: { statsVisible: true, currentGame: null } });
	});

	it('marks the admin through the access level', async () => {
		const h = await loadHarness();
		const sid = ACCOUNT_STATES.find((s) => s.name === 'admin')!.setup(h);
		const r = await readShellAndEndpoints(h, sid);
		expect(r.parsed?.connected && r.parsed.accessLevel).toBe('admin');
	});

	it('answers with a default field instead of failing when a shell field cannot be read', async () => {
		const h = await loadHarness();
		insertPublishedMission();
		const sid = ACCOUNT_STATES.find((s) => s.name === 'confirmed')!.setup(h);
		const db = getDb();
		db.exec('ALTER TABLE stats_settings RENAME TO stats_settings_unavailable');
		try {
			const r = await readShellAndEndpoints(h, sid);
			expect(r.meRes.status).toBe(200);
			expect(r.parsed?.connected).toBe(true);
			expect(r.parsed?.shell.statsVisible).toBe(false);
			expect(r.parsed?.shell.currentGame).toMatchObject({ shortCode: 'OP-SHELL' });
			expect(r.visibilityRes.status).toBe(500);
		} finally {
			db.exec('ALTER TABLE stats_settings_unavailable RENAME TO stats_settings');
		}
	});
});
