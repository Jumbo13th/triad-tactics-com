import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import {
	OTHER_KEY,
	OTHER_SERVER,
	SERVER,
	VECTOR_KEY,
	signedGameserverRequest,
	type GameserverSignOptions,
} from '../../../../fixtures/gameserverSigning';

const PROBE = '/api/gameserver/player';

type Harness = Awaited<ReturnType<typeof loadHarness>>;

async function loadHarness() {
	const { GET } = await import('@/app/api/gameserver/player/route');
	const { runGameserverLinkCheck } = await import('@/features/gameserver/adapters/next/linkCheck');
	const { writePendingRefusals } = await import('@/features/gameserver/infra/refusalTally');
	const { getDb } = await import('../../../../fixtures/dbOperations');
	const { NextRequest } = await import('next/server');
	return { getPlayer: GET, runGameserverLinkCheck, writePendingRefusals, getDb, NextRequest };
}

type Refusals = { refused_bad_signature: number; refused_clock_skew: number; refused_last_at: number | null };

// Each test starts its own stretch of time, well past the last write of the one before, so the
// tally's once-a-minute limit never carries over.
let base = 1796774400;

describe('refused signatures are counted per configured server (handler integration)', () => {
	let h: Harness;
	let t: number;

	beforeAll(async () => {
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${OTHER_SERVER}:${OTHER_KEY}`;
		process.env.GAMESERVER_API_SECRET = '';
		process.env.ALERT_DISCORD_WEBHOOK_URL = '';
		await setupIsolatedDb({ prefix: 'gameserver-refusals' });
		h = await loadHarness();
	});

	beforeEach(() => {
		base += 100_000;
		t = base;
		h.writePendingRefusals(t - 1000);
		h.getDb().exec('DELETE FROM gameserver_links; DELETE FROM gameserver_link_alerts; DELETE FROM gameserver_link_checker;');
		vi.useFakeTimers({ toFake: ['Date'] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	async function refusedAt(seconds: number, options: GameserverSignOptions) {
		vi.setSystemTime(seconds * 1000);
		const res = await h.getPlayer(signedGameserverRequest(h.NextRequest, 'GET', PROBE, undefined, options));
		expect(res.status).toBe(401);
	}

	async function linkCheckAt(seconds: number) {
		vi.setSystemTime(seconds * 1000);
		await h.runGameserverLinkCheck();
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
		await refusedAt(t, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: t });

		await refusedAt(t + 10, clockSkew(t + 10));
		await refusedAt(t + 20, badSignature(OTHER_SERVER));
		await refusedAt(t + 59, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: t });
		expect(counts(OTHER_SERVER)).toBeUndefined();

		await refusedAt(t + 60, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 3, refused_clock_skew: 1, refused_last_at: t + 60 });
		expect(counts(OTHER_SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: t + 20 });
	});

	it('counts the clock only when the signature matches', async () => {
		await refusedAt(t, { ...clockSkew(t), signature: 'd'.repeat(64) });
		await refusedAt(t + 5, { ...clockSkew(t + 5), key: OTHER_KEY });
		await refusedAt(t + 10, { timestamp: t + 10 + 301 });
		await refusedAt(t + 60, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 3, refused_clock_skew: 1, refused_last_at: t + 60 });
	});

	it('never records an unknown name or a malformed request', async () => {
		await refusedAt(t, badSignature('server-9'));
		await refusedAt(t + 10, { server: 'server-9', timestamp: t + 10 - 400 });
		await refusedAt(t + 20, { signature: 'D'.repeat(64) });
		await refusedAt(t + 30, { omit: ['x-ll-content-sha256'] });
		await linkCheckAt(t + 40);

		expect(counts('server-9')).toBeUndefined();
		expect(counts(SERVER)).toBeUndefined();
	});

	it('writes what is pending at the start of the link check, stamped with when it happened', async () => {
		await refusedAt(t, badSignature());
		await refusedAt(t + 30, badSignature());
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 1, refused_clock_skew: 0, refused_last_at: t });

		await linkCheckAt(t + 40);
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 2, refused_clock_skew: 0, refused_last_at: t + 30 });

		await refusedAt(t + 50, badSignature());
		expect(counts(SERVER)?.refused_bad_signature).toBe(2);

		await linkCheckAt(t + 55);
		expect(counts(SERVER)).toEqual({ refused_bad_signature: 3, refused_clock_skew: 0, refused_last_at: t + 50 });
	});
});
