import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import {
	OTHER_KEY,
	OTHER_SERVER,
	SERVER,
	VECTOR_KEY,
	reportBody,
	sha256,
	sign,
	signedGameserverRequest,
	type GameserverSignOptions,
} from '../../../../fixtures/gameserverSigning';

const T = 1796774400 + 7200;
const REPORT_PATH = '/api/gameserver/report';

type Harness = Awaited<ReturnType<typeof loadHarness>>;

async function loadHarness() {
	const { POST } = await import('@/app/api/gameserver/report/route');
	const { getDb } = await import('../../../../fixtures/dbOperations');
	const { NextRequest } = await import('next/server');
	return { post: POST, getDb, NextRequest };
}

type LinkRow = {
	server: string;
	last_report_ts: number | null;
	last_report_at: number | null;
	last_version: string | null;
	last_counts: string | null;
	report_streak: number;
	clean_streak: number;
	memory_answers: number;
};

describe('POST /api/gameserver/report (handler integration)', () => {
	let h: Harness;

	beforeAll(async () => {
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${OTHER_SERVER}:${OTHER_KEY}`;
		process.env.GAMESERVER_API_SECRET = 'shared-secret-for-tests-0123456789';
		await setupIsolatedDb({ prefix: 'gameserver-report' });
		h = await loadHarness();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function at(seconds: number) {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(seconds * 1000);
	}

	function send(body: string | Buffer, options: GameserverSignOptions = {}) {
		return h.post(signedGameserverRequest(h.NextRequest, 'POST', REPORT_PATH, body, options));
	}

	function row(server = SERVER): LinkRow | undefined {
		return h.getDb().prepare('SELECT * FROM gameserver_links WHERE server = ?').get(server) as LinkRow | undefined;
	}

	it('accepts a report with 204 and no body, and stores it for its server', async () => {
		at(T);
		const res = await send(reportBody({ version: 'v2.10.3', fromMemory: 4, failures: { connect: 1, timeout: 2, status: 3, invalid: 4, refused: 5, capped: 6 } }));
		expect(res.status).toBe(204);
		expect(await res.text()).toBe('');
		expect(res.headers.get('cache-control')).toBe('private, no-store');

		const stored = row();
		expect(stored).toMatchObject({
			last_report_ts: T,
			last_report_at: T,
			last_version: 'v2.10.3',
			report_streak: 1,
			clean_streak: 0,
			memory_answers: 4,
		});
		expect(JSON.parse(stored?.last_counts ?? '')).toEqual({
			fromMemory: 4,
			unavailable: 0,
			localRefused: 0,
			failures: { connect: 1, timeout: 2, status: 3, invalid: 4, refused: 5, capped: 6 },
		});
	});

	it('answers 413 when Content-Length is missing or over 1024, or the body is longer than it', async () => {
		at(T + 1000);
		expect((await send(reportBody(), { contentLength: null })).status).toBe(413);

		const padded = `{${' '.repeat(1025 - reportBody().length)}${reportBody().slice(1)}`;
		expect(Buffer.byteLength(padded)).toBe(1025);
		expect((await send(padded)).status).toBe(413);
		expect((await send(reportBody(), { contentLength: '1025' })).status).toBe(413);
		expect((await send(reportBody(), { contentLength: '-1' })).status).toBe(413);

		const long = Buffer.from(reportBody() + ' '.repeat(2000));
		expect((await send(long, { contentLength: '100' })).status).toBe(413);

		const atLimit = `{${' '.repeat(1024 - reportBody().length)}${reportBody().slice(1)}`;
		expect((await send(atLimit)).status).toBe(204);
	});

	it('answers 400 when the body does not match its signed hash', async () => {
		at(T + 2000);
		const body = reportBody();
		const otherHash = sha256(reportBody({ fromMemory: 1 }));
		const res = await send(body, {
			contentSha256: otherHash,
			signature: sign(VECTOR_KEY, SERVER, 'POST', REPORT_PATH, String(T + 2000), otherHash),
		});
		expect(res.status).toBe(400);
		expect(row()?.last_report_ts).not.toBe(T + 2000);
	});

	it.each([
		['not JSON', '{"version":'],
		['an array', '[]'],
		['null', 'null'],
		['an extra field', reportBody({ extra: 1 })],
		['an extra failure kind', reportBody({ failures: { connect: 0, timeout: 0, status: 0, invalid: 0, refused: 0, capped: 0, other: 0 } })],
		['a missing failure kind', reportBody({ failures: { connect: 0, timeout: 0, status: 0, invalid: 0, refused: 0 } })],
		['a missing count', JSON.stringify({ version: 'v1.0.0', fromMemory: 0, unavailable: 0, failures: { connect: 0, timeout: 0, status: 0, invalid: 0, refused: 0, capped: 0 } })],
		['a negative count', reportBody({ fromMemory: -1 })],
		['a fractional count', reportBody({ unavailable: 1.5 })],
		['a count sent as text', reportBody({ localRefused: '1' })],
		['a version without the v', reportBody({ version: '1.2.3' })],
		['a two-part version', reportBody({ version: 'v1.2' })],
		['a version with a suffix', reportBody({ version: 'v1.2.3-beta' })],
	])('answers 400 for %s', async (_label, body) => {
		at(T + 3000);
		const res = await send(body);
		expect(res.status).toBe(400);
		expect(row()?.last_report_ts).not.toBe(T + 3000);
	});

	it('answers 401 to an unsigned or wrongly signed report', async () => {
		at(T + 4000);
		const unsigned = await h.post(
			new h.NextRequest(`http://localhost${REPORT_PATH}?secret=${process.env.GAMESERVER_API_SECRET}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'content-length': String(reportBody().length) },
				body: reportBody(),
			})
		);
		expect(unsigned.status).toBe(401);
		expect(await unsigned.text()).toBe('{"error":"unauthorized"}');

		const wrong = await send(reportBody(), { key: OTHER_KEY });
		expect(wrong.status).toBe(401);
		expect(await wrong.text()).toBe('{"error":"unauthorized"}');

		const oversized = 'x'.repeat(2000);
		for (const options of [{ key: OTHER_KEY }, { server: 'server-9' }]) {
			const res = await send(oversized, options);
			expect(res.status).toBe(401);
			expect(await res.text()).toBe('{"error":"unauthorized"}');
		}
	});

	it('answers 409 when the timestamp is not later than the last accepted one', async () => {
		at(T + 5000);
		expect((await send(reportBody())).status).toBe(204);
		const before = row();

		at(T + 5020);
		expect((await send(reportBody({ fromMemory: 9 }), { timestamp: T + 5000 })).status).toBe(409);
		expect((await send(reportBody({ fromMemory: 9 }), { timestamp: T + 4990 })).status).toBe(409);
		expect(row()).toEqual(before);

		expect((await send(reportBody(), { timestamp: T + 5001 })).status).toBe(204);
	});

	it('answers 429 within 10 seconds of the last accepted report, without writing anything', async () => {
		at(T + 6000);
		expect((await send(reportBody())).status).toBe(204);
		const before = row();

		at(T + 6009);
		const res = await send(reportBody({ fromMemory: 7 }));
		expect(res.status).toBe(429);
		expect(row()).toEqual(before);

		at(T + 6010);
		expect((await send(reportBody({ fromMemory: 7 }))).status).toBe(204);
		expect(row()?.memory_answers).toBe((before?.memory_answers ?? 0) + 7);
	});

	it('keeps each server apart', async () => {
		at(T + 7000);
		expect((await send(reportBody())).status).toBe(204);
		expect((await send(reportBody({ fromMemory: 2 }), { server: OTHER_SERVER, key: OTHER_KEY })).status).toBe(204);
		expect(row(OTHER_SERVER)).toMatchObject({ last_report_ts: T + 7000, memory_answers: 2, clean_streak: 0 });
	});

	it('counts reports in a row toward recovery, and starts again after a gap', async () => {
		at(T + 8000);
		expect((await send(reportBody())).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 1 });
		at(T + 8030);
		expect((await send(reportBody())).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 2 });
		at(T + 8060);
		expect((await send(reportBody({ fromMemory: 1 }))).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 3, clean_streak: 0 });
		at(T + 8090);
		expect((await send(reportBody())).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 4, clean_streak: 1 });
		at(T + 8180);
		expect((await send(reportBody())).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 1, clean_streak: 1 });
		at(T + 8210);
		expect((await send(reportBody())).status).toBe(204);
		expect(row()).toMatchObject({ report_streak: 2, clean_streak: 2 });
	});
});
