import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { db, get, set, saveTokens, readTokens, userId, enterUser, findOrCreateUser, createSession, sessionUser, deleteSession, isPostgres, all, one, run, ready } from './store.js';
import { configured, redirectUri, exchange, gmail, sync, findHdfcCardStatement, hdfcStatementPassword } from './gmail.js';
import { categoryIcons } from './categories.js';
import { deleteTransaction, featureRequest, listTransactions } from './features.js';
import { addManualTransaction } from './manual.js';
import { createPeoplePdf } from './people-pdf.js';
import { uploadStatement, previewStatement, commitStatement, discardStatement, MAX_FILE_BYTES } from './statements.js';

const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535.');
const origin = (process.env.APP_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, '');
const csrf = randomBytes(32).toString('hex');
const pending = new Map();
let syncing = false;
const cookie = (req, name) => req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`))?.slice(name.length + 1) || '';
// Keep the login in the current browser session so a shared browser does not
// silently reopen the previous user's financial workspace days later.
const sessionCookie = token => `session=${token}; HttpOnly; SameSite=Lax; Path=/`;
async function requireSession(req) {
  const id = await sessionUser(cookie(req, 'session'));
  if (!id) { const error = new Error('Sign in with Google to continue.'); error.status = 401; throw error; }
  return id;
}
function json(res, value, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }
function redirect(res, location) { res.writeHead(302, { Location: location }); res.end(); }
async function requireConnected() { if (!await get('tokens')) throw new Error('Gmail is disconnected. Reconnect to view your data.'); }
async function body(req, limit = 450000) {
  const chunks = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > limit) throw new Error('Request too large.'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
export async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  // Loopback binding, host validation and same-origin mutations protect the local service.
  if (!process.env.VERCEL && req.headers.host !== `localhost:${port}`) return json(res, { error: 'Invalid host.' }, 403);
  const url = new URL(req.url, origin);
  try {
    await ready;
    const authenticatedUser = sessionUser(cookie(req, 'session'));
    const publicPath = ['/', '/privacy-policy', '/terms-of-service', '/app.js', '/api.js', '/statements.js', '/features.js', '/sneezy.js', '/splits.js', '/settlements.js', '/styles.css', '/transaction-delete.js', '/analytics.js'].includes(url.pathname);
    const publicRoute = publicPath || url.pathname === '/auth/connect' || url.pathname === '/auth/callback' || (url.pathname === '/api/status' && req.method === 'GET');
    const activeUser = await authenticatedUser;
    if (!publicRoute) {
      if (!activeUser) await requireSession(req);
      enterUser(activeUser);
    }
    else if (activeUser) enterUser(activeUser);
    if (req.method !== 'GET') {
      const forwardedHost = req.headers['x-forwarded-host'] || req.headers.host;
      const forwardedProtocol = req.headers['x-forwarded-proto'] || (process.env.VERCEL ? 'https' : 'http');
      const requestOrigin = forwardedHost ? `${forwardedProtocol}://${forwardedHost}`.replace(/\/+$/, '') : '';
      const allowedOrigins = new Set([origin]);
      if (process.env.VERCEL && requestOrigin) allowedOrigins.add(requestOrigin);
      if (!allowedOrigins.has(req.headers.origin)) return json(res, { code: 'INVALID_ORIGIN', error: `Open the app at ${requestOrigin || origin} to save changes.` }, 403);
      if (req.headers['x-csrf-token'] !== csrf) return json(res, { code: 'CSRF_EXPIRED', error: 'The server restarted. Refresh the page and try again.' }, 403);
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      if (activeUser) res.setHeader('Set-Cookie', sessionCookie(cookie(req, 'session')));
      const [tokens, email, lastSync, autoReview] = activeUser
        ? await Promise.all([get('tokens'), get('email'), get('lastSync'), get('autoReview')])
        : ['', '', '', ''];
      return json(res, { authenticated: Boolean(activeUser), csrf, configured: configured(), connected: Boolean(tokens), email, lastSync,
        syncing: Boolean(activeUser && syncing), autoReview: activeUser ? autoReview !== 'false' : true });
    }
    if (url.pathname === '/api/statements/upload' && req.method === 'POST') return json(res, await uploadStatement(await body(req, Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4096)));
    if (url.pathname === '/api/statements/preview' && req.method === 'POST') return json(res, await previewStatement(await body(req)));
    if (url.pathname === '/api/statements/commit' && req.method === 'POST') return json(res, await commitStatement(await body(req, 5 * 1024 * 1024)));
    if (url.pathname === '/api/statements/discard' && req.method === 'POST') return json(res, discardStatement((await body(req)).token));
    if (url.pathname.startsWith('/api/cards/') && url.pathname.endsWith('/statement') && req.method === 'POST') {
      await requireConnected();
      const id = decodeURIComponent(url.pathname.slice('/api/cards/'.length, -'/statement'.length));
      const card = (await featureRequest('/api/cards', 'GET')).find(item => item.id === id);
      if (!card) return json(res, { error: 'Card not found.' }, 404);
      if (card.bank.toLowerCase() !== 'hdfc') throw new Error('Automatic email statement import currently supports HDFC cards only.');
      const input = await body(req), statement = await findHdfcCardStatement(card.lastFour, card.variant);
      const candidates = [hdfcStatementPassword(card.cardholderName, card.lastFour)];
      if (input.dobDayMonth) candidates.push(hdfcStatementPassword(card.cardholderName, card.lastFour, input.dobDayMonth));
      let result, passwordError;
      for (const password of candidates) {
        try { result = await uploadStatement({ ...statement, password }); break; }
        catch (error) {
          if (!/password/i.test(error.message)) throw error;
          passwordError = error;
        }
      }
      if (!result) {
        if (!input.dobDayMonth) throw new Error('The PDF did not open with the name-and-card password. Enter your birth day and month as DDMM to try HDFC\'s alternate format.');
        throw passwordError;
      }
      return json(res, { ...result, name: statement.name, bank: 'HDFC', account: card.lastFour });
    }
    if (['/api/profile', '/api/people', '/api/cards', '/api/alert-senders', '/api/settlements'].includes(url.pathname) || url.pathname.startsWith('/api/settlements/') || url.pathname.startsWith('/api/splits/') || url.pathname.startsWith('/api/cards/') || url.pathname.startsWith('/api/alert-senders/')) {
      const result = await featureRequest(url.pathname, req.method, req.method === 'POST' ? await body(req) : {});
      if (result !== undefined) return json(res, result);
    }
    if (url.pathname === '/api/categories' && req.method === 'GET') { return json(res, {
      categories: await all('SELECT name,icon FROM categories WHERE user_id=? ORDER BY name', [userId()]), icons: categoryIcons });
    }
    if (url.pathname === '/api/categories' && req.method === 'POST') {
      const input = await body(req);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 60 || !categoryIcons.includes(input.icon)) throw new Error('Enter a category name (up to 60 characters) and choose an icon.');
      if (await one('SELECT name FROM categories WHERE user_id=? AND name=?', [userId(), name])) throw new Error('That category already exists.');
      await run('INSERT INTO categories(user_id,name,icon) VALUES (?,?,?) ON CONFLICT DO NOTHING', [userId(), name, input.icon]);
      return json(res, { name, icon: input.icon }, 201);
    }
    if (url.pathname === '/api/auto-review' && req.method === 'POST') {
      await requireConnected();
      const input = await body(req);
      if (typeof input.enabled !== 'boolean') throw new Error('Invalid auto-review setting.');
      await set('autoReview', String(input.enabled));
      if (input.enabled) await set('parserVersion', '');
      return json(res, { ok: true });
    }
    if (url.pathname === '/auth/connect' && req.method === 'GET') {
      if (!configured()) return redirect(res, '/?error=Configure%20Google%20credentials%20in%20the%20deployment%20environment%20first.');
      const state = randomBytes(32).toString('hex'), verifier = randomBytes(48).toString('base64url');
      for (const [key, value] of pending) if (value.until < Date.now()) pending.delete(key);
      pending.set(state, { verifier, until: Date.now() + 600000 });
      res.setHeader('Set-Cookie', `oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600`);
      return redirect(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
        scope: 'https://www.googleapis.com/auth/gmail.readonly', access_type: 'offline', prompt: 'select_account consent',
        state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }));
    }
    if (url.pathname === '/auth/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state'), entry = pending.get(state);
      pending.delete(state);
      if (!entry || entry.until < Date.now() || !req.headers.cookie?.split('; ').includes(`oauth_state=${state}`)) throw new Error('Sign-in expired. Please connect again.');
      res.setHeader('Set-Cookie', 'oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0');
      if (url.searchParams.has('error')) throw new Error('Gmail permission was not granted.');
      const tokens = await exchange({ code: url.searchParams.get('code'), grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: entry.verifier });
      const profile = await gmail('profile', tokens.access_token);
      if (!tokens.refresh_token) throw new Error('No offline token was issued. Reconnect and grant access.');
      const id = await findOrCreateUser(profile.emailAddress);
      enterUser(id); await saveTokens(tokens); await set('email', profile.emailAddress);
      res.setHeader('Set-Cookie', [sessionCookie(await createSession(id)), 'oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0']);
      return redirect(res, '/');
    }
    if (url.pathname === '/api/export/people.pdf' && req.method === 'GET') {
      const pdf = await createPeoplePdf(await listTransactions(), await featureRequest('/api/people', 'GET'), await get('profileName') || '');
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="moneymante-people-balances.pdf"' });
      return res.end(pdf);
    }
    if (url.pathname === '/api/transactions' && req.method === 'GET') { return json(res, await listTransactions()); }
    if (url.pathname === '/api/transactions' && req.method === 'POST') { return json(res, await addManualTransaction(await body(req)), 201); }
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      await requireConnected();
      if (syncing) return json(res, { error: 'A sync is already running.' }, 409);
      syncing = true;
      try { return json(res, await sync()); } finally { syncing = false; }
    }
    if (url.pathname === '/api/disconnect' && req.method === 'POST') {
      if (syncing) throw new Error('Wait for the sync to finish.');
      const tokens = await readTokens();
      if (tokens) {
        const response = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token: tokens.refresh_token || tokens.access_token }), signal: AbortSignal.timeout(30000) });
        if (!response.ok && response.status !== 400) throw new Error('Google could not revoke access. Please retry.');
      }
      await run("DELETE FROM settings WHERE user_id=? AND key='tokens'", [userId()]);
      await deleteSession(cookie(req, 'session'));
      res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
      return json(res, { ok: true });
    }
    if (url.pathname === '/auth/logout' && req.method === 'GET') {
      await deleteSession(cookie(req, 'session'));
      res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
      return redirect(res, '/');
    }
    if (url.pathname.startsWith('/api/transactions/') && req.method === 'DELETE') {
      const result = await deleteTransaction(decodeURIComponent(url.pathname.slice('/api/transactions/'.length)));
      return result ? json(res, result) : json(res, { error: 'Transaction not found.' }, 404);
    }
    if (url.pathname.startsWith('/api/transactions/') && req.method === 'PATCH') {
      const id = url.pathname.split('/').pop(), input = await body(req);
      if (input.time !== undefined && (typeof input.time !== 'string' || (input.time && !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(input.time)))) throw new Error('Enter a valid transaction time.');
      if (!['expense', 'income', 'refund', 'transfer', 'repayment', 'ignored'].includes(input.type) ||
          !Number.isSafeInteger(input.amount) || input.amount <= 0 || typeof input.merchant !== 'string' || !input.merchant.trim() || input.merchant.length > 100 ||
          typeof input.category !== 'string' || input.category.length > 60 || !/^\d{4}-\d{2}-\d{2}$/.test(input.date) ||
          !Number.isFinite(Date.parse(input.date)) || new Date(input.date).toISOString().slice(0, 10) !== input.date) throw new Error('Enter a valid date, amount, merchant and type.');
      const existing = await one(`SELECT t.amount, t.time, t.time_source,
        EXISTS(SELECT 1 FROM splits WHERE user_id=? AND transaction_id=?) AS has_split,
        EXISTS(SELECT 1 FROM categories WHERE user_id=? AND name=?) AS category_exists
        FROM transactions t WHERE t.user_id=? AND t.id=?`, [userId(), id, userId(), input.category, userId(), id]);
      if (!existing) return json(res, { error: 'Transaction not found.' }, 404);
      if (existing.has_split && (existing.amount !== input.amount || input.type !== 'expense')) throw new Error('Remove the split before changing its amount or transaction type.');
      if (!existing.category_exists) throw new Error('Choose an existing category or add a new one first.');
      const time = input.time === undefined ? existing.time : input.time;
      const timeSource = input.time === undefined ? existing.time_source : input.time ? 'manual' : '';
      await run('UPDATE transactions SET date=?, merchant=?, amount=?, type=?, category=?, review=0, note=?, time=?, time_source=? WHERE user_id=? AND id=?', [input.date, input.merchant.trim(), input.amount, input.type, input.category, '', time, timeSource, userId(), id]);
      return json(res, { ok: true });
    }
    const files = { '/privacy-policy': ['privacy-policy.html', 'text/html; charset=utf-8'], '/terms-of-service': ['terms-of-service.html', 'text/html; charset=utf-8'], '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/api.js': ['api.js', 'text/javascript'], '/statements.js': ['statements.js', 'text/javascript'], '/features.js': ['features.js', 'text/javascript'], '/sneezy.js': ['sneezy.js', 'text/javascript'], '/splits.js': ['splits.js', 'text/javascript'], '/styles.css': ['styles.css', 'text/css'] };
    files['/transaction-delete.js'] = ['transaction-delete.js', 'text/javascript'];
    files['/settlements.js'] = ['settlements.js', 'text/javascript'];
    files['/analytics.js'] = ['analytics.js', 'text/javascript'];
    if (req.method === 'GET' && files[url.pathname]) {
      const [file, mime] = files[url.pathname];
      res.setHeader('Content-Type', mime); return res.end(await readFile(new URL('../public/' + file, import.meta.url)));
    }
    return json(res, { error: 'Not found.' }, 404);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Request failed.';
    if (url.pathname === '/auth/callback') return redirect(res, '/?error=' + encodeURIComponent(message));
    json(res, { error: message }, error?.status || 400);
  }
}

if (!process.env.VERCEL) {
  const server = http.createServer(handler);
  server.listen(port, '127.0.0.1', () => console.log(`Expense tracker: ${origin}`));
}

export default handler;
