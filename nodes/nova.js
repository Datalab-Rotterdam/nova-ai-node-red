'use strict';
const os = require('node:os');
const path = require('node:path');
const client = require('./client');
const account = require('./account');
const METHODS = ['apiKey', 'account', 'server'];
module.exports = function (RED) {
    // A person's sign-in lives beside the flows, readable by this user only.
    const signIns = path.join(RED.settings?.userDir || path.join(os.homedir(), '.node-red'), '.nova-ai');
    function Connection(config) {
        RED.nodes.createNode(this, config);
        this.baseUrl = config.baseUrl || client.DEFAULT_URL;
        this.timeout = config.timeout || 120;
        this.configId = config.configId || '';
        this.pending = new Set();
        // Connections saved before sign-in existed have no method: they use their API key.
        this.authMethod = METHODS.includes(config.authMethod) ? config.authMethod : 'apiKey';
        this.auth = account.createAuth({
            method: this.authMethod, baseUrl: this.baseUrl, authUrl: config.authUrl || '', clientId: (config.clientId || '').trim(),
            clientSecret: this.credentials?.clientSecret || '', apiKey: this.credentials?.apiKey || '',
            store: account.fileStore(signIns, this.id)
        });
        this.on('close', () => { this.closed = true; this.auth.close(); for (const controller of this.pending) controller.abort(); });
    }
    RED.nodes.registerType('nova-connection', Connection, { credentials: { apiKey: { type: 'password' }, clientSecret: { type: 'password' } } });
    for (const kind of Object.keys(client.paths)) {
        RED.nodes.registerType('nova-' + kind, function (config) {
            RED.nodes.createNode(this, config);
            const node = this, connection = RED.nodes.getNode(config.connection), pending = new Set();
            let closed = false;
            // Each runtime node owns its controllers so closing one does not cancel its siblings.
            const session = connection && Object.assign(Object.create(connection), { pending, owner: connection });
            node.on('close', () => { closed = true; if (session) session.closed = true; for (const controller of pending) controller.abort(); });
            node.on('input', async (msg, send, done) => {
                send = send || (message => node.send(message));
                done = done || (error => { if (error) node.error(error, msg); });
                try {
                    if (!session) throw new Error('Select a Nova connection before deploying.');
                    node.status({ fill: 'blue', shape: 'dot', text: 'requesting' });
                    const { path, ...options } = client.prepare(kind, config, msg);
                    const result = await client.request(session, path, options);
                    msg.payload = client.output(kind, result.response, config.operation);
                    msg.nova = { ...msg.nova, ...result };
                    if (!closed) { send(msg); node.status({ fill: 'green', shape: 'dot', text: 'complete' }); }
                    done();
                } catch (error) { if (!closed) node.status({ fill: 'red', shape: 'ring', text: 'failed — see Catch' }); done(error); }
            });
        });
    }
    for (const action of ['test', 'models']) {
        RED.httpAdmin.get('/nova-ai/connections/:id/' + action, RED.auth.needsPermission('nova-connection.read'), async (req, res) => {
            const connection = RED.nodes.getNode(req.params.id);
            res.set('Cache-Control', 'no-store');
            if (!connection || connection.type !== 'nova-connection') return res.status(404).json({ error: 'Save and deploy the Nova connection before testing or browsing models.' });
            try {
                if (action === 'models') res.json({ models: await client.allModels(connection) });
                else {
                    const result = await client.request(connection, '/models?limit=1'); client.output('models', result.response);
                    res.json({ message: { apiKey: 'Connected. Your API key can list models.', account: 'Connected. Your sign-in can list models.', server: 'Connected. The app can list models.' }[connection.authMethod] });
                }
            } catch (error) { res.status(error.status || 502).json({ error: error.message }); }
        });
    }
    // Signing a person in: the editor starts it, shows the code, and asks until it is done.
    const deployed = (req, res) => {
        const connection = RED.nodes.getNode(req.params.id);
        res.set('Cache-Control', 'no-store');
        if (!connection || connection.type !== 'nova-connection') { res.status(404).json({ error: 'Save and deploy the Nova connection before signing in.' }); return null; }
        return connection;
    };
    RED.httpAdmin.get('/nova-ai/connections/:id/account', RED.auth.needsPermission('nova-connection.read'), (req, res) => {
        const connection = deployed(req, res);
        if (connection) res.json(connection.auth.status());
    });
    RED.httpAdmin.post('/nova-ai/connections/:id/sign-in', RED.auth.needsPermission('nova-connection.write'), async (req, res) => {
        const connection = deployed(req, res);
        if (!connection) return;
        try { res.json(await connection.auth.startSignIn()); }
        catch (error) { res.status(error.status || 502).json({ error: error.message }); }
    });
    RED.httpAdmin.post('/nova-ai/connections/:id/sign-out', RED.auth.needsPermission('nova-connection.write'), async (req, res) => {
        const connection = deployed(req, res);
        if (!connection) return;
        await connection.auth.signOut();
        res.json({ message: 'Signed out.' });
    });
};
