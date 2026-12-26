'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createSocket } = require('node:dgram');
const { setTimeout: sleep } = require('node:timers/promises');
const { MobileGate } = require('../fixtures/mobile-gate');
const { states, until } = require('./states');

/**
 * Start the adapter only after the simulator owns the fixed Mobile Gate port.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 * @param {object} config Overrides for this scenario.
 * @param {Function} run Assertions to run while the adapter is active.
 * @param {string} [initialContact] Simulate an unavailable contact during an upgrade.
 */
async function withGate(h, config, run, initialContact = 'OFF') {
    const gate = new MobileGate();
    const items = [
        { NUMBER: 0, TYPE: 'SCENE', NAME: 'Test scene', DIMMABLE: false },
        { NUMBER: 16, TYPE: 'DIMMER', NAME: 'Test' },
        { NUMBER: 17, TYPE: 'BINAER', NAME: 'Test switch' },
        { NUMBER: 19, TYPE: 'BINAER', NAME: 'Test button' },
        { NUMBER: 20, TYPE: 'JALOUSIE', NAME: 'Test blind' },
    ];
    const subscriptions = [];
    const frames = [];
    gate.on('request', (peer, m) => {
        if (m.CMD === 'PROJECT_LIST_GET') {
            peer.send({
                CMD: 'PROJECT_LIST_RES',
                ITEMS: items,
                LISTS: [{ NUMBER: 1, NAME: 'Test room', ITEMS_ORDER: [16, 17] }],
            });
        }
        if (m.CMD === 'VERSION_REQ') {
            peer.send({ CMD: 'VERSION_RES', PROTOCOL: '0.03', FIRMWARE: '1', HARDWARE: '73355700', ENET: '1' });
        }
        if (m.CMD === 'ITEM_VALUE_SIGN_IN_REQ') {
            subscriptions.push(peer);
            peer.accept(m.ITEMS);
            gate.publish(
                [
                    { NUMBER: 16, VALUE: '65', STATE: 'ON' },
                    { NUMBER: 17, STATE: subscriptions.length === 1 ? 'ON' : 'OFF' },
                    { NUMBER: 19, STATE: initialContact },
                    { NUMBER: 20, STATE: 'ON', VALUE: 10 },
                ],
                String(subscriptions.length),
            );
        }
        if (m.CMD === 'ITEM_VALUE_SET') {
            frames.push({ same: peer === subscriptions.at(-1), value: m.VALUES[0] });
        }
    });
    gate.server.listen(9050, '127.0.0.1');
    await once(gate.server, 'listening');
    try {
        await h.changeAdapterConfig('enet', {
            native: {
                ip: '127.0.0.1',
                devicetype: 'Gateway',
                interval: 1200,
                gatewayMode: 'push',
                gatewayReadOnly: false,
                gatewayButtons: '',
                gatewayAcknowledge: false,
                sync_roomsandscenes: false,
                ...config,
            },
        });
        await h.startAdapter();
        const io = states(h);
        await io.wait('info.connection', true);
        await io.wait('channel16.LEVEL', 65);
        await io.wait('channel16.quality', 'confirmed');
        await until(async () => (await io.get('info.gatewayLastFeedback'))?.val > 0);
        await run({ gate, subscriptions, frames, ...io });
    } finally {
        try {
            await h.stopAdapter();
        } finally {
            await gate.close();
        }
    }
}

/**
 * Check polling with a sparse project, including scene and room IDs.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function polling(h) {
    await withGate(h, { gatewayMode: 'polling', sync_roomsandscenes: true }, async ({ gate, subscriptions, wait }) => {
        await wait('info.gatewayPushChannels', '[]');
        await wait('info.gatewayPushReconnects', 0);
        await wait('scenes.scene0.NAME', 'Test scene');
        await wait('rooms.room1.DEVICES', '16,17');
        await wait('channel17.STATE', false);
        assert.ok(subscriptions.length >= 2);
        assert.ok(
            gate.frames.every(x =>
                ['PROJECT_LIST_GET', 'VERSION_REQ', 'ITEM_VALUE_SIGN_IN_REQ'].includes(x.message.CMD),
            ),
        );
    });
}

/**
 * Occupy the discovery port before issuing sendTo so no broadcast leaves the adapter.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function checkDiscovery(h) {
    await h.enableSendTo();
    const held = createSocket('udp4');
    held.bind(2906, '127.0.0.1');
    await once(held, 'listening');
    try {
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('messagebox timeout')), 6500);
            h.sendTo('enet.0', 'discoverGateways', {}, r => {
                clearTimeout(timer);
                resolve(r);
            });
        });
        assert.deepEqual(result, { error: 'searchFailed' });
    } finally {
        held.close();
    }
}

/**
 * Verify restored values, discovery errors and subscription recovery.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function push(h) {
    await withGate(h, { gatewayReadOnly: true }, async ({ gate, subscriptions, wait, get, write }) => {
        await wait('channel17.STATE', true);
        await wait('info.gatewayFirmware', '1');
        await wait('info.gatewayHardware', '73355700');
        await wait('info.gatewayProtocol', '0.03');
        await wait('info.gatewayPushChannels', '[16,17,19,20]');
        await wait('info.gatewayPushReconnects', 0);
        await checkDiscovery(h);
        await wait('info.connection', true);
        const old = (await get('channel16.lastConfirmed')).val;
        await sleep(100);
        gate.publish([{ NUMBER: '16', VALUE: '-1', STATE: 'UNDEFINED' }], 'u');
        await wait('channel16.quality', 'unknown');
        await wait('channel16.lastConfirmed', old);
        await wait('channel16.LEVEL', 65);
        await write('channel17.STATE', false);
        await wait('channel17.STATE', true);
        const invalidAt = (await get('channel16.lastUpdate')).val;
        for (const val of [100, 0, 65]) {
            await write('channel16.LEVEL', val);
            await wait('channel16.LEVEL', 65);
            await wait('channel16.lastConfirmed', old);
            await wait('channel16.lastUpdate', invalidAt);
            await wait('channel16.quality', 'unknown');
        }
        await write('channel16.LEVEL', 77);
        gate.publish([{ NUMBER: 16, VALUE: '32', STATE: 'ON' }], 'new');
        await wait('channel16.LEVEL', 32);
        await wait('channel16.quality', 'confirmed');
        await sleep(650);
        assert.equal((await get('channel16.LEVEL')).val, 32);
        await sleep(850);
        assert.equal(subscriptions.length, 1);
        subscriptions[0].socket.destroy();
        await wait('channel16.quality', 'stale');
        await wait('channel17.STATE', false);
        await wait('channel16.quality', 'confirmed');
        await wait('info.connection', true);
        await wait('info.gatewayPushReconnects', 1);
        await wait('info.gatewayPushChannels', '[16,17,19,20]');
        assert.equal(subscriptions.length, 2);
        assert.deepEqual(gate.frames.map(x => x.message.CMD).sort(), [
            'ITEM_VALUE_SIGN_IN_REQ',
            'ITEM_VALUE_SIGN_IN_REQ',
            'PROJECT_LIST_GET',
            'VERSION_REQ',
        ]);
    });
}

/**
 * Verify command serialization, feedback and release without hardware.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function commands(h) {
    await withGate(h, { gatewayButtons: '19' }, async ({ gate, frames, subscriptions, get, wait, write }) => {
        const reply = (NUMBER, STATE) =>
            subscriptions.at(-1).send({ CMD: 'ITEM_VALUE_RES', VALUES: [{ NUMBER, STATE }] });
        await wait('channel20.LEVEL', 10);
        gate.publish([{ NUMBER: 17, STATE: 'OFF' }], 'initial');
        await wait('channel17.STATE', false);
        const original = (await get('channel16.lastConfirmed')).val;
        await write('channel16.LEVEL', 100);
        await until(() => frames.length === 1);
        for (const v of [95, 85, 75, 60, 55, 50, 45, 35, 25]) {
            await write('channel16.LEVEL', v);
        }
        await wait('channel16.LEVEL', 25, false);
        await sleep(250);
        assert.equal(frames.length, 1);
        reply('16', '65');
        await until(() => frames.length === 2);
        reply(16, 100);
        await sleep(200);
        assert.deepEqual(
            frames.map(x => x.value.VALUE),
            [100, 25],
        );
        await wait('channel16.LEVEL', 25, false);
        await wait('channel16.lastConfirmed', original);
        gate.publish([{ NUMBER: 16, VALUE: 25, STATE: 'ON' }], 'd');
        await wait('channel16.LEVEL', 25);
        await until(async () => (await get('channel16.lastConfirmed')).val > original);
        await write('channel17.STATE', true);
        await until(() => frames.length === 3);
        reply(17, 'OFF');
        await sleep(100);
        await wait('channel17.STATE', true, false);
        gate.publish([{ NUMBER: 17, STATE: 'ON' }], 's');
        await wait('channel17.STATE', true);
        await write('channel20.LEVEL', 45);
        await until(() => frames.length === 4);
        assert.deepEqual(frames[2].value, { NUMBER: 17, STATE: 'ON' });
        assert.deepEqual(frames[3].value, { NUMBER: 20, STATE: 'VALUE_BLINDS', VALUE: 45 });
        gate.publish([{ NUMBER: 20, STATE: 'ON', VALUE: 45 }], 'b');
        await wait('channel20.LEVEL', 45);
        reply('20', '10');
        await sleep(150);
        await wait('channel20.LEVEL', 45);
        assert.equal(gate.peers.length, 3);
        await write('channel16.LEVEL', 40);
        await until(() => frames.length === 5);
        await write('channel17.STATE', false);
        await until(() => subscriptions.length === 2);
        await wait('info.connection', true);
        await wait('channel16.LEVEL', 65);
        await sleep(500);
        assert.equal(frames.length, 5);
        assert.ok(frames.every(x => x.same));
        assert.equal(subscriptions.length, 2);

        await wait('channel19.STATE', false);
        gate.publish([{ NUMBER: 17, STATE: 'ON' }], 'ordinary-on');
        await wait('channel17.STATE', true);
        const stamp = (await get('channel19.lastConfirmed')).val;
        await write('channel19.STATE', true);
        await until(() => frames.length === 6);
        reply('19', '0');
        await sleep(125);
        await wait('channel19.STATE', true, false);
        await write('channel19.STATE', true);
        await wait('channel19.STATE', false);
        await wait('channel19.quality', 'stale');
        await wait('channel17.STATE', true);
        await wait('channel17.quality', 'confirmed');
        await wait('channel19.lastConfirmed', stamp);
        await wait('channel19.lastUpdate', stamp);
        assert.equal(frames.length, 6);
        await write('channel19.STATE', false);
        await wait('channel19.STATE', false);
        await sleep(150);
        assert.equal(frames.length, 6);
        await write('channel19.STATE', true);
        await until(() => frames.length === 7);
        reply('19', '0');
        gate.publish([{ NUMBER: 19, STATE: 'ON' }], 'p1');
        await wait('channel19.STATE', true);
        await sleep(5000);
        gate.publish(
            [
                { NUMBER: 19, STATE: 'OFF' },
                { NUMBER: 17, STATE: 'OFF' },
            ],
            'p2',
        );
        await wait('channel17.STATE', false);
        await wait('channel17.quality', 'confirmed');
        await wait('channel19.STATE', false);
        await wait('channel19.quality', 'confirmed');
        await sleep(2500);
        await wait('channel19.quality', 'confirmed');
        assert.deepEqual(
            frames.slice(5).map(x => x.value),
            [
                { NUMBER: 19, STATE: 'ON' },
                { NUMBER: 19, STATE: 'ON' },
            ],
        );
        assert.equal(subscriptions.length, 2);
    });
}

/**
 * Seed a previous installation with a custom state name and a confirmed value.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function upgrade(h) {
    const id = 'enet.0.channel19.STATE';
    const common = { name: 'Custom contact', type: 'boolean', role: 'switch', read: true, write: true };
    await h.objects.setObjectAsync(id, { type: 'state', common, native: {} });
    await h.states.setStateAsync(id, { val: true, ack: true });
    const before = await h.states.getStateAsync(id);
    await withGate(
        h,
        { gatewayAcknowledge: true },
        async ({ gate, frames, wait, get }) => {
            await wait('channel19.quality', 'unknown');
            const obj = await h.objects.getObjectAsync(id);
            assert.equal(obj.common.name, common.name);
            assert.equal(obj.common.type, common.type);
            assert.equal(obj.common.write, true);
            const existing = await get('channel19.STATE');
            assert.equal(existing.val, true);
            assert.equal(existing.ack, true);
            assert.equal(existing.ts, before.ts);
            assert.equal(frames.length, 0);
            gate.publish([{ NUMBER: 19, STATE: 'OFF' }], 'real-off');
            await wait('channel19.STATE', false);
            await wait('channel19.quality', 'confirmed');
            const receipts = () => gate.frames.filter(frame => frame.message.CMD === 'ITEM_VALUE_RES');
            await until(() => receipts().length >= 2, 'push receipts');
            assert.deepEqual(receipts()[1].message.VALUES, [{ NUMBER: 19, STATE: 'OFF' }]);
            assert.equal(frames.length, 0);
        },
        'UNDEFINED',
    );
}

module.exports = { polling, push, commands, upgrade };
