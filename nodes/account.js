'use strict';
// How a Nova connection signs in, besides an API key:
// - "account": a person signs in once with a code (device sign-in) to their
//   organization's app; the flow then acts as them, with their access.
// - "server": the organization's app signs in as itself with its id and secret
//   (client_credentials), as a service account of the organization.
// Both use an app the organization registered in Nova (AI access → Your
// organization's own apps), so its rules for its integrations apply.
const fs = require('node:fs');
const path = require('node:path');

const PRODUCTION_AUTH_URL = 'https://auth.nova.datalabrotterdam.nl';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const API_SCOPES = ['llm:call', 'models:read', 'embeddings:create', 'images:generate', 'audio:transcribe', 'audio:translate', 'audio:synthesis', 'audio:diarize'];
const ACCOUNT_SCOPES = ['openid', 'profile', 'email', 'offline_access', ...API_SCOPES];
// Renew a little before the token runs out, so a request never carries a dead one.
const EARLY_SECONDS = 60;

class SignInError extends Error {
    constructor(message, status = 401) { super(message); this.status = status; }
}

/** The Auth beside a Gateway: the local dev stack runs it on 3012, otherwise production. */
function authUrlFor(baseUrl) {
    try {
        const gateway = new URL(baseUrl);
        if (/^(localhost|127\.0\.0\.1)$/.test(gateway.hostname)) return `${gateway.protocol}//${gateway.hostname}:3012`;
    } catch { /* not an address: production */ }
    return PRODUCTION_AUTH_URL;
}

const decode = token => {
    try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()); } catch { return {}; }
};

/** Where a person's sign-in is kept: Node-RED saves credentials only on deploy, and Auth replaces the refresh token on every use. */
function fileStore(directory, id) {
    const file = path.join(directory, `${String(id).replace(/[^\w.-]/g, '_')}.json`);
    return {
        file,
        read() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
        write(value) {
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            const temporary = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
            fs.renameSync(temporary, file);
        },
        clear() { fs.rmSync(file, { force: true }); }
    };
}

function createAuth(options) {
    const { method, clientId, clientSecret, apiKey, store } = options;
    const authUrl = (options.authUrl || authUrlFor(options.baseUrl)).replace(/\/+$/, '');
    const fetchImpl = options.fetch || fetch;
    const now = options.now || (() => Date.now());
    let cached = null; // {token, expiresAt}
    let renewing = null;
    let signIn = null; // a device sign-in in progress: {userCode, verificationUri, verificationUriComplete, expiresAt, error}

    async function post(pathname, fields) {
        const body = new URLSearchParams({ client_id: clientId, ...fields });
        if (clientSecret) body.set('client_secret', clientSecret);
        let response;
        try {
            response = await fetchImpl(authUrl + pathname, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body, redirect: 'error' });
        } catch { throw new SignInError('Cannot reach Nova sign-in. Check the connection URL and network.', 502); }
        let data = {};
        try { data = await response.json(); } catch { /* not JSON */ }
        return { status: response.status, data };
    }

    // A stored sign-in belongs to one app at one Auth; another is no sign-in.
    const account = () => {
        const saved = store?.read();
        return saved && saved.client_id === clientId && saved.auth_url === authUrl && saved.refresh_token ? saved : null;
    };

    async function serverToken() {
        const { status, data } = await post('/oauth/token', { grant_type: 'client_credentials', scope: API_SCOPES.join(' ') });
        if (status === 200 && data.access_token) return data;
        if (data.error === 'invalid_client' || status === 401) throw new SignInError('Nova rejected the app\'s client ID or secret. Check the Nova connection.');
        if (data.error === 'access_denied' || status === 403) throw new SignInError('Your organization does not let this app sign in. Check that "Your integrations" is on and allows it.', 403);
        throw new SignInError(`Nova sign-in failed${data.error_description ? ': ' + data.error_description : '.'}`, status || 502);
    }

    async function accountToken() {
        const saved = account();
        if (!saved) throw new SignInError('Sign in with Nova: open the Nova connection and choose Sign in.');
        const { status, data } = await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: saved.refresh_token });
        if (status === 200 && data.access_token) {
            store.write({ ...saved, refresh_token: data.refresh_token || saved.refresh_token });
            return data;
        }
        if (['invalid_grant', 'access_denied', 'invalid_client'].includes(data.error)) {
            store.clear();
            throw new SignInError('Your Nova sign-in ended. Open the Nova connection and sign in again.');
        }
        throw new SignInError(`Nova sign-in failed${data.error_description ? ': ' + data.error_description : '.'}`, status || 502);
    }

    async function bearer() {
        if (method === 'apiKey') {
            if (!apiKey) throw new SignInError('Add an API key to your Nova connection.', 400);
            return apiKey;
        }
        if (!clientId) throw new SignInError('Add your app\'s client ID to the Nova connection.', 400);
        if (method === 'server' && !clientSecret) throw new SignInError('Add your app\'s client secret to the Nova connection.', 400);
        if (cached && cached.expiresAt > now()) return cached.token;
        // One renewal at a time: Auth replaces the refresh token on each use and
        // ends the sign-in if an old one comes back.
        renewing ??= (method === 'server' ? serverToken() : accountToken()).then(data => {
            const lifetime = Number(data.expires_in) || 300;
            cached = { token: data.access_token, expiresAt: now() + Math.max(lifetime - EARLY_SECONDS, lifetime / 2) * 1000 };
            return cached.token;
        }).finally(() => { renewing = null; });
        return renewing;
    }

    async function startSignIn() {
        if (method !== 'account') throw new SignInError('This connection does not sign in a person.', 400);
        if (!clientId) throw new SignInError('Add your app\'s client ID, deploy, then sign in.', 400);
        const { status, data } = await post('/oauth/device_authorization', { scope: ACCOUNT_SCOPES.join(' ') });
        if (status !== 200 || !data.device_code) {
            if (data.error === 'unauthorized_client') throw new SignInError('This app does not allow device sign-in. Turn it on for the app in Nova.', 400);
            throw new SignInError(`Nova could not start the sign-in${data.error_description ? ': ' + data.error_description : '.'}`, status || 502);
        }
        const current = signIn = {
            userCode: data.user_code, verificationUri: data.verification_uri,
            verificationUriComplete: data.verification_uri_complete || data.verification_uri,
            expiresAt: now() + (Number(data.expires_in) || 600) * 1000, error: null
        };
        poll(current, data.device_code, Number(data.interval) || 5).catch(error => { current.error = error.message; });
        return { userCode: current.userCode, verificationUri: current.verificationUri, verificationUriComplete: current.verificationUriComplete, expiresIn: Number(data.expires_in) || 600 };
    }

    async function poll(current, deviceCode, interval) {
        while (signIn === current && now() < current.expiresAt) {
            await (options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms).unref?.())))(interval * 1000);
            if (signIn !== current) return;
            const { status, data } = await post('/oauth/token', { grant_type: DEVICE_GRANT, device_code: deviceCode });
            if (status === 200 && data.access_token) {
                const claims = { ...decode(data.access_token), ...decode(data.id_token) };
                store.write({ client_id: clientId, auth_url: authUrl, refresh_token: data.refresh_token, email: claims.email || claims.preferred_username || null });
                const lifetime = Number(data.expires_in) || 300;
                cached = { token: data.access_token, expiresAt: now() + Math.max(lifetime - EARLY_SECONDS, lifetime / 2) * 1000 };
                signIn = null;
                return;
            }
            if (data.error === 'authorization_pending') continue;
            if (data.error === 'slow_down') { interval += 5; continue; }
            if (data.error === 'access_denied') throw new SignInError('Signing in was cancelled, or your organization does not let you use this app.', 403);
            if (data.error === 'expired_token') break;
            throw new SignInError(`Nova sign-in failed${data.error_description ? ': ' + data.error_description : '.'}`, status || 502);
        }
        if (signIn === current) throw new SignInError('The sign-in code expired. Choose Sign in again.', 400);
    }

    function status() {
        const saved = method === 'account' ? account() : null;
        return {
            method,
            signedIn: method === 'account' ? Boolean(saved) : null,
            account: saved?.email ?? null,
            signIn: signIn && { userCode: signIn.userCode, verificationUriComplete: signIn.verificationUriComplete, error: signIn.error }
        };
    }

    async function signOut() {
        const saved = account();
        signIn = null; cached = null;
        store?.clear();
        if (saved) await post('/oauth/revoke', { token: saved.refresh_token, token_type_hint: 'refresh_token' }).catch(() => undefined);
    }

    return {
        method, authUrl, bearer, startSignIn, status, signOut,
        /** Forgets the access token Nova just refused, so the next request gets a new one. */
        invalidate() { cached = null; },
        close() { signIn = null; }
    };
}

module.exports = { createAuth, authUrlFor, fileStore, SignInError, PRODUCTION_AUTH_URL, API_SCOPES, ACCOUNT_SCOPES };
