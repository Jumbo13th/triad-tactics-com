import type { GameserverPlayer, GameserverUnitListItem } from './domain/types';
import type { GameserverLink, LinkAlertState, LinkCondition } from './domain/linkAlerts';
import type { GameserverReport, RefusalKind } from './domain/protocol';

export type GameserverPlayerRepo = {
	getPlayerByArmaId: (input: { armaId: string }) => GameserverPlayer | null;
	getAllUnits: () => GameserverUnitListItem[];
};

export type GetGameserverPlayerDeps = {
	repo: Pick<GameserverPlayerRepo, 'getPlayerByArmaId'>;
};

export type GetGameserverUnitsDeps = {
	repo: Pick<GameserverPlayerRepo, 'getAllUnits'>;
};

export type SaveReportInput = {
	server: string;
	/** The server's X-LL-Timestamp. */
	timestamp: number;
	receivedAt: number;
	report: GameserverReport;
	minIntervalSeconds: number;
	/** Reports this far apart or more break the run counted for recovery. */
	streakGapSeconds: number;
};

export type GameserverLinkRepo = {
	/** One conditional write: `stale` and `too_soon` leave the database untouched. */
	saveReport: (input: SaveReportInput) => 'accepted' | 'stale' | 'too_soon';
	/** Records this run and answers since when the check has run without a gap longer than `maxGapSeconds`. */
	markCheckRun: (nowSeconds: number, maxGapSeconds: number) => number;
	/** Of these servers, those that have reported or had a signature refused. */
	listLinks: (servers: string[]) => GameserverLink[];
	findAlert: (server: string, condition: LinkCondition) => LinkAlertState;
	/** True only for the caller that switched it from closed to open while the stored readings still showed it. */
	openSilent: (server: string, nowSeconds: number, silenceSeconds: number) => boolean;
	openMemory: (server: string, nowSeconds: number) => boolean;
	openRefused: (server: string, nowSeconds: number) => boolean;
	/** True only for the caller allowed to post the open alert. */
	claimAlert: (server: string, condition: LinkCondition, nowSeconds: number, cooldownSeconds: number) => boolean;
	/** null when it was not open or new reports or refusals arrived since it was judged recovered. */
	closeSilent: (server: string, nowSeconds: number) => { alerted: boolean } | null;
	/** `memoryAnswers`: how many checks were answered from memory while it was open. */
	closeMemory: (server: string, nowSeconds: number, minCleanReports: number) => { alerted: boolean; memoryAnswers: number } | null;
	closeRefused: (server: string, nowSeconds: number, quietSince: number) => { alerted: boolean } | null;
};

export type AcceptReportDeps = {
	repo: Pick<GameserverLinkRepo, 'saveReport'>;
	nowSeconds: () => number;
};

export type CheckGameserverLinksDeps = {
	repo: GameserverLinkRepo;
	configuredServers: () => string[];
	/** Writes every pending refusal now, outside the once-a-minute limit of request-time writes. */
	flushRefusals: (nowSeconds: number) => void;
	/** Never throws: a failed post is logged by the implementation. */
	notify: (text: string) => Promise<void>;
	nowSeconds: () => number;
};

export type GameserverAuthDeps = {
	signingKeys: () => ReadonlyMap<string, string>;
	countRefusal: (server: string, kind: RefusalKind, nowSeconds: number) => void;
	nowSeconds: () => number;
};
