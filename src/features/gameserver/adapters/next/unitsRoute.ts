import { NextRequest, NextResponse } from 'next/server';
import { getGameserverUnits } from '../../useCases/getGameserverUnits';
import { getGameserverUnitsDeps } from '../../deps';
import { answerGameserver } from './gameserverAuth';

export function getGameserverUnitsRoute(request: NextRequest): Promise<NextResponse> {
	return answerGameserver(request, 'gameserver_units_lookup_failed', () =>
		NextResponse.json(getGameserverUnits(getGameserverUnitsDeps))
	);
}
