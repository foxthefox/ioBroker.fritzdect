'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire').noCallThru();

// the real credential storage of adapter-core, the FRITZ!Box client only records the login
const Credentials = require(path.join(path.dirname(require.resolve('@iobroker/adapter-core')), 'credentials.js'));

/** @type {Array<{ user: string, password: string }>} */
const logins = [];
class FakeFritz {
    /**
     * @param {string} user
     * @param {string} password
     */
    constructor(user, password) {
        logins.push({ user, password });
    }
    async login_SID() {
        return false;
    }
}

const createAdapter = proxyquire('../main', {
    '@iobroker/adapter-core': { Adapter: EventEmitter, Credentials },
    'fritzdect-aha-nodejs': { Fritz: FakeFritz },
});

const CRED = 'system.credentials.fritzbox';

/**
 * @param {Record<string, unknown>} values
 * @param {string} [type]
 */
function credentialObject(values, type = 'login') {
    return {
        type: 'config',
        common: { name: 'fritzbox' },
        native: { type, version: 1, encryptedFields: ['password'], ...values },
    };
}

/**
 * @param {Record<string, unknown>} config
 * @param {Record<string, any>} [objects]
 */
function createFixture(config, objects = {}) {
    const adapter = createAdapter();
    const logs = [];
    const log = level => message => logs.push({ level, message: String(message) });
    Object.assign(adapter, {
        namespace: 'fritzdect.0',
        config: { fritz_ip: 'http://192.0.2.1', fritz_user: 'inst-user', fritz_password: 'inst-pass', ...config },
        log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
        restarts: 0,
        getForeignObjectAsync: async id => {
            if (id === 'system.config') {
                return { common: {} };
            }
            return objects[id] ? JSON.parse(JSON.stringify(objects[id])) : null;
        },
        // the login runs in the callback of getForeignObject('system.config')
        getForeignObject: (_id, callback) => {
            adapter.loginDone = callback(null);
        },
        subscribeForeignObjectsAsync: async () => {},
        unsubscribeForeignObjectsAsync: async () => {},
        subscribeStates: () => {},
        decrypt: value => value.replace(/^enc:/, ''),
        restart() {
            this.restarts++;
        },
    });
    return { adapter, logs };
}

describe('Central credential storage of the admin (#852)', () => {
    beforeEach(() => {
        logins.length = 0;
    });

    it('logs in with user and password of the instance without a credential', async () => {
        const { adapter } = createFixture({ credentialId: '' });
        await adapter.onReady();
        await adapter.loginDone;
        assert.deepEqual(logins, [{ user: 'inst-user', password: 'inst-pass' }]);
    });

    it('logs in with login and password of the credential', async () => {
        const { adapter, logs } = createFixture(
            { credentialId: CRED },
            { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) },
        );
        await adapter.onReady();
        await adapter.loginDone;
        assert.deepEqual(logins, [{ user: 'cred-user', password: 'cred-pass' }]);
        assert.ok(!logs.some(l => l.message.includes('cred-pass')), 'the password must not be logged');
    });

    it('restarts when the credential is changed or deleted', async () => {
        const { adapter, logs } = createFixture(
            { credentialId: CRED },
            { [CRED]: credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }) },
        );
        await adapter.onReady();
        await adapter.loginDone;

        adapter.emit('objectChange', CRED, credentialObject({ login: 'cred-user', password: 'enc:new' }));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(adapter.restarts, 1);

        adapter.emit('objectChange', CRED, null);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(adapter.restarts, 2);
        assert.ok(logs.some(l => l.message === `The credential "${CRED}" was deleted - restarting`));

        await new Promise(resolve => adapter.onUnload(resolve));
        assert.equal(adapter.unsubscribeCredential, null);
    });

    it('blocks message and state logins while the selected credential is pending or missing', async () => {
        const { adapter } = createFixture({ credentialId: CRED });
        const replies = [];
        adapter.sendTo = (_from, _command, reply) => replies.push(reply);
        const checkBlocked = async () => {
            await adapter.onMessage({ command: 'devices', callback: {} });
            await adapter.onStateChange('fritzdect.0.device.state', { val: true, ack: false });
            assert.deepEqual(logins, []);
            assert.match(replies.pop().error, /credential/i);
        };
        const ready = adapter.onReady();
        await checkBlocked();
        await ready;
        await checkBlocked();
    });

    it('does not log in with the instance fields when the credential does not exist and restarts when it is created', async () => {
        const { adapter, logs } = createFixture({ credentialId: CRED });
        await adapter.onReady();
        await adapter.loginDone;
        assert.deepEqual(logins, []);
        const errors = logs.filter(l => l.level === 'error').map(l => l.message);
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.match(errors[0], new RegExp(`cannot read the credential "${CRED}": `));
        assert.ok(!errors[0].includes('..'), 'no double dot');

        adapter.emit('objectChange', CRED, credentialObject({ login: 'cred-user', password: 'enc:cred-pass' }));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(adapter.restarts, 1);
    });

    it('does not log in when the credential has no login and password', async () => {
        const { adapter, logs } = createFixture(
            { credentialId: CRED },
            { [CRED]: credentialObject({ key: 'enc:abc' }, 'key') },
        );
        await adapter.onReady();
        await adapter.loginDone;
        assert.deepEqual(logins, []);
        const errors = logs.filter(l => l.level === 'error').map(l => l.message);
        assert.equal(errors.length, 1, JSON.stringify(errors));
        assert.match(errors[0], /has no login and password/);
    });
});
