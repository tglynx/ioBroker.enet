'use strict';

const { describe, it, beforeEach, afterEach } = require('mocha');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const createGateway = require('../../lib/gateway');
const GatewaySession = require('../../lib/gateway-session');
const { MobileGate, frame } = require('../fixtures/mobile-gate');

const channels = { 16: 'level', 17: 'switch', 19: 'switch' };
const upper = { NUMBER: '16', STATE: 'ON', VALUE: '86' };
const lower = { NUMBER: 17, STATE: 'OFF', VALUE: '0' };
const unknown = { NUMBER: '16', STATE: 'UNDEFINED', VALUE: '-1' };
const update = (...values) => ({ CMD: 'ITEM_UPDATE_IND', VALUES: values });

describe('Mobile Gate subscription on loopback', function () {
    this.timeout(5000);
    let gate, endpoint;
    const sessions = new Set();

    beforeEach(async () => {
        gate = new MobileGate();
        endpoint = await gate.listen();
    });

    afterEach(async () => {
        for (const session of sessions) {
            session.stop();
        }
        sessions.clear();
        await gate.close();
        assert.ok(
            gate.frames.every(({ message }) => ['ITEM_VALUE_SIGN_IN_REQ', 'ITEM_VALUE_RES'].includes(message.CMD)),
        );
    });

    function create(options = {}) {
        const session = new GatewaySession({ ...endpoint, channels, ...options });
        sessions.add(session);
        return session;
    }

    async function subscribe(session) {
        const request = once(gate, 'request');
        session.start();
        const [peer, msg] = await request;
        assert.equal(msg.CMD, 'ITEM_VALUE_SIGN_IN_REQ');
        assert.equal(msg.PROTOCOL, '0.03');
        const ready = once(session, 'connection');
        peer.accept(msg.ITEMS);
        assert.deepEqual(await ready, [true, msg.ITEMS]);
        return peer;
    }

    it('does not open a second connection or poll after the legacy idle timeout', async () => {
        const session = create();
        await subscribe(session);
        session.start();
        await sleep(600);
        const reading = once(session, 'reading');
        gate.publish([upper], '1');
        const [channel, result] = await reading;
        assert.equal(channel, 16);
        assert.equal(result.lastValue, 86);
        assert.equal(gate.peers.length, 1);
        assert.equal(gate.frames.length, 1);
        assert.deepEqual(gate.frames[0].message.ITEMS, [16, 17, 19]);
    });

    it('handles a split UTF-8 character, broken JSON and combined telegrams on one socket', async () => {
        const session = create();
        const peer = await subscribe(session);
        const readings = [];
        session.on('reading', (id, value) => readings.push([id, value.lastValue]));
        const malformed = once(session, 'invalidFrame');
        const data = Buffer.from(frame(update({ ...upper, NAME: 'Büro' })));
        const split = data.indexOf(Buffer.from('ü')) + 1;
        peer.socket.write(data.subarray(0, split));
        await sleep(10);
        assert.deepEqual(readings, []);
        const response = once(session, 'commandResponse');
        peer.socket.write(data.subarray(split));
        peer.socket.write('{\r\n\r\n');
        peer.send(update(lower), { CMD: 'ITEM_VALUE_RES', VALUES: [{ NUMBER: '17', STATE: '-1' }] });
        await malformed;
        assert.deepEqual(await response, [17, '-1']);
        assert.deepEqual(readings, [
            [16, 86],
            [17, false],
        ]);
        assert.equal(session.connected, true);
    });

    it('keeps command replies separate from feedback, even for an unknown reply followed by ON', async () => {
        const session = create();
        const peer = await subscribe(session);
        const reply = once(session, 'commandResponse');
        peer.send({ CMD: 'ITEM_VALUE_RES', VALUES: [{ NUMBER: '17', STATE: '-1' }] });
        await reply;
        assert.equal(session.reading(17).lastValue, undefined);
        const reading = once(session, 'reading');
        gate.publish([{ NUMBER: 17, STATE: 'ON' }], '2');
        await reading;
        assert.equal(session.reading(17).lastValue, true);
        assert.equal(session.reading(17).quality, 'confirmed');
    });

    it('separates last confirmed values, invalid feedback and stale samples without setting zero', async () => {
        const session = create({ staleAfterMs: 30000 });
        await subscribe(session);
        const first = once(session, 'reading');
        gate.publish([upper], '2');
        const [, confirmed] = await first;
        assert.equal(session.reading(16, confirmed.confirmedAt + 30000).quality, 'stale');
        for (const [index, item] of [unknown, { ...unknown, VALUE: '0' }, { ...upper, VALUE: '101' }].entries()) {
            const next = once(session, 'reading');
            gate.publish([item], String(index + 3));
            const [, report] = await next;
            assert.equal(report.quality, 'unknown');
            assert.equal(report.lastValue, 86);
            assert.equal(report.confirmedAt, confirmed.confirmedAt);
        }
        const next = once(session, 'reading');
        gate.publish([{ NUMBER: 16, STATE: 'OFF', VALUE: '0' }], '6');
        await next;
        assert.equal(session.reading(16).lastValue, 0);
        assert.equal(session.reading(16).quality, 'confirmed');
    });

    it('receipts batches only when enabled and never invents OFF for unknown values', async () => {
        const session = create({ acknowledge: true });
        const peer = await subscribe(session);
        const received = [];
        session.on('reading', id => received.push(id));
        const batch = { ...update(unknown, lower, null, { NUMBER: 38, STATE: 'ON' }), TIMESTAMP: '7' };
        for (let delivery = 0; delivery < 2; delivery++) {
            const receipt = once(gate, 'request');
            peer.send(batch);
            const [, message] = await receipt;
            assert.equal(message.CMD, 'ITEM_VALUE_RES');
            assert.equal(message.PROTOCOL, '0.03');
            assert.deepEqual(message.VALUES, [
                { NUMBER: 16, STATE: 'UNDEFINED' },
                { NUMBER: 17, STATE: 'OFF' },
            ]);
        }
        assert.deepEqual(received, [16, 17]);
    });

    it('handles updates before sign-in and respects a partial channel grant', async () => {
        const session = create();
        const request = once(gate, 'request');
        const reading = once(session, 'reading');
        session.start();
        const [peer] = await request;
        peer.send(update(lower, upper), { CMD: 'ITEM_VALUE_SIGN_IN_RES', ITEMS: ['16'] });
        const [channel] = await reading;
        assert.equal(channel, 16);
        assert.equal(session.reading(17).quality, 'stale');
        assert.equal(session.reading(16).lastValue, 86);
    });

    it('isolates two subscribers and keeps the remaining client online when one leaves', async () => {
        const first = create({ acknowledge: true });
        const second = create({ channels: { 17: 'switch' } });
        const peer = await subscribe(first);
        await subscribe(second);
        const receipt = once(gate, 'request');
        const reading = once(second, 'reading');
        gate.publish([upper, lower], '11');
        assert.equal((await receipt)[0], peer);
        assert.equal((await reading)[0], 17);
        assert.equal(second.reading(16).lastValue, undefined);
        const closed = once(peer.socket, 'close');
        first.stop();
        await closed;
        const next = once(second, 'reading');
        gate.publish([{ NUMBER: 17, STATE: 'ON' }], '12');
        await next;
        assert.equal(second.reading(17).lastValue, true);
        assert.equal(second.connected, true);
        assert.equal(gate.frames.length, 3);
    });

    it('reconnects once, signs in again and requires fresh feedback after a dropped connection', async () => {
        const session = create({ retryMs: 30 });
        const peer = await subscribe(session);
        const initial = once(session, 'reading');
        gate.publish([upper], '3');
        await initial;
        const retry = once(session, 'retry');
        const next = once(gate, 'request');
        peer.socket.destroy();
        assert.equal((await retry)[0], 30);
        assert.equal(session.connected, false);
        assert.equal(session.reading(16).quality, 'stale');
        assert.equal(session.reading(16).lastValue, 86);
        session.start();
        const [replacement, request] = await next;
        assert.deepEqual(request.ITEMS, [16, 17, 19]);
        const ready = once(session, 'connection');
        replacement.accept(request.ITEMS);
        await ready;
        assert.equal(session.reading(16).quality, 'stale');
        const fresh = once(session, 'reading');
        gate.publish([upper], '4');
        await fresh;
        assert.equal(session.reading(16).quality, 'confirmed');
        assert.equal(gate.peers.length, 2);
    });

    it('backs off on rejected subscriptions, caps delays and cancels pending retries on stop', async () => {
        const session = create({ retryMs: 20, maxRetryMs: 40 });
        gate.on('request', peer => peer.accept([]));
        session.start();
        for (const delay of [20, 40, 40]) {
            assert.equal((await once(session, 'retry'))[0], delay);
        }
        session.stop();
        session.stop();
        await sleep(100);
        assert.equal(gate.peers.length, 3);
        assert.equal(session.connected, false);
    });

    it('times out a silent sign-in and stops without leaking another connection', async () => {
        const session = create({ signInMs: 120, retryMs: 20 });
        const retry = once(session, 'retry');
        session.start();
        assert.deepEqual(await retry, [20, 'Sign-in timeout']);
        session.stop();
        await sleep(60);
        assert.equal(gate.peers.length, 1);
    });

    it('receives a delayed second channel after a polling client has closed', async () => {
        const session = create();
        await subscribe(session);
        const poller = createGateway(endpoint);
        try {
            const request = once(gate, 'request');
            const polled = [];
            for (const id of ['16', '17']) {
                poller.on(id, (_error, item) => {
                    polled.push(item.NUMBER);
                    poller.disconnect();
                });
            }
            poller.signIn([16, 17]);
            const [peer, msg] = await request;
            peer.accept(msg.ITEMS);
            const left = once(peer.socket, 'close');
            const first = once(session, 'reading');
            gate.publish([upper], '12');
            await Promise.all([left, first]);
            const second = once(session, 'reading');
            gate.publish([lower], '13');
            assert.equal((await second)[0], 17);
            assert.deepEqual(polled, ['16']);
            assert.equal(session.reading(16).lastValue, 86);
            assert.equal(session.reading(17).lastValue, false);
        } finally {
            poller.client.destroy();
        }
    });

    it('handles socket errors followed by close with a single outstanding retry', async () => {
        const session = create({ retryMs: 80 });
        const peer = await subscribe(session);
        const retries = [];
        session.on('retry', delay => retries.push(delay));
        const retry = once(session, 'retry');
        peer.socket.write('x'.repeat(65537));
        const [, reason] = await retry;
        assert.match(reason, /Unterminated/);
        session.stop();
        await sleep(120);
        assert.deepEqual(retries, [80]);
        assert.equal(gate.peers.length, 1);
    });

    it('cancels a pending sign-in and permits a clean manual start', async () => {
        const session = create({ signInMs: 500 });
        const waiting = once(gate, 'request');
        session.start();
        const [peer] = await waiting;
        const closed = once(peer.socket, 'close');
        session.stop();
        await closed;
        assert.equal(session.connected, false);
        await subscribe(session);
        assert.equal(session.connected, true);
        assert.equal(gate.peers.length, 2);
    });

    it('rejects invalid endpoints, channel kinds, scenes and unsafe retry intervals', () => {
        for (const invalid of [
            { port: 0 },
            { channels: {} },
            { channels: { 42: 'switch' } },
            { channels: { 17: 'scene' } },
            { retryMs: 0 },
        ]) {
            assert.throws(() => create(invalid), RangeError);
        }
        assert.equal(gate.peers.length, 0);
    });
});
