import { postGameserverReportRoute } from '@/features/gameserver/adapters/next/reportRoute';
import { withApiLogging } from '@/platform/nextRouteLogging';

export const runtime = 'nodejs';

export const POST = withApiLogging(postGameserverReportRoute, { name: 'api.gameserver.report', omitIp: true });
