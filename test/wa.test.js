import test from 'node:test';
import assert from 'node:assert/strict';
import { WaService, NotConnectedError } from '../src/wa.js';

const cfg = { phone: '201023116355', authDir: '/tmp/wa-test-auth', authStore: 'file', perHour: 30, perDay: 120, minGapMs: 0 };

function serviceWithSock(sendMessage) {
  const wa = new WaService(cfg, () => {});
  wa.state = 'open';
  wa.sock = { sendMessage };
  return wa;
}

test('sendImage normalises the recipient and passes the image through', async () => {
  const calls = [];
  const wa = serviceWithSock(async (jid, content) => {
    calls.push({ jid, content });
    return { key: { id: 'ABC123' } };
  });
  const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const out = await wa.sendImage({ to: '01023116355', buffer: buf, caption: 'كشف الحساب', mimetype: 'image/jpeg' });
  assert.equal(out.to, '201023116355@s.whatsapp.net');
  assert.equal(out.id, 'ABC123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content.caption, 'كشف الحساب');
  assert.equal(calls[0].content.image.length, buf.length);
});

test('sendImage refuses while the socket is not open', async () => {
  const wa = serviceWithSock(async () => ({ key: { id: 'x' } }));
  wa.state = 'qr';
  await assert.rejects(() => wa.sendImage({ to: '01023116355', buffer: Buffer.from([0xff, 0xd8, 0xff]) }), NotConnectedError);
});

test('concurrent sends are serialised, not fired in parallel', async () => {
  let active = 0;
  let maxActive = 0;
  const wa = serviceWithSock(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active -= 1;
    return { key: { id: 'x' } };
  });
  await Promise.all([1, 2, 3].map(() => wa.sendImage({ to: '01023116355', buffer: Buffer.from([0xff, 0xd8, 0xff]) })));
  assert.equal(maxActive, 1);
});

test('status reports the send counters', async () => {
  const wa = serviceWithSock(async () => ({ key: { id: 'x' } }));
  await wa.sendImage({ to: '01023116355', buffer: Buffer.from([0xff, 0xd8, 0xff]) });
  const s = wa.status();
  assert.equal(s.connected, true);
  assert.equal(s.sends.lastHour, 1);
});
