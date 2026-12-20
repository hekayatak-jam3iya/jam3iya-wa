import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Keeps the Baileys multi-file auth state on a host whose disk is wiped on restart.
// Files live in WA_AUTH_DIR as usual; this mirrors every file into a Supabase table
// (columns: key text primary key, value text, updated_at timestamptz) as base64 text.
// No SDK: plain REST calls.

const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function headers(cfg) {
  return {
    apikey: cfg.supabaseKey,
    authorization: `Bearer ${cfg.supabaseKey}`,
    'content-type': 'application/json',
  };
}

export async function hydrate(dir, cfg, log = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const url = `${cfg.supabaseUrl}/rest/v1/${cfg.supabaseTable}?select=key,value`;
  const res = await fetch(url, { headers: headers(cfg) });
  if (!res.ok) throw new Error(`hydrate failed: HTTP ${res.status} ${await res.text()}`);
  const rows = await res.json();
  let written = 0;
  for (const row of rows) {
    const target = path.join(dir, path.basename(row.key));
    const buf = Buffer.from(row.value || '', 'base64');
    if (buf.length === 0) continue;
    fs.writeFileSync(target, buf);
    written += 1;
  }
  log(`auth state hydrated: ${written} file(s)`);
  return written;
}

export function startMirror(dir, cfg, log = () => {}) {
  const pushed = new Map(); // key -> sha256
  let stopped = false;

  async function upsert(key, buf) {
    const res = await fetch(`${cfg.supabaseUrl}/rest/v1/${cfg.supabaseTable}`, {
      method: 'POST',
      headers: { ...headers(cfg), prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ key, value: buf.toString('base64'), updated_at: new Date().toISOString() }]),
    });
    if (!res.ok) throw new Error(`upsert ${key}: HTTP ${res.status} ${await res.text()}`);
  }

  async function remove(key) {
    const res = await fetch(
      `${cfg.supabaseUrl}/rest/v1/${cfg.supabaseTable}?key=eq.${encodeURIComponent(key)}`,
      { method: 'DELETE', headers: { ...headers(cfg), prefer: 'return=minimal' } },
    );
    if (!res.ok) throw new Error(`delete ${key}: HTTP ${res.status}`);
  }

  async function tick() {
    if (stopped) return;
    try {
      const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
      const seen = new Set();
      for (const name of names) {
        const full = path.join(dir, name);
        let buf;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        seen.add(name);
        const h = hash(buf);
        if (pushed.get(name) === h) continue;
        await upsert(name, buf);
        pushed.set(name, h);
      }
      for (const key of [...pushed.keys()]) {
        if (!seen.has(key)) {
          await remove(key);
          pushed.delete(key);
        }
      }
    } catch (err) {
      log(`mirror error: ${err.message}`);
    }
  }

  const timer = setInterval(tick, 3000);
  timer.unref?.();

  // Watch the directory too, so a fresh creds file is saved right away instead of up to 3s later.
  let watcher = null;
  let debounce = null;
  try {
    watcher = fs.watch(dir, () => {
      clearTimeout(debounce);
      debounce = setTimeout(tick, 300);
      debounce.unref?.();
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }

  tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(debounce);
      watcher?.close?.();
    },
  };
}
