'use strict';

const net = require('node:net');
const { EventEmitter, once } = require('node:events');

const separator = '\r\n\r\n';
const frame = value => JSON.stringify(value) + separator;

// A test-controlled Mobile Gate. Every peer owns a separate subscription.
// Only the test can provide feedback, so a command reply cannot create a reading.
/** A loopback simulator that never changes a device in response to a command. */
class MobileGate extends EventEmitter {
    peers = [];
    frames = [];
    server = net.createServer(socket => {
        const peer = {
            socket,
            channels: new Set(),
            send: (...messages) => socket.write(messages.map(frame).join('')),
            accept: ids => {
                peer.channels = new Set(ids.map(Number));
                peer.send({ CMD: 'ITEM_VALUE_SIGN_IN_RES', ITEMS: ids });
            },
        };
        this.peers.push(peer);
        let pending = '';
        socket.setEncoding('utf8');
        socket.on('error', error => this.emit('socketError', error));
        socket.on('data', chunk => {
            const parts = (pending + chunk).split(separator);
            pending = parts.pop() ?? '';
            for (const part of parts) {
                const message = JSON.parse(part);
                this.frames.push({ peer, message });
                this.emit('request', peer, message);
            }
        });
    });

    /** Listen on a free loopback port. */
    async listen() {
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        const address = this.server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Expected loopback endpoint');
        }
        return { host: address.address, port: address.port };
    }

    /**
     * Push one batch to every matching subscriber.
     *
     * @param {{ NUMBER: string | number, STATE?: string, VALUE?: string | number }[]} values Simulated channel reports.
     * @param {string} timestamp Protocol timestamp.
     */
    publish(values, timestamp) {
        for (const peer of this.peers) {
            if (peer.socket.destroyed) {
                continue;
            }
            const selected = values.filter(item => peer.channels.has(Number(item.NUMBER)));
            if (selected.length) {
                peer.send({ CMD: 'ITEM_UPDATE_IND', TIMESTAMP: timestamp, VALUES: selected });
            }
        }
    }

    /** Release accepted sockets and stop listening. */
    async close() {
        for (const peer of this.peers) {
            peer.socket.destroy();
        }
        const closed = once(this.server, 'close');
        this.server.close();
        await closed;
    }
}

module.exports = { MobileGate, frame };
