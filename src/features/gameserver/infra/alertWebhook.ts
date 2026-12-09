import { logger } from '@/platform/logger';

const WEBHOOK_TIMEOUT_MS = 5000;

/** Posts to the alert channel's Discord webhook, or logs the text when none is set. Never throws. */
export async function postLinkAlert(text: string): Promise<void> {
	const url = process.env.ALERT_DISCORD_WEBHOOK_URL?.trim();
	if (!url) {
		logger.warn({ text }, 'gameserver_link_alert');
		return;
	}

	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
			signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
		});
		await response.arrayBuffer().catch(() => undefined);
		if (response.ok) logger.info({ text }, 'gameserver_link_alert_sent');
		else logger.error({ status: response.status, text }, 'gameserver_link_alert_failed');
	} catch (error: unknown) {
		// The error's message can carry the webhook address, which holds its token.
		const reason = error instanceof Error ? error.name : 'unknown';
		logger.error({ reason, text }, 'gameserver_link_alert_failed');
	}
}
