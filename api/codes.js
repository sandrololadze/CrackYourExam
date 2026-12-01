// Toegangscodes en beheerderslogin. Geheimen staan alleen in Vercel:
//   ADMIN_PASSWORD      wachtwoord van de beheerder (minstens 12 tekens)
//   JSONBIN_ACCESS_KEY  sleutel van JSONBin (lezen en bijwerken)
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

const BIN_URL = `https://api.jsonbin.io/v3/b/${process.env.JSONBIN_BIN_ID || '6a1c5bf1ddf5aa59f77c35e0'}`;
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const MAX_ADMIN_FAILURES = 10;
const MAX_CODE_FAILURES = 100; // ruim: een hele klas deelt vaak één IP-adres
const WINDOW_MS = 10 * 60 * 1000;
const failures = new Map(); // per serverinstantie: een rem, geen waterdichte limiet

const fail = (res, status, reason, message) => res.status(status).json({ error: { reason, message } });

function isSameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === (req.headers['x-forwarded-host'] || req.headers.host);
  } catch {
    return false;
  }
}

const clientIp = req => String(req.headers['x-real-ip'] || 'onbekend');

function isBlocked(key, max) {
  const f = failures.get(key);
  if (!f) return false;
  if (Date.now() - f.start > WINDOW_MS) { failures.delete(key); return false; }
  return f.count >= max;
}

function registerFailure(key) {
  const f = failures.get(key);
  if (f && Date.now() - f.start <= WINDOW_MS) f.count++;
  else failures.set(key, { count: 1, start: Date.now() });
  if (failures.size > 5000) failures.delete(failures.keys().next().value);
}

const hash = s => createHash('sha256').update(s).digest();

function isAdmin(password) {
  const expected = process.env.ADMIN_PASSWORD || '';
  return expected.length >= 12 && typeof password === 'string' && timingSafeEqual(hash(password), hash(expected));
}

async function readCodes() {
  const r = await fetch(BIN_URL + '/latest', { headers: { 'X-Access-Key': process.env.JSONBIN_ACCESS_KEY } });
  if (!r.ok) throw new Error('JSONBin lezen: ' + r.status);
  const { record } = await r.json();
  // Nooit doorgaan met een onverwachte lijst: opslaan zou dan alle codes wissen.
  if (!Array.isArray(record)) throw new Error('JSONBin: onverwachte inhoud');
  return record;
}

async function writeCodes(codes) {
  const r = await fetch(BIN_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Access-Key': process.env.JSONBIN_ACCESS_KEY },
    body: JSON.stringify(codes)
  });
  if (!r.ok) throw new Error('JSONBin opslaan: ' + r.status);
}

async function unlock(req, res, key) {
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 60) : '';
  if (!code || !name) return fail(res, 400, 'missing', 'Vul je naam en code in.');

  const codes = await readCodes();
  const match = codes.find(c => c.code === code && !c.used);
  if (!match) {
    registerFailure(key);
    return codes.some(c => c.code === code)
      ? fail(res, 409, 'used', 'Deze code is al gebruikt door iemand anders.')
      : fail(res, 403, 'invalid', 'Ongeldige code. Probeer opnieuw.');
  }
  match.used = true;
  match.usedBy = name;
  match.usedAt = new Date().toLocaleString('nl-BE', { timeZone: 'Europe/Brussels' });
  await writeCodes(codes);
  return res.status(200).json({ ok: true });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return fail(res, 405, 'method', 'Method not allowed');
  if (!isSameOrigin(req)) return fail(res, 403, 'origin', 'Niet toegestaan.');
  if (!process.env.JSONBIN_ACCESS_KEY) return fail(res, 500, 'config', 'De toegangscodes zijn niet verbonden op de server.');

  const isUnlock = req.body?.action === 'unlock';
  const key = (isUnlock ? 'code:' : 'admin:') + clientIp(req);
  if (isBlocked(key, isUnlock ? MAX_CODE_FAILURES : MAX_ADMIN_FAILURES)) return fail(res, 429, 'blocked', 'Te veel pogingen. Probeer over 10 minuten opnieuw.');

  try {
    req.body = req.body && typeof req.body === 'object' ? req.body : {};
    const { action, password } = req.body;
    if (isUnlock) return await unlock(req, res, key);

    if (!isAdmin(password)) {
      registerFailure(key);
      return fail(res, 401, 'password', 'Fout wachtwoord.');
    }
    const codes = await readCodes();
    if (action === 'list') return res.status(200).json({ codes });
    if (action === 'generate') {
      const code = Array.from({ length: 8 }, () => CHARS[randomInt(CHARS.length)]).join('');
      codes.push({ code, used: false });
    } else if (action === 'delete') {
      const i = codes.findIndex(c => c.code === req.body.code);
      if (i < 0) return fail(res, 404, 'missing', 'Deze code bestaat niet meer.');
      codes.splice(i, 1);
    } else {
      return fail(res, 400, 'action', 'Onbekende actie.');
    }
    await writeCodes(codes);
    return res.status(200).json({ codes });
  } catch (err) {
    console.error('codes', err);
    return fail(res, 502, 'server', 'Er ging iets mis. Probeer het later opnieuw.');
  }
}
