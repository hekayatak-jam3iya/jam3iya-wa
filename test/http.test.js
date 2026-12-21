import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/http.js';

const cfg = {
  apiToken: 'api-secret',
  setupToken: 'setup-secret',
  phone: '201023116355',
  perHour: 2,
  perDay: 10,
  minGapMs: 0,
  maxImageBytes: 1024 * 1024,
  allowOrigins: ['https://jam3iya-mobile.pages.dev'],
};

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function fakeWa() {
  const sent = [];
  return {
    sent,
    state: 'open',
    touch() {},
    async ensureConnected() {},
    status() {
      return { state: this.state, connected: this.state === 'open', me: '201023116355:1@s.whatsapp.net', phone: cfg.phone, qr: { available: false }, pairing: null, lastError: null, sends: { lastHour: 0, last24h: 0 }, uptimeSeconds: 1 };
    },
    async sendImage({ to, buffer, caption, mimetype }) {
      if (this.state !== 'open') {
        const err = new Error('WhatsApp is not connected yet');
        err.statusCode = 503;
        throw err;
      }
      sent.push({ to, bytes: buffer.length, caption, mimetype });
      return { id: 'MSG1', to };
    },
    async requestPairingCode() {
      return { code: 'ABCD-1234', expiresAt: Date.now() + 120000 };
    },
    async logout() {
      this.state = 'logged_out';
    },
  };
}

async function withServer(fn) {
  const wa = fakeWa();
  const { app } = createApp({ wa, cfg });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, wa);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const post = (base, path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('/send refuses a request without the token', async () => {
  await withServer(async (base) => {
    const res = await post(base, '/send', { to: '01023116355', imageBase64: jpeg.toString('base64') });
    assert.equal(res.status, 401);
  });
});

test('/send refuses a wrong token', async () => {
  await withServer(async (base) => {
    const res = await post(base, '/send', { to: '01023116355', imageBase64: jpeg.toString('base64') }, { authorization: 'Bearer nope' });
    assert.equal(res.status, 401);
  });
});

test('/send sends the image and returns the message id', async () => {
  await withServer(async (base, wa) => {
    const res = await post(base, '/send', { to: '01023116355', imageBase64: jpeg.toString('base64'), caption: 'إيصال دفع' }, { 'x-api-token': 'api-secret' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.id, 'MSG1');
    assert.equal(wa.sent.length, 1);
    // The HTTP layer passes the number through; WaService.sendImage normalises it (covered in wa.test.js).
    assert.equal(wa.sent[0].to, '01023116355');
    assert.equal(wa.sent[0].caption, 'إيصال دفع');
  });
});

test('/send returns 429 once the hourly ceiling is reached', async () => {
  await withServer(async (base) => {
    const headers = { 'x-api-token': 'api-secret' };
    const body = { to: '01023116355', imageBase64: jpeg.toString('base64') };
    assert.equal((await post(base, '/send', body, headers)).status, 200);
    assert.equal((await post(base, '/send', body, headers)).status, 200);
    const third = await post(base, '/send', body, headers);
    assert.equal(third.status, 429);
    const json = await third.json();
    assert.equal(json.error, 'hour_limit');
  });
});

test('/send returns 503 when WhatsApp is not connected', async () => {
  await withServer(async (base, wa) => {
    wa.state = 'qr';
    const res = await post(base, '/send', { to: '01023116355', imageBase64: jpeg.toString('base64') }, { 'x-api-token': 'api-secret' });
    assert.equal(res.status, 503);
  });
});

test('/send rejects a bad image before spending a rate slot', async () => {
  await withServer(async (base) => {
    const res = await post(base, '/send', { to: '01023116355', imageBase64: Buffer.from('nope').toString('base64') }, { 'x-api-token': 'api-secret' });
    assert.equal(res.status, 400);
  });
});

test('pairing page and /pair need the setup token', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + '/qr')).status, 401);
    assert.equal((await fetch(base + '/qr?k=setup-secret')).status, 200);
    assert.equal((await post(base, '/pair', {})).status, 401);
    const ok = await post(base, '/pair?k=setup-secret', {});
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.code, 'ABCD-1234');
  });
});

test('CORS is limited to the allowed origin', async () => {
  await withServer(async (base) => {
    const allowed = await fetch(base + '/health', { headers: { origin: 'https://jam3iya-mobile.pages.dev' } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://jam3iya-mobile.pages.dev');
    const denied = await fetch(base + '/health', { headers: { origin: 'https://evil.example' } });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  });
});
