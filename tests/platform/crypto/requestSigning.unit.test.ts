import { describe, expect, it } from 'vitest';
import { canonicalRequestString, hmacSha256Hex, parseSigningKeys } from '@/platform/crypto/requestSigning';
import { SERVER, V2_BODY, VECTORS, VECTOR_KEY, sha256 } from '../../fixtures/gameserverSigning';

describe('ll-verify/1 signing helpers', () => {
	it.each(VECTORS)('signs test vector $id', (vector) => {
		const canonical = canonicalRequestString({
			protocol: 'll-verify/1',
			server: SERVER,
			method: vector.method,
			path: vector.path,
			timestamp: vector.timestamp,
			contentSha256: vector.contentSha256,
		});
		expect(hmacSha256Hex(VECTOR_KEY, canonical)).toBe(vector.signature);
	});

	it('hashes the V2 body to its vector', () => {
		expect(Buffer.byteLength(V2_BODY)).toBe(151);
		expect(sha256(V2_BODY)).toBe(VECTORS[1].contentSha256);
	});

	it('joins six fields with line feeds and no final one', () => {
		const canonical = canonicalRequestString({
			protocol: 'p',
			server: 's',
			method: 'GET',
			path: '/x',
			timestamp: '1',
			contentSha256: 'h',
		});
		expect(canonical).toBe('p\ns\nGET\n/x\n1\nh');
	});
});

describe('parseSigningKeys', () => {
	const key = 'k'.repeat(32);

	it('reads name:key pairs', () => {
		const { keys, malformed } = parseSigningKeys(`server-1:${key}, server-2 : ${key}x`);
		expect([...keys]).toEqual([
			['server-1', key],
			['server-2', `${key}x`],
		]);
		expect(malformed).toEqual([]);
	});

	it('keeps a colon inside the key', () => {
		const { keys } = parseSigningKeys(`server-1:${key}:more`);
		expect(keys.get('server-1')).toBe(`${key}:more`);
	});

	it('skips malformed entries and reports only their positions', () => {
		const { keys, malformed } = parseSigningKeys(
			[`server-1:${key}`, `Server-2:${key}`, `server-3:short`, `no-separator`, `server-1:${key}y`, `${'a'.repeat(65)}:${key}`, `server-4:${key}`].join(',')
		);
		expect([...keys.keys()]).toEqual(['server-1', 'server-4']);
		expect(malformed).toEqual([2, 3, 4, 5, 6]);
	});

	it('counts characters, not bytes, toward the minimum length', () => {
		expect(parseSigningKeys(`server-1:${'é'.repeat(31)}`).keys.size).toBe(0);
		expect(parseSigningKeys(`server-1:${'é'.repeat(32)}`).keys.size).toBe(1);
	});

	it('treats an empty or missing value as no keys', () => {
		expect(parseSigningKeys('')).toEqual({ keys: new Map(), malformed: [] });
		expect(parseSigningKeys('  ')).toEqual({ keys: new Map(), malformed: [] });
		expect(parseSigningKeys(undefined)).toEqual({ keys: new Map(), malformed: [] });
	});
});
