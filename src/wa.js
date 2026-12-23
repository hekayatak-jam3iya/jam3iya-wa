import pino from 'pino';
import QRCode from 'qrcode';
import baileys, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  jidNormalizedUser,
} from 'baileys';
import { hydrate, startMirror, hydratePg, startMirrorPg, pgPool, getSessionToken, rotateSessionToken, revokeSessionToken } from './store.js';

const makeWASocket = baileys;

export class NotConnectedError extends Error {
  constructor(message = 'WhatsApp is not connected yet') {
    super(message);
    this.name = 'NotConnectedError';
    this.statusCode = 503;
  }
}

// 01023116355 -> 201023116355 · 00201023116355 -> 201023116355 · +20 102 311 6355 -> 201023116355
export function normalizePhone(input) {
  let n = String(input || '').replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2);
  if (n.length === 11 && n.startsWith('0')) n = `20${n.slice(1)}`; // Egyptian local form
  if (n.length === 10 && n.startsWith('1')) n = `20${n}`; // Egyptian mobile without the 0
  return n;
}

export function toJid(input) {
  const n = normalizePhone(input);
  if (!n) throw Object.assign(new Error('recipient number is empty'), { statusCode: 400 });
  if (n.length < 10 || n.length > 15) {
    throw Object.assign(new Error('recipient number looks wrong'), { statusCode: 400 });
  }
  return `${n}@s.whatsapp.net`;
}

export class WaService {
  constructor(cfg, log = console.log) {
    this.cfg = cfg;
    this.log = log;
    this.sock = null;
    this.starting = false;
    this.state = 'idle';
    this.me = null;
    this.qr = null;
    this.qrSvg = null;
    this.qrAt = null;
    this.pairing = null;
    this.lastError = null;
    this.sessionToken = null; // { token, jid, createdAt } — the send token bound to the link
    this.startedAt = Date.now();
    this.reconnectTimer = null;
    this.mirror = null;
    this.queue = Promise.resolve();
    this.sends = [];
    // The socket is only kept alive while someone is looking at the linking screen
    // (or after the number is linked). Otherwise WhatsApp gets a QR every 20s, 24/7,
    // which is exactly the traffic it throttles.
    this.lastActivity = Date.now();
    this.idleTimer = setInterval(() => this.reapIdle(), 10_000);
    this.idleTimer.unref?.();
  }

  touch() {
    this.lastActivity = Date.now();
  }

  get linked() {
    return Boolean(this.me) || this.state === 'open';
  }

  reapIdle() {
    if (this.linked) return;
    if (Date.now() - this.lastActivity < (this.cfg.idleDisconnectMs || 120_000)) return;
    if (!this.sock) return;
    this.log('idle: dropping the unlinked socket to stop the QR churn');
    this.teardown();
  }

  async ensureConnected() {
    this.touch();
    if (this.linked || this.sock) return;
    await this.connect();
  }

  status() {
    const now = Date.now();
    const hourAgo = now - 3600_000;
    const dayAgo = now - 24 * 3600_000;
    return {
      state: this.state,
      connected: this.state === 'open',
      me: this.me,
      phone: this.cfg.phone,
      qr: this.qr
        ? { available: true, at: this.qrAt, expiresInMs: Math.max(0, 60_000 - (now - this.qrAt)), svg: this.qrSvg }
        : { available: false },
      pairing: this.pairing
        ? { code: this.pairing.code, requestedAt: this.pairing.at, expiresAt: this.pairing.expiresAt }
        : null,
      lastError: this.lastError,
      sends: {
        lastHour: this.sends.filter((t) => t > hourAgo).length,
        last24h: this.sends.filter((t) => t > dayAgo).length,
        limitPerHour: this.cfg.perHour,
        limitPerDay: this.cfg.perDay,
      },
      uptimeSeconds: Math.round((now - this.startedAt) / 1000),
    };
  }

  async start() {
    if (this.cfg.authStore === 'supabase') {
      try {
        await hydrate(this.cfg.authDir, this.cfg, this.log);
      } catch (err) {
        this.log(`hydrate failed, starting with an empty session: ${err.message}`);
      }
      this.mirror = startMirror(this.cfg.authDir, this.cfg, this.log);
    } else if (this.cfg.authStore === 'postgres') {
      this.pool = pgPool();
      try {
        await hydratePg(this.pool, this.cfg.pgTable, this.cfg.authDir, this.log);
      } catch (err) {
        this.log(`postgres hydrate failed, starting with an empty session: ${err.message}`);
      }
      this.mirror = startMirrorPg(this.pool, this.cfg.pgTable, this.cfg.authDir, this.log);
    }
    if (this.pool) {
      try {
        this.sessionToken = await getSessionToken(this.pool);
      } catch (err) {
        this.log(`session token read failed: ${err.message}`);
      }
    }

    // Connected lazily: on the first request that needs WhatsApp, or right away if a
    // saved session exists (so sending keeps working after a restart).
    try {
      const mod = await import('baileys');
      const { state } = await mod.useMultiFileAuthState(this.cfg.authDir);
      if (state.creds?.registered || state.creds?.me) await this.connect();
    } catch {
      /* no saved session yet: stay idle until someone asks */
    }
  }

  async connect() {
    if (this.starting || this.sock) return;
    this.starting = true;
    this.state = 'connecting';
    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.cfg.authDir);
      let version;
      try {
        ({ version } = await fetchLatestBaileysVersion());
      } catch {
        version = undefined;
      }
      const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: ['Jam3iya', 'Desktop', '1.0'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        getMessage: async () => undefined,
      });
      this.sock = sock;
      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
          this.qr = qr;
          this.qrData = qr;
          this.qrAt = Date.now();
          this.state = 'qr';
          try {
            this.qrSvg = await QRCode.toString(qr, { type: 'svg', margin: 1, width: 320 });
          } catch (err) {
            this.log(`qr render failed: ${err.message}`);
          }
        }
        if (connection === 'connecting') this.state = this.qr ? 'qr' : 'connecting';
        if (connection === 'open') {
          this.state = 'open';
          this.me = jidNormalizedUser(sock.user?.id || '');
          this.qr = null;
          this.qrData = null;
          this.qrSvg = null;
          this.pairing = null;
          this.lastError = null;
          this.log(`connected as ${this.me}`);
          await this.syncToken();
        }
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = code === DisconnectReason.loggedOut;
          if (loggedOut) await this.dropToken('the device was unlinked');
          if (this.sock === sock) this.sock = null;
          this.qr = null;
          this.qrSvg = null;
          this.state = loggedOut ? 'logged_out' : 'closed';
          this.lastError = `${code || 'unknown'}: ${lastDisconnect?.error?.message || 'connection closed'}`;
          this.log(`connection closed (${this.lastError})`);
          if (loggedOut) return;
          // A pending pairing code is invalidated by a restart, so wait it out.
          const pairingPending = this.pairing && Date.now() < this.pairing.expiresAt;
          const idle = !this.linked && Date.now() - this.lastActivity > (this.cfg.idleDisconnectMs || 120_000);
          if (idle && !pairingPending) {
            this.log('connection closed while idle; not reconnecting until someone asks');
            return;
          }
          const waitMs = pairingPending ? Math.max(3000, this.pairing.expiresAt - Date.now()) : 3000;
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => this.connect().catch((e) => this.log(`reconnect: ${e.message}`)), waitMs);
          this.reconnectTimer.unref?.();
        }
      });
    } catch (err) {
      this.lastError = err.message;
      this.state = 'error';
      this.log(`connect failed: ${err.message}`);
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), 5000);
      this.reconnectTimer.unref?.();
    } finally {
      this.starting = false;
    }
  }

  teardown() {
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners('connection.update');
        this.sock.end?.(undefined);
      } catch {
        /* ignore */
      }
    }
    this.sock = null;
    this.qr = null;
    this.qrData = null;
    this.qrSvg = null;
    this.pairing = null;
    this.state = 'idle';
  }

  waitForQr(timeoutMs = 25_000) {
    if (this.state === 'qr' && this.qr) return Promise.resolve(true);
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (this.state === 'qr' && this.qr) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, 250);
      timer.unref?.();
    });
  }

  async requestPairingCode(phone = this.cfg.phone) {
    if (this.state === 'open') {
      throw Object.assign(new Error('already connected as a device; nothing to link'), { statusCode: 409 });
    }
    if (this.pairing && Date.now() < this.pairing.expiresAt) {
      return { code: this.pairing.code, expiresAt: this.pairing.expiresAt, reused: true };
    }
    // WhatsApp only accepts a pairing-code request on a socket that has just been
    // offered its first QR, so: fresh socket, wait for the qr event, then ask at once.
    this.teardown();
    await this.connect();
    const gotQr = await this.waitForQr(25_000);
    if (!gotQr || !this.sock) {
      throw new NotConnectedError('WhatsApp has not offered a QR yet; try again in a few seconds');
    }
    // WhatsApp needs the full international number: the app may send 01023116355.
    const raw = String(phone);
    const digits = normalizePhone(raw);
    this.log(`pair attempt: raw=${raw} -> sent=${digits}`);
    if (digits.length < 10 || digits.length > 15) {
      throw Object.assign(new Error(`number looks wrong: ${raw} -> ${digits}`), { statusCode: 400 });
    }
    let code;
    try {
      code = await this.sock.requestPairingCode(digits);
      this.log(`pair ok: ${digits} code issued at ${new Date().toISOString()}`);
    } catch (err) {
      this.log(
        `pair failed: raw=${raw} sent=${digits} message=${err?.message} statusCode=${err?.output?.statusCode} data=${JSON.stringify(err?.data ?? null)}`,
      );
      throw err;
    }
    const expiresAt = Date.now() + 120_000;
    this.pairing = { code, at: Date.now(), expiresAt, phone: digits };
    this.state = 'pairing';
    return { code, expiresAt };
  }

  waitForOpen(timeoutMs = 20_000) {
    if (this.state === 'open' && this.sock) return Promise.resolve(true);
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (this.state === 'open' && this.sock) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, 500);
      timer.unref?.();
    });
  }

  getToken() {
    return this.sessionToken || null;
  }

  // The send token follows the link: a new device gets a new token, unlinking kills it.
  async syncToken() {
    if (!this.pool || !this.me) return;
    try {
      const active = this.sessionToken || (await getSessionToken(this.pool));
      if (active && active.jid === this.me) {
        this.sessionToken = active;
        return;
      }
      const token = await rotateSessionToken(this.pool, this.me);
      this.sessionToken = { token, jid: this.me, createdAt: Date.now() };
      this.log(`session token rotated for ${this.me}`);
    } catch (err) {
      this.log(`session token rotate failed: ${err.message}`);
    }
  }

  async dropToken(why) {
    if (!this.pool) return;
    try {
      await revokeSessionToken(this.pool);
      this.sessionToken = null;
      this.log(`session token revoked: ${why}`);
    } catch (err) {
      this.log(`session token revoke failed: ${err.message}`);
    }
  }

  tokenGraceActive(graceMs = this.cfg.tokenGraceMs || 0) {
    if (!this.sessionToken) return true; // no session token yet: nothing to revoke
    return Date.now() - this.sessionToken.createdAt < graceMs;
  }

  async sendText({ to, text }) {
    const jid = toJid(to);
    const body = String(text ?? '').slice(0, 4000);
    if (!body.trim()) throw Object.assign(new Error('text is empty'), { statusCode: 400 });
    const run = async () => {
      if (['closed', 'connecting', 'error', 'idle'].includes(this.state)) await this.waitForOpen(20_000);
      if (this.state !== 'open' || !this.sock) throw new NotConnectedError();
      const sent = await this.sock.sendMessage(jid, { text: body });
      this.sends.push(Date.now());
      const cutoff = Date.now() - 24 * 3600_000;
      this.sends = this.sends.filter((t) => t > cutoff);
      return { id: sent?.key?.id || null, to: jid };
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async sendImage({ to, buffer, caption = '', mimetype = 'image/jpeg' }) {
    const jid = toJid(to);
    const run = async () => {
      // A host that sleeps on idle wakes up before the socket reconnects; give it a moment.
      // Only for states where a reconnect is already on its way; 'qr' and 'logged_out' need the user.
      if (['closed', 'connecting', 'error', 'idle'].includes(this.state)) await this.waitForOpen(20_000);
      if (this.state !== 'open' || !this.sock) throw new NotConnectedError();
      const sent = await this.sock.sendMessage(jid, { image: buffer, caption, mimetype });
      this.sends.push(Date.now());
      const cutoff = Date.now() - 24 * 3600_000;
      this.sends = this.sends.filter((t) => t > cutoff);
      return { id: sent?.key?.id || null, to: jid };
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async logout() {
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch (err) {
        this.log(`logout: ${err.message}`);
      }
    }
    this.state = 'logged_out';
    this.pairing = null;
    this.qr = null;
  }
}
