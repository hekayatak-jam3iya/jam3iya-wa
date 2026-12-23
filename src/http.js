import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { loadImage } from './image.js';
import { RateLimiter } from './limits.js';
import { NotConnectedError } from './wa.js';

function safeEqual(a = '', b = '') {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function tokenFrom(req) {
  const header = req.get('authorization') || '';
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return req.get('x-api-token') || req.query.k || '';
}

export function createApp({ wa, cfg, log = () => {} }) {
  const app = express();
  const limiter = new RateLimiter({ perHour: cfg.perHour, perDay: cfg.perDay, minGapMs: cfg.minGapMs });

  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && (cfg.allowOrigins.includes('*') || cfg.allowOrigins.includes(origin))) {
      res.set('access-control-allow-origin', origin);
      res.set('vary', 'origin');
      res.set('access-control-allow-headers', 'content-type, authorization, x-api-token');
      res.set('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.set('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.use(express.json({ limit: '9mb' }));

  const sessionToken = () => (typeof wa.getToken === 'function' ? wa.getToken() : null);

  // Sending needs the token that belongs to the live link. The old static token keeps
  // working only for a grace window after a session token appears, so a rollout does not
  // drop traffic while the proxy picks the new token up.
  const apiAuth = (req, res, next) => {
    const given = tokenFrom(req);
    if (!given) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const active = sessionToken();
    if (active && safeEqual(given, active.token)) {
      if (wa.status().state !== 'open') {
        return res.status(503).json({ ok: false, error: 'WhatsApp is not connected yet' });
      }
      return next();
    }
    if (cfg.apiToken && safeEqual(given, cfg.apiToken)) {
      if (!active || wa.tokenGraceActive(cfg.tokenGraceMs)) return next();
      return res.status(401).json({ ok: false, error: 'token_revoked' });
    }
    return res.status(401).json({ ok: false, error: 'token_revoked' });
  };

  // Linking and status routes must work before a session token exists: accept the setup
  // token, the static app token, or the live session token.
  const anyAuth = (req, res, next) => {
    const given = tokenFrom(req);
    if (!given) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const active = sessionToken();
    const setup = cfg.setupToken || cfg.apiToken;
    if ((active && safeEqual(given, active.token)) || (setup && safeEqual(given, setup)) || (cfg.apiToken && safeEqual(given, cfg.apiToken))) {
      return next();
    }
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  };

  const setupAuth = (req, res, next) => {
    const token = cfg.setupToken || cfg.apiToken;
    if (!token) return res.status(500).json({ ok: false, error: 'server_misconfigured', detail: 'WA_SETUP_TOKEN is not set' });
    if (!safeEqual(tokenFrom(req), token)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    next();
  };

  // Deliberately tiny: the app pings this every minute and it must stay cheap.
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });

  // Everything the app needs to draw the linking screen itself, with the API token.
  app.get('/qr-data', anyAuth, async (req, res) => {
    await wa.ensureConnected();
    const s = wa.status();
    res.json({
      ok: true,
      state: s.state,
      connected: s.connected,
      me: s.me,
      phone: s.phone,
      qr: s.qr.available ? { available: true, svg: s.qr.svg, data: wa.qrData || null } : { available: false },
      pairing: s.pairing,
      token: (sessionToken() || {}).token || null,
    });
  });

  app.get('/api/state', setupAuth, (req, res) => {
    res.json({ ok: true, ...wa.status() });
  });

  // The app can ask for a pairing code with its API token too, not only the setup token.
  const pairAuth = (req, res, next) => {
    const token = tokenFrom(req);
    if (safeEqual(token, cfg.apiToken) || safeEqual(token, cfg.setupToken || cfg.apiToken)) return next();
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  };

  app.post('/pair', pairAuth, async (req, res) => {
    try {
      wa.touch();
      const phone = req.body?.phone || cfg.phone;
      const out = await wa.requestPairingCode(phone);
      res.json({ ok: true, ...out, phone: String(phone).replace(/\D/g, '') });
    } catch (err) {
      log(`pair error: ${err.message} (status ${err.statusCode || 500})`);
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  app.post('/logout', setupAuth, async (req, res) => {
    try {
      await wa.logout();
      if (typeof wa.dropToken === 'function') await wa.dropToken('logout was requested');
      res.json({ ok: true, state: wa.status().state });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/send', apiAuth, async (req, res) => {
    const body = req.body || {};
    const to = String(body.to || body.phone || '').trim();
    const caption = String(body.caption || '').slice(0, 900);

    let image;
    try {
      image = await loadImage(body, cfg);
    } catch (err) {
      return res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }

    const verdict = limiter.take();
    if (!verdict.ok) {
      return res.status(429).json({
        ok: false,
        error: verdict.reason,
        retryAfterSeconds: verdict.retryAfterSeconds,
        limitPerHour: cfg.perHour,
      });
    }

    try {
      const out = await wa.sendImage({ to, buffer: image.buffer, caption, mimetype: image.mimetype });
      log(`sent ${image.buffer.length}B ${image.mimetype || ''} to ${out.to} id=${out.id || '-'} caption="${caption.slice(0, 70)}"`);
      res.json({ ok: true, ...out, bytes: image.buffer.length, mimetype: image.mimetype });
    } catch (err) {
      limiter.refund(verdict.stamp);
      const status = err instanceof NotConnectedError ? 503 : err.statusCode || 502;
      res.status(status).json({ ok: false, error: err.message });
    }
  });

  // PNG of the live QR: what the app shows in an <img> and refreshes every ~20s.
  app.get('/qr.png', pairAuth, async (req, res) => {
    await wa.ensureConnected();
    const s = wa.status();
    if (s.connected) return res.status(409).json({ ok: false, error: 'already_connected' });
    // First call after a cold start has to wait for WhatsApp to hand over a QR.
    if (!wa.qrData && typeof wa.waitForQr === 'function') await wa.waitForQr(8000);
    if (!wa.qrData) return res.status(404).json({ ok: false, error: 'no_qr_yet' });
    try {
      const png = await QRCode.toBuffer(wa.qrData, { type: 'png', width: 512, margin: 2 });
      res.set('cache-control', 'no-store, max-age=0');
      res.type('png').send(png);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Small status the app polls to know when the linking finished.
  app.get('/status', pairAuth, async (req, res) => {
    await wa.ensureConnected();
    const s = wa.status();
    res.set('cache-control', 'no-store');
    res.json({ ok: true, state: s.state, connected: s.connected, me: s.me, phone: s.phone });
  });

  app.post('/send-text', apiAuth, async (req, res) => {
    const body = req.body || {};
    const to = String(body.to || body.phone || '').trim();
    const text = String(body.text ?? '');
    if (!to) return res.status(400).json({ ok: false, error: 'to is required' });
    if (!text.trim()) return res.status(400).json({ ok: false, error: 'text is required' });

    const verdict = limiter.take();
    if (!verdict.ok) {
      return res.status(429).json({
        ok: false,
        error: verdict.reason,
        retryAfterSeconds: verdict.retryAfterSeconds,
        limitPerHour: cfg.perHour,
      });
    }
    try {
      const out = await wa.sendText({ to, text });
      log(`sent text (${text.length} chars) to ${out.to} id=${out.id || '-'} body="${text.slice(0, 50)}"`);
      res.json({ ok: true, ...out });
    } catch (err) {
      limiter.refund(verdict.stamp);
      const status = err instanceof NotConnectedError ? 503 : err.statusCode || 502;
      res.status(status).json({ ok: false, error: err.message });
    }
  });

  app.get('/qr', setupAuth, async (req, res) => {
    await wa.ensureConnected();
    const s = wa.status();
    const k = encodeURIComponent(String(req.query.k || ''));
    res.type('html').send(page(s, k));
  });

  app.get('/', (req, res) => {
    res.redirect(`/qr?k=${encodeURIComponent(String(req.query.k || ''))}`);
  });

  app.use((req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    log(`http error: ${err.message}`);
    res.status(err.statusCode || 500).json({ ok: false, error: err.message || 'server_error' });
  });

  return { app, limiter };
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const STATE_LABELS = {
  open: 'مربوط',
  qr: 'مستني المسح',
  pairing: 'مستني الكود',
  connecting: 'بيتصل',
  closed: 'مقفول، بيعيد المحاولة',
  logged_out: 'اتفصل',
  error: 'خطأ',
  idle: 'لسه بيبدأ',
};

function page(s, k) {
  const connected = s.state === 'open';
  const codeBlock = s.pairing
    ? `<div class="code">${esc(s.pairing.code)}</div>
       <p class="muted">الكود صالح لحد ${esc(new Date(s.pairing.expiresAt).toLocaleTimeString('ar-EG'))}. اكتبه في واتساب على تليفونك.</p>`
    : '';
  const qrBlock = s.qr.available && s.qr.svg
    ? `<div class="qr">${s.qr.svg}</div><p class="muted">أو امسح الكود بالكاميرا من واتساب ← الأجهزة المرتبطة.</p>`
    : '';
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ربط واتساب - جمعية</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#0f1512;color:#eaf2ee;margin:0;padding:24px;line-height:1.6}
 .card{max-width:520px;margin:0 auto;background:#16211c;border:1px solid #24382f;border-radius:16px;padding:20px}
 h1{font-size:20px;margin:0 0 4px}
 .state{display:inline-block;padding:4px 10px;border-radius:999px;font-size:13px;background:#233b30;color:#8ee0b0}
 .state.bad{background:#3b2323;color:#e6a1a1}
 .code{font-size:34px;letter-spacing:8px;font-weight:700;text-align:center;background:#0d1712;border:1px dashed #3a5a49;border-radius:12px;padding:14px;margin:12px 0}
 .qr{background:#fff;border-radius:12px;padding:12px;width:min(320px,80vw);margin:12px auto}
 .qr svg{width:100%;height:auto;display:block}
 button{width:100%;padding:14px;border-radius:12px;border:0;background:#2f9e63;color:#fff;font-size:16px;font-weight:600;margin-top:8px}
 button:disabled{background:#2a3a32;color:#7f8f88}
 .muted{color:#93a89e;font-size:14px;margin:8px 0}
 ol{padding-inline-start:20px;margin:8px 0}
 code{background:#0d1712;padding:2px 6px;border-radius:6px}
</style></head><body>
<div class="card">
 <h1>ربط واتساب</h1>
 <div class="state ${connected ? '' : 'bad'}">${esc(STATE_LABELS[s.state] || s.state)}</div>
 <p class="muted">الرقم: <code>+${esc(s.phone)}</code>${s.me ? ` · الجهاز: <code>${esc(s.me)}</code>` : ''}</p>
 ${connected ? '<p>تمام، الرقم مربوط والبرنامج يقدر يبعت منه.</p>' : `
 <ol>
   <li>افتح واتساب على تليفونك.</li>
   <li>الإعدادات ← الأجهزة المرتبطة ← ربط جهاز.</li>
   <li>«الربط برقم الهاتف بدلًا من ذلك» ← اكتب الكود اللي هيظهر تحت الزرار.</li>
 </ol>
 ${qrBlock}
 <p class="muted" style="text-align:center">أو</p>
 <button id="pair">اطلب كود ربط</button>
 ${codeBlock}
 <p class="muted">لو الكود خلص أو رفض، اطلب واحد جديد.</p>`}
 <p class="muted" id="err"></p>
</div>
<script>
const k = ${JSON.stringify(k)};
const btn = document.getElementById('pair');
if (btn) btn.onclick = async () => {
  btn.disabled = true; btn.textContent = 'بنجهز الكود…';
  try {
    const r = await fetch('/pair?k=' + k, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'failed');
    location.reload();
  } catch (e) {
    document.getElementById('err').textContent = 'مش نفع: ' + e.message;
    btn.disabled = false; btn.textContent = 'اطلب كود ربط';
  }
};
setTimeout(() => { if (!${connected}) location.reload(); }, 20000);
</script>
</body></html>`;
}
