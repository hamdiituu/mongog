/** `node:crypto` and `node:perf_hooks` members the engine imports. */
import { UUID } from 'bson';

export const randomUUID = (): string => new UUID().toHexString();
export const performance = globalThis.performance;
