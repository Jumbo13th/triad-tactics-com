import { NextRequest, NextResponse } from 'next/server';
import { getGameserverPlayer } from '../../useCases/getGameserverPlayer';
import { getGameserverPlayerDeps } from '../../deps';
import { answerGameserver } from './gameserverAuth';

export function getGameserverPlayerRoute(request: NextRequest): Promise<NextResponse> {
	return answerGameserver(request, 'gameserver_player_lookup_failed', () => {
		const armaId = request.nextUrl.searchParams.get('arma_id');
		if (!armaId || !armaId.trim()) {
			return NextResponse.json({ error: 'arma_id_required' }, { status: 400 });
		}

		const result = getGameserverPlayer(getGameserverPlayerDeps, { armaId: armaId.trim() });

		if (!result.success) {
			return NextResponse.json({ error: result.error }, { status: 404 });
		}

		return NextResponse.json(result.player);
	});
}
