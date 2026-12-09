import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { logger } from '@/platform/logger';
import { withApiLogging } from '@/platform/nextRouteLogging';
import { addRequestLogFields } from '@/platform/requestContext';

function captureLogs() {
	const lines: { bindings: Record<string, unknown>; fields: Record<string, unknown>; msg: string }[] = [];
	vi.spyOn(logger, 'child').mockImplementation(((bindings: Record<string, unknown>) => {
		const record = (fieldsOrMsg: unknown, msg?: string) => {
			if (typeof fieldsOrMsg === 'string') lines.push({ bindings, fields: {}, msg: fieldsOrMsg });
			else lines.push({ bindings, fields: fieldsOrMsg as Record<string, unknown>, msg: msg ?? '' });
		};
		return { info: record, error: record } as unknown as ReturnType<typeof logger.child>;
	}) as typeof logger.child);
	return lines;
}

function request() {
	return new NextRequest('http://localhost/api/example', { headers: { 'x-forwarded-for': '203.0.113.7' } });
}

describe('withApiLogging', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('logs the client address by default', async () => {
		const lines = captureLogs();
		await withApiLogging(() => Response.json({ ok: true }), { name: 'api.example' })(request());
		expect(lines[0].bindings.ip).toBe('203.0.113.7');
	});

	it('leaves the client address out when asked', async () => {
		const lines = captureLogs();
		await withApiLogging(() => Response.json({ ok: true }), { name: 'api.example', omitIp: true })(request());
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(line.bindings).not.toHaveProperty('ip', expect.anything());
			expect(JSON.stringify(line)).not.toContain('203.0.113.7');
		}
	});

	it('adds fields the handler records to request_end', async () => {
		const lines = captureLogs();
		await withApiLogging(
			() => {
				addRequestLogFields({ auth: 'signed', server: 'server-1' });
				return Response.json({ ok: true });
			},
			{ name: 'api.example', omitIp: true }
		)(request());
		const end = lines.find((l) => l.msg === 'request_end');
		expect(end?.fields).toMatchObject({ auth: 'signed', server: 'server-1', status: 200 });
	});
});
