'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { states, until } = require('./states');

/**
 * Exercise the Smart Home Server session with a synthetic project and no real credentials.
 *
 * @param {import('@iobroker/testing').IntegrationTestHarness} h Test controller.
 */
async function server(h) {
    const session = 'test-session';
    const calls = [];
    const errors = [];
    const room = { name: 'Room', deviceUIDs: [] };
    const floor = { name: 'Floor', childLocations: [room] };
    const project = { name: 'Demo', childLocations: [floor] };
    const service = createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => {
            body += chunk;
        });
        req.on('end', () => {
            try {
                const { method, id, params } = JSON.parse(body);
                calls.push(method);
                assert.equal(req.method, 'POST');
                let result = {};
                if (method === 'getDigestAuthentificationInfos') {
                    assert.equal(req.url, '/jsonrpc/management');
                    res.setHeader('x-clientcredentials-sessionid', session);
                    result = { realm: 'Insta-NetBox', nonce: 'test-nonce', opaque: 'test-opaque', qop: 'auth' };
                } else {
                    assert.ok(req.headers.cookie?.includes(`INSTASESSIONID=${session};`), method);
                    switch (method) {
                        case 'userLoginDigest':
                            assert.equal(params.userName, 'test-user');
                            assert.equal(params.nonce, 'test-nonce');
                            assert.ok(params.response);
                            break;
                        case 'setClientRole':
                            assert.equal(params.clientRole, 'CR_VISU');
                            break;
                        case 'getLocations':
                            result = { locations: [project] };
                            break;
                        case 'getSceneActions':
                            result = { sceneActions: [] };
                            break;
                        case 'requestEvents':
                            // Complete one event cycle, then keep the next long poll open.
                            if (calls.filter(name => name === method).length > 1) {
                                return;
                            }
                            result = { events: [] };
                            break;
                        case 'userLogout':
                            assert.equal(req.url, '/jsonrpc/visualization');
                            break;
                        default:
                            assert.match(method, /^registerEvent/);
                    }
                }
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
            } catch (error) {
                errors.push(error);
                res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -1, message: 'unexpected request' } }));
            }
        });
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    try {
        const address = service.address();
        assert.ok(address && typeof address !== 'string');
        await h.changeAdapterConfig('enet', {
            native: {
                devicetype: 'Server',
                ip: '127.0.0.1',
                connection_port: address.port,
                connection_type_ssl: false,
                username: 'test-user',
                password: 'test-password',
                interval: 0,
            },
        });
        try {
            await h.startAdapter();
            const { get, wait } = states(h);
            const expected = [
                'userLoginDigest',
                'setClientRole',
                'getLocations',
                'getSceneActions',
                'registerEventSceneActionCreated',
                'registerEventSceneActionDeleted',
                'registerEventSceneActionChanged',
                'registerEventDeviceBatteryStateChanged',
            ];
            await until(
                () =>
                    errors.length ||
                    (expected.every(method => calls.includes(method)) &&
                        calls.filter(method => method === 'requestEvents').length >= 2),
                'server registration and event renewal',
            );
            assert.deepEqual(errors, []);
            await wait('info.connection', true);
            assert.equal((await get('info.SessionID')).val, session);
            assert.equal(calls[0], 'getDigestAuthentificationInfos');
            assert.equal(calls.filter(method => method === 'userLoginDigest').length, 1);
            assert.ok(!calls.includes('userLogout'));
        } finally {
            await h.stopAdapter();
        }
        assert.deepEqual(errors, []);
        assert.equal(calls.filter(method => method === 'userLogout').length, 1);
        assert.equal(calls.filter(method => method === 'requestEvents').length, 2);
    } finally {
        service.closeAllConnections();
        await new Promise(resolve => service.close(resolve));
    }
}
module.exports = server;
