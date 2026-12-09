'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePathname } from '@/i18n/routing';
import { defaultShellStatus, parseMeStatus, type MeStatus, type ShellStatus, type UserStatus } from '@/features/users/domain/api';

const DEFAULT_SHELL: ShellStatus = defaultShellStatus();

const MeStatusContext = createContext<MeStatus | null>(null);

// The whole shell reads one /api/me answer per page instead of each widget asking on its own.
export function UserStatusProvider({ children }: { children: ReactNode }) {
	const pathname = usePathname();
	const [me, setMe] = useState<MeStatus | null>(null);

	useEffect(() => {
		const controller = new AbortController();
		(async () => {
			try {
				const res = await fetch('/api/me', { cache: 'no-store', signal: controller.signal });
				const parsed = parseMeStatus((await res.json()) as unknown);
				if (!parsed) throw new Error('unexpected /api/me answer');
				setMe(parsed);
			} catch {
				if (controller.signal.aborted) return;
				// A failed refresh keeps what the page shows; only a first load falls back to signed out.
				setMe((prev) => prev ?? { connected: false, shell: defaultShellStatus() });
			}
		})();
		return () => controller.abort();
	}, [pathname]);

	return <MeStatusContext.Provider value={me}>{children}</MeStatusContext.Provider>;
}

/** Null until the first answer arrives. */
export function useUserStatus(): UserStatus | null {
	return useContext(MeStatusContext);
}

export function useShellStatus(): ShellStatus {
	return useContext(MeStatusContext)?.shell ?? DEFAULT_SHELL;
}
