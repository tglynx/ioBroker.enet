'use strict';
const { describe, it, beforeEach, afterEach } = require('mocha');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const createGateway = require('../../lib/gateway');
const GatewaySession = require('../../lib/gateway-session');
const GatewayCommands = require('../../lib/gateway-commands');
const { MobileGate } = require('../fixtures/mobile-gate');

const response = (NUMBER, STATE = '0') => ({ CMD: 'ITEM_VALUE_RES', VALUES: [{ NUMBER, STATE }] });

describe('Mobile Gate commands over loopback', function () {
    this.timeout(5000);
    let gate, endpoint, session, commands, warnings, replies;
    beforeEach(async () => {
        gate = new MobileGate();
        endpoint = await gate.listen();
        warnings = [];
        replies = [];
    });
    afterEach(async () => {
        commands?.stop();
        session?.stop();
        session = undefined;
        await gate.close();
    });

    function setup(options = {}) {
        commands = new GatewayCommands({
            log: { warn: message => warnings.push(message), debug: message => replies.push(message) },
            session,
            open: () => createGateway({ ...endpoint, session: true }),
            ...options,
        });
    }

    async function subscribe(options = {}) {
        session = new GatewaySession({
            ...endpoint,
            channels: { 16: 'level', 17: 'switch', 20: 'level', 21: 'level' },
            retryMs: 40,
        });
        session.on('connection', online => {
            if (!online) {
                commands?.cancel('Connection lost');
            }
        });
        setup(options);
        const first = once(gate, 'request');
        session.start();
        const [peer, signIn] = await first;
        assert.equal(signIn.CMD, 'ITEM_VALUE_SIGN_IN_REQ');
        const ready = once(session, 'connection');
        peer.accept([16, 17, '20']);
        await ready;
        return peer;
    }

    async function waitFor(condition) {
        for (let i = 0; i < 150 && !condition(); i++) {
            await sleep(10);
        }
        assert.ok(condition());
    }

    it('sends switches, dimmers and blinds on the subscribed socket, independent of feedback', async () => {
        const peer = await subscribe();
        const first = once(gate, 'request');
        commands.request(17, 'switch', true);
        commands.request(16, 'dimmer', 0);
        commands.request(20, 'blind', 75);
        const [source, on] = await first;
        assert.equal(source, peer);
        assert.equal(on.CMD, 'ITEM_VALUE_SET');
        assert.deepEqual(on.VALUES, [{ NUMBER: 17, STATE: 'ON' }]);
        peer.send(response(16), { CMD: 'ITEM_VALUE_RES', VALUES: [null, { NUMBER: 17 }] });
        const feedback = once(session, 'reading');
        gate.publish([{ NUMBER: 17, STATE: 'ON' }], '1');
        await feedback;
        assert.equal(session.reading(17).lastValue, true);
        assert.equal(replies.length, 0);
        assert.equal(gate.frames.length, 2);
        const dim = once(gate, 'request');
        peer.send(response('17', 'OFF'));
        const [, zero] = await dim;
        assert.match(replies[0], /ITEM_VALUE_RES channel 17, STATE="OFF", [0-9]+ ms/);
        assert.deepEqual(zero.VALUES, [{ NUMBER: 16, STATE: 'VALUE_DIMM', VALUE: 0 }]);
        assert.equal(session.reading(17).lastValue, true);
        const blind = once(gate, 'request');
        peer.send({
            CMD: 'ITEM_VALUE_RES',
            VALUES: [
                { NUMBER: 16, STATE: 72 },
                { NUMBER: '16', STATE: '72' },
            ],
        });
        const [, position] = await blind;
        assert.deepEqual(position.VALUES, [{ NUMBER: 20, STATE: 'VALUE_BLINDS', VALUE: 75 }]);
        assert.equal(session.reading(16).lastValue, undefined);
        peer.send(response(20, '-1'));
        await waitFor(() => replies.length === 3);
        assert.equal(session.reading(20).lastValue, undefined);
        assert.equal(gate.peers.length, 1);
        assert.deepEqual(warnings, []);
    });

    it('sends the first and latest dimmer value and lets other actuators pass during cooldown', async () => {
        const peer = await subscribe({ intervalMs: 250 });
        const first = once(gate, 'request');
        commands.request(16, 'dimmer', 100);
        for (let value = 99; value >= 0; value--) {
            commands.request(16, 'dimmer', value);
        }
        const [, start] = await first;
        assert.equal(start.VALUES[0].VALUE, 100);
        peer.send(response(16));
        await waitFor(() => replies.length === 1);
        const next = once(gate, 'request');
        commands.request(17, 'switch', false);
        const [, off] = await next;
        assert.equal(off.VALUES[0].STATE, 'OFF');
        const final = once(gate, 'request');
        peer.send(response(17));
        const [, target] = await final;
        assert.equal(target.VALUES[0].VALUE, 0);
        peer.send(response(16));
        await waitFor(() => replies.length === 3);
        assert.equal(gate.frames.length, 4);
        assert.equal(gate.peers.length, 1);
    });

    it('never sends on unaccepted channels, malformed values or while disconnected', async () => {
        const peer = await subscribe();
        commands.request(21, 'dimmer', 70);
        commands.request(16, 'dimmer', -1);
        commands.request(17, 'switch', 'false');
        const offline = once(session, 'connection');
        peer.socket.destroy();
        await offline;
        commands.request(16, 'dimmer', 55);
        assert.equal(warnings.length, 4);
        assert.equal(gate.frames.length, 1);
    });

    it('drops pending and queued targets on a timeout without replay on reconnect', async () => {
        const peer = await subscribe({ timeoutMs: 150 });
        const sent = once(gate, 'request');
        commands.request(16, 'dimmer', 73);
        commands.request(17, 'switch', true);
        await sent;
        const rejoin = once(gate, 'request');
        peer.send(response(17, 'ON'));
        const [other, signIn] = await rejoin;
        assert.notEqual(other, peer);
        assert.equal(signIn.CMD, 'ITEM_VALUE_SIGN_IN_REQ');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /timeout.*16, 17/);
        const ready = once(session, 'connection');
        other.accept(signIn.ITEMS);
        await ready;
        await sleep(60);
        assert.equal(gate.frames.length, 3);
        assert.equal(replies.length, 0);
        const next = once(gate, 'request');
        commands.request(17, 'switch', false);
        const [, msg] = await next;
        assert.equal(msg.VALUES[0].STATE, 'OFF');
        other.send(response(17));
        await waitFor(() => replies.length === 1);
    });

    it('discards the queue on socket loss and cancels all timers at shutdown', async () => {
        const peer = await subscribe({ timeoutMs: 200 });
        const first = once(gate, 'request');
        commands.request(16, 'dimmer', 70);
        commands.request(16, 'dimmer', 20);
        await first;
        const offline = once(session, 'connection');
        peer.socket.destroy();
        await offline;
        commands.stop();
        session.stop();
        commands.request(17, 'switch', true);
        await sleep(250);
        assert.equal(gate.frames.length, 2);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /Connection lost/);
    });

    it('drops a waiting dimmer target when the polling connection closes between commands', async () => {
        setup({ intervalMs: 300 });
        const first = once(gate, 'request');
        commands.request(16, 'dimmer', 70);
        commands.request(16, 'dimmer', 40);
        const [peer] = await first;
        peer.send(response(16));
        await waitFor(() => replies.length === 1);
        peer.socket.destroy();
        await sleep(350);
        assert.equal(gate.peers.length, 1);
        assert.equal(gate.frames.length, 1);
        assert.equal(warnings.length, 1);
    });

    it('reuses one temporary socket in polling mode and closes it when idle', async () => {
        setup();
        const first = once(gate, 'request');
        commands.request(17, 'switch', true);
        const [peer, on] = await first;
        assert.equal(on.VALUES[0].STATE, 'ON');
        const next = once(gate, 'request');
        commands.request(20, 'blind', 0);
        peer.send(response('17'));
        const [other, blind] = await next;
        assert.equal(other, peer);
        assert.deepEqual(blind.VALUES, [{ NUMBER: 20, STATE: 'VALUE_BLINDS', VALUE: 0 }]);
        peer.send(response(20));
        await waitFor(() => peer.socket.destroyed);
        assert.equal(gate.frames.length, 2);
        assert.equal(gate.peers.length, 1);
        assert.equal(replies.length, 2);
        assert.deepEqual(warnings, []);
    });
});
