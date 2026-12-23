'use strict';

const GatewaySession = require('./gateway-session');

const kinds = { BINAER: 'switch', DIMMER: 'level', JALOUSIE: 'level' };
const languages = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
const labels = Object.fromEntries(
    ['quality', 'lastUpdate', 'lastConfirmed'].map(key => [
        key,
        Object.fromEntries(languages.map(lang => [lang, require(`../admin/i18n/${lang}.json`)[key]])),
    ]),
);

/** Translate Mobile Gate readings to existing data points and read-only diagnostics. */
class GatewayMonitor {
    #adapter;
    #session;
    #channels = new Map();
    #confirmed = new Map();
    #writes = new Map();
    initializing = false;
    #initialized = false;
    #retry;
    #delay = 1000;
    stopped = false;

    /**
     * Bind exactly one update mode for the lifetime of an instance.
     *
     * @param {any} adapter Active ioBroker adapter.
     */
    constructor(adapter) {
        this.#adapter = adapter;
        this.push = adapter.config.gatewayMode === 'push';
        adapter.setState('info.connection', false, true);
    }

    /**
     * Retry initial project discovery only while push has no session.
     *
     * @param {() => void} discover Project request.
     */
    retryDiscovery(discover) {
        if (!this.push || this.stopped || this.#retry || this.#session) {
            return;
        }
        this.#retry = setTimeout(() => {
            this.#retry = undefined;
            if (!this.stopped) {
                discover();
            }
        }, this.#delay);
        this.#delay = Math.min(this.#delay * 2, 60000);
    }

    /**
     * Use protocol channel numbers, independent of the order of the project list.
     *
     * @param {Array<{NUMBER: number|string, TYPE: string}>} items Project entries.
     */
    async configure(items) {
        this.#channels.clear();
        const adapter = this.#adapter;
        const pending = [];
        for (const item of items) {
            const id = Number(item.NUMBER);
            const kind = kinds[item.TYPE.toUpperCase()];
            if (!kind || !Number.isInteger(id) || id < 16 || id > 39 || this.#channels.has(id)) {
                continue;
            }
            this.#channels.set(id, kind);
            for (const key of Object.keys(labels)) {
                const state = `channel${id}.${key}`;
                pending.push(
                    adapter.setObjectNotExistsAsync(state, {
                        type: 'state',
                        common: {
                            name: labels[key],
                            type: key === 'quality' ? 'string' : 'number',
                            role: key === 'quality' ? 'text' : 'date',
                            read: true,
                            write: false,
                        },
                        native: {},
                    }),
                );
            }
        }
        const ids = [...this.#channels.keys()];
        await Promise.all(pending);
        if (!this.stopped) {
            this.#initialized = true;
            this.stale();
            if (this.push && ids.length) {
                this.#subscribe();
            }
        }
        return ids;
    }

    #subscribe() {
        const adapter = this.#adapter;
        this.#session = new GatewaySession({
            host: adapter.config.ip,
            channels: Object.fromEntries(this.#channels),
            acknowledge: adapter.config.gatewayAcknowledge === true,
        });
        this.#session.on('connection', online => {
            if (this.stopped) {
                return;
            }
            adapter.setState('info.connection', online, true);
            if (!online) {
                this.stale();
            }
        });
        this.#session.on('retry', (delay, reason) => {
            adapter.log.warn(`Mobile Gate: ${reason}. Reconnecting in ${delay} ms.`);
        });
        this.#session.on('reading', (id, reading) => {
            this.#publish(id, reading.quality === 'confirmed' ? reading.lastValue : undefined, reading.receivedAt);
        });
        this.#session.start();
    }

    /**
     * Process one poll response using the same validation as push.
     *
     * @param {number|string} channel Protocol channel.
     * @param {object} message Gateway report.
     */
    pollReading(channel, message) {
        const id = Number(channel);
        const kind = this.#channels.get(id);
        if (!kind) {
            return false;
        }
        this.#publish(id, GatewaySession.decode(kind, message), Date.now());
        return true;
    }

    /**
     * Cache only validated gateway reports. Never reuse a pending user request as feedback.
     *
     * @param {string} id Local actuator state ID.
     * @param {boolean | number} value Reported switch or level.
     */
    publishValue(id, value) {
        if (this.stopped) {
            return;
        }
        if (this.#adapter.config.gatewayReadOnly !== true) {
            this.#adapter.setStateChanged(id, value, true);
            return;
        }
        this.#confirmed.set(id, value);
        this.restoreReading(id);
    }

    /**
     * Reapply the last real value without advancing any device timestamps.
     * Serialize writes per state so a slow restore cannot overwrite newer feedback.
     *
     * @param {string} id Local actuator state ID.
     */
    restoreReading(id) {
        if (this.stopped || !this.#confirmed.has(id)) {
            return;
        }
        const value = this.#confirmed.get(id);
        const previous = this.#writes.get(id) ?? Promise.resolve();
        const write = previous
            .then(async () => {
                if (!this.stopped) {
                    await this.#adapter.setStateChangedAsync(id, value, true);
                }
            })
            .catch(error => {
                this.#adapter.log.error(`Cannot update ${id}: ${error.message}`);
            });
        this.#writes.set(id, write);
    }

    #publish(id, value, timestamp) {
        if (this.stopped) {
            return;
        }
        const adapter = this.#adapter;
        const prefix = `channel${id}.`;
        const valid = value !== undefined;
        if (valid) {
            const property = this.#channels.get(id) === 'switch' ? 'STATE' : 'LEVEL';
            this.publishValue(prefix + property, value);
        }
        adapter.setStateChanged(`${prefix}lastUpdate`, timestamp, true);
        if (valid) {
            adapter.setStateChanged(`${prefix}lastConfirmed`, timestamp, true);
        }
        adapter.setStateChanged(`${prefix}quality`, valid ? 'confirmed' : 'unknown', true);
    }

    /**
     * Invalidate missing channels without replacing confirmed values or timestamps.
     *
     * @param {Set<number>} [received] Channels reported during a poll.
     */
    stale(received = new Set()) {
        for (const id of this.#channels.keys()) {
            if (!received.has(id)) {
                this.#adapter.setStateChanged(`channel${id}.quality`, 'stale', true);
            }
        }
    }

    /** Disarm retries and release the subscription before unloading. */
    stop() {
        this.stopped = true;
        clearTimeout(this.#retry);
        this.#session?.stop();
        if (this.#initialized) {
            this.stale();
        }
    }
}

module.exports = GatewayMonitor;
