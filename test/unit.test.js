import test from 'node:test';
import assert from 'node:assert/strict';
import { toJid } from '../src/wa.js';
import { RateLimiter } from '../src/limits.js';
import { loadImage } from '../src/image.js';

const cfg = { maxImageBytes: 5 * 1024 * 1024 };

test('toJid normalises Egyptian numbers', () => {
  assert.equal(toJid('01023116355'), '201023116355@s.whatsapp.net');
  assert.equal(toJid('+20 102 311 6355'), '201023116355@s.whatsapp.net');
  assert.equal(toJid('00201023116355'), '201023116355@s.whatsapp.net');
  assert.equal(toJid('1023116355'), '201023116355@s.whatsapp.net');
  assert.equal(toJid('201023116355'), '201023116355@s.whatsapp.net');
});

test('toJid rejects junk', () => {
  assert.throws(() => toJid(''), /empty/);
  assert.throws(() => toJid('12'), /looks wrong/);
});

test('rate limiter enforces the hourly ceiling and the gap', () => {
  const now = 1_000_000;
  const rl = new RateLimiter({ perHour: 2, perDay: 10, minGapMs: 8000 });
  assert.equal(rl.take(now).ok, true);
  const tooSoon = rl.take(now + 1000);
  assert.equal(tooSoon.ok, false);
  assert.equal(tooSoon.reason, 'too_soon');
  assert.equal(rl.take(now + 9000).ok, true);
  const hourly = rl.take(now + 20_000);
  assert.equal(hourly.ok, false);
  assert.equal(hourly.reason, 'hour_limit');
  assert.ok(hourly.retryAfterSeconds > 0);
});

test('rate limiter refund gives the slot back', () => {
  const rl = new RateLimiter({ perHour: 1, perDay: 5, minGapMs: 0 });
  const first = rl.take(1000);
  assert.equal(first.ok, true);
  assert.equal(rl.take(2000).ok, false);
  rl.refund(first.stamp);
  assert.equal(rl.take(2000).ok, true);
});

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

test('loadImage accepts a base64 data URL and sniffs the type', async () => {
  const out = await loadImage({ imageBase64: `data:image/jpeg;base64,${jpeg.toString('base64')}` }, cfg);
  assert.equal(out.mimetype, 'image/jpeg');
  assert.equal(out.buffer.length, jpeg.length);
});

test('loadImage accepts a raw base64 string', async () => {
  const out = await loadImage({ imageBase64: jpeg.toString('base64') }, cfg);
  assert.equal(out.mimetype, 'image/jpeg');
});

test('loadImage rejects non-image bytes and oversized payloads', async () => {
  await assert.rejects(() => loadImage({ imageBase64: Buffer.from('hello world').toString('base64') }, cfg), /only JPEG, PNG or WebP/);
  await assert.rejects(
    () => loadImage({ imageBase64: jpeg.toString('base64') }, { maxImageBytes: 4 }),
    /too large/,
  );
  await assert.rejects(() => loadImage({}, cfg), /imageBase64 or imageUrl/);
});

test('loadImage fetches an image URL and rejects a non-image response', async () => {
  const okFetch = async () => new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  const out = await loadImage({ imageUrl: 'https://example.test/a.jpg' }, cfg, okFetch);
  assert.equal(out.mimetype, 'image/jpeg');

  const htmlFetch = async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
  await assert.rejects(() => loadImage({ imageUrl: 'https://example.test/a' }, cfg, htmlFetch), /not an image/);
});
