'use strict';
const path = require('node:path');
const { tests } = require('@iobroker/testing');
const gateway = require('./scenarios/gateway');
const server = require('./scenarios/server');

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite, it }) {
        const scenarios = {
            'Polling, rooms and scenes': gateway.polling,
            'Read-only push, discovery and reconnect': gateway.push,
            'Writes and momentary switches': gateway.commands,
            'Existing custom names and values': gateway.upgrade,
            'Smart Home Server': server,
        };
        for (const [title, run] of Object.entries(scenarios)) {
            suite(title, getHarness => {
                it('runs against a local simulator', async function () {
                    this.timeout(75000);
                    await run(getHarness());
                });
            });
        }
    },
});
