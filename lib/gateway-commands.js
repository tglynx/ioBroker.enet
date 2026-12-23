'use strict';

const { performance } = require('node:perf_hooks');

/**
 * Mobile Gate replies have a channel number but no unique request ID. Keep
 * one request in flight and at most one waiting target per actuator.
 */
class GatewayCommands {
    #log;
    #session;
    #open;
    #socket;
    #timeoutMs;
    #intervalMs;
    #queue = new Map();
    #nextLevel = new Map();
    #pending;
    #timer;
    #stopped = false;

    /**
     * @param {object} options Command transport.
     * @param {any} options.log Adapter logger.
     * @param {import('./gateway-session')} [options.session] Existing push connection.
     * @param {() => any} options.open Create a command connection for polling mode.
     * @param {number} [options.timeoutMs] Maximum wait for a reply or a queued target.
     * @param {number} [options.intervalMs] Minimum time between dimmer targets in milliseconds.
     */
    constructor({ log, session, open, timeoutMs = 3000, intervalMs = 150 }) {
        this.#log = log;
        this.#session = session;
        this.#open = open;
        this.#timeoutMs = timeoutMs;
        this.#intervalMs = intervalMs;
    }

    /**
     * Queue an absolute target, never a relative command or a toggle.
     *
     * @param {number} id Channel from the gateway project.
     * @param {string} kind Project actuator type.
     * @param {unknown} value Requested switch state or level.
     */
    request(id, kind, value) {
        if (this.#stopped) {
            return;
        }
        const valid =
            kind === 'switch'
                ? typeof value === 'boolean'
                : (kind === 'dimmer' || kind === 'blind') && typeof value === 'number' && value >= 0 && value <= 100;
        if (!Number.isInteger(id) || id < 16 || id > 39 || !valid) {
            this.#log.warn(`Mobile Gate: invalid command for channel ${id}`);
            return;
        }
        if (this.#session && !this.#session.commandSocket(id)) {
            this.#log.warn(`Mobile Gate: channel ${id} is not subscribed, command discarded`);
            return;
        }
        this.#queue.set(id, { id, kind, value, expires: performance.now() + this.#timeoutMs });
        this.#pump();
        return true;
    }

    #pump() {
        if (this.#pending || this.#stopped) {
            return;
        }
        clearTimeout(this.#timer);
        const now = performance.now();
        let wait = Infinity;
        for (const [id, target] of this.#queue) {
            if (now >= target.expires) {
                this.#queue.delete(id);
                this.#log.warn(`Mobile Gate: queued target expired for channel ${id}`);
                continue;
            }
            const delay = (this.#nextLevel.get(id) ?? 0) - now;
            if (delay > 0) {
                wait = Math.min(wait, delay);
                continue;
            }
            this.#queue.delete(id);
            if (target.kind === 'dimmer') {
                this.#nextLevel.set(id, now + this.#intervalMs);
            }
            this.#send(target);
            return;
        }
        if (this.#queue.size) {
            this.#timer = setTimeout(() => this.#pump(), Math.ceil(wait));
        } else if (this.#socket) {
            // Release the polling-mode socket after a short burst.
            this.#timer = setTimeout(() => this.#release(), 500);
        }
    }

    #send(target) {
        const { id, kind, value } = target;
        this.#pending = target;
        let gw;
        try {
            if (!this.#session && (!this.#socket || this.#socket.client.destroyed)) {
                const socket = this.#open();
                this.#socket = socket;
                socket.client.once('close', () => {
                    if (socket === this.#socket) {
                        this.cancel('Command connection closed');
                    }
                });
            }
            gw = this.#session ? this.#session.commandSocket(id) : this.#socket;
            if (!gw) {
                this.cancel('Connection unavailable');
                return;
            }
            const started = performance.now();
            const done = (error, reply) => {
                if (this.#pending !== target) {
                    return;
                }
                if (error || !reply) {
                    this.cancel(error?.message ?? 'Missing command response');
                    if (this.#session) {
                        gw.client.destroy();
                    }
                    return;
                }
                clearTimeout(this.#timer);
                this.#pending = undefined;
                // STATE can be the previous value. Only a separate report updates ioBroker.
                const elapsed = Math.round(performance.now() - started);
                this.#log.debug(
                    `Mobile Gate: ITEM_VALUE_RES channel ${id}, STATE=${JSON.stringify(reply.STATE)?.slice(0, 64)}, ${elapsed} ms`,
                );
                this.#timer = setTimeout(() => this.#pump(), 0);
            };
            // A late reply cannot safely be associated with a later command.
            this.#timer = setTimeout(() => done(new Error('Command response timeout')), this.#timeoutMs);
            if (kind === 'switch') {
                gw.setValue(id, value, false, done);
            } else if (kind === 'blind') {
                gw.setValueBlind(id, value, done);
            } else {
                gw.setValueDim(id, value, done);
            }
        } catch (error) {
            this.cancel(error.message);
            if (this.#session) {
                gw?.client.destroy();
            }
        }
    }

    #release() {
        const socket = this.#socket;
        this.#socket = undefined;
        socket?.client.destroy();
    }

    /**
     * Discard unfinished commands. Never replay them after reconnection.
     *
     * @param {string} [reason] Connection or protocol failure.
     */
    cancel(reason) {
        clearTimeout(this.#timer);
        if (reason && (this.#pending || this.#queue.size)) {
            this.#log.warn(
                `Mobile Gate: ${reason}, discarded commands for channels ${[this.#pending?.id, ...this.#queue.keys()].filter(Boolean).join(', ')}`,
            );
        }
        this.#pending = undefined;
        this.#queue.clear();
        this.#nextLevel.clear();
        this.#release();
    }

    /** Release the command socket and timers on adapter unload. */
    stop() {
        this.#stopped = true;
        this.cancel();
    }
}

module.exports = GatewayCommands;
