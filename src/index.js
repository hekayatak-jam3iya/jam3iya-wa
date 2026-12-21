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
  const passFile = raw.pgpassFile || '/etc/secrets/pgpass';
  if (fs.existsSync(passFile)) {
    const pass = fs.readFileSync(passFile, 'utf8').trim();
    if (pass) process.env.PGPASSWORD = pass;
  }
  log(`secret config loaded: store=${config.authStore} host=${process.env.PGHOST || '-'} user=${process.env.PGUSER || '-'} db=${process.env.PGDATABASE || '-'} port=${process.env.PGPORT || '-'} password=${process.env.PGPASSWORD ? 'set' : 'missing'} keys=${Object.keys(raw.pg || {}).join(',')}`);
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

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`${sig}: shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
