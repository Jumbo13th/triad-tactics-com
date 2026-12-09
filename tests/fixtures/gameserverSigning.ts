import { createHash, createHmac } from 'node:crypto';
import type { NextRequest } from 'next/server';

// Requests signed the way the game hosts' verification program signs them (ll-verify/1),
// built from the protocol text rather than the site's own helpers.

export const VECTOR_KEY = 'test-key-0123456789abcdef0123456789ab';
export const SERVER = 'server-1';
export const OTHER_SERVER = 'server-2';
export const OTHER_KEY = 'another-key-for-server-2-0123456789abcdef';

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const V2_BODY =
	'{"version":"v1.2.3","fromMemory":2,"unavailable":1,"localRefused":0,"failures":{"connect":0,"timeout":1,"status":0,"invalid":0,"refused":0,"capped":0}}';

export const VECTORS = [
	{
		id: 'V1',
		method: 'GET',
		path: '/api/gameserver/player?arma_id=6f1c2b7e-4b0a-4f1e-9c3d-2a5b8e7f9a10',
		timestamp: '1796774400',
		contentSha256: EMPTY_SHA256,
		signature: '04a5e784828be05e0f38bbd6af748f08a3dbeb71d6566f75a049fe63263838d9',
	},
	{
		id: 'V2',
		method: 'POST',
		path: '/api/gameserver/report',
		timestamp: '1796774430',
		contentSha256: 'ed5a6cd237f0e3edd3f2c8fbf96204ad56d3b20ec70002bb841305d8f7c1a31b',
		signature: 'cf5f31997829968da9ea291c8bab54e81675977bf3e303f7bda9f567e8c13045',
	},
	{
		id: 'V3',
		method: 'GET',
		path: '/api/gameserver/player',
		timestamp: '1796774460',
		contentSha256: EMPTY_SHA256,
		signature: 'bc4194a75f4aba6855afc897975d03c788e5e4823c3926b8748721c039f7c4e6',
	},
] as const;

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function sign(key: string, server: string, method: string, path: string, timestamp: string, contentSha256: string): string {
	const canonical = `ll-verify/1\n${server}\n${method}\n${path}\n${timestamp}\n${contentSha256}`;
	return createHmac('sha256', key).update(canonical).digest('hex');
}

export type GameserverSignOptions = {
	server?: string;
	key?: string;
	timestamp?: number | string;
	contentSha256?: string;
	signature?: string;
	/** null leaves the header out. */
	contentLength?: string | null;
	signedPath?: string;
	headers?: Record<string, string>;
	omit?: string[];
};

export function signedGameserverRequest(
	RequestClass: typeof NextRequest,
	method: 'GET' | 'POST',
	path: string,
	body?: string | Buffer,
	options: GameserverSignOptions = {}
): NextRequest {
	const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : (body ?? Buffer.alloc(0));
	const server = options.server ?? SERVER;
	const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
	const contentSha256 = options.contentSha256 ?? sha256(payload);
	const headers: Record<string, string> = {
		'x-ll-server': server,
		'x-ll-timestamp': timestamp,
		'x-ll-content-sha256': contentSha256,
		'x-ll-signature':
			options.signature ??
			sign(options.key ?? VECTOR_KEY, server, method, options.signedPath ?? path, timestamp, contentSha256),
		...options.headers,
	};
	if (method === 'POST') {
		const length = options.contentLength === undefined ? String(payload.length) : options.contentLength;
		if (length !== null) headers['content-length'] = length;
		headers['content-type'] = 'application/json';
	}
	for (const name of options.omit ?? []) delete headers[name];
	return new RequestClass(`http://localhost${path}`, {
		method,
		headers,
		body: method === 'GET' ? undefined : new Uint8Array(payload),
	});
}

export function reportBody(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		version: 'v1.0.0',
		fromMemory: 0,
		unavailable: 0,
		localRefused: 0,
		failures: { connect: 0, timeout: 0, status: 0, invalid: 0, refused: 0, capped: 0 },
		...overrides,
	});
}
