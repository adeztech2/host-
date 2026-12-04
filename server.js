require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const { db, save, init, close, claimOwner } = require('./db');
const E = require('./engine');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) { console.error('Set JWT_SECRET in the environment'); process.exit(1); }
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// Public address of this server. Prefer an explicit BASE_URL, then forwarded proxy headers,
// so OAuth/Paystack callbacks never point at the internal listener address.
const baseOf = req => process.env.BASE_URL ? BASE_URL : `${req.get('x-forwarded-proto') || req.protocol}://${req.get('x-forwarded-host') || req.get('host')}`;
const BASE_DOMAIN = (process.env.BASE_DOMAIN || '').toLowerCase().replace(/^\./, '');
const ADMIN_ENV = (process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_PASSWORD = ADMIN_ENV || crypto.randomBytes(9).toString('base64url'); // temporary one is printed in the logs if you forget to set it
const PSK = process.env.PAYSTACK_SECRET_KEY;
const GH_ID = (process.env.GITHUB_CLIENT_ID || '').trim(), GH_SECRET = (process.env.GITHUB_CLIENT_SECRET || '').trim();
const MAX_PROJECTS = Number(process.env.MAX_PROJECTS || 10);
const RESERVED = ['www', 'app', 'api', 'admin', 'mail', 'static', 's', 'dashboard', 'login', 'status'];
const RESERVED_ENV = ['PORT', 'PATH', 'HOME'];
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = msg => new HttpError(400, msg);

const app = express();
app.set('trust proxy', 1);
// Express 4 does not catch errors thrown inside async handlers: wrap every route handler so they reach the error handler.
['get', 'post', 'put', 'patch', 'delete'].forEach(m => {
  const orig = app[m].bind(app);
  app[m] = (p, ...handlers) => {
    if (!handlers.length) return orig(p);
    return orig(p, ...handlers.map(h => (typeof h === 'function' && h.length < 4)
      ? (req, res, next) => { try { const r = h(req, res, next); if (r && r.catch) r.catch(next); } catch (e) { next(e); } } : h));
  };
});
const ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
app.use((req, res, next) => { // CORS only matters if the frontend lives on another origin
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

/* ---------- helpers ---------- */
const { now, DAY, isActive, expiry } = E;
const uid = () => crypto.randomBytes(8).toString('hex');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const daysLeft = u => Math.max(0, Math.ceil((expiry(u) - now()) / DAY));
const userStatus = u => u.blocked ? 'blocked' : !u.verified ? 'unverified' : (u.paidUntil && now() < u.paidUntil) ? 'paid' : now() < (u.trialEndsAt || 0) ? 'trial' : 'expired';
const publicUser = u => ({
  id: u.id, email: u.email, role: db.settings.ownerId === u.id ? 'owner' : (u.role || 'user'), appearance: u.appearance || null, displayName: u.displayName || u.email.split('@')[0], status: userStatus(u), active: isActive(u), daysLeft: daysLeft(u),
  trialEndsAt: u.trialEndsAt, paidUntil: u.paidUntil || 0, price: E.getPrice(), hasPassword: !!u.passHash,
  github: { connected: !!u.ghToken, login: u.githubLogin || null },
  storage: { usedBytes: E.usageBytes(u.id), quotaBytes: E.quotaBytes(u) }
});
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const hmac = t => crypto.createHmac('sha256', JWT_SECRET).update(t).digest('base64url');
const hits = new Map();
function limiter(max, windowMs) {
  return (req, res, next) => {
    const k = req.ip + req.path, h = hits.get(k) || { c: 0, r: now() + windowMs };
    if (now() > h.r) { h.c = 0; h.r = now() + windowMs; }
    if (++h.c > max) return res.status(429).json({ error: 'Too many requests, please wait a moment.' });
    hits.set(k, h); next();
  };
}
setInterval(() => { for (const [k, h] of hits) if (now() > h.r) hits.delete(k); }, 600000).unref();
const pageHtml = (title, msg) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui,sans-serif;background:#000;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><div style="padding:24px"><h1 style="font-weight:600">${esc(title)}</h1><p style="color:#a1a1aa">${msg}</p><p><a style="color:#ffffff" href="${esc(BASE_URL)}">ADEZ NEXUS HOST</a></p></div>`;

/* ---------- email (verification codes) ---------- */
// Render FREE blocks SMTP ports, so use BREVO_API_KEY (HTTPS) there. Gmail SMTP works on paid plans.
const MAIL_USER = (process.env.GMAIL_USER || process.env.SMTP_USER || '').trim();
const MAIL_PASS = (process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || '').replace(/\s+/g, '');
const MAIL_FROM = (process.env.MAIL_FROM || MAIL_USER).trim();
const BREVO_KEY = (process.env.BREVO_API_KEY || '').trim();
const smtp = MAIL_USER && MAIL_PASS ? nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: MAIL_USER, pass: MAIL_PASS }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 }) : null;
const mailMode = BREVO_KEY ? 'brevo' : smtp ? 'smtp' : 'none';
// Real-email verification: default is ON when email sending is configured. Force with REQUIRE_EMAIL_VERIFY=1 or 0.
const ENV_VERIFY = process.env.REQUIRE_EMAIL_VERIFY ? process.env.REQUIRE_EMAIL_VERIFY === '1' : mailMode !== 'none';
const requireVerify = () => db.settings.requireVerify === undefined ? ENV_VERIFY : !!db.settings.requireVerify; // the admin can switch it in the admin panel
async function sendEmail(to, subject, html) {
  if (BREVO_KEY) {
    if (!MAIL_FROM) throw new Error('MAIL_FROM is not set');
    const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ sender: { name: 'ADEZ NEXUS HOST', email: MAIL_FROM }, to: [{ email: to }], subject, htmlContent: html }) });
    if (!r.ok) throw new Error('Brevo error ' + r.status + ': ' + (await r.text()).slice(0, 200));
    return;
  }
  if (smtp) return smtp.sendMail({ from: `"ADEZ NEXUS HOST" <${MAIL_FROM}>`, to, subject, html });
  throw new Error('Email is not configured');
}
const sendCode = (email, code) => sendEmail(email, `Your ADEZ NEXUS HOST code: ${code}`, `<div style="font-family:sans-serif"><h2>Welcome to ADEZ NEXUS HOST</h2><p>Your verification code:</p><p style="font-size:32px;letter-spacing:6px;font-weight:bold">${code}</p><p>It expires in 15 minutes.</p></div>`);

/* ---------- GitHub helpers ---------- */
const tokenOf = u => u && u.ghToken ? E.decrypt(u.ghToken) : null;
async function ghApi(token, p) {
  const r = await fetch('https://api.github.com' + p, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ADEZ NEXUS HOST', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: 'Bearer ' + token } : {}) } });
  let json = null; try { json = await r.json(); } catch {}
  return { ok: r.ok, status: r.status, json, headers: r.headers };
}
const AUTO_DEPLOY_INTERVAL_MS = Math.max(60000, Number(process.env.AUTO_DEPLOY_INTERVAL_MS || 300000));
const AUTO_DEPLOY_MAX_CHECKS = Math.max(1, Number(process.env.AUTO_DEPLOY_MAX_CHECKS || 50));
let autoDeployBusy = false;
async function checkRepositoryCommit(p) {
  if (!p.repo || p.sourceDir || p.autoDeploy === false) return null;
  const owner = db.users.find(u => u.id === p.userId), token = tokenOf(owner);
  const branch = p.branch ? encodeURIComponent(p.branch) : '';
  const result = await ghApi(token, branch ? `/repos/${p.repo}/commits/${branch}` : `/repos/${p.repo}/commits?per_page=1`);
  if (!result.ok) return null;
  return Array.isArray(result.json) ? result.json[0]?.sha || null : result.json?.sha || null;
}
async function autoDeployRepositories() {
  if (autoDeployBusy) return;
  autoDeployBusy = true;
  try {
    const candidates = db.projects.filter(p => p.repo && !p.sourceDir && p.autoDeploy !== false && p.desired !== 'stopped' && !p.adminSuspended && !['queued', 'building'].includes(p.status)).slice(0, AUTO_DEPLOY_MAX_CHECKS);
    for (const p of candidates) {
      try {
        const sha = await checkRepositoryCommit(p);
        if (!sha) continue;
        p.autoDeployCheckedAt = now();
        if (!p.sourceCommit) { p.sourceCommit = sha; save(); continue; }
        if (p.sourceCommit === sha) { save(); continue; }
        const previous = p.sourceCommit; p.sourceCommit = sha; p.autoDeployLastAt = now(); p.autoDeployLastFrom = previous; save();
        if (E.enqueueDeploy(p)) {
          audit(p.userId, 'project.auto_redeploy', { projectId: p.id, repo: p.repo, branch: p.branch || 'default', previousCommit: previous, commit: sha });
          emitWebhook(p.userId, 'hosting.deployment.auto_redeploy', { projectId: p.id, reason: 'repository_changed', repo: p.repo, branch: p.branch || 'default', commit: sha, previousCommit: previous });
        }
      } catch (e) { console.error('auto deploy check failed for ' + p.id + ':', e.message); }
    }
  } finally { autoDeployBusy = false; }
}
function ghFailure(r, fallback = 'GitHub request failed') {
  const message = r.json && (r.json.message || r.json.error_description);
  if (r.status === 403 && r.headers && r.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(r.headers.get('x-ratelimit-reset') || 0);
    return new HttpError(429, `GitHub API rate limit reached${reset ? `; try again after ${new Date(reset * 1000).toISOString()}` : ''}.`);
  }
  if (r.status === 403) return new HttpError(502, `GitHub denied this request${message ? `: ${message}` : '. If this is an organization repository, approve the OAuth app through the organization SSO settings.'}`);
  return new HttpError(502, `${fallback}${message ? `: ${message}` : ` (HTTP ${r.status})`}`);
}
const stateSign = o => { const p = Buffer.from(JSON.stringify(o)).toString('base64url'); return p + '.' + hmac('oauth.' + p); };
function stateRead(s) {
  const [p, sig] = String(s || '').split('.');
  if (!p || !sig || !safeEq(sig, hmac('oauth.' + p))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > now() ? o : null; } catch { return null; }
}
const ghAuthUrl = (req, mode, userId) => 'https://github.com/login/oauth/authorize?' + new URLSearchParams({
  client_id: GH_ID, redirect_uri: `${baseOf(req)}/api/github/callback`, allow_signup: 'true',
  scope: mode === 'import' ? 'repo read:user user:email' : 'read:user user:email', state: stateSign({ mode, uid: userId || null, exp: now() + 10 * 60000, n: uid() })
});

/* ---------- serving deployed sites (name.BASE_DOMAIN and /s/name) ---------- */
function candidates(p) {
  let x; try { x = decodeURIComponent(p); } catch { return null; }
  if (x.includes('\0') || x.split('/').includes('..')) return null;
  x = x.replace(/^\/+/, '');
  return x === '' || x.endsWith('/') ? [x + 'index.html'] : [x, x + '.html', x + '/index.html'];
}
function sendObj(req, res, o, status) {
  res.status(status); res.setHeader('Content-Type', o.type); if (o.size) res.setHeader('Content-Length', o.size);
  res.setHeader('Cache-Control', 'public, max-age=300'); res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'HEAD') { if (o.stream.destroy) o.stream.destroy(); return res.end(); }
  o.stream.on('error', () => res.destroy()); o.stream.pipe(res);
}
async function serveProject(slug, req, res) {
  const p = db.projects.find(x => x.slug === slug);
  if (!p) return res.status(404).send(pageHtml('Site not found', 'No project is using this address yet.'));
  if (!isActive(db.users.find(u => u.id === p.userId)) || p.adminSuspended) return res.status(402).send(pageHtml('This site is suspended', `The owner of <b>${esc(p.name)}</b> needs to pay, or an admin turned it off.`));
  if (p.kind === 'service') return p.exposeWeb ? E.proxy(p, req, res) : res.status(404).send(pageHtml('No website', 'This project is a background worker and has no website.'));
  if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).send('Method not allowed');
  if (!['live'].includes(p.status) && !p.lastDeployAt) return res.status(503).send(pageHtml('Deploying…', 'This site is being built. Refresh in a minute.'));
  const cands = candidates(req.path);
  if (!cands) return res.status(400).send('Bad request');
  for (const c of cands) { const o = await E.storeGet(p, c); if (o) return sendObj(req, res, o, 200); }
  const nf = await E.storeGet(p, '404.html'); if (nf) return sendObj(req, res, nf, 404);
  if (!/\.[a-z0-9]{1,8}$/i.test(req.path)) { const idx = await E.storeGet(p, 'index.html'); if (idx) return sendObj(req, res, idx, 200); } // single-page apps
  res.status(404).send(pageHtml('404', 'This page does not exist.'));
}
app.use((req, res, next) => {
  if (!BASE_DOMAIN) return next();
  const host = (req.hostname || '').toLowerCase();
  if (!host.endsWith('.' + BASE_DOMAIN)) return next();
  const slug = host.slice(0, -(BASE_DOMAIN.length + 1));
  if (!slug || slug.includes('.') || RESERVED.includes(slug)) return next();
  return serveProject(slug, req, res);
});
app.use('/s/:slug', (req, res) => serveProject(req.params.slug, req, res)); // fallback address when no wildcard domain is set up

/* ---------- Paystack webhook (raw body, before express.json) ---------- */
async function creditPayment(reference) {
  if (db.payments.find(p => p.reference === reference)) return true;
  const pending = db.pending[reference];
  const r = await fetch('https://api.paystack.co/transaction/verify/' + encodeURIComponent(reference), { headers: { Authorization: 'Bearer ' + PSK } });
  const j = await r.json();
  if (!j.status || !j.data || j.data.status !== 'success') return false;
  const d = j.data, user = db.users.find(u => u.id === (d.metadata && d.metadata.userId));
  const expected = (pending || {}).amount || E.getPrice() * 100;
  if (!user || d.currency !== 'KES' || d.amount < expected) return false;
  if (pending?.kind === 'domain') { await registerDomainOrder(pending, { reference, channel: d.channel }); return true; }
  if (db.payments.find(p => p.reference === reference)) return true;
  user.paidUntil = Math.max(now(), user.paidUntil || 0) + 30 * DAY;
  db.payments.push({ id: reference, reference, userId: user.id, email: user.email, amount: d.amount / 100, currency: d.currency, channel: d.channel, at: now() });
  delete db.pending[reference]; save();
  resumeUser(user.id);
  return true;
}
const resumeUser = userId => db.projects.filter(p => p.userId === userId).forEach(p => E.resumeProject(p));
app.post('/api/paystack/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const sig = crypto.createHmac('sha512', PSK || '').update(req.body).digest('hex');
    if (!safeEq(sig, req.headers['x-paystack-signature'] || '')) return res.sendStatus(401);
    const ev = JSON.parse(req.body.toString());
    if (ev.event === 'charge.success') await creditPayment(ev.data.reference);
    res.sendStatus(200);
  } catch (e) { console.error('webhook', e); res.sendStatus(500); }
});

app.use(express.json({ limit: '200kb' }));

/* ---------- public config ---------- */
app.get('/api/health', (req, res) => res.json({ ok: true, mail: mailMode, requireVerify: requireVerify(), baseUrlSet: !!process.env.BASE_URL, githubCallback: `${baseOf(req)}/api/github/callback`, adminConfigured: !!ADMIN_ENV || !!db.settings.adminHash, githubConfigured: !!(GH_ID && GH_SECRET), storage: E.storeMode(), persistentDb: !!process.env.MONGODB_URI, baseDomain: BASE_DOMAIN || null, ownerInitializationRequired: !!db.settings.ownerInitializationRequired }));
app.get('/api/config', (req, res) => res.json({ price: E.getPrice(), trialDays: E.getTrialDays(), storageGB: E.getStorageGB(), currency: 'KES', github: !!(GH_ID && GH_SECRET), baseDomain: BASE_DOMAIN || null }));
/* ---------- auth ---------- */
function auth(req, res, next) {
  try {
    const d = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), JWT_SECRET);
    if (d.role !== 'user') throw new Error();
    const u = db.users.find(x => x.id === d.id); if (!u || u.blocked) throw new Error();
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Please log in again' }); }
}
function adminAuth(req, res, next) {
  try {
    const d = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), JWT_SECRET);
    if (d.role === 'owner' && db.settings.ownerId === d.id && db.users.some(u => u.id === d.id)) { req.adminRole = 'owner'; req.adminUserId = d.id; return next(); }
    if (d.role === 'admin') { req.adminRole = 'admin'; return next(); }
    if (d.role === 'staffadmin' && db.users.some(u => u.id === d.id && u.role === 'admin' && !u.blocked && u.verified !== false)) { req.adminRole = 'admin'; return next(); }
    throw new Error();
  } catch { res.status(401).json({ error: 'Admin only' }); }
}
function superAdminAuth(req, res, next) {
  adminAuth(req, res, () => req.adminRole === 'owner' ? next() : res.status(403).json({ error: 'Super Admin only' }));
}

const authLimit = limiter(20, 15 * 60000);
const tokenFor = u => jwt.sign({ id: u.id, role: 'user' }, JWT_SECRET, { expiresIn: '30d' });
const activate = u => { if (!u.verified) { u.verified = true; u.trialEndsAt = now() + E.getTrialDays() * DAY; } u.code = null; };

app.post('/api/auth/signup', authLimit, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('Invalid email');
  if (password.length < 8) throw bad('Password must be at least 8 characters');
  let u = db.users.find(x => x.email === email);
  if (u && u.verified) throw new HttpError(409, 'This email already has an account. Please log in.');
  const code = String(crypto.randomInt(100000, 1000000)), passHash = await bcrypt.hash(password, 10);
  if (!u) { u = { id: uid(), email, verified: false, trialEndsAt: 0, paidUntil: 0, blocked: false, createdAt: now(), ownerCandidate: !!db.settings.ownerBootstrapAllowed && db.users.length === 0 }; db.users.push(u); }
  Object.assign(u, { passHash, code, codeExp: now() + 15 * 60000, codeTries: 0 });
  // Claim ownership at creation time so the first account is the only automatic Super Admin.
  if (u.ownerCandidate && await claimOwner(u.id)) delete u.ownerCandidate;
  if (!requireVerify()) { activate(u); if (u.ownerCandidate && await claimOwner(u.id)) delete u.ownerCandidate; save(); return res.json({ ok: true, verified: true, token: tokenFor(u), user: publicUser(u) }); }
  save();
  try { await sendCode(email, code); } catch (e) { console.error('mail', e.message); throw new HttpError(500, 'Could not send the verification email. Please try again later.'); }
  res.json({ ok: true });
});
app.post('/api/auth/resend', authLimit, async (req, res) => {
  const u = db.users.find(x => x.email === String(req.body.email || '').trim().toLowerCase());
  if (!u || u.verified) return res.json({ ok: true });
  u.code = String(crypto.randomInt(100000, 1000000)); u.codeExp = now() + 15 * 60000; u.codeTries = 0; save();
  try { await sendCode(u.email, u.code); } catch (e) { console.error('mail', e.message); throw new HttpError(500, 'Could not send the email'); }
  res.json({ ok: true });
});
app.post('/api/auth/verify', authLimit, async (req, res) => {
  const u = db.users.find(x => x.email === String(req.body.email || '').trim().toLowerCase());
  if (!u || !u.code) throw bad('Invalid code');
  if (now() > u.codeExp || u.codeTries >= 5) throw bad('Code expired. Please request a new one.');
  u.codeTries++;
  if (!safeEq(u.code, String(req.body.code || '').trim())) { save(); throw bad('Invalid code'); }
  activate(u); if (u.ownerCandidate && await claimOwner(u.id)) delete u.ownerCandidate; save(); res.json({ ok: true });
});
app.post('/api/auth/login', authLimit, async (req, res) => {
  const u = db.users.find(x => x.email === String(req.body.email || '').trim().toLowerCase());
  if (!u || !u.passHash || !(await bcrypt.compare(String(req.body.password || ''), u.passHash))) throw new HttpError(401, u && !u.passHash ? 'This account uses GitHub. Press "Continue with GitHub".' : 'Incorrect email or password');
  if (!u.verified && !requireVerify()) { activate(u); if (u.ownerCandidate && await claimOwner(u.id)) delete u.ownerCandidate; save(); }
  if (!u.verified) return res.status(403).json({ error: 'Please verify your email first', needVerify: true });
  if (u.blocked) throw new HttpError(403, 'Your account has been blocked. Please contact the admin.');
  res.json({ token: tokenFor(u), user: publicUser(u) });
});
app.get('/api/me', auth, (req, res) => res.json(publicUser(req.user)));

/* ---------- GitHub: login, connect, repositories, detection ---------- */
const needGh = () => { if (!GH_ID || !GH_SECRET) throw new HttpError(503, 'GitHub login is not configured on the server (set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET).'); };
app.get('/api/auth/github', (req, res) => {
  if (!GH_ID || !GH_SECRET) return res.redirect('/#/login?error=' + encodeURIComponent('GitHub login is not configured yet.'));
  res.redirect(ghAuthUrl(req, 'login'));
});
app.post('/api/github/connect', auth, (req, res) => { needGh(); res.json({ url: ghAuthUrl(req, 'import', req.user.id) }); });
app.post('/api/github/disconnect', auth, (req, res) => { req.user.ghToken = null; save(); res.json({ ok: true }); });
app.get('/api/github/callback', async (req, res) => {
  const st = stateRead(req.query.state), fail = msg => res.redirect('/#/login?error=' + encodeURIComponent(msg));
  if (!st || !req.query.code) return fail('GitHub sign-in expired. Please try again.');
  try {
    needGh();
    const tr = await fetch('https://github.com/login/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ client_id: GH_ID, client_secret: GH_SECRET, code: req.query.code, redirect_uri: `${baseOf(req)}/api/github/callback` }) });
    const access = (await tr.json()).access_token;
    if (!access) return fail('GitHub did not accept the sign-in. Please try again.');
    const me = await ghApi(access, '/user');
    if (!me.ok) return fail('Could not read your GitHub profile.');
    if (st.mode === 'import') {
      const u = db.users.find(x => x.id === st.uid);
      if (!u) return fail('Please log in first.');
      const other = db.users.find(x => x.githubId === me.json.id && x.id !== u.id);
      if (other) return res.redirect('/#/new?error=' + encodeURIComponent('That GitHub account is already linked to another ADEZ NEXUS HOST account.'));
      u.githubId = me.json.id; u.githubLogin = me.json.login; u.ghToken = E.encrypt(access); save();
      return res.redirect('/#/new?connected=1');
    }
    const em = await ghApi(access, '/user/emails');
    const emails = em.ok && Array.isArray(em.json) ? em.json : [];
    const best = emails.find(e => e.primary && e.verified) || emails.find(e => e.verified);
    if (!best) return fail('Your GitHub account has no verified email. Verify one on GitHub, then try again.');
    const email = best.email.toLowerCase();
    let u = db.users.find(x => x.githubId === me.json.id) || db.users.find(x => x.email === email);
    if (!u) { u = { id: uid(), email, verified: true, trialEndsAt: now() + E.getTrialDays() * DAY, paidUntil: 0, blocked: false, createdAt: now(), displayName: me.json.name || me.json.login, ownerCandidate: !!db.settings.ownerBootstrapAllowed && db.users.length === 0 }; db.users.push(u); }
    if (!u.githubId) { u.githubId = me.json.id; u.githubLogin = me.json.login; }
    activate(u); if (u.ownerCandidate && await claimOwner(u.id)) delete u.ownerCandidate; save();
    if (u.blocked) return fail('Your account has been blocked. Please contact the admin.');
    res.redirect('/#/oauth?token=' + encodeURIComponent(tokenFor(u)));
  } catch (e) { console.error('github callback', e.message); fail('GitHub sign-in failed. Please try again.'); }
});
app.get('/api/github/repos', auth, async (req, res) => {
  const token = tokenOf(req.user);
  if (!token) return res.status(400).json({ error: 'GitHub is not connected', needConnect: true });
  const r = await ghApi(token, '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member');
  if (r.status === 401) { req.user.ghToken = null; save(); return res.status(400).json({ error: 'The GitHub connection expired. Please connect again.', needConnect: true }); }
  if (!r.ok) throw ghFailure(r, 'Could not list GitHub repositories');
  res.json(r.json.map(x => ({ id: x.id, full_name: x.full_name, name: x.name, private: x.private, default_branch: x.default_branch, updated_at: x.pushed_at || x.updated_at, description: x.description, language: x.language })));
});
app.get('/api/github/detect', auth, async (req, res) => {
  const repo = String(req.query.repo || '').trim();
  if (!REPO_RE.test(repo)) throw bad('Use the format owner/repository');
  const token = tokenOf(req.user), enc = encodeURIComponent;
  const info = await ghApi(token, `/repos/${repo}`);
  if (info.status === 404) return res.status(404).json({ error: 'Repository not found. If it is private, connect GitHub first.', needConnect: !token });
  if (!info.ok) throw ghFailure(info, 'Could not read the GitHub repository');
  const branch = String(req.query.branch || '').trim() || info.json.default_branch;
  const list = await ghApi(token, `/repos/${repo}/contents?ref=${enc(branch)}`);
  if (!list.ok) { if (list.status === 404) throw new HttpError(404, `Branch "${branch}" was not found.`); throw ghFailure(list, 'Could not read the GitHub branch'); }
  const names = Array.isArray(list.json) ? list.json.map(f => f.name) : [];
  let pkg = null;
  if (names.includes('package.json')) {
    const f = await ghApi(token, `/repos/${repo}/contents/package.json?ref=${enc(branch)}`);
    try { pkg = JSON.parse(Buffer.from(f.json.content, 'base64').toString('utf8')); } catch {}
  }
  res.json({ repo: info.json.full_name, branch, private: info.json.private, ...E.detectConfig(pkg, names) });
});

/* ---------- bot marketplace ---------- */
const BOT_FRAMEWORKS = ['Node.js', 'Baileys / WhatsApp', 'Telegraf / Telegram', 'discord.js / Discord', 'Other'];
function parseEnvNames(text) {
  return String(text || '').split(/\r?\n/).map(line => line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:=.*)?$/)).filter(Boolean).map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i).slice(0, 100);
}
function templateView(t, admin = false) {
  return { id: t.id, name: t.name, description: t.description, repo: t.repo, branch: t.branch, framework: t.framework, runtime: t.runtime, imageUrl: t.imageUrl || null, pairUrl: t.pairUrl || null, price: t.price, published: !!t.published, env: (t.env || []).map(v => ({ key: v.key, required: !!v.required, secret: !!v.secret, description: v.description || '', order: v.order || 0 })), createdAt: t.createdAt, updatedAt: t.updatedAt, deployments: t.deployments || 0, ...(admin ? { repositoryPrivate: !!t.repositoryPrivate } : {}) };
}
function botView(b) {
  const t = db.botTemplates.find(x => x.id === b.templateId);
  const p = db.projects.find(x => x.id === b.projectId);
  return { id: b.id, templateId: b.templateId || null, projectId: b.projectId, name: t?.name || b.name || 'Bot', repo: t?.repo || b.repo || p?.repo || null, branch: t?.branch || b.branch || p?.branch || null, imageUrl: t?.imageUrl || b.imageUrl || null, pairUrl: t?.pairUrl || b.pairUrl || null, price: t?.price ?? b.price ?? null, framework: t?.framework || b.framework || 'Node.js', status: b.status, runtimeStatus: p ? (p.desired === 'stopped' ? 'stopped' : p.status) : 'unknown', deploymentId: b.id, createdAt: b.createdAt, updatedAt: b.updatedAt, lastError: p?.lastError || null, project: p ? projectView(p) : null };
}
function cleanBotEnv(list, defs) {
  if (!Array.isArray(list)) throw bad('Invalid environment variables');
  const allowed = new Map((defs || []).map(v => [v.key, v]));
  return cleanEnv(list.map(v => ({ key: v.key, value: v.value })), []).filter(v => allowed.has(v.key));
}
async function inspectRepository(token, repo, branch) {
  if (!REPO_RE.test(repo)) throw bad('Use the format owner/repository');
  const info = await ghApi(token, `/repos/${repo}`);
  if (info.status === 404) throw new HttpError(404, 'Repository not found or not publicly accessible.');
  if (!info.ok) throw ghFailure(info, 'Could not inspect the GitHub repository');
  const selected = String(branch || info.json.default_branch || 'main');
  const list = await ghApi(token, `/repos/${repo}/git/trees/${encodeURIComponent(selected)}?recursive=1`);
  if (!list.ok) { if (list.status === 404) throw new HttpError(404, `Branch "${selected}" was not found.`); throw ghFailure(list, 'Could not read the GitHub repository tree'); }
  const names = (list.json.tree || []).filter(x => x.type === 'blob').map(x => x.path);
  let pkg = null, readme = '', envFile = null;
  const getFile = async name => { const f = await ghApi(token, `/repos/${repo}/contents/${name}?ref=${encodeURIComponent(selected)}`); if (!f.ok || !f.json?.content) return ''; return Buffer.from(f.json.content, 'base64').toString('utf8'); };
  if (names.includes('package.json')) { try { pkg = JSON.parse(await getFile('package.json')); } catch {} }
  for (const candidate of ['.env.example', '.env.sample', 'example.env', '.env.template', '.env']) { if (names.includes(candidate)) { envFile = candidate; break; } }
  if (names.includes('README.md')) readme = (await getFile('README.md')).slice(0, 12000);
  const detected = E.detectConfig(pkg, names);
  return { repo: info.json.full_name, branch: selected, private: !!info.json.private, description: info.json.description || '', language: info.json.language || '', packageName: pkg?.name || '', scripts: pkg?.scripts || {}, dependencies: Object.keys({ ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) }).slice(0, 100), framework: detected.framework || 'Node.js', envFile, envNames: envFile ? parseEnvNames(await getFile(envFile)) : [], readme: readme.slice(0, 4000), ...detected };
}
app.get('/api/marketplace', (req, res) => res.json(db.botTemplates.filter(t => t.published).map(t => templateView(t))));
app.get('/api/marketplace/:id', (req, res) => { const t = db.botTemplates.find(x => x.id === req.params.id && x.published); if (!t) throw new HttpError(404, 'Bot template not found'); res.json(templateView(t)); });
app.get('/api/admin/bots', adminAuth, (req, res) => res.json(db.botTemplates.map(t => templateView(t, true))));
app.post('/api/admin/bots/inspect', adminAuth, async (req, res) => res.json(await inspectRepository(null, String(req.body.repo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, ''), req.body.branch)));
app.post('/api/admin/bots', adminAuth, (req, res) => {
  const b = req.body || {}, repo = String(b.repo || '').trim();
  if (!REPO_RE.test(repo)) throw bad('Use the format owner/repository');
  const name = String(b.name || '').trim().slice(0, 80), price = Math.round(Number(b.price));
  if (!name) throw bad('Bot name is required'); if (!Number.isFinite(price) || price < 0) throw bad('Price must be a valid KES amount');
  const pairUrl = String(b.pairUrl || '').trim().slice(0, 500) || null;
  if (pairUrl && !/^https?:\/\//i.test(pairUrl)) throw bad('Pair link URL must start with http:// or https://');
  const t = { id: uid(), name, description: String(b.description || '').trim().slice(0, 1000), repo, branch: String(b.branch || 'main').trim(), framework: String(b.framework || 'Node.js').slice(0, 80), runtime: String(b.runtime || 'Node.js 18+').slice(0, 40), imageUrl: String(b.imageUrl || '').trim().slice(0, 500) || null, pairUrl, price, published: !!b.published, env: Array.isArray(b.env) ? b.env.map((v, i) => ({ key: String(v.key || '').trim(), required: !!v.required, secret: !!v.secret, description: String(v.description || '').slice(0, 200), order: Number(v.order) || i })).filter(v => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.key)) : [], createdAt: now(), updatedAt: now(), deployments: 0 };
  db.botTemplates.push(t); save(); res.status(201).json(templateView(t, true));
});
app.patch('/api/admin/bots/:id', adminAuth, (req, res) => { const t = db.botTemplates.find(x => x.id === req.params.id); if (!t) throw new HttpError(404, 'Bot template not found'); const b = req.body || {}; for (const k of ['name','description','repo','branch','framework','runtime']) if (b[k] !== undefined) t[k] = String(b[k]).trim().slice(0, k === 'description' ? 1000 : 500); if (b.imageUrl !== undefined) t.imageUrl = String(b.imageUrl || '').trim().slice(0, 500) || null; if (b.pairUrl !== undefined) { const pairUrl = String(b.pairUrl || '').trim().slice(0, 500); if (pairUrl && !/^https?:\/\//i.test(pairUrl)) throw bad('Pair link URL must start with http:// or https://'); t.pairUrl = pairUrl || null; } if (b.price !== undefined) t.price = Math.max(0, Math.round(Number(b.price))); if (b.published !== undefined) t.published = !!b.published; if (Array.isArray(b.env)) t.env = b.env.map((v, i) => ({ key: String(v.key || '').trim(), required: !!v.required, secret: !!v.secret, description: String(v.description || '').slice(0, 200), order: Number(v.order) || i })).filter(v => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.key)); t.updatedAt = now(); save(); res.json(templateView(t, true)); });
app.delete('/api/admin/bots/:id', adminAuth, (req, res) => { const t = db.botTemplates.find(x => x.id === req.params.id); if (!t) throw new HttpError(404, 'Bot template not found'); if (db.botDeployments.some(x => x.templateId === t.id)) throw bad('Cannot delete a template with deployments; unpublish it instead.'); db.botTemplates = db.botTemplates.filter(x => x.id !== t.id); save(); res.json({ ok: true }); });
app.get('/api/bots', auth, (req, res) => res.json(db.botDeployments.filter(x => x.userId === req.user.id).map(botView)));
function customBotInput(body) {
  const b = body || {}; let repo = String(b.repo || '').trim();
  const githubUrl = String(b.githubUrl || '').trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!repo && githubUrl) repo = `${githubUrl[1]}/${githubUrl[2]}`;
  if (!REPO_RE.test(repo)) throw bad('Choose a GitHub repository using owner/name or a valid GitHub URL');
  const name = String(b.name || repo.split('/')[1]).trim().slice(0, 80); if (!name) throw bad('Bot name is required');
  const branch = String(b.branch || '').trim(); if (branch && !BRANCH_RE.test(branch)) throw bad('Invalid branch name');
  const pairUrl = String(b.pairUrl || '').trim().slice(0, 500) || null; if (pairUrl && !/^https?:\/\//i.test(pairUrl)) throw bad('Pair link URL must start with http:// or https://');
  return { name, repo, branch, framework: String(b.framework || 'Node.js').slice(0, 80), imageUrl: String(b.imageUrl || '').trim().slice(0, 500) || null, pairUrl, price: 0, installCmd: cmd(b.installCmd || 'npm install'), buildCmd: cmd(b.buildCmd), startCmd: cmd(b.startCmd || 'npm start'), env: cleanEnv(b.env || [], []) };
}
function createCustomBot(user, body, source = 'web') {
  canDeploy(user); if (db.projects.filter(p => p.userId === user.id).length >= MAX_PROJECTS) throw bad(`Maximum projects: ${MAX_PROJECTS}`);
  const c = customBotInput(body), projectId = uid(), botId = uid();
  const p = { id: projectId, userId: user.id, name: c.name, slug: slugify(c.name), kind: 'service', exposeWeb: false, autoDeploy: body?.autoDeploy !== false, repo: c.repo, branch: c.branch, framework: c.framework, installCmd: c.installCmd, buildCmd: c.buildCmd, startCmd: c.startCmd, outputDir: '', env: c.env, status: 'queued', desired: 'running', createdAt: now(), customBot: true };
  const b = { id: botId, userId: user.id, templateId: null, projectId, name: c.name, repo: c.repo, branch: c.branch, framework: c.framework, imageUrl: c.imageUrl, pairUrl: c.pairUrl, price: 0, status: 'queued', createdAt: now(), updatedAt: now(), envRef: E.encrypt(JSON.stringify(c.env)) };
  db.projects.push(p); db.botDeployments.push(b); save(); E.enqueueDeploy(p); audit(user.id, 'bot.custom_deployed', { botId, projectId, repo: c.repo, source }); emitWebhook(user.id, 'hosting.deployment.started', { projectId, botId }); return botView(b);
}
app.post('/api/bots/custom', auth, (req, res) => res.status(201).json(createCustomBot(req.user, req.body)));
app.post('/api/bots/:id/deploy', auth, (req, res) => {
  const t = db.botTemplates.find(x => x.id === req.params.id && x.published); if (!t) throw new HttpError(404, 'Bot template not found');
  canDeploy(req.user); const vars = cleanBotEnv(req.body.env || [], t.env); const missing = (t.env || []).filter(v => v.required && !vars.find(x => x.key === v.key && x.value)); if (missing.length) throw bad('Missing required variables: ' + missing.map(v => v.key).join(', '));
  const p = { id: uid(), userId: req.user.id, name: t.name, slug: slugify(t.name), kind: 'service', exposeWeb: false, autoDeploy: req.body.autoDeploy !== false, repo: t.repo, branch: t.branch, framework: t.framework, installCmd: 'npm install', buildCmd: '', startCmd: 'npm start', outputDir: '', env: cleanEnv(vars, []), status: 'queued', desired: 'running', createdAt: now(), botTemplateId: t.id };
  db.projects.push(p); const b = { id: uid(), userId: req.user.id, templateId: t.id, projectId: p.id, status: 'queued', createdAt: now(), updatedAt: now(), envRef: E.encrypt(JSON.stringify(vars)), paymentReference: [...db.payments].reverse().find(x => x.userId === req.user.id)?.reference || null }; db.botDeployments.push(b); t.deployments = (t.deployments || 0) + 1; save(); E.enqueueDeploy(p); res.status(201).json(botView(b));
});
app.get('/api/bots/:id', auth, (req, res) => { const b = db.botDeployments.find(x => x.id === req.params.id && x.userId === req.user.id); if (!b) throw new HttpError(404, 'Bot deployment not found'); res.json(botView(b)); });
app.post('/api/bots/:id/:action', auth, (req, res) => { const b = db.botDeployments.find(x => x.id === req.params.id && x.userId === req.user.id); if (!b) throw new HttpError(404, 'Bot deployment not found'); const p = db.projects.find(x => x.id === b.projectId); if (!p) throw new HttpError(404, 'Runtime not found'); if (req.params.action === 'stop') { p.desired = 'stopped'; E.stopService(p.id); E.setStatus(p, 'stopped'); } else if (req.params.action === 'start' || req.params.action === 'restart') { canDeploy(req.user); p.desired = 'running'; if (req.params.action === 'restart') E.stopService(p.id); E.resumeProject(p); } else if (req.params.action === 'redeploy') { canDeploy(req.user); E.enqueueDeploy(p); } else throw bad('Unsupported bot action'); b.updatedAt = now(); save(); res.json(botView(b)); });
app.get('/api/admin/bot-deployments', adminAuth, (req, res) => res.json(db.botDeployments.map(b => ({ ...botView(b), customer: db.users.find(u => u.id === b.userId)?.email || 'Unknown' }))));

/* ---------- projects ---------- */
function projectView(p) {
  const owner = db.users.find(u => u.id === p.userId), active = isActive(owner) && !p.adminSuspended;
  return {
    id: p.id, name: p.name, slug: p.slug, kind: p.kind, exposeWeb: !!p.exposeWeb, autoDeploy: p.autoDeploy !== false, sourceCommit: p.sourceCommit || null, autoDeployCheckedAt: p.autoDeployCheckedAt || null, repo: p.repo, branch: p.branch, framework: p.framework || '',
    installCmd: p.installCmd || '', buildCmd: p.buildCmd || '', startCmd: p.startCmd || '', outputDir: p.outputDir || '',
    url: BASE_DOMAIN ? `https://${p.slug}.${BASE_DOMAIN}` : `${BASE_URL}/s/${p.slug}/`,
    status: active ? p.status : 'suspended', desired: p.desired, suspendedBy: p.adminSuspended ? 'admin' : (!active ? 'billing' : null),
    lastError: p.lastError || null, lastDeployAt: p.lastDeployAt || null, sizeBytes: p.sizeBytes || 0, files: p.files || 0, restarts: p.restarts || 0, createdAt: p.createdAt,
    running: E.isRunning(p.id), uptimeSec: E.startedAt(p.id) ? Math.floor((now() - E.startedAt(p.id)) / 1000) : 0
  };
}
const cmd = v => String(v ?? '').trim().slice(0, 500);
const BRANCH_RE = /^\w[\w./-]{0,99}$/;
function slugify(name) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'project';
  let s = base;
  while (RESERVED.includes(s) || db.projects.some(p => p.slug === s)) s = base + '-' + crypto.randomBytes(2).toString('hex');
  return s;
}
function cleanEnv(list, old = []) {
  if (!Array.isArray(list)) throw bad('Invalid environment variables');
  if (list.length > 100) throw bad('Too many variables (max 100)');
  const prev = new Map(old.map(v => [v.key, v.value])), out = [], seen = new Set();
  for (const v of list) {
    const key = String((v && v.key) || '').trim();
    if (!key) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw bad(`Invalid variable name: ${key}`);
    if (RESERVED_ENV.includes(key.toUpperCase())) throw bad(`${key} is set by the platform`);
    if (seen.has(key)) throw bad(`Duplicate variable: ${key}`);
    seen.add(key);
    let value = v.value;
    if (value === null || value === undefined) value = prev.has(key) ? prev.get(key) : ''; // null = keep the saved value
    value = String(value);
    if (value.length > 4000) throw bad(`${key} is too long`);
    out.push({ key, value });
  }
  return out;
}
function canDeploy(u, p) {
  if (!isActive(u)) throw new HttpError(402, 'Your free trial has ended. Please pay to keep deploying.');
  if (E.usageBytes(u.id) >= E.quotaBytes(u)) throw new HttpError(413, 'Your storage is full. Delete a project or ask the admin for more storage.');
}
const ownProject = req => { const p = db.projects.find(x => x.id === req.params.id && x.userId === req.user.id); if (!p) throw new HttpError(404, 'Project not found'); return p; };

app.get('/api/projects', auth, (req, res) => res.json(db.projects.filter(p => p.userId === req.user.id).map(projectView)));
app.post('/api/projects', auth, (req, res) => {
  const b = req.body || {};
  canDeploy(req.user);
  if (db.projects.filter(p => p.userId === req.user.id).length >= MAX_PROJECTS) throw bad(`Maximum projects: ${MAX_PROJECTS}`);
  let repo = String(b.repo || '').trim();
  const m = String(b.githubUrl || '').trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!repo && m) repo = `${m[1]}/${m[2]}`;
  if (!REPO_RE.test(repo)) throw bad('Choose a repository (owner/name) or paste its GitHub URL');
  const branch = String(b.branch || '').trim();
  if (branch && !BRANCH_RE.test(branch)) throw bad('Invalid branch name');
  const kind = b.kind === 'service' ? 'service' : 'static';
  const name = String(b.name || repo.split('/')[1]).trim().slice(0, 40);
  if (!name) throw bad('Enter a project name');
  const p = {
    id: uid(), userId: req.user.id, name, slug: slugify(b.slug || name), kind, repo, branch, framework: String(b.framework || '').slice(0, 40),
    installCmd: cmd(b.installCmd), buildCmd: cmd(b.buildCmd), startCmd: cmd(b.startCmd), outputDir: cmd(b.outputDir), exposeWeb: kind === 'service' ? b.exposeWeb !== false : false,
    env: cleanEnv(b.env || []), autoDeploy: b.autoDeploy !== false, status: 'queued', desired: 'running', createdAt: now()
  };
  if (kind === 'service' && !p.startCmd) throw bad('A start command is required for services');
  db.projects.push(p); save();
  E.enqueueDeploy(p);
  res.json(projectView(p));
});
app.get('/api/projects/:id', auth, (req, res) => res.json(projectView(ownProject(req))));
app.patch('/api/projects/:id', auth, (req, res) => {
  const p = ownProject(req), b = req.body || {};
  if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 40); if (!n) throw bad('Enter a project name'); p.name = n; }
  if (b.branch !== undefined) { const br = String(b.branch).trim(); if (br && !BRANCH_RE.test(br)) throw bad('Invalid branch name'); p.branch = br; }
  for (const k of ['installCmd', 'buildCmd', 'startCmd', 'outputDir']) if (b[k] !== undefined) p[k] = cmd(b[k]);
  if (b.kind !== undefined) p.kind = b.kind === 'service' ? 'service' : 'static';
  if (b.exposeWeb !== undefined) p.exposeWeb = p.kind === 'service' && !!b.exposeWeb;
  if (b.autoDeploy !== undefined) p.autoDeploy = !!b.autoDeploy;
  if (p.kind === 'service' && !p.startCmd) throw bad('A start command is required for services');
  save(); res.json(projectView(p));
});
app.post('/api/projects/:id/deploy', auth, (req, res) => {
  const p = ownProject(req); canDeploy(req.user, p);
  if (p.adminSuspended) throw new HttpError(403, 'This project was turned off by an admin.');
  if (['queued', 'building'].includes(p.status)) throw new HttpError(409, 'A deployment is already running.');
  p.desired = 'running'; E.enqueueDeploy(p); res.json(projectView(p));
});
app.post('/api/projects/:id/stop', auth, (req, res) => {
  const p = ownProject(req);
  if (p.kind !== 'service') throw bad('Only services can be stopped');
  p.desired = 'stopped'; E.stopService(p.id); E.setStatus(p, 'stopped'); res.json(projectView(p));
});
app.post('/api/projects/:id/start', auth, (req, res) => {
  const p = ownProject(req); canDeploy(req.user, p);
  if (p.kind !== 'service') throw bad('Only services can be started');
  if (p.adminSuspended) throw new HttpError(403, 'This project was turned off by an admin.');
  p.desired = 'running'; save();
  if (!E.isRunning(p.id)) { if (p.status === 'stopped') p.status = 'live'; E.resumeProject(p); }
  res.json(projectView(p));
});
app.delete('/api/projects/:id', auth, async (req, res) => {
  const p = ownProject(req); await E.removeProject(p);
  db.projects = db.projects.filter(x => x.id !== p.id); save(); res.json({ ok: true });
});
app.get('/api/projects/:id/env', auth, (req, res) => res.json({ vars: (ownProject(req).env || []).map(v => ({ key: v.key })) })); // values are never sent back
app.put('/api/projects/:id/env', auth, (req, res) => { const p = ownProject(req); p.env = cleanEnv(req.body.vars, p.env); save(); res.json({ ok: true, count: p.env.length }); });
app.get('/api/projects/:id/logs', auth, (req, res) => { const p = ownProject(req); res.json({ lines: E.getLogs(p), status: projectView(p).status }); });
app.get('/api/projects/:id/logs/stream', auth, (req, res) => { // live tail (Server-Sent Events)
  const p = ownProject(req);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
  send({ lines: E.getLogs(p), status: projectView(p).status });
  const off = E.subscribe(p.id, ev => send(ev.status ? { status: projectView(p).status } : ev));
  const hb = setInterval(() => res.write(': hb\n\n'), 15000);
  req.on('close', () => { clearInterval(hb); off(); });
});

/* ---------- profile & settings ---------- */
app.get('/api/profile', auth, (req, res) => {
  const mine = db.projects.filter(p => p.userId === req.user.id);
  res.json({ ...publicUser(req.user), memberSince: req.user.createdAt, projects: mine.length });
});
app.put('/api/profile', auth, (req, res) => {
  const name = String(req.body.displayName || '').trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 40) throw bad('Display name must be 1-40 characters');
  req.user.displayName = name; save(); res.json(publicUser(req.user));
});
const THEME_IDS = ['midnight-dark','render-inspired','oled-black','ocean-blue','purple-neon','emerald-green','light-professional','cyberpunk'];
app.put('/api/preferences/appearance', auth, (req, res) => {
  const b = req.body || {}, theme = String(b.theme || ''), mode = String(b.mode || ''), accent = String(b.accent || '');
  if (!THEME_IDS.includes(theme) || !['dark','light'].includes(mode) || !/^(#[0-9a-fA-F]{6})$/.test(accent) || !['compact','comfortable'].includes(b.density) || !['dark','light','transparent'].includes(b.sidebar)) throw bad('Invalid appearance preferences');
  req.user.appearance = { theme, mode, accent: accent.toLowerCase(), density: b.density, sidebar: b.sidebar }; save(); res.json({ appearance: req.user.appearance });
});
app.post('/api/admin/owner-token', auth, (req, res) => { const owner = db.settings.ownerId === req.user.id; if (!owner && req.user.role !== 'admin') throw new HttpError(403, 'Administrator account required'); res.json({ token: jwt.sign({ id: req.user.id, role: owner ? 'owner' : 'staffadmin' }, JWT_SECRET, { expiresIn: '12h' }) }); });
app.post('/api/owner/initialize', authLimit, auth, async (req, res) => {
  if (db.settings.ownerId) throw new HttpError(409, 'Platform ownership is already initialized.');
  if (!db.settings.ownerInitializationRequired || !safeEq(String(req.body.serverKey || ''), JWT_SECRET)) throw new HttpError(403, 'One-time initialization is unavailable or the server key is incorrect.');
  if (!(await claimOwner(req.user.id, true))) throw new HttpError(409, 'Another account has completed owner initialization.');
  req.user.role = 'owner'; delete req.user.ownerCandidate; save();
  res.json({ ok: true, token: jwt.sign({ id: req.user.id, role: 'owner' }, JWT_SECRET, { expiresIn: '12h' }) });
});
app.post('/api/settings/password', authLimit, auth, async (req, res) => {
  const cur = String(req.body.currentPassword || ''), next = String(req.body.newPassword || '');
  if (req.user.passHash && !(await bcrypt.compare(cur, req.user.passHash))) throw bad('Current password is incorrect');
  if (next.length < 8) throw bad('New password must be at least 8 characters');
  req.user.passHash = await bcrypt.hash(next, 10); save(); res.json({ ok: true });
});
app.delete('/api/account', authLimit, auth, async (req, res) => {
  const u = req.user, given = String(req.body.password || '');
  if (u.id === db.settings.ownerId) throw new HttpError(403, 'The permanent Super Admin account cannot be deleted. Use the secure owner recovery process instead.');
  if (u.passHash ? !(await bcrypt.compare(given, u.passHash)) : given.toLowerCase() !== u.email) throw bad(u.passHash ? 'Incorrect password' : 'Type your email address to confirm');
  for (const p of db.projects.filter(x => x.userId === u.id)) await E.removeProject(p);
  db.projects = db.projects.filter(p => p.userId !== u.id); db.users = db.users.filter(x => x.id !== u.id); save();
  res.json({ ok: true });
});

/* ---------- billing ---------- */
app.post('/api/billing/pay', auth, async (req, res) => {
  if (!PSK) throw new HttpError(500, 'Paystack is not configured');
  const reference = `mh_${req.user.id}_${Date.now()}`, amount = E.getPrice() * 100;
  db.pending[reference] = { userId: req.user.id, amount, at: now() }; save();
  let j;
  try {
    const r = await fetch('https://api.paystack.co/transaction/initialize', { method: 'POST', headers: { Authorization: 'Bearer ' + PSK, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: req.user.email, amount, currency: 'KES', reference, callback_url: `${baseOf(req)}/billing/return`, metadata: { userId: req.user.id } }) });
    j = await r.json();
  } catch { throw new HttpError(502, 'Could not reach Paystack'); }
  if (!j.status) throw new HttpError(502, j.message || 'Paystack error');
  res.json({ url: j.data.authorization_url });
});
app.get('/billing/return', async (req, res) => {
  const ref = String(req.query.reference || req.query.trxref || '');
  const isDomain = db.pending[ref]?.kind === 'domain' || db.payments.find(p => p.reference === ref)?.type === 'domain';
  let ok = false; try { ok = ref && await creditPayment(ref); } catch (e) { console.error(e); }
  res.redirect('/#/' + (isDomain ? 'domains' : 'billing') + '?paid=' + (ok ? '1' : '0'));
});

/* ---------- domains / registrar adapter ---------- */
const DOMAIN_CURRENCY = String(process.env.DOMAIN_CURRENCY || 'KES').toUpperCase();
function cleanDomain(value) {
  const d = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!d || d.length > 253 || !d.includes('.') || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) throw bad('Enter a valid domain name, for example example.co.ke');
  return d;
}
function registrarUrl(pathname) {
  if (!process.env.REGISTRAR_API_URL) throw new HttpError(503, 'Domain registrar integration is not configured');
  const base = process.env.REGISTRAR_API_URL.replace(/\/+$/, '');
  return base + '/' + String(pathname).replace(/^\/+/, '');
}
async function registrarRequest(pathname, options = {}) {
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'ADEZ-NEXUS-HOST/1.0', ...(process.env.REGISTRAR_API_KEY ? { Authorization: 'Bearer ' + process.env.REGISTRAR_API_KEY } : {}), ...(options.headers || {}) };
  const url = registrarUrl(pathname);
  let response;
  try { response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(15000) }); }
  catch (e) { throw new HttpError(502, 'Could not reach the configured domain registrar'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new HttpError(502, data.message || data.error || `Registrar request failed (HTTP ${response.status})`);
  return data;
}
function registrarSearchView(data, requested) {
  const rows = Array.isArray(data) ? data : Array.isArray(data.domains) ? data.domains : [data];
  return rows.map(row => {
    const domain = cleanDomain(row.domain || row.name || requested);
    const price = Number(row.price ?? row.registrationPrice ?? row.pricePerYear);
    const renewalPrice = Number(row.renewalPrice ?? row.renewal ?? price);
    return { domain, available: row.available === true || row.status === 'available', price: Number.isFinite(price) ? price : null, renewalPrice: Number.isFinite(renewalPrice) ? renewalPrice : null, currency: String(row.currency || DOMAIN_CURRENCY).toUpperCase(), periodYears: 1 };
  }).filter(x => x.domain === requested || !requested);
}
async function registrarSearch(domain) {
  const data = await registrarRequest(`domains/search?domain=${encodeURIComponent(domain)}`);
  const result = registrarSearchView(data, domain);
  if (!result.length) throw new HttpError(502, 'The registrar returned no domain result');
  return result[0];
}
function domainView(d) { return { id: d.id, domain: d.domain, status: d.status, currency: d.currency, price: d.price, years: d.years, expiresAt: d.expiresAt || null, projectId: d.projectId || null, connectedAt: d.connectedAt || null, nameservers: d.nameservers || [], createdAt: d.createdAt, registrarId: d.registrarId || null }; }
async function registerDomainOrder(order, payment) {
  if (order.domainId) return db.domains.find(x => x.id === order.domainId) || null;
  const data = await registrarRequest('domains/register', { method: 'POST', body: JSON.stringify({ domain: order.domain, years: order.years, privacy: order.privacy !== false, currency: order.currency, paymentReference: payment.reference }) });
  const source = data.domain || data;
  const domain = { id: uid(), userId: order.userId, orderId: payment.reference, domain: order.domain, status: source.status || 'active', currency: order.currency, price: order.amount / 100, years: order.years, expiresAt: source.expiresAt || source.expiry || null, registrarId: source.id || source.registrationId || null, nameservers: Array.isArray(source.nameservers) ? source.nameservers : [], createdAt: now() };
  db.domains.push(domain); order.domainId = domain.id; order.status = 'registered'; order.registeredAt = now(); db.payments.push({ id: payment.reference, reference: payment.reference, userId: order.userId, email: db.users.find(u => u.id === order.userId)?.email || '', amount: order.amount / 100, currency: order.currency, channel: payment.channel, type: 'domain', domain: order.domain, at: now() }); delete db.pending[payment.reference]; save(); audit(order.userId, 'domain.registered', { domainId: domain.id, domain: domain.domain, reference: payment.reference }); return domain;
}
async function startDomainPurchase(user, body, callbackUrl = `${BASE_URL}/billing/return`) {
  if (!PSK) throw new HttpError(503, 'Paystack is not configured for domain checkout');
  if (DOMAIN_CURRENCY !== 'KES') throw new HttpError(503, 'Domain checkout currently requires DOMAIN_CURRENCY=KES for Paystack');
  const domain = cleanDomain(body.domain), years = Math.min(10, Math.max(1, Number(body.years) || 1)), quote = await registrarSearch(domain);
  if (!quote.available) throw new HttpError(409, `${domain} is not available`);
  if (quote.currency !== DOMAIN_CURRENCY || !Number.isFinite(quote.price) || quote.price <= 0) throw new HttpError(502, 'The registrar returned an invalid KES registration price');
  const amount = Math.round(quote.price * years * 100), reference = `domain_${user.id}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.pending[reference] = { kind: 'domain', userId: user.id, domain, years, privacy: body.privacy !== false, amount, currency: DOMAIN_CURRENCY, pricePerYear: quote.price, at: now(), status: 'payment_pending' }; save();
  try {
    const r = await fetch('https://api.paystack.co/transaction/initialize', { method: 'POST', headers: { Authorization: 'Bearer ' + PSK, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user.email, amount, currency: DOMAIN_CURRENCY, reference, callback_url: callbackUrl, metadata: { userId: user.id, type: 'domain', domain, domainOrder: reference } }) });
    const j = await r.json(); if (!r.ok || !j.status || !j.data?.authorization_url) throw new HttpError(502, j.message || 'Paystack could not initialize domain checkout');
    return { reference, domain, years, pricePerYear: quote.price, total: amount / 100, currency: DOMAIN_CURRENCY, url: j.data.authorization_url };
  } catch (e) { delete db.pending[reference]; save(); if (e instanceof HttpError) throw e; throw new HttpError(502, 'Could not reach Paystack'); }
}
async function connectDomain(user, domainId, projectId) {
  const domain = db.domains.find(x => x.id === domainId && x.userId === user.id); if (!domain) throw new HttpError(404, 'Domain not found');
  const project = db.projects.find(x => x.id === projectId && x.userId === user.id); if (!project) throw new HttpError(404, 'Project not found');
  const target = projectView(project).url;
  const result = await registrarRequest('domains/connect', { method: 'POST', body: JSON.stringify({ domain: domain.domain, projectId: project.id, target }) });
  const source = result.domain || result; domain.projectId = project.id; domain.connectedAt = now(); domain.status = source.status || 'connected'; if (Array.isArray(source.nameservers)) domain.nameservers = source.nameservers; domain.connection = { target, provider: source.provider || null }; save(); audit(user.id, 'domain.connected', { domainId: domain.id, projectId: project.id }); return domainView(domain);
}
app.get('/api/domains', auth, (req, res) => res.json(db.domains.filter(x => x.userId === req.user.id).map(domainView)));
app.get('/api/domains/search', auth, async (req, res) => res.json(await registrarSearch(cleanDomain(req.query.domain || req.query.q))));
app.post('/api/domains/purchase', auth, async (req, res) => res.status(201).json(await startDomainPurchase(req.user, req.body || {}, `${baseOf(req)}/billing/return`)));
app.post('/api/domains/:id/connect', auth, async (req, res) => res.json(await connectDomain(req.user, req.params.id, String(req.body.projectId || ''))));

/* ---------- admin ---------- */
// The admin password can come from three places: ADMIN_PASSWORD (environment), the temporary one printed in the logs,
// or one chosen in the admin page with the server key (stored hashed in the database).
async function adminOk(pw) {
  pw = String(pw || '').trim();
  if (!pw) return false;
  if (db.settings.adminHash && await bcrypt.compare(pw, db.settings.adminHash)) return true;
  if (!ADMIN_ENV && db.settings.adminHash) return false; // a password was chosen in the setup form: the temporary one is retired
  return safeEq(pw, ADMIN_PASSWORD);
}
app.post('/api/admin/login', limiter(10, 15 * 60000), async (req, res) => {
  if (!(await adminOk(req.body.password))) throw new HttpError(401, 'Incorrect password');
  res.json({ token: jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '12h' }) });
});
// First time, or forgot the password: prove you own the server with its JWT_SECRET and choose a new admin password.
app.post('/api/admin/setup', limiter(5, 15 * 60000), async (req, res) => {
  const key = String(req.body.setupKey || '').trim(), pw = String(req.body.password || '');
  if (!safeEq(key, JWT_SECRET)) throw new HttpError(401, 'That server key is not correct. Use the value of JWT_SECRET from your Render environment.');
  if (pw.length < 8) throw bad('The admin password must be at least 8 characters');
  db.settings.adminHash = await bcrypt.hash(pw, 10); save();
  res.json({ token: jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '12h' }) });
});
app.get('/api/admin/overview', adminAuth, (req, res) => {
  const users = db.users.map(u => ({ id: u.id, email: u.email, role: db.settings.ownerId === u.id ? 'owner' : (u.role || 'user'), status: userStatus(u), daysLeft: daysLeft(u), blocked: !!u.blocked, github: u.githubLogin || null, createdAt: u.createdAt, projects: db.projects.filter(p => p.userId === u.id).length, usedBytes: E.usageBytes(u.id), quotaBytes: E.quotaBytes(u) }));
  const projects = db.projects.map(p => ({ ...projectView(p), owner: (db.users.find(u => u.id === p.userId) || {}).email }));
  const c = s => users.filter(u => u.status === s).length;
  res.json({
    currentRole: req.adminRole, settings: { price: E.getPrice(), trialDays: E.getTrialDays(), storageGB: E.getStorageGB(), requireVerify: requireVerify() },
    stats: { users: users.length, trial: c('trial'), paid: c('paid'), expired: c('expired'), blocked: c('blocked'), projects: projects.length, live: projects.filter(p => p.status === 'live').length, bots: db.botDeployments.length, activeBots: db.botDeployments.filter(b => ['queued','building','live'].includes(db.projects.find(p => p.id === b.projectId)?.status)).length, botTemplates: db.botTemplates.length, usedBytes: users.reduce((s, u) => s + u.usedBytes, 0), revenue: db.payments.reduce((s, p) => s + p.amount, 0) },
    users, projects, payments: [...db.payments].reverse().slice(0, 200)
  });
});
app.put('/api/admin/settings', adminAuth, (req, res) => {
  const price = Math.round(Number(req.body.price)), trialDays = Math.round(Number(req.body.trialDays)), storageGB = Number(req.body.storageGB);
  if (!Number.isFinite(price) || price < 10 || price > 100000) throw bad('Price must be between KES 10 and 100000');
  if (!Number.isFinite(trialDays) || trialDays < 0 || trialDays > 90) throw bad('Trial days must be between 0 and 90');
  if (!Number.isFinite(storageGB) || storageGB < 0.1 || storageGB > 100000) throw bad('Storage must be between 0.1 and 100000 GB');
  Object.assign(db.settings, { price, trialDays, storageGB });
  if (req.body.requireVerify !== undefined) db.settings.requireVerify = !!req.body.requireVerify;
  save(); res.json({ price, trialDays, storageGB, requireVerify: requireVerify() });
});
const userById = req => { const u = db.users.find(x => x.id === req.params.id); if (!u) throw new HttpError(404, 'User not found'); return u; };
app.post('/api/admin/users/:id/block', adminAuth, (req, res) => {
  const u = userById(req); if (u.id === db.settings.ownerId) throw new HttpError(403, 'The permanent Super Admin cannot be suspended.'); u.blocked = !!req.body.blocked; save();
  if (u.blocked) db.projects.filter(p => p.userId === u.id).forEach(p => E.stopService(p.id)); else resumeUser(u.id);
  res.json({ ok: true });
});
app.post('/api/admin/users', superAdminAuth, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 12) throw bad('Provide a valid email and a password of at least 12 characters.');
  if (db.users.some(u => u.email === email)) throw new HttpError(409, 'An account with that email already exists.');
  const role = String(req.body.role || 'admin'); if (!['admin','staff'].includes(role)) throw bad('Role must be admin or staff');
  const u = { id: uid(), email, passHash: await bcrypt.hash(password, 10), displayName: email.split('@')[0], verified: true, blocked: false, role, createdAt: now(), trialEndsAt: 0, paidUntil: 0 };
  db.users.push(u); save(); res.status(201).json({ id: u.id, email: u.email, role });
});
app.post('/api/admin/users/:id/role', superAdminAuth, (req, res) => {
  const u = userById(req), role = String(req.body.role || 'user');
  if (u.id === db.settings.ownerId) throw new HttpError(403, 'The permanent Super Admin role cannot be changed.');
  if (!['user','admin','staff'].includes(role)) throw bad('Role must be user, staff, or admin');
  if (role === 'user') delete u.role; else u.role = role;
  save(); res.json({ ok: true, role: u.role || 'user' });
});
app.post('/api/admin/users/:id/verify', adminAuth, (req, res) => { activate(userById(req)); save(); res.json({ ok: true }); });
app.post('/api/admin/users/:id/extend', adminAuth, (req, res) => {
  const u = userById(req), d = Math.min(365, Math.max(1, Number(req.body.days) || 30));
  u.paidUntil = Math.max(now(), u.paidUntil || 0) + d * DAY; save(); resumeUser(u.id); res.json({ ok: true });
});
app.post('/api/admin/users/:id/storage', adminAuth, (req, res) => {
  const u = userById(req), gb = req.body.gb === null || req.body.gb === '' ? null : Number(req.body.gb); // empty = use the default
  if (gb !== null && (!Number.isFinite(gb) || gb < 0.1 || gb > 100000)) throw bad('Storage must be between 0.1 and 100000 GB');
  if (gb === null) delete u.storageGB; else u.storageGB = gb;
  save(); res.json({ ok: true });
});
const anyProject = req => { const p = db.projects.find(x => x.id === req.params.id); if (!p) throw new HttpError(404, 'Project not found'); return p; };
app.post('/api/admin/projects/:id/suspend', adminAuth, (req, res) => { // suspend = turn the site off; resume = turn it on
  const p = anyProject(req); p.adminSuspended = !!req.body.suspended; save();
  if (p.adminSuspended) E.stopService(p.id); else E.resumeProject(p);
  res.json({ ok: true });
});
app.delete('/api/admin/projects/:id', adminAuth, async (req, res) => {
  const p = anyProject(req); await E.removeProject(p); db.projects = db.projects.filter(x => x.id !== p.id); save(); res.json({ ok: true });
});


/* ---------- versioned developer API (shared by web and mobile clients) ---------- */
const API_SCOPES = ['account:read', 'projects:read', 'projects:write', 'bots:read', 'bots:write', 'files:write', 'webhooks:write', 'domains:read', 'domains:write'];
const apiHash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const apiPrefix = value => String(value).slice(0, 18);
const apiKeyView = k => ({ id: k.id, name: k.name, prefix: k.prefix, scopes: k.scopes, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null, revokedAt: k.revokedAt || null });
function audit(userId, action, meta = {}) {
  db.auditLogs.push({ id: uid(), userId: userId || null, action, meta, at: now() });
  if (db.auditLogs.length > 5000) db.auditLogs.splice(0, db.auditLogs.length - 5000);
  save();
}
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.apiKey.scopes.includes(scope)) return res.status(403).json({ error: `API key lacks ${scope} permission` });
    next();
  };
}
function apiAuth(req, res, next) {
  const raw = String(req.get('x-api-key') || '').trim() || (String(req.get('authorization') || '').startsWith('Bearer nx_') ? String(req.get('authorization')).slice(7) : '');
  const key = raw && db.apiKeys.find(k => !k.revokedAt && safeEq(k.hash, apiHash(raw)));
  if (!key) return res.status(401).json({ error: 'Valid NEXUS API key required' });
  const hitKey = `v1:${key.id}`, h = hits.get(hitKey) || { c: 0, r: now() + 60000 };
  if (now() > h.r) { h.c = 0; h.r = now() + 60000; }
  if (++h.c > Number(process.env.API_RATE_LIMIT || 120)) return res.status(429).json({ error: 'API rate limit exceeded', retryAfterSeconds: Math.ceil((h.r - now()) / 1000) });
  const user = db.users.find(u => u.id === key.userId);
  if (!user || user.blocked) return res.status(401).json({ error: 'Account unavailable' });
  key.lastUsedAt = now(); req.apiKey = key; req.user = user;
  const started = now();
  res.on('finish', () => {
    db.requestLogs.push({ id: uid(), keyId: key.id, userId: user.id, method: req.method, path: req.originalUrl, status: res.statusCode, durationMs: now() - started, at: now() });
    if (db.requestLogs.length > 10000) db.requestLogs.splice(0, db.requestLogs.length - 10000);
    save();
  });
  next();
}
function issueApiKey(user, name, scopes) {
  const requested = Array.isArray(scopes) ? scopes.map(String).filter(x => API_SCOPES.includes(x)) : [];
  const secret = `nx_live_${crypto.randomBytes(28).toString('base64url')}`;
  const row = { id: uid(), userId: user.id, name: String(name || 'API key').trim().slice(0, 80) || 'API key', prefix: apiPrefix(secret), hash: apiHash(secret), scopes: requested.length ? [...new Set(requested)] : ['account:read', 'projects:read', 'projects:write', 'bots:read', 'bots:write'], createdAt: now(), lastUsedAt: null, revokedAt: null };
  db.apiKeys.push(row); audit(user.id, 'api_key.created', { keyId: row.id, scopes: row.scopes });
  return { ...apiKeyView(row), secret };
}
function webhookEventPayload(event, data) { return { id: uid(), event, createdAt: now(), data }; }
async function deliverWebhook(endpoint, event) {
  const body = JSON.stringify(event), secret = E.decrypt(endpoint.secretEnc) || '';
  const delivery = { id: uid(), webhookId: endpoint.id, eventId: event.id, event: event.event, attempts: 0, status: 'pending', createdAt: now(), nextRetryAt: now() };
  db.webhookDeliveries.push(delivery); save();
  try {
    const response = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'NexusHost-Webhooks/1.0', 'x-nexus-event': event.event, 'x-nexus-signature': 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex') }, body, redirect: 'error' });
    delivery.attempts++; delivery.status = response.ok ? 'delivered' : 'retry'; delivery.httpStatus = response.status; delivery.nextRetryAt = response.ok ? null : now() + Math.min(3600000, 30000 * (2 ** delivery.attempts));
  } catch (e) { delivery.attempts++; delivery.status = 'retry'; delivery.error = e.message.slice(0, 200); delivery.nextRetryAt = now() + Math.min(3600000, 30000 * (2 ** delivery.attempts)); }
  save();
}
function emitWebhook(userId, event, data) {
  const payload = webhookEventPayload(event, data);
  db.webhooks.filter(w => w.userId === userId && w.active !== false && w.events.includes(event)).forEach(w => deliverWebhook(w, payload));
}
setInterval(() => {
  db.webhookDeliveries.filter(d => d.status === 'retry' && d.nextRetryAt && d.nextRetryAt <= now() && d.attempts < 6).forEach(d => { const w = db.webhooks.find(x => x.id === d.webhookId); if (w) deliverWebhook(w, webhookEventPayload(d.event, { retryOf: d.eventId })); else d.status = 'failed'; });
}, 30000).unref();

const DEV_API_ENDPOINTS = { account: ['GET /account', 'GET /account/balance'], keys: ['GET /keys', 'POST /keys', 'DELETE /keys/:id'], projects: ['GET /projects', 'POST /projects', 'GET /projects/:id', 'PATCH /projects/:id/auto-redeploy', 'POST /projects/:id/deploy', 'GET /projects/:id/logs'], bots: ['GET /bots', 'POST /bots', 'POST /bots/:id/start', 'POST /bots/:id/stop', 'POST /bots/:id/restart', 'POST /bots/:id/redeploy', 'POST /bots/:id/terminate', 'DELETE /bots/:id'], files: ['POST /uploads/zip'], webhooks: ['GET /webhooks', 'POST /webhooks', 'DELETE /webhooks/:id'], usage: ['GET /usage'], devices: ['POST /devices', 'DELETE /devices/:id'], domains: ['GET /domains', 'GET /domains/search', 'POST /domains/purchase', 'POST /domains/:id/connect'] };
const DEV_API_EVENTS = ['hosting.deployment.started', 'hosting.deployment.auto_redeploy', 'bot.start', 'bot.stop', 'bot.restart', 'bot.redeploy', 'bot.terminate'];
const DEV_API_DOC = (req) => ({ name: 'NEXUS HOST Developer API', version: '1', baseUrl: `${baseOf(req)}/v1`, documentationUrl: `${baseOf(req)}/v1/docs`, openapiUrl: `${baseOf(req)}/v1/openapi.json`, authentication: { header: 'X-API-Key', bearerAlternative: 'Authorization: Bearer nx_live_…', keyFormat: 'nx_live_…', note: 'Create keys with the authenticated POST /v1/keys endpoint. The secret is returned once and cannot be recovered.' }, scopes: API_SCOPES, rateLimit: { defaultRequestsPerMinute: Number(process.env.API_RATE_LIMIT || 120), response: 429, retryAfter: 'retryAfterSeconds' }, cors: { environmentVariable: 'CORS_ORIGINS', format: 'Comma-separated browser origins, for example https://panel.example.com,https://app.example.com', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'] }, webhooks: { signatureHeader: 'X-Nexus-Signature', eventHeader: 'X-Nexus-Event', signatureFormat: 'sha256=<HMAC-SHA256 of the exact raw JSON body using the webhook secret>', retryPolicy: 'Up to 6 attempts with bounded exponential backoff', events: DEV_API_EVENTS }, endpoints: DEV_API_ENDPOINTS, integrationFlow: ['1. Create an API key for the customer account and store the one-time secret securely.', '2. Call POST /projects for a GitHub project or POST /uploads/zip with an application/zip body.', '3. Poll GET /projects/:id and GET /projects/:id/logs, or register a webhook for lifecycle notifications.', '4. Control deployed bots with POST /bots/:id/start, stop, restart, redeploy, or terminate.'], examples: { curl: "curl -H 'X-API-Key: '$NEXUS_API_KEY ${baseOf(req)}/v1/account", javascript: "const response = await fetch(`${BASE_URL}/account`, { headers: { 'X-API-Key': process.env.NEXUS_API_KEY } });", python: "requests.get(BASE_URL + '/account', headers={'X-API-Key': os.environ['NEXUS_API_KEY']})", zipUpload: "curl -X POST -H 'X-API-Key: '$NEXUS_API_KEY -H 'Content-Type: application/zip' -H 'X-Project-Name: my-bot' --data-binary @bot.zip ${baseOf(req)}/v1/uploads/zip" } });
app.get('/v1/docs', (req, res) => res.json(DEV_API_DOC(req)));
app.get('/v1/openapi.json', (req, res) => res.json({ openapi: '3.0.3', info: { title: 'NEXUS HOST Developer API', version: '1.0.0', description: 'Customer-scoped API for external hosting panels, bot platforms, and mobile clients.' }, servers: [{ url: `${baseOf(req)}/v1` }], security: [{ apiKey: [] }], components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key', description: 'Use a customer API key beginning with nx_live_.' }, bearer: { type: 'http', scheme: 'bearer', description: 'The same nx_live_ key may be sent as a Bearer token.' } } }, paths: { '/account': { get: { summary: 'Read the authenticated account', security: [{ apiKey: [] }], responses: { 200: { description: 'Account details' }, 401: { description: 'Invalid or missing API key' } } } }, '/projects': { get: { summary: 'List customer projects', security: [{ apiKey: [] }], responses: { 200: { description: 'Project list' } } }, post: { summary: 'Create and deploy a GitHub project', security: [{ apiKey: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['repo', 'name'], properties: { repo: { type: 'string', example: 'owner/repository' }, name: { type: 'string' }, kind: { type: 'string', enum: ['static', 'service'] }, branch: { type: 'string' }, startCmd: { type: 'string' }, autoDeploy: { type: 'boolean', default: true } } } } } }, responses: { 201: { description: 'Project queued for deployment' } } } }, '/projects/{id}/auto-redeploy': { patch: { summary: 'Enable or disable automatic GitHub redeploys', security: [{ apiKey: [] }], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } } }, responses: { 200: { description: 'Updated project settings' }, 401: { description: 'Invalid or missing API key' }, 404: { description: 'Project not found' } } } }, '/projects/{id}/deploy': { post: { summary: 'Redeploy a project', security: [{ apiKey: [] }], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Deployment queued' } } } }, '/domains': { get: { summary: 'List registered customer domains', security: [{ apiKey: [] }], responses: { 200: { description: 'Registered domains' } } } }, '/domains/search': { get: { summary: 'Search live domain availability and price', security: [{ apiKey: [] }], parameters: [{ name: 'domain', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Registrar quote' }, 503: { description: 'Registrar not configured' } } } }, '/domains/purchase': { post: { summary: 'Initialize Paystack checkout for a domain', security: [{ apiKey: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['domain'], properties: { domain: { type: 'string' }, years: { type: 'integer', minimum: 1, maximum: 10 }, privacy: { type: 'boolean' } } } } } }, responses: { 201: { description: 'Paystack checkout URL' } } } }, '/domains/{id}/connect': { post: { summary: 'Connect a registered domain to an owned project', security: [{ apiKey: [] }], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } } } } } }, responses: { 200: { description: 'Domain connection result' } } } }, '/uploads/zip': { post: { summary: 'Upload and deploy a ZIP project', security: [{ apiKey: [] }], parameters: [{ name: 'X-Project-Name', in: 'header', schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } }, responses: { 201: { description: 'Project queued for deployment' } } } }, '/bots': { get: { summary: 'List customer bots', security: [{ apiKey: [] }], responses: { 200: { description: 'Bot list' } } }, post: { summary: 'Deploy a customer-owned bot repository', security: [{ apiKey: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name', 'repo'], properties: { name: { type: 'string' }, repo: { type: 'string', example: 'owner/my-bot' }, githubUrl: { type: 'string' }, branch: { type: 'string' }, installCmd: { type: 'string', example: 'npm install' }, startCmd: { type: 'string', example: 'npm start' }, imageUrl: { type: 'string', format: 'uri' }, pairUrl: { type: 'string', format: 'uri' }, env: { type: 'array', items: { type: 'object' } } } } } } }, responses: { 201: { description: 'Bot queued for deployment' } } } }, '/bots/{id}/{action}': { post: { summary: 'Control a bot', security: [{ apiKey: [] }], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'action', in: 'path', required: true, schema: { type: 'string', enum: ['start', 'stop', 'restart', 'redeploy', 'terminate'] } }], responses: { 200: { description: 'Bot action accepted' } } } } } }));
app.post('/v1/auth/login', authLimit, async (req, res) => { const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || ''); const u = db.users.find(x => x.email === email); if (!u || !u.passHash || !(await bcrypt.compare(password, u.passHash)) || u.blocked) throw new HttpError(401, 'Invalid email or password'); res.json({ token: tokenFor(u), user: publicUser(u) }); });
app.get('/v1/keys', auth, (req, res) => res.json(db.apiKeys.filter(k => k.userId === req.user.id).map(apiKeyView)));
app.post('/v1/keys', auth, (req, res) => { const result = issueApiKey(req.user, req.body.name, req.body.scopes); res.status(201).json({ warning: 'Store this secret now. It will never be shown again.', key: result }); });
app.delete('/v1/keys/:id', auth, (req, res) => { const k = db.apiKeys.find(x => x.id === req.params.id && x.userId === req.user.id); if (!k) throw new HttpError(404, 'API key not found'); k.revokedAt = now(); audit(req.user.id, 'api_key.revoked', { keyId: k.id }); res.json({ ok: true }); });
app.get('/v1/account', apiAuth, requireScope('account:read'), (req, res) => res.json(publicUser(req.user)));
app.get('/v1/account/balance', apiAuth, requireScope('account:read'), (req, res) => res.json({ currency: 'KES', paidUntil: req.user.paidUntil || 0, status: userStatus(req.user), transactions: db.payments.filter(x => x.userId === req.user.id).map(x => ({ reference: x.reference, amount: x.amount, currency: x.currency, at: x.at })) }));
app.get('/v1/projects', apiAuth, requireScope('projects:read'), (req, res) => res.json(db.projects.filter(x => x.userId === req.user.id).map(projectView)));
app.post('/v1/projects', apiAuth, requireScope('projects:write'), (req, res) => { const b = req.body || {}; canDeploy(req.user); if (db.projects.filter(x => x.userId === req.user.id).length >= MAX_PROJECTS) throw bad(`Maximum projects: ${MAX_PROJECTS}`); let repo = String(b.repo || '').trim(); const m = String(b.githubUrl || '').trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/); if (!repo && m) repo = `${m[1]}/${m[2]}`; if (!REPO_RE.test(repo)) throw bad('Choose a repository (owner/name) or paste its GitHub URL'); const branch = String(b.branch || '').trim(); if (branch && !BRANCH_RE.test(branch)) throw bad('Invalid branch name'); const kind = b.kind === 'service' ? 'service' : 'static'; const name = String(b.name || repo.split('/')[1]).trim().slice(0, 40); if (!name) throw bad('Enter a project name'); const project = { id: uid(), userId: req.user.id, name, slug: slugify(b.slug || name), kind, repo, branch, framework: String(b.framework || '').slice(0, 40), installCmd: cmd(b.installCmd), buildCmd: cmd(b.buildCmd), startCmd: cmd(b.startCmd), outputDir: cmd(b.outputDir), exposeWeb: kind === 'service' ? b.exposeWeb !== false : false, autoDeploy: b.autoDeploy !== false, env: cleanEnv(b.env || []), status: 'queued', desired: 'running', createdAt: now() }; if (kind === 'service' && !project.startCmd) throw bad('A start command is required for services'); db.projects.push(project); save(); E.enqueueDeploy(project); audit(req.user.id, 'project.created', { projectId: project.id, source: 'api' }); emitWebhook(req.user.id, 'hosting.deployment.started', { projectId: project.id }); res.status(201).json(projectView(project)); });
app.get('/v1/projects/:id', apiAuth, requireScope('projects:read'), (req, res) => { const p = db.projects.find(x => x.id === req.params.id && x.userId === req.user.id); if (!p) throw new HttpError(404, 'Project not found'); res.json(projectView(p)); });
app.patch('/v1/projects/:id/auto-redeploy', apiAuth, requireScope('projects:write'), (req, res) => { const p = db.projects.find(x => x.id === req.params.id && x.userId === req.user.id); if (!p) throw new HttpError(404, 'Project not found'); if (typeof req.body?.enabled !== 'boolean') throw bad('enabled must be a boolean'); p.autoDeploy = req.body.enabled; save(); audit(req.user.id, 'project.auto_redeploy.updated', { projectId: p.id, enabled: p.autoDeploy }); res.json(projectView(p)); });
app.post('/v1/projects/:id/deploy', apiAuth, requireScope('projects:write'), (req, res) => { const p = db.projects.find(x => x.id === req.params.id && x.userId === req.user.id); if (!p) throw new HttpError(404, 'Project not found'); canDeploy(req.user, p); E.enqueueDeploy(p); emitWebhook(req.user.id, 'hosting.deployment.started', { projectId: p.id }); res.json(projectView(p)); });
app.get('/v1/projects/:id/logs', apiAuth, requireScope('projects:read'), (req, res) => { const p = db.projects.find(x => x.id === req.params.id && x.userId === req.user.id); if (!p) throw new HttpError(404, 'Project not found'); res.json({ status: projectView(p).status, lines: E.getLogs(p) }); });
app.get('/v1/bots', apiAuth, requireScope('bots:read'), (req, res) => res.json(db.botDeployments.filter(x => x.userId === req.user.id).map(botView)));
app.post('/v1/bots', apiAuth, requireScope('bots:write'), (req, res) => res.status(201).json(createCustomBot(req.user, req.body, 'api')));
app.post('/v1/bots/:id/:action', apiAuth, requireScope('bots:write'), async (req, res) => { const b = db.botDeployments.find(x => x.id === req.params.id && x.userId === req.user.id); if (!b) throw new HttpError(404, 'Bot deployment not found'); const p = db.projects.find(x => x.id === b.projectId); if (!p) throw new HttpError(404, 'Runtime not found'); if (req.params.action === 'stop') { p.desired = 'stopped'; E.stopService(p.id); E.setStatus(p, 'stopped'); } else if (['start', 'restart'].includes(req.params.action)) { canDeploy(req.user); p.desired = 'running'; if (req.params.action === 'restart') E.stopService(p.id); E.resumeProject(p); } else if (req.params.action === 'redeploy') { canDeploy(req.user); E.enqueueDeploy(p); } else if (req.params.action === 'terminate') { await E.removeProject(p); db.projects = db.projects.filter(x => x.id !== p.id); db.botDeployments = db.botDeployments.filter(x => x.id !== b.id); } else throw bad('Unsupported bot action'); b.updatedAt = now(); save(); emitWebhook(req.user.id, `bot.${req.params.action}`, { botId: b.id, projectId: p.id }); res.json({ ok: true, bot: botView(b) }); });
app.post('/v1/uploads/zip', apiAuth, requireScope('files:write'), express.raw({ type: ['application/zip', 'application/octet-stream'], limit: process.env.MAX_UPLOAD_BYTES || '50mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad('Send a ZIP file as the request body');
  if (db.projects.filter(x => x.userId === req.user.id).length >= MAX_PROJECTS) throw bad(`Maximum projects: ${MAX_PROJECTS}`);
  const id = uid(), source = path.join(E.WORK, id, 'source'); fs.mkdirSync(source, { recursive: true });
  try {
    const zip = new AdmZip(req.body), entries = zip.getEntries(); let total = 0;
    if (!entries.length || entries.length > 10000) throw bad('ZIP must contain between 1 and 10,000 files');
    for (const entry of entries) { const n = String(entry.entryName).replaceAll('\\', '/'); if (!n || n.startsWith('/') || n.split('/').includes('..') || n.includes('\0')) throw bad('ZIP contains an unsafe path'); total += Number(entry.header?.size || 0); if (total > 500 * 1024 * 1024) throw bad('ZIP expands beyond the 500 MB safety limit'); if (!entry.isDirectory) { const dest = path.resolve(source, n); if (!dest.startsWith(source + path.sep)) throw bad('ZIP contains an unsafe path'); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, entry.getData(), { mode: 0o640 }); } }
    const pkgPath = path.join(source, 'package.json'); let pkg = null; try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch {}
    const detected = E.detectConfig(pkg, entries.map(e => e.entryName)); const name = String(req.get('x-project-name') || req.body?.name || 'Uploaded project').trim().slice(0, 40) || 'Uploaded project';
    const project = { id, userId: req.user.id, name, slug: `${slugify(name)}-${id.slice(0, 6)}`, kind: detected.kind, sourceDir: source, framework: detected.framework, installCmd: detected.installCmd, buildCmd: detected.buildCmd, startCmd: detected.startCmd, outputDir: detected.outputDir, exposeWeb: !!detected.exposeWeb, env: [], status: 'queued', desired: 'running', createdAt: now() };
    db.projects.push(project); save(); E.enqueueDeploy(project); audit(req.user.id, 'project.uploaded', { projectId: id, files: entries.length, bytes: req.body.length }); emitWebhook(req.user.id, 'hosting.deployment.started', { projectId: id }); res.status(201).json(projectView(project));
  } catch (e) { fs.rmSync(path.join(E.WORK, id), { recursive: true, force: true }); throw e; }
});
app.get('/v1/webhooks', apiAuth, requireScope('webhooks:write'), (req, res) => res.json(db.webhooks.filter(x => x.userId === req.user.id).map(x => ({ id: x.id, url: x.url, events: x.events, active: x.active !== false, createdAt: x.createdAt }))));
app.post('/v1/webhooks', apiAuth, requireScope('webhooks:write'), (req, res) => { let url; try { url = new URL(String(req.body.url || '')); } catch { throw bad('Webhook URL must be valid'); } if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') throw bad('Production webhooks must use HTTPS'); const events = Array.isArray(req.body.events) ? req.body.events.map(String).filter(x => /^([a-z]+\.)+[a-z]+$/.test(x)).slice(0, 30) : []; if (!events.length) throw bad('At least one webhook event is required'); const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`, row = { id: uid(), userId: req.user.id, url: url.toString(), events, active: true, secretEnc: E.encrypt(secret), createdAt: now() }; db.webhooks.push(row); audit(req.user.id, 'webhook.created', { webhookId: row.id }); res.status(201).json({ id: row.id, url: row.url, events: row.events, secret }); });
app.delete('/v1/webhooks/:id', apiAuth, requireScope('webhooks:write'), (req, res) => { const w = db.webhooks.find(x => x.id === req.params.id && x.userId === req.user.id); if (!w) throw new HttpError(404, 'Webhook not found'); w.active = false; save(); res.json({ ok: true }); });
app.get('/v1/domains', apiAuth, requireScope('domains:read'), (req, res) => res.json(db.domains.filter(x => x.userId === req.user.id).map(domainView)));
app.get('/v1/domains/search', apiAuth, requireScope('domains:read'), async (req, res) => res.json(await registrarSearch(cleanDomain(req.query.domain || req.query.q))));
app.post('/v1/domains/purchase', apiAuth, requireScope('domains:write'), async (req, res) => res.status(201).json(await startDomainPurchase(req.user, req.body || {})));
app.post('/v1/domains/:id/connect', apiAuth, requireScope('domains:write'), async (req, res) => res.json(await connectDomain(req.user, req.params.id, String(req.body.projectId || ''))));
app.get('/v1/usage', apiAuth, requireScope('account:read'), (req, res) => res.json({ requests: db.requestLogs.filter(x => x.userId === req.user.id).slice(-1000), audit: db.auditLogs.filter(x => x.userId === req.user.id).slice(-1000) }));
app.post('/v1/devices', apiAuth, requireScope('account:read'), (req, res) => { const token = String(req.body.token || '').trim(); if (!token || token.length > 512) throw bad('A valid push token is required'); let d = db.pushDevices.find(x => x.userId === req.user.id && x.token === token); if (!d) { d = { id: uid(), userId: req.user.id, token, platform: String(req.body.platform || 'android').slice(0, 30), createdAt: now(), updatedAt: now() }; db.pushDevices.push(d); } else d.updatedAt = now(); save(); res.status(201).json({ ok: true, deviceId: d.id, remoteDeliveryConfigured: !!process.env.EXPO_ACCESS_TOKEN }); });
app.delete('/v1/devices/:id', apiAuth, requireScope('account:read'), (req, res) => { db.pushDevices = db.pushDevices.filter(x => !(x.id === req.params.id && x.userId === req.user.id)); save(); res.json({ ok: true }); });
app.post('/v1/mobile/devices', auth, (req, res) => { const token = String(req.body.token || '').trim(); if (!token || token.length > 512) throw bad('A valid push token is required'); let d = db.pushDevices.find(x => x.userId === req.user.id && x.token === token); if (!d) { d = { id: uid(), userId: req.user.id, token, platform: String(req.body.platform || 'android').slice(0, 30), createdAt: now(), updatedAt: now() }; db.pushDevices.push(d); } else d.updatedAt = now(); save(); res.status(201).json({ ok: true, deviceId: d.id, remoteDeliveryConfigured: !!process.env.EXPO_ACCESS_TOKEN }); });

/* ---------- frontend + errors ---------- */
app.get('/admin', (req, res) => res.redirect('/#/admin')); // short address for the admin panel
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, res) => res.status(404).send('Not found'));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return;
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error('ERROR', req.method, req.path, err && err.message);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

/* ---------- start ---------- */
(async () => {
  try { await init(); } catch (e) { console.error('Could not connect to the database:', e.message); process.exit(1); }
  console.log('Database: ' + (process.env.MONGODB_URI ? 'MongoDB' : 'local JSON file (NOT persistent on Render free - set MONGODB_URI)'));
  console.log('Mail: ' + mailMode + ' | email verification: ' + (requireVerify() ? 'REQUIRED' : 'off') + ' | GitHub OAuth: ' + (GH_ID && GH_SECRET ? 'configured' : 'NOT configured') + ' | static storage: ' + E.storeMode());
  if (ADMIN_ENV) console.log('Admin password: set via ADMIN_PASSWORD'); else console.warn('ADMIN PASSWORD (temporary, changes on every restart): ' + ADMIN_PASSWORD + '  <- set ADMIN_PASSWORD to choose your own');
  const server = app.listen(PORT, () => { console.log('ADEZ NEXUS HOST v2 listening on ' + PORT); E.boot(); autoDeployRepositories().catch(e => console.error('initial auto deploy check failed:', e.message)); });
  setInterval(E.enforce, 60000).unref();
  setInterval(() => autoDeployRepositories().catch(e => console.error('auto deploy monitor failed:', e.message)), AUTO_DEPLOY_INTERVAL_MS).unref();
  console.log('Auto redeploy: GitHub branch polling every ' + Math.round(AUTO_DEPLOY_INTERVAL_MS / 1000) + 's (max ' + AUTO_DEPLOY_MAX_CHECKS + ' projects/check)');
  // Keep-alive: Render free sleeps after ~15 min without inbound traffic. A request to our own
  // public URL goes through Render's router, so it counts as traffic. Set KEEP_ALIVE=0 to disable.
  const KEEP_URL = (process.env.RENDER_EXTERNAL_URL || process.env.BASE_URL || '').replace(/\/+$/, '');
  if (KEEP_URL && process.env.KEEP_ALIVE !== '0') {
    setInterval(() => { fetch(KEEP_URL + '/api/health').catch(() => {}); }, 10 * 60 * 1000).unref();
    console.log('Keep-alive: pinging ' + KEEP_URL + '/api/health every 10 min');
  }
  const bye = async () => { server.close(); await close(); process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
})();
