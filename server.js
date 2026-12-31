const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 6789;
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DELAY_BETWEEN_MESSAGES_MS = 300;
const APP_USER = String(process.env.APP_USER || '').trim();
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const COOKIE_NAME = 'xeda_ads_session';

if (process.env.NODE_ENV === 'production' && (!APP_USER || !APP_PASSWORD)) {
  console.error('APP_USER and APP_PASSWORD are required when NODE_ENV=production.');
  process.exit(1);
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- persistence ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

let config = readJson(CONFIG_FILE, {
  token: '', phoneNumberId: '', wabaId: '', apiVersion: 'v23.0', defaultCountryCode: '91',
});
applyEnvConfig();
writeJson(CONFIG_FILE, config);

function applyEnvConfig() {
  const fromEnv = {
    token: process.env.WHATSAPP_TOKEN,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
    wabaId: process.env.WHATSAPP_WABA_ID,
    apiVersion: process.env.WHATSAPP_API_VERSION,
    defaultCountryCode: process.env.DEFAULT_COUNTRY_CODE,
  };
  for (const [key, value] of Object.entries(fromEnv)) {
    if (value && String(value).trim()) config[key] = String(value).trim();
  }
  if (config.defaultCountryCode) config.defaultCountryCode = String(config.defaultCountryCode).replace(/\D/g, '');
}

// Draft = what's currently loaded in the UI (photo + contacts). Campaign = the running/last broadcast.
let state = readJson(STATE_FILE, { photo: null, contacts: null, campaign: null });
// Never auto-resume after a restart; the user has to press Resume.
if (state.campaign && ['running', 'waiting'].includes(state.campaign.status)) {
  state.campaign.status = 'paused';
  state.campaign.log.unshift(logLine('Server restarted, so the campaign was paused. Press Resume to continue.'));
}
function saveState() { writeJson(STATE_FILE, state); }

function logLine(msg) { return { at: new Date().toISOString(), msg }; }

// ---------- Graph API ----------
const GRAPH_BASE = process.env.GRAPH_BASE || 'https://graph.facebook.com';
function graphUrl(p) { return `${GRAPH_BASE}/${config.apiVersion}/${p}`; }

async function graph(p, opts = {}) {
  if (!config.token) throw apiError('Access token is not set (Settings).');
  const res = await fetch(graphUrl(p), {
    ...opts,
    headers: { Authorization: `Bearer ${config.token}`, ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const e = body.error || {};
    const detail = e.error_data?.details ? ` (${e.error_data.details})` : '';
    throw apiError(`${e.message || res.statusText}${detail}`, e.code);
  }
  return body;
}
function apiError(message, code) { const err = new Error(message); err.code = code; return err; }

async function ensureMediaId() {
  const photo = state.photo;
  if (!photo) return null;
  // Media IDs last 30 days; re-upload after 25 or when the sending number changes.
  const fresh = photo.mediaId && photo.mediaPhoneId === config.phoneNumberId &&
    Date.now() - photo.mediaUploadedAt < 25 * 24 * 3600 * 1000;
  if (fresh) return photo.mediaId;

  const buf = fs.readFileSync(path.join(UPLOAD_DIR, photo.file));
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', photo.mime);
  form.append('file', new Blob([buf], { type: photo.mime }), photo.originalName);
  const out = await graph(`${config.phoneNumberId}/media`, { method: 'POST', body: form });
  Object.assign(photo, { mediaId: out.id, mediaPhoneId: config.phoneNumberId, mediaUploadedAt: Date.now() });
  saveState();
  return out.id;
}

function buildParams(list) {
  // list: [{ key: '1' | 'name', value }]
  const allNumeric = list.every(p => /^\d+$/.test(p.key));
  const sorted = allNumeric ? [...list].sort((a, b) => a.key - b.key) : list;
  return sorted.map(p => (allNumeric
    ? { type: 'text', text: p.value }
    : { type: 'text', parameter_name: p.key, text: p.value }));
}

async function buildTemplatePayload(msg) {
  const components = [];
  if (msg.headerFormat === 'IMAGE') {
    const mediaId = await ensureMediaId();
    if (!mediaId) throw apiError('This template needs a header image. Upload a photo first.');
    components.push({ type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] });
  } else if (msg.headerFormat === 'TEXT' && msg.headerParams?.length) {
    components.push({ type: 'header', parameters: buildParams(msg.headerParams) });
  }
  if (msg.bodyParams?.length) {
    components.push({ type: 'body', parameters: buildParams(msg.bodyParams) });
  }
  return {
    name: msg.templateName,
    language: { code: msg.language },
    ...(components.length ? { components } : {}),
  };
}

async function sendTemplate(to, template) {
  const out = await graph(`${config.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template }),
  });
  return out.messages?.[0]?.id;
}

// ---------- contacts ----------
function normalizePhone(raw) {
  let s = String(raw ?? '').trim().replace(/[,;.]+$/, '');
  if (!s) return null;
  // Anything besides digits and normal separators (e.g. "98?765") means the number is unreadable.
  if (!/^\+?[\d\s\-().]+$/.test(s)) return null;
  let digits = s.replace(/\D/g, '');
  const hasCountryCode = s.startsWith('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (!hasCountryCode && digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (!hasCountryCode) {
    // Without a country code, only a full 10-digit local number (or one already carrying a code) is trustworthy.
    if (digits.length === 10 && config.defaultCountryCode) digits = config.defaultCountryCode + digits;
    else if (digits.length < 11) return null;
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function parseContacts(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' })
    .map(r => r.map(c => (typeof c === 'number' ? String(Math.round(c)) : String(c).trim())));
  if (!rows.length) return { valid: [], invalid: [], duplicates: 0, column: null };

  const header = rows[0];
  let col = header.findIndex(h => /phone|mobile|number|whatsapp|contact|cell/i.test(h));
  let dataRows = rows.slice(1);
  if (col === -1) {
    // No recognizable header: pick the column where most values look like phone numbers.
    const width = Math.max(...rows.map(r => r.length));
    let best = -1;
    for (let c = 0; c < width; c++) {
      const hits = rows.filter(r => normalizePhone(r[c])).length;
      if (hits > best) { best = hits; col = c; }
    }
    // If the first row itself is a number, there is no header row.
    if (normalizePhone(rows[0][col])) dataRows = rows;
  }

  const seen = new Set();
  const valid = [], invalid = [];
  let duplicates = 0;
  for (const r of dataRows) {
    const raw = r[col];
    if (!raw) continue;
    const phone = normalizePhone(raw);
    if (!phone) { invalid.push(raw); continue; }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone);
    valid.push(phone);
  }
  return { valid, invalid, duplicates, column: header[col] || `Column ${col + 1}` };
}

// ---------- campaign engine ----------
let timer = null;
let testTimer = null;
let loopActive = false;

function campaignSummary(c) {
  if (!c) return null;
  const counts = { pending: 0, sent: 0, failed: 0 };
  c.contacts.forEach(x => counts[x.status]++);
  const { contacts, ...rest } = c;
  return {
    ...rest,
    total: contacts.length,
    counts,
    failures: contacts.filter(x => x.status === 'failed').slice(0, 200),
    log: c.log.slice(0, 100),
  };
}

// These usually mean every following message will fail too, so stop and let the user fix it.
const FATAL_CODES = new Set([190, 10, 200, 131031, 131048, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010]);

// setTimeout cannot wait longer than ~24.8 days, so a far schedule is re-armed in chunks.
const MAX_TIMEOUT_MS = 2147483647;
const BLOCKING_STATUSES = ['running', 'waiting', 'paused', 'scheduled', 'missed'];

function clearTimer() {
  if (timer) { clearTimeout(timer); timer = null; }
}

function scheduleNextBatch() {
  const c = state.campaign;
  c.status = 'waiting';
  c.nextBatchAt = Date.now() + c.intervalMin * 60 * 1000;
  c.log.unshift(logLine(`Batch ${c.batchNo} done. Next batch at ${new Date(c.nextBatchAt).toLocaleTimeString()}.`));
  saveState();
  clearTimer();
  timer = setTimeout(runLoop, Math.max(0, c.nextBatchAt - Date.now()));
}

function armSchedule() {
  const c = state.campaign;
  if (!c || c.status !== 'scheduled' || !(c.scheduledAt > Date.now())) return;
  clearTimer();
  const delay = c.scheduledAt - Date.now();
  timer = setTimeout(() => {
    timer = null;
    const current = state.campaign;
    if (!current || current.status !== 'scheduled') return;
    if (current.scheduledAt - Date.now() > 1500) armSchedule();
    else fireSchedule();
  }, Math.min(delay, MAX_TIMEOUT_MS));
}

async function fireSchedule() {
  const c = state.campaign;
  if (!c || c.status !== 'scheduled') return;
  if (c.scheduledAt - Date.now() > 1500) { armSchedule(); return; }
  let template = c.template;
  try {
    if (c.message) template = await buildTemplatePayload(c.message);
  } catch (err) {
    if (state.campaign !== c || c.status !== 'scheduled') return;
    c.status = 'paused';
    c.log.unshift(logLine(`Auto-paused: ${err.message}`));
    saveState();
    return;
  }
  if (state.campaign !== c || c.status !== 'scheduled') return;
  c.template = template;
  c.status = 'running';
  c.log.unshift(logLine('Scheduled time reached. Broadcast started.'));
  saveState();
  runLoop();
}

function recoverSchedule() {
  const c = state.campaign;
  if (!c || c.status !== 'scheduled') return;
  if (c.scheduledAt > Date.now()) { armSchedule(); return; }
  c.status = 'missed';
  c.log.unshift(logLine('The scheduled time passed while the app was closed. Press Send now to start.'));
  saveState();
}

function clearTestTimer() {
  if (testTimer) { clearTimeout(testTimer); testTimer = null; }
}

function testJobSummary(t) {
  if (!t) return null;
  const { message, template, ...rest } = t;
  return { ...rest, log: (t.log || []).slice(0, 20) };
}

function armTest() {
  const t = state.testJob;
  if (!t || t.status !== 'scheduled' || !(t.scheduledAt > Date.now())) return;
  clearTestTimer();
  const delay = t.scheduledAt - Date.now();
  testTimer = setTimeout(() => {
    testTimer = null;
    const current = state.testJob;
    if (!current || current.status !== 'scheduled') return;
    if (current.scheduledAt - Date.now() > 1500) armTest();
    else fireTest();
  }, Math.min(delay, MAX_TIMEOUT_MS));
}

async function fireTest() {
  const t = state.testJob;
  if (!t || t.status !== 'scheduled') return;
  if (t.scheduledAt - Date.now() > 1500) { armTest(); return; }
  try {
    const template = t.message ? await buildTemplatePayload(t.message) : t.template;
    if (state.testJob !== t || t.status !== 'scheduled') return;
    t.template = template;
    t.messageId = await sendTemplate(t.to, template);
    t.status = 'sent';
    t.log.unshift(logLine(`Test sent to ${t.to}.`));
  } catch (err) {
    if (state.testJob !== t || t.status !== 'scheduled') return;
    t.status = 'failed';
    t.error = err.message;
    t.log.unshift(logLine(`Test failed: ${err.message}`));
  }
  saveState();
}

function recoverTest() {
  const t = state.testJob;
  if (!t || t.status !== 'scheduled') return;
  if (t.scheduledAt > Date.now()) { armTest(); return; }
  t.status = 'missed';
  t.log.unshift(logLine('The scheduled test time passed while the app was closed. Press Send test now.'));
  saveState();
}

function assertCampaignSlotFree() {
  if (state.campaign && BLOCKING_STATUSES.includes(state.campaign.status)) {
    throw apiError('A broadcast is already scheduled or in progress. Stop it first.');
  }
  if (!state.contacts?.valid?.length) throw apiError('Upload a contact list first.');
}

function readBatch(body) {
  const batchSize = parseInt(body.batchSize, 10);
  const intervalMin = parseFloat(body.intervalMin);
  if (!(batchSize > 0)) throw apiError('Batch size must be at least 1.');
  if (!(intervalMin >= 0)) throw apiError('Interval must be 0 or more minutes.');
  return { batchSize, intervalMin };
}

function readScheduleTime(value) {
  const scheduledAt = typeof value === 'number' ? value : new Date(value).getTime();
  if (!Number.isFinite(scheduledAt)) throw apiError('Pick a date and time.');
  if (scheduledAt <= Date.now()) throw apiError('Pick a time in the future.');
  return scheduledAt;
}

function createCampaign({ template, message, batchSize, intervalMin, status, scheduledAt, log }) {
  state.campaign = {
    id: Date.now(),
    createdAt: new Date().toISOString(),
    status,
    scheduledAt: scheduledAt || null,
    templateName: message.templateName,
    message,
    template,
    batchSize, intervalMin,
    batchNo: 0, inBatch: 0, nextBatchAt: null,
    contacts: state.contacts.valid.map(phone => ({ phone, status: 'pending' })),
    log: [logLine(log)],
  };
  saveState();
}

async function runLoop() {
  if (loopActive) return;
  loopActive = true;
  timer = null;
  const c = state.campaign;
  try {
    if (c.status === 'waiting' || c.inBatch === 0) {
      c.batchNo++;
      c.inBatch = 0;
      c.log.unshift(logLine(`Batch ${c.batchNo} started.`));
    }
    c.status = 'running';
    c.nextBatchAt = null;
    saveState();

    let consecutiveSameError = 0, lastError = null;
    while (c.status === 'running') {
      const next = c.contacts.find(x => x.status === 'pending');
      if (!next) {
        c.status = 'done';
        c.log.unshift(logLine('Broadcast complete.'));
        break;
      }
      if (c.inBatch >= c.batchSize) {
        c.inBatch = 0;
        scheduleNextBatch();
        break;
      }
      try {
        next.messageId = await sendTemplate(next.phone, c.template);
        next.status = 'sent';
        consecutiveSameError = 0;
      } catch (err) {
        if (err.code === 130429 || err.code === 80007) {
          // Throughput limit: wait and retry the same contact.
          c.log.unshift(logLine('Rate limited by Meta, retrying in 60s.'));
          await new Promise(r => setTimeout(r, 60000));
          continue;
        }
        next.status = 'failed';
        next.error = `${err.code ? `[${err.code}] ` : ''}${err.message}`;
        consecutiveSameError = err.message === lastError ? consecutiveSameError + 1 : 1;
        lastError = err.message;
        if (FATAL_CODES.has(err.code) || consecutiveSameError >= 5) {
          // Give the contact another go after the user fixes the problem.
          next.status = 'pending';
          delete next.error;
          c.status = 'paused';
          c.log.unshift(logLine(`Auto-paused: ${err.code ? `[${err.code}] ` : ''}${err.message}`));
          break;
        }
      }
      next.at = new Date().toISOString();
      c.inBatch++;
      saveState();
      await new Promise(r => setTimeout(r, DELAY_BETWEEN_MESSAGES_MS));
    }
  } catch (err) {
    c.status = 'paused';
    c.log.unshift(logLine(`Auto-paused: ${err.message}`));
  } finally {
    saveState();
    loopActive = false;
  }
}

// ---------- HTTP ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err =>
  res.status(400).json({ error: err.message, code: err.code }));

const sessions = new Map();
const loginFails = new Map();

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i === -1) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function cookieSecure(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function setSessionCookie(req, res, sid) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(sid)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (cookieSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (cookieSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function currentSession(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session || session.expires < Date.now()) {
    if (sid) sessions.delete(sid);
    return null;
  }
  return session;
}

function secretsMatch(input, expected) {
  const a = Buffer.from(String(input || ''));
  const b = Buffer.from(String(expected || ''));
  if (a.length !== b.length) {
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function loginMatches(user, password) {
  const userOk = !APP_USER || secretsMatch(String(user || '').trim().toLowerCase(), APP_USER.toLowerCase());
  const passOk = secretsMatch(password, APP_PASSWORD);
  return userOk && passOk;
}

function loginBlocked(ip) {
  const row = loginFails.get(ip);
  if (!row) return false;
  if (row.until && row.until > Date.now()) return true;
  if (row.until && row.until <= Date.now()) loginFails.delete(ip);
  return false;
}

function noteLoginFail(ip) {
  const row = loginFails.get(ip) || { n: 0, until: 0 };
  row.n += 1;
  if (row.n >= 8) row.until = Date.now() + 15 * 60 * 1000;
  loginFails.set(ip, row);
}

app.get('/api/health', (req, res) => {
  const c = state.campaign;
  res.json({
    ok: true,
    status: c?.status || 'idle',
    scheduledAt: c?.status === 'scheduled' ? c.scheduledAt : null,
  });
});

app.get('/api/session', (req, res) => {
  res.json({
    authRequired: !!APP_PASSWORD,
    userRequired: !!APP_USER,
    authenticated: !APP_PASSWORD || !!currentSession(req),
  });
});

app.post('/api/login', (req, res) => {
  if (!APP_PASSWORD) return res.json({ ok: true, authRequired: false });
  const ip = req.ip || 'unknown';
  if (loginBlocked(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  if (!loginMatches(req.body?.user, req.body?.password)) {
    noteLoginFail(ip);
    return res.status(401).json({ error: APP_USER ? 'Wrong ID or password.' : 'Wrong password.' });
  }
  loginFails.delete(ip);
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { expires: Date.now() + SESSION_TTL_MS });
  setSessionCookie(req, res, sid);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (sid) sessions.delete(sid);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.use((req, res, next) => {
  if (!APP_PASSWORD) return next();
  if (req.path === '/api/health' || req.path === '/api/session' || req.path === '/api/login' || req.path === '/api/logout') return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
    if (!currentSession(req)) return res.status(401).json({ error: 'Sign in required.' });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (req, res) => {
  res.json({ ...config, token: config.token ? '••••' + config.token.slice(-6) : '', hasToken: !!config.token });
});

app.post('/api/config', (req, res) => {
  const { token, phoneNumberId, wabaId, apiVersion, defaultCountryCode } = req.body;
  if (token && !token.startsWith('••••')) config.token = token.trim();
  Object.assign(config, {
    phoneNumberId: (phoneNumberId || '').trim(),
    wabaId: (wabaId || '').trim(),
    apiVersion: (apiVersion || 'v23.0').trim(),
    defaultCountryCode: (defaultCountryCode || '').replace(/\D/g, ''),
  });
  writeJson(CONFIG_FILE, config);
  res.json({ ok: true });
});

app.get('/api/check', wrap(async (req, res) => {
  const info = await graph(`${config.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier`);
  res.json(info);
}));

app.get('/api/templates', wrap(async (req, res) => {
  if (!config.wabaId) throw apiError('WhatsApp Business Account ID is not set (Settings).');
  const out = await graph(`${config.wabaId}/message_templates?status=APPROVED&limit=200&fields=name,language,status,category,components,parameter_format`);
  res.json(out.data || []);
}));

app.get('/api/draft', (req, res) => {
  res.json({
    photo: state.photo && { originalName: state.photo.originalName, url: `/uploads/${state.photo.file}` },
    contacts: state.contacts && { ...state.contacts, valid: undefined, count: state.contacts.valid.length, sample: state.contacts.valid.slice(0, 5) },
  });
});
app.use('/uploads', express.static(UPLOAD_DIR));

app.post('/api/photo', upload.single('photo'), (req, res) => {
  const f = req.file;
  if (!f) return res.status(400).json({ error: 'No file' });
  if (!['image/jpeg', 'image/png'].includes(f.mimetype)) return res.status(400).json({ error: 'WhatsApp only accepts JPG or PNG images.' });
  if (f.size > 5 * 1024 * 1024) return res.status(400).json({ error: 'Image must be under 5 MB.' });
  const file = `photo-${Date.now()}${f.mimetype === 'image/png' ? '.png' : '.jpg'}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), f.buffer);
  if (state.photo) fs.rmSync(path.join(UPLOAD_DIR, state.photo.file), { force: true });
  state.photo = { file, originalName: f.originalname, mime: f.mimetype };
  saveState();
  res.json({ originalName: f.originalname, url: `/uploads/${file}` });
});

app.post('/api/contacts', upload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw apiError('No file');
  const parsed = parseContacts(req.file.buffer);
  if (!parsed.valid.length) throw apiError('No valid phone numbers found in the file.');
  state.contacts = { fileName: req.file.originalname, ...parsed, invalid: parsed.invalid.slice(0, 50), invalidCount: parsed.invalid.length };
  saveState();
  res.json({ fileName: req.file.originalname, column: parsed.column, count: parsed.valid.length, invalidCount: parsed.invalid.length, invalid: parsed.invalid.slice(0, 50), duplicates: parsed.duplicates, sample: parsed.valid.slice(0, 5) });
}));

app.post('/api/test', wrap(async (req, res) => {
  const to = normalizePhone(req.body.to);
  if (!to) throw apiError('Invalid test number.');
  const template = await buildTemplatePayload(req.body.message);
  const id = await sendTemplate(to, template);
  res.json({ ok: true, to, messageId: id });
}));

app.get('/api/test-job', (req, res) => res.json(testJobSummary(state.testJob)));

app.post('/api/test/schedule', wrap(async (req, res) => {
  const to = normalizePhone(req.body.to);
  if (!to) throw apiError('Invalid test number.');
  const scheduledAt = readScheduleTime(req.body.scheduledAt);
  const message = req.body.message;
  const template = await buildTemplatePayload(message);
  clearTestTimer();
  state.testJob = {
    id: Date.now(),
    status: 'scheduled',
    to,
    scheduledAt,
    templateName: message.templateName,
    message,
    template,
    log: [logLine(`Test scheduled for ${new Date(scheduledAt).toLocaleString()} to ${to}.`)],
  };
  saveState();
  armTest();
  res.json(testJobSummary(state.testJob));
}));

app.post('/api/test/cancel', (req, res) => {
  const t = state.testJob;
  if (t && (t.status === 'scheduled' || t.status === 'missed')) {
    clearTestTimer();
    t.status = 'cancelled';
    t.log.unshift(logLine('Scheduled test cancelled.'));
    saveState();
  }
  res.json(testJobSummary(state.testJob));
});

app.post('/api/test/send-now', wrap(async (req, res) => {
  const t = state.testJob;
  if (!t || t.status !== 'missed') throw apiError('No missed test is waiting.');
  clearTestTimer();
  const template = t.message ? await buildTemplatePayload(t.message) : t.template;
  if (state.testJob !== t || t.status !== 'missed') return res.json(testJobSummary(state.testJob));
  t.messageId = await sendTemplate(t.to, template);
  t.status = 'sent';
  t.log.unshift(logLine(`Test sent to ${t.to}.`));
  saveState();
  res.json(testJobSummary(t));
}));

app.get('/api/campaign', (req, res) => res.json(campaignSummary(state.campaign)));

app.post('/api/campaign/start', wrap(async (req, res) => {
  assertCampaignSlotFree();
  const { batchSize, intervalMin } = readBatch(req.body);
  const message = req.body.message;
  const template = await buildTemplatePayload(message); // also uploads the photo once
  createCampaign({
    template, message, batchSize, intervalMin, status: 'running',
    log: `Broadcast started: ${state.contacts.valid.length} contacts, ${batchSize} every ${intervalMin} min.`,
  });
  runLoop();
  res.json({ ok: true });
}));

app.post('/api/campaign/schedule', wrap(async (req, res) => {
  assertCampaignSlotFree();
  const { batchSize, intervalMin } = readBatch(req.body);
  const scheduledAt = readScheduleTime(req.body.scheduledAt);
  const message = req.body.message;
  const template = await buildTemplatePayload(message);
  const when = new Date(scheduledAt).toLocaleString();
  createCampaign({
    template, message, batchSize, intervalMin, status: 'scheduled', scheduledAt,
    log: `Scheduled for ${when}: ${state.contacts.valid.length} contacts, ${batchSize} every ${intervalMin} min.`,
  });
  armSchedule();
  res.json(campaignSummary(state.campaign));
}));

app.post('/api/campaign/send-now', wrap(async (req, res) => {
  const c = state.campaign;
  if (!c || c.status !== 'missed') throw apiError('Nothing is waiting to send.');
  clearTimer();
  if (c.message) c.template = await buildTemplatePayload(c.message);
  if (state.campaign !== c || c.status !== 'missed') return res.json(campaignSummary(state.campaign));
  c.status = 'running';
  c.log.unshift(logLine('Send now.'));
  saveState();
  runLoop();
  res.json(campaignSummary(c));
}));

app.post('/api/campaign/pause', (req, res) => {
  const c = state.campaign;
  if (c && ['running', 'waiting'].includes(c.status)) {
    clearTimer();
    c.status = 'paused';
    c.log.unshift(logLine('Paused.'));
    saveState();
  }
  res.json(campaignSummary(c));
});

app.post('/api/campaign/resume', (req, res) => {
  const c = state.campaign;
  if (c && c.status === 'paused') {
    c.log.unshift(logLine('Resumed.'));
    if (loopActive) {
      // Paused moments ago and the current send hasn't finished; the loop just keeps going.
      c.status = 'running';
    } else if (c.nextBatchAt && c.nextBatchAt > Date.now()) {
      c.status = 'waiting';
      clearTimer();
      timer = setTimeout(runLoop, c.nextBatchAt - Date.now());
      saveState();
    } else {
      c.status = 'running';
      runLoop();
    }
  }
  res.json(campaignSummary(c));
});

app.post('/api/campaign/send-next-now', (req, res) => {
  const c = state.campaign;
  if (c && c.status === 'waiting') {
    clearTimer();
    runLoop();
  }
  res.json(campaignSummary(c));
});

app.post('/api/campaign/stop', (req, res) => {
  const c = state.campaign;
  if (c && BLOCKING_STATUSES.includes(c.status)) {
    clearTimer();
    const wasSchedule = c.status === 'scheduled' || c.status === 'missed';
    c.status = 'stopped';
    c.nextBatchAt = null;
    c.log.unshift(logLine(wasSchedule ? 'Schedule cancelled.' : 'Stopped.'));
    saveState();
  }
  res.json(campaignSummary(c));
});

app.post('/api/campaign/retry-failed', (req, res) => {
  const c = state.campaign;
  if (c && ['done', 'stopped', 'paused'].includes(c.status)) {
    let n = 0;
    c.contacts.forEach(x => { if (x.status === 'failed') { x.status = 'pending'; delete x.error; n++; } });
    if (n) {
      c.status = 'paused';
      c.log.unshift(logLine(`${n} failed contacts queued again. Press Resume to send.`));
      saveState();
    }
  }
  res.json(campaignSummary(state.campaign));
});

app.get('/api/campaign/export.csv', (req, res) => {
  const c = state.campaign;
  if (!c) return res.status(404).send('No campaign');
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['phone,status,time,message_id,error', ...c.contacts.map(x =>
    [x.phone, x.status, x.at, x.messageId, x.error].map(esc).join(','))];
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="broadcast-${c.id}.csv"`);
  res.send(lines.join('\n'));
});

recoverSchedule();
recoverTest();

app.listen(PORT, HOST, () => {
  console.log(`WhatsApp Broadcaster running at http://${HOST}:${PORT}`);
});
