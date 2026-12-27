import type { AdapterInstance, AdapterOptions } from '@iobroker/adapter-core';
import startAdapter from './adapter.js';

// Keep the existing factory while the protocol modules migrate to TypeScript.
const createAdapter: (options?: Partial<AdapterOptions>) => AdapterInstance = startAdapter;

if (require.main === module) {
    createAdapter();
}

export = createAdapter;
