'use strict';

const { EventEmitter } = require('node:events');
const createGateway = require('./gateway');

function numberOf(raw) {
    if (typeof raw === 'string' && /^\d+$/.test(raw)) {
        return Number(raw);
    }
    return Number.isInteger(raw) ? raw : NaN;
}

/**
 * Validate feedback before updating a channel.
 *
 * @param {string} kind Channel kind.
 * @param {{STATE?: unknown, VALUE?: unknown}} item Protocol report.
 */
function decode(kind, item) {
    if (item.STATE === 'UNDEFINED' || String(item.STATE) === '-1') {
        return undefined;
    }
    if (kind === 'switch') {
        return item.STATE === 'ON' ? true : item.STATE === 'OFF' ? false : undefined;
    }
    const raw = item.VALUE;
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()))) {
        return undefined;
    }
    const level = Number(raw);
    return level >= 0 && level <= 100 ? level : undefined;
}

/**
 * One Mobile Gate subscription, shared with the optional command sender.
 * Channel kinds are "level" (dimmer/blind) and "switch". Only ITEM_UPDATE_IND
 * supplies readings. ITEM_VALUE_RES is a separate command response.
 */
class GatewaySession extends EventEmitter {
    #config;
    #channels;
    #gateway;
    #accepted = new Set();
    #readings = new Map();
    #running = false;
    #timer;
    #delay;

    /**
     * Configure an opt-in subscription.
     *
     * @param {object} options Session options.
     * @param {string} options.host Gateway hostname.
     * @param {number} [options.port] TCP port.
     * @param {Record<string, string>} options.channels Map of channel IDs to switch or level.
     * @param {boolean} [options.acknowledge] Send experimental update receipts.
     * @param {number} [options.signInMs] Connection and registration deadline in milliseconds.
     * @param {number} [options.retryMs] First reconnect delay in milliseconds.
     * @param {number} [options.maxRetryMs] Reconnect delay limit in milliseconds.
     * @param {number} [options.staleAfterMs] Optional maximum age of a reading in milliseconds.
     */
    constructor({
        host,
        port = 9050,
        channels,
        acknowledge = false,
        signInMs = 5000,
        retryMs = 1000,
        maxRetryMs = 60000,
        staleAfterMs = Infinity,
    }) {
        super();
        this.#channels = new Map(Object.entries(channels).map(([id, kind]) => [numberOf(id), kind]));
        if (
            !host ||
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535 ||
            !this.#channels.size ||
            [...this.#channels].some(
                ([id, kind]) => !Number.isInteger(id) || id < 16 || id > 39 || !['switch', 'level'].includes(kind),
            )
        ) {
            throw new RangeError('Expected a Mobile Gate endpoint and actuator channels 16–39');
        }
        if (
            ![retryMs, maxRetryMs, signInMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2147483647) ||
            maxRetryMs < retryMs ||
            !(staleAfterMs > 0)
        ) {
            throw new RangeError('Invalid Mobile Gate timing');
        }
        this.#config = { host, port, acknowledge, signInMs, retryMs, maxRetryMs, staleAfterMs };
        this.#delay = retryMs;
    }

    /** Whether the gateway has accepted at least one requested channel. */
    get connected() {
        return this.#accepted.size > 0;
    }

    /**
     * Return the last confirmed value separately from the quality of the latest report.
     *
     * @param {number} channel Gateway channel.
     * @param {number} [now] Time in milliseconds since epoch.
     */
    reading(channel, now = Date.now()) {
        const last = this.#readings.get(channel);
        const fresh = this.#accepted.has(channel) && last?.current && now - last.seen < this.#config.staleAfterMs;
        return {
            quality: !fresh ? 'stale' : last.known ? 'confirmed' : 'unknown',
            lastValue: last?.lastValue,
            confirmedAt: last?.confirmedAt,
            receivedAt: last?.seen,
        };
    }

    /**
     * Select only the active socket for a channel accepted in this session.
     *
     * @param {number} channel Project channel number.
     */
    commandSocket(channel) {
        return this.#accepted.has(channel) && this.#gateway?.connected && !this.#gateway.client.destroyed
            ? this.#gateway
            : undefined;
    }

    /** Connect once. Further calls while connecting or retrying do nothing. */
    start() {
        if (this.#running) {
            return;
        }
        this.#running = true;
        this.#delay = this.#config.retryMs;
        this.#open();
    }

    /** Cancel sign-in and retries and invalidate this connection's readings. */
    stop() {
        this.#running = false;
        this.#close();
    }

    #close() {
        clearTimeout(this.#timer);
        const gw = this.#gateway;
        this.#gateway = undefined;
        gw?.client.destroy();
        if (this.connected) {
            this.#accepted.clear();
            for (const last of this.#readings.values()) {
                last.current = false;
            }
            this.emit('connection', false);
        }
    }

    #retry(gw, reason) {
        if (gw !== this.#gateway) {
            return;
        }
        this.#close();
        if (!this.#running || this.#gateway) {
            return;
        }
        const wait = this.#delay;
        this.#delay = Math.min(this.#config.maxRetryMs, wait * 2);
        this.#timer = setTimeout(() => this.#open(), wait);
        this.emit('retry', wait, reason);
    }

    #open() {
        const { host, port, signInMs, retryMs } = this.#config;
        const gw = createGateway({ host, port, session: true });
        this.#gateway = gw;
        gw.client.setEncoding('utf8');
        gw.client.setKeepAlive(true, 30000);
        const early = [];
        let previous;
        this.#timer = setTimeout(() => this.#retry(gw, 'Sign-in timeout'), signInMs);

        const processUpdate = message => {
            if (gw !== this.#gateway) {
                return;
            }
            const key = message.TIMESTAMP == null ? undefined : JSON.stringify(message);
            this.#update(gw, message.VALUES, key !== undefined && key === previous);
            previous = key;
        };

        gw.on('gateway', (error, message) => {
            if (gw !== this.#gateway) {
                return;
            }
            if (error instanceof SyntaxError) {
                this.emit('invalidFrame');
                return;
            }
            if (error || !message) {
                this.#retry(gw, error?.message ?? 'Connection closed');
                return;
            }
            if (message.CMD === 'ITEM_VALUE_SIGN_IN_RES' && !this.connected) {
                const ids = Array.isArray(message.ITEMS) ? message.ITEMS.map(numberOf) : [];
                this.#accepted = new Set(ids.filter(id => this.#channels.has(id)));
                if (!this.connected) {
                    this.#retry(gw, 'No requested channels accepted');
                    return;
                }
                clearTimeout(this.#timer);
                this.#delay = retryMs;
                this.emit('connection', true, [...this.#accepted]);
                for (const update of early) {
                    processUpdate(update);
                }
                early.length = 0;
            } else if (message.CMD === 'ITEM_UPDATE_IND' && Array.isArray(message.VALUES)) {
                if (this.connected) {
                    processUpdate(message);
                } else if (early.length < 32) {
                    early.push(message);
                } else {
                    this.#retry(gw, 'Too many updates before sign-in');
                }
            } else if (message.CMD === 'ITEM_VALUE_RES' && Array.isArray(message.VALUES)) {
                for (const item of message.VALUES) {
                    const channel = numberOf(item?.NUMBER);
                    if (this.#accepted.has(channel)) {
                        this.emit('commandResponse', channel, item.STATE);
                    }
                }
            }
        });
        gw.signIn([...this.#channels.keys()]);
    }

    #update(gw, values, duplicate) {
        const ack = [];
        for (const item of values) {
            const channel = numberOf(item?.NUMBER);
            if (!this.#accepted.has(channel)) {
                continue;
            }
            if (typeof item.STATE === 'string' || typeof item.STATE === 'number') {
                ack.push({ NUMBER: channel, STATE: String(item.STATE) });
            }
            if (duplicate) {
                continue;
            }
            const kind = this.#channels.get(channel);
            if (!kind) {
                continue;
            }
            const value = decode(kind, item);
            const now = Date.now();
            const last = this.#readings.get(channel) ?? {};
            last.current = true;
            last.seen = now;
            last.known = value !== undefined;
            if (last.known) {
                last.lastValue = value;
                last.confirmedAt = now;
            }
            this.#readings.set(channel, last);
            this.emit('reading', channel, this.reading(channel, now));
            if (gw !== this.#gateway) {
                return;
            }
        }

        // Experimental Homebridge-compatible receipt, never an ITEM_VALUE_SET.
        if (this.#config.acknowledge === true && ack.length) {
            gw.send(
                `${JSON.stringify({
                    CMD: 'ITEM_VALUE_RES',
                    PROTOCOL: '0.03',
                    TIMESTAMP: String(Math.floor(Date.now() / 1000)),
                    VALUES: ack,
                })}\r\n\r\n`,
            );
        }
    }
}

module.exports = GatewaySession;
module.exports.decode = decode;
