import { createNavigation } from 'next-intl/navigation';
import { isAppLocale } from './locales';
import { routing } from './routingConfig';

export { routing, isAppLocale };

export type AppLocale = (typeof routing.locales)[number];

export const { redirect, usePathname, useRouter } = createNavigation(routing);

export { IntentPrefetchLink as Link } from './IntentPrefetchLink';
