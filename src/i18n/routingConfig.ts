import { defineRouting } from 'next-intl/routing';
import { appLocales, defaultLocale } from './locales';

// Its own module so the client-only link can share it without importing routing.ts back.
export const routing = defineRouting({
  locales: appLocales,
  defaultLocale
});
