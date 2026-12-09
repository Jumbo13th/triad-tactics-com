import { CLOCK_SKEW_SECONDS } from './protocol';

// A server reports every 30 seconds, so 90 seconds is three missed reports.
export const SILENCE_SECONDS = 90;
// The cron job waits 60 s after each whole run, and a run can spend several 5 s webhook posts;
// only a longer gap between checks means the site itself was down.
export const CHECK_GAP_SECONDS = 240;
export const ALERT_COOLDOWN_SECONDS = 600;
export const RECOVERY_REPORTS = 2;
export const REFUSAL_QUIET_SECONDS = 300;
export const REFUSAL_WRITE_INTERVAL_SECONDS = 60;

export const linkConditions = ['silent', 'memory', 'refused'] as const;
export type LinkCondition = (typeof linkConditions)[number];

/** A configured server that has reported or had a signature refused. */
export type GameserverLink = {
	server: string;
	/** null until a report is accepted: only refusals are judged before that. */
	lastReportAt: number | null;
	reportStreak: number;
	cleanStreak: number;
	memoryAnswers: number;
	refusedBadSignature: number;
	refusedClockSkew: number;
	refusedLastAt: number | null;
};

export type LinkAlertState = {
	open: boolean;
	alerted: boolean;
	openedAt: number | null;
};

const VERIFY_ON_ADVICE = 'An admin should run `/verify on` there to re-check every connected player.';

// Alert text carries the server name, numbers and fixed sentences only.
export function alertText(condition: LinkCondition, link: GameserverLink, silentSeconds: number): string {
	const name = `**${link.server}**`;
	switch (condition) {
		case 'silent':
			return `Game server ${name} has not reported for ${silentSeconds} seconds. Its verification program may be stopped or unable to reach the website.`;
		case 'memory':
			return `Game server ${name} is answering player checks from memory (${link.memoryAnswers} so far): its verification program cannot reach the website.`;
		case 'refused':
			return `The website refused signed requests from game server ${name}: wrong signature ${link.refusedBadSignature}, clock more than ${CLOCK_SKEW_SECONDS} seconds off ${link.refusedClockSkew}.`;
	}
}

export function recoveryText(condition: LinkCondition, server: string): string {
	const name = `**${server}**`;
	switch (condition) {
		case 'silent':
			return `Game server ${name} is reporting again.`;
		case 'memory':
			return `Game server ${name} reaches the website again. ${VERIFY_ON_ADVICE}`;
		case 'refused':
			// While refused, the program let players in from memory, and its own counts of that may never arrive.
			return `The website has refused no signed request from game server ${name} for ${REFUSAL_QUIET_SECONDS / 60} minutes. ${VERIFY_ON_ADVICE}`;
	}
}

/** Ends an answers-from-memory episode whose alert the cooldown held back. */
export function memoryEpisodeText(server: string, memoryAnswers: number): string {
	return `Game server **${server}** answered player checks from memory (${memoryAnswers}) and reaches the website again. ${VERIFY_ON_ADVICE}`;
}
