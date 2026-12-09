import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestContext = {
	requestId: string;
	route: string;
	/** Merged into the route's request_end line. */
	logFields?: Record<string, unknown>;
};

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
	return storage.run(ctx, fn);
}

export function getRequestContext(): RequestContext | undefined {
	return storage.getStore();
}

export function addRequestLogFields(fields: Record<string, unknown>): void {
	const logFields = storage.getStore()?.logFields;
	if (logFields) Object.assign(logFields, fields);
}
