import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hydratePg, startMirrorPg } from '../src/store.js';

// A stand-in for a pg Pool: keeps the rows in memory and records the SQL it was asked to run.
function fakePool() {
  const rows = new Map();
  const calls = [];
  return {
    rows,
    calls,
    async query(sql, params = []) {
      calls.push(sql.trim().split('\n')[0].slice(0, 60));
      if (/^select key, value/i.test(sql.trim())) {
        return { rows: [...rows].map(([key, value]) => ({ key, value })) };
      }
      if (/^select 1/i.test(sql.trim())) return { rows: [{ '?column?': 1 }] };
      if (/^insert into/i.test(sql.trim())) {
        rows.set(params[0], params[1]);
        return { rows: [] };
      }
      if (/^delete from/i.test(sql.trim())) {
        rows.delete(params[0]);
        return { rows: [] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

test('hydratePg restores files from the table', async () => {
  const pool = fakePool();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pg-'));
  pool.rows.set('creds.json', Buffer.from('{"me":"x"}').toString('base64'));
  const n = await hydratePg(pool, 'public.wa_auth', dir);
  assert.equal(n, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8'), '{"me":"x"}');
});

test('startMirrorPg upserts new files and deletes removed ones', async () => {
  const pool = fakePool();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pgm-'));
  fs.writeFileSync(path.join(dir, 'creds.json'), '{"a":1}');
  const mirror = startMirrorPg(pool, 'public.wa_auth', dir);
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(Buffer.from(pool.rows.get('creds.json'), 'base64').toString(), '{"a":1}');

    fs.writeFileSync(path.join(dir, 'creds.json'), '{"a":2}');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(Buffer.from(pool.rows.get('creds.json'), 'base64').toString(), '{"a":2}');

    fs.unlinkSync(path.join(dir, 'creds.json'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(pool.rows.has('creds.json'), false);
  } finally {
    mirror.stop();
  }
});

test('a bad table name is refused instead of reaching the database', async () => {
  const pool = fakePool();
  await assert.rejects(() => hydratePg(pool, 'public.wa_auth; drop table x', '/tmp/wa-x'), /bad table name/);
});
