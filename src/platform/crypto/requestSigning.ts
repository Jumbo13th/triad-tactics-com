import { createHmac } from 'node:crypto';

export type SignedRequestFields = {
	protocol: string;
	server: string;
	method: string;
	/** Path from the root of the host, with its query as sent and no `?` when there is none. */
	path: string;
	timestamp: string;
	contentSha256: string;
};

/** The six fields joined with a single line feed, with no final line feed. */
export function canonicalRequestString(fields: SignedRequestFields): string {
	return [fields.protocol, fields.server, fields.method, fields.path, fields.timestamp, fields.contentSha256].join('\n');
}

export function hmacSha256Hex(key: string, message: string): string {
	return createHmac('sha256', Buffer.from(key, 'utf8')).update(message, 'utf8').digest('hex');
}

const SIGNING_KEY_MIN_LENGTH = 32;

const SIGNING_KEY_NAME_PATTERN = /^[a-z0-9-]{1,64}$/;

export type ParsedSigningKeys = {
	keys: Map<string, string>;
	/** 1-based positions of the entries that were skipped. */
	malformed: number[];
};

/**
 * Parses `name:key,name:key`. An entry with a bad name, a short key or a name already taken is
 * skipped and reported by position, so one mistake never takes the other servers down.
 */
export function parseSigningKeys(raw: string | undefined): ParsedSigningKeys {
	const keys = new Map<string, string>();
	const malformed: number[] = [];
	const entries = (raw ?? '').split(',');
	if (entries.length === 1 && entries[0].trim() === '') return { keys, malformed };

	entries.forEach((entry, index) => {
		const separator = entry.indexOf(':');
		const name = separator < 0 ? '' : entry.slice(0, separator).trim();
		const key = separator < 0 ? '' : entry.slice(separator + 1).trim();
		if (!SIGNING_KEY_NAME_PATTERN.test(name) || [...key].length < SIGNING_KEY_MIN_LENGTH || keys.has(name)) {
			malformed.push(index + 1);
			return;
		}
		keys.set(name, key);
	});
	return { keys, malformed };
}
