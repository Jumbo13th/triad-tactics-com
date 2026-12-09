import { NextRequest, NextResponse } from 'next/server';
import type { ApiLoggingOptions, RouteHandler } from './nextRouteLogging';
import { withApiLogging } from './nextRouteLogging';
import { errorToLogObject, logger } from './logger';
import { isConfirmedByAccessLevel, type UserStatus } from '../features/users/domain/api';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const API_PREFIX = '/api/';
const ADMIN_API_PREFIX = '/api/admin';
const STEAM_AUTH_API_PREFIX = '/api/auth/steam/';
const CALLSIGN_API_PREFIX = '/api/callsign/';
const DISCORD_API_PREFIX = '/api/auth/discord';
const USER_STATUS_API_PATH = '/api/me';

function jsonError(error: string, status: number): Response {
	return NextResponse.json({ error }, { status });
}

function isEdgeRuntime(): boolean {
	return process.env.NEXT_RUNTIME === 'edge';
}

function isSafeMethod(method: string): boolean {
	return SAFE_HTTP_METHODS.has(method.toUpperCase());
}

function isApiPath(pathname: string): boolean {
	return pathname.startsWith(API_PREFIX);
}

function isAdminApiPath(pathname: string): boolean {
	return pathname.startsWith(ADMIN_API_PREFIX);
}

function isSteamAuthApiPath(pathname: string): boolean {
	return pathname.startsWith(STEAM_AUTH_API_PREFIX);
}

function isCallsignApiPath(pathname: string): boolean {
	return pathname.startsWith(CALLSIGN_API_PREFIX);
}

function isDiscordApiPath(pathname: string): boolean {
	return pathname.startsWith(DISCORD_API_PREFIX);
}

function getExpectedOrigin(request: NextRequest): string {
	const url = new URL(request.url);
	const forwardedProto = request.headers.get('x-forwarded-proto');
	const forwardedHost = request.headers.get('x-forwarded-host');
	if (forwardedProto && forwardedHost) {
		return `${forwardedProto}://${forwardedHost}`;
	}

	return url.origin;
}

function getOriginFromHeaderValue(value: string): string | null {
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

function enforceSameOriginForAdminMutations(request: NextRequest): Response | null {
	if (isEdgeRuntime()) return null;

	const pathname = request.nextUrl.pathname;
	if (!isAdminApiPath(pathname)) return null;
	if (isSafeMethod(request.method)) return null;

	const expectedOrigin = getExpectedOrigin(request);
	const originHeader = request.headers.get('origin');
	if (originHeader) return originHeader === expectedOrigin ? null : jsonError('csrf', 403);

	const refererHeader = request.headers.get('referer');
	if (refererHeader) {
		const refererOrigin = getOriginFromHeaderValue(refererHeader);
		if (refererOrigin && refererOrigin === expectedOrigin) return null;
	}

	return jsonError('csrf', 403);
}

function isAllowedDuringRenameBlock(pathname: string): boolean {
	if (isSteamAuthApiPath(pathname)) return true;
	if (isDiscordApiPath(pathname)) return true;
	if (pathname === USER_STATUS_API_PATH) return true;
	if (pathname === '/api/rename') return true;
	if (isCallsignApiPath(pathname)) return true;
	return false;
}

function isAllowedDuringApplyRequired(pathname: string): boolean {
	if (isSteamAuthApiPath(pathname)) return true;
	if (isDiscordApiPath(pathname)) return true;
	if (pathname === USER_STATUS_API_PATH) return true;
	if (pathname === '/api/submit') return true;
	if (isCallsignApiPath(pathname)) return true;
	return false;
}

function isAllowedDuringConfirmationPending(pathname: string): boolean {
	if (isSteamAuthApiPath(pathname)) return true;
	if (pathname === USER_STATUS_API_PATH) return true;
	return false;
}

function isAllowedDuringArmaIdRequired(pathname: string): boolean {
	if (isSteamAuthApiPath(pathname)) return true;
	if (pathname === USER_STATUS_API_PATH) return true;
	if (pathname === '/api/arma-id') return true;
	return false;
}

function isAllowedDuringSiteBan(pathname: string): boolean {
	if (isSteamAuthApiPath(pathname)) return true;
	if (pathname === USER_STATUS_API_PATH) return true;
	if (pathname === '/api/me/sanctions') return true;
	if (pathname === '/api/sanctions') return true;
	return false;
}

export type SteamGateDenial = {
	error: 'steam_required' | 'rename_required' | 'application_required' | 'forbidden' | 'arma_id_required' | 'site_banned';
	status: 401 | 403 | 409;
};

// Pure, so /api/me can answer for another endpoint exactly as that endpoint's gate would.
export function steamGateDenial(pathname: string, status: UserStatus): SteamGateDenial | null {
	if (!isApiPath(pathname)) return null;
	if (isAdminApiPath(pathname)) return null;

	if (!status.connected) return isCallsignApiPath(pathname) ? { error: 'steam_required', status: 401 } : null;

	if (status.renameRequired && !status.hasPendingRenameRequest) {
		return isAllowedDuringRenameBlock(pathname) ? null : { error: 'rename_required', status: 409 };
	}

	if (!status.hasExisting) {
		return isAllowedDuringApplyRequired(pathname) ? null : { error: 'application_required', status: 409 };
	}

	if (!isConfirmedByAccessLevel(status.accessLevel)) {
		return isAllowedDuringConfirmationPending(pathname) ? null : { error: 'forbidden', status: 403 };
	}

	if (status.armaGuidRequired) {
		return isAllowedDuringArmaIdRequired(pathname) ? null : { error: 'arma_id_required', status: 409 };
	}

	if (status.siteBanned === true && !isAllowedDuringSiteBan(pathname)) {
		return { error: 'site_banned', status: 403 };
	}

	return null;
}

export async function enforceSteamGatesForApi(request: NextRequest): Promise<Response | null> {
	if (isEdgeRuntime()) return null;

	const pathname = request.nextUrl.pathname;
	if (!isApiPath(pathname)) return null;
	if (isAdminApiPath(pathname)) return null;

	try {
		const { STEAM_SESSION_COOKIE } = await import('../features/steamAuth/sessionCookie');
		const { steamAuthDeps } = await import('../features/steamAuth/deps');
		const { getUserStatus } = await import('../features/users/useCases/getUserStatus');

		const sid = request.cookies.get(STEAM_SESSION_COOKIE)?.value ?? null;
		const denial = steamGateDenial(pathname, getUserStatus(steamAuthDeps, sid));
		return denial ? jsonError(denial.error, denial.status) : null;
	} catch (error) {
		// Fail CLOSED: an exception here (DB fault, import failure, etc.) must not
		// silently bypass the authentication/ban gates. Deny the request instead
		// of letting it fall through to the handler.
		logger.error({ ...errorToLogObject(error), pathname }, 'api_gate_evaluation_failed');
		return jsonError('server_error', 500);
	}
}

export function withApiGuards<TArgs extends unknown[]>(
	handler: RouteHandler<TArgs>,
	options: ApiLoggingOptions
): RouteHandler<TArgs> {
	return withApiLogging(async (request: NextRequest, ...args: TArgs) => {
		return (
			enforceSameOriginForAdminMutations(request) ??
			(await enforceSteamGatesForApi(request)) ??
			(await handler(request, ...args))
		);
	}, options);
}
