'use strict';
const { describe, it } = require('mocha');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const proxyquire = require('proxyquire').noCallThru();

function fixture() {
    const sent = [];
    const socket = Object.assign(new EventEmitter(), {
        closes: 0,
        bind(port, cb) {
            assert.equal(port, 2906);
            cb();
        },
        setBroadcast(enabled) {
            assert.equal(enabled, true);
        },
        send(bytes, port, address, cb) {
            sent.push({ bytes, port, address });
            cb(null);
        },
        close() {
            this.closes++;
        },
    });
    const Discover = proxyquire('../../lib/discover', { 'node:dgram': { createSocket: () => socket } });
    const search = new Discover(50);
    const results = [];
    function start() {
        search.discover((error, gateways) => results.push({ error, gateways }));
    }
    return { search, socket, sent, results, start };
}

function response(n = 11) {
    const packet = Buffer.from([20, 175, 254, 192, 0, 2, n, 71, 97, 116, 101, 0, 2, 1, 2, 3, 4, n, 1, 2]);
    packet.writeUInt16LE(65199, 1);
    return packet;
}

describe('Mobile Gate discovery with a simulated UDP socket', () => {
    it('sends two bounded requests and returns each valid address once', async () => {
        const { socket, sent, start, results } = fixture();
        assert.equal(sent.length, 0);
        start();
        for (const n of [11, 12, 11]) {
            socket.emit('message', response(n), { address: `192.0.2.${n}` });
        }
        await sleep(95);
        assert.equal(results.length, 1);
        assert.equal(results[0].error, null);
        assert.deepEqual(
            results[0].gateways.map(x => x.host),
            ['192.0.2.11', '192.0.2.12'],
        );
        assert.equal(results[0].gateways[0].name, 'Gate');
        assert.equal(results[0].gateways[0].mac, '02:01:02:03:04:0b');
        assert.equal(sent.length, 2);
        for (const { bytes, port, address } of sent) {
            assert.equal(bytes.toString(), 'Ich wusste, dass Sie zurueck kommen wuerden...\0\x02');
            assert.equal(port, 3112);
            assert.equal(address, '255.255.255.255');
        }
        assert.equal(socket.closes, 1);
    });

    it('accepts a 27-byte Mobile Gate reply declaring 26 bytes, even after an invalid reply', async () => {
        const { socket, start, results } = fixture();
        const raw = Buffer.concat([response().subarray(0, 7), Buffer.from('Mobile Gate\0'), response().subarray(-8)]);
        assert.equal(raw.length, 27);
        start();
        for (const n of [25, 28, 26, 26]) {
            raw[0] = n;
            socket.emit('message', raw, { address: '192.0.2.11' });
        }
        await sleep(95);
        assert.equal(results[0].gateways.length, 1);
        assert.equal(results[0].gateways[0].host, '192.0.2.11');
        assert.equal(results[0].gateways[0].messageLength, 27);
    });
    it('discards malformed, truncated and misdirected responses', async () => {
        const { socket, start, results } = fixture();
        start();
        const corrupt = response();
        corrupt[1] = 0;
        const oversized = response();
        oversized[0] = 18;
        for (const packet of [oversized, Buffer.alloc(0), response().subarray(0, 19), corrupt, response(23)]) {
            socket.emit('message', packet, { address: '192.0.2.11' });
        }
        await sleep(90);
        assert.deepEqual(results, [{ error: null, gateways: [] }]);
    });

    it('handles a busy port once, including late socket errors', async () => {
        const { socket, sent, start, results } = fixture();
        socket.bind = () => socket.emit('error', new Error('EADDRINUSE'));
        start();
        socket.emit('error', new Error('late'));
        await sleep(80);
        assert.equal(results.length, 1);
        assert.equal(results[0].error.message, 'EADDRINUSE');
        assert.equal(sent.length, 0);
        assert.equal(socket.closes, 1);
    });
    it('cancels repeats on send failure or unload', async () => {
        const a = fixture(),
            b = fixture();
        a.socket.send = (_bytes, _port, _addr, cb) => cb(new Error('unreachable'));
        a.start();
        b.start();
        b.search.stop();
        b.search.stop();
        await sleep(90);
        assert.equal(a.results.length, 1);
        assert.equal(a.results[0].error.message, 'unreachable');
        assert.equal(b.sent.length, 1);
        assert.equal(b.socket.closes, 1);
        assert.equal(b.results.length, 1);
        assert.equal(b.results[0].error.message, 'Search cancelled');
    });
});
