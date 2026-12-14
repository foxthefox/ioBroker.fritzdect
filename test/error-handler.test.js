'use strict';

const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();

class Adapter {
    on() {}
}

class Fritz {}

const createAdapter = proxyquire('../main', {
    '@iobroker/adapter-core': { Adapter },
    'fritzdect-aha-nodejs': { Fritz },
});

function createFixture() {
    const adapter = createAdapter();
    const errors = [];
    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error(message) {
            errors.push(message);
        },
    };
    return { adapter, errors };
}

function getApiErrLine(errors) {
    return errors.find(line => line.startsWith('API  err  => '));
}

describe('errorHandlerApi', () => {
    it('logs nested timeout Error name and message instead of empty object', () => {
        const { adapter, errors } = createFixture();
        const nestedError = {
            msg: 'error calling executeCommand',
            function: 'login_SID',
            error: {
                msg: 'failed to get challenge',
                function: 'get_sid',
                error: {
                    msg: 'error http.request',
                    function: 'get_login_state',
                    error: new Error('timeout'),
                },
            },
        };

        adapter.errorHandlerApi(nestedError);

        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /"name":"Error"/);
        assert.match(apiErrLine, /"message":"timeout"/);
        assert.doesNotMatch(apiErrLine, /"error":\{\}/);
    });

    it('logs message and enumerable error properties for network errors', () => {
        const { adapter, errors } = createFixture();
        const connErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
            code: 'ECONNREFUSED',
            errno: -111,
            syscall: 'connect',
        });

        adapter.errorHandlerApi({
            msg: 'error http.request',
            function: 'get_login_state',
            error: connErr,
        });

        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /"message":"connect ECONNREFUSED 127\.0\.0\.1:443"/);
        assert.match(apiErrLine, /"code":"ECONNREFUSED"/);
    });

    it('serializes AggregateError inner errors', () => {
        const { adapter, errors } = createFixture();
        const innerErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
            code: 'ECONNREFUSED',
        });
        const aggErr = new AggregateError([innerErr], 'AggregateError');

        adapter.errorHandlerApi({
            msg: 'error http.request',
            function: 'fritzAHA_Request',
            error: aggErr,
        });

        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /"name":"AggregateError"/);
        assert.match(apiErrLine, /"code":"ECONNREFUSED"/);
        assert.match(apiErrLine, /"message":"connect ECONNREFUSED 127\.0\.0\.1:443"/);
    });

    it('guards against circular references in error payloads and Error causes', () => {
        const { adapter, errors } = createFixture();
        const circularPayload = { statusCode: 503 };
        circularPayload.self = circularPayload;
        const selfCauseError = new Error('boom');
        selfCauseError.cause = selfCauseError;

        adapter.errorHandlerApi({
            msg: 'http.request error',
            function: 'get_login_state',
            error: { circularPayload, selfCauseError },
        });

        assert.equal(
            errors.some(line => line.includes('catched error in function errorHandlerApi')),
            false,
        );
        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /\[Circular\]/);
        assert.match(apiErrLine, /"message":"boom"/);
    });

    it('handles direct Error instances', () => {
        const { adapter, errors } = createFixture();

        adapter.errorHandlerApi(new Error('direct failure'));

        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /"message":"direct failure"/);
    });

    it('preserves primitive error.error values', () => {
        const { adapter, errors } = createFixture();

        adapter.errorHandlerApi({
            msg: 'AHA request error',
            function: 'fritzAHA_Request',
            error: 403,
        });
        assert.equal(getApiErrLine(errors), 'API  err  => 403');

        errors.length = 0;
        adapter.errorHandlerApi({
            msg: 'error http.request: no body received',
            function: 'get_login_state',
            error: 'no explizit error',
        });
        assert.equal(getApiErrLine(errors), 'API  err  => "no explizit error"');
    });

    it('summarizes HTTP response objects instead of dumping socket internals', () => {
        const { adapter, errors } = createFixture();
        const response = {
            statusCode: 503,
            statusMessage: 'Service Unavailable',
            httpVersion: '1.1',
            _readableState: { length: 0 },
            socket: { _host: '127.0.0.1' },
        };
        response.socket.res = response;

        adapter.errorHandlerApi({
            msg: 'http.request error',
            function: 'get_login_state',
            error: response,
            status: 503,
        });

        const apiErrLine = getApiErrLine(errors);
        assert.ok(apiErrLine);
        assert.match(apiErrLine, /"statusCode":503/);
        assert.match(apiErrLine, /"statusMessage":"Service Unavailable"/);
        assert.doesNotMatch(apiErrLine, /_readableState|socket/);
    });
});
