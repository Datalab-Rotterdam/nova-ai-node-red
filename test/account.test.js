'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const client = require('../nodes/client');
const account = require('../nodes/account');
const register = require('../nodes/nova');

// One server plays Auth (/oauth/*) and Gateway (/v1/*).
let server, origin, auth, calls;
const jwt = claims => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
before(async () => {
    server = http.createServer(async (req, res) => {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
        calls.push({ path: req.url, body, authorization: req.headers.authorization });
        const [status, data] = auth(req.url, body) ?? [404, { error: 'not_found' }];
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nova-account-'));
const models = ['/v1/models?limit=1', [200, { data: [{ id: 'm' }] }]];
function fake(routes) {
    calls = [];
    auth = (url, body) => {
        const route = routes[url];
        return typeof route === 'function' ? route(body) : route;
    };
}
const make = (options, dir = directory()) => account.createAuth({
    baseUrl: origin + '/v1', authUrl: origin, store: account.fileStore(dir, 'connection'), sleep: async () => {}, ...options
});

test('the Auth beside the Gateway: local dev on 3012, otherwise production', () => {
    assert.equal(account.authUrlFor('http://localhost:3002/v1'), 'http://localhost:3012');
    assert.equal(account.authUrlFor('https://api.nova.datalabrotterdam.nl/v1'), account.PRODUCTION_AUTH_URL);
    assert.equal(account.authUrlFor('not a url'), account.PRODUCTION_AUTH_URL);
});

test('an app with server access signs in as itself and reuses its token until it nearly expires', async () => {
    let issued = 0;
    fake({ '/oauth/token': body => [200, { access_token: `server-${++issued}`, token_type: 'Bearer', expires_in: 300, scope: body.scope }], [models[0]]: models[1] });
    let clock = 0;
    const signIn = make({ method: 'server', clientId: 'app-1', clientSecret: 'shh', now: () => clock });
    const connection = { auth: signIn, baseUrl: origin + '/v1', timeout: 5, pending: new Set() };

    const [first, second] = await Promise.all([client.request(connection, '/models?limit=1'), client.request(connection, '/models?limit=1')]);
    assert.deepEqual(first.response, second.response);
    const grants = calls.filter(call => call.path === '/oauth/token');
    assert.equal(grants.length, 1, 'one token for both requests');
    assert.equal(grants[0].body.grant_type, 'client_credentials');
    assert.equal(grants[0].body.client_id, 'app-1');
    assert.equal(grants[0].body.client_secret, 'shh');
    assert.match(grants[0].body.scope, /llm:call/); assert.doesNotMatch(grants[0].body.scope, /offline_access/);
    assert.ok(calls.filter(call => call.path.startsWith('/v1/')).every(call => call.authorization === 'Bearer server-1'));

    clock = 250_000; // past expires_in less the early renewal
    await client.request(connection, '/models?limit=1');
    assert.equal(calls.at(-1).authorization, 'Bearer server-2');
});

test('a refused app or an unknown secret says what to fix, and a 401 forgets the token', async () => {
    fake({ '/oauth/token': [401, { error: 'invalid_client' }] });
    const connection = { auth: make({ method: 'server', clientId: 'app-1', clientSecret: 'wrong' }), timeout: 5, pending: new Set(), baseUrl: origin + '/v1' };
    await assert.rejects(client.request(connection, '/models?limit=1'), /client ID or secret/);
    await assert.rejects(make({ method: 'server', clientId: 'app-1' }).bearer(), /client secret/);
    await assert.rejects(make({ method: 'account' }).bearer(), /client ID/);

    let issued = 0;
    fake({ '/oauth/token': () => [200, { access_token: `t-${++issued}`, expires_in: 300 }], '/v1/models?limit=1': [401, { error: { message: 'expired' } }] });
    const refused = { auth: make({ method: 'server', clientId: 'app-1', clientSecret: 'shh' }), timeout: 5, pending: new Set(), baseUrl: origin + '/v1' };
    await assert.rejects(client.request(refused, '/models?limit=1'), /app's sign-in/);
    await assert.rejects(client.request(refused, '/models?limit=1'));
    assert.equal(calls.filter(call => call.path === '/oauth/token').length, 2, 'a new token after the refusal');
});

test('a person signs in with a code; the sign-in is kept for this user only and renewed one at a time', async () => {
    const dir = directory();
    let polls = 0;
    fake({
        '/oauth/device_authorization': body => [200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: origin + '/device', verification_uri_complete: origin + '/device?user_code=ABCD-EFGH', expires_in: 600, interval: 1, scope: body.scope }],
        '/oauth/token': body => body.grant_type.endsWith('device_code')
                ? (++polls < 2 ? [400, { error: 'authorization_pending' }] : [200, { access_token: jwt({ sub: 'u' }), id_token: jwt({ email: 'ada@example.org' }), refresh_token: 'r1', expires_in: 1 }])
                : body.refresh_token === 'r1' ? [200, { access_token: 'renewed', refresh_token: 'r2', expires_in: 300 }] : [400, { error: 'invalid_grant' }],
        '/oauth/revoke': [200, {}]
    });
    const signIn = make({ method: 'account', clientId: 'app-2' }, dir);
    assert.deepEqual(signIn.status(), { method: 'account', signedIn: false, account: null, signIn: null });
    await assert.rejects(signIn.bearer(), /Sign in with Nova/);

    const started = await signIn.startSignIn();
    assert.equal(started.userCode, 'ABCD-EFGH');
    assert.match(calls[0].body.scope, /offline_access/); assert.match(calls[0].body.scope, /audio:transcribe/);
    for (let i = 0; i < 20 && !signIn.status().signedIn; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(signIn.status(), { method: 'account', signedIn: true, account: 'ada@example.org', signIn: null });

    const stored = account.fileStore(dir, 'connection');
    assert.equal(stored.read().refresh_token, 'r1');
    if (process.platform !== 'win32') assert.equal(fs.statSync(stored.file).mode & 0o777, 0o600);

    // The first token lives one second, so this renews: once, for both callers.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const [a, b] = await Promise.all([signIn.bearer(), signIn.bearer()]);
    assert.equal(a, 'renewed'); assert.equal(b, 'renewed');
    assert.equal(calls.filter(call => call.body.grant_type === 'refresh_token').length, 1);
    assert.equal(stored.read().refresh_token, 'r2');

    // Another app, or another Auth, does not inherit the sign-in.
    assert.equal(make({ method: 'account', clientId: 'app-other' }, dir).status().signedIn, false);

    await signIn.signOut();
    assert.equal(stored.read(), null);
    assert.equal(calls.at(-1).path, '/oauth/revoke'); assert.equal(calls.at(-1).body.token, 'r2');
});

test('a sign-in that Nova ended asks to sign in again, and a refusal is reported', async () => {
    const dir = directory();
    account.fileStore(dir, 'connection').write({ client_id: 'app-2', auth_url: origin, refresh_token: 'old', email: 'ada@example.org' });
    fake({ '/oauth/token': [400, { error: 'invalid_grant' }] });
    const ended = make({ method: 'account', clientId: 'app-2' }, dir);
    await assert.rejects(ended.bearer(), /sign in again/);
    assert.equal(ended.status().signedIn, false);

    fake({
        '/oauth/device_authorization': [200, { device_code: 'dc', user_code: 'C', verification_uri: origin, expires_in: 600, interval: 1 }],
        '/oauth/token': [403, { error: 'access_denied' }]
    });
    const refused = make({ method: 'account', clientId: 'app-2' });
    await refused.startSignIn();
    for (let i = 0; i < 20 && !refused.status().signIn?.error; i++) await new Promise(resolve => setImmediate(resolve));
    assert.match(refused.status().signIn.error, /does not let you use this app/);

    fake({ '/oauth/device_authorization': [400, { error: 'unauthorized_client' }] });
    await assert.rejects(make({ method: 'account', clientId: 'app-3' }).startSignIn(), /does not allow device sign-in/);
});

test('the connection node signs in through admin routes that never disclose secrets', async () => {
    fake({
        '/oauth/device_authorization': [200, { device_code: 'dc', user_code: 'WXYZ', verification_uri: origin, expires_in: 600, interval: 1 }],
        '/oauth/token': [400, { error: 'authorization_pending' }]
    });
    const types = {}, instances = {}, gets = {}, posts = {}, permissions = [];
    register({
        nodes: {
            createNode(node, config) { Object.setPrototypeOf(node, EventEmitter.prototype); EventEmitter.call(node); Object.assign(node, { id: config.id, type: config.type, credentials: config.credentials }); instances[config.id] = node; },
            registerType(name, ctor) { types[name] = ctor; }, getNode(id) { return instances[id]; }
        },
        httpAdmin: { get(route, guard, handler) { gets[route] = handler; }, post(route, guard, handler) { posts[route] = handler; } },
        auth: { needsPermission(p) { permissions.push(p); return () => {}; } },
        settings: { userDir: directory() }
    });
    const legacy = new types['nova-connection']({ id: 'old', type: 'nova-connection', baseUrl: origin + '/v1', credentials: { apiKey: 'k' } });
    assert.equal(legacy.authMethod, 'apiKey', 'connections saved before sign-in keep their API key');
    new types['nova-connection']({ id: 'c', type: 'nova-connection', baseUrl: origin + '/v1', authMethod: 'account', authUrl: origin, clientId: ' app-4 ', credentials: { clientSecret: 'never-show' } });

    const call = async (handler, id) => {
        let result, code = 200;
        await handler({ params: { id } }, { set() {}, status(n) { code = n; return this; }, json(data) { result = data; } });
        return { code, result };
    };
    const started = await call(posts['/nova-ai/connections/:id/sign-in'], 'c');
    assert.equal(started.code, 200); assert.equal(started.result.userCode, 'WXYZ');
    assert.equal(calls[0].body.client_id, 'app-4');
    const status = await call(gets['/nova-ai/connections/:id/account'], 'c');
    assert.equal(status.result.signIn.userCode, 'WXYZ'); assert.ok(!JSON.stringify(status.result).includes('never-show'));
    assert.equal((await call(posts['/nova-ai/connections/:id/sign-in'], 'missing')).code, 404);
    assert.equal((await call(posts['/nova-ai/connections/:id/sign-in'], 'old')).code, 400);
    assert.equal((await call(posts['/nova-ai/connections/:id/sign-out'], 'c')).code, 200);
    assert.ok(permissions.includes('nova-connection.write'));
    instances.c.emit('close');
});
