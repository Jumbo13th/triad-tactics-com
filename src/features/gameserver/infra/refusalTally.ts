import { errorToLogObject, logger } from '@/platform/logger';
import { REFUSAL_WRITE_INTERVAL_SECONDS } from '../domain/linkAlerts';
import type { RefusalKind } from '../domain/protocol';
import { addRefusals } from './sqliteGameserverLink';

type Pending = { badSignature: number; clockSkew: number; lastAt: number };

// Kept in memory and written at most once a minute: a server with a wrong key or clock is
// refused on every request, and each of those must not cost a database write.
const pending = new Map<string, Pending>();
let lastWriteAt = Number.NEGATIVE_INFINITY;

function add(server: string, counts: Pending): void {
	const held = pending.get(server) ?? { badSignature: 0, clockSkew: 0, lastAt: counts.lastAt };
	held.badSignature += counts.badSignature;
	held.clockSkew += counts.clockSkew;
	held.lastAt = Math.max(held.lastAt, counts.lastAt);
	pending.set(server, held);
}

/** Only for configured server names; the caller never passes an unknown one. */
export function countRefusal(server: string, kind: RefusalKind, nowSeconds: number): void {
	add(server, {
		badSignature: kind === 'bad_signature' ? 1 : 0,
		clockSkew: kind === 'clock_skew' ? 1 : 0,
		lastAt: nowSeconds,
	});
	if (nowSeconds - lastWriteAt >= REFUSAL_WRITE_INTERVAL_SECONDS) writePendingRefusals(nowSeconds);
}

/** The link check calls this first, so an alert counts every refusal this process has seen. */
export function writePendingRefusals(nowSeconds: number): void {
	if (pending.size === 0) return;
	const batch = [...pending].map(([server, counts]) => ({ server, ...counts }));
	pending.clear();
	lastWriteAt = nowSeconds;
	try {
		addRefusals(batch);
	} catch (error: unknown) {
		logger.error({ ...errorToLogObject(error) }, 'gameserver_refusals_write_failed');
		for (const { server, ...counts } of batch) add(server, counts);
	}
}
