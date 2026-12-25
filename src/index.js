import http from 'node:http';
import fs from 'node:fs';
import { config, assertConfig } from './config.js';
import { WaService } from './wa.js';
import { createApp } from './http.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);

// Render secret files live at /etc/secrets/<name>. They carry the session store
// settings so the linked WhatsApp session survives a restart. Env vars still win.
const SECRETS_FILE = process.env.WA_SECRETS_FILE || '/etc/secrets/wa.json';
try {
  const raw = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  if (raw.authStore) config.authStore = raw.authStore;
  if (raw.pg) {
    process.env.PGHOST = raw.pg.host || process.env.PGHOST;
    process.env.PGUSER = raw.pg.user || process.env.PGUSER;
    process.env.PGDATABASE = raw.pg.database || process.env.PGDATABASE;
    process.env.PGPORT = String(raw.pg.port || 5432);
    process.env.PGSSLMODE = 'require';
  }
  if (raw.supabase) {
    if (raw.supabase.url) config.supabaseUrl = String(raw.supabase.url).replace(/\/$/, '');
    if (raw.supabase.key) config.supabaseKey = raw.supabase.key;
    if (raw.supabase.table) config.supabaseTable = raw.supabase.table;
  }
  const passFile = raw.pgpassFile || '/etc/secrets/pgpass';
  if (fs.existsSync(passFile)) {
    const pass = fs.readFileSync(passFile, 'utf8').trim();
    if (pass) process.env.PGPASSWORD = pass;
  }
  log(`secret config loaded: store=${config.authStore} supabaseUrl=${config.supabaseUrl || '-'} supabaseKey=${config.supabaseKey ? 'set' : 'missing'} table=${config.supabaseTable || '-'} pg=${process.env.PGHOST || '-'}`);
} catch (err) {
  log(`no secret file (${SECRETS_FILE}): ${err.code || err.message}`);
}

const problems = assertConfig(config);
if (problems.length) {
  log(`config problems: ${problems.join('; ')}`);
  if (!config.apiToken) {
    log('refusing to start without WA_API_TOKEN');
    process.exit(1);
  }
}

const wa = new WaService(config, log);
const { app } = createApp({ wa, cfg: config, log });
const server = http.createServer(app);

server.listen(config.port, () => {
  log(`listening on :${config.port} · phone ${config.phone} · auth store ${config.authStore}`);
  wa.start().catch((err) => log(`wa start failed: ${err.message}`));
});

// Memory watchdog: one line a minute, so a slow leak shows up in the logs as a trend
// instead of only as an out-of-memory crash. Off the request path, never awaited.
const mb = (n) => Math.round(n / 1048576);
setInterval(() => {
  const m = process.memoryUsage();
  const s = wa.mirror?.stats?.() || {};
  log(`mem rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}MB ext=${mb(m.external)}MB uptime=${Math.round(process.uptime())}s mirror=${JSON.stringify(s)}`);
}, 60_000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`${sig}: shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
