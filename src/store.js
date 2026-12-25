import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

// Keeps the Baileys multi-file auth state somewhere that survives a host that wipes its disk.
// Two backends:
//   supabase  – REST calls into a table (key text primary key, value text, updated_at timestamptz)
//   postgres  – direct connection (pg reads PGHOST/PGUSER/PGPASSWORD/PGDATABASE/PGPORT/PGSSLMODE from env)
// The local directory stays the working copy; the database is a mirror of it.

const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const safeTable = (name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) throw new Error(`bad table name: ${name}`);
  return name;
};

/* ------------------------------- Supabase REST ------------------------------- */

function restHeaders(cfg) {
  return {
    apikey: cfg.supabaseKey,
    authorization: `Bearer ${cfg.supabaseKey}`,
    'content-type': 'application/json',
  };
}

export async function hydrate(dir, cfg, log = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const url = `${cfg.supabaseUrl}/rest/v1/${cfg.supabaseTable}?select=key,value`;
  const res = await fetch(url, { headers: restHeaders(cfg) });
  if (!res.ok) throw new Error(`hydrate failed: HTTP ${res.status} ${await res.text()}`);
  const rows = await res.json();
  let written = 0;
  for (const row of rows) {
    const buf = Buffer.from(row.value || '', 'base64');
    if (buf.length === 0) continue;
    fs.writeFileSync(path.join(dir, path.basename(row.key)), buf);
    written += 1;
  }
  log(`auth state hydrated from supabase: ${written} file(s)`);
  return written;
}

export function startMirror(dir, cfg, log = () => {}) {
  const table = safeTable(cfg.supabaseTable);
  const upsert = async (key, buf) => {
    const res = await fetch(`${cfg.supabaseUrl}/rest/v1/${table}`, {
      method: 'POST',
      headers: { ...restHeaders(cfg), prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ key, value: buf.toString('base64'), updated_at: new Date().toISOString() }]),
    });
    if (!res.ok) throw new Error(`upsert ${key}: HTTP ${res.status} ${await res.text()}`);
  };
  const remove = async (key) => {
    const res = await fetch(`${cfg.supabaseUrl}/rest/v1/${table}?key=eq.${encodeURIComponent(key)}`, {
      method: 'DELETE',
      headers: { ...restHeaders(cfg), prefer: 'return=minimal' },
    });
    if (!res.ok) throw new Error(`delete ${key}: HTTP ${res.status}`);
  };
  return mirror(dir, { upsert, remove }, log);
}

/* --------------------------------- Postgres -------------------------------- */

export function pgPool() {
  // Read env at construction time: pg snapshots its defaults when the module loads.
  return new pg.Pool({
    max: 2,
    ssl: { rejectUnauthorized: false },
    host: process.env.PGHOST,
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE,
    port: Number(process.env.PGPORT || 5432),
  });
}

export async function hydratePg(pool, table, dir, log = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const { rows } = await pool.query(`select key, value from ${safeTable(table)}`);
  let written = 0;
  for (const row of rows) {
    const buf = Buffer.from(row.value || '', 'base64');
    if (buf.length === 0) continue;
    fs.writeFileSync(path.join(dir, path.basename(row.key)), buf);
    written += 1;
  }
  log(`auth state hydrated from postgres: ${written} file(s)`);
  return written;
}

export function startMirrorPg(pool, table, dir, log = () => {}) {
  const t = safeTable(table);
  // Never replace a good linked session with an unlinked (QR-state) one.
  // Baileys can keep creds.registered=false even after a QR link, so the payload alone
  // cannot tell us: compare against what the database already holds.
  const storedRegistered = async () => {
    try {
      const { rows } = await pool.query(
        `select coalesce(nullif(convert_from(decode(value, 'base64'), 'UTF8')::json->>'me', ''), '') as me from ${t} where key = 'creds.json'`,
      );
      return rows[0] ? rows[0].me !== '' : false;
    } catch {
      return false;
    }
  };
  const upsert = async (key, buf) => {
    if (key === 'creds.json') {
      let incoming = null;
      try { incoming = JSON.parse(buf.toString('utf8')); } catch { incoming = null; }
      if (incoming && !incoming.me) {
        if (await storedRegistered()) {
          log('mirror: keeping the linked session, ignoring unlinked creds');
          return;
        }
      }
    }
    await pool.query(
      `insert into ${t} (key, value, updated_at) values ($1, $2, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, buf.toString('base64')],
    );
  };
  const remove = async (key) => {
    await pool.query(`delete from ${t} where key = $1`, [key]);
  };
  const m = mirror(dir, { upsert, remove }, log);

  // A free database pauses after a week without activity; a cheap query keeps it awake.
  const beat = setInterval(() => {
    pool.query('select 1').catch((err) => log(`db heartbeat: ${err.message}`));
  }, 6 * 3600_000);
  beat.unref?.();

  const stop = m.stop;
  return {
    stop() {
      stop();
      clearInterval(beat);
    },
  };
}

/* --------------------------------- Shared ---------------------------------- */

function mirror(dir, { upsert, remove }, log = () => {}) {
  const pushed = new Map(); // key -> stamp (size:mtime) or sha256 for creds.json
  const stats = { ticks: 0, upserts: 0, removes: 0, files: 0, skipped: 0 };
  let stopped = false;
  let running = false;

  async function tick() {
    // Never let two scans overlap: a slow database turns a 3s timer into a pile-up.
    if (stopped || running) return;
    running = true;
    try {
      const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
      stats.files = names.length;
      const seen = new Set();
      for (const name of names) {
        seen.add(name);
        const full = path.join(dir, name);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        // Skip files that have not changed since the last scan without reading them.
        // creds.json is always checked by content: it is the one file where a same-size
        // rewrite in the same millisecond would matter.
        const stamp = `${st.size}:${st.mtimeMs}`;
        if (name !== 'creds.json' && pushed.get(name) === stamp) {
          stats.skipped += 1;
          continue;
        }
        let buf;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (name === 'creds.json') {
          const h = hash(buf);
          if (pushed.get(name) === h) {
            stats.skipped += 1;
            continue;
          }
          await upsert(name, buf);
          pushed.set(name, h);
        } else {
          await upsert(name, buf);
          pushed.set(name, stamp);
        }
        stats.upserts += 1;
      }
      for (const key of [...pushed.keys()]) {
        if (!seen.has(key)) {
          await remove(key);
          pushed.delete(key);
          stats.removes += 1;
        }
      }
    } catch (err) {
      log(`mirror error: ${err.message}`);
    } finally {
      running = false;
      stats.ticks += 1;
    }
  }

  // A full directory scan every 3s on a 512MB box is wasted work: the watcher below
  // pushes real changes immediately, so the sweep only needs to catch missed events.
  const timer = setInterval(tick, 30_000);
  timer.unref?.();

  // Watch the directory too, so a fresh creds file is saved right away instead of waiting for the next sweep.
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
    stats: () => ({ ...stats }),
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(debounce);
      watcher?.close?.();
    },
  };
}

/* ------------------------------ Session token ------------------------------ */
// The send token is bound to the linked WhatsApp session: a new device link
// rotates it, and unlinking revokes it.

export async function getSessionToken(pool) {
  const { rows } = await pool.query(
    'select token, session_jid, created_at, revoked_at from wa_session where id = 1',
  );
  if (!rows.length || rows[0].revoked_at) return null;
  return {
    token: rows[0].token,
    jid: rows[0].session_jid,
    createdAt: new Date(rows[0].created_at).getTime(),
  };
}

export async function rotateSessionToken(pool, jid) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `insert into wa_session (id, token, session_jid, created_at, revoked_at)
     values (1, $1, $2, now(), null)
     on conflict (id) do update
       set token = excluded.token, session_jid = excluded.session_jid,
           created_at = now(), revoked_at = null`,
    [token, jid],
  );
  return token;
}

export async function revokeSessionToken(pool) {
  await pool.query('update wa_session set revoked_at = now() where id = 1 and revoked_at is null');
}
