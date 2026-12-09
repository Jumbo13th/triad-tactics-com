import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { addRequestLogFields } from '@/platform/requestContext';
import { acceptReportDeps } from '../../deps';
import { REQUEST_MAX_BYTES, gameserverReportSchema } from '../../domain/protocol';
import { acceptReport } from '../../useCases/acceptReport';
import { answerSignedGameserver } from './gameserverAuth';

function parseJson(body: Buffer): unknown {
	try {
		return JSON.parse(body.toString('utf8')) as unknown;
	} catch {
		return undefined;
	}
}

function badRequest(): NextResponse {
	return NextResponse.json({ error: 'bad_request' }, { status: 400 });
}

export function postGameserverReportRoute(request: NextRequest): Promise<NextResponse> {
	return answerSignedGameserver(request, 'gameserver_report_failed', async (caller) => {
		const body = Buffer.from(await request.arrayBuffer());
		// Content-Length was checked before reading; this catches a body longer than it said.
		if (body.length > REQUEST_MAX_BYTES) return NextResponse.json({ error: 'too_large' }, { status: 413 });
		if (createHash('sha256').update(body).digest('hex') !== caller.contentSha256) return badRequest();

		const parsed = gameserverReportSchema.safeParse(parseJson(body));
		if (!parsed.success) return badRequest();

		const result = acceptReport(acceptReportDeps, {
			server: caller.server,
			timestamp: caller.timestamp,
			report: parsed.data,
		});
		addRequestLogFields({ report: result });
		switch (result) {
			case 'accepted':
				return new NextResponse(null, { status: 204 });
			case 'stale':
				return NextResponse.json({ error: 'stale_timestamp' }, { status: 409 });
			case 'too_soon':
				return NextResponse.json({ error: 'too_frequent' }, { status: 429 });
		}
	});
}
