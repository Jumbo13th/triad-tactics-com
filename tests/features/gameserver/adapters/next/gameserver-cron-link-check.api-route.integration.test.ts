import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupIsolatedDb } from '../../../../fixtures/isolatedDb';
import { SERVER, VECTOR_KEY, reportBody, signedGameserverRequest } from '../../../../fixtures/gameserverSigning';

vi.mock('@/platform/outbox/emailOutboxWorker', () => ({ runEmailOutboxOnce: vi.fn(async () => undefined) }));
vi.mock('@/features/gameserver/adapters/next/linkCheck', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/features/gameserver/adapters/next/linkCheck')>();
	return { runGameserverLinkCheck: vi.fn(actual.runGameserverLinkCheck) };
});

const CRON_SECRET = 'cron-secret-for-tests';
const T = 1796774400 + 20_000;

async function loadHarness() {
	const { GET: cron } = await import('@/app/api/cron/route');
	const { POST: postReport } = await import('@/app/api/gameserver/report/route');
	const { runEmailOutboxOnce } = await import('@/platform/outbox/emailOutboxWorker');
	const { runGameserverLinkCheck } = await import('@/features/gameserver/adapters/next/linkCheck');
	const { NextRequest } = await import('next/server');
	return { cron, postReport, runEmailOutboxOnce, runGameserverLinkCheck, NextRequest };
}

describe('cron job runs the link check first, on its own (handler integration)', () => {
	let h: Awaited<ReturnType<typeof loadHarness>>;
	const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

	beforeAll(async () => {
		process.env.OUTBOX_CRON_SECRET = CRON_SECRET;
		process.env.GAMESERVER_SIGNING_KEYS = `${SERVER}:${VECTOR_KEY}`;
		process.env.ALERT_DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/placeholder';
		await setupIsolatedDb({ prefix: 'gameserver-cron' });
		h = await loadHarness();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	function cronRequest() {
		return new h.NextRequest('http://localhost/api/cron', { headers: { authorization: `Bearer ${CRON_SECRET}` } });
	}

	it('alerts even when the work after it fails', async () => {
		vi.stubGlobal('fetch', fetchMock);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(T * 1000);
		const res = await h.postReport(
			signedGameserverRequest(h.NextRequest, 'POST', '/api/gameserver/report', reportBody({ fromMemory: 1 }))
		);
		expect(res.status).toBe(204);

		vi.mocked(h.runEmailOutboxOnce).mockRejectedValueOnce(new Error('outbox_failed'));
		vi.setSystemTime((T + 5) * 1000);
		await expect(h.cron(cronRequest())).rejects.toThrow('outbox_failed');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const linkCheckOrder = vi.mocked(h.runGameserverLinkCheck).mock.invocationCallOrder[0];
		const outboxOrder = vi.mocked(h.runEmailOutboxOnce).mock.invocationCallOrder[0];
		expect(linkCheckOrder).toBeLessThan(outboxOrder);
	});

	it('runs the rest of the job when the link check fails', async () => {
		vi.mocked(h.runGameserverLinkCheck).mockRejectedValueOnce(new Error('link_check_failed'));
		vi.mocked(h.runEmailOutboxOnce).mockClear();
		const res = await h.cron(cronRequest());
		expect(res.status).toBe(200);
		expect(h.runEmailOutboxOnce).toHaveBeenCalledTimes(1);
	});
});
