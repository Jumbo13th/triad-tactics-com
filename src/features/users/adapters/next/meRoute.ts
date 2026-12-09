import { NextRequest, NextResponse } from 'next/server';
import { STEAM_SESSION_COOKIE } from '@/features/steamAuth/sessionCookie';
import { steamAuthDeps } from '@/features/steamAuth/deps';
import { getUserStatus } from '@/features/users/useCases/getUserStatus';
import type { MeStatus, ShellStatus, UserStatus } from '@/features/users/domain/api';
import { statsDeps } from '@/features/stats/deps';
import { getStatsVisibility } from '@/features/stats/useCases/statsVisibility';
import { getCurrentGameDeps } from '@/features/games/deps';
import { getCurrentGame } from '@/features/games/useCases/getCurrentGame';
import { steamGateDenial } from '@/platform/apiGates';
import { errorToLogObject, logger } from '@/platform/logger';

function shellField<T>(field: keyof ShellStatus, fallback: T, read: () => T): T {
	try {
		return read();
	} catch (error: unknown) {
		logger.error({ ...errorToLogObject(error), field }, 'me_shell_field_failed');
		return fallback;
	}
}

// Each field carries what the endpoint that used to serve it would answer this session,
// so the shell shows nothing its account state could not already fetch.
function getShellStatus(status: UserStatus): ShellStatus {
	return {
		statsVisible: steamGateDenial('/api/stats/visibility', status)
			? false
			: shellField('statsVisible', false, () => !getStatsVisibility(statsDeps).hidden),
		currentGame: steamGateDenial('/api/games/current', status)
			? null
			: shellField('currentGame', null, () => getCurrentGame(getCurrentGameDeps))
	};
}

export async function getUserMeRoute(request: NextRequest): Promise<NextResponse> {
	const sid = request.cookies.get(STEAM_SESSION_COOKIE)?.value ?? null;
	const status = getUserStatus(steamAuthDeps, sid);
	const body: MeStatus = { ...status, shell: getShellStatus(status) };
	return NextResponse.json(body);
}
