'use strict';

const { describe, it } = require('mocha');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();

describe('Compiled adapter entry point', () => {
    it('exports a factory without starting the adapter when loaded in compact mode', () => {
        const { main } = require('../../package.json');
        assert.equal(main, 'build/main.js');
        const calls = [];
        const instance = {};
        const create = proxyquire(`../../${main}`, {
            './adapter.js': options => {
                calls.push(options);
                return instance;
            },
        });
        assert.equal(calls.length, 0);
        const options = { compact: true, instance: 1 };
        assert.equal(create(options), instance);
        assert.deepEqual(calls, [options]);
    });
});
