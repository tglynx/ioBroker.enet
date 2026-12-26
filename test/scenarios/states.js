'use strict';
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

/**
 * Wait for a state transition or protocol event with a bounded deadline.
 *
 * @param {Function} condition Predicate that may read the test database.
 * @param {string} [message] Description of the expected event.
 */
async function until(condition, message = String(condition)) {
    const end = Date.now() + 12000;
    do {
        if (await condition()) {
            return;
        }
        await sleep(30);
    } while (Date.now() < end);
    assert.fail(`Timed out waiting for ${message}`);
}

/**
 * Access only states of the test instance.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} harness Test controller.
 */
function states(harness) {
    const get = id => harness.states.getStateAsync(`enet.0.${id}`);
    const write = (id, val) => harness.states.setStateAsync(`enet.0.${id}`, { val, ack: false });
    const wait = (id, val, ack = true) =>
        until(async () => {
            const value = await get(id);
            return value?.val === val && value?.ack === ack;
        }, `${id} = ${val} (ack ${ack})`);
    return { get, write, wait };
}

module.exports = { until, states };
