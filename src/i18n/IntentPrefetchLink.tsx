'use client';

import { useState, type ComponentProps } from 'react';
import { useLocale } from 'next-intl';
import { createNavigation } from 'next-intl/navigation';
import { routing } from './routingConfig';

const { Link: LocalizedLink } = createNavigation(routing);

type IntentPrefetchLinkProps = Omit<ComponentProps<typeof LocalizedLink>, 'prefetch'>;

// Prefetching every link in view cost each page load extra requests; prefetch once the visitor
// shows intent. prefetch={false} alone also turns off hover prefetch, so intent restores the default.
export function IntentPrefetchLink({ onMouseEnter, onFocus, onTouchStart, ...props }: IntentPrefetchLinkProps) {
	const currentLocale = useLocale();
	const [intent, setIntent] = useState(false);

	// next-intl never prefetches a link that switches locale (it syncs the locale cookie on click).
	if (props.locale != null && props.locale !== currentLocale) {
		return <LocalizedLink {...props} onMouseEnter={onMouseEnter} onFocus={onFocus} onTouchStart={onTouchStart} />;
	}

	return (
		<LocalizedLink
			{...props}
			prefetch={intent ? null : false}
			onMouseEnter={(event) => {
				setIntent(true);
				onMouseEnter?.(event);
			}}
			onFocus={(event) => {
				setIntent(true);
				onFocus?.(event);
			}}
			onTouchStart={(event) => {
				setIntent(true);
				onTouchStart?.(event);
			}}
		/>
	);
}
