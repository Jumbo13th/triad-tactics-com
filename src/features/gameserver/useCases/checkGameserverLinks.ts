import {
	ALERT_COOLDOWN_SECONDS,
	CHECK_GAP_SECONDS,
	RECOVERY_REPORTS,
	REFUSAL_QUIET_SECONDS,
	SILENCE_SECONDS,
	alertText,
	linkConditions,
	memoryEpisodeText,
	recoveryText,
	type GameserverLink,
	type LinkCondition,
} from '../domain/linkAlerts';
import type { CheckGameserverLinksDeps } from '../ports';

export type LinkCheckSummary = { alerts: number; recoveries: number };

type Reading = { link: GameserverLink; nowSeconds: number; silentSeconds: number };

function isActive(condition: LinkCondition, { link, silentSeconds }: Reading): boolean {
	switch (condition) {
		case 'silent':
			return silentSeconds >= SILENCE_SECONDS;
		case 'memory':
			return link.memoryAnswers > 0;
		case 'refused':
			return link.refusedBadSignature + link.refusedClockSkew > 0;
	}
}

function hasRecovered(condition: LinkCondition, { link, nowSeconds }: Reading, openedAt: number): boolean {
	switch (condition) {
		case 'silent':
			return (
				link.reportStreak >= RECOVERY_REPORTS &&
				link.lastReportAt !== null &&
				link.lastReportAt > openedAt &&
				nowSeconds - link.lastReportAt < SILENCE_SECONDS
			);
		case 'memory':
			return link.cleanStreak >= RECOVERY_REPORTS;
		case 'refused':
			return link.refusedLastAt === null || nowSeconds - link.refusedLastAt >= REFUSAL_QUIET_SECONDS;
	}
}

// The stored readings are checked again as it opens: this run's reading may predate another run's close.
function open(deps: CheckGameserverLinksDeps, condition: LinkCondition, server: string, nowSeconds: number): boolean {
	switch (condition) {
		case 'silent':
			return deps.repo.openSilent(server, nowSeconds, SILENCE_SECONDS);
		case 'memory':
			return deps.repo.openMemory(server, nowSeconds);
		case 'refused':
			return deps.repo.openRefused(server, nowSeconds);
	}
}

function close(deps: CheckGameserverLinksDeps, condition: LinkCondition, server: string, nowSeconds: number) {
	switch (condition) {
		case 'silent':
			return deps.repo.closeSilent(server, nowSeconds);
		case 'memory':
			return deps.repo.closeMemory(server, nowSeconds, RECOVERY_REPORTS);
		case 'refused':
			return deps.repo.closeRefused(server, nowSeconds, nowSeconds - REFUSAL_QUIET_SECONDS);
	}
}

function closingText(condition: LinkCondition, server: string, closed: { alerted: boolean; memoryAnswers?: number }): string | null {
	if (closed.alerted) return recoveryText(condition, server);
	// Players let in from memory need re-checking even when the cooldown held the alert back.
	const memoryAnswers = closed.memoryAnswers ?? 0;
	return condition === 'memory' && memoryAnswers > 0 ? memoryEpisodeText(server, memoryAnswers) : null;
}

/**
 * Each switch is claimed in the database before anything is posted, so two containers running
 * this at once post each alert and each recovery once. An alert held back by the cooldown goes
 * out later if its condition is still open; a recovery is posted only after its alert was, except
 * that an answers-from-memory episode always ends with a notice.
 */
export async function checkGameserverLinks(deps: CheckGameserverLinksDeps): Promise<LinkCheckSummary> {
	const nowSeconds = deps.nowSeconds();
	const summary: LinkCheckSummary = { alerts: 0, recoveries: 0 };

	deps.flushRefusals(nowSeconds);
	const watchingSince = deps.repo.markCheckRun(nowSeconds, CHECK_GAP_SECONDS);

	for (const link of deps.repo.listLinks(deps.configuredServers())) {
		// Time the site was not running this check is never held against a server.
		const silentSeconds = link.lastReportAt === null ? 0 : nowSeconds - Math.max(link.lastReportAt, watchingSince);
		const reading: Reading = { link, nowSeconds, silentSeconds };
		// Before its first accepted report a server can only be wrongly keyed or clocked.
		const conditions = link.lastReportAt === null ? (['refused'] as const) : linkConditions;

		for (const condition of conditions) {
			let state = deps.repo.findAlert(link.server, condition);
			if (!state.open && isActive(condition, reading)) {
				if (!open(deps, condition, link.server, nowSeconds)) continue;
				state = { open: true, alerted: false, openedAt: nowSeconds };
			}
			if (!state.open) continue;

			if (!state.alerted && deps.repo.claimAlert(link.server, condition, nowSeconds, ALERT_COOLDOWN_SECONDS)) {
				await deps.notify(alertText(condition, link, silentSeconds));
				summary.alerts += 1;
			}

			if (!hasRecovered(condition, reading, state.openedAt ?? nowSeconds)) continue;
			const closed = close(deps, condition, link.server, nowSeconds);
			const text = closed && closingText(condition, link.server, closed);
			if (text) {
				await deps.notify(text);
				summary.recoveries += 1;
			}
		}
	}
	return summary;
}
