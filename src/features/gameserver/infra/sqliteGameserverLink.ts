import { getDb } from '@/platform/db/connection';
import type { GameserverLink, LinkAlertState, LinkCondition } from '../domain/linkAlerts';
import type { SaveReportInput } from '../ports';

type LinkRow = {
	server: string;
	last_report_at: number | null;
	report_streak: number;
	clean_streak: number;
	memory_answers: number;
	refused_bad_signature: number;
	refused_clock_skew: number;
	refused_last_at: number | null;
};

type AlertRow = {
	open: number;
	alerted: number;
	opened_at: number | null;
};

export function saveReport(input: SaveReportInput): 'accepted' | 'stale' | 'too_soon' {
	const db = getDb();
	const { report } = input;
	const counts = JSON.stringify({
		fromMemory: report.fromMemory,
		unavailable: report.unavailable,
		localRefused: report.localRefused,
		failures: report.failures,
	});

	// Every check rides on the upsert's WHERE, so two containers taking reports from the
	// same server at once can never both accept.
	const result = db
		.prepare(`
			INSERT INTO gameserver_links (
				server, last_report_ts, last_report_at, last_version, last_counts,
				report_streak, clean_streak, memory_answers
			)
			VALUES (@server, @timestamp, @receivedAt, @version, @counts, 1, CASE WHEN @fromMemory > 0 THEN 0 ELSE 1 END, @fromMemory)
			ON CONFLICT(server) DO UPDATE SET
				report_streak = CASE
					WHEN last_report_at IS NOT NULL AND @receivedAt - last_report_at < @streakGap THEN report_streak + 1
					ELSE 1
				END,
				clean_streak = CASE
					WHEN @fromMemory > 0 THEN 0
					WHEN last_report_at IS NOT NULL AND @receivedAt - last_report_at < @streakGap THEN clean_streak + 1
					ELSE 1
				END,
				memory_answers = memory_answers + @fromMemory,
				last_report_ts = @timestamp,
				last_report_at = @receivedAt,
				last_version = @version,
				last_counts = @counts
			WHERE (last_report_ts IS NULL OR last_report_ts < @timestamp)
				AND (last_report_at IS NULL OR last_report_at <= @receivedAt - @minInterval)
		`)
		.run({
			server: input.server,
			timestamp: input.timestamp,
			receivedAt: input.receivedAt,
			version: report.version,
			counts,
			fromMemory: report.fromMemory,
			streakGap: input.streakGapSeconds,
			minInterval: input.minIntervalSeconds,
		});
	if (result.changes === 1) return 'accepted';

	const last = db.prepare(`SELECT last_report_ts FROM gameserver_links WHERE server = ?`).get(input.server) as
		| { last_report_ts: number | null }
		| undefined;
	return last?.last_report_ts != null && last.last_report_ts >= input.timestamp ? 'stale' : 'too_soon';
}

/** `lastAt`: when the latest of these refusals happened, which can be well before this write. */
export function addRefusals(batch: { server: string; badSignature: number; clockSkew: number; lastAt: number }[]): void {
	const db = getDb();
	const add = db.prepare(`
		INSERT INTO gameserver_links (server, refused_bad_signature, refused_clock_skew, refused_last_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(server) DO UPDATE SET
			refused_bad_signature = refused_bad_signature + excluded.refused_bad_signature,
			refused_clock_skew = refused_clock_skew + excluded.refused_clock_skew,
			refused_last_at = MAX(COALESCE(refused_last_at, 0), excluded.refused_last_at)
	`);
	db.transaction(() => {
		for (const entry of batch) add.run(entry.server, entry.badSignature, entry.clockSkew, entry.lastAt);
	})();
}

export function markCheckRun(nowSeconds: number, maxGapSeconds: number): number {
	const row = getDb()
		.prepare(`
			INSERT INTO gameserver_link_checker (id, last_run_at, watching_since) VALUES (1, @now, @now)
			ON CONFLICT(id) DO UPDATE SET
				watching_since = CASE WHEN @now - last_run_at > @maxGap THEN @now ELSE watching_since END,
				last_run_at = MAX(last_run_at, @now)
			RETURNING watching_since
		`)
		.get({ now: nowSeconds, maxGap: maxGapSeconds }) as { watching_since: number };
	return row.watching_since;
}

export function listLinks(servers: string[]): GameserverLink[] {
	if (servers.length === 0) return [];
	const rows = getDb()
		.prepare(`
			SELECT server, last_report_at, report_streak, clean_streak, memory_answers,
				refused_bad_signature, refused_clock_skew, refused_last_at
			FROM gameserver_links
			WHERE (last_report_at IS NOT NULL OR refused_last_at IS NOT NULL)
				AND server IN (SELECT value FROM json_each(?))
			ORDER BY server
		`)
		.all(JSON.stringify(servers)) as LinkRow[];
	return rows.map((r) => ({
		server: r.server,
		lastReportAt: r.last_report_at,
		reportStreak: r.report_streak,
		cleanStreak: r.clean_streak,
		memoryAnswers: r.memory_answers,
		refusedBadSignature: r.refused_bad_signature,
		refusedClockSkew: r.refused_clock_skew,
		refusedLastAt: r.refused_last_at,
	}));
}

export function findAlert(server: string, condition: LinkCondition): LinkAlertState {
	const row = getDb()
		.prepare(`SELECT open, alerted, opened_at FROM gameserver_link_alerts WHERE server = ? AND kind = ?`)
		.get(server, condition) as AlertRow | undefined;
	return { open: row?.open === 1, alerted: row?.alerted === 1, openedAt: row?.opened_at ?? null };
}

// BEGIN IMMEDIATE holds the write lock, so the readings checked are the ones the switch follows.
function openAlert(server: string, condition: LinkCondition, nowSeconds: number, holds: { sql: string; params: unknown[] }): boolean {
	const db = getDb();
	const open = db.transaction((): boolean => {
		if (!db.prepare(holds.sql).get(server, ...holds.params)) return false;
		const result = db
			.prepare(`
				INSERT INTO gameserver_link_alerts (server, kind, open, alerted, opened_at) VALUES (?, ?, 1, 0, ?)
				ON CONFLICT(server, kind) DO UPDATE SET open = 1, alerted = 0, opened_at = excluded.opened_at
				WHERE open = 0
			`)
			.run(server, condition, nowSeconds);
		return result.changes === 1;
	});
	return open.immediate();
}

export function openSilent(server: string, nowSeconds: number, silenceSeconds: number): boolean {
	return openAlert(server, 'silent', nowSeconds, {
		sql: `SELECT 1 AS held FROM gameserver_links WHERE server = ? AND last_report_at <= ?`,
		params: [nowSeconds - silenceSeconds],
	});
}

export function openMemory(server: string, nowSeconds: number): boolean {
	return openAlert(server, 'memory', nowSeconds, {
		sql: `SELECT 1 AS held FROM gameserver_links WHERE server = ? AND memory_answers > 0`,
		params: [],
	});
}

export function openRefused(server: string, nowSeconds: number): boolean {
	return openAlert(server, 'refused', nowSeconds, {
		sql: `SELECT 1 AS held FROM gameserver_links WHERE server = ? AND refused_bad_signature + refused_clock_skew > 0`,
		params: [],
	});
}

export function claimAlert(server: string, condition: LinkCondition, nowSeconds: number, cooldownSeconds: number): boolean {
	const result = getDb()
		.prepare(`
			UPDATE gameserver_link_alerts SET alerted = 1, last_alert_at = ?
			WHERE server = ? AND kind = ? AND open = 1 AND alerted = 0
				AND (last_alert_at IS NULL OR last_alert_at <= ?)
		`)
		.run(nowSeconds, server, condition, nowSeconds - cooldownSeconds);
	return result.changes === 1;
}

type Closed = { alerted: boolean; memoryAnswers: number };

// BEGIN IMMEDIATE holds the write lock, so the guard read and the writes see the same row.
function closeAlert(
	server: string,
	condition: LinkCondition,
	nowSeconds: number,
	guard: { holds: string; clear: string; params: unknown[] } | null
): Closed | null {
	const db = getDb();
	const close = db.transaction((): Closed | null => {
		const alert = db
			.prepare(`SELECT open, alerted FROM gameserver_link_alerts WHERE server = ? AND kind = ?`)
			.get(server, condition) as AlertRow | undefined;
		if (alert?.open !== 1) return null;
		let memoryAnswers = 0;
		if (guard) {
			const held = db.prepare(guard.holds).get(server, ...guard.params) as { memory_answers?: number } | undefined;
			if (!held) return null;
			memoryAnswers = held.memory_answers ?? 0;
			db.prepare(guard.clear).run(server);
		}
		db.prepare(`UPDATE gameserver_link_alerts SET open = 0, closed_at = ? WHERE server = ? AND kind = ?`)
			.run(nowSeconds, server, condition);
		return { alerted: alert.alerted === 1, memoryAnswers };
	});
	return close.immediate();
}

export function closeSilent(server: string, nowSeconds: number): Closed | null {
	return closeAlert(server, 'silent', nowSeconds, null);
}

export function closeMemory(server: string, nowSeconds: number, minCleanReports: number): Closed | null {
	return closeAlert(server, 'memory', nowSeconds, {
		holds: `SELECT memory_answers FROM gameserver_links WHERE server = ? AND clean_streak >= ?`,
		clear: `UPDATE gameserver_links SET memory_answers = 0 WHERE server = ?`,
		params: [minCleanReports],
	});
}

export function closeRefused(server: string, nowSeconds: number, quietSince: number): Closed | null {
	return closeAlert(server, 'refused', nowSeconds, {
		holds: `SELECT 1 AS held FROM gameserver_links WHERE server = ? AND (refused_last_at IS NULL OR refused_last_at <= ?)`,
		clear: `UPDATE gameserver_links SET refused_bad_signature = 0, refused_clock_skew = 0 WHERE server = ?`,
		params: [quietSince],
	});
}
