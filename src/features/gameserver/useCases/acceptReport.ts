import { SILENCE_SECONDS } from '../domain/linkAlerts';
import { REPORT_MIN_INTERVAL_SECONDS, type GameserverReport } from '../domain/protocol';
import type { AcceptReportDeps } from '../ports';

export type AcceptReportResult = 'accepted' | 'stale' | 'too_soon';

/** `stale`: the timestamp is not later than the last accepted one. `too_soon`: one was accepted under 10 s ago. */
export function acceptReport(
	deps: AcceptReportDeps,
	input: { server: string; timestamp: number; report: GameserverReport }
): AcceptReportResult {
	return deps.repo.saveReport({
		server: input.server,
		timestamp: input.timestamp,
		receivedAt: deps.nowSeconds(),
		report: input.report,
		minIntervalSeconds: REPORT_MIN_INTERVAL_SECONDS,
		streakGapSeconds: SILENCE_SECONDS,
	});
}
