'use strict';

const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');

const payload = Buffer.from('Ich wusste, dass Sie zurueck kommen wuerden...\0\x02');

/**
 * Decode the existing eNet Mobile Gate discovery response. Never recommend
 * a different host from the one that actually answered the broadcast.
 *
 * @param {Buffer} data Datagram.
 * @param {string} address Sender IPv4 address.
 */
function decode(data, address) {
    // Mobile Gate firmware 0.91 reports 26 for a 27-byte datagram.
    // Accept either convention without accepting arbitrary trailing bytes.
    if (
        data.length < 15 ||
        data[0] < 15 ||
        (data[0] !== data.length && data[0] + 1 !== data.length) ||
        data.readUInt16LE(1) !== 65199
    ) {
        return undefined;
    }
    const host = data.subarray(3, 7).join('.');
    if (address !== host || !data[3] || data[3] === 127 || data[3] >= 224) {
        return undefined;
    }
    return {
        host,
        name: data.subarray(7, -8).toString().split('\0')[0],
        mac: [...data.subarray(-8, -2)].map(byte => byte.toString(16).padStart(2, '0')).join(':'),
        deviceState: data[data.length - 2],
        manufacturer: data[data.length - 1],
        messageLength: data.length,
        magic65199: 65199,
    };
}

/** Run one bounded search on explicit request. No connection to discovered devices. */
class Discover extends EventEmitter {
    #cancel;
    #timeoutMs;

    /**
     * @param {number} [timeoutMs] Total search window including socket setup.
     */
    constructor(timeoutMs = 3000) {
        super();
        this.#timeoutMs = timeoutMs;
    }

    /** Cancel a search when the adapter unloads. */
    stop() {
        this.#cancel?.();
    }

    /**
     * @param {(error: Error | null, gateways: Array<NonNullable<ReturnType<typeof decode>>>) => void} callback Search result.
     * @param {(message: string) => void} [trace] Optional diagnostic logger.
     */
    discover(callback, trace = _message => {}) {
        if (this.#cancel) {
            callback(new Error('Discovery already active'), []);
            return;
        }
        const gateways = new Map();
        const socket = dgram.createSocket('udp4');
        let done = false;
        let repeat;
        /** @param {Error | null} [error] Socket failure. */
        const finish = (error = null) => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(deadline);
            clearTimeout(repeat);
            this.#cancel = undefined;
            try {
                socket.close();
            } catch {
                // A failed bind can leave the socket closed.
            }
            callback(error, error ? [] : [...gateways.values()]);
        };
        const deadline = setTimeout(finish, this.#timeoutMs);
        this.#cancel = () => finish(new Error('Search cancelled'));
        socket.on('error', finish);
        socket.on('message', (data, remote) => {
            if (done) {
                return;
            }
            const gate = decode(data, remote.address);
            trace(
                `Mobile Gate discovery: ${gate ? 'valid' : 'ignored'} response from ${remote.address}, bytes=${data.length}, declared=${data[0]}`,
            );
            if (gate && gateways.size < 32 && !gateways.has(gate.host)) {
                gateways.set(gate.host, gate);
                this.emit('discover', gate);
            }
        });
        const send = () => {
            if (!done) {
                try {
                    socket.send(payload, 3112, '255.255.255.255', error => {
                        if (error) {
                            finish(error);
                        }
                    });
                } catch (error) {
                    finish(error);
                }
            }
        };
        try {
            socket.bind(2906, () => {
                if (done) {
                    return;
                }
                try {
                    socket.setBroadcast(true);
                    repeat = setTimeout(send, this.#timeoutMs / 2);
                    send();
                } catch (error) {
                    finish(error);
                }
            });
        } catch (error) {
            finish(error);
        }
    }
}

module.exports = Discover;
