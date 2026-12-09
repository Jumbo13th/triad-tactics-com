import { logger } from '@/platform/logger';
import { checkGameserverLinksDeps } from '../../deps';
import { checkGameserverLinks } from '../../useCases/checkGameserverLinks';

export async function runGameserverLinkCheck(): Promise<void> {
	const summary = await checkGameserverLinks(checkGameserverLinksDeps);
	if (summary.alerts > 0 || summary.recoveries > 0) logger.info(summary, 'gameserver_link_check');
}
