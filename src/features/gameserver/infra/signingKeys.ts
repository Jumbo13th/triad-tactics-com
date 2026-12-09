import { parseSigningKeys } from '@/platform/crypto/requestSigning';
import { logger } from '@/platform/logger';

let cached: { raw: string; keys: ReadonlyMap<string, string> } | null = null;

/** Parsed again only when the variable changes, so a bad entry is logged once, by position only. */
export function getSigningKeys(): ReadonlyMap<string, string> {
	const raw = process.env.GAMESERVER_SIGNING_KEYS ?? '';
	if (cached?.raw === raw) return cached.keys;

	const { keys, malformed } = parseSigningKeys(raw);
	for (const entry of malformed) logger.warn({ entry }, 'gameserver_signing_key_skipped');
	cached = { raw, keys };
	return keys;
}

export function configuredServers(): string[] {
	return [...getSigningKeys().keys()];
}
