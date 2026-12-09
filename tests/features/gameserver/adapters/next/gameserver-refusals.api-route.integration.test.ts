import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import {
	OTHER_KEY,
	OTHER_SERVER,
	SERVER,
	VECTOR_KEY,
	signedGameserverRequest,
	type GameserverSignOptions,
} from '../../../../fixtures/gameserverSigning';

const T = 1796774400 + 10_800;
const PROBE = '/api/gameserver/player';

type Harness = Awaited<ReturnType<typeof loadHarness>>;

async function loadHarness() {
	const { GET } = await import('@/app/api/gameserver/player/route');
	const { runGameserverLinkCheck } = await import('@/features/gameserver/adapters/next/linkCheck');
	const { getDb } = await import('../../../../fixtures/dbOperations');
	const { NextRequest } = await import('next/server');
	return { getPlayer: GET, runGameserverLinkCheck, getDb, NextRequest };
}

type Refusals = { refused_bad_signature: number; refused_clock_skew: number; refused_last_at: number | null };

describe('refused signatures are counted per configured server (handler integration)', () => {
	let h: Harness;

	beforeAll(async () => {
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${OTHER_SERVER}:${OTHER_KEY}`;
		process.env.GAMESERVER_API_SECRET = '';
		process.env.ALERT_DISCORD_WEBHOOK_URL = '';
		await setupIsolatedDb({ prefix: 'gameserver-refusals' });
		h = await loadHarness();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function refusedAt(seconds: number, options: GameserverSignOptions) {
		if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(seconds * 1000);
		const res = await h.getPlayer(signedGameserverRequest(h.NextRequest, 'GET', PROBE, undefined, options));
		expect(res.status).toBe(401);
	}

	const badSignature = (server = SERVER): GameserverSignOptions => ({ server, signature: 'd'.repeat(64) });
	const clockSkew = (seconds: number): GameserverSignOptions => ({ timestamp: seconds - 301 });

	function counts(server: string): Refusals | undefined {
		return h
			.getDb()
			.prepare('SELECT refused_bad_signature, refused_clock_skew, refused_last_at FROM gameserver_links WHERE server = ?')
			.get(server) as Refusals | undefined;
	}

	it('writes the first refusal at once, then at most once a minute', async () => {
		await refusedAt(T, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: T });

		await refusedAt(T + 10, clockSkew(T + 10));
		await refusedAt(T + 20, badSignature(OTHER_SERVER));
		await refusedAt(T + 59, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: T });
		expect(counts(OTHER_SERVER)).toBeUndefined();

		await refusedAt(T + 60, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 3, refused_clock_skew: 1, refused_last_at: T + 60 });
		expect(counts(OTHER_SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: T + 20 });
	});

	it('counts the clock only when the signature matches', async () => {
		await refusedAt(T + 120, { ...clockSkew(T + 120), signature: 'd'.repeat(64) });
		await refusedAt(T + 125, { ...clockSkew(T + 125), key: OTHER_KEY });
		await refusedAt(T + 130, { timestamp: T + 130 + 301 });
		await refusedAt(T + 180, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 6, refused_clock_skew: 2, refused_last_at: T + 180 });
	});

	it('never records an unknown name or a malformed request', async () => {
		await refusedAt(T + 200, badSignature('server-9'));
		await refusedAt(T + 210, { server: 'server-9', timestamp: T + 210 - 400 });
		await refusedAt(T + 220, { signature: 'D'.repeat(64) });
		await refusedAt(T + 230, { omit: ['x-ll-content-sha256'] });
		await refusedAt(T + 300, badSignature());

		expect(counts('server-9')).toBeUndefined();
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 7, refused_clock_skew: 2, refused_last_at: T + 300 });
	});

	it('writes what is pending at the start of the link check, stamped with when it happened', async () => {
		await refusedAt(T + 330, badSignature());
		expect(counts(SERVER)?.refused_bad_signature).toBe(7);

		vi.setSystemTime((T + 340) * 1000);
		await h.runGameserverLinkCheck();
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 8, refused_clock_skew: 2, refused_last_at: T + 330 });

		await refusedAt(T + 350, badSignature());
		expect(counts(SERVER)?.refused_bad_signature).toBe(8);

		vi.setSystemTime((T + 355) * 1000);
		await h.runGameserverLinkCheck();
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 9, refused_clock_skew: 2, refused_last_at: T + 350 });
	});
});
