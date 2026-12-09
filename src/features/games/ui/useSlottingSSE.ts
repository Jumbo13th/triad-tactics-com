'use client';

import { useCallback, useEffect, useRef, useTransition } from 'react';
import { useRouter } from '@/i18n/routing';
import {
	createSlottingReloadScheduler,
	parseSlottingUpdate,
	type EpisodeRevisions,
	type SlottingReloadOutcome
} from './slottingUpdateSchedule';

/** Listens for slotting updates of a mission and runs `reload` as the scheduler allows. */
export function useSlottingUpdates(
	shortCode: string | null,
	knownRevisions: EpisodeRevisions,
	reload: () => Promise<SlottingReloadOutcome>
): void {
	const knownRevisionsRef = useRef(knownRevisions);
	const reloadRef = useRef(reload);
	useEffect(() => {
		knownRevisionsRef.current = knownRevisions;
		reloadRef.current = reload;
	});

	useEffect(() => {
		if (!shortCode) return;

		const scheduler = createSlottingReloadScheduler({
			knownRevisions: () => knownRevisionsRef.current,
			reload: () => reloadRef.current(),
			isVisible: () => document.visibilityState !== 'hidden'
		});
		const source = new EventSource(`/api/games/${encodeURIComponent(shortCode)}/events`);
		source.onmessage = (event) => {
			const update = parseSlottingUpdate(event.data);
			if (update) scheduler.notify(update);
		};
		const onVisibilityChange = () => scheduler.visibilityChanged();
		document.addEventListener('visibilitychange', onVisibilityChange);

		return () => {
			document.removeEventListener('visibilitychange', onVisibilityChange);
			source.close();
			scheduler.dispose();
		};
	}, [shortCode]);
}

export function useSlottingSSE(shortCode: string, knownRevisions: EpisodeRevisions): void {
	const router = useRouter();
	const [isRefreshing, startTransition] = useTransition();
	const settleRef = useRef<(() => void) | null>(null);

	const refresh = useCallback(
		() =>
			new Promise<void>((resolve) => {
				settleRef.current = resolve;
				startTransition(() => router.refresh());
			}),
		[router]
	);

	useSlottingUpdates(shortCode, knownRevisions, refresh);

	// The transition stays pending until the refreshed page has rendered: that is when the reload is done.
	useEffect(() => {
		if (isRefreshing || !settleRef.current) return;
		const settle = settleRef.current;
		settleRef.current = null;
		settle();
	}, [isRefreshing]);
}
