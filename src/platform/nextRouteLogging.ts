import { NextRequest } from 'next/server';
import { createRequestId, errorToLogObject, logger } from './logger';
import { runWithRequestContext } from './requestContext';
import { getClientIp as resolveClientIp } from './net/clientIp';

export type RouteHandler<TArgs extends unknown[] = []> = (
	request: NextRequest,
	...args: TArgs
) => Response | Promise<Response>;

export type ApiLoggingOptions = {
	name: string;
	/**
	 * When true, attempts to attach steamid64 (if a Steam session exists)
	 * to the log context for this route.
	 */
	logSteamId?: boolean;
	/** Leaves the client address out of every line this route logs. */
	omitIp?: boolean;
};

function getClientIp(request: NextRequest): string | undefined {
	const ip = resolveClientIp(request);
	return ip === 'unknown' ? undefined : ip;
}

function truncate(text: string, maxLen: number): string {
	return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function isJsonResponse(response: Response): boolean {
	const contentType = response.headers.get('content-type') || '';
	return contentType.toLowerCase().includes('application/json');
}

async function getSteamId64FromSession(request: NextRequest): Promise<string | undefined> {
	// Safety: never try to run DB-backed identity lookups in edge runtime.
	if (process.env.NEXT_RUNTIME === 'edge') return undefined;

	try {
		const { STEAM_SESSION_COOKIE } = await import('../features/steamAuth/sessionCookie');
		const { steamAuthDeps } = await import('../features/steamAuth/deps');
		const { getSteamIdentity } = await import('../features/steamAuth/useCases/getSteamIdentity');
		const sid = request.cookies.get(STEAM_SESSION_COOKIE)?.value ?? null;
		const identity = getSteamIdentity(steamAuthDeps, sid);
		return identity.connected ? identity.steamid64 : undefined;
	} catch {
		return undefined;
	}
}

function safeSetHeader(response: Response, name: string, value: string): void {
	try {
		response.headers.set(name, value);
	} catch {
		// ignore (some runtimes may provide immutable headers)
	}
}

async function summarizeResponseForLog(response: Response): Promise<
	| { status: number; location?: string; errorBody?: string }
	| { status: number; location?: string }
> {
	const status = response.status;
	const location = response.headers.get('location') || undefined;

	// Only attempt to log bodies for error responses.
	if (status < 400) return { status, location };
	if (!isJsonResponse(response)) return { status, location };

	try {
		const cloned = response.clone();
		const text = await cloned.text();
		return { status, location, errorBody: truncate(text, 2048) };
	} catch {
		return { status, location };
	}
}

export function withApiLogging<TArgs extends unknown[]>(
	handler: RouteHandler<TArgs>,
	options: ApiLoggingOptions
): RouteHandler<TArgs> {
	return async (request: NextRequest, ...args: TArgs) => {
		const startedAt = Date.now();
		const requestId = request.headers.get('x-request-id') || createRequestId();
		const pathname = request.nextUrl.pathname;
		const steamid64 = options.logSteamId ? await getSteamId64FromSession(request) : undefined;

		const log = logger.child({
			requestId,
			route: options.name,
			method: request.method,
			path: pathname,
			ip: options.omitIp ? undefined : getClientIp(request),
			ua: request.headers.get('user-agent') || undefined,
			steamid64
		});

		log.info('request_start');

		const logFields: Record<string, unknown> = {};
		try {
			const response = await runWithRequestContext(
				{ requestId, route: options.name, logFields },
				() => handler(request, ...args)
			);
			const durationMs = Date.now() - startedAt;

			safeSetHeader(response, 'x-request-id', requestId);
			const summary = await summarizeResponseForLog(response);

			log.info({ ...logFields, ...summary, durationMs }, 'request_end');
			return response;
		} catch (error: unknown) {
			const durationMs = Date.now() - startedAt;
			log.error({ ...logFields, ...errorToLogObject(error), durationMs }, 'request_error');
			throw error;
		}
	};
}
