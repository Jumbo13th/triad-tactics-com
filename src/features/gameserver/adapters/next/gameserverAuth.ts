import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { canonicalRequestString, hmacSha256Hex } from '@/platform/crypto/requestSigning';
import { secretEquals } from '@/platform/crypto/secretCompare';
import { errorToLogObject, logger } from '@/platform/logger';
import { addRequestLogFields } from '@/platform/requestContext';
import { gameserverAuthDeps as deps } from '../../deps';
import { CLOCK_SKEW_SECONDS, REQUEST_MAX_BYTES, VERIFY_PROTOCOL } from '../../domain/protocol';

export type SignedGameserver = { method: 'signed'; server: string; timestamp: number; contentSha256: string };
export type GameserverCaller = SignedGameserver | { method: 'shared' };

type AuthResult<C> = { ok: true; caller: C } | { ok: false; status: 401 | 413 };
type Handler<C> = (caller: C) => NextResponse | Promise<NextResponse>;

const SERVER_PATTERN = /^[a-z0-9-]{1,64}$/;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const LENGTH_PATTERN = /^[0-9]{1,10}$/;

// An unknown name is still signed, with this key, so a refusal takes as long as a known name's.
const UNKNOWN_SERVER_KEY = randomBytes(32).toString('hex');

function carriesSignature(request: NextRequest): boolean {
	for (const name of request.headers.keys()) {
		if (name.toLowerCase().startsWith('x-ll-')) return true;
	}
	return false;
}

function refuse(refusal: string, server?: string): { ok: false; status: 401 } {
	addRequestLogFields({ auth: 'refused', refusal, ...(server ? { server } : {}) });
	return { ok: false, status: 401 };
}

// Checked in the order ll-verify/1 sets, from the headers alone, before any body is read.
function verifySignature(request: NextRequest): AuthResult<SignedGameserver> {
	const server = request.headers.get('x-ll-server') ?? '';
	const timestamp = request.headers.get('x-ll-timestamp') ?? '';
	const contentSha256 = request.headers.get('x-ll-content-sha256') ?? '';
	const signature = request.headers.get('x-ll-signature') ?? '';
	if (
		!SERVER_PATTERN.test(server) ||
		!TIMESTAMP_PATTERN.test(timestamp) ||
		!SHA256_HEX_PATTERN.test(contentSha256) ||
		!SHA256_HEX_PATTERN.test(signature)
	) {
		return refuse('malformed');
	}

	const key = deps.signingKeys().get(server);
	const url = new URL(request.url);
	const expected = hmacSha256Hex(
		key ?? UNKNOWN_SERVER_KEY,
		canonicalRequestString({
			protocol: VERIFY_PROTOCOL,
			server,
			method: request.method,
			path: url.pathname + url.search,
			timestamp,
			contentSha256,
		})
	);
	const signatureMatches = secretEquals(signature, expected);
	if (key === undefined) return refuse('unknown_server');

	// Only a request signed with the right key is blamed on the clock; anything else is the key.
	const nowSeconds = deps.nowSeconds();
	const timeIsOff = Math.abs(nowSeconds - Number(timestamp)) > CLOCK_SKEW_SECONDS;
	if (timeIsOff || !signatureMatches) {
		const kind = signatureMatches ? 'clock_skew' : 'bad_signature';
		deps.countRefusal(server, kind, nowSeconds);
		return refuse(kind, server);
	}

	// After the signature, so a 413 never tells a known name from an unknown one.
	if (request.method === 'POST') {
		const length = request.headers.get('content-length') ?? '';
		if (!LENGTH_PATTERN.test(length) || Number(length) > REQUEST_MAX_BYTES) {
			addRequestLogFields({ auth: 'signed', refusal: 'too_large', server });
			return { ok: false, status: 413 };
		}
	}

	addRequestLogFields({ auth: 'signed', server });
	return { ok: true, caller: { method: 'signed', server, timestamp: Number(timestamp), contentSha256 } };
}

// The query-string form stays for game servers that still call the site directly: the game's
// REST client cannot set headers. An empty GAMESERVER_API_SECRET turns this path off.
function verifySharedSecret(request: NextRequest): AuthResult<{ method: 'shared' }> {
	const secret = process.env.GAMESERVER_API_SECRET?.trim();
	if (!secret) return refuse('shared_secret_off');

	const header = request.headers.get('authorization') || request.headers.get('x-gameserver-secret');
	const bearer = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
	const token = (bearer || request.nextUrl.searchParams.get('secret') || '').trim();
	if (!secretEquals(token, secret)) return refuse('shared_secret');

	addRequestLogFields({ auth: 'shared' });
	return { ok: true, caller: { method: 'shared' } };
}

function refusalResponse(status: 401 | 413): NextResponse {
	return NextResponse.json({ error: status === 401 ? 'unauthorized' : 'too_large' }, { status });
}

async function answer<C>(
	request: NextRequest,
	authenticate: (request: NextRequest) => AuthResult<C>,
	failureLog: string,
	handler: Handler<C>
): Promise<NextResponse> {
	let response: NextResponse;
	try {
		const auth = authenticate(request);
		response = auth.ok ? await handler(auth.caller) : refusalResponse(auth.status);
	} catch (error: unknown) {
		logger.error({ ...errorToLogObject(error) }, failureLog);
		response = NextResponse.json({ error: 'server_error' }, { status: 500 });
	}
	response.headers.set('Cache-Control', 'private, no-store');
	return response;
}

/** A request carrying any X-LL- header is judged by its signature alone, never by the shared secret. */
export function answerGameserver(request: NextRequest, failureLog: string, handler: Handler<GameserverCaller>): Promise<NextResponse> {
	return answer<GameserverCaller>(
		request,
		(r) => (carriesSignature(r) ? verifySignature(r) : verifySharedSecret(r)),
		failureLog,
		handler
	);
}

export function answerSignedGameserver(request: NextRequest, failureLog: string, handler: Handler<SignedGameserver>): Promise<NextResponse> {
	return answer<SignedGameserver>(
		request,
		(r) => (carriesSignature(r) ? verifySignature(r) : refuse('unsigned')),
		failureLog,
		handler
	);
}
