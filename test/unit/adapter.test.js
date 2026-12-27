'use strict';

const { describe, it } = require('mocha');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

/**
 * Load the adapter with simulated network transports and an in-memory state store.
 *
 * @param {string} devicetype Gateway or Server mode.
 * @param {object} [config] Overrides for the offline configuration.
 * @param {{ITEMS: object[], LISTS: object[]} | null} [project] Project returned by the gateway.
 * @param {{ states?: Record<string, {val: string | number | boolean, ack: boolean}>, objects?: Record<string, {common: {name: string}}> }} [existing] Previously stored objects and state values.
 */
function fixture(devicetype, config = {}, project = null, existing = {}) {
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
            callback(null, { PROTOCOL: '0.03' });
        },
        setValue(channel, value) {
            commands.push(['switch', channel, value]);
        },
        setValueDim(channel, value) {
            commands.push(['dimmer', channel, value]);
        },
    };
    class Adapter {
        constructor(options) {
            this.options = options;
            this.config = { devicetype, interval: 0, ip: '', connection_type_ssl: false, ...config };
            this.log = {
                info() {},
                debug() {},
                error(message) {
                    errors.push(message);
                },
            };
        }
        subscribeStates(pattern) {
            subscriptions.push(pattern);
        }
        setState(id, val, ack) {
            states.set(id, { val, ack });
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
        setObjectNotExists(id, obj) {
            if (!objects.has(id)) {
                objects.set(id, obj);
            }
        }
    }
    const start = proxyquire('../../build/adapter', {
        '@iobroker/adapter-core': { Adapter },
        [path.resolve(__dirname, '../../build/lib/enet')]: { gateway: () => gateway },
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

    it('keeps the gateway channel IDs and reports connection until unload', () => {
        const { options, states, commands } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject());
        assert.deepEqual(states.get('info.connection'), { val: true, ack: true });
        assert.deepEqual(states.get('channel16.NAME'), { val: 'Desk', ack: true });
        assert.deepEqual(states.get('channel17.NAME'), { val: 'Hall', ack: true });
        const channels = states.get('eNet.subscribeable_channels')?.val;
        assert.ok(typeof channels === 'string');
        assert.deepEqual(JSON.parse(channels), [16, 17]);
        assert.deepEqual(commands, ['project']);
        options.unload(() => {});
        assert.deepEqual(states.get('info.connection'), { val: false, ack: true });
    });

    it('preserves custom names and confirmed readings when rediscovering devices', () => {
        const existing = {
            states: { 'channel16.LEVEL': { val: 63, ack: true }, 'channel17.STATE': { val: true, ack: true } },
            objects: { 'channel16.LEVEL': { type: 'state', common: { name: 'My desk light' } } },
        };
        const { states, objects } = fixture('Gateway', { ip: 'gateway.invalid' }, sampleProject(), existing);
        assert.equal(objects.get('channel16.LEVEL')?.common.name, 'My desk light');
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

    it('schedules one poll after project discovery and handles sign-in success and failure', () => {
        const { polls, commands, channelUpdates, subscriptions, states } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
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

    it('does not invent readings on discovery and acknowledges real switch and level values', () => {
        const { polls, channelUpdates, states, commands } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
        assert.equal(states.has('channel17.STATE'), false);
        assert.equal(states.has('channel16.LEVEL'), false);
        const [poll] = polls;
        poll.callback();
        channelUpdates.emit('17', null, { NUMBER: '17', STATE: 'ON', VALUE: '1' });
        channelUpdates.emit('16', null, { NUMBER: 16, STATE: 'ON', VALUE: '63' });
        assert.deepEqual(states.get('channel17.STATE'), { val: true, ack: true });
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 63, ack: true });
        assert.equal(states.has('channel17.LEVEL'), false);
        assert.equal(states.has('channel16.STATE'), false);
        channelUpdates.emit('17', null, { NUMBER: 17, STATE: 'OFF' });
        channelUpdates.emit('16', null, { NUMBER: '16', VALUE: 0 });
        assert.deepEqual(states.get('channel17.STATE'), { val: false, ack: true });
        assert.deepEqual(states.get('channel16.LEVEL'), { val: 0, ack: true });
        assert.equal(commands.length, 2);
    });

    it('preserves confirmed readings on missing, unknown or invalid feedback', () => {
        const { polls, channelUpdates, states } = fixture(
            'Gateway',
            { ip: 'gateway.invalid', interval: 1000 },
            sampleProject(),
        );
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

    it('routes unacknowledged writes to the original switch and dimmer channels', () => {
        const { options, commands } = fixture('Gateway');
        options.stateChange('enet.0.channel17.STATE', { val: false, ack: false });
        options.stateChange('enet.0.channel16.LEVEL', { val: 0, ack: false });
        assert.deepEqual(commands, [
            ['switch', '17', false],
            ['dimmer', '16', 0],
        ]);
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
