import path from 'node:path';
import os from 'node:os';

const bool = (v, d = false) => (v === undefined ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};

const authDir = process.env.WA_AUTH_DIR || path.join(os.tmpdir(), 'jam3iya-wa-auth');

export const config = {
  port: int(process.env.PORT, 8080),
  // The number that gets linked as the device (digits only, country code first).
  phone: (process.env.WA_PHONE || '201023116355').replace(/\D/g, ''),
  // Token the web app sends with every request.
  apiToken: process.env.WA_API_TOKEN || '',
  // Token that guards the pairing pages. Falls back to the API token.
  setupToken: process.env.WA_SETUP_TOKEN || process.env.WA_API_TOKEN || '',
  authDir,
  // Auth-state mirror: "file" (local disk), "supabase" (REST) or "postgres" (direct, survives restarts).
  authStore: (process.env.WA_AUTH_STORE || 'file').toLowerCase(),
  pgTable: process.env.WA_PG_TABLE || 'public.wa_auth',
  supabaseUrl: (process.env.SUPABASE_URL || '').replace(/\/$/, ''),
  supabaseKey: process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || '',
  supabaseTable: process.env.SUPABASE_TABLE || 'wa_auth',
  // Sending limits (ban protection).
  perHour: int(process.env.WA_MAX_PER_HOUR, 30),
  perDay: int(process.env.WA_MAX_PER_DAY, 120),
  minGapMs: int(process.env.WA_MIN_GAP_MS, 8000),
  maxImageBytes: int(process.env.WA_MAX_IMAGE_BYTES, 5 * 1024 * 1024),
  allowOrigins: (process.env.WA_ALLOW_ORIGINS || 'https://jam3iya-mobile.pages.dev')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // How long the old static token keeps working after a session token appears (zero-downtime rollover).
  tokenGraceMs: int(process.env.WA_TOKEN_GRACE_MINUTES, 10080) * 60_000,
  logLevel: process.env.WA_LOG_LEVEL || 'warn',
  debug: bool(process.env.WA_DEBUG, false),
};

export function assertConfig(cfg = config) {
  const problems = [];
  if (!cfg.apiToken) problems.push('WA_API_TOKEN is not set');
  if (!cfg.phone || cfg.phone.length < 10) problems.push('WA_PHONE looks wrong');
  if (cfg.authStore === 'supabase' && (!cfg.supabaseUrl || !cfg.supabaseKey)) {
    problems.push('WA_AUTH_STORE=supabase needs SUPABASE_URL and SUPABASE_SERVICE_KEY');
  }
  if (cfg.authStore === 'postgres' && !process.env.PGHOST) {
    problems.push('WA_AUTH_STORE=postgres needs PGHOST/PGUSER/PGPASSWORD/PGDATABASE');
  }
  return problems;
}
