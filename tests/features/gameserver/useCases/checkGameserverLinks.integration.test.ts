import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../fixtures/isolatedDb';
import { SERVER, VECTOR_KEY, reportBody, signedGameserverRequest, type GameserverSignOptions } from '../../../fixtures/gameserverSigning';

const SERVER_2 = 'server-2';
const SERVER_3 = 'server-3';
const KEY_2 = 'key-of-server-2-0123456789abcdef0123456789';
const KEY_3 = 'key-of-server-3-0123456789abcdef0123456789';
const KEYS = `${SERVER}:${VECTOR_KEY},${SERVER_2}:${KEY_2},${SERVER_3}:${KEY_3}`;
const WEBHOOK = 'https://discord.example/api/webhooks/1/placeholder';
const KEY_BY_SERVER: Record<string, string> = { [SERVER]: VECTOR_KEY, [SERVER_2]: KEY_2, [SERVER_3]: KEY_3 };

type Harness = Awaited<ReturnType<typeof loadHarness>>;

async function loadHarness() {
	const { POST: postReport } = await import('@/app/api/gameserver/report/route');
	const { GET: getPlayer } = await import('@/app/api/gameserver/player/route');
	const { runGameserverLinkCheck } = await import('@/features/gameserver/adapters/next/linkCheck');
	const { checkGameserverLinks } = await import('@/features/gameserver/useCases/checkGameserverLinks');
	const { checkGameserverLinksDeps } = await import('@/features/gameserver/deps');
	const linkRepo = await import('@/features/gameserver/infra/sqliteGameserverLink');
	const { logger } = await import('@/platform/logger');
	const { getDb } = await import('../../../fixtures/dbOperations');
	const { NextRequest } = await import('next/server');
	return { postReport, getPlayer, runGameserverLinkCheck, checkGameserverLinks, checkGameserverLinksDeps, linkRepo, logger, getDb, NextRequest };
}

// Each test gets its own stretch of time, so the in-memory refusal tally never carries over.
let base = 1796774400;
function nextBase() {
	base += 100_000;
	return base;
}

describe('game-server link check (integration)', () => {
	let h: Harness;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeAll(async () => {
		process.env.GAMESERVER_SIGNING_KEYS = KEYS;
		process.env.GAMESERVER_API_SECRET = '';
		await setupIsolatedDb({ prefix: 'gameserver-link-check' });
		h = await loadHarness();
	});

	beforeEach(() => {
		process.env.GAMESERVER_SIGNING_KEYS = KEYS;
		process.env.ALERT_DISCORD_WEBHOOK_URL = WEBHOOK;
		h.getDb().exec('DELETE FROM gameserver_links; DELETE FROM gameserver_link_alerts; DELETE FROM gameserver_link_checker;');
		fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		vi.useFakeTimers({ toFake: ['Date'] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function at(seconds: number) {
		vi.setSystemTime(seconds * 1000);
	}

	async function report(server: string, seconds: number, overrides: Record<string, unknown> = {}) {
		at(seconds);
		const options: GameserverSignOptions = { server, key: KEY_BY_SERVER[server] };
		const res = await h.postReport(signedGameserverRequest(h.NextRequest, 'POST', '/api/gameserver/report', reportBody(overrides), options));
		expect(res.status).toBe(204);
	}

	async function check(seconds: number) {
		at(seconds);
		await h.runGameserverLinkCheck();
	}

	let seen = 0;
	function newPosts(): string[] {
		const texts = fetchMock.mock.calls.slice(seen).map((call) => JSON.parse(String((call[1] as RequestInit).body)).content as string);
		seen = fetchMock.mock.calls.length;
		return texts;
	}
	beforeEach(() => {
		seen = 0;
	});

	describe('silence', () => {
		it('alerts once when a server stops reporting while the site keeps checking', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 70);
			expect(newPosts()).toEqual([]);

			await check(t + 100);
			const posts = newPosts();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain('**server-1**');
			expect(posts[0]).toContain('has not reported for 90 seconds');

			await check(t + 160);
			await check(t + 220);
			expect(newPosts()).toEqual([]);
		});

		it('does not count time when the site itself was not checking', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 300);
			await check(t + 360);
			expect(newPosts()).toEqual([]);

			await check(t + 390);
			const posts = newPosts();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain('has not reported for 90 seconds');
		});

		it('treats a slow run of the job as no gap', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 250);
			const posts = newPosts();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain('has not reported for 240 seconds');
		});

		it('counts the silence from when the site resumed checking, not from the last report', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 32_740);
			await check(t + 32_800);
			expect(newPosts()).toEqual([]);

			await check(t + 32_830);
			const posts = newPosts();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain('has not reported for 90 seconds');
		});

		it('posts no recovery when the server has fallen silent again by the time of the check', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 100);
			expect(newPosts()).toHaveLength(1);

			await report(SERVER, t + 130);
			await report(SERVER, t + 160);
			await check(t + 250);
			expect(newPosts()).toEqual([]);
			expect(h.linkRepo.findAlert(SERVER, 'silent').open).toBe(true);

			await report(SERVER, t + 280);
			await report(SERVER, t + 310);
			await check(t + 320);
			expect(newPosts()).toEqual(['Game server **server-1** is reporting again.']);
		});

		it('posts a recovery after two consecutive reports', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 100);
			expect(newPosts()).toHaveLength(1);

			await report(SERVER, t + 130);
			await check(t + 140);
			expect(newPosts()).toEqual([]);

			await report(SERVER, t + 160);
			await check(t + 170);
			expect(newPosts()).toEqual(['Game server **server-1** is reporting again.']);
		});
	});

	describe('answers from memory', () => {
		it('alerts on a report with answers from memory and recovers after two clean reports', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 3 });
			await check(t + 5);
			const alert = newPosts();
			expect(alert).toHaveLength(1);
			expect(alert[0]).toContain('**server-1**');
			expect(alert[0]).toContain('from memory (3 so far)');

			await report(SERVER, t + 30);
			await check(t + 35);
			expect(newPosts()).toEqual([]);

			await report(SERVER, t + 60);
			await check(t + 65);
			const recovery = newPosts();
			expect(recovery).toHaveLength(1);
			expect(recovery[0]).toContain('**server-1** reaches the website again');
			expect(recovery[0]).toContain('`/verify on`');
		});

		it('needs the two clean reports to come without a gap', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 1 });
			await check(t + 5);
			expect(newPosts()).toHaveLength(1);

			await report(SERVER, t + 30);
			await report(SERVER, t + 120);
			await check(t + 125);
			expect(newPosts()).toEqual([]);

			await report(SERVER, t + 150);
			await check(t + 155);
			const recovery = newPosts();
			expect(recovery).toHaveLength(1);
			expect(recovery[0]).toContain('`/verify on`');
		});

		it('still alerts when the answers from memory ended before the check ran', async () => {
			const t = nextBase();
			await check(t - 100);
			await report(SERVER, t, { fromMemory: 1 });
			await report(SERVER, t + 20);
			await report(SERVER, t + 40);
			await check(t + 50);
			const posts = newPosts();
			expect(posts).toHaveLength(2);
			expect(posts[0]).toContain('from memory (1 so far)');
			expect(posts[1]).toContain('`/verify on`');
		});
	});

	describe('refusals', () => {
		async function refuse(seconds: number, options: GameserverSignOptions) {
			at(seconds);
			const res = await h.getPlayer(signedGameserverRequest(h.NextRequest, 'GET', '/api/gameserver/player', undefined, options));
			expect(res.status).toBe(401);
		}

		it('alerts on refused signatures, counting those still in memory, and recovers after five quiet minutes', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await refuse(t + 1, { signature: 'e'.repeat(64) });
			await refuse(t + 2, { signature: 'e'.repeat(64) });
			await refuse(t + 3, { timestamp: t + 3 - 400 });

			await check(t + 10);
			const alert = newPosts();
			expect(alert).toHaveLength(1);
			expect(alert[0]).toContain('**server-1**');
			expect(alert[0]).toContain('wrong signature 2, clock more than 300 seconds off 1');

			for (let s = t + 30; s <= t + 270; s += 30) {
				await report(SERVER, s);
				await check(s + 5);
			}
			await report(SERVER, t + 300);
			await check(t + 302);
			expect(newPosts()).toEqual([]);

			// Five minutes after the last refusal itself, not after the check that wrote it down.
			await check(t + 303);
			expect(newPosts()).toEqual(['The website has refused no signed request from game server **server-1** for 5 minutes. An admin should run `/verify on` there to re-check every connected player.']);
		});

		it('alerts on refusals for a configured server that has never reported', async () => {
			const t = nextBase();
			await refuse(t, { server: SERVER_3, key: VECTOR_KEY });
			await check(t + 10);
			const alert = newPosts();
			expect(alert).toHaveLength(1);
			expect(alert[0]).toContain('**server-3**');
			expect(alert[0]).toContain('wrong signature 1');

			for (let s = t + 70; s <= t + 370; s += 60) await check(s);
			expect(newPosts()).toEqual(['The website has refused no signed request from game server **server-3** for 5 minutes. An admin should run `/verify on` there to re-check every connected player.']);
		});
	});

	describe('posting once', () => {
		it('posts once when two checks run at the same moment', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			at(t + 5);
			await Promise.all([h.runGameserverLinkCheck(), h.runGameserverLinkCheck()]);
			expect(newPosts()).toHaveLength(1);
		});

		it('does not repeat a switch another container already made from an older reading', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			expect(newPosts()).toHaveLength(1);

			const stale = {
				...h.checkGameserverLinksDeps,
				repo: { ...h.linkRepo, findAlert: () => ({ open: false, alerted: false, openedAt: null }) },
			};
			await h.checkGameserverLinks(stale);
			expect(newPosts()).toEqual([]);

			expect(h.linkRepo.openMemory(SERVER, t + 5)).toBe(false);
			expect(h.linkRepo.claimAlert(SERVER, 'memory', t + 5, 0)).toBe(false);
		});

		it('does not reopen an episode another run closed after this run read the server', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			await report(SERVER, t + 30);
			await report(SERVER, t + 60);
			const reading = h.linkRepo.listLinks([SERVER]);
			await check(t + 65);
			expect(newPosts()).toHaveLength(2);

			at(t + 700);
			await h.checkGameserverLinks({ ...h.checkGameserverLinksDeps, repo: { ...h.linkRepo, listLinks: () => reading } });
			expect(newPosts()).toEqual([]);
			expect(h.linkRepo.findAlert(SERVER, 'memory').open).toBe(false);

			await report(SERVER, t + 710, { fromMemory: 1 });
			await check(t + 715);
			const reopened = newPosts();
			expect(reopened).toHaveLength(1);
			expect(reopened[0]).toContain('from memory (1 so far)');
		});

		it('does not report silence when a report arrived after this run read the server', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			const reading = h.linkRepo.listLinks([SERVER]);
			await report(SERVER, t + 95);

			at(t + 100);
			await h.checkGameserverLinks({ ...h.checkGameserverLinksDeps, repo: { ...h.linkRepo, listLinks: () => reading } });
			expect(newPosts()).toEqual([]);
			expect(h.linkRepo.findAlert(SERVER, 'silent').open).toBe(false);
		});

		it('closes a condition once', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			await report(SERVER, t + 30);
			await report(SERVER, t + 60);
			at(t + 65);
			expect(h.linkRepo.closeMemory(SERVER, t + 65, 2)).toEqual({ alerted: true, memoryAnswers: 2 });
			expect(h.linkRepo.closeMemory(SERVER, t + 65, 2)).toBeNull();
		});

		it('keeps a condition open when answers from memory arrive after it was judged recovered', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			await report(SERVER, t + 30);
			await report(SERVER, t + 60);
			await report(SERVER, t + 90, { fromMemory: 1 });
			expect(h.linkRepo.closeMemory(SERVER, t + 95, 2)).toBeNull();
			expect(h.linkRepo.findAlert(SERVER, 'memory').open).toBe(true);
		});
	});

	describe('cooldown', () => {
		it('holds a repeated alert for ten minutes and posts it then if the condition holds', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 1 });
			await check(t + 5);
			await report(SERVER, t + 30);
			await report(SERVER, t + 60);
			await check(t + 65);
			expect(newPosts()).toHaveLength(2);

			for (let s = t + 90; s <= t + 570; s += 30) {
				await report(SERVER, s, { fromMemory: 1 });
				await check(s + 5);
			}
			expect(newPosts()).toEqual([]);

			await report(SERVER, t + 600, { fromMemory: 1 });
			await check(t + 605);
			const posts = newPosts();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toContain('from memory');
		});

		it('ends an answers-from-memory episode held back by the cooldown with one notice', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 1 });
			await check(t + 5);
			await report(SERVER, t + 30);
			await report(SERVER, t + 60);
			await check(t + 65);
			expect(newPosts()).toHaveLength(2);

			await report(SERVER, t + 90, { fromMemory: 1 });
			await check(t + 95);
			await report(SERVER, t + 120, { fromMemory: 2 });
			await check(t + 125);
			await report(SERVER, t + 150);
			await check(t + 155);
			expect(newPosts()).toEqual([]);

			await report(SERVER, t + 180);
			at(t + 185);
			await Promise.all([h.runGameserverLinkCheck(), h.runGameserverLinkCheck()]);
			expect(newPosts()).toEqual([
				'Game server **server-1** answered player checks from memory (3) and reaches the website again. An admin should run `/verify on` there to re-check every connected player.',
			]);

			for (let s = t + 210; s <= t + 720; s += 30) {
				await report(SERVER, s);
				await check(s + 5);
			}
			expect(newPosts()).toEqual([]);
			expect(h.linkRepo.findAlert(SERVER, 'memory').open).toBe(false);
		});

		it('posts nothing when a held-back silence ends', async () => {
			const t = nextBase();
			await report(SERVER, t);
			await check(t + 10);
			await check(t + 100);
			await report(SERVER, t + 130);
			await report(SERVER, t + 160);
			await check(t + 170);
			expect(newPosts()).toHaveLength(2);

			await check(t + 260);
			await report(SERVER, t + 290);
			await report(SERVER, t + 320);
			await check(t + 330);
			expect(newPosts()).toEqual([]);
			expect(h.linkRepo.findAlert(SERVER, 'silent').open).toBe(false);
		});
	});

	describe('which servers count', () => {
		it('never judges silence or answers from memory before a server has reported', async () => {
			const t = nextBase();
			h.getDb()
				.prepare(`INSERT INTO gameserver_links (server, memory_answers, refused_last_at) VALUES (?, 4, ?)`)
				.run(SERVER_3, t - 1000);

			for (let s = t; s <= t + 600; s += 60) await check(s);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('ignores servers no longer configured', async () => {
			const t = nextBase();
			h.getDb()
				.prepare(
					`INSERT INTO gameserver_links (server, last_report_ts, last_report_at, memory_answers, refused_bad_signature, refused_last_at)
					VALUES ('server-old', ?, ?, 5, 3, ?)`
				)
				.run(t - 1000, t - 1000, t - 10);

			await report(SERVER_2, t, { fromMemory: 4 });
			at(t + 1);
			const refused = await h.getPlayer(
				signedGameserverRequest(h.NextRequest, 'GET', '/api/gameserver/player', undefined, { server: SERVER_2, signature: 'f'.repeat(64) })
			);
			expect(refused.status).toBe(401);
			process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY},${SERVER_3}:${KEY_3}`;

			for (let s = t + 10; s <= t + 400; s += 60) await check(s);
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	describe('posting', () => {
		it('posts to the webhook with a time limit and only the fixed text', async () => {
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
			expect(url).toBe(WEBHOOK);
			expect(init.method).toBe('POST');
			expect(init.signal).toBeInstanceOf(AbortSignal);
			const content = JSON.parse(String(init.body)).content as string;
			expect(content).toMatch(/^[A-Za-z0-9 *:().,`/-]+$/);
			expect(content).not.toMatch(/https?:|localhost|\d+\.\d+\.\d+\.\d+/);
		});

		it('logs the alert instead when no webhook is set', async () => {
			process.env.ALERT_DISCORD_WEBHOOK_URL = '';
			const warn = vi.spyOn(h.logger, 'warn');
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await check(t + 5);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith({ text: expect.stringContaining('**server-1**') }, 'gameserver_link_alert');
		});

		it('keeps going when a post fails', async () => {
			fetchMock.mockRejectedValueOnce(new Error(`connect failed to ${WEBHOOK}`));
			const error = vi.spyOn(h.logger, 'error');
			const t = nextBase();
			await report(SERVER, t, { fromMemory: 2 });
			await report(SERVER_2, t, { fromMemory: 2 });
			await check(t + 5);
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(JSON.stringify(error.mock.calls)).not.toContain('placeholder');
		});
	});
});
