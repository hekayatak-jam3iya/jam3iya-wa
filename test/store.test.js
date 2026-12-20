import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hydrate, startMirror } from '../src/store.js';

// A tiny stand-in for the Supabase REST endpoint, so the mirror is exercised for real.
function fakeSupabase() {
  const rows = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([...rows].map(([key, value]) => ({ key, value }))));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST') {
        for (const row of JSON.parse(body)) rows.set(row.key, row.value);
        res.statusCode = 201;
        res.end('');
      } else if (req.method === 'DELETE') {
        const key = decodeURIComponent(url.searchParams.get('key').replace(/^eq\./, ''));
        rows.delete(key);
        res.statusCode = 204;
        res.end('');
      } else {
        res.statusCode = 405;
        res.end('');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, () => {
      const cfg = { supabaseUrl: `http://127.0.0.1:${server.address().port}`, supabaseKey: 'k', supabaseTable: 'wa_auth' };
      resolve({ cfg, rows, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('hydrate pulls the saved session back onto disk', async () => {
  const { cfg, rows, close } = await fakeSupabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hydrate-'));
  rows.set('creds.json', Buffer.from('{"me":"x"}').toString('base64'));
  rows.set('app-state-sync-key-1.json', Buffer.from('key').toString('base64'));
  const n = await hydrate(dir, cfg);
  assert.equal(n, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8'), '{"me":"x"}');
  await close();
});

test('the mirror pushes new files and removes deleted ones', async () => {
  const { cfg, rows, close } = await fakeSupabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mirror-'));
  fs.writeFileSync(path.join(dir, 'creds.json'), '{"a":1}');
  const mirror = startMirror(dir, cfg);
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(Buffer.from(rows.get('creds.json'), 'base64').toString(), '{"a":1}');

    fs.writeFileSync(path.join(dir, 'creds.json'), '{"a":2}');
    fs.writeFileSync(path.join(dir, 'extra.json'), 'x');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(Buffer.from(rows.get('creds.json'), 'base64').toString(), '{"a":2}');
    assert.ok(rows.has('extra.json'));

    fs.unlinkSync(path.join(dir, 'extra.json'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(rows.has('extra.json'), false);
  } finally {
    mirror.stop();
    await close();
  }
});
