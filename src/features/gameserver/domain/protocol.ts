import { z } from 'zod';

// ll-verify/1: what each game host's verification program signs its requests with. The full
// reference ships with Lite Lobby as specs/008-verification-proxy/contracts/verification-protocol.md.

export const VERIFY_PROTOCOL = 'll-verify/1';
export const CLOCK_SKEW_SECONDS = 300;
export const REQUEST_MAX_BYTES = 1024;
export const REPORT_MIN_INTERVAL_SECONDS = 10;

const count = z.int().min(0);

export const gameserverReportSchema = z.strictObject({
	version: z.string().regex(/^v\d+\.\d+\.\d+$/),
	fromMemory: count,
	unavailable: count,
	localRefused: count,
	failures: z.strictObject({
		connect: count,
		timeout: count,
		status: count,
		invalid: count,
		refused: count,
		capped: count,
	}),
});
export type GameserverReport = z.infer<typeof gameserverReportSchema>;

export type RefusalKind = 'bad_signature' | 'clock_skew';
