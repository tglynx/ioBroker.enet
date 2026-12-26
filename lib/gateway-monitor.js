'use strict';

const GatewaySession = require('./gateway-session');

const GatewayCommands = require('./gateway-commands');
const kinds = { BINAER: 'switch', DIMMER: 'dimmer', JALOUSIE: 'blind' };
const languages = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
const versionFields = { gatewayFirmware: 'FIRMWARE', gatewayHardware: 'HARDWARE', gatewayProtocol: 'PROTOCOL' };
function translate(key) {
    return Object.fromEntries(languages.map(lang => [lang, require(`../admin/i18n/${lang}.json`)[key]]));
}
const labels = Object.fromEntries(['quality', 'lastUpdate', 'lastConfirmed'].map(key => [key, translate(key)]));

/** Translate Mobile Gate readings to existing data points and read-only diagnostics. */
class GatewayMonitor {
    #adapter;
    #commands;
    #open;
    #session;
    #channels = new Map();
    #diagnostics = { gatewayPushChannels: '[]', gatewayPushReconnects: 0, gatewayLastFeedback: 0 };
    #ready = new Set();
    #subscribedBefore = false;
    #confirmed = new Map();
    #buttons = new Set();
    #deadlines = new Map();
    #feedbackMs;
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
     * @param {Function} [createGateway] Gateway factory for polling mode.
     * @param {number} [feedbackMs] Minimum wait for device feedback, in milliseconds.
     */
    constructor(adapter, createGateway = require('./gateway'), feedbackMs = 7000) {
        this.#feedbackMs = feedbackMs;
        this.#open = () => createGateway({ host: adapter.config.ip, session: true });
        this.#adapter = adapter;
        this.push = adapter.config.gatewayMode === 'push';
        adapter.setState('info.connection', false, true);
    }

    /** Initialize per-run diagnostics independently of project discovery and sign-in. */
    async initDiagnostics() {
        const roles = { gatewayPushChannels: 'json', gatewayPushReconnects: 'value', gatewayLastFeedback: 'date' };
        await Promise.all(
            Object.entries(roles).map(async ([key, role]) => {
                const id = `info.${key}`;
                await this.#adapter.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: {
                        name: translate(key),
                        type: role === 'json' ? 'string' : 'number',
                        role,
                        read: true,
                        write: false,
                    },
                    native: {},
                });
                if (!this.stopped) {
                    // A fast gateway may have reported before object creation completed.
                    this.#ready.add(key);
                    this.#adapter.setStateChanged(id, this.#diagnostics[key], true);
                }
            }),
        );
    }

    #diagnostic(key, value) {
        if (this.#diagnostics[key] !== value) {
            this.#diagnostics[key] = value;
            if (this.#ready.has(key)) {
                this.#adapter.setStateChanged(`info.${key}`, value, true);
            }
        }
    }

    /**
     * Publish metadata from the existing VERSION_RES without a second request.
     *
     * @param {Record<string, unknown> | undefined} version Gateway version response.
     */
    async publishVersion(version) {
        for (const [key, field] of Object.entries(versionFields)) {
            if (this.stopped) {
                return;
            }
            const id = `info.${key}`;
            await this.#adapter.setObjectNotExistsAsync(id, {
                type: 'state',
                common: { name: translate(key), type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
            if (this.stopped) {
                return;
            }
            const raw = version?.[field];
            const value =
                typeof raw === 'string' || (typeof raw === 'number' && Number.isFinite(raw)) ? String(raw).trim() : '';
            this.#adapter.setStateChanged(id, value, true);
        }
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
        this.#buttons.clear();
        for (const token of String(adapter.config.gatewayButtons ?? '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)) {
            const id = Number(token);
            if (/^[1-3][0-9]$/.test(token) && this.#channels.get(id) === 'switch') {
                this.#buttons.add(id);
            } else {
                adapter.log.warn(`Mobile Gate: ignoring invalid or non-binary button channel ${JSON.stringify(token)}`);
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
            if (ids.length && adapter.config.gatewayReadOnly !== true) {
                this.#commands = new GatewayCommands({ log: adapter.log, session: this.#session, open: this.#open });
            }
        }
        return ids;
    }

    /**
     * Route only discovered actuator states. A write never counts as feedback.
     *
     * @param {string} state Local ioBroker state ID.
     * @param {unknown} value Requested target.
     */
    command(state, value) {
        const match = /^channel([1-3][0-9])\.(STATE|LEVEL)$/.exec(state);
        if (!match || this.stopped) {
            return;
        }
        if (this.#adapter.config.gatewayReadOnly === true) {
            this.restoreReading(state);
            return;
        }
        const id = Number(match[1]);
        const kind = this.#channels.get(id);
        if (!this.#commands || !kind || match[2] !== (kind === 'switch' ? 'STATE' : 'LEVEL')) {
            this.#adapter.log.warn(`Mobile Gate: ignoring unavailable actuator ${state}`);
            return;
        }
        const button = this.#buttons.has(id);
        if (button && value === false) {
            // Releasing the UI control must never send a second command.
            this.#writeLocal(state, false);
            return;
        }
        if (button && value === true && this.#deadlines.has(state)) {
            this.#adapter.log.debug(`Mobile Gate: ignoring repeated press while channel ${id} is active`);
            return;
        }
        if (this.#commands.request(id, kind, value)) {
            this.#expectFeedback(id, state);
        } else if (button && value === true) {
            this.#writeLocal(state, false);
        }
    }

    #clearDeadline(state) {
        clearTimeout(this.#deadlines.get(state));
        this.#deadlines.delete(state);
    }

    #expectFeedback(id, state) {
        this.#clearDeadline(state);
        const button = this.#buttons.has(id);
        const poll = this.push || button ? 0 : Number(this.#adapter.config.interval) || 0;
        const wait = Math.min(2147483647, Math.max(this.#feedbackMs, poll > 0 ? poll + 3000 : 0));
        const timer = setTimeout(() => {
            this.#deadlines.delete(state);
            if (this.stopped) {
                return;
            }
            this.#adapter.setStateChanged(`channel${id}.quality`, 'stale', true);
            this.#adapter.log.debug(
                `Mobile Gate: missing ${button ? 'release' : 'feedback'} for channel ${id} after ${wait} ms`,
            );
            if (button) {
                this.#writeLocal(state, false);
            } else {
                this.restoreReading(state);
            }
        }, wait);
        this.#deadlines.set(state, timer);
    }

    #subscribe() {
        const adapter = this.#adapter;
        this.#session = new GatewaySession({
            host: adapter.config.ip,
            channels: Object.fromEntries(
                [...this.#channels].map(([id, kind]) => [id, kind === 'switch' ? 'switch' : 'level']),
            ),
            acknowledge: adapter.config.gatewayAcknowledge === true,
        });
        this.#session.on('connection', (online, accepted = []) => {
            if (this.stopped) {
                return;
            }
            this.#diagnostic('gatewayPushChannels', JSON.stringify(accepted));
            if (online) {
                if (this.#subscribedBefore) {
                    this.#diagnostic('gatewayPushReconnects', this.#diagnostics.gatewayPushReconnects + 1);
                }
                this.#subscribedBefore = true;
            }
            adapter.setState('info.connection', online, true);
            if (!online) {
                this.#commands?.cancel('Connection lost');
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
     * @param {number} [timestamp] Receipt time of the valid report.
     */
    publishValue(id, value, timestamp = Date.now()) {
        if (this.stopped) {
            return;
        }
        this.#clearDeadline(id);
        this.#diagnostic('gatewayLastFeedback', timestamp);
        this.#confirmed.set(id, value);
        this.#writeLocal(id, value);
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
        this.#writeLocal(id, this.#confirmed.get(id));
    }

    #writeLocal(id, value) {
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
            const state = prefix + property;
            this.publishValue(state, value, timestamp);
            if (this.#buttons.has(id) && value === true && adapter.config.gatewayReadOnly !== true) {
                this.#expectFeedback(id, state);
            }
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
        for (const state of this.#deadlines.keys()) {
            this.#clearDeadline(state);
        }
        this.#commands?.stop();
        this.#session?.stop();
        this.#diagnostic('gatewayPushChannels', '[]');
        if (this.#initialized) {
            this.stale();
        }
    }
}

module.exports = GatewayMonitor;
