// Couple Hours notification sender: a Cloudflare Worker.
// Paste this whole file into the Worker editor in the Cloudflare dashboard.
//
// Secrets (Worker → Settings → Variables and Secrets):
//   VAPID_PRIVATE_JWK   the JSON line from private/vapid.txt
//   VAPID_PUBLIC_KEY    the long key from private/vapid.txt
//   FIREBASE_SA         the whole Firebase service-account JSON file
// Cron trigger (Worker → Settings → Triggers): */15 * * * *   (every 15 minutes, for job reminders and the weekly reminder)

const PROJECT = 'couple-hours';
const API_KEY = 'AIzaSyAqdB_EdEMD82DSl3Sreejk8_eCepgdMOw';          // public web key, same as config.js
const APP_URL = 'https://acouplehours.com/';
const ALLOWED_ORIGINS = ['https://acouplehours.com', 'https://www.acouplehours.com', 'https://badkins231.github.io', 'http://localhost:8765'];
const REMINDER_HOUR = 18;                                            // 6pm local, last day of the pay week

// ---------- small helpers ----------
const te = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), data));
const json = (body, status, origin) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });
const cors = origin => ({ 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' });
const money = n => '$' + (Math.round((+n || 0) * 100) / 100).toFixed(2).replace(/\.00$/, '');

// ---------- Google service account → Firestore ----------
let tokenCache = null;
async function googleToken(env) {
  if (tokenCache && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const sa = JSON.parse(env.FIREBASE_SA);
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(te.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64u(te.encode(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te.encode(head + '.' + claims)));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + claims + '.' + sig });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google sign-in failed: ' + JSON.stringify(j));
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokenCache.token;
}
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/`;
function decode(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return +v.integerValue;
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return fields(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
  return null;
}
const fields = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, decode(v)]));
const docOf = d => ({ id: d.name.split('/').pop(), ...fields(d.fields) });
async function fsGet(env, path) {
  const r = await fetch(FS + path, { headers: { Authorization: 'Bearer ' + await googleToken(env) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('Firestore ' + r.status + ' ' + await r.text());
  return docOf(await r.json());
}
async function fsList(env, path) {
  const out = []; let page = '';
  do {
    const r = await fetch(FS + path + '?pageSize=300' + (page ? '&pageToken=' + page : ''), { headers: { Authorization: 'Bearer ' + await googleToken(env) } });
    if (!r.ok) throw new Error('Firestore ' + r.status + ' ' + await r.text());
    const j = await r.json(); (j.documents || []).forEach(d => out.push(docOf(d))); page = j.nextPageToken || '';
  } while (page);
  return out;
}
async function fsPatch(env, path, data) {   // string fields only
  const mask = Object.keys(data).map(k => 'updateMask.fieldPaths=' + k).join('&');
  const r = await fetch(FS + path + '?' + mask, { method: 'PATCH', headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, { stringValue: v }])) }) });
  if (!r.ok) throw new Error('Firestore ' + r.status + ' ' + await r.text());
}
const fsDelete = async (env, path) => fetch(FS + path, { method: 'DELETE', headers: { Authorization: 'Bearer ' + await googleToken(env) } });

// ---------- Web Push (RFC 8291 encryption + VAPID) ----------
let vapidKey = null;
async function vapidHeader(env, endpoint) {
  vapidKey ||= await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL })));
  const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapidKey, te.encode(head + '.' + claims)));
  return `vapid t=${head}.${claims}.${sig}, k=${env.VAPID_PUBLIC_KEY}`;
}
async function encrypt(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(te.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(te.encode(payload), new Uint8Array([2]))));
  const head = new Uint8Array(21); head.set(salt); new DataView(head.buffer).setUint32(16, 4096); head[20] = 65;
  return concat(head, asPub, ct);
}
// Send to every device a person turned notifications on for. Dead devices are removed.
async function pushToUid(env, uid, msg) {
  if (!uid) return 0;
  const devices = await fsList(env, `pushSubs/${uid}/devices`);
  let sent = 0;
  await Promise.all(devices.map(async d => {
    try {
      const sub = JSON.parse(d.sub);
      const r = await fetch(sub.endpoint, { method: 'POST', body: await encrypt(sub, JSON.stringify(msg)),
        headers: { Authorization: await vapidHeader(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' } });
      if (r.status === 404 || r.status === 410) await fsDelete(env, `pushSubs/${uid}/devices/${d.id}`);
      else if (r.ok) sent++;
      else console.log('push failed', r.status, await r.text());
    } catch (e) { console.log('push error', e.message); }
  }));
  return sent;
}

// ---------- who gets told what ----------
async function whoIs(idToken) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  const j = await r.json();
  return j.users?.[0]?.localId || null;
}
function fmtDay(d) { const [y, m, day] = String(d).split('-').map(Number); return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }); }
function hoursOf(e) {
  const toMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  let mins = toMin(e.end) - toMin(e.start); if (mins <= 0) mins += 24 * 60;
  return Math.round(mins / 60 * 100) / 100;
}
const fmtH = h => (Math.round(h * 100) / 100) + 'h';

async function handleNotify(env, body) {
  const uid = await whoIs(body.idToken);
  if (!uid) return [401, { error: 'not signed in' }];
  const me = await fsGet(env, `users/${uid}`);
  if (body.kind === 'test') return [200, { sent: await pushToUid(env, uid, { title: 'Couple Hours 🔔', body: "Notifications are on! You're all set.", url: APP_URL }) }];
  if (!me?.bizId) return [403, { error: 'no group' }];
  if (body.kind === 'setEmail') return setEmail(env, uid, me, body);
  const B = `businesses/${me.bizId}`;
  const path = String(body.path || '');
  if (body.kind === 'payout') return payoutChanged(env, uid, me, B, path);
  if (body.kind === 'booking') return bookingChanged(env, uid, me, B, path);
  if (body.kind === 'photo') return photoAdded(env, uid, me, B, path);
  if (!path.startsWith(B + '/entries/') && !path.startsWith(B + '/weeks/')) return [400, { error: 'bad path' }];
  // Undone weeks are kept with status "unpaid". (Older app versions deleted the week; then its details come from the id.)
  let doc = await fsGet(env, path);
  if (!doc && body.kind === 'unpaid' && path.startsWith(B + '/weeks/')) {
    const [memberId, familyId, weekKey] = path.split('/').pop().split('_');
    doc = { memberId, familyId, weekKey, status: 'unpaid' };
  }
  if (!doc) return [404, { error: 'not found' }];
  // Several weeks paid (or confirmed) together in one payment.
  const docs = [doc];
  // Or several jobs' hours added at once (paths are entries then).
  const col = body.kind === 'hours' ? '/entries/' : '/weeks/';
  if (Array.isArray(body.paths)) for (const p of body.paths.slice(0, 31)) {
    if (p === path) continue;
    if (typeof p !== 'string' || !p.startsWith(B + col)) return [400, { error: 'bad path' }];
    const d = await fsGet(env, p);
    if (!d || d.familyId !== doc.familyId || (col === '/entries/' && d.memberId !== doc.memberId)) return [400, { error: 'bad group' }];
    docs.push(d);
  }
  const members = (await fsList(env, `${B}/members`)).filter(m => m.active !== false);
  const fam = await fsGet(env, `${B}/families/${doc.familyId}`);
  if (fam?.muted) return [200, { sent: 0, muted: true }];   // admin switched this family's notifications off
  const famName = fam?.name || 'Your family';
  const sitter = members.find(m => m.id === doc.memberId);
  const sitterName = sitter?.name || 'Your sitter';
  const fid = doc.familyId, week = fmtDay(doc.weekKey);
  const parents = members.filter(m => m.role === 'payer' && m.familyId === fid);
  // Admins get every family unless an admin picked only some (follow list).
  const admins = members.filter(m => m.role === 'admin' && (!m.follow || !m.follow.length || m.follow.includes(fid)));
  const watchers = members.filter(m => m.role === 'watcher' && (m.watchIds || []).includes(doc.memberId));   // the sitter's own parents
  const followers = members.filter(m => m.role !== 'admin' && (m.follow || []).includes(fid));             // others following this family: no pay amounts
  const isAdmin = me.role === 'admin', isTheSitter = me.role === 'sitter' && me.memberId === doc.memberId, isTheParent = me.role === 'payer' && me.familyId === fid;
  const m = (title, text) => ({ title, body: text, url: APP_URL });
  let jobs;   // [[people, message], ...]; the first list a person appears in decides their wording

  if (body.kind === 'hours' && path.includes('/entries/')) {
    if (!isTheSitter && !isAdmin) return [403, { error: 'not yours' }];
    const h = hoursOf(doc);
    if (docs.length > 1) {
      const hs = docs.reduce((t, d) => t + hoursOf(d), 0), amt = docs.reduce((t, d) => t + hoursOf(d) * d.rate, 0), ds = docs.map(d => d.date).sort();
      jobs = [[[...parents, ...admins, ...watchers], m(`${sitterName} added hours for ${docs.length} jobs 🕒`, `${fmtH(hs)} · ${fmtDay(ds[0])} to ${fmtDay(ds[ds.length - 1])} · ${money(amt)}`)],
              [followers, m(`${sitterName} added hours at ${famName} 🕒`, `${fmtH(hs)} over ${docs.length} jobs`)]];
    } else
    jobs = [[[...parents, ...admins, ...watchers], m(`${sitterName} added hours 🕒`, `${fmtH(h)} on ${fmtDay(doc.date)} · ${money(h * doc.rate)}${doc.note ? ' · ' + doc.note : ''}`)],
            [followers, m(`${sitterName} added hours at ${famName} 🕒`, `${fmtH(h)} on ${fmtDay(doc.date)}`)]];
  } else if (body.kind === 'deleted' && path.includes('/entries/')) {
    if (!doc.deleted) return [409, { error: 'not deleted' }];
    if (!isTheSitter && !isAdmin) return [403, { error: 'not yours' }];
    const h = hoursOf(doc);
    jobs = [[[sitter, ...parents, ...admins, ...watchers].filter(Boolean), m(`${sitterName}'s hours were deleted 🗑️`, `${fmtH(h)} on ${fmtDay(doc.date)} · ${money(h * doc.rate)}${doc.deletedBy ? ' · by ' + doc.deletedBy : ''}`)],
            [followers, m(`${sitterName}'s hours at ${famName} were deleted 🗑️`, `${fmtH(h)} on ${fmtDay(doc.date)}`)]];
  } else if (body.kind === 'paid' && path.includes('/weeks/')) {
    if (!isTheParent && !isAdmin) return [403, { error: 'not yours' }];
    const g = group(docs, members);
    if (!g) return [400, { error: 'bad group' }];
    jobs = [[[g.recip].filter(Boolean), g.simple ? m(`${famName} paid you 💸`, `${money(doc.amount)} for the week of ${week}. Tap to confirm or send back.`)
                                                : m(`${famName} paid you ${money(g.total)} 💸`, `For ${g.list} · week of ${week}. Tap to confirm.`)]];
    for (const d of docs) if (d.memberId !== g.rid) jobs.push([[members.find(x => x.id === d.memberId)].filter(Boolean), m(`${famName} paid for your week 💸`, `${money(d.amount)} sent to ${g.rname} · week of ${week}.`)]);
    jobs.push([g.watch, m(`${famName} paid ${g.names} 💸`, `${money(g.total)}${g.simple ? '' : ' sent to ' + g.rname} · week of ${week}.`)], [followers, m(`${famName} paid ${g.names} 💸`, `Week of ${week}.`)]);
  } else if (body.kind === 'unpaid' && path.includes('/weeks/')) {
    if (doc.status !== 'unpaid') return [409, { error: 'still paid' }];
    if (!isTheParent && !isAdmin) return [403, { error: 'not yours' }];
    jobs = [[[sitter].filter(Boolean), m(`${famName} undid a payment ↩️`, `Week of ${week} is back to not paid.`)],
            [[...watchers, ...followers], m(`${famName} undid ${sitterName}'s payment ↩️`, `Week of ${week} is back to not paid.`)]];
  } else if (body.kind === 'reply' && path.includes('/weeks/')) {
    const g = group(docs, members);
    if (!g) return [400, { error: 'bad group' }];
    const isConfirmer = me.memberId === g.rid && (doc.paidTo ? true : me.role === 'sitter');
    if (!isConfirmer && !isAdmin) return [403, { error: 'not yours' }];
    const who = g.rname, what = g.simple ? 'payment' : `the ${money(g.total)} payment for ${g.names}`;
    const kids = docs.filter(d => d.memberId !== g.rid).map(d => members.find(x => x.id === d.memberId)).filter(Boolean);
    if (doc.status === 'paid') jobs = [[[...parents, ...admins, ...g.watch, ...followers, ...kids], m(`${who} took back a confirmation ⏪`, `${g.simple ? '' : g.names + ' · '}Week of ${week} with ${famName} is waiting for their OK again.`)]];
    else if (doc.status === 'disputed') jobs = [[[...parents, ...admins], m(`${who} sent back ${what} ↩️`, `Week of ${week}: "${doc.comment || ''}"`)],
            [[...g.watch, ...followers, ...kids], m(`${who} sent back a payment from ${famName} ↩️`, `Week of ${week}.`)]];
    else jobs = [[[...parents, ...admins], m(`${who} confirmed ${what} ✅`, `${money(g.total)} for the week of ${week}.`)],
            [[...g.watch, ...followers, ...kids], m(`${who} confirmed the payment from ${famName} ✅`, `Week of ${week}.`)]];
  } else return [400, { error: 'unknown kind' }];

  // Skip the sender, anyone not signed up yet, and anyone an admin switched notifications off for.
  const done = new Set([uid]), work = [];
  for (const [people, msg] of jobs) for (const p of people) if (p.uid && !p.notifyOff && !done.has(p.uid)) { done.add(p.uid); work.push(pushToUid(env, p.uid, msg)); }
  const counts = await Promise.all(work);
  return [200, { sent: counts.reduce((a, b) => a + b, 0) }];
}

// The person who received the money for a set of weeks, and a summary of them.
function group(docs, members) {
  const rid = docs[0].paidTo || docs[0].memberId;
  if (docs.some(d => (d.paidTo || d.memberId) !== rid)) return null;
  const nameOf = id => members.find(x => x.id === id)?.name || 'Sitter';
  const recip = members.find(x => x.id === rid);
  return { rid, recip, rname: recip?.name || 'them', simple: docs.length === 1 && rid === docs[0].memberId,
    total: docs.reduce((a, d) => a + (+d.amount || 0), 0), names: docs.map(d => nameOf(d.memberId)).join(', '),
    list: docs.map(d => `${nameOf(d.memberId)} ${money(d.amount)}`).join(', '),
    watch: members.filter(x => x.role === 'watcher' && docs.some(d => (x.watchIds || []).includes(d.memberId))) };
}

// An admin changes the email someone in their group signs in with (handy for kids' accounts).
async function setEmail(env, uid, me, body) {
  if (me.role !== 'admin') return [403, { error: "Only admins can change someone's email." }];
  const B = `businesses/${me.bizId}`;
  const mid = String(body.memberId || ''), email = String(body.email || '').trim().toLowerCase();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(mid)) return [400, { error: 'bad member' }];
  if (email.length > 120 || !/^[^\s@\/]+@[^\s@\/]+\.[^\s@\/]+$/.test(email)) return [400, { error: "That email address doesn't look right." }];
  const [m, biz] = await Promise.all([fsGet(env, `${B}/members/${mid}`), fsGet(env, B)]);
  if (!m?.uid || m.active === false) return [400, { error: "They haven't joined yet, so just change the email on their invite." }];
  if (m.uid === biz?.ownerUid && uid !== biz.ownerUid) return [403, { error: "Only the group's owner can change the owner's email." }];
  const u = await fsGet(env, `users/${m.uid}`);
  if (u?.bizId !== me.bizId || u?.memberId !== mid) return [403, { error: "They're not in your group." }];
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:update`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: m.uid, email }) });
  if (!r.ok) {
    const t = await r.text();
    if (t.includes('EMAIL_EXISTS')) return [409, { error: 'That email already has a Couple Hours account.' }];
    if (t.includes('INVALID_EMAIL')) return [400, { error: "That email address doesn't look right." }];
    console.log('accounts:update', r.status, t);
    return [500, { error: "Couldn't change the email (" + r.status + "). The worker's Firebase key may not be allowed to manage sign-ins." }];
  }
  await fsPatch(env, `${B}/members/${mid}`, { email, joinedEmail: email });
  await fsPatch(env, `users/${m.uid}`, { email });
  return [200, { ok: true }];
}

// Someone's Venmo / Cash App / Zelle (or who their pay goes to) changed: tell admins and the parents who pay them,
// so a swapped account can't go unnoticed.
async function payoutChanged(env, uid, me, B, path) {
  if (!path.startsWith(B + '/payouts/')) return [400, { error: 'bad path' }];
  const mid = path.split('/').pop(), p = await fsGet(env, path);
  if (!p) return [404, { error: 'not found' }];
  if (me.role !== 'admin' && me.memberId !== mid) return [403, { error: 'not yours' }];
  const last = (p.history || []).slice(-1)[0];
  if (!last || Date.now() - last.t > 10 * 60 * 1000) return [200, { sent: 0 }];
  const members = (await fsList(env, `${B}/members`)).filter(x => x.active !== false);
  const payouts = await fsList(env, `${B}/payouts`), fams = await fsList(env, `${B}/families`);
  const paysThrough = new Set([mid, ...payouts.filter(x => x.payTo === mid).map(x => x.id)]);   // them, plus anyone whose pay goes to them
  const famIds = new Set(fams.filter(f => !f.muted && (f.sitterIds || []).some(s => paysThrough.has(s))).map(f => f.id));
  const to = members.filter(x => x.role === 'admin' || (x.role === 'payer' && famIds.has(x.familyId)) || x.id === mid);
  const msg = { title: `${p.name || 'Someone'}'s payment details changed 💳`, body: `${last.change}${last.by ? ' · by ' + last.by : ''}`, url: APP_URL };
  const done = new Set([uid]), work = [];
  for (const x of to) if (x.uid && !x.notifyOff && !done.has(x.uid)) { done.add(x.uid); work.push(pushToUid(env, x.uid, msg)); }
  const counts = await Promise.all(work);
  return [200, { sent: counts.reduce((a, b) => a + b, 0) }];
}

// Someone sent a new profile photo: tell the admins so they can approve it (tapping opens Settings).
async function photoAdded(env, uid, me, B, path) {
  if (!me.memberId || path !== `${B}/photoReqs/${me.memberId}`) return [400, { error: 'bad path' }];
  const r = await fsGet(env, path);
  if (!r || r.status !== 'pending' || Date.now() - (+r.at || 0) > 10 * 60 * 1000) return [200, { sent: 0 }];
  const members = (await fsList(env, `${B}/members`)).filter(m => m.active !== false);
  const who = members.find(m => m.id === me.memberId)?.name || 'Someone';
  const msg = { title: `${who} added a profile photo 📷`, body: 'Tap to approve it.', url: APP_URL + '?tab=settings' };
  const done = new Set([uid]), work = [];
  for (const a of members) if (a.role === 'admin' && a.uid && !a.notifyOff && !done.has(a.uid)) { done.add(a.uid); work.push(pushToUid(env, a.uid, msg)); }
  const counts = await Promise.all(work);
  return [200, { sent: counts.reduce((x, y) => x + y, 0) }];
}

// Schedule: a family asked a sitter for a time, the sitter answered, or someone changed or cancelled it.
const fmtT = t => { const [h, m] = String(t).split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`; };
async function bookingChanged(env, uid, me, B, path) {
  if (!path.startsWith(B + '/bookings/')) return [400, { error: 'bad path' }];
  const b = await fsGet(env, path);
  if (!b) return [404, { error: 'not found' }];
  const step = (b.log || []).slice(-1)[0];
  if (!step || step.uid !== uid || Date.now() - step.t > 10 * 60 * 1000 || step.a === 'logged') return [200, { sent: 0 }];
  const bySitter = me.role === 'sitter' && me.memberId === b.memberId;
  const byFamily = me.role === 'admin' || (me.role === 'payer' && me.familyId === b.familyId);
  const byCoverAsker = me.role === 'sitter' && !!b.coverFor && b.coverFrom === me.memberId && step.a === 'requested';   // a sitter asking someone to cover their job
  if (!bySitter && !byFamily && !byCoverAsker) return [403, { error: 'not yours' }];
  const fam = await fsGet(env, `${B}/families/${b.familyId}`);
  if (fam?.muted) return [200, { sent: 0, muted: true }];
  const members = (await fsList(env, `${B}/members`)).filter(m => m.active !== false);
  const sitter = members.find(m => m.id === b.memberId), sName = sitter?.name || 'Your sitter', fName = fam?.name || 'A family';
  const parents = members.filter(m => m.role === 'payer' && m.familyId === b.familyId);
  const admins = members.filter(m => m.role === 'admin' && (!m.follow || !m.follow.length || m.follow.includes(b.familyId)));
  const watchers = members.filter(m => m.role === 'watcher' && (m.watchIds || []).includes(b.memberId));
  const family = [...parents, ...admins], you = [sitter].filter(Boolean);
  // A repeating booking sends one message for all the days the step covered (step.series = how many).
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], s = b.series, many = s && step.series > 1;
  const sDays = s ? (d => d.length < 2 ? d.join('') : d.slice(0, -1).join(', ') + ' & ' + d[d.length - 1])((s.days || []).map(i => DOW[i])) : '';
  const when = many ? `${s.every === 2 ? 'Every other' : 'Every'} ${sDays} · ${fmtT(b.start)}–${fmtT(b.end)} · ${step.of && step.of !== step.series ? `${step.series} of ${step.of}` : step.series} days from ${fmtDay(b.date)}`
    : `${fmtDay(b.date)} · ${fmtT(b.start)}–${fmtT(b.end)}`, note = step.note ? ` · "${step.note}"` : '';
  const bkId = path.split('/').pop();   // tapping the notification opens this booking
  const m = (title, text, open = true) => ({ title, body: text, url: APP_URL + '?tab=schedule' + (open ? '&bk=' + encodeURIComponent(bkId) : '') });
  let jobs;
  // Open request (sent to several sitters, first to say yes gets it)
  const offer = b.offerId ? await fsGet(env, `${B}/offers/${b.offerId}`) : null;
  const filled = offer?.filled || [], full = !!offer && filled.length >= offer.need;
  const spots = offer ? (offer.need === 1 ? ' · first to say yes gets it' : ` · they need ${offer.need}, first to say yes get it`) : '';
  const others = async () => {   // the other sitters still waiting on this open request
    if (!offer) return [];
    const bs = await Promise.all((offer.sitterIds || []).filter(id => id !== b.memberId && !filled.includes(id)).map(id => fsGet(env, `${B}/bookings/${b.offerId}_${id}`)));
    return bs.filter(x => x && ['requested', 'countered'].includes(x.status)).map(x => members.find(mm => mm.id === x.memberId)).filter(Boolean);
  };
  const tally = offer ? ` (${filled.length} of ${offer.need} filled)` : '';
  // Cover requests: only the sitters asked hear about it; the family is told once someone takes the job.
  const from = b.coverFor ? members.find(mm => mm.id === b.coverFrom) : null, fromName = from?.name || 'Another sitter';
  const fromWatchers = from ? members.filter(mm => mm.role === 'watcher' && (mm.watchIds || []).includes(from.id)) : [];
  if (b.coverFor && step.a === 'requested')
    jobs = [[you, m(`${fromName} asked you to cover 🔄`, `${fName} · ${when}${note}${(offer?.sitterIds || []).length > 1 ? ' · first to say yes gets it' : ''}. Tap to answer.`)]];
  else if (b.coverFor && step.a === 'accepted' && bySitter)
    jobs = [[[...family, ...watchers, ...fromWatchers], m(`${sName} is covering for ${fromName} 🔄`, `${fName} · ${when}`)],
            [[from].filter(Boolean), m(`${sName} is covering your job ✅`, `${fName} · ${when}. You're off this one.`)]];
  else if (b.coverFor && step.a === 'declined' && bySitter)
    jobs = [[[from].filter(Boolean), m(`${sName} can't cover ❌`, `${fName} · ${when}${note}`)]];
  else if (step.a === 'requested' || step.a === 'changed')
    jobs = [[you, m(step.a === 'changed' ? `${fName} changed their request 📅` : many ? `${fName} asked you to sit, repeating 🔁` : `${fName} asked you to sit 📅`, `${when}${b.note ? ' · ' + b.note : ''}${step.a === 'requested' ? spots : ''}. Tap to answer.`)],
            [[...watchers, ...admins], m(`${fName} asked ${sName} to sit 📅`, when)]];
  else if (step.a === 'accepted' && bySitter) jobs = [[[...family, ...watchers], m(`${sName} said yes ✅`, `${fName} · ${when}${note}${tally}`)]];
  else if (step.a === 'accepted') jobs = [[you, m(`${fName} OK'd your time ✅`, `You're booked: ${when}`)], [[...watchers, ...admins], m(`${sName} is booked with ${fName} ✅`, when)]];
  else if (step.a === 'countered') {
    const r = b.reply || {};
    jobs = [[family, m(`${sName} suggested a different time 💬`, `${fmtDay(b.date)} · can do ${r.date && r.date !== b.date ? fmtDay(r.date) + " " : ""}${fmtT(r.start)}–${fmtT(r.end)} (you asked ${fmtT(b.start)}–${fmtT(b.end)})${note}. Tap to answer.`)],
            [watchers, m(`${sName} suggested a different time to ${fName} 💬`, fmtDay(b.date))]];
  } else if (step.a === 'declined') jobs = [[family, m(`${sName} can't make it ❌`, `${when}${note}`)], [watchers, m(`${sName} said no to ${fName}`, when)]];
  else if (step.a === 'cancelled') jobs = bySitter
    ? [[[...family, ...watchers], m(`${sName} cancelled 🚫`, `${fName} · ${when}${note}`)]]
    : [[you, m(`${fName} cancelled 🚫`, `${when}${note}`)], [[...watchers, ...admins], m(`${fName} cancelled ${sName}'s booking 🚫`, when)]];
  else return [400, { error: 'unknown step' }];
  if (offer && step.a === 'accepted' && full) jobs.push([await others(), b.coverFor ? m(`${fName} job is covered 👍`, `${when} · ${sName} said yes first. Thanks anyway!`, false) : m(`${fName}'s request is filled 👍`, `${when} · someone else said yes first. Thanks anyway!`, false)]);
  const wasBooked = [...(b.log || []).slice(0, -1)].reverse().find(l => ['requested', 'changed', 'accepted', 'declined', 'cancelled'].includes(l.a))?.a === 'accepted';
  if (offer && !b.coverFor && step.a === 'cancelled' && wasBooked && !full)   // a booked sitter dropped out: tell the others the spot is open again
    jobs.push([await others(), m(`${fName} still needs a sitter 📅`, `${when} · a spot opened up. Tap to answer.`, false)]);
  const done = new Set([uid]), work = [];
  for (const [people, msg] of jobs) for (const p of people) if (p.uid && !p.notifyOff && !done.has(p.uid)) { done.add(p.uid); work.push(pushToUid(env, p.uid, msg)); }
  const counts = await Promise.all(work);
  return [200, { sent: counts.reduce((a, c) => a + c, 0) }];
}

// Hourly: on the last day of each group's pay week at 6pm (group's own time zone), remind sitters.
// Every 15 minutes: remind sitters before jobs they're booked for, at the times they picked (a day, 2 hours or 1 hour before).
// Each reminder is sent once per booking time; if the job moves, the reminder is sent again for the new time.
const REMIND_BEFORE = { day: 24 * 60, '2h': 120, '1h': 60 };   // minutes before the start
const REMIND_LATE = 30;                                         // still send up to 30 minutes late, never after that
async function fsQuery(env, parent, collectionId, field, value) {
  const r = await fetch(FS + parent + ':runQuery', { method: 'POST', headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId }], where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } } } }) });
  if (!r.ok) throw new Error('Firestore ' + r.status + ' ' + await r.text());
  return (await r.json()).filter(x => x.document).map(x => docOf(x.document));
}
// "2026-12-10" + "18:00" in the group's time zone → epoch ms
function zonedTime(date, time, tz) {
  const [y, mo, d] = date.split('-').map(Number), [h, mi] = time.split(':').map(Number), guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date(guess)).map(x => [x.type, +x.value]));
  return guess - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - guess);
}
async function jobReminders(env, now = Date.now()) {
  let sent = 0;
  for (const b of await fsList(env, 'businesses')) {
    if (!b.tz) continue;
    const members = (await fsList(env, `businesses/${b.id}/members`)).filter(m => m.role === 'sitter' && m.active !== false && m.uid && !m.notifyOff && (m.remind || []).length);
    if (!members.length) continue;
    let fams = null;
    for (const k of await fsQuery(env, `businesses/${b.id}`, 'bookings', 'status', 'accepted')) {
      const s = members.find(m => m.id === k.memberId); if (!s || !k.date || !k.start) continue;
      const start = zonedTime(k.date, k.start, b.tz), stamp = `${k.date} ${k.start}`;
      if (start <= now || start - now > 25 * 3600e3) continue;
      for (const key of s.remind) {
        const at = start - (REMIND_BEFORE[key] || 0) * 60e3, field = 'remind_' + key;
        if (!REMIND_BEFORE[key] || now < at || now - at > REMIND_LATE * 60e3 || k[field] === stamp) continue;
        fams ||= Object.fromEntries((await fsList(env, `businesses/${b.id}/families`)).map(f => [f.id, f]));
        if (fams[k.familyId]?.muted) continue;
        const mins = Math.round((start - now) / 60e3), when = key === 'day' ? 'Tomorrow' : mins >= 50 ? (Math.round(mins / 60) <= 1 ? 'In 1 hour' : `In ${Math.round(mins / 60)} hours`) : `In ${mins} minutes`;
        await fsPatch(env, `businesses/${b.id}/bookings/${k.id}`, { [field]: stamp });   // mark first, so a slow send is never repeated
        sent += await pushToUid(env, s.uid, { title: `${when}: ${fams[k.familyId]?.name || 'Sitting'} ⏰`, body: `${fmtT(k.start)}–${fmtT(k.end)}${k.note ? ' · ' + k.note : ''}`, url: APP_URL + '?tab=schedule&bk=' + encodeURIComponent(k.id) });
      }
    }
  }
  return sent;
}

async function weeklyReminder(env) {
  if (new Date().getUTCMinutes() >= 15) return;   // the timer runs every 15 minutes; this one goes out once an hour at most
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (const b of await fsList(env, 'businesses')) {
    if (!b.tz) continue;
    let parts;
    try { parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: b.tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date()).map(p => [p.type, p.value])); }
    catch { continue; }
    const lastDay = ((b.weekStart ?? 1) + 6) % 7;
    if (DAYS.indexOf(parts.weekday) !== lastDay || +parts.hour !== REMINDER_HOUR) continue;
    const sitters = (await fsList(env, `businesses/${b.id}/members`)).filter(m => m.role === 'sitter' && m.active !== false && m.uid && !m.notifyOff);
    await Promise.all(sitters.map(s => pushToUid(env, s.uid, { title: 'Week wrap-up 🗓️', body: `Hi ${s.name.split(' ')[0]}! Add any hours you haven't logged yet so ${b.name} can pay you.`, url: APP_URL })));
  }
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (req.method === 'GET') return new Response('Couple Hours notifications are running ✓', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (req.method !== 'POST') return json({ error: 'method' }, 405, origin);
    try {
      const body = await req.json();
      const [status, out] = await handleNotify(env, body);
      return json(out, status, origin);
    } catch (e) { console.log(e.stack || e.message); return json({ error: e.message }, 500, origin); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(Promise.all([weeklyReminder(env), jobReminders(env)].map(p => p.catch(e => console.log(e.stack || e.message))))); }
};
