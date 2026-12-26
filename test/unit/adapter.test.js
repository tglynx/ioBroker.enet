'use strict';

const { describe, it } = require('mocha');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setImmediate: tick, setTimeout: sleep } = require('node:timers/promises');
const { MobileGate } = require('../fixtures/mobile-gate');
const GatewaySession = require('../../lib/gateway-session');
const GatewayMonitor = require('../../lib/gateway-monitor');
const { EventEmitter, once } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

/**
 * Load the adapter with simulated network transports and an in-memory state store.
 *
 * @param {string} devicetype Gateway or Server mode.
 * @param {object} [config] Overrides for the offline configuration.
 * @param {{ITEMS: object[], LISTS: object[]} | null} [project] Project returned by the gateway.
 * @param {{ states?: Record<string, any>, objects?: Record<string, any> }} [existing] Previously stored objects and state values.
 * @param {typeof GatewayMonitor} [Monitor] Monitor implementation.
 */
function fixture(devicetype, config = {}, project = null, existing = {}, Monitor = GatewayMonitor) {
    const answers = [],
        searches = [];
    class Discovery {
        stopped = false;
        discover(done) {
            searches.push({ done, owner: this });
        }
        stop() {
            this.stopped = true;
        }
    }
    const requests = [];
    const commands = [];
    const states = new Map(Object.entries(existing.states || {}));
    const subscriptions = [];
    const lookups = [];
    const errors = [];
    const polls = new Set();
    const objects = new Map(Object.entries(existing.objects || {}));
    const pending = [];
    const channelUpdates = new EventEmitter();
    const transport = protocol => ({
        request(options, respond) {
            const request = new EventEmitter();
            pending.push(request);
            return {
                write(body) {
                    requests.push({ protocol, path: options.path, port: options.port, body: JSON.parse(body) });
                },
                end() {
                    request.once('reply', respond);
                },
                on: request.on.bind(request),
                once: request.once.bind(request),
            };
        },
    });
    const gateway = {
        on: channelUpdates.on.bind(channelUpdates),
        signIn(channels, callback) {
            commands.push(['signIn', channels]);
            channelUpdates.once('reply', callback);
        },
        connect() {},
        disconnect() {},
        getProjectList(callback) {
            commands.push('project');
            if (project) {
                callback(null, project);
            } else {
                callback(new Error('offline'));
            }
        },
        getVersion(callback) {
            callback(null, { PROTOCOL: '0.03', FIRMWARE: '0.91', HARDWARE: 73355700 });
        },
        client: Object.assign(new EventEmitter(), { destroyed: false, destroy: () => channelUpdates.emit('close') }),
        setValue(channel, value, long, callback) {
            commands.push(['switch', channel, value, long]);
            callback(null, { NUMBER: channel, STATE: 'ON' });
        },
        setValueDim(channel, value, callback) {
            commands.push(['dimmer', channel, value]);
            callback(null, { NUMBER: channel, STATE: '53' });
        },
        setValueBlind(channel, value, callback) {
            commands.push(['blind', channel, value]);
            callback(null, { NUMBER: channel, STATE: '10' });
        },
    };
    class Adapter {
        constructor(options) {
            this.options = options;
            this.config = { devicetype, interval: 0, ip: '', connection_type_ssl: false, ...config };
            this.log = {
                info() {},
                warn() {},
                debug() {},
                error(message) {
                    errors.push(message);
                },
            };
        }
        sendTo(...args) {
            answers.push(args);
        }
        subscribeStates(pattern) {
            subscriptions.push(pattern);
        }
        setState(id, val, ack) {
            states.set(id, { val, ack });
        }
        async setStateChangedAsync(id, val, ack) {
            this.setStateChanged(id, val, ack);
        }
        setStateChanged(id, val, ack) {
            if (states.get(id)?.val !== val || states.get(id)?.ack !== ack) {
                this.setState(id, val, ack);
            }
        }
        getState(id, callback) {
            callback(null, states.get(id));
        }
        getObject(id, callback) {
            lookups.push(id);
            if (id.startsWith('channel')) {
                return callback(null, objects.get(id));
            }
            callback(null, { common: { role: id.endsWith('.LEVEL') ? 'level.dimmer' : 'switch' } });
        }
        getForeignObject(id) {
            lookups.push(id);
        }
        async setObjectNotExistsAsync(id, obj) {
            await Promise.resolve();
            this.setObjectNotExists(id, obj);
        }
        setObjectNotExists(id, obj) {
            if (!objects.has(id)) {
                objects.set(id, obj);
            }
        }
    }
    const start = proxyquire('../../main', {
        './lib/gateway-monitor': Monitor,
        '@iobroker/adapter-core': { Adapter },
        [path.resolve(__dirname, '../../lib/enet')]: { gateway: () => gateway, discover: Discovery },
        http: transport('http'),
        https: transport('https'),
    });
    const { options } = start();
    // Only intercept timers during synchronous startup. Never open a live polling loop.
    const original = global.setInterval;
    try {
        Reflect.set(global, 'setInterval', callback => {
            polls.add({ callback });
            return undefined;
        });
        options.ready();
    } finally {
        global.setInterval = original;
    }
    return {
        options,
        answers,
        searches,
        states,
        subscriptions,
        commands,
        requests,
        lookups,
        errors,
        polls,
        channelUpdates,
        pending,
        objects,
    };
}

function sampleProject() {
    const scenes = Array.from({ length: 16 }, (_, NUMBER) => ({ NUMBER, TYPE: 'SCENE' }));
    return {
        ITEMS: [...scenes, { NUMBER: 16, TYPE: 'DIMMER', NAME: 'Desk' }, { NUMBER: 17, TYPE: 'BINAER', NAME: 'Hall' }],
        LISTS: [],
    };
}

describe('Adapter lifecycle and connection modes', () => {
    for (const mode of ['Gateway', 'Server']) {
        it(`stays offline without a configured ${mode} and clears the connection on unload`, () => {
            const { options, subscriptions, commands, requests, states } = fixture(mode);
            assert.deepEqual(subscriptions, ['*']);
            assert.deepEqual(commands, []);
            assert.deepEqual(requests, []);
            let completed = 0;
            options.unload(() => completed++);
            assert.equal(completed, 1);
            assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
            assert.deepEqual(requests, []);
        });
    }

    it('requests the gateway project without starting a server login or issuing commands', () => {
        const { commands, requests, states } = fixture('Gateway', { ip: 'gateway.invalid' });
        assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
        assert.deepEqual(commands, ['project']);
        assert.deepEqual(requests, []);
    });

    it('keeps the gateway channel IDs and reports connection until unload', async () => {
        const { options, states, commands, objects } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject());
        assert.equal(states.has('channel16.NAME'), false);
        await tick();
        assert.equal(objects.get('channel16.ID').common.read, true);
        assert.equal(objects.get('channel17.NAME').common.write, false);
        assert.deepEqual(states.get('info.connection'), { val: true, ack: true });
        assert.deepEqual(states.get('channel16.NAME'), { val: 'Desk', ack: true });
        assert.deepEqual(states.get('channel17.NAME'), { val: 'Hall', ack: true });
        assert.deepEqual(JSON.parse(states.get('eNet.subscribeable_channels').val), [16, 17]);
        assert.deepEqual(commands, ['project']);
        options.unload(() => {});
        assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
    });

    it('preserves custom names and confirmed readings when rediscovering devices', async () => {
        const existing = {
            states: { 'channel16.LEVEL': { val: 63, ack: true }, 'channel17.STATE': { val: true, ack: true } },
            objects: { 'channel16.LEVEL': { type: 'state', common: { name: 'My desk light' } } },
        };
        const { states, objects } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject(), existing);
        await tick();
        assert.equal(objects.get('channel16.LEVEL').common.name, 'My desk light');
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 63, ack: true });
        assert.deepEqual(states.get('channel17.STATE'), { val: true, ack: true });
    });

    it('ignores malformed subscription data without opening a new gateway connection', () => {
        const { states, polls, commands } = fixture('Gateway', { ip: 'gateway.invalid', interval: 1000 });
        const [poll] = polls;
        for (const val of ['{', 'null', '{}', '[]']) {
            states.set('eNet.subscribeable_channels', { val, ack: true });
            poll.callback();
        }
        assert.deepEqual(commands, ['project']);
    });

    it('schedules one poll after project discovery and handles sign-in success and failure', async () => {
        const { polls, commands, channelUpdates, subscriptions, states } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
        await tick();
        assert.equal(polls.size, 1);
        assert.deepEqual(subscriptions, ['*']);
        const [poll] = polls;
        poll.callback();
        assert.deepEqual(commands, ['project', ['signIn', [16, 17]]]);
        channelUpdates.emit('reply', new Error('offline'));
        assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
        poll.callback();
        channelUpdates.emit('reply', null, { CMD: 'ITEM_VALUE_SIGN_IN_RES', ITEMS: [16, 17] });
        assert.deepEqual(states.get('info.connection'), { val: true, ack: true });
    });

    it('does not invent readings on discovery and acknowledges real switch and level values', async () => {
        const { polls, channelUpdates, states, commands } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
        await tick();
        assert.equal(states.has('channel17.STATE'), false);
        assert.equal(states.has('channel16.LEVEL'), false);
        const [poll] = polls;
        poll.callback();
        channelUpdates.emit('17', null, { NUMBER: '17', STATE: 'ON', VALUE: '1' });
        channelUpdates.emit('16', null, { NUMBER: 16, STATE: 'ON', VALUE: '63' });
        await tick();
        assert.deepEqual(states.get('channel17.STATE'), { val: true, ack: true });
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 63, ack: true });
        assert.equal(states.has('channel17.LEVEL'), false);
        assert.equal(states.has('channel16.STATE'), false);
        channelUpdates.emit('17', null, { NUMBER: 17, STATE: 'OFF' });
        channelUpdates.emit('16', null, { NUMBER: '16', VALUE: 0 });
        await tick();
        assert.deepEqual(states.get('channel17.STATE'), { val: false, ack: true });
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 0, ack: true });
        assert.equal(commands.length, 2);
    });

    it('preserves confirmed readings on missing, unknown or invalid feedback', async () => {
        const { polls, channelUpdates, states } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
        await tick();
        const [poll] = polls;
        poll.callback();
        states.set('channel17.STATE', { val: true, ack: true });
        states.set('channel16.LEVEL', { val: 73, ack: true });
        for (const invalid of [-1, '-1', undefined, null, '', ' ', 'UNKNOWN', false, 101, '42px']) {
            channelUpdates.emit('17', null, { NUMBER: 17, STATE: invalid });
            channelUpdates.emit('16', null, { NUMBER: 16, VALUE: invalid });
            assert.deepEqual(states.get('channel17.STATE'), { val: true, ack: true });
            assert.deepEqual(states.get('channel16.LEVEL'), { val: 73, ack: true });
        }
        states.set('channel17.STATE', { val: false, ack: true });
        channelUpdates.emit('17', null, { NUMBER: 17, STATE: 'UNKNOWN' });
        assert.deepEqual(states.get('channel17.STATE'), { val: false, ack: true });
    });

    it('skips logout when the server address or session is empty, even with default states', () => {
        for (const ip of ['', 'server.invalid']) {
            const { options, requests, states } = fixture('Server', { ip });
            states.set('info.SessionID', { val: ip ? '' : 'stale', ack: true });
            states.set('info.CounterID', { val: '0', ack: true });
            let completed = 0;
            options.unload(() => completed++);
            assert.equal(completed, 1);
            assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
            assert.equal(requests.length, ip ? 1 : 0);
        }
    });

    it('sends one valid logout for a session and handles transport failure before any response', () => {
        const { options, requests, states, pending, errors } = fixture('Server', { ip: 'server.invalid' });
        states.set('info.SessionID', { val: 'test-session', ack: true });
        states.set('info.CounterID', { val: '7', ack: true });
        let completed = 0;
        options.unload(() => completed++);
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[1].body, { jsonrpc: '2.0', method: 'userLogout', params: null, id: '8' });
        pending[1].emit('error', new Error('unreachable'));
        assert.equal(completed, 1);
        assert.ok(errors.some(message => message.includes('unreachable')));
        assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
    });

    it('clears session data once the HTTPS logout response has finished', () => {
        const { options, states, requests, pending } = fixture('Server', {
            ip: 'server.invalid',
            connection_type_ssl: true,
            connection_port: 8443,
        });
        states.set('info.SessionID', { val: 'test-session', ack: true });
        states.set('info.CounterID', { val: '1', ack: true });
        let completed = 0;
        options.unload(() => completed++);
        assert.equal(completed, 0);
        assert.equal(requests[1].protocol, 'https');
        assert.equal(requests[1].path, '/jsonrpc/visualization');
        assert.equal(requests[1].port, 8443);
        const response = Object.assign(new EventEmitter(), { resume() {} });
        pending[1].emit('reply', response);
        response.emit('end');
        pending[1].emit('error', new Error('late socket error'));
        assert.equal(completed, 1);
        assert.deepEqual(states.get('info.SessionID'), { val: '', ack: true });
        assert.deepEqual(states.get('info.CounterID'), { val: '0', ack: true });
    });

    it('does not send acknowledged feedback back to the gateway', () => {
        const { options, commands, lookups } = fixture('Gateway');
        options.stateChange('enet.0.channel16.LEVEL', { val: 63, ack: true });
        options.stateChange('enet.0.channel17.STATE', { val: true, ack: true });
        options.stateChange('enet.0.channel17.STATE', null);
        options.stateChange('enet.0.info.connection', { val: true, ack: false });
        assert.deepEqual(lookups, []);
        assert.deepEqual(commands, []);
    });

    it('routes validated writes by project type and never acknowledges a command response as feedback', async () => {
        const project = sampleProject();
        project.ITEMS.push({ NUMBER: 20, TYPE: 'JALOUSIE', NAME: 'Shutter' });
        const { options, commands, states } = fixture('Gateway', { ip: 'gateway.invalid' }, project);
        await tick();
        options.stateChange('enet.0.channel17.STATE', { val: false, ack: false });
        options.stateChange('enet.0.channel16.LEVEL', { val: 0, ack: false });
        options.stateChange('enet.0.channel20.LEVEL', { val: 55, ack: false });
        assert.deepEqual(commands, ['project', ['switch', 17, false, false], ['dimmer', 16, 0], ['blind', 20, 55]]);
        for (const id of ['channel17.STATE', 'channel16.LEVEL', 'channel20.LEVEL', 'channel16.lastConfirmed']) {
            assert.equal(states.has(id), false);
        }
        options.unload(() => {});
    });

    it('ignores unknown channels, wrong properties and invalid values', async () => {
        const { options, commands } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject());
        await tick();
        for (const val of [null, undefined, NaN, Infinity, -1, 101, true, '50']) {
            options.stateChange('enet.0.channel16.LEVEL', { val, ack: false });
        }
        for (const name of [
            'channel17.LEVEL',
            'channel20.LEVEL',
            'channel16.LEVEL.other',
            'channel16.STATE',
            'channel42.STATE',
            'channel17.STATE',
        ]) {
            options.stateChange(`enet.0.${name}`, { val: 1, ack: false });
        }
        assert.deepEqual(commands, ['project']);
        options.unload(() => {});
    });

    for (const ssl of [false, true]) {
        const protocol = ssl ? 'https' : 'http';
        it(`starts the Smart Home Server handshake using ${protocol} without opening a gateway`, () => {
            const port = ssl ? 8443 : 8080;
            const { options, commands, requests, lookups } = fixture('Server', {
                ip: 'server.invalid',
                connection_type_ssl: ssl,
                connection_port: port,
            });
            assert.equal(requests.length, 1);
            assert.equal(requests[0].protocol, protocol);
            assert.equal(requests[0].path, '/jsonrpc/management');
            assert.equal(requests[0].port, port);
            assert.equal(requests[0].body.method, 'getDigestAuthentificationInfos');
            options.stateChange('enet.0.room.device.value', { val: true, ack: true });
            options.stateChange('enet.0.channel17.STATE', { val: true, ack: false });
            assert.deepEqual(lookups, []);
            assert.deepEqual(commands, []);
        });
    }
});

// The real adapter and subscription run together. Only redirect the socket to the simulator.
describe('Mobile Gate monitoring in the adapter', function () {
    this.timeout(5000);

    it('keeps polling as the default and blocks actuator writes in read-only mode', async () => {
        const { options, commands, states, objects, polls, channelUpdates } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 10000, gatewayReadOnly: true },
            sampleProject(),
        );
        options.stateChange('enet.0.channel16.LEVEL', { val: 92, ack: false });
        options.stateChange('enet.0.channel17.STATE', { val: true, ack: false });
        assert.deepEqual(commands, ['project']);
        assert.equal(polls.size, 1);
        await tick();
        const [poll] = polls;
        poll.callback();
        poll.callback();
        assert.deepEqual(commands, ['project', ['signIn', [16, 17]]]);
        assert.equal(states.get('channel16.quality').val, 'stale');
        channelUpdates.emit('reply', null, { ITEMS: [16, 17] });
        channelUpdates.emit('16', null, { NUMBER: '16', VALUE: '86', STATE: 'ON' });
        await tick();
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 86, ack: true });
        assert.equal(states.get('channel16.quality').val, 'confirmed');
        const timestamp = states.get('channel16.lastConfirmed').val;
        assert.ok(Number.isInteger(timestamp));
        assert.equal(timestamp, states.get('channel16.lastUpdate').val);
        assert.equal(states.get('info.gatewayLastFeedback').val, timestamp);
        assert.equal(states.get('info.gatewayPushChannels').val, '[]');
        assert.equal(states.get('info.gatewayPushReconnects').val, 0);
        assert.equal(objects.get('channel16.lastConfirmed').common.write, false);
        assert.equal(Object.keys(objects.get('channel16.quality').common.name).length, 11);
        options.unload(() => {});
        assert.equal(states.get('channel16.quality').val, 'stale');
        assert.equal(states.get('channel16.lastConfirmed').val, timestamp);
    });

    it('does not acknowledge an invented value before receiving any feedback', async () => {
        const { options, states, commands } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', gatewayReadOnly: true },
            sampleProject(),
        );
        await tick();
        const request = { val: 100, ack: false };
        states.set('channel16.LEVEL', request);
        options.stateChange('enet.0.channel16.LEVEL', request);
        await tick();
        assert.deepEqual(states.get('channel16.LEVEL'), request);
        assert.equal(states.get('channel16.quality').val, 'stale');
        assert.equal(states.has('channel16.lastConfirmed'), false);
        assert.deepEqual(commands, ['project']);
    });

    it('restores zero and false locally without confirming the request or refreshing diagnostics', async () => {
        const { options, states, commands, polls, channelUpdates } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 10000, gatewayReadOnly: true },
            sampleProject(),
        );
        await tick();
        const [poll] = polls;
        poll.callback();
        channelUpdates.emit('reply', null, { ITEMS: [16, 17] });
        channelUpdates.emit('16', null, { NUMBER: 16, VALUE: 0 });
        channelUpdates.emit('17', null, { NUMBER: 17, STATE: 'OFF' });
        await tick();
        const before = new Map(states);
        for (const { key, val } of [
            { key: 'channel16.LEVEL', val: 100 },
            { key: 'channel17.STATE', val: true },
            { key: 'channel16.LEVEL', val: 0 },
        ]) {
            const request = { val, ack: false };
            states.set(key, request);
            options.stateChange(`enet.0.${key}`, request);
            await tick();
            assert.deepEqual(states, before);
        }
        assert.deepEqual(commands, ['project', ['signIn', [16, 17]]]);
    });

    it('lets new feedback win even if a read-only restoration is still in flight', async () => {
        const writes = [];
        let release = () => {};
        const pending = new Promise(resolve => {
            release = () => resolve(undefined);
        });
        const monitor = new GatewayMonitor({
            config: { gatewayReadOnly: true },
            setState() {},
            async setStateChangedAsync(id, value, ack) {
                if (value === 65 && writes.length === 1) {
                    await pending;
                }
                writes.push([id, value, ack]);
            },
        });
        monitor.publishValue('channel16.LEVEL', 65);
        await tick();
        monitor.restoreReading('channel16.LEVEL');
        await tick();
        monitor.publishValue('channel16.LEVEL', 32);
        await tick();
        assert.equal(writes.length, 1);
        release();
        await tick();
        assert.deepEqual(
            writes.map(r => r[1]),
            [65, 65, 32],
        );
        monitor.stop();
        monitor.restoreReading('channel16.LEVEL');
        await tick();
        assert.equal(writes.length, 3);
    });

    it('uses the project channel number for sparse projects and leaves scene 42 alone', async () => {
        const items = [
            { NUMBER: '19', TYPE: 'Binaer', NAME: 'Hall' },
            { NUMBER: 30, TYPE: 'Jalousie', NAME: 'Shutter' },
            { NUMBER: 42, TYPE: 'Scene', NAME: 'Master' },
        ];
        const { states, objects, polls, channelUpdates } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 10000 },
            { ITEMS: items, LISTS: [] },
            { objects: { 'channel19.quality': { common: { name: 'Custom' } } } },
        );
        await tick();
        assert.deepEqual(JSON.parse(states.get('eNet.subscribeable_channels').val), [19, 30]);
        assert.equal(objects.get('channel19.quality').common.name, 'Custom');
        assert.equal(objects.has('channel42.quality'), false);
        const [poll] = polls;
        poll.callback();
        channelUpdates.emit('30', null, { NUMBER: 30, VALUE: '0' });
        await tick();
        assert.deepEqual(states.get('channel30.LEVEL'), { val: 0, ack: true });
        assert.equal(states.get('channel30.quality').val, 'confirmed');
    });

    it('does not apply Mobile Gate options to the Smart Home Server', () => {
        const { polls, commands, requests, options, lookups } = fixture('Server', {
            ip: 'server.invalid',
            interval: 30000,
            gatewayMode: 'push',
            gatewayReadOnly: true,
            gatewayAcknowledge: true,
        });
        assert.equal(polls.size, 1);
        assert.equal(requests[0].body.method, 'getDigestAuthentificationInfos');
        options.stateChange('enet.0.room.device.value', { val: true, ack: false });
        assert.deepEqual(lookups, ['enet.0.room.device']);
        assert.deepEqual(commands, []);
    });

    for (const acknowledge of [false, true]) {
        it(`runs a single push subscription, receipts ${acknowledge ? 'on' : 'off'}, and recovers after disconnect`, async () => {
            const gate = new MobileGate();
            const endpoint = await gate.listen();
            class LocalSession extends GatewaySession {
                constructor(opts) {
                    super({ ...opts, ...endpoint, retryMs: 30 });
                }
            }
            const Monitor = proxyquire('../../lib/gateway-monitor', { './gateway-session': LocalSession });
            const request = once(gate, 'request');
            const { options, states, polls, commands } = fixture(
                'Gateway',
                {
                    ip: '127.0.0.1',
                    interval: 10000,
                    gatewayMode: 'push',
                    gatewayReadOnly: true,
                    gatewayAcknowledge: acknowledge,
                },
                sampleProject(),
                {},
                Monitor,
            );
            const waitFor = async condition => {
                for (let i = 0; i < 150 && !condition(); i++) {
                    await sleep(10);
                }
                assert.ok(condition());
            };
            const value = id => states.get(id)?.val;
            try {
                const [peer, msg] = await request;
                assert.equal(polls.size, 0);
                assert.equal(msg.CMD, 'ITEM_VALUE_SIGN_IN_REQ');
                assert.deepEqual(msg.ITEMS.map(Number), [16, 17]);
                assert.equal(value('info.connection'), false);
                peer.accept(msg.ITEMS);
                gate.publish(
                    [
                        { NUMBER: '16', STATE: 'ON', VALUE: '86' },
                        { NUMBER: 17, STATE: 'OFF' },
                    ],
                    '11',
                );
                await waitFor(() => value('channel16.quality') === 'confirmed' && value('channel17.STATE') === false);
                assert.equal(value('info.connection'), true);
                assert.equal(value('channel16.LEVEL'), 86);
                assert.equal(value('info.gatewayPushChannels'), '[16,17]');
                assert.equal(value('info.gatewayPushReconnects'), 0);
                const feedback = value('info.gatewayLastFeedback');
                assert.equal(feedback, value('channel17.lastConfirmed'));
                const confirmed = value('channel16.lastConfirmed');
                states.set('channel17.STATE', { val: true, ack: false });
                options.stateChange('enet.0.channel17.STATE', { val: true, ack: false });
                await tick();
                assert.deepEqual(states.get('channel17.STATE'), { val: false, ack: true });
                assert.deepEqual(commands, ['project']);
                await sleep(10);
                gate.publish([{ NUMBER: 16, STATE: 'UNDEFINED', VALUE: '0' }], '12');
                await waitFor(() => value('channel16.quality') === 'unknown');
                assert.ok(value('channel16.lastUpdate') > confirmed);
                const invalidAt = value('channel16.lastUpdate');
                states.set('channel16.LEVEL', { val: 17, ack: false });
                options.stateChange('enet.0.channel16.LEVEL', { val: 17, ack: false });
                await tick();
                assert.deepEqual(states.get('channel16.LEVEL'), { val: 86, ack: true });
                assert.equal(value('channel16.quality'), 'unknown');
                assert.equal(value('channel16.lastUpdate'), invalidAt);
                assert.equal(value('channel16.lastConfirmed'), confirmed);
                assert.equal(value('channel16.LEVEL'), 86);
                if (acknowledge) {
                    await waitFor(() => gate.frames.length >= 3);
                }
                assert.deepEqual(
                    gate.frames.map(x => x.message.CMD),
                    ['ITEM_VALUE_SIGN_IN_REQ', ...(acknowledge ? ['ITEM_VALUE_RES', 'ITEM_VALUE_RES'] : [])],
                );
                assert.equal(value('info.gatewayLastFeedback'), feedback);
                const rejoin = once(gate, 'request');
                peer.socket.destroy();
                const [next, sub] = await rejoin;
                assert.equal(value('info.connection'), false);
                assert.equal(value('channel17.quality'), 'stale');
                assert.equal(value('channel16.lastConfirmed'), confirmed);
                states.set('channel17.STATE', { val: true, ack: false });
                options.stateChange('enet.0.channel17.STATE', { val: true, ack: false });
                await tick();
                assert.deepEqual(states.get('channel17.STATE'), { val: false, ack: true });
                assert.equal(value('channel17.quality'), 'stale');
                assert.equal(value('info.gatewayPushChannels'), '[]');
                assert.equal(value('info.gatewayPushReconnects'), 0);
                assert.equal(value('info.gatewayLastFeedback'), feedback);
                assert.deepEqual(sub.ITEMS.map(Number), [16, 17]);
                next.accept([17, 17, 39]);
                await waitFor(() => value('info.connection'));
                assert.equal(value('info.gatewayPushChannels'), '[17]');
                assert.equal(value('info.gatewayPushReconnects'), 1);
                assert.equal(value('info.gatewayLastFeedback'), feedback);
                assert.equal(value('channel16.quality'), 'stale');
                gate.publish([{ NUMBER: 17, STATE: 'ON' }], '13');
                await waitFor(() => value('channel17.STATE') === true);
                assert.equal(value('channel17.quality'), 'confirmed');
                assert.equal(value('channel16.quality'), 'stale');
            } finally {
                options.unload(() => {});
                await gate.close();
            }
            assert.equal(value('info.connection'), false);
            assert.equal(value('info.gatewayPushChannels'), '[]');
            assert.equal(value('channel17.quality'), 'stale');
        });
    }
});

describe('Mobile Gate startup and configuration', function () {
    this.timeout(5000);

    it('resets gateway diagnostics without a configured address and preserves custom names', async () => {
        const { options, states, objects, commands } = fixture('Gateway', {}, null, {
            objects: { 'info.gatewayPushChannels': { common: { name: 'Custom' } } },
            states: {
                'info.gatewayPushChannels': { val: '[19]', ack: true },
                'info.gatewayPushReconnects': { val: 4, ack: true },
                'info.gatewayLastFeedback': { val: 123, ack: true },
            },
        });
        await tick();
        assert.equal(objects.get('info.gatewayPushChannels').common.name, 'Custom');
        assert.equal(objects.get('info.gatewayLastFeedback').common.role, 'date');
        assert.equal(objects.get('info.gatewayPushReconnects').common.write, false);
        assert.deepEqual(states.get('info.gatewayPushChannels'), { val: '[]', ack: true });
        assert.deepEqual(states.get('info.gatewayPushReconnects'), { val: 0, ack: true });
        assert.deepEqual(states.get('info.gatewayLastFeedback'), { val: 0, ack: true });
        assert.deepEqual(commands, []);
        options.unload(() => {});
        const server = fixture('Server');
        await tick();
        assert.equal(server.objects.has('info.gatewayPushChannels'), false);
        server.options.unload(() => {});
    });
    it('uses the latest feedback when diagnostic objects are slow to initialize', async () => {
        const values = new Map();
        const monitor = new GatewayMonitor({
            config: {},
            setState() {},
            setObjectNotExistsAsync: async () => {},
            setStateChanged: (id, value) => values.set(id, value),
            setStateChangedAsync: async () => {},
        });
        const ready = monitor.initDiagnostics();
        monitor.publishValue('channel19.STATE', true, 123);
        assert.equal(values.size, 0);
        await ready;
        assert.equal(values.get('info.gatewayLastFeedback'), 123);
        monitor.stop();
    });
    it('retries failed discovery without polling and cancels retries on unload', async () => {
        const { options, commands, polls, states } = fixture('Gateway', {
            ip: 'gateway.invalid',
            interval: 10000,
            gatewayMode: 'push',
        });
        try {
            await sleep(1150);
            assert.deepEqual(commands, ['project', 'project']);
            assert.equal(polls.size, 0);
            assert.equal(states.get('info.connection').val, false);
        } finally {
            options.unload(() => {});
        }
        await sleep(2100);
        assert.deepEqual(commands, ['project', 'project']);
    });

    it('never forwards changes to diagnostic states as commands', () => {
        const { options, commands, lookups } = fixture('Gateway');
        for (const key of ['quality', 'lastConfirmed', 'lastUpdate', 'NAME']) {
            options.stateChange(`enet.0.channel16.${key}`, { val: 1, ack: false });
        }
        assert.deepEqual(commands, []);
        assert.deepEqual(lookups, []);
    });

    it('ships safe defaults and all Mobile Gate labels in eleven languages', () => {
        const { native } = require('../../io-package.json');
        const { items } = require('../../admin/jsonConfig.json');
        assert.equal(native.gatewayMode, 'polling');
        assert.equal(native.gatewayAcknowledge, false);
        assert.equal(native.gatewayReadOnly, false);
        assert.equal(native.gatewayButtons, '');
        assert.deepEqual(
            items.gatewayMode.options.map(option => option.value),
            ['polling', 'push'],
        );
        const keys = [
            items.gatewayMode.label,
            ...items.gatewayMode.options.map(option => option.label),
            items.gatewayReadOnly.label,
            items.gatewayReadOnly.help,
            items.gatewayAcknowledge.label,
            items.gatewayAcknowledge.help,
            items.gatewayButtons.label,
            items.gatewayButtons.help,
            'quality',
            'lastUpdate',
            'lastConfirmed',
            'gatewayPushChannels',
            'gatewayPushReconnects',
            'gatewayLastFeedback',
        ];
        for (const lang of ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn']) {
            const labels = require(`../../admin/i18n/${lang}.json`);
            for (const key of keys) {
                assert.ok(labels[key]?.trim(), `${lang} ${key}`);
            }
        }
    });
});
describe('Mobile Gate feedback after writes', function () {
    function create(buttons = '', readOnly = false) {
        const states = new Map(),
            sent = [],
            warnings = [];
        const set = (id, val, ack) => states.set(id, { val, ack });
        const adapter = {
            config: { gatewayButtons: buttons, gatewayReadOnly: readOnly },
            log: { warn: m => warnings.push(m), debug() {}, error: assert.fail },
            setObjectNotExistsAsync: async () => {},
            setState: set,
            setStateChanged: set,
            setStateChangedAsync: async (id, val, ack) => set(id, val, ack),
        };
        const monitor = new GatewayMonitor(
            adapter,
            () => ({
                client: Object.assign(new EventEmitter(), { destroy() {} }),
                setValue(id, value, long, callback) {
                    sent.push([id, value, long]);
                    callback(null, { NUMBER: String(id), STATE: '0' });
                },
            }),
            70,
        );
        const command = val => {
            set('channel19.STATE', val, false);
            monitor.command('channel19.STATE', val);
        };
        const report = STATE => monitor.pollReading(19, { NUMBER: '19', STATE });
        return { monitor, states, sent, command, report, warnings };
    }
    const items = [
        { NUMBER: 19, TYPE: 'Binaer' },
        { NUMBER: 16, TYPE: 'Dimmer' },
    ];
    it('follows OFF on unlisted binary channels without inferring a button from short pulses', async () => {
        const { monitor, states, sent, command, report } = create();
        try {
            await monitor.configure(items);
            for (let i = 0; i < 3; i++) {
                report('ON');
                await tick();
                assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: true });
                report('OFF');
                await tick();
                assert.deepEqual(states.get('channel19.STATE'), { val: false, ack: true });
            }
            report('ON');
            await sleep(120);
            assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: true });
            assert.equal(states.get('channel19.quality').val, 'confirmed');
            command(false);
            assert.deepEqual(sent, [[19, false, false]]);
        } finally {
            monitor.stop();
        }
    });
    it('sends one press, absorbs repeats and uses real release feedback', async () => {
        const { monitor, states, sent, command, report, warnings } = create(' 19,19, 16, abc, 50');
        try {
            await monitor.configure(items);
            assert.equal(warnings.length, 3);
            report('OFF');
            await tick();
            command(true);
            command(true);
            assert.deepEqual(sent, [[19, true, false]]);
            assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: false });
            report('ON');
            await tick();
            assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: true });
            report('OFF');
            await sleep(120);
            assert.deepEqual(states.get('channel19.STATE'), { val: false, ack: true });
            assert.equal(states.get('channel19.quality').val, 'confirmed');
            command(false);
            await tick();
            assert.deepEqual(states.get('channel19.STATE'), { val: false, ack: true });
            assert.deepEqual(sent, [[19, true, false]]);
            command(true);
            assert.equal(sent.length, 2);
        } finally {
            monitor.stop();
        }
    });
    for (const withOn of [false, true]) {
        it(`releases locally without OFF, real ON = ${withOn}, without inventing timestamps`, async () => {
            const { monitor, states, sent, command, report } = create('19');
            try {
                await monitor.configure(items);
                report('OFF');
                await tick();
                command(true);
                if (withOn) {
                    report('ON');
                }
                const before = states.get('channel19.lastConfirmed');
                await sleep(120);
                assert.deepEqual(states.get('channel19.STATE'), { val: false, ack: true });
                assert.equal(states.get('channel19.quality').val, 'stale');
                assert.deepEqual(states.get('channel19.lastConfirmed'), before);
                assert.deepEqual(states.get('channel19.lastUpdate'), before);
                assert.deepEqual(sent, [[19, true, false]]);
                report('OFF');
                await tick();
                assert.equal(states.get('channel19.quality').val, 'confirmed');
            } finally {
                monitor.stop();
            }
        });
    }
    it('restores a cached reading after a missing switch report and accepts late feedback', async () => {
        const { monitor, states, sent, command, report } = create();
        try {
            await monitor.configure(items);
            report('ON');
            await tick();
            const before = states.get('channel19.lastConfirmed');
            command(false);
            await sleep(120);
            assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: true });
            assert.equal(states.get('channel19.quality').val, 'stale');
            assert.deepEqual(states.get('channel19.lastConfirmed'), before);
            report('OFF');
            await tick();
            assert.deepEqual(states.get('channel19.STATE'), { val: false, ack: true });
            assert.equal(states.get('channel19.quality').val, 'confirmed');
            assert.deepEqual(sent, [[19, false, false]]);
        } finally {
            monitor.stop();
        }
    });
    it('never fabricates an initial switch value or runs timers after stop', async () => {
        const { monitor, states, command } = create();
        await monitor.configure(items);
        command(true);
        await sleep(120);
        assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: false });
        assert.equal(states.has('channel19.lastConfirmed'), false);
        monitor.stop();
        const b = create('19');
        await b.monitor.configure(items);
        b.command(true);
        b.monitor.stop();
        await sleep(120);
        assert.deepEqual(b.states.get('channel19.STATE'), { val: true, ack: false });
    });
    it('keeps read-only feedback intact even for configured buttons', async () => {
        const { monitor, states, sent, command, report } = create('19', true);
        try {
            await monitor.configure(items);
            report('ON');
            command(false);
            await sleep(120);
            assert.deepEqual(states.get('channel19.STATE'), { val: true, ack: true });
            assert.equal(states.get('channel19.quality').val, 'confirmed');
            assert.deepEqual(sent, []);
        } finally {
            monitor.stop();
        }
    });
});

describe('Gateway discovery in Admin', () => {
    const request = { from: 'system.adapter.admin.0', command: 'discoverGateways', callback: { id: 123 } };
    it('only searches on demand, lists IPs without applying them and stops on unload', () => {
        const { options, answers, searches, commands } = fixture('Gateway');
        options.message({ ...request, callback: null });
        options.message({ ...request, command: 'other' });
        assert.equal(searches.length, 0);
        options.message(request);
        options.message(request);
        assert.equal(searches.length, 1);
        assert.equal(answers[0][2].error, 'searchBusy');
        searches[0].done(null, [{ host: '192.0.2.3', name: 'ignored' }, { host: '192.0.2.2' }]);
        assert.deepEqual(answers[1], [
            request.from,
            request.command,
            { result: 'found', args: ['192.0.2.2, 192.0.2.3'] },
            request.callback,
        ]);
        options.message(request);
        searches[1].done(null, []);
        assert.deepEqual(answers[2][2], { result: 'none' });
        options.message(request);
        searches[2].done(new Error('bind failed'), []);
        assert.equal(answers[3][2].error, 'searchFailed');
        options.message(request);
        options.unload(() => {});
        assert.equal(searches[3].owner.stopped, true);
        searches[3].done(null, []);
        assert.equal(answers.length, 4);
        assert.deepEqual(commands, []);
    });
    it('only prefills the form for one discovery when explicitly requested', () => {
        const { options, answers, searches, commands } = fixture('Gateway');
        const fill = { ...request, message: { fillIp: true } };
        options.message(request);
        searches[0].done(null, [{ host: '192.0.2.11' }]);
        assert.deepEqual(answers[0][2], { result: 'found', args: ['192.0.2.11'] });
        options.message(fill);
        searches[1].done(null, [{ host: '192.0.2.11' }]);
        assert.deepEqual(answers[1][2], { result: 'filled', args: ['192.0.2.11'], native: { ip: '192.0.2.11' } });
        options.message(fill);
        searches[2].done(null, [{ host: '192.0.2.11' }, { host: '192.0.2.12' }]);
        assert.deepEqual(answers[2][2], { result: 'found', args: ['192.0.2.11, 192.0.2.12'] });
        options.message(fill);
        searches[3].done(null, []);
        assert.deepEqual(answers[3][2], { result: 'none' });
        assert.deepEqual(commands, []);
        options.unload(() => {});
    });
    it('leaves the Smart Home Server alone', () => {
        const { options, answers, searches } = fixture('Server');
        options.message(request);
        assert.equal(answers[0][2].error, 'gatewayOnly');
        assert.equal(searches.length, 0);
    });
    it('publishes the existing gateway version response as read-only metadata', async () => {
        const { states, objects, options } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject(), {
            objects: { 'info.gatewayHardware': { common: { name: 'Custom' } } },
        });
        await tick();
        assert.deepEqual(states.get('info.gatewayProtocol'), { val: '0.03', ack: true });
        assert.equal(states.get('info.gatewayFirmware').val, '0.91');
        assert.equal(states.get('info.gatewayHardware').val, '73355700');
        assert.equal(objects.get('info.gatewayHardware').common.name, 'Custom');
        assert.equal(objects.get('info.gatewayProtocol').common.write, false);
        assert.equal(Object.keys(objects.get('info.gatewayFirmware').common.name).length, 11);
        options.unload(() => {});
    });
    it('keeps the gateway row stable and the server port independent of discovery', () => {
        const { items } = require('../../admin/jsonConfig.json');
        const fields = [items.ip, items._gatewayPort, items._discoverGateways, items._discoverAndFill];
        assert.equal(items._gatewayPort.type, 'pattern');
        assert.equal(items._gatewayPort.pattern, '9050');
        assert.equal(items.connection_port.type, 'number');
        assert.equal(items.connection_port.hidden, "data.devicetype === 'Gateway'");
        assert.equal(items._discoverAndFill.disabled, '!!data.ip || !_alive');
        for (const item of fields.slice(1)) {
            assert.equal(Reflect.get(item, 'hidden'), "data.devicetype !== 'Gateway'");
        }
        for (const size of ['md', 'lg', 'xl']) {
            assert.equal(
                fields.reduce((total, item) => total + item[size], 0),
                12,
            );
        }
        assert.deepEqual(
            fields.map(item => item.sm),
            [6, 6, 6, 6],
        );
        assert.deepEqual(
            fields.map(item => item.xs),
            [12, 12, 12, 12],
        );
    });

    it('enables the messagebox and translates all new labels', () => {
        assert.equal(require('../../io-package.json').common.messagebox, true);
        const b = require('../../admin/jsonConfig.json').items._discoverGateways;
        assert.equal(b.command, request.command);
        const { _discoverAndFill: fill, _gatewayStoppedHint: hint } = require('../../admin/jsonConfig.json').items;
        assert.equal(fill.useNative, true);
        assert.equal(fill.data.fillIp, true);
        assert.equal(fill.command, request.command);
        assert.match(fill.disabled, /data[.]ip/);
        assert.match(hint.hidden, /_alive/);
        for (const lang of ['en', 'de', 'fr', 'it', 'pt', 'es', 'ru', 'nl', 'pl', 'uk', 'zh-cn']) {
            const entries = require(`../../admin/i18n/${lang}.json`);
            for (const k of [
                b.label,
                fill.label,
                fill.result.filled,
                hint.text,
                ...Object.values(b.result),
                ...Object.values(b.error),
                'gatewayProtocol',
                'gatewayFirmware',
                'gatewayHardware',
            ]) {
                assert.ok(entries[k]?.trim(), k);
            }
            assert.match(entries[b.result.found], /%s/);
        }
    });
});
