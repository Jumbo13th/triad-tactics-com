import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import { buildTestApplicationRecord } from '../../../../fixtures/application';
import {
	EMPTY_SHA256,
	OTHER_KEY,
	OTHER_SERVER,
	SERVER,
	V2_BODY,
	VECTORS,
	VECTOR_KEY,
	reportBody,
	sign,
	signedGameserverRequest,
	type GameserverSignOptions,
} from '../../../../fixtures/gameserverSigning';

vi.mock('@/platform/crypto/requestSigning', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/platform/crypto/requestSigning')>();
	return { ...actual, hmacSha256Hex: vi.fn(actual.hmacSha256Hex) };
});

const ADMIN_STEAM_ID = '76561198012345678';
const USER_STEAM_ID = '76561198000000310';
const VALID_GUID = 'a1b2c3d4-5678-9abc-def0-1234567890ab';
const SHARED_SECRET = 'shared-secret-for-tests-0123456789';
const NOW = 1796774400 + 3600;

type Harness = Awaited<ReturnType<typeof loadHarness>>;

async function loadHarness() {
	const { dbOperations } = await import('../../../../fixtures/dbOperations');
	const { GET: getPlayer } = await import('@/app/api/gameserver/player/route');
	const { GET: getUnits } = await import('@/app/api/gameserver/units/route');
	const { GET: getSeason } = await import('@/app/api/gameserver/season/route');
	const { POST: postReport } = await import('@/app/api/gameserver/report/route');
	const { NextRequest } = await import('next/server');
	const { logger } = await import('@/platform/logger');
	const signing = await import('@/platform/crypto/requestSigning');
	return { dbOperations, getPlayer, getUnits, getSeason, postReport, NextRequest, logger, signing };
}

function playerPath(armaId = VALID_GUID) {
	return `/api/gameserver/player?arma_id=${armaId}`;
}

function signedGet(h: Harness, path: string, options: GameserverSignOptions = {}) {
	return signedGameserverRequest(h.NextRequest, 'GET', path, undefined, options);
}

function signedPost(h: Harness, path: string, body: string, options: GameserverSignOptions = {}) {
	return signedGameserverRequest(h.NextRequest, 'POST', path, body, options);
}

async function expectUnauthorized(response: Response) {
	expect(response.status).toBe(401);
	expect(response.headers.get('content-type')).toContain('application/json');
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	const text = await response.text();
	expect(text).toBe('{"error":"unauthorized"}');
	expect(text).not.toContain(SERVER);
}

function captureRequestEnd(h: Harness) {
	const lines: { bindings: Record<string, unknown>; fields: Record<string, unknown>; msg: string }[] = [];
	vi.spyOn(h.logger, 'child').mockImplementation(((bindings: Record<string, unknown>) => {
		const record = (fieldsOrMsg: unknown, msg?: string) => {
			if (typeof fieldsOrMsg === 'string') lines.push({ bindings, fields: {}, msg: fieldsOrMsg });
			else lines.push({ bindings, fields: fieldsOrMsg as Record<string, unknown>, msg: msg ?? '' });
		};
		return { info: record, error: record } as unknown as ReturnType<typeof h.logger.child>;
	}) as typeof h.logger.child);
	return lines;
}

describe('game-server API with ll-verify/1 signatures (handler integration)', () => {
	let h: Harness;

	beforeAll(async () => {
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${OTHER_SERVER}:${OTHER_KEY}`;
		process.env.GAMESERVER_API_SECRET = '';
		await setupIsolatedDb({ prefix: 'gameserver-signed', adminSteamIds: ADMIN_STEAM_ID });
		h = await loadHarness();

		const inserted = h.dbOperations.insertApplication(
			buildTestApplicationRecord({ email: `signed-${crypto.randomUUID()}@example.com`, steamid64: USER_STEAM_ID, callsign: 'SignedPlayer' })
		);
		if (!inserted.success) throw new Error('insert failed');
		h.dbOperations.confirmApplication(Number(inserted.id), ADMIN_STEAM_ID);
		const user = h.dbOperations.getUserBySteamId64(USER_STEAM_ID);
		if (!user) throw new Error('user not found');
		h.dbOperations.setArmaGuidByUserId({ userId: user.id, armaGuid: VALID_GUID });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.mocked(h.signing.hmacSha256Hex).mockClear();
		process.env.GAMESERVER_API_SECRET = '';
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${OTHER_SERVER}:${OTHER_KEY}`;
	});

	function at(seconds: number) {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(seconds * 1000);
	}

	describe('contract test vectors', () => {
		function vectorRequest(vector: (typeof VECTORS)[number], body?: string) {
			return new h.NextRequest(`http://localhost${vector.path}`, {
				method: vector.method,
				headers: {
					'x-ll-server': SERVER,
					'x-ll-timestamp': vector.timestamp,
					'x-ll-content-sha256': vector.contentSha256,
					'x-ll-signature': vector.signature,
					...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
				},
				body,
			});
		}

		it('accepts V1 and answers the not-found body for an unregistered identity', async () => {
			at(Number(VECTORS[0].timestamp));
			const res = await h.getPlayer(vectorRequest(VECTORS[0]));
			expect(res.status).toBe(404);
			expect(res.headers.get('content-type')).toContain('application/json');
			expect(await res.text()).toBe('{"error":"not_found"}');
		});

		it('accepts V2 as a report', async () => {
			at(Number(VECTORS[1].timestamp));
			const res = await h.postReport(vectorRequest(VECTORS[1], V2_BODY));
			expect(res.status).toBe(204);
			expect(await res.text()).toBe('');
		});

		it('answers the V3 reachability check with arma_id_required', async () => {
			at(Number(VECTORS[2].timestamp));
			const res = await h.getPlayer(vectorRequest(VECTORS[2]));
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: 'arma_id_required' });
		});

		it('refuses V1 more than 300 seconds after its timestamp', async () => {
			at(Number(VECTORS[0].timestamp) + 301);
			await expectUnauthorized(await h.getPlayer(vectorRequest(VECTORS[0])));
		});
	});

	describe('signed answers', () => {
		it('serves the player with the same body as the shared secret', async () => {
			at(NOW);
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			const signed = await h.getPlayer(signedGet(h, playerPath()));
			const shared = await h.getPlayer(new h.NextRequest(`http://localhost${playerPath()}&secret=${SHARED_SECRET}`));
			expect(signed.status).toBe(200);
			expect(signed.headers.get('cache-control')).toBe('private, no-store');
			const body = await signed.json();
			expect(body).toEqual(await shared.json());
			expect(body.callsign).toBe('SignedPlayer');
		});

		it('serves units and season standings when signed', async () => {
			at(NOW);
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			const units = await h.getUnits(signedGet(h, '/api/gameserver/units'));
			expect(units.status).toBe(200);
			expect(await units.json()).toEqual(
				await (await h.getUnits(new h.NextRequest(`http://localhost/api/gameserver/units?secret=${SHARED_SECRET}`))).json()
			);

			const season = await h.getSeason(signedGet(h, '/api/gameserver/season'));
			expect(season.status).toBe(200);
			expect(await season.json()).toEqual(
				await (await h.getSeason(new h.NextRequest(`http://localhost/api/gameserver/season?secret=${SHARED_SECRET}`))).json()
			);
		});

		it('accepts a timestamp exactly 300 seconds off either way', async () => {
			at(NOW);
			expect((await h.getPlayer(signedGet(h, playerPath(), { timestamp: NOW - 300 }))).status).toBe(200);
			expect((await h.getPlayer(signedGet(h, playerPath(), { timestamp: NOW + 300 }))).status).toBe(200);
		});

		it('takes each server by its own key', async () => {
			at(NOW);
			expect((await h.getPlayer(signedGet(h, playerPath(), { server: OTHER_SERVER, key: OTHER_KEY }))).status).toBe(200);
			await expectUnauthorized(await h.getPlayer(signedGet(h, playerPath(), { server: OTHER_SERVER, key: VECTOR_KEY })));
		});
	});

	describe('refusals', () => {
		const cases: [string, GameserverSignOptions][] = [
			['no server header', { omit: ['x-ll-server'] }],
			['no timestamp header', { omit: ['x-ll-timestamp'] }],
			['no content hash header', { omit: ['x-ll-content-sha256'] }],
			['no signature header', { omit: ['x-ll-signature'] }],
			['a server name with capitals', { server: 'Server-1' }],
			['a server name over 64 characters', { server: 'a'.repeat(65) }],
			['a timestamp that is not a number', { timestamp: '17967744OO' }],
			['an upper-case content hash', { contentSha256: 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855' }],
			['an upper-case signature', { signature: 'A'.repeat(64) }],
			['a short signature', { signature: 'a'.repeat(63) }],
			['an unknown server name', { server: 'server-9' }],
			['a timestamp 301 seconds behind', { timestamp: NOW - 301 }],
			['a timestamp 301 seconds ahead', { timestamp: NOW + 301 }],
			['a wrong key', { key: 'wrong-key-wrong-key-wrong-key-wrong-key' }],
			['a signature made for another path', { signedPath: playerPath('00000000-0000-0000-0000-000000000000') }],
			[
				'a content hash other than the signed one',
				{ contentSha256: 'f'.repeat(64), signature: sign(VECTOR_KEY, SERVER, 'GET', playerPath(), String(NOW), EMPTY_SHA256) },
			],
		];

		it.each(cases)('answers the same 401 for %s', async (_label, options) => {
			at(NOW);
			await expectUnauthorized(await h.getPlayer(signedGet(h, playerPath(), options)));
		});

		it('refuses a correct signature made for another method', async () => {
			at(NOW);
			const signedAsPost = signedGameserverRequest(h.NextRequest, 'POST', '/api/gameserver/player', '', {});
			const asGet = new h.NextRequest('http://localhost/api/gameserver/player', {
				method: 'GET',
				headers: Object.fromEntries([...signedAsPost.headers].filter(([name]) => name.startsWith('x-ll-'))),
			});
			await expectUnauthorized(await h.getPlayer(asGet));
		});

		it('refuses every signature when no key is configured', async () => {
			at(NOW);
			process.env.GAMESERVER_SIGNING_KEYS = '';
			await expectUnauthorized(await h.getPlayer(signedGet(h, playerPath())));
		});

		it('signs an unknown name with a key no server has', async () => {
			at(NOW);
			await expectUnauthorized(await h.getPlayer(signedGet(h, playerPath(), { server: 'server-9' })));
			const calls = vi.mocked(h.signing.hmacSha256Hex).mock.calls;
			expect(calls).toHaveLength(1);
			expect([VECTOR_KEY, OTHER_KEY]).not.toContain(calls[0][0]);
		});

		it('answers 413 only to a correctly signed request', async () => {
			at(NOW);
			const big = 'x'.repeat(1025);
			const report = (body: string, options: GameserverSignOptions) =>
				h.postReport(signedPost(h, '/api/gameserver/report', body, options));

			expect((await report(big, {})).status).toBe(413);
			expect((await report(reportBody(), { contentLength: null })).status).toBe(413);
			expect((await report(reportBody(), { contentLength: '1025' })).status).toBe(413);

			const unsigned = [
				{ server: 'server-9' },
				{ signature: 'b'.repeat(64) },
				{ key: OTHER_KEY },
				{ timestamp: NOW - 301 },
				{ omit: ['x-ll-signature'] },
			];
			for (const options of unsigned) {
				await expectUnauthorized(await report(big, options));
				await expectUnauthorized(await report(reportBody(), { ...options, contentLength: null }));
				await expectUnauthorized(await report(reportBody(), { ...options, contentLength: '1025' }));
			}
		});
	});

	describe('shared secret', () => {
		const sharedRequests = (secret: string) => [
			() => new h.NextRequest(`http://localhost${playerPath()}&secret=${encodeURIComponent(secret)}`),
			() => new h.NextRequest(`http://localhost${playerPath()}`, { headers: { authorization: `Bearer ${secret}` } }),
			() => new h.NextRequest(`http://localhost${playerPath()}`, { headers: { 'x-gameserver-secret': secret } }),
		];

		it('is refused while GAMESERVER_API_SECRET is empty', async () => {
			for (const value of ['', '   ']) {
				process.env.GAMESERVER_API_SECRET = value;
				for (const make of [...sharedRequests(''), ...sharedRequests(SHARED_SECRET), ...sharedRequests(value)]) {
					await expectUnauthorized(await h.getPlayer(make()));
				}
			}
		});

		it('is accepted in all three forms while GAMESERVER_API_SECRET is set', async () => {
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			for (const make of sharedRequests(SHARED_SECRET)) {
				expect((await h.getPlayer(make())).status).toBe(200);
			}
			for (const make of sharedRequests('wrong-secret')) {
				await expectUnauthorized(await h.getPlayer(make()));
			}
		});

		it('is never used for a request carrying any X-LL- header', async () => {
			at(NOW);
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			const withSecret = { authorization: `Bearer ${SHARED_SECRET}`, 'x-gameserver-secret': SHARED_SECRET };
			const sharedPath = `${playerPath()}&secret=${SHARED_SECRET}`;
			const requests = [
				new h.NextRequest(`http://localhost${sharedPath}`, { headers: { ...withSecret, 'x-ll-server': SERVER } }),
				new h.NextRequest(`http://localhost${sharedPath}`, { headers: { ...withSecret, 'X-LL-Anything': '1' } }),
				signedGet(h, sharedPath, { signature: 'c'.repeat(64), headers: withSecret }),
				signedGet(h, sharedPath, { timestamp: NOW - 1000, headers: withSecret }),
			];
			for (const request of requests) await expectUnauthorized(await h.getPlayer(request));
		});

		it('never accepts a report', async () => {
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			const res = await h.postReport(
				new h.NextRequest(`http://localhost/api/gameserver/report?secret=${SHARED_SECRET}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${SHARED_SECRET}`, 'content-type': 'application/json' },
					body: reportBody(),
				})
			);
			await expectUnauthorized(res);
		});
	});

	describe('logging', () => {
		it('records the method and signed server name, never the client address', async () => {
			at(NOW);
			process.env.GAMESERVER_API_SECRET = SHARED_SECRET;
			const lines = captureRequestEnd(h);
			const forwarded = { 'x-forwarded-for': '198.51.100.23' };

			await h.getPlayer(signedGet(h, playerPath(), { headers: forwarded }));
			await h.getUnits(new h.NextRequest(`http://localhost/api/gameserver/units?secret=${SHARED_SECRET}`, { headers: forwarded }));
			await h.getSeason(signedGet(h, '/api/gameserver/season', { server: 'server-9', headers: forwarded }));

			const ends = lines.filter((l) => l.msg === 'request_end').map((l) => l.fields);
			expect(ends[0]).toMatchObject({ auth: 'signed', server: SERVER, status: 200 });
			expect(ends[1]).toMatchObject({ auth: 'shared', status: 200 });
			expect(ends[1]).not.toHaveProperty('server');
			expect(ends[2]).toMatchObject({ auth: 'refused', refusal: 'unknown_server', status: 401 });
			expect(ends[2]).not.toHaveProperty('server');
			expect(JSON.stringify(lines)).not.toContain('198.51.100.23');
			expect(JSON.stringify(lines)).not.toContain('server-9');
		});
	});
});
