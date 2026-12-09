import { describe, expect, it } from 'vitest';
import { PHASE_PRODUCTION_SERVER } from 'next/constants';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import nextConfig from '../../next.config';

// Mirrors how Next applies config headers: every matching rule in order, a later rule winning a key.
async function configHeadersFor(pathname: string): Promise<Map<string, string>> {
	const rules = (await nextConfig(PHASE_PRODUCTION_SERVER).headers?.()) ?? [];
	const headers = new Map<string, string>();
	for (const rule of rules) {
		const match = getPathMatch(rule.source, { strict: true, removeUnnamedParams: true });
		if (match(pathname) === false) continue;
		for (const header of rule.headers) headers.set(header.key.toLowerCase(), header.value);
	}
	return headers;
}

function maxAgeSeconds(cacheControl: string | undefined): number {
	const match = /(?:^|,)\s*max-age=(\d+)/.exec(cacheControl ?? '');
	return match ? Number(match[1]) : 0;
}

describe('next.config headers', () => {
	it('lets browsers keep the favicon for at least a day', async () => {
		const cacheControl = (await configHeadersFor('/favicon.ico')).get('cache-control');
		expect(cacheControl).toMatch(/\bpublic\b/);
		expect(maxAgeSeconds(cacheControl)).toBeGreaterThanOrEqual(24 * 60 * 60);
	});

	it('keeps game-server answers out of every cache', async () => {
		for (const pathname of ['/api/gameserver', '/api/gameserver/player', '/api/gameserver/season', '/api/gameserver/units']) {
			expect((await configHeadersFor(pathname)).get('cache-control')).toBe('private, no-store');
		}
	});

	it('leaves the Cache-Control of other routes to the routes', async () => {
		for (const pathname of ['/', '/en/games', '/api/me', '/api/games/current']) {
			expect((await configHeadersFor(pathname)).has('cache-control')).toBe(false);
		}
	});

	it('keeps the security headers on paths that get a Cache-Control rule', async () => {
		for (const pathname of ['/en/games', '/favicon.ico', '/api/gameserver/player']) {
			expect((await configHeadersFor(pathname)).get('x-content-type-options')).toBe('nosniff');
		}
	});
});
