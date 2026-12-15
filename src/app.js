/* Рабочий клиент Telegram для команды.
   Сборка: см. README (esbuild собирает этот файл в work/app.js). */
import { TelegramClient, Api, utils } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { CustomFile } from 'telegram/client/uploads';
import { NewMessage, Raw } from 'telegram/events';
import Recorder from 'opus-recorder';
import bigInt from 'big-integer';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword, onAuthStateChanged, signOut, updatePassword } from 'firebase/auth';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, onSnapshot, query, where, getDocs, increment, runTransaction } from 'firebase/firestore';

/* ---------------- утилиты ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
const DOMAIN = '@tg-kpi.app';
const VERSION = '2026-12-15.26';
const loginToEmail = (l) => l.trim().toLowerCase().replace(/\s+/g, '') + DOMAIN;
const nowSec = () => Math.floor(Date.now() / 1000);
const pad = (n) => (n < 10 ? '0' : '') + n;
const hm = (sec) => { const d = new Date(sec * 1000); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const dur = (s) => { s = Math.max(0, Math.round(s)); if (s < 60) return s + 's'; const m = Math.floor(s / 60); if (m < 60) return m + ' min'; return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; };
// часы ожидания, тикают каждую секунду
const clock = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return h ? h + ':' + pad(m) + ':' + pad(x) : m + ':' + pad(x); };
setInterval(() => {
  const now = nowSec();
  document.querySelectorAll('[data-since]').forEach((el) => { el.textContent = clock(now - +el.dataset.since); });
  document.querySelectorAll('[data-lvl]').forEach((el) => { const w = now - +el.dataset.lvl; el.classList.toggle('red', w >= 600); el.classList.toggle('yel', w >= 300 && w < 600); });
}, 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRIVIAL = /^\s*(ok|okay|ок|окей|оке|хорошо|понял|понятно|спасибо|спс|сп|рахмат|thanks|thank you|thank u|thx|ty|good|great|got it|👍|🙏|👌|✅|\+)[\s!.)]*$/i;
const RECENT_SEC = 24 * 3600;          // при запуске смотрим запросы за последние 24 часа
const YELLOW = 5 * 60, RED = 10 * 60;   // пороги ожидания

const SHIFTS = [{ name: 'Morning', from: 7 }, { name: 'Day', from: 15 }, { name: 'Night', from: 23 }];
function shiftOf(ms) {
  const d = new Date(ms); const h = d.getHours();
  let s = SHIFTS[2];
  if (h >= 7 && h < 15) s = SHIFTS[0]; else if (h >= 15 && h < 23) s = SHIFTS[1];
  const day = new Date(d); if (h < 7) day.setDate(day.getDate() - 1);   // ночь после полуночи относится к прошлому дню
  return { name: s.name, day: day.getFullYear() + '-' + pad(day.getMonth() + 1) + '-' + pad(day.getDate()) };
}

function friendly(e) {
  const m = (e && (e.errorMessage || e.code || e.message)) || String(e);
  if (/auth\/(invalid-credential|wrong-password|user-not-found|invalid-email)/.test(m)) return 'Wrong login or password.';
  if (/auth\/email-already-in-use/.test(m)) return 'This login is already taken.';
  if (/auth\/weak-password/.test(m)) return 'Password is too short, at least 6 characters.';
  if (/auth\/too-many-requests/.test(m)) return 'Too many attempts. Please wait a couple of minutes.';
  if (/permission-denied|insufficient permissions/i.test(m)) return 'Access denied. Check that the database rules are published and your account is active.';
  if (/PHONE_CODE_INVALID/.test(m)) return 'Wrong code.';
  if (/PHONE_CODE_EXPIRED/.test(m)) return 'The code has expired, request a new one.';
  if (/PASSWORD_HASH_INVALID/.test(m)) return 'Wrong two-step verification password.';
  if (/API_ID_INVALID/.test(m)) return 'Wrong api_id / api_hash.';
  if (/PHONE_NUMBER_INVALID/.test(m)) return 'Wrong number. Include the country code, e.g. +1...';
  if (/FLOOD/.test(m)) return 'Telegram asks to wait: ' + esc(m);
  if (/NO_CONNECT/.test(m)) return 'Cannot connect to Telegram. Turn off VPN or proxy and try again.';
  return esc(m);
}

/* ---------------- Firebase ---------------- */
const cfg = window.FIREBASE_CONFIG;
if (!cfg || !cfg.apiKey || /ВСТАВЬТЕ/.test(cfg.apiKey)) {
  document.body.innerHTML = '<main class="pad"><h1>The app is not configured yet</h1><p>Firebase settings must be added to <code>config.js</code>.</p></main>';
  throw new Error('no firebase config');
}
const fb = initializeApp(cfg);
const auth = getAuth(fb);
// Локальный кэш: после перезагрузки страницы база отдаёт только изменения, а не всё заново (экономит чтения)
let db;
try { db = initializeFirestore(fb, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
catch (e) { db = getFirestore(fb); }
let dbReads = 0;
const countReads = (snap) => { try { dbReads += snap.metadata.fromCache ? 0 : snap.docChanges().length; } catch (e) {} };

let me = null;          // {uid, name, login, role}
let employees = {};     // uid -> данные
let tgApi = null;       // {id, hash}
let unsub = [];

/* ---------------- экраны ---------------- */
// заставка с логотипом: держим минимум 1.6 с, потом плавно убираем
const splashStart = Date.now();
let splashDone = false;
function hideSplash() {
  if (splashDone) return Promise.resolve(); splashDone = true;
  const wait = Math.max(0, 1600 - (Date.now() - splashStart));
  return new Promise((r) => setTimeout(() => { $('splash').classList.add('out'); setTimeout(() => { $('splash').remove(); r(); }, 600); }, wait));
}
// при автообновлении заставку не показываем
if (/[?&]v=/.test(location.search) && sessionStorage.getItem('logix.seen')) { $('splash').remove(); splashDone = true; }
sessionStorage.setItem('logix.seen', '1');
async function show(id) {
  if (!splashDone) await hideSplash();
  ['scrLogin', 'scrSetup', 'scrApp'].forEach((x) => $(x).classList.toggle('hidden', x !== id));
}
// меню ☰ и ⋯
function toggleMenu(btn, menu, force) {
  const open = force != null ? force : !$(menu).classList.contains('open');
  document.querySelectorAll('.menu.open').forEach((m) => { if (m.id !== menu) m.classList.remove('open'); });
  $(menu).classList.toggle('open', open);
  if (btn === 'burger') $('burger').classList.toggle('open', open);
}
document.addEventListener('click', (e) => {
  if (e.target.closest('#burger')) { toggleMenu('burger', 'menu'); return; }
  if (e.target.closest('#moreBtn')) { toggleMenu('more', 'moreMenu'); return; }
  if (e.target.closest('#accSel')) { toggleMenu('acc', 'accMenu'); return; }
  if (e.target.closest('#emojiBtn')) { toggleMenu('emoji', 'emojiPanel'); if ($('emojiPanel').classList.contains('open')) renderEmoji(); return; }
  if (!e.target.closest('.menu') || e.target.closest('.mitem')) { document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')); $('burger') && $('burger').classList.remove('open'); }
});
function note(el, t, bad) { $(el).innerHTML = t || ''; $(el).className = 'note ' + (bad ? 'warn' : 'mute'); }

let settingUp = false;
onAuthStateChanged(auth, async (u) => {
  if (settingUp) return;
  unsub.forEach((f) => { try { f(); } catch (e) {} }); unsub = [];
  if (!u) { me = null; await showLogin(); return; }
  try {
    const snap = await getDoc(doc(db, 'employees', u.uid));
    if (!snap.exists() || snap.data().active === false) {
      note('loginMsg', 'This account is not active. Please contact your manager.', true);
      await signOut(auth); return;
    }
    me = { uid: u.uid, ...snap.data() };
    startApp();
  } catch (e) { note('loginMsg', friendly(e), true); await signOut(auth); }
});

async function showLogin() {
  show('scrLogin');
  try {
    const s = await getDoc(doc(db, 'config', 'setup'));
    $('firstRun').classList.toggle('hidden', s.exists());
  } catch (e) { $('firstRun').classList.add('hidden'); }
}

$('loginBtn').onclick = async () => {
  const l = $('loginName').value, p = $('loginPw').value;
  if (!l || !p) return note('loginMsg', 'Enter login and password.', true);
  note('loginMsg', 'Signing in…');
  try { await signInWithEmailAndPassword(auth, loginToEmail(l), p); } catch (e) { note('loginMsg', friendly(e), true); }
};
$('loginPw').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').onclick(); };

$('setupBtn').onclick = async () => {
  const name = $('setupName').value.trim(), l = $('setupLogin').value.trim(), p = $('setupPw').value;
  if (!name || !l || p.length < 6) return note('setupMsg', 'Fill in name, login and password (at least 6 characters).', true);
  note('setupMsg', 'Creating…');
  settingUp = true;
  try {
    const cred = await createUserWithEmailAndPassword(auth, loginToEmail(l), p);
    await setDoc(doc(db, 'config', 'setup'), { adminUid: cred.user.uid, at: Date.now() });
    await setDoc(doc(db, 'employees', cred.user.uid), { name, login: l.toLowerCase(), role: 'admin', active: true, strict: true, created: Date.now() });
    location.reload();
  } catch (e) { settingUp = false; note('setupMsg', friendly(e), true); }
};

$('logoutBtn').onclick = () => signOut(auth).then(() => location.reload());

/* ---------------- основное приложение ---------------- */
function startApp() {
  show('scrApp');
  $('meName').textContent = me.name + (me.role === 'admin' ? ' (manager)' : '');
  $('meAva').textContent = initials(me.name);
  $('mePart').textContent = partLabel(me.part);
  $('verLbl').textContent = 'v' + VERSION.split('.').pop();
  $('adminTab').classList.toggle('hidden', me.role !== 'admin');
  tick();
  if (me.role === 'admin') unsub.push(onSnapshot(collection(db, 'employees'), (s) => {   // список сотрудников нужен только руководителю
    countReads(s); employees = {}; s.forEach((d) => { employees[d.id] = d.data(); });
    renderEmployees();
  }, () => {}));
  unsub.push(onSnapshot(collection(db, 'groupFlags'), (s) => {
    countReads(s); groupFlags = {}; s.forEach((d) => { groupFlags[d.id] = d.data(); });
    renderQueue(); renderGroups(); renderChatHead();
  }, () => {}));
  unsub.push(onSnapshot(query(collection(db, 'skips'), where('at', '>=', Date.now() - 24 * 3600e3)), (s) => {
    countReads(s); skips = {};
    s.forEach((d) => { const x = d.data(); const k = key(x.acc, x.chatId); if (!skips[k] || skips[k].lastId < x.lastId) skips[k] = x; });
    renderQueue();
  }, () => {}));
  unsub.push(onSnapshot(doc(db, 'config', 'templates'), (s) => { countReads(s); templates = (s.exists() && s.data().items) || []; renderTplAdmin(); }, () => {}));
  if (me.role === 'admin') unsub.push(onSnapshot(doc(db, 'config', 'kpi'), (s) => { kpiCfg = Object.assign({ fixed: 70, strictBonus: 50 }, s.exists() ? s.data() : {}); $('kpiFixed').value = kpiCfg.fixed; $('kpiStrict').value = kpiCfg.strictBonus; }, () => {}));
  unsub.push(onSnapshot(doc(db, 'config', 'split'), (s) => {
    countReads(s); split = Object.assign({ parts: 1, overflowMin: 10 }, s.exists() ? s.data() : {});
    renderQueue(); if (me.role === 'admin') renderEmployees();
  }, () => {}));
  if (me.role !== 'admin') unsub.push(onSnapshot(doc(db, 'employees', me.uid), (s) => {   // руководитель может поменять часть
    countReads(s); if (s.exists()) { me = { ...me, ...s.data(), uid: me.uid }; renderQueue(); $('mePart').textContent = partLabel(me.part); tick(); }
  }, () => {}));
  unsub.push(onSnapshot(doc(db, 'config', 'telegram'), (s) => {
    tgApi = s.exists() ? s.data() : null;
    renderTg();
    if (tgApi) connectAll();
  }, (e) => note('tgMsg', friendly(e), true)));
  unsub.push(onSnapshot(query(collection(db, 'calls'), where('at', '>=', Date.now() - 15 * 60e3)), (s) => {
    countReads(s); calls = {}; s.forEach((d) => { calls[d.id] = d.data(); });
    for (const id of Object.keys(ringing)) if (calls[id] && (calls[id].takenBy || calls[id].state === 'answered' || calls[id].state === 'missed')) delete ringing[id];
    ring(Object.keys(ringing).length > 0);
    renderCalls();
  }, () => {}));
  try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) {}
  unsub.push(onSnapshot(collection(db, 'claims'), (s) => {
    countReads(s); claims = {}; s.forEach((d) => { claims[d.id] = d.data(); });
    renderQueue(); renderChatHead();
  }, () => {}));
  if (me.role === 'admin') {
    const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    $('rd1').value = iso(new Date(Date.now() - 6 * 86400000)); $('rd2').value = iso(new Date());
  }
  tab('queue');
}

async function checkUpdate() {
  try {
    const r = await fetch('version.txt?t=' + Date.now(), { cache: 'no-store' });
    const v = (await r.text()).trim();
    if (v && v !== VERSION) {
      const busy = ($('replyText') && $('replyText').value.trim()) || (typeof pending !== 'undefined' && pending.length) || rec || !$('viewer').classList.contains('hidden') || document.activeElement && document.activeElement.tagName === 'INPUT' && document.activeElement.value;
      if (!busy) location.replace(location.pathname + '?v=' + encodeURIComponent(v));
      else $('updBar').classList.remove('hidden');
    }
  } catch (e) {}
}
setInterval(checkUpdate, 60 * 1000); setTimeout(checkUpdate, 5000);
function tick() {
  if (me && db) watchMine();
  const s = shiftOf(Date.now());
  const my = me && me.shift;
  $('shiftNow').textContent = 'Shift: ' + s.name + (my && my !== s.name ? ' · yours: ' + shiftLabel(my) : '');
  $('shiftNow').classList.toggle('warnbg', !!(my && my !== s.name));
}
const SHIFT_HOURS = { Morning: '07–15', Day: '15–23', Night: '23–07' };
const shiftLabel = (n) => (n ? n + ' ' + SHIFT_HOURS[n] : 'any');
function shiftSelect(uid, cur) {
  return '<select data-shift="' + uid + '"><option value=""' + (!cur ? ' selected' : '') + '>any shift</option>' +
    SHIFTS.map((x) => '<option value="' + x.name + '"' + (cur === x.name ? ' selected' : '') + '>' + shiftLabel(x.name) + '</option>').join('') + '</select>';
}
const empShiftByName = (n) => { const e = Object.values(employees || {}).find((x) => x.name === n); return e && e.shift ? e.shift : ''; };
setInterval(() => { if (me) { tick(); renderQueue(); } }, 15000);

document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => tab(b.dataset.tab); });
function tab(t) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  ['queue', 'tg', 'admin', 'stats'].forEach((x) => $('tab_' + x).classList.toggle('hidden', x !== t));
  if (t === 'stats') openStats();
  if (t === 'queue') requestAnimationFrame(moveInk);
}

/* ---------------- Telegram: подключение ---------------- */
let saved = LS.get('work.tg.accounts', []);  // [{id, session, name, username}] — сессии этого компьютера
const live = {};                               // id -> {c, me}
const waiters = {};
function ask(name) { return new Promise((res) => { waiters[name] = res; }); }

function makeClient(session) {
  const c = new TelegramClient(new StringSession(session || ''), +tgApi.id, tgApi.hash, { connectionRetries: 5, useWSS: true });
  try { c.setLogLevel('none'); } catch (e) {}
  return c;
}
function withTimeout(p) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('NO_CONNECT')), 25000))]); }

function renderTg() {
  renderAccBar();
  $('tgConf').classList.toggle('hidden', !!tgApi || me.role !== 'admin');
  $('tgNoConf').classList.toggle('hidden', !!tgApi || me.role === 'admin');
  $('tgMain').classList.toggle('hidden', !tgApi);
  $('tgAccounts').innerHTML = saved.length ? saved.map((a) =>
    `<span class="chip">${live[a.id] ? '🟢' : '⚪️'} ${esc(a.name)}${a.username ? ' <span class="mute">@' + esc(a.username) + '</span>' : ''} <a href="#" data-id="${esc(a.id)}" class="mute">disconnect</a></span>`).join('')
    : '<span class="mute">No accounts connected on this computer yet.</span>';
  $('tgAccounts').querySelectorAll('a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); disconnectAcc(a.dataset.id); }; });
  const n = Object.keys(live).length;
  $('tgState').textContent = saved.length ? (n + ' of ' + saved.length + ' accounts online') : 'Telegram not connected';
  $('tgState').className = 'pill ' + (saved.length && n === saved.length ? 'ok' : 'warnbg');
  $('tgDot').classList.toggle('ok', !!saved.length && n === saved.length); $('tgDot').title = $('tgState').textContent;
}

$('saveConf').onclick = async () => {
  const id = $('apiId').value.trim(), hash = $('apiHash').value.trim();
  if (!/^\d+$/.test(id) || !/^[0-9a-f]{32}$/i.test(hash)) return note('tgMsg', 'api_id is a number, api_hash is 32 characters. Check that you copied them fully.', true);
  try { await setDoc(doc(db, 'config', 'telegram'), { id, hash }); note('tgMsg', 'Keys saved for the whole team. Now connect an account.'); }
  catch (e) { note('tgMsg', friendly(e), true); }
};

$('sendCode').onclick = async () => {
  const phone = $('phone').value.replace(/[^\d+]/g, '');
  if (phone.length < 8) return note('tgMsg', 'Enter the number with country code.', true);
  const c = makeClient('');
  $('sendCode').disabled = true;
  note('tgMsg', 'Connecting to Telegram…');
  try {
    await withTimeout(c.connect());
    await c.start({
      phoneNumber: async () => phone,
      phoneCode: () => { $('codeL').classList.remove('hidden'); $('signIn').classList.remove('hidden'); note('tgMsg', 'The code was sent to this Telegram account. Enter it and press “Sign in”.'); return ask('code'); },
      password: () => { $('pwL').classList.remove('hidden'); note('tgMsg', 'Two-step verification is on. Enter the password and press “Sign in”.'); return ask('pw'); },
      onError: async (e) => { note('tgMsg', friendly(e), true); return /API_ID|PHONE_NUMBER/.test((e && e.errorMessage) || ''); },
    });
    const u = await c.getMe();
    const acc = { id: String(u.id), session: c.session.save(), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || String(u.id), username: u.username || '' };
    saved = saved.filter((a) => a.id !== acc.id).concat([acc]); LS.set('work.tg.accounts', saved);
    ['codeL', 'signIn', 'pwL'].forEach((x) => $(x).classList.add('hidden'));
    $('phone').value = ''; $('code').value = ''; $('pw').value = '';
    note('tgMsg', 'Account “' + esc(acc.name) + '” connected.');
    await attach(acc, c);
  } catch (e) { note('tgMsg', friendly(e), true); }
  $('sendCode').disabled = false;
};
$('signIn').onclick = () => {
  if (!$('pwL').classList.contains('hidden') && waiters.pw) { const w = waiters.pw; delete waiters.pw; w($('pw').value); note('tgMsg', 'Checking password…'); return; }
  if (waiters.code) { const w = waiters.code; delete waiters.code; w($('code').value.trim()); note('tgMsg', 'Checking code…'); }
};

async function disconnectAcc(id) {
  if (!confirm('Disconnect this account on this computer?')) return;
  const L = live[id];
  try { if (L) { await L.c.invoke(new Api.auth.LogOut()); L.c.disconnect(); } } catch (e) {}
  delete live[id];
  saved = saved.filter((a) => a.id !== id); LS.set('work.tg.accounts', saved);
  for (const k of Object.keys(queue)) if (queue[k].acc === id) delete queue[k];
  renderTg(); renderQueue();
}

let connecting = false;
async function connectAll() {
  if (connecting) return; connecting = true;
  for (const acc of saved) {
    if (live[acc.id]) continue;
    try {
      const c = makeClient(acc.session);
      await withTimeout(c.connect());
      if (!(await c.checkAuthorization())) { note('tgMsg', 'Sign-in for “' + esc(acc.name) + '” is no longer valid. Disconnect and sign in again.', true); tab('tg'); continue; }
      await attach(acc, c);
    } catch (e) { note('tgMsg', friendly(e), true); }
  }
  connecting = false;
  renderTg();
}

async function attach(acc, c) {
  const u = await c.getMe();
  live[acc.id] = { c, me: u, name: acc.name };
  renderTg();
  c.addEventHandler((ev) => onNewMessage(acc.id, ev).catch(() => {}), new NewMessage({}));
  c.addEventHandler((u) => onRaw(acc.id, u).catch(() => {}), new Raw({}));
  enableCalls(c).catch((e) => { diag.calls[acc.id] = 'error: ' + ((e && e.errorMessage) || e); diagRender(); });
  setTimeout(() => poll(acc.id), 20000);
  scan(acc.id).catch((e) => note('tgMsg', friendly(e), true)).then(() => loadGroups(acc.id));
}

/* ---------------- звонки ---------------- */
// Браузер не может принять звонок Telegram: программа только оповещает, отмечает, кто взял трубку на телефоне, и считает.
// Telegram по умолчанию может не присылать звонки на сторонние программы: включаем для этого входа
async function enableCalls(c) {
  const r = await c.invoke(new Api.account.GetAuthorizations());
  const cur = (r.authorizations || []).find((a) => a.current);
  const id = String((await c.getMe()).id);
  const accId = Object.keys(live).find((a) => live[a].c === c) || id;
  diag.calls[accId] = cur ? (cur.callRequestsDisabled ? 'were off, turning on' : 'on') : 'could not check';
  if (cur && cur.callRequestsDisabled) {
    await c.invoke(new Api.account.ChangeAuthorizationSettings({ hash: cur.hash, callRequestsDisabled: false }));
    diag.calls[accId] = 'turned on';
  }
  diagRender();
  try { await c.invoke(new Api.updates.GetState()); } catch (e) {}
}
let calls = {};          // id -> документ calls/{id}
const ringing = {};      // id -> {acc, caller, at}
const diag = { updates: 0, last: [], calls: {} };
function diagRender() {
  const el = $('diag'); if (!el) return;
  el.innerHTML = 'Version: ' + VERSION + ' · database reads this session: ' + dbReads + '<br>Updates from Telegram: <b>' + diag.updates + '</b>' +
    '<br>Call reception: ' + (Object.entries(diag.calls).map(([a, v]) => esc((live[a] && live[a].name) || a) + ' — ' + esc(v)).join(', ') || '—') +
    '<br>Latest: <span class="mute">' + diag.last.map(esc).join(', ') + '</span>';
}
async function onRaw(accId, u) {
  try { chatUpdate(accId, u); } catch (e) {}
  if (u && /^Update(ReadHistoryInbox|ReadChannelInbox|ReadHistoryOutbox|ReadChannelOutbox|DeleteMessages|DeleteChannelMessages)$/.test(u.className)) soonVerify(accId);
  if (u && u.className) {
    diag.updates++; diag.last.unshift(u.className + (u.phoneCall ? '/' + u.phoneCall.className : '')); diag.last = diag.last.slice(0, 12); diagRender();
  }
  if (u.className === 'UpdatePhoneCall') {
    const pc = u.phoneCall, id = accId + '_' + String(pc.id);
    if (pc.className === 'PhoneCallRequested' && String(pc.participantId) === String(live[accId].me.id)) {
      let caller = 'Unknown';
      try {
        let ent = null;
        if (u._entities) for (const [, v] of u._entities) if (v && String(v.id) === String(pc.adminId)) ent = v;
        caller = titleOf(ent || await Promise.race([live[accId].c.getEntity(pc.adminId), sleep(3000).then(() => null)]));
      } catch (e) {}
      ringing[id] = { acc: accId, caller, callerId: String(pc.adminId), at: Date.now() };
      ring(true); notify('📞 Call: ' + caller, 'to account ' + live[accId].name);
      renderCalls();
    } else if (pc.className === 'PhoneCallDiscarded' || pc.className === 'PhoneCall' || pc.className === 'PhoneCallAccepted') {
      if (ringing[id]) { delete ringing[id]; ring(Object.keys(ringing).length > 0); renderCalls(); }
    }
    return;
  }
  // служебное сообщение о звонке: длительность или «пропущен»
  const m = u.message;
  if ((u.className === 'UpdateNewMessage') && m && m.className === 'MessageService' && m.action && m.action.className === 'MessageActionPhoneCall' && !m.out) {
    const a = m.action, id = accId + '_' + String(a.callId);
    const missed = !a.duration;
    let caller = '';
    try { caller = titleOf(await live[accId].c.getEntity(m.peerId)); } catch (e) {}
    await sleep(Math.random() * 4000);   // пишет один компьютер, остальные видят, что уже записано
    if (calls[id] && (calls[id].state === 'answered' || calls[id].state === 'missed')) { delete ringing[id]; ring(Object.keys(ringing).length > 0); renderCalls(); return; }
    setDoc(doc(db, 'calls', id), { acc: accId, accName: live[accId].name, caller: caller || (ringing[id] && ringing[id].caller) || '', at: m.date * 1000, endAt: Date.now(), duration: a.duration || 0, state: missed ? 'missed' : 'answered', shiftKey: (() => { const sh = shiftOf(m.date * 1000); return sh.day + '_' + sh.name; })(), shiftDay: shiftOf(m.date * 1000).day }, { merge: true }).catch(() => {});
    delete ringing[id]; ring(Object.keys(ringing).length > 0); renderCalls();
    if (missed) toast('📞 Missed call: ' + (caller || 'unknown') + ' (' + live[accId].name + ')');
  }
}
function toast(t) {
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = t;
  document.body.appendChild(d); setTimeout(() => d.remove(), 15000); d.onclick = () => d.remove();
}
let audioCtx = null, ringTimer = null;
function ring(on) {
  clearInterval(ringTimer); ringTimer = null;
  if (!on) return;
  const beep = () => {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.25].forEach((t) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = 880; g.gain.value = 0.15; o.connect(g); g.connect(audioCtx.destination);
        o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.18);
      });
    } catch (e) {}
  };
  beep(); ringTimer = setInterval(beep, 1500);
}
function notify(title, body) {
  try { if (window.Notification && Notification.permission === 'granted' && document.hidden) new Notification(title, { body }); } catch (e) {}
}
function renderCalls() {
  const ids = Object.keys(ringing);
  $('callBox').classList.toggle('hidden', !ids.length);
  $('callBox').innerHTML = ids.map((id) => {
    const r = ringing[id], d = calls[id] || {};
    const taker = '<button data-take="' + esc(id) + '">✔ I’ll take it</button>';
    return `<div class="call"><span class="callico">📞</span><div><b>${esc(r.caller)} is calling</b><div class="small">to account ${esc((live[r.acc] && live[r.acc].name) || '')} · answer on your phone</div></div><div class="sp"></div>${taker}</div>`;
  }).join('');
  $('callBox').querySelectorAll('[data-take]').forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.take, r = ringing[id]; const now = Date.now();
      setDoc(doc(db, 'calls', id), { takenBy: me.name, takenUid: me.uid, takenAt: now, ...(r ? { acc: r.acc, accName: (live[r.acc] && live[r.acc].name) || '', caller: r.caller, callerId: r.callerId, at: r.at, state: 'taken' } : {}) }, { merge: true }).catch((e) => alert(friendly(e)));
      delete ringing[id]; ring(Object.keys(ringing).length > 0); renderCalls();
      if (!r || !r.callerId) return;
      // звонок становится задачей «в работе» у этого сотрудника, как запрос в чате
      const it = { k: key(r.acc, r.callerId), acc: r.acc, chatId: r.callerId, title: r.caller, kind: 'private' };
      try {
        await claimTask(it, false, { type: 'call', callId: id, requestAt: r.at, firstReplyAt: now, responseSec: Math.round((now - r.at) / 1000) });
        tab('queue'); document.querySelector('[data-mode=mine]').click();
        openChat(it.k, it);
      } catch (e) { alert(friendly(e)); }
    };
  });
}

/* ---------------- очередь ---------------- */
const queue = {};   // key acc_chat -> item
let claims = {};    // key -> {uid, name, at}
let current = null; // ключ открытого чата

const key = (acc, chat) => acc + '_' + chat;
// Группы: любое входящее сообщение идёт в «Новые», если руководитель не скрыл группу.
let groupFlags = {};   // key -> {working, hidden}
let skips = {};        // key -> {lastId, at, name}
const groupIsRequest = (k) => !(groupFlags[k] && (groupFlags[k].hidden || groupFlags[k].internal));
const isInternal = (k) => !!(groupFlags[k] && groupFlags[k].internal);
const isStrict = (k) => !!(groupFlags[k] && groupFlags[k].strict);
const hasStrictAccess = () => me && (me.role === 'admin' || me.strict === true);
const isTrivial = (m) => !!m.sticker || (!m.media && TRIVIAL.test(m.message || ''));
const titleOf = (e) => (e && (e.title || [e.firstName, e.lastName].filter(Boolean).join(' ') || e.username)) || 'No name';

// Запасной вариант: каждые 15 секунд сверяем последние чаты, если Telegram не прислал обновление
const lastTop = {};   // key -> id последнего сообщения
async function poll(accId) {
  const L = live[accId]; if (!L) return;
  try {
    for await (const d of L.c.iterDialogs({ limit: 40 })) {
      const m = d.message, e = d.entity; if (!m || !e) continue;
      const k = key(accId, String(d.id));
      const prev = lastTop[k]; lastTop[k] = m.id;
      if (prev === undefined || prev >= m.id) continue;   // ничего нового
      if (d.isUser) {
        if (e.bot || e.self || String(e.id) === '777000') continue;
        if (m.out) resolve(k, m.date);
        else if (!isTrivial(m)) {
          if (!queue[k]) {
            // найти первое сообщение после нашего последнего ответа
            const msgs = await L.c.getMessages(e, { limit: 20 });
            let first = null, last = null, cnt = 0;
            for (const x of msgs) { if (x.out) break; if (x.className !== 'Message' || isTrivial(x)) continue; first = x; cnt++; if (!last) last = x; }
            if (first) upsert(accId, String(d.id), e, 'private', first, last, cnt);
          } else upsert(accId, String(d.id), e, 'private', m, m, 1);
        }
      } else if (d.isGroup) {
        if (groups[k]) { groups[k].date = m.date; groups[k].preview = groupPreview(m); groups[k].unread = d.unreadCount || 0; groups[k].ment = d.unreadMentionsCount || 0; }
        else if (groupsLoaded) groups[k] = { k, acc: accId, chatId: String(d.id), entity: e, kind: 'group', title: titleOf(e), date: m.date, preview: groupPreview(m), unread: d.unreadCount || 0, ment: d.unreadMentionsCount || 0 };
        renderGroups();
        if (m.out) resolve(k, m.date);
        else if (m.mentioned || (groupIsRequest(k) && !isTrivial(m))) upsert(accId, String(d.id), e, 'group', m, m, 1);
      }
      if (current === k) loadChat();
    }
    await verifyQueue(accId);
    renderQueue(); renderChatHead();
  } catch (e) {
    if (/FLOOD/.test((e && e.errorMessage) || '')) await sleep(((e.seconds || 10) + 1) * 1000);
  }
  setTimeout(() => poll(accId), 15000);
}
const verifyT = {};
function soonVerify(accId) {   // кто-то прочитал/ответил в официальном Telegram — сверяем через секунду
  clearTimeout(verifyT[accId]);
  verifyT[accId] = setTimeout(() => verifyQueue(accId).then(() => { renderQueue(); renderChatHead(); }).catch(() => {}), 1200);
}
// Сверка «New»: если в чате уже ответили (с любого компьютера или телефона) — убираем сразу, без «refresh»
async function verifyQueue(accId) {
  const L = live[accId]; if (!L) return;
  const items = Object.values(queue).filter((i) => i.acc === accId && i.entity && i.entity.id != null).slice(0, 80);
  if (!items.length) return;
  const peers = [];
  for (const i of items) { try { peers.push(new Api.InputDialogPeer({ peer: await L.c.getInputEntity(i.entity) })); } catch (e) {} }
  if (!peers.length) return;
  const r = await L.c.invoke(new Api.messages.GetPeerDialogs({ peers }));
  const tops = new Map(); for (const m of r.messages || []) tops.set(peerKey(m.peerId) + ':' + m.id, m);
  for (const d of r.dialogs || []) {
    const pk = peerKey(d.peer), k = key(accId, pk), it = queue[k]; if (!it) continue;
    const top = tops.get(pk + ':' + d.topMessage); if (!top) continue;
    if (top.out) { resolve(k, top.date); if (current === k) renderChatHead(); continue; }
    if (isTrivial(top) && it.checked !== top.id) {   // «ok/спасибо» после нашего ответа — смотрим глубже
      it.checked = top.id;
      try {
        const ms = await L.c.getMessages(it.entity, { limit: 15 });
        for (const x of ms) { if (x.out) { resolve(k, x.date); break; } if (x.className === 'Message' && !isTrivial(x)) break; }
      } catch (e) {}
    }
  }
}
async function scan(accId) {
  const L = live[accId]; if (!L) return;
  note('qMsg', 'Loading chats of “' + esc(L.name) + '”…');
  const since = nowSec() - RECENT_SEC;
  const groups = [];
  for await (const dlg of L.c.iterDialogs({ limit: 400 })) {
    if (!dlg.date || dlg.date < since) break;   // диалоги идут от новых к старым
    const e = dlg.entity;
    if (dlg.isUser) {
      if (!e || e.bot || e.self || String(e.id) === '777000') continue;
      if (!dlg.message || dlg.message.out) continue;
      const msgs = await L.c.getMessages(e, { limit: 30 });
      let first = null, cnt = 0, last = null;
      for (const m of msgs) {                       // от новых к старым
        if (m.out) break;
        if (m.className !== 'Message' || isTrivial(m)) continue;
        first = m; cnt++; if (!last) last = m;
      }
      if (first && first.date >= since) upsert(accId, String(dlg.id), e, 'private', first, last, cnt);
    } else if (dlg.isGroup) {
      const gk = key(accId, String(dlg.id));
      if (groupIsRequest(gk) && dlg.message && !dlg.message.out && !isTrivial(dlg.message) && dlg.date >= nowSec() - 6 * 3600) {
        const msgs = await L.c.getMessages(e, { limit: 30 });
        let first = null, cnt = 0, last = null;
        for (const m of msgs) { if (m.out) break; if (m.className !== 'Message' || isTrivial(m)) continue; first = m; cnt++; if (!last) last = m; }
        if (first && first.date >= since) upsert(accId, String(dlg.id), e, 'group', first, last, cnt);
        await sleep(150);
      } else groups.push(dlg);
    }
  }
  renderQueue();
  // упоминания в группах
  for (let i = 0; i < groups.length; i++) {
    const dlg = groups[i];
    note('qMsg', 'Checking group mentions of “' + esc(L.name) + '”: ' + (i + 1) + ' of ' + groups.length);
    try {
      const ments = [];
      for await (const m of L.c.iterMessages(dlg.entity, { filter: new Api.InputMessagesFilterMyMentions(), limit: 10 })) {
        if (m.date < since) break; ments.push(m);
      }
      if (!ments.length) continue;
      const mine = await L.c.getMessages(dlg.entity, { fromUser: 'me', limit: 1 });
      const lastOut = mine.length ? mine[0].date : 0;
      const open = ments.filter((m) => m.date > lastOut && !m.out);
      if (open.length) upsert(accId, String(dlg.id), dlg.entity, 'group', open[open.length - 1], open[0], open.length);
    } catch (e) { if (/FLOOD/.test(e.errorMessage || '')) { await sleep(((e.seconds || 10) + 1) * 1000); i--; } }
    if (i % 5 === 4) { renderQueue(); await sleep(300); }
  }
  note('qMsg', '');
  renderQueue();
}

function upsert(acc, chatId, entity, kind, first, last, cnt) {
  const k = key(acc, chatId);
  if (isInternal(k)) return;   // внутренние чаты команды никогда не считаются
  const it = queue[k];
  if (it) { it.count += cnt; it.lastAt = last.date; it.lastId = last.id; it.preview = preview(last); }
  else { queue[k] = { k, acc, chatId, entity, kind, title: titleOf(entity), firstAt: first.date, firstId: first.id, lastAt: last.date, lastId: last.id, count: cnt, preview: preview(last) }; teamIncoming(queue[k]); }
}
function preview(m) {
  if (m.message) return m.message.slice(0, 90);
  if (m.photo) return '[photo]'; if (m.voice) return '[voice]'; if (m.video) return '[video]'; if (m.document) return '[file]';
  return '[message]';
}

async function onNewMessage(accId, ev) {
  const m = ev.message; if (!m || m.className !== 'Message') return;
  const chatId = String(m.chatId);
  const k = key(accId, chatId);
  if (!(lastTop[k] >= m.id)) lastTop[k] = m.id;
  if (ev.isPrivate) {
    if (m.out) { if (queue[k]) resolve(k, m.date); }
    else {
      const chat = await m.getChat();
      if (!chat || chat.bot || String(chat.id) === '777000') return;
      if (isTrivial(m)) { if (current === k) loadChat(); return; }
      upsert(accId, chatId, chat, 'private', m, m, 1);
    }
  } else if (ev.isGroup) {
    touchGroup(accId, chatId, groups[k] ? null : await m.getChat(), m);
    if (m.out) { if (queue[k]) resolve(k, m.date); }
    else {
      const chat = groups[k] ? groups[k].entity : await m.getChat();
      if (m.mentioned || (groupIsRequest(k) && !isTrivial(m))) upsert(accId, chatId, chat, 'group', m, m, 1);
    }
  } else return;
  renderQueue();
  if (current === k) loadChat();
}

function resolve(k, outDate) {
  const it = queue[k];
  if (it && outDate && !claims[k]) teamReply(it, outDate);   // ответили из официального Telegram — считаем для команды
  delete queue[k];
}

/* аккаунты: цветная метка и фильтр */
let accFilter = LS.get('work.accFilter', 'all');
const ACC_COLORS = ['#017546', '#2563eb', '#c2410c', '#7c3aed', '#0e7490', '#be185d'];
function accColor(id) { const ids = saved.map((a) => a.id); const i = ids.indexOf(id); return ACC_COLORS[(i < 0 ? 0 : i) % ACC_COLORS.length]; }
function accName(id) { const a = saved.find((x) => x.id === id); return (live[id] && live[id].name) || (a && a.name) || ''; }
const accTag = (id) => saved.length ? `<span class="acc" style="--c:${accColor(id)}">${esc(accName(id))}</span>` : '';
const accOk = (id) => accFilter === 'all' || accFilter === id;
function renderAccBar() {
  const wrap = $('accWrap'); if (!wrap) return;
  wrap.classList.toggle('hidden', saved.length < 2);
  if (accFilter !== 'all' && !saved.some((a) => a.id === accFilter)) accFilter = 'all';
  const cur = saved.find((a) => a.id === accFilter);
  $('accSelName').textContent = cur ? cur.name : 'All accounts';
  $('accSelDot').style.background = cur ? accColor(cur.id) : 'conic-gradient(' + saved.map((a, i) => accColor(a.id) + ' ' + (i * 100 / saved.length) + '% ' + ((i + 1) * 100 / saved.length) + '%').join(',') + ')';
  $('accMenu').innerHTML = '<button class="mitem ' + (accFilter === 'all' ? 'on' : '') + '" data-acc="all"><i style="background:var(--mute)"></i>All accounts</button>' +
    saved.map((a) => `<button class="mitem ${accFilter === a.id ? 'on' : ''}" data-acc="${esc(a.id)}"><i style="background:${accColor(a.id)}"></i>${esc(a.name)}</button>`).join('');
  $('accMenu').querySelectorAll('[data-acc]').forEach((b) => { b.onclick = () => { accFilter = b.dataset.acc; LS.set('work.accFilter', accFilter); renderAccBar(); renderQueue(); renderGroups(); renderAllChats(); }; });
}
const GI = '<span class="gi"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="8" r="3.6"/><path d="M2 19c0-3.6 3.1-6 7-6s7 2.4 7 6v1H2z"/><circle cx="17" cy="9" r="2.8" opacity=".7"/><path d="M17.5 13c2.6.3 4.5 2.2 4.5 5v2h-4.4v-1c0-2.4-.8-4.4-2.3-5.6.7-.3 1.4-.4 2.2-.4z" opacity=".7"/></svg></span>';
const CI = '<span class="gi"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M3 10v4a1 1 0 0 0 1 1h2l5 4V5L6 9H4a1 1 0 0 0-1 1zm13.5 2A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg></span>';
const BI = '<span class="gi"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M11 2h2v3h4a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h4zM8.5 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm7 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM8 15v1.5h8V15zM1 10h2v5H1zm20 0h2v5h-2z"/></svg></span>';
const PIN = '<span class="pinic" title="Pinned in Telegram"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M14.5 2.5 21.5 9.5l-2 .8-4.2 4.2-.6 4.6-1.4 1.4-4-4-4.6 4.6H3.3v-1.4l4.6-4.6-4-4 1.4-1.4 4.6-.6 4.2-4.2z"/></svg></span>';
const sideQ = () => $('sideSearch').value.trim().toLowerCase();
function rowHtml(o) {
  const multi = saved.length > 1;
  return `<div class="qi ${o.cls || ''} ${current === o.k ? 'sel' : ''}" data-k="${esc(o.k)}" ${o.attrs || ''}>
    <div class="qa">${avatar(o.title, o.chatId)}${multi ? `<i class="accdot" style="--c:${accColor(o.acc)}" title="${esc(accName(o.acc))}"></i>` : ''}</div>
    <div class="qb"><div class="qt"><b>${o.kind === 'group' ? GI : o.kind === 'channel' ? CI : o.kind === 'bot' ? BI : ''}${esc(o.title)}</b>${o.right || ''}</div>
    <div class="qp"><span class="pv">${multi ? `<span class="accn" style="--c:${accColor(o.acc)}">${esc(accName(o.acc))}</span>` : ''}${o.preview || ''}</span>${o.badges || ''}</div>${o.sub ? '<div class="qc">' + o.sub + '</div>' : ''}</div></div>`;
}
function moveInk() {
  const b = document.querySelector('.tabs2 button.on'), ink = $('tabInk'); if (!b || !ink) return;
  ink.style.left = (b.offsetLeft + 14) + 'px'; ink.style.width = (b.offsetWidth - 28) + 'px';
}
window.addEventListener('resize', moveInk);
$('sideSearch').oninput = () => { renderQueue(); renderGroups(); renderAllChats(); };

/* деление чатов на части между сотрудниками */
let split = { parts: 1, overflowMin: 10 };
function partOf(chatId) {
  let h = 2166136261; const s = String(chatId).replace('-', '');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (h % split.parts) + 1;
}
// показывать ли запрос этому сотруднику: своя часть, или чужая, но ждёт слишком долго
function inMyPart(i, now) {
  if (!split.parts || split.parts < 2 || !me.part) return true;
  if (partOf(i.chatId) === me.part) return true;
  return now - i.firstAt >= (split.overflowMin || 10) * 60;
}

// пропущенный запрос скрыт у всех, пока в группе не напишут что-то новое
function isSkipped(i) { const sk = skips[i.k]; if (!sk) return false; if (i.lastId > sk.lastId) { if (i.firstAt * 1000 < sk.at) i.firstAt = Math.floor(sk.at / 1000); return false; } return true; }
function renderQueue() {
  if (!me) return;
  const now = nowSec();
  let items = Object.values(queue).sort((a, b) => a.firstAt - b.firstAt);
  items = items.filter((i) => !claims[i.k] && accOk(i.acc) && inMyPart(i, now) && !isSkipped(i) && !isInternal(i.k) && (!isStrict(i.k) || hasStrictAccess()));
  checkAlerts(items, now);
  $('qCount').textContent = items.length;
  $('newCount').textContent = items.length || '';
  renderMine();
  const sq = sideQ(); if (sq) items = items.filter((i) => (i.title || '').toLowerCase().includes(sq));
  $('queueList').innerHTML = items.length ? items.map((i) => {
    const w = now - i.firstAt, cl = claims[i.k];
    const lvl = w >= RED ? 'red' : w >= YELLOW ? 'yel' : '';
    const foreign = split.parts > 1 && me.part && partOf(i.chatId) !== me.part ? '<span class="tag closed">part ' + partOf(i.chatId) + ', waiting long</span> ' : '';
    return rowHtml({ k: i.k, title: i.title, chatId: i.chatId, kind: i.kind, acc: i.acc, cls: lvl, attrs: 'data-lvl="' + i.firstAt + '"',
      right: `<span class="wait" data-since="${i.firstAt}">${clock(w)}</span>`, preview: esc(i.preview), badges: i.count > 1 ? '<span class="cnt">' + i.count + '</span>' : '', sub: (isStrict(i.k) ? '<span class="tag star">⭐ difficult client</span>' : '') + foreign });
  }).join('') : '<div class="empty">' + (saved.length ? 'No new requests 🎉' : 'Connect Telegram on the “Telegram” tab.') + '</div>';
  $('queueList').querySelectorAll('.qi').forEach((el) => { el.onclick = () => openChat(el.dataset.k); });
}

/* ---------------- «Мои»: всё, что я взял или обработал за текущую смену ---------------- */
let myTasks = [];         // мои задачи за смену
let myShiftKey = '';
let myUnsub = null;
const shiftKeyNow = () => { const s = shiftOf(Date.now()); return s.day + '_' + s.name; };
function watchMine() {
  const sk = shiftKeyNow();
  if (sk === myShiftKey) return;
  myShiftKey = sk;
  if (myUnsub) myUnsub();
  myTasks = [];
  myUnsub = onSnapshot(query(collection(db, 'replies'), where('uid', '==', me.uid), where('doneShift', '==', sk)), (snap) => {
    countReads(snap); myTasks = []; snap.forEach((d) => myTasks.push({ id: d.id, ...d.data() }));
    renderMine();
  }, (e) => note('qMsg', friendly(e), true));
}
function mineItems() {
  const res = [], seen = new Set();
  const tasks = myTasks.slice().sort((a, b) => (b.claimAt || 0) - (a.claimAt || 0));
  for (const t of tasks) {
    const k = key(t.acc, t.chatId);
    let state = t.state || 'work';
    const cl = claims[k];
    if (state === 'work' && !(cl && cl.task === t.id)) state = cl && cl.uid !== me.uid ? 'moved' : 'done';
    res.push({ k, id: t.id, acc: t.acc, chatId: t.chatId, title: t.chat, kind: t.kind, state, at: Math.floor((t.claimAt || t.requestAt) / 1000), t, fresh: state === 'work' && !!queue[k] });
    seen.add(t.id);
  }
  for (const [k, c] of Object.entries(claims)) {   // взятые в прошлую смену и ещё не законченные
    if (c.uid !== me.uid || seen.has(c.task)) continue;
    const i = k.indexOf('_');
    res.unshift({ k, acc: k.slice(0, i), chatId: k.slice(i + 1), title: c.title || 'Chat', kind: c.kind || 'private', state: 'work', at: Math.floor(c.at / 1000), t: null, fresh: !!queue[k] });
  }
  res.sort((a, b) => (a.state === 'work' ? 0 : 1) - (b.state === 'work' ? 0 : 1));
  return res;
}
function renderMine() {
  if (!me || !myShiftKey) return;
  const items = mineItems();
  const done = items.filter((i) => i.state === 'done').length, work = items.filter((i) => i.state === 'work').length, closedN = items.filter((i) => i.state === 'closed').length;
  $('mineCount').textContent = work || '';
  $('mineSum').innerHTML = items.length ? `Done this shift: <b>${done}</b>${work ? ' · in progress: <b>' + work + '</b>' : ''}${closedN ? ' · closed without reply: ' + closedN + ' (not counted)' : ''}` : '';
  if (mode !== 'mine') return;
  const sq = sideQ();
  const shown = sq ? items.filter((i) => (i.title || '').toLowerCase().includes(sq)) : items;
  $('mineList').innerHTML = shown.length ? shown.map((i) => {
    const t = i.t || {};
    let st;
    const callTag = t.type === 'call' ? '<span class="tag new">📞 call</span> ' : '';
    if (i.state === 'work') st = '<span class="tag work">in progress <span data-since="' + i.at + '">' + clock(nowSec() - i.at) + '</span></span>' + (i.fresh ? ' <span class="tag new">💬 new message</span>' : '') + (t.firstReplyAt ? '' : ' <span class="tag closed">not replied yet</span>');
    else if (i.state === 'closed') st = '<span class="tag closed">no reply, not counted · ' + hm(Math.floor((t.finishAt || 0) / 1000)) + '</span>';
    else if (i.state === 'released') st = '<span class="tag closed">returned to “New”</span>';
    else if (i.state === 'moved') st = '<span class="tag closed">taken over by someone else</span>';
    else st = '<span class="tag done">✓ done ' + hm(Math.floor((t.finishAt || Date.now()) / 1000)) + (t.handleSec != null ? ' · work ' + dur(t.handleSec) : '') + (t.responseSec != null ? ' · replied in ' + dur(t.responseSec) : '') + '</span>';
    return rowHtml({ k: i.k, title: i.title, chatId: i.chatId, kind: i.kind, acc: i.acc, cls: i.state,
      attrs: `data-acc="${esc(i.acc)}" data-chat="${esc(i.chatId)}" data-title="${esc(i.title)}" data-kind="${esc(i.kind)}"`,
      right: `<span class="wait">${hm(i.at)}</span>`, preview: callTag + st });
  }).join('') : '<div class="empty">You haven’t taken anything this shift yet.<br><span class="small">Take a request from “New”: it will show up here and stay until the end of the shift.</span></div>';
  $('mineList').querySelectorAll('.qi').forEach((el) => {
    el.onclick = () => openChat(el.dataset.k, { k: el.dataset.k, acc: el.dataset.acc, chatId: el.dataset.chat, title: el.dataset.title, kind: el.dataset.kind });
  });
}
$('rescan').onclick = () => { for (const k of Object.keys(queue)) delete queue[k]; renderQueue(); Object.keys(live).forEach((a) => scan(a)); };

/* ---------------- группы: всегда в списке, только для чтения информации ---------------- */
let groups = {};      // key -> {k, acc, chatId, entity, title, date, preview, unread, ment}
let groupsLoaded = false;
const groupsDone = new Set();
async function loadGroups(only) {
  groupsLoaded = true;
  if (!Object.keys(groups).length) $('groupList').innerHTML = '<div class="empty">Loading groups…</div>';
  for (const accId of (only ? [only] : Object.keys(live))) {
    if (groupsDone.has(accId)) continue; groupsDone.add(accId);
    try {
      for await (const d of live[accId].c.iterDialogs({ limit: 500 })) {
        if (!d.isGroup || !d.entity) continue;
        const k = key(accId, String(d.id));
        groups[k] = { k, acc: accId, chatId: String(d.id), entity: d.entity, kind: 'group', title: titleOf(d.entity), date: d.date || 0, preview: d.message ? groupPreview(d.message) : '', unread: d.unreadCount || 0, ment: d.unreadMentionsCount || 0 };
      }
    } catch (e) { note('qMsg', friendly(e), true); }
  }
  renderGroups();
}
function groupPreview(m) { const who = m.out ? 'You' : (m.sender ? titleOf(m.sender) : ''); return (who ? who + ': ' : '') + preview(m); }
function touchGroup(accId, chatId, entity, m) {
  const k = key(accId, chatId); let g = groups[k];
  if (!g) { if (!entity) return; g = groups[k] = { k, acc: accId, chatId, entity, kind: 'group', title: titleOf(entity), unread: 0, ment: 0 }; }
  g.date = m.date; g.preview = groupPreview(m);
  if (!m.out && current !== k) { g.unread++; if (m.mentioned) g.ment++; }
  if (m.out) { g.unread = 0; g.ment = 0; }
  renderGroups();
}
function renderGroups() {
  const total = Object.values(groups).reduce((a, g) => a + (g.unread ? 1 : 0), 0);
  $('groupCount').textContent = total || '';
  if (mode !== 'groups') return;
  const q = sideQ();
  const list = Object.values(groups).filter((g) => accOk(g.acc) && (!q || g.title.toLowerCase().includes(q))).sort((a, b) => b.date - a.date);
  $('groupList').innerHTML = list.length ? list.map((g) => rowHtml({ k: g.k, title: g.title, chatId: g.chatId, kind: 'group', acc: g.acc,
      right: `<span class="wait">${g.date ? dayTime(g.date) : ''}</span>`, preview: esc(g.preview || ''),
      badges: (g.ment ? '<span class="cnt at">@</span>' : '') + (g.unread ? '<span class="cnt gray">' + g.unread + '</span>' : ''),
      sub: (isInternal(g.k) ? '<span class="tag int">🏠 internal, not counted</span>' : groupFlags[g.k] && groupFlags[g.k].hidden ? '<span class="tag closed">hidden from New</span>' : groupFlags[g.k] && groupFlags[g.k].working ? '<span class="tag done">work group</span>' : '') + (isStrict(g.k) ? '<span class="tag star">⭐ difficult client</span>' : '') })).join('') : '<div class="empty">No groups found</div>';
  $('groupList').querySelectorAll('.qi').forEach((el) => { el.onclick = () => openChat(el.dataset.k, groups[el.dataset.k]); });
}

/* ---------------- все чаты ---------------- */
let mode = 'queue';
let allChats = [];   // [{k, acc, chatId, entity, kind, title, date, preview, unread}]
document.querySelectorAll('[data-mode]').forEach((b) => {
  b.onclick = () => {
    mode = b.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('on', x === b));
    $('queueBox').classList.toggle('hidden', mode !== 'queue');
    $('allBox').classList.toggle('hidden', mode !== 'all');
    $('mineBox').classList.toggle('hidden', mode !== 'mine');
    $('queueList').classList.toggle('hidden', mode !== 'queue');
    $('allList').classList.toggle('hidden', mode !== 'all');
    $('mineList').classList.toggle('hidden', mode !== 'mine');
    $('groupBox').classList.toggle('hidden', mode !== 'groups');
    $('groupList').classList.toggle('hidden', mode !== 'groups');
    if (mode === 'groups') { if (!groupsLoaded) loadGroups(); else renderGroups(); }
    if (mode === 'mine') renderMine();
    if (mode === 'all') loadAllChats();
    moveInk();
  };
});
async function loadAllChats() {
  $('allList').innerHTML = '<div class="empty">Loading chats…</div>';
  const res = [];
  for (const accId of Object.keys(live)) {
    try {
      for await (const d of live[accId].c.iterDialogs({ limit: 150 })) {
        const e = d.entity; if (!e) continue;
        if (d.isUser && (e.self || String(e.id) === '777000')) continue;
        res.push({ k: key(accId, String(d.id)), acc: accId, chatId: String(d.id), entity: e, kind: d.isGroup ? 'group' : d.isChannel ? 'channel' : e.bot ? 'bot' : 'private', title: titleOf(e), date: d.date || 0, preview: d.message ? preview(d.message) : '', unread: d.unreadCount || 0, pinned: !!d.pinned, pinOrd: res.length });
      }
    } catch (e) { note('qMsg', friendly(e), true); }
  }
  allChats = res.sort((a, b) => (b.pinned - a.pinned) || (a.pinned ? a.pinOrd - b.pinOrd : b.date - a.date));   // закреплённые в Telegram — сверху
  renderAllChats();
}
function renderAllChats() {
  if (!$('allList')) return;
  const q = sideQ();
  const list = allChats.filter((c) => accOk(c.acc) && (!q || c.title.toLowerCase().includes(q))).slice(0, 200);
  $('allList').innerHTML = list.length ? list.map((c) => rowHtml({ k: c.k, title: c.title, chatId: c.chatId, kind: c.kind, acc: c.acc,
      right: `<span class="wait">${c.date ? dayTime(c.date) : ''}</span>`, preview: esc(c.preview), badges: (c.unread ? '<span class="cnt' + (c.kind === 'channel' ? ' gray' : '') + '">' + c.unread + '</span>' : '') + (c.pinned ? PIN : '') })).join('') : '<div class="empty">Nothing found</div>';
  $('allList').querySelectorAll('.qi').forEach((el) => { el.onclick = () => openChat(el.dataset.k, allChats.find((c) => c.k === el.dataset.k)); });
}

/* ---------------- вид чата ---------------- */
const COLORS = ['#e17076', '#7bc862', '#e5a64e', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774'];
const colorOf = (id) => COLORS[Math.abs(parseInt(String(id).slice(-6), 10) || 0) % COLORS.length];
const initials = (t) => (t || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const avatar = (title, id) => { const u = avaUrl.get(String(id)); return `<span class="ava${u ? ' img' : ''}" data-ava="${esc(String(id))}" style="background-color:${colorOf(id)}${u ? ';background-image:url(' + u + ')' : ''}">${esc(initials(title))}</span>`; };
/* фото профилей: маленькие (160px), по 2 за раз, хранятся в кеше браузера */
const avaUrl = new Map();   // chatId -> blob url | ''
const senderEnt = {};   // id отправителя в группе -> {acc, chatId, entity}
const avaBusy = new Set(); const avaQ = []; let avaActive = 0;
function avaPump() { while (avaActive < 2 && avaQ.length) { const j = avaQ.shift(); avaActive++; j().finally(() => { avaActive--; avaPump(); }); } }
function entFor(id) {
  const srcs = [openItem ? [openItem] : [], Object.values(queue), Object.values(groups), allChats, Object.values(senderEnt)];
  for (const s of srcs) for (const x of s) if (x && x.chatId === id && x.entity && x.entity.id != null && live[x.acc]) return x;
  return null;
}
function paintAva(id, u) { document.querySelectorAll('.ava[data-ava="' + id + '"]').forEach((el) => { el.style.backgroundImage = 'url(' + u + ')'; el.classList.add('img'); }); }
const avaKey = (id, pid) => new URL('./__ava/' + encodeURIComponent(id) + '_' + pid, location.href).href;
function hydrateAvas() {
  for (const el of document.querySelectorAll('.ava[data-ava]:not(.img)')) {
    const id = el.dataset.ava;
    if (avaUrl.has(id)) { const u = avaUrl.get(id); if (u) paintAva(id, u); continue; }
    if (avaBusy.has(id)) continue;
    const x = entFor(id); if (!x) continue;
    const ph = x.entity.photo;
    if (!ph || /Empty/.test(ph.className || '') || ph.photoId == null) { avaUrl.set(id, ''); continue; }
    const key = avaKey(id, String(ph.photoId));
    avaBusy.add(id);
    avaQ.push(async () => {
      try {
        let cache = null; try { cache = await caches.open('logix-ava'); } catch (e) {}
        let blob = null;
        if (cache) { const r = await cache.match(key); if (r) blob = await r.blob(); }
        if (!blob) {
          const buf = await live[x.acc].c.downloadProfilePhoto(x.entity, { isBig: false });
          if (buf && buf.length) { blob = new Blob([buf], { type: 'image/jpeg' }); if (cache) cache.put(key, new Response(blob)).catch(() => {}); }
        }
        const u = blob ? URL.createObjectURL(blob) : '';
        avaUrl.set(id, u); if (u) paintAva(id, u);
      } catch (e) { avaUrl.set(id, ''); }
      avaBusy.delete(id);
    });
    avaPump();
  }
}
let avaRaf = 0;
new MutationObserver(() => { if (!avaRaf) avaRaf = requestAnimationFrame(() => { avaRaf = 0; hydrateAvas(); }); }).observe(document.body, { childList: true, subtree: true });
const dayKey = (sec) => new Date(sec * 1000).toDateString();
function dayLabel(sec) {
  const d = new Date(sec * 1000), t = new Date();
  if (d.toDateString() === t.toDateString()) return 'Today';
  t.setDate(t.getDate() - 1); if (d.toDateString() === t.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-US', { day: 'numeric', month: 'long' });
}
const dayTime = (sec) => (dayKey(sec) === new Date().toDateString() ? hm(sec) : new Date(sec * 1000).toLocaleDateString('en-US', { day: 'numeric', month: 'short' }));
const size = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

let openItem = null;   // открытый чат (сохраняется, даже если запрос ушёл из очереди)
let replyTo = null;
let chatMsgs = [];
let stick = true;   // держать прокрутку внизу
$('msgs').addEventListener('scroll', () => {
  const b = $('msgs'); stick = b.scrollHeight - b.scrollTop - b.clientHeight < 80;
  if (stick && !windowed) newCnt = 0;
  updateToBottom();
  const ob = $('olderBtn');   // как в Telegram: долистал до верха — подгружаем старые
  if (b.scrollTop < 60 && !loadingOlder && ob && !ob.parentNode.classList.contains('hidden') && chatMsgs.length) { loadingOlder = true; loadChat(false, true).finally(() => { loadingOlder = false; }); }
});
let editing = null, readOut = 0, pinned = null, windowed = false, newCnt = 0, loadingOlder = false, typingUntil = 0, typingSent = 0;
const drafts = {};
function updateToBottom() { $('toBottom').classList.toggle('show', !stick || windowed); $('newCnt').textContent = newCnt || ''; }     // сообщения открытого чата, от старых к новым
const mediaCache = new Map();   // acc:chat:msg -> {url, name}

async function findEntity(it) {
  const a = allChats.find((c) => c.k === it.k); if (a) return a.entity;
  const L = live[it.acc]; if (!L) return null;
  try { return await L.c.getEntity(Number(it.chatId)); } catch (e) {}
  for await (const d of L.c.iterDialogs({ limit: 300 })) if (String(d.id) === it.chatId) return d.entity;
  return null;
}
function openChat(k, fromList) {
  const base = queue[k] || fromList; if (!base) return;
  if (openItem && openItem.k !== k) drafts[openItem.k] = $('replyText').value;
  current = k; openItem = { ...base };
  mobileOpen();
  if (!openItem.entity) {
    const it = openItem;
    $('chatPane').classList.remove('hidden'); $('chatEmpty').classList.add('hidden');
    $('msgs').innerHTML = '<div class="empty">Loading…</div>';
    findEntity(it).then((e) => { if (openItem !== it) return; if (!e) { $('msgs').innerHTML = '<div class="empty">Chat not found in this account.</div>'; return; } it.entity = e; openChat(k, it); });
    return;
  }
  replyTo = queue[k] && openItem.kind === 'group' ? openItem.lastId : null;
  chatMsgs = []; pending = []; editing = null; readOut = 0; pinned = null; windowed = false; newCnt = 0; typingUntil = 0;
  closeSearch(true); renderPin(); updateToBottom(); watchNote(); $('tplPop').classList.add('hidden');
  $('chatPane').classList.remove('hidden'); $('chatEmpty').classList.add('hidden');
  $('replyText').value = drafts[k] || ''; renderPending(); renderReplyBar();
  $('msgs').innerHTML = '<div class="empty">Loading…</div>';
  if (groups[k]) { groups[k].unread = 0; groups[k].ment = 0; renderGroups(); }
  unreadFrom = 0; unreadDone = false; exitPick();
  renderQueue(); if (mode === 'all') renderAllChats(); renderChatHead(); loadChat(true); loadMeta(true);
  $('replyText').focus();
}

function renderChatHead() {
  if (!openItem) return;
  const k = openItem.k, cl = claims[k], q = queue[k], mine = cl && cl.uid === me.uid;
  $('chatAva').innerHTML = avatar(openItem.title, openItem.chatId);
  $('chatTitle').innerHTML = (openItem.kind === 'group' ? GI : openItem.kind === 'channel' ? CI : openItem.kind === 'bot' ? BI : '') + esc(openItem.title) + ' ' + accTag(openItem.acc);
  let sub = openItem.kind === 'group' ? 'group' : '';
  const ca = Math.floor((cl ? cl.at : 0) / 1000);
  if (mine) sub = 'In progress <b data-since="' + ca + '">' + clock(nowSec() - ca) + '</b> · taken at ' + hm(ca);
  else if (q) sub = 'Waiting <b data-since="' + q.firstAt + '">' + clock(nowSec() - q.firstAt) + '</b> · since ' + hm(q.firstAt);
  if (!mine && !q) sub = statusOf(openItem);
  if (typingUntil > Date.now()) sub = '<span class="chstat">typing…</span>' + (sub ? ' · ' + sub : '');
  $('chatSub').innerHTML = sub;
  $('claimInfo').innerHTML = cl && !mine ? '🔒 Taken by <b>' + esc(cl.name) + '</b>' : '';
  $('claimBtn').classList.toggle('hidden', !!mine || (!q && !cl));
  $('claimBtn').textContent = cl ? 'Take over' : 'Take';
  $('finishBtn').classList.toggle('hidden', !mine);
  $('releaseBtn').classList.toggle('hidden', !mine);
  $('doneBtn').classList.toggle('hidden', !q || !!cl || openItem.kind === 'group');
  $('skipBtn').classList.toggle('hidden', !q || !!cl || openItem.kind !== 'group');
  const gf = groupFlags[k] || {};
  $('hideBtn').classList.toggle('hidden', me.role !== 'admin' || openItem.kind !== 'group');
  const adm = me.role === 'admin', intl = isInternal(k);
  $('strictBtn').classList.toggle('hidden', !adm); $('internalBtn').classList.toggle('hidden', !adm);
  $('strictBtn').textContent = isStrict(k) ? '⭐ Remove “difficult client”' : '⭐ Mark as difficult client';
  $('internalBtn').textContent = intl ? '🏠 Not internal (count again)' : '🏠 Mark as internal chat (never counted)';
  $('strictBar').classList.toggle('hidden', !isStrict(k));
  if (intl) { ['claimBtn', 'skipBtn', 'doneBtn', 'finishBtn', 'releaseBtn'].forEach((x) => $(x).classList.add('hidden')); }
  if (isStrict(k) && !hasStrictAccess() && !mine) $('claimBtn').classList.add('hidden');
  $('hideBtn').textContent = gf.hidden ? 'Return group to “New”' : 'Hide group from “New”';
  $('grpFlag').innerHTML = gf.internal ? '<span class="tag int">🏠 internal</span>' : openItem.kind === 'group' ? (gf.hidden ? '<span class="tag closed">hidden from “New”</span>' : gf.working ? '<span class="tag done">work group</span>' : '') : '';
}

/* Задача = один запрос от «Взял в работу» до «Закончил». Хранится в replies/{id}. */
const taskId = (k, reqId) => k + '_' + reqId;
async function claimTask(it, auto, extra) {
  const k = it.k, q = queue[k];
  const reqAt = extra && extra.requestAt ? extra.requestAt : q ? q.firstAt * 1000 : Date.now();
  const reqId = q ? q.firstId : Math.floor(Date.now() / 1000);
  const id = taskId(k, reqId) + '_' + me.uid;
  const at = Date.now(), s = shiftOf(reqAt);
  await setDoc(doc(db, 'replies', id), {
    uid: me.uid, name: me.name, acc: it.acc, accName: (live[it.acc] && live[it.acc].name) || '',
    chatId: it.chatId, chat: it.title, kind: it.kind, msgs: q ? q.count : 0,
    requestAt: reqAt, claimAt: at, autoClaim: !!auto, firstReplyAt: null, responseSec: null,
    finishAt: null, handleSec: null, closed: false, state: 'work',
    shift: s.name, shiftDay: s.day, doneShift: shiftKeyNow(), strict: isStrict(k),
    ...(extra || {}),
  });
  const c = { uid: me.uid, name: me.name, at, task: id, title: it.title, kind: it.kind };
  claims[k] = c;
  await setDoc(doc(db, 'claims', k), c);
  if (q) delete queue[k];
}
async function finishTask(k, closed) {
  const cl = claims[k]; if (!cl || cl.uid !== me.uid) return;
  const now = Date.now();
  let t = myTasks.find((x) => x.id === cl.task);
  if (!t && cl.task) { try { const d = await getDoc(doc(db, 'replies', cl.task)); if (d.exists()) t = d.data(); } catch (e) {} }
  const upd = { finishAt: now, handleSec: Math.round((now - cl.at) / 1000), state: closed ? 'closed' : 'done', closed: !!closed };
  if (t && !t.firstReplyAt && !closed) upd.closed = true, upd.state = 'closed';
  if (cl.task) await updateDoc(doc(db, 'replies', cl.task), upd).catch(() => {});
  if (cl.task) bumpDaily(upd.state === 'done' ? { handleSum: upd.handleSec, handleN: 1 } : { closed: 1 });
  await deleteDoc(doc(db, 'claims', k)).catch(() => {});
  delete queue[k];
}

$('skipBtn').onclick = async () => {
  const it = openItem, q = it && queue[it.k]; if (!q) return;
  const ref = doc(db, 'skips', it.k + '_' + q.lastId);
  try {
    if (!(await getDoc(ref).catch(() => null))?.exists())   // already skipped (other tab/PC) -> no second write
    await setDoc(ref, { uid: me.uid, name: me.name, acc: it.acc, accName: accName(it.acc), chatId: it.chatId, chat: it.title, firstId: q.firstId, lastId: q.lastId, count: q.count, requestAt: q.firstAt * 1000, at: Date.now(), shiftDay: shiftOf(Date.now()).day });
    skips[it.k] = { lastId: q.lastId, at: Date.now() };
    renderQueue(); renderChatHead();
  } catch (e) { alert(friendly(e)); }
};
$('hideBtn').onclick = async () => {
  const it = openItem; if (!it) return;
  const hidden = !(groupFlags[it.k] && groupFlags[it.k].hidden);
  try { await setDoc(doc(db, 'groupFlags', it.k), { hidden, title: it.title, hiddenBy: me.name, hiddenAt: Date.now() }, { merge: true }); if (hidden) delete queue[it.k]; }
  catch (e) { alert(friendly(e)); }
};
$('claimBtn').onclick = async () => {
  if (!openItem) return;
  const cl = claims[openItem.k];
  if (cl && cl.uid !== me.uid && !confirm('This chat is taken by ' + cl.name + '. Take it over?')) return;
  try { await claimTask(openItem); renderQueue(); renderChatHead(); }
  catch (e) { alert(friendly(e)); }
};
$('finishBtn').onclick = async () => {
  if (!openItem) return;
  await finishTask(openItem.k, false);
  renderQueue(); renderChatHead();
};
$('releaseBtn').onclick = async () => {
  if (!openItem || !confirm('Return this chat to “New” so someone else can take it?')) return;
  const cl = claims[openItem.k];
  if (cl && cl.task) await updateDoc(doc(db, 'replies', cl.task), { state: 'released', finishAt: Date.now(), closed: true }).catch(() => {});
  await deleteDoc(doc(db, 'claims', openItem.k)).catch(() => {});
};
$('doneBtn').onclick = async () => {
  if (!openItem) return;
  try { await claimTask(openItem); await finishTask(openItem.k, true); } catch (e) { alert(friendly(e)); }
  renderQueue(); renderChatHead();
};

async function loadChat(scrollDown, older) {
  const it = openItem; if (!it) return;
  const L = live[it.acc]; if (!L) { $('msgs').innerHTML = '<div class="empty">This account is not connected on this computer.</div>'; return; }
  const box = $('msgs');
  if (windowed && !older) {   // открыт старый кусок истории (поиск/цитата): не прыгаем, считаем новые
    if (!scrollDown) { newCnt++; updateToBottom(); return; }
    windowed = false; chatMsgs = [];
  }
  const prevMax = chatMsgs.length ? chatMsgs[chatMsgs.length - 1].id : 0;
  try {
    const opts = { limit: 40 };
    if (older && chatMsgs.length) opts.offsetId = chatMsgs[0].id;
    const got = (await L.c.getMessages(it.entity, opts)).filter((m) => m.className === 'Message' || m.className === 'MessageService');
    if (!openItem || openItem.k !== it.k) return;
    got.reverse();
    if (older) chatMsgs = got.concat(chatMsgs);
    else {   // свежая порция: сливаем с уже загруженными старыми
      const firstNew = got.length ? got[0].id : Infinity;
      chatMsgs = chatMsgs.filter((m) => m.id < firstNew).concat(got);
    }
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    const prevH = box.scrollHeight, prevTop = box.scrollTop;
    renderMsgs(older ? false : got.length === 40);
    if (older) box.scrollTop = box.scrollHeight - prevH + prevTop;
    else if (scrollDown || atBottom) { box.scrollTop = box.scrollHeight; stick = true; newCnt = 0; if (unreadFrom && !unreadDone) scrollToUnread(); }
    else if (prevMax) newCnt += got.filter((m) => m.id > prevMax && !m.out).length;
    updateToBottom();
    renderChatHead();
  } catch (e) { box.innerHTML = '<div class="warn pad">' + friendly(e) + '</div>'; }
}

function quoteOf(id) {
  const m = chatMsgs.find((x) => x.id === id);
  if (!m) return `<div class="quote" data-jump="${id}"><b>Reply</b><div>Show original message</div></div>`;
  const who = m.out ? 'You' : titleOf(m.sender);
  return `<div class="quote" data-jump="${id}"><b>${esc(who)}</b><div>${esc(preview(m))}</div></div>`;
}

function mediaHtml(m) {
  const id = esc(it_mkey(m));
  if (m.media && m.media.className === 'MessageMediaWebPage') {
    const w = m.media.webpage;
    if (!w || w.className !== 'WebPage' || !(w.title || w.description || w.siteName)) return '';
    return `<a class="wp" href="${esc(w.url || '')}" target="_blank" rel="noopener" style="display:block;text-decoration:none;color:inherit">${w.siteName ? '<b>' + esc(w.siteName) + '</b>' : ''}${w.title ? '<div class="wt">' + esc(w.title) + '</div>' : ''}${w.description ? '<div class="wd">' + esc(w.description) + '</div>' : ''}</a>`;
  }
  if (m.photo) {
    const big = (m.photo.sizes || []).filter((x) => x.w).sort((a, b) => b.w * b.h - a.w * a.h)[0];
    let w = 320, h = 240;
    if (big) { const k = Math.min(360 / big.w, 400 / big.h, 1.5); w = Math.round(big.w * k); h = Math.round(big.h * k); }
    return `<div class="media photo" data-media="${id}" style="width:${w}px;max-width:100%;aspect-ratio:${w}/${h}"><div class="ph shimmer"></div></div>`;
  }
  if (m.sticker) return `<div class="media sticker" data-media="${id}"><div class="ph">sticker</div></div>`;
  if (m.voice || m.audio) {
    const d = m.document; const a = (d.attributes || []).find((x) => x.className === 'DocumentAttributeAudio');
    return `<div class="media audio" data-media="${id}" data-play="1"><button class="round">▶</button><span>${m.voice ? 'Voice message' : esc(fileName(m))} · ${a ? dur(a.duration) : ''}</span></div>`;
  }
  if (m.video || m.gif || m.videoNote) {
    const a = (m.document.attributes || []).find((x) => x.className === 'DocumentAttributeVideo'), round = (a && a.roundMessage) || m.videoNote;
    return `<div class="media video${round ? ' round' : ''}" data-media="${id}" data-play="1"><div class="ph thumb"><button class="play">▶</button><span class="vinfo">${m.gif ? 'GIF' : (a ? dur(a.duration) + ' · ' : '') + size(+m.document.size)}</span></div></div>`;
  }
  if (m.document) return `<div class="media doc" data-media="${id}"><span class="fi">📄</span><span><b>${esc(fileName(m))}</b><br><span class="mute small">${size(+m.document.size)}</span></span><button class="ghost small" data-save="1">Download</button></div>`;
  if (m.geo) return `<div class="media"><a target="_blank" rel="noopener" href="https://maps.google.com/?q=${m.geo.lat},${m.geo.long}">📍 Location on map</a></div>`;
  if (m.contact) return `<div class="media">👤 ${esc(m.contact.firstName || '')} ${esc(m.contact.phoneNumber || '')}</div>`;
  if (m.media) return '<div class="media mute">[attachment]</div>';
  return '';
}
const it_mkey = (m) => openItem.acc + ':' + openItem.chatId + ':' + m.id;
function fileName(m) {
  const d = m.document; if (!d) return m.photo ? 'photo_' + m.id + '.jpg' : 'file_' + m.id;
  const a = (d.attributes || []).find((x) => x.className === 'DocumentAttributeFilename');
  if (a) return a.fileName;
  const ext = (d.mimeType || '').split('/')[1] || 'bin';
  return (m.voice ? 'voice_' : m.video ? 'video_' : 'file_') + m.id + '.' + ext.replace('mpeg', 'mp3').replace('quicktime', 'mov');
}

function renderMsgs(maybeMore) {
  const it = openItem, box = $('msgs');
  let h = '<div class="more"><button class="ghost small" id="olderBtn">Load earlier</button></div>';
  let lastDay = '', lastSender = '', sepDone = false;
  const grp = it.kind === 'group';
  const runKey = (x) => (!x || x.className !== 'Message' ? '' : x.out ? 'me' : String(x.senderId || '')) + '|' + (x ? dayKey(x.date) : '');
  chatMsgs.forEach((m, mi) => {
    const dk = dayKey(m.date);
    if (dk !== lastDay) { h += `<div class="day"><span>${dayLabel(m.date)}</span></div>`; lastDay = dk; lastSender = ''; }
    if (unreadFrom && !sepDone && !m.out && m.id > unreadFrom) { h += '<div class="unreadSep">Unread messages</div>'; sepDone = true; }
    if (m.className === 'MessageService') { h += `<div class="day svc"><span>${esc(svcText(m))}</span></div>`; lastSender = ''; return; }
    const sid = m.senderId ? String(m.senderId) : '';
    let mava = '';
    if (grp && !m.out) {
      if (m.sender && sid) senderEnt[sid] = { acc: it.acc, chatId: sid, entity: m.sender };
      if (runKey(chatMsgs[mi + 1]) !== runKey(m)) mava = `<span class="mava">${avatar(titleOf(m.sender), sid)}</span>`;
    }
    const isWp = m.media && m.media.className === 'MessageMediaWebPage';
    let who = '';
    if (it.kind === 'group' && !m.out && sid !== lastSender) who = `<div class="who" style="color:${colorOf(sid)}">${esc(titleOf(m.sender))}</div>`;
    lastSender = m.out ? 'me' : sid;
    const q = m.replyTo && m.replyTo.replyToMsgId ? quoteOf(m.replyTo.replyToMsgId) : '';
    const text = m.message ? '<div class="txt">' + hilite(linkify(esc(m.message))).replace(/\n/g, '<br>') + '</div>' : '';
    const fwd = m.fwdFrom ? '<div class="fwd small">↪ Forwarded</div>' : '';
    h += `<div class="msg ${m.out ? 'out' : 'in'}${grp && !m.out ? ' ga' : ''}${m.mentioned ? ' ment' : ''}${replyTo === m.id ? ' rt' : ''}${picking && picking.has(m.id) ? ' picked' : ''}" data-id="${m.id}">${mava}${who}${fwd}${q}${isWp ? '' : mediaHtml(m)}${text}${isWp ? mediaHtml(m) : ''}
      <div class="tm">${m.editDate && !m.editHide ? 'edited ' : ''}${hm(m.date)}${m.out ? tickHtml(m.id) : ''}</div>${rxHtml(m)}<button class="rbtn" title="Reply (double-click)" data-reply="${m.id}">↩</button></div>`;
  });
  box.innerHTML = h;
  $('olderBtn').onclick = () => loadChat(false, true);
  $('olderBtn').parentNode.classList.toggle('hidden', !maybeMore && chatMsgs.length < 40);
  box.querySelectorAll('[data-reply]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); setReply(+b.dataset.reply); }; });
  box.querySelectorAll('[data-jump]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); jumpTo(+b.dataset.jump); }; });
  box.querySelectorAll('[data-media]').forEach(hydrateMedia);
}
const linkify = (s) => s.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
function markReply() { $('msgs').querySelectorAll('.msg').forEach((el) => el.classList.toggle('rt', +el.dataset.id === replyTo)); }
function renderReplyBar() {
  keepBottom();
  if (editing) { const e = chatMsgs.find((x) => x.id === editing); $('replyBar').classList.remove('hidden'); $('replyBarText').innerHTML = '✏️ <b>Editing</b> ' + esc(e ? preview(e) : ''); return; }
  const m = replyTo && chatMsgs.find((x) => x.id === replyTo);
  $('replyBar').classList.toggle('hidden', !replyTo);
  $('replyBarText').innerHTML = replyTo ? ('↩ Reply to: <b>' + esc(m ? (m.out ? 'You' : titleOf(m.sender)) : '') + '</b> ' + esc(m ? preview(m) : '')) : '';
}
$('replyCancel').onclick = (e) => { e.preventDefault(); if (editing) { editing = null; $('replyText').value = ''; } else replyTo = null; renderReplyBar(); markReply(); };

/* загрузка медиа: не больше 2 одновременно */
let dlActive = 0; const dlQueue = [];
function dl(task) { return new Promise((res, rej) => { dlQueue.push({ task, res, rej }); pump(); }); }
function pump() {
  while (dlActive < 2 && dlQueue.length) {
    const j = dlQueue.shift(); dlActive++;
    j.task().then(j.res, j.rej).finally(() => { dlActive--; pump(); });
  }
}
function findMsg(mk) { const id = +mk.split(':').pop(); return chatMsgs.find((m) => m.id === id); }
async function getMedia(mk, opts) {
  const ck = mk + (opts && opts.thumb != null ? ':t' : '');
  if (mediaCache.has(ck)) return mediaCache.get(ck);
  const m = findMsg(mk); const L = live[openItem.acc]; if (!m || !L) throw new Error('no message');
  let how = '';
  const buf = await dl(async () => {
    if (m.photo && !(opts && opts.thumb != null)) {
      try { const b = await downloadPhotoFull(L.c, m.photo); how = photoInfo; return b; }
      catch (e) { how = 'fallback (' + ((e && (e.errorMessage || e.message)) || e) + ')'; return L.c.downloadMedia(m, {}); }
    }
    return L.c.downloadMedia(m, opts || {});
  });
  if (!buf || !buf.length) throw new Error('empty');
  const type = m.photo || (opts && opts.thumb != null) ? 'image/jpeg' : (m.document && m.document.mimeType) || 'application/octet-stream';
  const r = { url: URL.createObjectURL(new Blob([buf], { type })), name: fileName(m), how, bytes: buf.length };
  mediaCache.set(ck, r);
  return r;
}
// Фото в полном размере. Стандартная загрузка GramJS обрывается на первой части
// «прогрессивного» JPEG, и картинка получается мутной. Качаем сами до конца файла.
let photoInfo = '';
async function downloadPhotoFull(c, ph) {
  const sizes = (ph.sizes || []).filter((x) => x.className === 'PhotoSize' || x.className === 'PhotoSizeProgressive');
  if (!sizes.length) return c.downloadMedia({ photo: ph });
  sizes.sort((a, b) => a.w * a.h - b.w * b.h);
  const sz = sizes[sizes.length - 1];
  photoInfo = 'size ' + sz.type + ' ' + sz.w + '×' + sz.h + ' (variants: ' + (ph.sizes || []).map((x) => x.type || x.className).join(',') + ')';
  const total = sz.className === 'PhotoSizeProgressive' ? Math.max(...sz.sizes) : sz.size;
  const loc = new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: sz.type });
  const MB = 1048576;
  let sender = await c.getSender(ph.dcId);
  const parts = []; let got = 0;
  for (let guard = 0; got < total && guard < 200; guard++) {
    const offset = Math.floor(got / 1024) * 1024;
    let limit = MB - (offset % MB);
    limit = Math.min(limit, Math.ceil((total - offset) / 1024) * 1024 + 1024);
    limit = Math.min(limit, MB - (offset % MB));
    let r;
    try { r = await c.invokeWithSender(new Api.upload.GetFile({ location: loc, offset: bigInt(offset), limit, precise: true }), sender); }
    catch (e) { if (e.newDc) { sender = await c.getSender(e.newDc); continue; } throw e; }
    const b = r.bytes; if (!b || !b.length) break;
    const skip = got - offset;
    if (b.length <= skip) break;
    parts.push(b.slice(skip)); got += b.length - skip;
  }
  return Buffer.concat(parts);
}
function saveAs(r) { const a = document.createElement('a'); a.href = r.url; a.download = r.name; document.body.appendChild(a); a.click(); a.remove(); }

function hydrateMedia(el) {
  const mk = el.dataset.media; const m = findMsg(mk); if (!m) return;
  if (m.photo || m.sticker) {
    const animated = m.sticker && /tgsticker|webm/.test((m.document && m.document.mimeType) || '');
    if (animated) { getMedia(mk, { thumb: 0 }).then((r) => { el.innerHTML = `<img src="${r.url}" alt="sticker" draggable="false">`; }).catch(() => { el.innerHTML = '<div class="ph">sticker</div>'; }); return; }
    getMedia(mk).then((r) => {
      el.innerHTML = `<img src="${r.url}" alt="" draggable="false">` + (m.photo ? '<button class="save" title="Save">⬇</button>' : '');
      const img = el.querySelector('img'); img.onclick = () => openViewer(r, mk);
      el.classList.add('loaded');
      img.onload = () => { if (stick) $('msgs').scrollTop = $('msgs').scrollHeight; };
      const s = el.querySelector('.save'); if (s) s.onclick = (e) => { e.stopPropagation(); saveAs(r); };
    }).catch(() => { el.innerHTML = '<div class="ph">failed to load</div>'; });
    return;
  }
  if (m.voice || m.audio) {
    el.querySelector('button').onclick = async () => {
      el.querySelector('button').textContent = '…';
      try {
        const r = await getMedia(mk), rate = +LS.get('work.voiceRate', 1) || 1;
        el.innerHTML = `<audio controls autoplay src="${r.url}"></audio><button class="spd" title="Playback speed">${rate}x</button><button class="ghost small sv" title="Save">⬇</button>`;
        const au = el.querySelector('audio'); au.playbackRate = rate;
        el.querySelector('.sv').onclick = () => saveAs(r);
        el.querySelector('.spd').onclick = (e) => { const n = { 1: 1.5, 1.5: 2, 2: 1 }[au.playbackRate] || 1; au.playbackRate = n; LS.set('work.voiceRate', n); e.target.textContent = n + 'x'; };
      }
      catch (e) { el.querySelector('button').textContent = '!'; }
    };
    return;
  }
  if (m.video || m.gif) {
    getMedia(mk, { thumb: 0 }).then((t) => { const ph = el.querySelector('.ph'); if (ph) { ph.style.backgroundImage = `url(${t.url})`; ph.classList.add('thumb'); } }).catch(() => {});
    const play = async () => {
      const b = el.querySelector('.play'); if (b) b.textContent = '…';
      try { const r = await getMedia(mk); el.innerHTML = `<video ${m.gif ? 'autoplay loop muted playsinline' : 'controls autoplay'} src="${r.url}"></video><button class="save" title="Save">⬇</button>`; el.querySelector('.save').onclick = (e) => { e.stopPropagation(); saveAs(r); }; }
      catch (e) { if (b) b.textContent = '!'; }
    };
    el.querySelector('.ph').onclick = (e) => { if (picking) return; e.stopPropagation(); play(); };
    if (m.gif && +m.document.size < 4e6) play();
    return;
  }
  if (m.document) {
    const b = el.querySelector('[data-save]');
    b.onclick = async () => { b.textContent = 'Loading…'; try { saveAs(await getMedia(mk)); b.textContent = 'Download'; } catch (e) { b.textContent = 'Error'; } };
  }
}
/* просмотр фото: на весь экран, листание стрелками, увеличение по клику */
let vList = [], vIdx = 0, vZoom = false;
function openViewer(r, mk) {
  vList = chatMsgs.filter((m) => m.photo).map((m) => it_mkey(m));
  vIdx = Math.max(0, vList.indexOf(mk));
  $('viewer').classList.remove('hidden');
  requestAnimationFrame(() => $('viewer').classList.add('show'));
  showViewer(r, mk);
}
function showViewer(r, mk) {
  vZoom = false; $('viewer').classList.remove('zoom');
  const img = $('viewerImg');
  img.classList.remove('in'); img.src = r.url;
  img.onload = () => { img.classList.add('in'); $('viewerInfo').textContent = img.naturalWidth + '×' + img.naturalHeight + ' · ' + size(r.bytes || 0); };
  const m = findMsg(mk);
  $('viewerCap').textContent = m ? ((m.out ? 'You' : titleOf(m.sender)) + ' · ' + dayLabel(m.date) + ' ' + hm(m.date)) : '';
  $('vCount').textContent = vList.length > 1 ? (vIdx + 1) + ' of ' + vList.length : '';
  $('vPrev').classList.toggle('hidden', vIdx <= 0);
  $('vNext').classList.toggle('hidden', vIdx >= vList.length - 1);
  $('viewerSave').onclick = (e) => { e.stopPropagation(); saveAs(r); };
  $('viewerOpen').onclick = (e) => { e.stopPropagation(); window.open(r.url, '_blank'); };
}
async function stepViewer(d) {
  const ni = vIdx + d; if (ni < 0 || ni >= vList.length) return;
  vIdx = ni; const mk = vList[ni];
  try { showViewer(await getMedia(mk), mk); } catch (e) {}
}
function closeViewer() { $('viewer').classList.remove('show'); setTimeout(() => $('viewer').classList.add('hidden'), 150); }
$('viewer').onclick = (e) => { if (e.target.id === 'viewer' || e.target.id === 'vStage') closeViewer(); };
$('viewerImg').onclick = (e) => { e.stopPropagation(); vZoom = !vZoom; $('viewer').classList.toggle('zoom', vZoom); };
$('viewerClose').onclick = (e) => { e.stopPropagation(); closeViewer(); };
$('vPrev').onclick = (e) => { e.stopPropagation(); stepViewer(-1); };
$('vNext').onclick = (e) => { e.stopPropagation(); stepViewer(1); };
document.addEventListener('keydown', (e) => {
  if ($('viewer').classList.contains('hidden')) return;
  if (e.key === 'Escape') closeViewer();
  if (e.key === 'ArrowLeft') stepViewer(-1);
  if (e.key === 'ArrowRight') stepViewer(1);
});


/* ---------------- вложения и голосовые ---------------- */
let pending = [];   // File[]
function addFiles(list) { for (const f of list) if (f && f.size) pending.push(f); renderPending(); }
function keepBottom() { if (stick) requestAnimationFrame(() => { $('msgs').scrollTop = $('msgs').scrollHeight; }); }
function renderPending() {
  keepBottom();
  $('pending').classList.toggle('hidden', !pending.length);
  $('pending').innerHTML = pending.map((f, i) => {
    const img = /^image\//.test(f.type) ? `<img src="${URL.createObjectURL(f)}">` : '<span class="fi">📄</span>';
    return `<span class="pf">${img}<span class="small">${esc(f.name)}<br><span class="mute">${size(f.size)}</span></span><a href="#" data-rm="${i}">✕</a></span>`;
  }).join('');
  $('pending').querySelectorAll('[data-rm]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); pending.splice(+a.dataset.rm, 1); renderPending(); }; });
}
$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = () => { addFiles($('fileInput').files); $('fileInput').value = ''; };
$('replyText').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData && e.clipboardData.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files.map((f, i) => (f.name && f.name !== 'image.png') ? f : new File([f], 'screenshot_' + Date.now() + '_' + i + '.png', { type: f.type }))); }
});
const cp = $('chatPane');
cp.addEventListener('dragover', (e) => { e.preventDefault(); cp.classList.add('drop'); });
cp.addEventListener('dragleave', (e) => { if (e.target === cp) cp.classList.remove('drop'); });
cp.addEventListener('drop', (e) => { e.preventDefault(); cp.classList.remove('drop'); addFiles(e.dataTransfer.files); });

let rec = null, recStart = 0, recTimer = null, recCancel = false;
$('micBtn').onclick = async () => {
  if (rec) return;
  try {
    rec = new Recorder({ encoderPath: 'encoderWorker.min.js', encoderApplication: 2048, numberOfChannels: 1, encoderSampleRate: 48000, streamPages: false });
    recCancel = false;
    rec.ondataavailable = (arr) => {
      const secs = Math.max(1, Math.round((Date.now() - recStart) / 1000));
      const r = rec; rec = null; try { r.close(); } catch (e) {}
      if (recCancel) return;
      sendVoice(new File([arr], 'voice.ogg', { type: 'audio/ogg' }), secs);
    };
    await rec.start();
    recStart = Date.now();
    $('recBar').classList.remove('hidden'); $('composer').classList.add('hidden');
    recTimer = setInterval(() => { const s = Math.round((Date.now() - recStart) / 1000); $('recTime').textContent = Math.floor(s / 60) + ':' + pad(s % 60); }, 250);
  } catch (e) { rec = null; alert('No microphone access. Allow it in the browser (icon left of the address bar).'); }
};
function stopRec(cancel) {
  recCancel = cancel; clearInterval(recTimer); $('recTime').textContent = '0:00';
  $('recBar').classList.add('hidden'); $('composer').classList.remove('hidden');
  if (rec) rec.stop();
}
$('recSend').onclick = () => stopRec(false);
$('recCancel').onclick = () => stopRec(true);

function progress(p) { $('upProgress').classList.toggle('hidden', p == null); if (p != null) $('upProgress').textContent = 'Sending… ' + Math.round(p * 100) + '%'; }

/* ---------- v17: чат как в Telegram Desktop ---------- */
function tickHtml(id) { const r = id <= readOut; return `<span class="tk${r ? '' : ' one'}" data-tk="${id}">${r ? '✓✓' : '✓'}</span>`; }
function paintTicks() { $('msgs').querySelectorAll('[data-tk]').forEach((el) => { const r = +el.dataset.tk <= readOut; el.textContent = r ? '✓✓' : '✓'; el.classList.toggle('one', !r); }); }
function rxHtml(m) {
  const res = m.reactions && m.reactions.results; if (!res || !res.length) return '';
  return '<div class="rx">' + res.map((r) => {
    const emo = r.reaction && r.reaction.emoticon; const mine = r.chosenOrder != null;
    return `<button class="${mine ? 'me' : ''}" ${emo ? `data-rx="${m.id}" data-emo="${esc(emo)}"` : 'disabled'}>${esc(emo === '❤' ? '❤️' : emo || '★')} ${r.count}</button>`;
  }).join('') + '</div>';
}
function myReacts(m) { const res = (m && m.reactions && m.reactions.results) || []; return res.filter((r) => r.chosenOrder != null && r.reaction && r.reaction.emoticon).map((r) => r.reaction.emoticon); }
async function react(id, emo) {
  const it = openItem, L = it && live[it.acc]; if (!L) return;
  const m = chatMsgs.find((x) => x.id === id); const has = myReacts(m).includes(emo);
  try { await L.c.invoke(new Api.messages.SendReaction({ peer: it.entity, msgId: id, reaction: has ? [] : [new Api.ReactionEmoji({ emoticon: emo })] })); refreshMsgs([id]); }
  catch (e) { toast(/REACTION/.test(e.errorMessage || '') ? 'Reactions are not allowed in this chat.' : friendly(e)); }
}
function svcText(m) {
  const a = m.action || {}, who = m.out ? 'You' : (m.sender ? titleOf(m.sender) : 'Someone');
  switch (a.className) {
    case 'MessageActionPhoneCall': return (m.out ? '📞 Outgoing call' : '📞 Incoming call') + (a.duration ? ' · ' + dur(a.duration) : ' · missed');
    case 'MessageActionPinMessage': return who + ' pinned a message';
    case 'MessageActionChatAddUser': return who + ' added a member';
    case 'MessageActionChatJoinedByLink': case 'MessageActionChatJoinedByRequest': return who + ' joined the group';
    case 'MessageActionChatDeleteUser': return who + ' left the group';
    case 'MessageActionChatEditTitle': return who + ' renamed the group to “' + a.title + '”';
    case 'MessageActionChatEditPhoto': return who + ' changed the group photo';
    case 'MessageActionChatCreate': case 'MessageActionChannelCreate': return who + ' created the group';
    default: return 'service message';
  }
}
function statusOf(it) {
  if (it.kind === 'group') { const n = it.entity && it.entity.participantsCount; return n ? n + ' members' : 'group'; }
  if (it.kind === 'channel') { const n = it.entity && it.entity.participantsCount; return n ? n + ' subscribers' : 'channel'; }
  if (it.kind === 'bot') return 'bot';
  const st = it.entity && it.entity.status; if (!st) return '';
  if (st.className === 'UserStatusOnline') return '<span class="chstat">online</span>';
  if (st.className === 'UserStatusOffline') return 'last seen ' + (dayKey(st.wasOnline) === new Date().toDateString() ? 'at ' + hm(st.wasOnline) : dayTime(st.wasOnline) + ' ' + hm(st.wasOnline));
  if (st.className === 'UserStatusRecently') return 'last seen recently';
  if (st.className === 'UserStatusLastWeek') return 'last seen within a week';
  return '';
}
let searchQ = '', sRes = [], sIdx = -1, sTimer = null;
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function hilite(html) {
  if (!searchQ) return html;
  const re = new RegExp(reEsc(esc(searchQ)), 'gi');
  return html.replace(/(<[^>]+>)|([^<]+)/g, (a, tag, txt) => (tag ? tag : txt.replace(re, '<mark>$&</mark>')));
}
function rerender() {
  const box = $('msgs'), top = box.scrollTop, atB = stick;
  renderMsgs(chatMsgs.length >= 40);
  box.scrollTop = atB ? box.scrollHeight : top;
}
async function refreshMsgs(ids) {
  const it = openItem, L = it && live[it.acc]; if (!L) return;
  try {
    const got = await L.c.getMessages(it.entity, { ids });
    if (openItem !== it) return;
    let ch = false;
    got.forEach((n, i) => {
      const j = chatMsgs.findIndex((x) => x.id === ids[i]); if (j < 0) return;
      if (n && (n.className === 'Message' || n.className === 'MessageService')) chatMsgs[j] = n; else chatMsgs.splice(j, 1);
      ch = true;
    });
    if (ch) rerender();
  } catch (e) {}
}
async function loadMeta(first) {
  const it = openItem, L = it && live[it.acc]; if (!L || !it.entity) return;
  try {
    const r = await L.c.invoke(new Api.messages.GetPeerDialogs({ peers: [new Api.InputDialogPeer({ peer: await L.c.getInputEntity(it.entity) })] }));
    if (openItem !== it) return;
    const d = r.dialogs && r.dialogs[0]; if (d) { readOut = d.readOutboxMaxId || 0; paintTicks(); }
    if (first && d && d.unreadCount > 0 && d.readInboxMaxId) { unreadFrom = d.readInboxMaxId; if (chatMsgs.length) { rerender(); scrollToUnread(); } }
    const u = (r.users || []).find((x) => String(x.id) === it.chatId); if (u && it.kind !== 'group') { it.entity.status = u.status; renderChatHead(); }
  } catch (e) {}
  try {
    const p = await L.c.getMessages(it.entity, { filter: new Api.InputMessagesFilterPinned(), limit: 1 });
    if (openItem !== it) return; pinned = p[0] || null; renderPin();
  } catch (e) {}
  if (first) L.c.markAsRead(it.entity).catch(() => {});
}
function renderPin() {
  $('pinBar').classList.toggle('hidden', !pinned);
  if (pinned) $('pinText').textContent = preview(pinned);
}
$('pinBar').onclick = (e) => { if (e.target.closest('#pinClose')) return; if (pinned) jumpTo(pinned.id); };
$('pinClose').onclick = async (e) => {
  e.stopPropagation(); const it = openItem, L = it && live[it.acc]; if (!L || !pinned) return;
  if (!confirm('Unpin this message for everyone?')) return;
  try { await L.c.unpinMessage(it.entity, pinned.id); loadMeta(); } catch (x) { alert(friendly(x)); }
};
async function jumpTo(id) {
  const box = $('msgs'); let t = box.querySelector('.msg[data-id="' + id + '"]');
  if (!t) {
    const it = openItem, L = it && live[it.acc]; if (!L) return;
    try {
      const got = (await L.c.getMessages(it.entity, { offsetId: id + 1, addOffset: -20, limit: 40 })).filter((m) => m.className === 'Message' || m.className === 'MessageService');
      if (openItem !== it || !got.length) return;
      chatMsgs = got.reverse(); windowed = chatMsgs[chatMsgs.length - 1].id < (lastTop[it.k] || Infinity);
      renderMsgs(true); t = box.querySelector('.msg[data-id="' + id + '"]');
    } catch (e) { return; }
  }
  if (!t) return;
  t.scrollIntoView({ block: 'center', behavior: 'smooth' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1400);
  setTimeout(() => { const b = $('msgs'); stick = b.scrollHeight - b.scrollTop - b.clientHeight < 80; updateToBottom(); }, 400);
}
$('toBottom').onclick = () => {
  newCnt = 0;
  if (windowed) { windowed = false; chatMsgs = []; loadChat(true); }
  else $('msgs').scrollTo({ top: $('msgs').scrollHeight, behavior: 'smooth' });
  updateToBottom();
};
function setReply(id) { editing = null; replyTo = id; renderReplyBar(); markReply(); $('replyText').focus(); }
const canEdit = (m) => m.out && !m.fwdFrom && (m.message || m.media) && Date.now() / 1000 - m.date < 48 * 3600;
function startEdit(m) {
  if (!openItem) return;
  if (!editing) drafts[openItem.k] = $('replyText').value;
  editing = m.id; replyTo = null; $('replyText').value = m.message || ''; renderReplyBar(); markReply();
  const ta = $('replyText'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}
// поиск по чату
function openSearch() { if (!openItem) return; $('searchBar').classList.remove('hidden'); $('searchIn').focus(); $('searchIn').select(); }
function closeSearch(silent) {
  $('searchBar').classList.add('hidden'); $('searchIn').value = ''; $('searchCnt').textContent = '';
  const had = !!searchQ; searchQ = ''; sRes = []; sIdx = -1;
  if (had && !silent) rerender();
}
async function runSearch() {
  const it = openItem, L = it && live[it.acc]; if (!L) return;
  const q = $('searchIn').value.trim(); searchQ = q;
  if (!q) { sRes = []; sIdx = -1; $('searchCnt').textContent = ''; rerender(); return; }
  $('searchCnt').textContent = 'Searching…';
  try {
    const r = await L.c.getMessages(it.entity, { search: q, limit: 100 });
    if (openItem !== it || searchQ !== q) return;
    sRes = r.filter((m) => m.className === 'Message').map((m) => m.id); sIdx = sRes.length ? 0 : -1;
    showHit();
  } catch (e) { $('searchCnt').textContent = friendly(e); }
}
function showHit() {
  $('searchCnt').textContent = sRes.length ? (sIdx + 1) + ' of ' + sRes.length + (sRes.length === 100 ? '+' : '') : 'No results';
  rerender();
  if (sIdx >= 0) jumpTo(sRes[sIdx]);
}
$('searchBtn').onclick = () => ($('searchBar').classList.contains('hidden') ? openSearch() : closeSearch());
$('searchIn').oninput = () => { clearTimeout(sTimer); sTimer = setTimeout(runSearch, 400); };
$('searchIn').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) $('searchDown').onclick(); else $('searchUp').onclick(); } };
$('searchUp').onclick = () => { if (sIdx < sRes.length - 1) { sIdx++; showHit(); } };
$('searchDown').onclick = () => { if (sIdx > 0) { sIdx--; showHit(); } };
$('searchClose').onclick = () => closeSearch();
// меню по правому клику
const QUICK = ['👍', '❤', '🔥', '👌', '🙏', '😁', '👀'];
let ctxId = 0;
function openCtx(id, x, y) {
  const m = chatMsgs.find((v) => v.id === id); if (!m || m.className !== 'Message') return;
  ctxId = id;
  const mine = myReacts(m);
  $('ctxReacts').innerHTML = QUICK.map((e) => `<button title="React" data-qr="${e}" style="${mine.includes(e) ? 'background:rgba(1,117,70,.18)' : ''}">${e === '❤' ? '❤️' : e}</button>`).join('');
  const show = (a, on) => $('ctxMenu').querySelector('[data-act="' + a + '"]').classList.toggle('hidden', !on);
  show('copy', !!m.message); show('edit', canEdit(m)); show('del', m.out);
  show('save', !!(m.photo || (m.document && !m.sticker)));
  const isPin = (pinned && pinned.id === id) || m.pinned;
  $('ctxMenu').querySelector('[data-act="pin"]').textContent = isPin ? '📌 Unpin' : '📌 Pin';
  const menu = $('ctxMenu');
  menu.style.left = '0px'; menu.style.top = '0px';
  toggleMenu(null, 'ctxMenu', true);
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.min(x, innerWidth - w - 8) + 'px'; menu.style.top = Math.min(y, innerHeight - h - 8) + 'px';
}
const closeCtx = () => $('ctxMenu').classList.remove('open');
$('msgs').addEventListener('contextmenu', (e) => { const el = e.target.closest('.msg'); if (!el || e.target.closest('a')) return; e.preventDefault(); openCtx(+el.dataset.id, e.clientX, e.clientY); });
$('msgs').addEventListener('dblclick', (e) => { const el = e.target.closest('.msg'); if (picking || !el || e.target.closest('.media,a,button')) return; window.getSelection().removeAllRanges(); setReply(+el.dataset.id); });
$('msgs').addEventListener('click', (e) => { const b = e.target.closest('[data-rx]'); if (b) { e.stopPropagation(); react(+b.dataset.rx, b.dataset.emo); } });
$('ctxReacts').onclick = (e) => { const b = e.target.closest('[data-qr]'); if (!b) return; closeCtx(); react(ctxId, b.dataset.qr); };
$('ctxMenu').querySelectorAll('[data-act]').forEach((b) => { b.onclick = async () => {
  const it = openItem, L = it && live[it.acc], m = chatMsgs.find((v) => v.id === ctxId); if (!L || !m) return;
  const act = b.dataset.act;
  try {
    if (act === 'reply') setReply(m.id);
    else if (act === 'copy') { await navigator.clipboard.writeText(m.message || ''); toast('Copied'); }
    else if (act === 'edit') startEdit(m);
    else if (act === 'pin') {
      if ((pinned && pinned.id === m.id) || m.pinned) await L.c.unpinMessage(it.entity, m.id);
      else await L.c.pinMessage(it.entity, m.id, { notify: false });
      loadMeta(); refreshMsgs([m.id]);
    } else if (act === 'fwd') openFwd(m.id);
    else if (act === 'select') startPick(m.id);
    else if (act === 'save') saveAs(await getMedia(it_mkey(m)));
    else if (act === 'del') {
      if (!confirm('Delete this message for everyone?')) return;
      await L.c.deleteMessages(it.entity, [m.id], { revoke: true });
      chatMsgs = chatMsgs.filter((v) => v.id !== m.id); rerender();
    }
  } catch (x) { alert(friendly(x)); }
}; });
// пересылка
let fwdId = [];
async function openFwd(id) {
  fwdId = Array.isArray(id) ? id : [id]; $('fwdDlg').classList.remove('hidden'); $('fwdSearch').value = '';
  if (!allChats.length) { $('fwdList').innerHTML = '<div class="empty">Loading chats…</div>'; await loadAllChats(); }
  renderFwd(); $('fwdSearch').focus();
}
function renderFwd() {
  const q = $('fwdSearch').value.trim().toLowerCase();
  const list = allChats.filter((c) => openItem && c.acc === openItem.acc && (!q || c.title.toLowerCase().includes(q))).slice(0, 100);
  $('fwdList').innerHTML = list.length ? list.map((c) => `<div class="fi2" data-k="${esc(c.k)}">${avatar(c.title, c.chatId)}<b>${c.kind === 'group' ? '👥 ' : ''}${esc(c.title)}</b></div>`).join('') : '<div class="empty">Nothing found</div>';
  $('fwdList').querySelectorAll('.fi2').forEach((el) => { el.onclick = async () => {
    const c = allChats.find((x) => x.k === el.dataset.k), it = openItem, L = it && live[it.acc]; if (!c || !L) return;
    $('fwdDlg').classList.add('hidden');
    try { await L.c.forwardMessages(c.entity, { messages: fwdId, fromPeer: it.entity }); toast((fwdId.length > 1 ? fwdId.length + ' messages forwarded to ' : 'Forwarded to ') + c.title); exitPick(); }
    catch (x) { alert(friendly(x)); }
  }; });
}
$('fwdSearch').oninput = renderFwd;
$('fwdClose').onclick = () => $('fwdDlg').classList.add('hidden');
$('fwdDlg').onclick = (e) => { if (e.target.id === 'fwdDlg') $('fwdDlg').classList.add('hidden'); };
// клавиши: Esc, Ctrl+F
document.addEventListener('keydown', (e) => {
  if ($('scrApp').classList.contains('hidden') || !openItem) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F') && $('viewer').classList.contains('hidden')) { e.preventDefault(); openSearch(); return; }
  if (e.key !== 'Escape' || !$('viewer').classList.contains('hidden')) return;
  if ($('ctxMenu').classList.contains('open')) closeCtx();
  else if ($('emojiPanel').classList.contains('open')) $('emojiPanel').classList.remove('open');
  else if (picking) exitPick();
  else if (!$('fwdDlg').classList.contains('hidden')) $('fwdDlg').classList.add('hidden');
  else if (editing) { editing = null; $('replyText').value = ''; renderReplyBar(); }
  else if (replyTo) { replyTo = null; renderReplyBar(); markReply(); }
  else if (!$('searchBar').classList.contains('hidden')) closeSearch();
  else if (!document.querySelector('.menu.open')) closeChat();
});
function closeChat() {   // просто закрыть окно чата (запрос не меняется)
  if (!openItem) return;
  drafts[openItem.k] = $('replyText').value;
  exitPick(); closeSearch(true); closeCtx();
  openItem = null; current = null; chatMsgs = []; replyTo = null; editing = null;
  $('chatPane').classList.add('hidden'); $('chatEmpty').classList.remove('hidden');
  document.body.classList.remove('chatOpen');
  if (history.state && history.state.logixChat) history.back();
  renderQueue(); renderGroups(); renderAllChats(); renderMine();
}
// телефон: список и чат на весь экран, «назад» (кнопка и жест) возвращает к списку
const isMobile = () => matchMedia('(max-width:760px)').matches;
function mobileOpen() {
  document.body.classList.add('chatOpen');
  if (isMobile() && !(history.state && history.state.logixChat)) history.pushState({ logixChat: 1 }, '');
}
window.addEventListener('popstate', () => { if (document.body.classList.contains('chatOpen') && openItem) { history.replaceState(null, ''); closeChat(); } });
$('backBtn').onclick = () => closeChat();
if (isMobile()) $('replyText').placeholder = 'Message';
$('closeChat').onclick = closeChat;
// живые обновления открытого чата: правки, удаления, реакции, «прочитано», закреп, «печатает…»
const peerKey = (p) => { try { return String(utils.getPeerId(p)); } catch (e) { return ''; } };
const touched = new Set(); let touchTimer = null;
function touchMsg(id) { touched.add(id); clearTimeout(touchTimer); touchTimer = setTimeout(() => { const ids = [...touched].filter((x) => chatMsgs.some((m) => m.id === x)); touched.clear(); if (ids.length) refreshMsgs(ids); }, 600); }
function chatUpdate(accId, u) {
  const o = openItem; if (!o || o.acc !== accId) return;
  const cn = u.className, cid = o.chatId;
  if ((cn === 'UpdateEditMessage' || cn === 'UpdateEditChannelMessage') && u.message && peerKey(u.message.peerId) === cid) touchMsg(u.message.id);
  else if (cn === 'UpdateMessageReactions' && peerKey(u.peer) === cid) touchMsg(u.msgId);
  else if (cn === 'UpdateDeleteMessages' || (cn === 'UpdateDeleteChannelMessages' && '-100' + u.channelId === cid)) {
    const del = new Set((u.messages || []).map(Number)); const n = chatMsgs.length;
    chatMsgs = chatMsgs.filter((m) => !del.has(m.id)); if (chatMsgs.length !== n) rerender();
  } else if (cn === 'UpdateReadHistoryOutbox' && peerKey(u.peer) === cid) { readOut = Math.max(readOut, u.maxId); paintTicks(); }
  else if (cn === 'UpdateReadChannelOutbox' && '-100' + u.channelId === cid) { readOut = Math.max(readOut, u.maxId); paintTicks(); }
  else if ((cn === 'UpdatePinnedMessages' && peerKey(u.peer) === cid) || (cn === 'UpdatePinnedChannelMessages' && '-100' + u.channelId === cid)) loadMeta();
  else if ((cn === 'UpdateUserTyping' && o.kind !== 'group' && String(u.userId) === cid) || (cn === 'UpdateChatUserTyping' && '-' + u.chatId === cid) || (cn === 'UpdateChannelUserTyping' && '-100' + u.channelId === cid)) {
    typingUntil = u.action && u.action.className === 'SendMessageCancelAction' ? 0 : Date.now() + 6000;
    renderChatHead(); setTimeout(() => { if (typingUntil <= Date.now()) renderChatHead(); }, 6100);
  } else if (cn === 'UpdateUserStatus' && o.kind !== 'group' && String(u.userId) === cid && o.entity) { o.entity.status = u.status; renderChatHead(); }
}

/* ---------- v18: непрочитанные, выбор сообщений, эмодзи и стикеры ---------- */
let unreadFrom = 0, unreadDone = false, picking = null;
function scrollToUnread() {
  const el = $('msgs').querySelector('.unreadSep'); if (!el) return;
  unreadDone = true;
  requestAnimationFrame(() => { const b = $('msgs'); b.scrollTop = Math.max(0, el.offsetTop - 60); stick = b.scrollHeight - b.scrollTop - b.clientHeight < 80; updateToBottom(); });
}
function startPick(id) {
  picking = new Set([id]); $('msgs').classList.add('selecting');
  $('composer').classList.add('hidden'); $('replyBar').classList.add('hidden'); $('selBar').classList.remove('hidden'); paintPick();
}
function exitPick() {
  if (!picking) return;
  picking = null; $('msgs').classList.remove('selecting');
  $('selBar').classList.add('hidden'); $('composer').classList.remove('hidden'); renderReplyBar();
  $('msgs').querySelectorAll('.msg.picked').forEach((el) => el.classList.remove('picked'));
}
function paintPick() {
  $('msgs').querySelectorAll('.msg').forEach((el) => el.classList.toggle('picked', !!picking && picking.has(+el.dataset.id)));
  const n = picking ? picking.size : 0;
  $('selCnt').textContent = n + (n === 1 ? ' message' : ' messages') + ' selected';
  const ms = chatMsgs.filter((m) => picking && picking.has(m.id));
  $('selDel').classList.toggle('hidden', !ms.length || ms.some((m) => !m.out));
  $('selCopy').classList.toggle('hidden', !ms.some((m) => m.message));
  if (!n) exitPick();
}
$('msgs').addEventListener('click', (e) => {
  if (!picking) return;
  const el = e.target.closest('.msg'); if (!el) return;
  e.preventDefault(); e.stopPropagation();
  const id = +el.dataset.id; if (picking.has(id)) picking.delete(id); else picking.add(id);
  paintPick();
}, true);
$('selCancel').onclick = exitPick;
$('selFwd').onclick = () => { if (picking && picking.size) openFwd([...picking].sort((a, b) => a - b)); };
$('selCopy').onclick = async () => {
  const t = chatMsgs.filter((m) => picking && picking.has(m.id) && m.message).map((m) => m.message).join('\n\n');
  try { await navigator.clipboard.writeText(t); toast('Copied'); exitPick(); } catch (e) { alert(friendly(e)); }
};
$('selDel').onclick = async () => {
  const it = openItem, L = it && live[it.acc]; if (!L || !picking) return;
  const ids = [...picking]; if (!confirm('Delete ' + ids.length + ' message(s) for everyone?')) return;
  try { await L.c.deleteMessages(it.entity, ids, { revoke: true }); chatMsgs = chatMsgs.filter((m) => !ids.includes(m.id)); exitPick(); rerender(); }
  catch (e) { alert(friendly(e)); }
};
// эмодзи
const EMO = {
  Smileys: '😀😃😄😁😆😅😂🤣😊😇🙂😉😌😍🥰😘😋😛😜🤪🤨🧐🤓😎🤩🥳😏😒😞😔😟😕🙁😣😖😫😩🥺😢😭😤😠😡🤯😳🥵🥶😱😨😰😥😓🤗🤔🤭🤫😶😐😑😬🙄😯😦😮😲🥱😴🤤😪😵🤐🥴🤢🤮🤧😷🤒🤕🤑🤠😈',
  Gestures: '👍👎👌🤌🤏✌️🤞🤟🤘🤙👈👉👆👇☝️✋🤚🖐️🖖👋🤝🙏✍️💪👏🙌👐🤲🫡🫶👀🧠',
  Symbols: '❤️🧡💛💚💙💜🖤🤍🤎💔❣️💕💞💓💗💖✅☑️✔️❌⛔⚠️❗❓‼️💯🔥⭐🌟✨⚡💥🎉🎊🏆🥇🔔🔕🆗🆘🔴🟠🟡🟢🔵⚫',
  Road: '🚚🚛🚐🚗🚙🏎️🚓🚑🚒🛻⛽🛣️🗺️📍🧭🚦🚧🛑🅿️🏁⏰⏱️⌛📅📆🌧️❄️🌨️🌪️🌫️☀️🌙🌡️',
  Office: '📞📱💻🖥️🖨️⌨️📄📃📋📎🖇️📌✏️📝📊📈📉💵💰💳🧾🏦🔧🛠️🔩🔋🔌📦🏷️🔑🔒',
};
const graphemes = (str) => { try { return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(str)].map((x) => x.segment); } catch (e) { return Array.from(str); } };
let emoTab = 'emoji';
function renderEmoji() {
  document.querySelectorAll('[data-et]').forEach((b) => b.classList.toggle('on', b.dataset.et === emoTab));
  const g = $('emojiGrid'); g.classList.toggle('st', emoTab === 'stickers');
  g.classList.remove('tp');
  if (emoTab === 'stickers') { renderStickers(); return; }
  if (emoTab === 'tpl') { renderTplTab(); return; }
  const rec = LS.get('work.recentEmoji', []);
  let h = rec.length ? '<h6>Recent</h6>' + rec.map((e) => `<button class="e">${e}</button>`).join('') : '';
  for (const [cat, str] of Object.entries(EMO)) h += '<h6>' + cat + '</h6>' + graphemes(str).map((e) => `<button class="e">${e}</button>`).join('');
  g.innerHTML = h;
}
document.querySelectorAll('[data-et]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); emoTab = b.dataset.et; renderEmoji(); }; });
$('emojiGrid').addEventListener('click', (e) => {
  const b = e.target.closest('.e'); if (!b) return;
  const em = b.textContent, ta = $('replyText');
  ta.setRangeText(em, ta.selectionStart, ta.selectionEnd, 'end'); ta.focus();
  const rec = LS.get('work.recentEmoji', []).filter((x) => x !== em); rec.unshift(em); LS.set('work.recentEmoji', rec.slice(0, 16));
});
// стикеры: избранные и недавние этого Telegram-аккаунта
const stickerDocs = {}; const stkUrl = new Map();
async function renderStickers() {
  const g = $('emojiGrid'), it = openItem, L = it && live[it.acc];
  if (!L) { g.innerHTML = '<div class="emptyst">This account is not connected on this computer.</div>'; return; }
  if (!stickerDocs[it.acc]) {
    g.innerHTML = '<div class="emptyst">Loading stickers…</div>';
    const docs = [], seen = new Set();
    for (const Req of [Api.messages.GetFavedStickers, Api.messages.GetRecentStickers]) {
      try { const r = await L.c.invoke(new Req({ hash: bigInt(0) })); for (const d of (r && r.stickers) || []) { const k = String(d.id); if (!seen.has(k)) { seen.add(k); docs.push(d); } } } catch (e) {}
    }
    stickerDocs[it.acc] = docs.slice(0, 60);
    if (emoTab !== 'stickers' || openItem !== it) return;
  }
  const docs = stickerDocs[it.acc];
  if (!docs.length) { g.innerHTML = '<div class="emptyst">No recent or favorite stickers in this Telegram account yet.<br>Stickers you send from the Telegram app will appear here.</div>'; return; }
  g.innerHTML = docs.map((d, i) => `<button class="stk" data-si="${i}">${stkUrl.get(String(d.id)) ? `<img src="${stkUrl.get(String(d.id))}">` : '<span class="mute small">…</span>'}</button>`).join('');
  docs.forEach((d, i) => { if (!stkUrl.has(String(d.id))) avaQ.push(() => stickerThumb(L, d, i)); });
  avaPump();
}
async function stickerThumb(L, d, i) {
  const id = String(d.id);
  try {
    const key = new URL('./__stk/' + id, location.href).href;
    let cache = null; try { cache = await caches.open('logix-ava'); } catch (e) {}
    let blob = null;
    if (cache) { const r = await cache.match(key); if (r) blob = await r.blob(); }
    if (!blob) {
      const th = (d.thumbs || []).filter((t) => t.className === 'PhotoSize').sort((a, b) => b.w - a.w)[0];
      const animated = /tgsticker|webm/.test(d.mimeType || '');
      if (!th && animated) { stkUrl.set(id, ''); return; }
      const buf = await L.c.downloadMedia(new Api.MessageMediaDocument({ document: d }), th ? { thumb: th } : {});
      if (!buf || !buf.length) return;
      blob = new Blob([buf], { type: 'image/webp' }); if (cache) cache.put(key, new Response(blob)).catch(() => {});
    }
    const u = URL.createObjectURL(blob); stkUrl.set(id, u);
    const b = $('emojiGrid').querySelector('[data-si="' + i + '"]'); if (b) b.innerHTML = `<img src="${u}">`;
  } catch (e) {}
}
$('emojiGrid').addEventListener('click', async (e) => {
  const b = e.target.closest('.stk'); if (!b) return;
  const it = openItem, L = it && live[it.acc], d = L && (stickerDocs[it.acc] || [])[+b.dataset.si]; if (!d) return;
  $('emojiPanel').classList.remove('open');
  try {
    const req = { peer: it.entity, media: new Api.InputMediaDocument({ id: new Api.InputDocument({ id: d.id, accessHash: d.accessHash, fileReference: d.fileReference }) }), message: '', randomId: bigInt.randBetween(bigInt(10).pow(17), bigInt(10).pow(18)) };
    if (replyTo && Api.InputReplyToMessage) req.replyTo = new Api.InputReplyToMessage({ replyToMsgId: replyTo });
    await L.c.invoke(new Api.messages.SendMedia(req));
    await afterSent(it);
  } catch (x) { alert(friendly(x)); }
});

/* ================= v22: шаблоны, сигналы, заметки, пометки, статистика, KPI ================= */
// дневные итоги: одна запись на сотрудника в день (дёшево читать для графиков)
function bumpDaily(f) {
  if (!me) return;
  const sft = shiftOf(Date.now()), day = sft.day, inc = {};
  for (const [k, v] of Object.entries(f)) if (v) inc[k] = increment(v);
  if (f.replied) inc.sh = { [sft.name]: { replied: increment(1), fast: increment(f.fast || 0), respSum: increment(f.respSum || 0) } };
  if (!Object.keys(inc).length) return;
  try { setDoc(doc(db, 'daily', day + '_' + me.uid), { uid: me.uid, name: me.name, day, ...inc }, { merge: true }).catch(() => {}); } catch (e) {}
}
// пометки чатов (руководитель)
async function setFlag(field, val) {
  const it = openItem; if (!it) return;
  try { await setDoc(doc(db, 'groupFlags', it.k), { [field]: val, title: it.title, [field + 'By']: me.name, [field + 'At']: Date.now() }, { merge: true }); if (field === 'internal' && val) delete queue[it.k]; }
  catch (e) { alert(friendly(e)); }
}
$('strictBtn').onclick = () => setFlag('strict', !isStrict(openItem && openItem.k));
$('internalBtn').onclick = () => setFlag('internal', !isInternal(openItem && openItem.k));
// заметки команды к водителю/чату (общие для всех аккаунтов: ключ = id чата)
let tnote = null, noteUnsub = null;
function watchNote() {
  if (noteUnsub) { noteUnsub(); noteUnsub = null; }
  tnote = null; renderNote(); $('noteEditor').classList.add('hidden');
  const it = openItem; if (!it || !db) return;
  noteUnsub = onSnapshot(doc(db, 'notes', String(it.chatId)), (s) => { countReads(s); if (openItem !== it) return; tnote = s.exists() ? s.data() : null; renderNote(); }, () => {});
}
function renderNote() {
  const has = !!(tnote && tnote.text);
  $('noteBar').classList.toggle('hidden', !has || !$('noteEditor').classList.contains('hidden'));
  if (has) { $('noteText').textContent = tnote.text; $('noteBy').textContent = (tnote.by || '') + (tnote.at ? ' · ' + new Date(tnote.at).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''); }
  $('noteBtn').textContent = has ? '📝 Edit team tnote' : '📝 Add team tnote';
}
function editNote() { $('noteIn').value = (tnote && tnote.text) || ''; $('noteEditor').classList.remove('hidden'); $('noteBar').classList.add('hidden'); $('noteIn').focus(); }
$('noteBtn').onclick = editNote; $('noteEdit').onclick = editNote;
$('noteCancel').onclick = () => { $('noteEditor').classList.add('hidden'); renderNote(); };
$('noteSave').onclick = async () => {
  const it = openItem; if (!it) return; const text = $('noteIn').value.trim();
  try { if (text) await setDoc(doc(db, 'notes', String(it.chatId)), { text, by: me.name, uid: me.uid, at: Date.now(), chat: it.title }); else await deleteDoc(doc(db, 'notes', String(it.chatId))); $('noteEditor').classList.add('hidden'); renderNote(); }
  catch (e) { alert(friendly(e)); }
};
$('noteDel').onclick = () => { $('noteIn').value = ''; $('noteSave').onclick(); };
// шаблоны ответов
let templates = [], tplSel = 0;
function tplMatches(q) { q = q.toLowerCase(); return templates.filter((t) => !q || t.name.toLowerCase().includes(q) || t.text.toLowerCase().includes(q)).slice(0, 30); }
const tplRow = (t, i, on) => `<button class="ti${on ? ' on' : ''}" data-ti="${i}"><b>/${esc(t.name)}</b><span>${esc(t.text.length > 90 ? t.text.slice(0, 90) + '…' : t.text)}</span></button>`;
function useTpl(t) { const ta = $('replyText'); ta.value = t.text; $('tplPop').classList.add('hidden'); $('emojiPanel').classList.remove('open'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
function renderTplPop() {
  const v = $('replyText').value, pop = $('tplPop');
  if (!v.startsWith('/') || v.includes('\n') || !templates.length) { pop.classList.add('hidden'); return; }
  const list = tplMatches(v.slice(1)); if (!list.length) { pop.classList.add('hidden'); return; }
  tplSel = Math.min(tplSel, list.length - 1);
  pop.innerHTML = list.map((t, i) => tplRow(t, i, i === tplSel)).join(''); pop.classList.remove('hidden');
  pop.querySelectorAll('[data-ti]').forEach((b) => { b.onmousedown = (e) => { e.preventDefault(); useTpl(list[+b.dataset.ti]); }; });
}
$('replyText').addEventListener('input', () => { tplSel = 0; renderTplPop(); });
$('replyText').addEventListener('keydown', (e) => {
  if ($('tplPop').classList.contains('hidden')) return;
  const list = tplMatches($('replyText').value.slice(1));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); tplSel = (tplSel + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length; renderTplPop(); }
  else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); if (list[tplSel]) useTpl(list[tplSel]); }
  else if (e.key === 'Escape') { e.stopImmediatePropagation(); $('tplPop').classList.add('hidden'); }
}, true);
function renderTplTab() {
  const g = $('emojiGrid'); g.classList.add('tp');
  g.innerHTML = templates.length ? templates.map((t, i) => tplRow(t, i, false)).join('') : '<div class="emptyst">No templates yet. The manager adds them in “Team &amp; report”.</div>';
  g.querySelectorAll('[data-ti]').forEach((b) => { b.onclick = () => useTpl(templates[+b.dataset.ti]); });
}
function renderTplAdmin() {
  if (!$('tplList') || !me || me.role !== 'admin') return;
  $('tplList').innerHTML = templates.length ? '<table>' + templates.map((t, i) => `<tr><td style="width:160px"><b>/${esc(t.name)}</b></td><td style="white-space:pre-wrap">${esc(t.text)}</td><td style="width:70px"><a href="#" data-tdel="${i}">delete</a></td></tr>`).join('') + '</table>' : '<div class="mute small">No templates yet.</div>';
  $('tplList').querySelectorAll('[data-tdel]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); const items = templates.filter((x, i) => i !== +a.dataset.tdel); setDoc(doc(db, 'config', 'templates'), { items }).catch((x) => note2('tplMsg', friendly(x), true)); }; });
}
const note2 = (el, t, bad) => { $(el).innerHTML = t || ''; $(el).className = 'note ' + (bad ? 'warn' : 'mute'); };
$('tplAdd').onclick = async () => {
  const name = $('tplName').value.trim().replace(/^\//, '').replace(/\s+/g, '-'), text = $('tplText').value.trim();
  if (!name || !text) return note2('tplMsg', 'Enter a short name and the text.', true);
  try { await setDoc(doc(db, 'config', 'templates'), { items: templates.filter((t) => t.name !== name).concat([{ name, text }]) }); $('tplName').value = ''; $('tplText').value = ''; note2('tplMsg', 'Saved.'); }
  catch (e) { note2('tplMsg', friendly(e), true); }
};
// сигналы ожидания: 5 мин — мягкий, 10 мин — громкий; уведомление на экране
let alertsOn = LS.get('work.alerts', true); const alerted = {};
function renderAlertBtn() { $('alertBtn').textContent = alertsOn ? '🔔 Wait alerts: on' : '🔕 Wait alerts: off'; }
$('alertBtn').onclick = (e) => { e.stopPropagation(); alertsOn = !alertsOn; LS.set('work.alerts', alertsOn); renderAlertBtn(); if (alertsOn && window.Notification && Notification.permission === 'default') Notification.requestPermission(); };
renderAlertBtn();
document.addEventListener('click', () => { if (alertsOn && window.Notification && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); }, { once: true });
function chime(level) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const notes = level === 2 ? [988, 784, 988, 784] : [784, 988];
    notes.forEach((f, i) => { const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.frequency.value = f; g.gain.value = level === 2 ? 0.2 : 0.1; o.connect(g); g.connect(audioCtx.destination); const t = audioCtx.currentTime + i * 0.18; o.start(t); o.stop(t + 0.14); });
  } catch (e) {}
}
let alertPrimed = false;
function checkAlerts(items, now) {
  if (!me) return;
  if (!alertPrimed) { alertPrimed = true; for (const i of items) { const w = now - i.firstAt; alerted[i.k + ':' + i.firstId] = w >= RED ? 2 : w >= YELLOW ? 1 : 0; } return; }   // при входе не звеним за старое
  if (!alertsOn) return;
  let lvl = 0, who = null;
  for (const i of items) {
    const w = now - i.firstAt, l = w >= RED ? 2 : w >= YELLOW ? 1 : 0;
    const key2 = i.k + ':' + i.firstId;
    if (l > (alerted[key2] || 0)) { alerted[key2] = l; if (l > lvl) { lvl = l; who = i; } }
  }
  if (!lvl) return;
  chime(lvl);
  try { if (window.Notification && Notification.permission === 'granted') new Notification(lvl === 2 ? '🔴 Waiting 10+ min: ' + who.title : '🟡 Waiting 5+ min: ' + who.title, { body: who.preview || '', tag: 'logix-' + who.k }); } catch (e) {}
}
setInterval(() => { if (me && !$('scrApp').classList.contains('hidden')) renderQueue(); }, 5000);

/* ---------- статистика ---------- */
let statPer = 'day', statWho = 'all', dailyCache = { from: '', rows: [] }, kpiCfg = { fixed: 70, strictBonus: 50 }, dashUnsub = null, dashRows = [];
const dstr = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const fromDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
function weekStart(d) { const x = new Date(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
function buckets(per) {
  const today = fromDay(shiftOf(Date.now()).day), out = [];
  if (per === 'day') for (let i = 13; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); out.push({ key: dstr(d), from: dstr(d), to: dstr(d), label: d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' }) }); }
  if (per === 'week') { const w0 = weekStart(today); for (let i = 11; i >= 0; i--) { const a = new Date(w0); a.setDate(a.getDate() - 7 * i); const b = new Date(a); b.setDate(b.getDate() + 6); out.push({ key: dstr(a), from: dstr(a), to: dstr(b), label: a.toLocaleDateString('en-US', { day: 'numeric', month: 'short' }) }); } }
  if (per === 'month') for (let i = 11; i >= 0; i--) { const a = new Date(today.getFullYear(), today.getMonth() - i, 1), b = new Date(a.getFullYear(), a.getMonth() + 1, 0); out.push({ key: dstr(a), from: dstr(a), to: dstr(b), label: a.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }) }); }
  return out;
}
async function loadDaily(from) {
  if (dailyCache.from && dailyCache.from <= from && Date.now() - dailyCache.at < 120e3) return dailyCache.rows;
  const q = me.role === 'admin' ? query(collection(db, 'daily'), where('day', '>=', from)) : query(collection(db, 'daily'), where('uid', '==', me.uid));
  const ss = await getDocs(q); countReads(ss);
  const rows = []; ss.forEach((d) => rows.push(d.data()));
  dailyCache = { from, rows: rows.filter((r) => r.day >= from), at: Date.now() };
  return dailyCache.rows;
}
function sumRows(rows) {
  const t = { replied: 0, fast: 0, respSum: 0, handleSum: 0, handleN: 0, closed: 0, strict: 0, incoming: 0 };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += +r[k] || 0;
  t.sh = {}; for (const r of rows) for (const [n, o] of Object.entries(r.sh || {})) { const a = t.sh[n] = t.sh[n] || { replied: 0, fast: 0, respSum: 0 }; a.replied += +o.replied || 0; a.fast += +o.fast || 0; a.respSum += +o.respSum || 0; }
  t.resp = t.replied ? t.respSum / t.replied : null; t.hand = t.handleN ? t.handleSum / t.handleN : null; t.fastPct = t.replied ? t.fast / t.replied : null;
  return t;
}
function openStats() {
  const adm = me.role === 'admin';
  $('dashCard').classList.toggle('hidden', !adm); $('kpiCard').classList.toggle('hidden', !adm); $('rebuildCard').classList.toggle('hidden', !adm); $('importCard').classList.toggle('hidden', !adm);
  $('statsWho').classList.toggle('hidden', !adm);
  $('statsTitle').textContent = adm ? 'Statistics' : 'My statistics';
  if (adm) {
    const names = [...new Set(Object.values(employees).map((e) => e.name))].sort();
    $('statsWho').innerHTML = '<option value="all">Whole team</option>' + Object.entries(employees).sort((a, b) => (a[1].name || '').localeCompare(b[1].name || '')).map(([uid, e]) => `<option value="${uid}">${esc(e.name)}</option>`).join('');
    $('statsWho').value = statWho; if (!names.length) statWho = 'all';
    if (!$('kpiFixed').value) { $('kpiFixed').value = kpiCfg.fixed; $('kpiStrict').value = kpiCfg.strictBonus; }
    if (!$('kpiMonth').value) { const d = new Date(); $('kpiMonth').value = d.getFullYear() + '-' + pad(d.getMonth() + 1); }
    watchDash(); renderDash();
  }
  renderStats();
}
$('statsWho').onchange = () => { statWho = $('statsWho').value; renderStats(); };
document.querySelectorAll('[data-per]').forEach((b) => { b.onclick = () => { statPer = b.dataset.per; document.querySelectorAll('[data-per]').forEach((x) => x.classList.toggle('on', x === b)); renderStats(); }; });
async function renderStats() {
  const bs = buckets(statPer);
  let rows;
  try { rows = (await loadDaily(bs[0].from)).filter((r) => r.day >= bs[0].from); } catch (e) { note2('statMsg', friendly(e), true); return; }
  note2('statMsg', '');
  if (me.role === 'admin' && statWho !== 'all') rows = rows.filter((r) => r.uid === statWho);
  const per = bs.map((b) => ({ ...b, ...sumRows(rows.filter((r) => r.day >= b.from && r.day <= b.to)) }));
  const tot = sumRows(rows), cur = per[per.length - 1], prev = per[per.length - 2];
  const curName = { day: 'Today', week: 'This week', month: 'This month' }[statPer];
  const delta = prev && prev.replied ? Math.round((cur.replied - prev.replied) / prev.replied * 100) : null;
  $('statTiles').innerHTML = [
    tile(curName + ': requests', cur.replied, prev ? 'previous ' + statPer + ': ' + prev.replied : ''),
    tile('Avg time to reply', cur.resp == null ? '—' : dur(Math.round(cur.resp)), curName.toLowerCase()),
    tile('Replied within 5 min', cur.fastPct == null ? '—' : Math.round(cur.fastPct * 100) + '%', curName.toLowerCase()),
    tile('Answered of incoming', cur.incoming ? Math.min(100, Math.round(cur.replied / cur.incoming * 100)) + '%' : '—', cur.incoming ? cur.incoming + ' incoming ' + curName.toLowerCase() : 'incoming counted by the manager’s computer'),
  ].join('');
  barChart($('chReq'), per.map((p) => ({ label: p.label, v: p.replied, tip: `<b>${p.label}</b><br>${p.replied} requests answered` + (p.closed ? `<br>${p.closed} closed without reply` : '') })), (v) => String(v));
  barChart($('chResp'), per.map((p) => ({ label: p.label, v: p.resp == null ? 0 : Math.round(p.resp), tip: `<b>${p.label}</b><br>` + (p.resp == null ? 'no replies' : 'avg ' + dur(Math.round(p.resp)) + ' to first reply') })), (v) => (v ? dur(v) : ''));
  // по сотрудникам за выбранный период
  if (me.role === 'admin' && statWho === 'all') {
    const by = {}; for (const r of rows) (by[r.uid] = by[r.uid] || []).push(r);
    const list = Object.entries(by).map(([uid, rs]) => ({ uid, name: uid === TEAM ? '📱 ' + TEAM_NAME : (employees[uid] && employees[uid].name) || rs[0].name, ...sumRows(rs) })).sort((a, b) => b.replied - a.replied);
    const mx = Math.max(1, ...list.map((x) => x.replied));
    const shRows = SHIFTS.map((x) => { const o = tot.sh[x.name] || { replied: 0, fast: 0, respSum: 0 }; return `<tr><td>${esc(shiftLabel(x.name))}</td><td class="n"><b>${o.replied}</b></td><td class="n">${o.replied ? dur(Math.round(o.respSum / o.replied)) : '—'}</td><td class="n">${o.replied ? Math.round(o.fast / o.replied * 100) + '%' : '—'}</td></tr>`; }).join('');
    $('statEmp').innerHTML = '<h3 class="ch3">By shift · ' + bs[0].label + ' – ' + cur.label + '</h3><table class="kt"><tr><th>Shift</th><th class="n">Requests</th><th class="n">Avg reply</th><th class="n">Within 5 min</th></tr>' + shRows + '</table>' + '<h3 class="ch3">By employee · ' + bs[0].label + ' – ' + cur.label + '</h3><table class="kt"><tr><th>Employee</th><th>Shift</th><th class="n">Requests</th><th class="n">Avg reply</th><th class="n">Within 5 min</th><th class="n">Avg work</th><th class="n">No reply</th><th class="n">⭐ Difficult</th></tr>' +
      list.map((x) => `<tr><td><a href="#" data-who="${x.uid}">${esc(x.name)}</a></td><td>${x.uid === TEAM ? 'all shifts' : esc(shiftLabel((employees[x.uid] || {}).shift))}</td><td class="n"><span class="meter"><i style="width:${Math.round(x.replied / mx * 100)}%"></i></span><b>${x.replied}</b></td><td class="n">${x.resp == null ? '—' : dur(Math.round(x.resp))}</td><td class="n">${x.fastPct == null ? '—' : Math.round(x.fastPct * 100) + '%'}</td><td class="n">${x.hand == null ? '—' : dur(Math.round(x.hand))}</td><td class="n">${x.closed || 0}</td><td class="n">${x.strict || 0}</td></tr>`).join('') + '</table>';
    $('statEmp').querySelectorAll('[data-who]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); statWho = a.dataset.who; $('statsWho').value = statWho; renderStats(); }; });
  } else $('statEmp').innerHTML = '';
}
const tile = (l, v, sub, cls) => `<div class="tile ${cls || ''}"><div class="tl">${esc(l)}</div><div class="tv">${v}</div><div class="ts">${esc(sub || '')}</div></div>`;
function barChart(el, data, fmtV) {   // линейный график с подсветкой точки и подсказкой
  const W = el.clientWidth || 800, H = 220, padL = 14, padR = 14, padB = 26, padT = 22, n = data.length;
  const mx = Math.max(0, ...data.map((d) => d.v));
  if (!mx) { el.innerHTML = '<div class="emptychart">No data for this period yet</div>'; return; }
  const ch = H - padB - padT, step = n > 1 ? (W - padL - padR) / (n - 1) : 0;
  const X = (i) => padL + step * i, Y = (v) => padT + ch - (v / (mx * 1.08)) * ch;
  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><defs><linearGradient id="lg_${el.id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#017546" stop-opacity=".22"/><stop offset="1" stop-color="#017546" stop-opacity="0"/></linearGradient></defs>`;
  for (let g = 0; g <= 3; g++) { const y = padT + ch * g / 3; svg += `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}"/>`; if (g < 3 && g > 0) svg += `<text x="${padL}" y="${y - 4}">${fmtV(Math.round(mx * 1.08 * (1 - g / 3)))}</text>`; }
  // плавная линия (монотонная кривая)
  const pts = data.map((d, i) => [X(i), Y(d.v)]);
  let path = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], cx = (x0 + x1) / 2; path += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`; }
  svg += `<path d="${path} L${pts[n - 1][0]},${padT + ch} L${pts[0][0]},${padT + ch} Z" fill="url(#lg_${el.id})"/>`;
  svg += `<path class="ln" d="${path}" fill="none" stroke="#017546" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
  svg += `<line class="xh" x1="0" x2="0" y1="${padT}" y2="${padT + ch}" stroke="var(--mute)" stroke-dasharray="3 3" opacity="0"/>`;
  data.forEach((d, i) => {
    const [x, y] = pts[i];
    if (i === n - 1 || d.v === mx) svg += `<text class="val" x="${x}" y="${y - 10}" text-anchor="${i === n - 1 ? 'end' : i === 0 ? 'start' : 'middle'}">${fmtV(d.v)}</text>`;
    if (n <= 14 || i % 2 === (n - 1) % 2) svg += `<text x="${x}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}">${esc(d.label)}</text>`;
  });
  svg += '</svg>';
  const dots = pts.map(([x, y], i) => `<i class="dot${i === n - 1 ? ' last' : ''}" data-i="${i}" style="left:${x / W * 100}%;top:${y / H * 100}%"></i>`).join('');
  el.innerHTML = svg + dots + '<div class="ctip"></div>';
  const tip = el.querySelector('.ctip'), xh = el.querySelector('.xh');
  const show = (i) => {
    const d = data[i], [x, y] = pts[i];
    tip.innerHTML = d.tip; tip.classList.add('show'); tip.style.left = (x / W * el.clientWidth) + 'px'; tip.style.top = (y / H * el.clientHeight - 12) + 'px';
    xh.setAttribute('x1', x); xh.setAttribute('x2', x); xh.setAttribute('opacity', '1');
    el.querySelectorAll('.dot').forEach((b) => b.classList.toggle('on', +b.dataset.i === i));
  };
  el.onmousemove = (e) => { const r = el.getBoundingClientRect(); const x = (e.clientX - r.left) / r.width * W; show(Math.max(0, Math.min(n - 1, Math.round((x - padL) / (step || 1))))); };
  el.onmouseleave = () => { tip.classList.remove('show'); xh.setAttribute('opacity', '0'); el.querySelectorAll('.dot').forEach((b) => b.classList.remove('on')); };
}
window.addEventListener('resize', () => { if (!$('tab_stats').classList.contains('hidden')) renderStats(); });
// «Сейчас»: панель руководителя
function watchDash() {
  if (dashUnsub || !db) { renderDash(); return; }
  const day = shiftOf(Date.now()).day;
  dashUnsub = onSnapshot(query(collection(db, 'daily'), where('day', '==', day)), (s) => { countReads(s); dashRows = []; s.forEach((d) => dashRows.push(d.data())); renderDash(); }, () => {});
  unsub.push(() => { if (dashUnsub) dashUnsub(); dashUnsub = null; });
  setInterval(() => { if (!$('tab_stats').classList.contains('hidden')) renderDash(); }, 5000);
}
function renderDash() {
  if (!me || me.role !== 'admin') return;
  const now = nowSec(), sh = shiftOf(Date.now());
  const waiting = Object.values(queue).filter((i) => !claims[i.k] && !isSkipped(i) && !isInternal(i.k));
  const oldest = waiting.reduce((a, i) => Math.max(a, now - i.firstAt), 0);
  const late = waiting.filter((i) => now - i.firstAt >= RED).length;
  const t = sumRows(dashRows);
  $('dashShift').textContent = 'Shift: ' + shiftLabel(sh.name) + ' · ' + sh.day;
  $('dashTiles').innerHTML = [
    tile('Waiting now', waiting.length, late ? late + ' waiting 10+ min' : 'in “New”', late ? 'warn' : ''),
    tile('Longest wait', waiting.length ? clock(oldest) : '—', 'oldest request', oldest >= RED ? 'warn' : ''),
    tile('In progress', Object.keys(claims).length, 'taken, not finished'),
    tile('Answered today', t.replied, t.resp == null ? '' : 'avg reply ' + dur(Math.round(t.resp))),
  ].join('');
  const onShift = Object.entries(employees).filter(([, e]) => e.active !== false && e.shift === sh.name).map(([, e]) => e.name);
  const working = [...new Set(Object.values(claims).map((c) => c.name))];
  const todayBy = {}; for (const r of dashRows) todayBy[r.name] = (todayBy[r.name] || 0) + (+r.replied || 0);
  $('dashTeam').innerHTML = '<b>On shift by schedule:</b> ' + (esc(onShift.join(', ')) || '<span class="mute">nobody assigned</span>') +
    (working.length ? ' &nbsp;·&nbsp; <b>Working on requests now:</b> ' + esc(working.join(', ')) : '') +
    (Object.keys(todayBy).length ? '<br><b>Answered today:</b> ' + Object.entries(todayBy).sort((a, b) => b[1] - a[1]).map(([n, v]) => esc(n) + ' ' + v).join(' · ') : '');
}
// месячный KPI
let kpiRows = [];
$('kpiSave').onclick = async () => { try { await setDoc(doc(db, 'config', 'kpi'), { fixed: Math.min(100, Math.max(0, +$('kpiFixed').value || 0)), strictBonus: Math.max(0, +$('kpiStrict').value || 0) }); toast('KPI settings saved'); } catch (e) { alert(friendly(e)); } };
$('kpiBtn').onclick = async () => {
  const m = $('kpiMonth').value; if (!m) return;
  const [y, mo] = m.split('-').map(Number), from = m + '-01', to = dstr(new Date(y, mo, 0));
  let rows;
  try { const ss = await getDocs(query(collection(db, 'daily'), where('day', '>=', from), where('day', '<=', to))); countReads(ss); rows = []; ss.forEach((d) => rows.push(d.data())); }
  catch (e) { $('kpiOut').innerHTML = '<div class="warn">' + friendly(e) + '</div>'; return; }
  const by = {}; for (const r of rows) if (r.uid !== TEAM) (by[r.uid] = by[r.uid] || []).push(r);
  const uids = new Set([...Object.keys(by), ...Object.entries(employees).filter(([, e]) => e.active !== false && e.role !== 'admin').map(([u]) => u)]);
  const list = [...uids].map((uid) => { const e = employees[uid] || {}; return { uid, name: e.name || (by[uid] && by[uid][0].name) || '?', salary: +e.salary || 0, strictAcc: !!e.strict, ...sumRows(by[uid] || []) }; });
  const best = Math.max(1, ...list.map((x) => x.replied));
  const fixed = (kpiCfg.fixed ?? 70) / 100, sb = +kpiCfg.strictBonus || 0;
  kpiRows = list.map((x) => {
    const speed = x.fastPct || 0, vol = x.replied / best, qual = x.replied + x.closed ? x.replied / (x.replied + x.closed) : 0;
    const score = Math.round(speed * 40 + vol * 30 + qual * 30);
    const bonus = x.strictAcc ? sb : 0;
    const pay = Math.round(x.salary * fixed + x.salary * (1 - fixed) * score / 100 + bonus);
    return { ...x, speed, vol, qual, score, bonus, pay };
  }).sort((a, b) => b.score - a.score);
  $('kpiOut').innerHTML = '<table class="kt" style="margin-top:12px"><tr><th>Employee</th><th class="n">Requests</th><th class="n">Within 5 min</th><th class="n">Avg reply</th><th class="n">No reply</th><th class="n">Speed /40</th><th class="n">Volume /30</th><th class="n">Quality /30</th><th class="n">KPI score</th><th class="n">Salary</th><th class="n">⭐ Bonus</th><th class="n">Pay</th></tr>' +
    kpiRows.map((x) => `<tr><td>${esc(x.name)}</td><td class="n">${x.replied}</td><td class="n">${x.fastPct == null ? '—' : Math.round(x.fastPct * 100) + '%'}</td><td class="n">${x.resp == null ? '—' : dur(Math.round(x.resp))}</td><td class="n">${x.closed}</td><td class="n">${Math.round(x.speed * 40)}</td><td class="n">${Math.round(x.vol * 30)}</td><td class="n">${Math.round(x.qual * 30)}</td><td class="n"><span class="meter"><i style="width:${x.score}%"></i></span><b>${x.score}</b></td><td class="n">${x.salary ? '$' + x.salary : '<span class="mute">set in Team</span>'}</td><td class="n">${x.bonus ? '$' + x.bonus : '—'}</td><td class="n"><b>${x.salary ? '$' + x.pay : '—'}</b></td></tr>`).join('') + '</table>';
};
$('kpiCsv').onclick = () => {
  if (!kpiRows.length) return alert('Press “Calculate” first.');
  const head = ['Employee', 'Requests', 'Within 5 min %', 'Avg reply sec', 'No reply', 'Speed (40)', 'Volume (30)', 'Quality (30)', 'KPI score', 'Salary', 'Difficult-client bonus', 'Pay'];
  const lines = [head].concat(kpiRows.map((x) => [x.name, x.replied, x.fastPct == null ? '' : Math.round(x.fastPct * 100), x.resp == null ? '' : Math.round(x.resp), x.closed, Math.round(x.speed * 40), Math.round(x.vol * 30), Math.round(x.qual * 30), x.score, x.salary, x.bonus, x.salary ? x.pay : '']));
  const csv = '﻿' + lines.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'LOGIX_KPI_' + $('kpiMonth').value + '.csv'; a.click();
};
// пересчёт дневных итогов из истории задач (разово, руководитель)
$('rebuildBtn').onclick = async () => {
  if (!confirm('Rebuild daily statistics for the last 62 days from the task history?')) return;
  note2('rebuildMsg', 'Reading history…');
  try {
    const since = Date.now() - 62 * 86400e3;
    const ss = await getDocs(query(collection(db, 'replies'), where('claimAt', '>=', since))); countReads(ss);
    const agg = {};
    ss.forEach((d) => {
      const t = d.data(); if (!t.uid) return; if (groupFlags[key(t.acc, t.chatId)] && groupFlags[key(t.acc, t.chatId)].internal) return;
      const add = (ms, f) => { const day = shiftOf(ms).day, id = day + '_' + t.uid; const a = agg[id] = agg[id] || { uid: t.uid, name: t.name, day, replied: 0, fast: 0, respSum: 0, handleSum: 0, handleN: 0, closed: 0, strict: 0 }; for (const [k, v] of Object.entries(f)) a[k] += v; };
      if (t.firstReplyAt) add(t.firstReplyAt, { replied: 1, fast: (t.responseSec || 0) <= YELLOW ? 1 : 0, respSum: t.responseSec || 0, strict: t.strict ? 1 : 0 });
      if (t.state === 'done' && t.handleSec != null) add(t.finishAt || t.claimAt, { handleSum: t.handleSec, handleN: 1 });
      if (t.state === 'closed') add(t.finishAt || t.claimAt, { closed: 1 });
    });
    const ids = Object.keys(agg);
    for (let i = 0; i < ids.length; i++) { await setDoc(doc(db, 'daily', ids[i]), agg[ids[i]]); if (i % 20 === 0) note2('rebuildMsg', 'Writing ' + (i + 1) + ' of ' + ids.length + '…'); }
    dailyCache = { from: '', rows: [] };
    note2('rebuildMsg', 'Done: ' + ss.size + ' tasks → ' + ids.length + ' daily totals.'); renderStats();
  } catch (e) { note2('rebuildMsg', friendly(e), true); }
};

/* ---------- v26: пассивная статистика команды (ответы из официального Telegram) ---------- */
// Считает компьютер руководителя. Запрос = входящее, на которое мы ответили. Дубли исключены по id запроса.
const TEAM = 'team', TEAM_NAME = 'Team (Telegram app)';
const teamOn = () => !!(me && me.role === 'admin' && db);
const reqKey = (acc, chatId, firstId) => (acc + '_' + chatId + '_' + firstId).replace(/[^\w-]/g, '_');
const countable = (k) => !isInternal(k) && groupIsRequest(k);
let teamBuf = {}, teamTimer = null;
function teamAdd(day, id, f) { (teamBuf[day] = teamBuf[day] || {})[id] = f; clearTimeout(teamTimer); teamTimer = setTimeout(flushTeam, 1500); }
async function flushTeam() {
  const buf = teamBuf; teamBuf = {};
  let added = 0;
  for (const [day, entries] of Object.entries(buf)) {
    const ref = doc(db, 'daily', day + '_' + TEAM);
    try {
      added += await runTransaction(db, async (tx) => {
        const cur = await tx.get(ref), ids = (cur.exists() && cur.data().ids) || {};
        const inc = {}, sh = {}, newIds = {};
        for (const [id, f] of Object.entries(entries)) {
          if (ids[id]) continue; newIds[id] = 1;
          for (const [k, v] of Object.entries(f)) if (k !== 'shift' && v) inc[k] = (inc[k] || 0) + v;
          if (f.shift && f.replied) { const o = sh[f.shift] = sh[f.shift] || { replied: 0, fast: 0, respSum: 0 }; o.replied++; o.fast += f.fast; o.respSum += f.respSum; }
        }
        const n = Object.keys(newIds).length; if (!n) return 0;
        const upd = { uid: TEAM, name: TEAM_NAME, day, ids: newIds };
        for (const [k, v] of Object.entries(inc)) upd[k] = increment(v);
        if (Object.keys(sh).length) { upd.sh = {}; for (const [nm, o] of Object.entries(sh)) upd.sh[nm] = { replied: increment(o.replied), fast: increment(o.fast), respSum: increment(o.respSum) }; }
        tx.set(ref, upd, { merge: true });
        return n;
      });
    } catch (e) { console.warn('team stats', e); }
  }
  return added;
}
function teamReply(it, outDate) {
  if (!teamOn() || !countable(it.k) || !it.firstId) return;
  const ms = outDate * 1000, s = shiftOf(ms), resp = Math.max(0, outDate - it.firstAt);
  teamAdd(s.day, 'r' + reqKey(it.acc, it.chatId, it.firstId), { replied: 1, fast: resp <= YELLOW ? 1 : 0, respSum: resp, shift: s.name });
}
function teamIncoming(it) {
  if (!teamOn() || !countable(it.k) || !it.firstId) return;
  teamAdd(shiftOf(it.firstAt * 1000).day, 'i' + reqKey(it.acc, it.chatId, it.firstId), { incoming: 1 });
}
// разовый импорт из истории Telegram за N дней
$('importBtn').onclick = async () => {
  const days = Math.max(1, Math.min(30, +$('importDays').value || 7));
  if (!Object.keys(live).length) return note2('importMsg', 'Connect Telegram on this computer first.', true);
  if (!confirm('Import requests and replies of the last ' + days + ' days from Telegram history? It takes a few minutes; keep this tab open.')) return;
  $('importBtn').disabled = true;
  const cutoff = nowSec() - days * 86400;
  let chats = 0, found = 0;
  try {
    for (const accId of Object.keys(live)) {
      const L = live[accId];
      const dlgs = [];
      for await (const d of L.c.iterDialogs({ limit: 600 })) { if (!d.date || d.date < cutoff) break; dlgs.push(d); }
      for (let di = 0; di < dlgs.length; di++) {
        const d = dlgs[di], e = d.entity, k = key(accId, String(d.id));
        if (!e || (d.isChannel && !d.isGroup) || (d.isUser && (e.bot || e.self || String(e.id) === '777000')) || !countable(k)) continue;
        note2('importMsg', esc(L.name) + ': chat ' + (di + 1) + ' of ' + dlgs.length + ' · found ' + found + ' answered requests');
        let msgs = [], off = 0;
        for (let page = 0; page < 4; page++) {
          let got;
          try { got = await L.c.getMessages(e, { limit: 100, offsetId: off }); }
          catch (x) { if (/FLOOD/.test(x.errorMessage || '')) { await sleep(((x.seconds || 10) + 1) * 1000); page--; continue; } break; }
          msgs = msgs.concat(got); if (got.length < 100 || got[got.length - 1].date < cutoff) break; off = got[got.length - 1].id;
          await sleep(300);
        }
        msgs = msgs.filter((m) => m.className === 'Message' && m.date >= cutoff).reverse();
        let pend = null;
        for (const m of msgs) {
          if (m.out) {
            if (pend) { const s = shiftOf(m.date * 1000), resp = m.date - pend.date; teamAdd(s.day, 'r' + reqKey(accId, String(d.id), pend.id), { replied: 1, fast: resp <= YELLOW ? 1 : 0, respSum: resp, shift: s.name }); found++; pend = null; }
          } else if (!pend && !isTrivial(m)) { pend = m; teamAdd(shiftOf(m.date * 1000).day, 'i' + reqKey(accId, String(d.id), m.id), { incoming: 1 }); }
        }
        chats++;
        await sleep(250);
      }
    }
    clearTimeout(teamTimer); await flushTeam();
    dailyCache = { from: '', rows: [] };
    note2('importMsg', 'Done: ' + chats + ' chats checked, ' + found + ' answered requests imported (already counted ones were skipped).');
    renderStats();
  } catch (x) { note2('importMsg', friendly(x), true); }
  $('importBtn').disabled = false;
};

async function afterSent(it, sentAt) {
  sentAt = sentAt || Date.now();
  if (isInternal(it.k) || it.kind === 'channel' || it.kind === 'bot') { delete queue[it.k]; replyTo = null; renderReplyBar(); renderQueue(); loadChat(true); return; }
  try {
    if (!claims[it.k] || claims[it.k].uid !== me.uid) {
      // написал в чат, не нажав «Взял» — берём автоматически (например, «hello» в группе)
      let extra;
      if (!queue[it.k]) {
        // запрос считается с первого сообщения водителей после нашего прошлого ответа
        let first = null;
        for (let i = chatMsgs.length - 1; i >= 0; i--) { const x = chatMsgs[i]; if (x.date * 1000 >= sentAt - 2000 && x.out) continue; if (x.out) break; if (x.className === 'Message') first = x; }
        if (first && first.date * 1000 > Date.now() - 12 * 3600e3) extra = { requestAt: first.date * 1000 };
      }
      await claimTask(it, true, extra);
    }
    const cl = claims[it.k];
    const t = cl && myTasks.find((x) => x.id === cl.task);
    if (cl && cl.task && !(t && t.firstReplyAt)) {
      const now = Date.now();
      const rs = Math.max(0, Math.round((now - (t ? t.requestAt : cl.at)) / 1000));
      await updateDoc(doc(db, 'replies', cl.task), { firstReplyAt: now, responseSec: rs });
      bumpDaily({ replied: 1, fast: rs <= YELLOW ? 1 : 0, respSum: rs, strict: isStrict(it.k) ? 1 : 0 });
    }
  } catch (e) { note('qMsg', friendly(e), true); }
  if (it.kind === 'group' && !(groupFlags[it.k] && groupFlags[it.k].working) && !isInternal(it.k)) setDoc(doc(db, 'groupFlags', it.k), { working: true, workingAt: Date.now() }, { merge: true }).catch(() => {});
  delete queue[it.k];
  replyTo = null; renderReplyBar();
  renderQueue(); renderChatHead(); loadChat(true);
}

// GramJS в браузере не принимает File напрямую — отдаём содержимое как CustomFile
async function tgFile(f) { return new CustomFile(f.name || 'file', f.size, '', Buffer.from(await f.arrayBuffer())); }
async function sendVoice(file, secs) {
  const it = openItem; const L = it && live[it.acc]; if (!L) return;
  progress(0);
  try {
    await L.c.sendFile(it.entity, {
      file: await tgFile(file), voiceNote: true, replyTo: replyTo || undefined, progressCallback: progress,
      attributes: [new Api.DocumentAttributeAudio({ voice: true, duration: secs })],
    });
    await afterSent(it);
  } catch (e) { alert(friendly(e)); }
  progress(null);
}

async function send() {
  const it = openItem; if (!it) return;
  const text = $('replyText').value.trim();
  if (!text && !pending.length) return;
  const L = live[it.acc]; if (!L) return alert('The Telegram account is not connected on this computer.');
  if (editing && !pending.length) {
    if (!text) return;
    try { await L.c.editMessage(it.entity, { message: editing, text }); const id = editing; editing = null; $('replyText').value = ''; renderReplyBar(); refreshMsgs([id]); }
    catch (e) { alert(friendly(e)); }
    return;
  }
  $('sendBtn').disabled = true;
  try {
    if (pending.length) {
      const files = pending.slice();
      for (let i = 0; i < files.length; i++) {
        progress(0);
        await L.c.sendFile(it.entity, { file: await tgFile(files[i]), caption: i === files.length - 1 ? text : '', replyTo: replyTo || undefined, progressCallback: progress, workers: 2 });
      }
      pending = []; renderPending();
    } else {
      await L.c.sendMessage(it.entity, { message: text, replyTo: replyTo || undefined });
    }
    $('replyText').value = '';
    await afterSent(it);
  } catch (e) { alert(friendly(e)); }
  progress(null);
  $('sendBtn').disabled = false;
}
$('sendBtn').onclick = send;
$('replyText').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); return; }
  if (e.key === 'ArrowUp' && !$('replyText').value && !editing) {   // как в Telegram: ↑ — править своё последнее
    const m = [...chatMsgs].reverse().find((x) => x.out && x.message && canEdit(x));
    if (m) { e.preventDefault(); startEdit(m); }
  }
};
$('replyText').addEventListener('input', () => {   // «печатает…» у водителя, не чаще раза в 5 сек
  const it = openItem, L = it && live[it.acc]; if (!L || !it.entity || Date.now() - typingSent < 5000 || !$('replyText').value) return;
  typingSent = Date.now();
  L.c.invoke(new Api.messages.SetTyping({ peer: it.entity, action: new Api.SendMessageTypingAction() })).catch(() => {});
});


/* ---------------- руководитель: сотрудники и отчёт ---------------- */
function partLabel(p) { return split.parts > 1 ? (p ? 'Part ' + p : 'All chats') : ''; }
function partSelect(uid, cur) {
  if (!(split.parts > 1)) return '<span class="mute">—</span>';
  let o = '<option value="0"' + (!cur ? ' selected' : '') + '>all chats</option>';
  for (let i = 1; i <= split.parts; i++) o += '<option value="' + i + '"' + (cur === i ? ' selected' : '') + '>part ' + i + '</option>';
  return '<select data-part="' + uid + '">' + o + '</select>';
}
function renderEmployees() {
  $('splitParts').value = String(split.parts || 1); $('splitOver').value = String(split.overflowMin || 10);
  const list = Object.entries(employees).sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''));
  const roster = SHIFTS.map((x) => '<div><b>' + shiftLabel(x.name) + ':</b> ' + (esc(list.filter(([, e]) => e.shift === x.name && e.active !== false).map(([, e]) => e.name).join(', ')) || '<span class="mute">nobody</span>') + '</div>').join('');
  $('empList').innerHTML = '<div class="roster">' + roster + '</div><table><tr><th>Name</th><th>Login</th><th>Role</th><th>Shift</th><th>Chats</th><th title="Can take difficult clients">⭐ Access</th><th>Salary $</th><th>Status</th><th></th></tr>' + list.map(([uid, e]) =>
    `<tr><td>${esc(e.name)}</td><td>${esc(e.login)}</td><td>${e.role === 'admin' ? 'manager' : 'employee'}</td><td>${shiftSelect(uid, e.shift || '')}</td><td>${partSelect(uid, e.part || 0)}</td><td><input type="checkbox" data-strict="${uid}" ${e.strict ? 'checked' : ''}></td><td><input type="number" min="0" data-sal="${uid}" value="${e.salary || ''}" placeholder="—" style="width:80px"></td>
     <td>${e.active === false ? '<span class="warn">disabled</span>' : '<span class="ok">active</span>'}</td>
     <td>${uid === me.uid ? '' : `<a href="#" data-u="${uid}">${e.active === false ? 'enable' : 'disable'}</a>`}</td></tr>`).join('') + '</table>';
  $('empList').querySelectorAll('select[data-part]').forEach((sel) => {
    sel.onchange = async () => { try { await updateDoc(doc(db, 'employees', sel.dataset.part), { part: +sel.value }); if (sel.dataset.part === me.uid) { me.part = +sel.value; renderQueue(); } } catch (x) { alert(friendly(x)); } };
  });
  $('empList').querySelectorAll('[data-strict]').forEach((c) => { c.onchange = () => updateDoc(doc(db, 'employees', c.dataset.strict), { strict: c.checked }).catch((x) => alert(friendly(x))); });
  $('empList').querySelectorAll('[data-sal]').forEach((c) => { c.onchange = () => updateDoc(doc(db, 'employees', c.dataset.sal), { salary: +c.value || 0 }).catch((x) => alert(friendly(x))); });
  $('empList').querySelectorAll('select[data-shift]').forEach((sel) => {
    sel.onchange = async () => { try { await updateDoc(doc(db, 'employees', sel.dataset.shift), { shift: sel.value }); if (sel.dataset.shift === me.uid) { me.shift = sel.value; tick(); } } catch (x) { alert(friendly(x)); } };
  });
  $('empList').querySelectorAll('a[data-u]').forEach((a) => {
    a.onclick = async (ev) => { ev.preventDefault(); const e = employees[a.dataset.u]; try { await updateDoc(doc(db, 'employees', a.dataset.u), { active: e.active === false }); } catch (x) { alert(friendly(x)); } };
  });
}

$('splitSave').onclick = async () => {
  const parts = Math.max(1, Math.min(6, +$('splitParts').value || 1)), overflowMin = Math.max(1, +$('splitOver').value || 10);
  try { await setDoc(doc(db, 'config', 'split'), { parts, overflowMin }); note('splitMsg', parts > 1 ? 'Saved. Now pick a part for each employee in the table below.' : 'Splitting is off, everyone sees all chats.'); }
  catch (e) { note('splitMsg', friendly(e), true); }
};
$('addEmp').onclick = async () => {
  const name = $('eName').value.trim(), l = $('eLogin').value.trim(), p = $('ePw').value;
  if (!name || !l || p.length < 6) return note('empMsg', 'Name, login and password are required (at least 6 characters).', true);
  if (!/^[a-z0-9._-]+$/i.test(l)) return note('empMsg', 'Login must use Latin letters and digits only, e.g. ali or ali.k', true);
  note('empMsg', 'Creating…');
  try {
    // отдельный экземпляр, чтобы не выйти из своего аккаунта
    const sec = initializeApp(cfg, 'add-' + Date.now());
    const cred = await createUserWithEmailAndPassword(getAuth(sec), loginToEmail(l), p);
    await signOut(getAuth(sec));
    await setDoc(doc(db, 'employees', cred.user.uid), { name, login: l.toLowerCase(), role: $('eRole').value, shift: $('eShift').value, active: true, created: Date.now() });
    $('eName').value = ''; $('eLogin').value = ''; $('ePw').value = '';
    note('empMsg', 'Done. Give the employee the login “' + esc(l.toLowerCase()) + '” and the password.');
  } catch (e) { note('empMsg', friendly(e), true); }
};

$('chPw').onclick = async () => {
  const p = prompt('New password (at least 6 characters):'); if (!p) return;
  try { await updatePassword(auth.currentUser, p); alert('Password changed.'); }
  catch (e) { alert(/requires-recent-login/.test(e.code || '') ? 'Sign out and back in, then try again.' : friendly(e)); }
};

$('repBtn').onclick = async () => {
  const d1 = $('rd1').value, d2 = $('rd2').value;
  if (!d1 || !d2 || d1 > d2) return note('repMsg', 'Check the dates.', true);
  note('repMsg', 'Calculating…');
  try {
    const qs = await getDocs(query(collection(db, 'replies'), where('shiftDay', '>=', d1), where('shiftDay', '<=', d2)));
    const rows = []; qs.forEach((d) => rows.push(d.data()));
    const cs = await getDocs(query(collection(db, 'calls'), where('shiftDay', '>=', d1), where('shiftDay', '<=', d2)));
    const crow = []; cs.forEach((d) => crow.push(d.data()));
    const ss = await getDocs(query(collection(db, 'skips'), where('shiftDay', '>=', d1), where('shiftDay', '<=', d2)));
    const srow = []; ss.forEach((d) => srow.push(d.data()));
    renderReport(rows, crow, srow);
    note('repMsg', rows.length ? '' : 'No replies through the app for these dates.');
  } catch (e) { note('repMsg', friendly(e), true); }
};

function offShift(rows, sh) { return rows.filter((r) => { const t = r.claimAt || r.requestAt; return t && shiftOf(t).name !== sh; }).length; }
function avg(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }
function stats(rows) {
  const fin = rows.filter((r) => r.state === 'done');
  const resp = rows.map((r) => r.responseSec).filter((x) => x != null);
  const hand = fin.map((r) => r.handleSec).filter((x) => x != null);
  return {
    n: fin.length, closed: rows.filter((r) => r.state === 'closed').length, open: rows.filter((r) => r.state === 'work').length,
    resp: avg(resp), fast: resp.length ? resp.filter((x) => x <= YELLOW).length / resp.length : null, hand: avg(hand),
  };
}
const fmt = (x) => (x == null ? '—' : dur(x));
function statRow(label, s) {
  return `<tr><td>${label}</td><td class="n">${s.n}</td><td class="n">${fmt(s.resp)}</td><td class="n">${s.fast == null ? '—' : Math.round(s.fast * 100) + '%'}</td><td class="n">${fmt(s.hand)}</td><td class="n">${s.closed}</td><td class="n">${s.open}</td></tr>`;
}
const HEAD = '<tr><th></th><th class="n">Done</th><th class="n">Time to reply</th><th class="n">Replied within 5 min</th><th class="n">Work time</th><th class="n">No reply</th><th class="n">Not finished</th></tr>';
function renderReport(rows, callRows, skipRows) {
  const by = (f) => { const m = {}; rows.forEach((r) => { (m[f(r)] = m[f(r)] || []).push(r); }); return m; };
  const emp = by((r) => r.name);
  let h = '<p class="small mute">Time to reply: from the driver’s first message to the first reply. Work time: from “Take” to “Done”.</p>';
  h += '<h3>By employee</h3><table>' + HEAD + Object.keys(emp).sort().map((n) => statRow(esc(n) + (empShiftByName(n) ? '<div class="mute small">' + esc(shiftLabel(empShiftByName(n))) + (offShift(emp[n], empShiftByName(n)) ? ' · ' + offShift(emp[n], empShiftByName(n)) + ' outside own shift' : '') + '</div>' : ''), stats(emp[n]))).join('') + statRow('<b>Total</b>', stats(rows)) + '</table>';
  const sh = by((r) => r.doneShift || (r.shiftDay + '_' + r.shift));
  h += '<h3>By shift</h3><table>' + HEAD.replace('<th></th>', '<th>Shift</th>') + Object.keys(sh).sort().map((n) => {
    const who = [...new Set(sh[n].map((r) => r.name))].join(', ');
    return statRow(esc(n.replace('_', ' · ')) + '<div class="mute small">' + esc(who) + '</div>', stats(sh[n]));
  }).join('') + '</table>';
  callRows = callRows || [];
  if (callRows.length) {
    const ans = callRows.filter((c) => c.state === 'answered'), miss = callRows.filter((c) => c.state === 'missed');
    const per = {}; ans.forEach((c) => { const n = c.takenBy || 'not marked'; per[n] = per[n] || { n: 0, t: 0 }; per[n].n++; per[n].t += c.duration || 0; });
    h += '<h3>Calls</h3><p class="small">Total: <b>' + callRows.length + '</b> · answered: <b>' + ans.length + '</b> · missed: <b class="warn">' + miss.length + '</b></p>';
    h += '<table><tr><th>Who answered</th><th class="n">Calls</th><th class="n">Total time</th></tr>' + Object.keys(per).sort().map((n) => '<tr><td>' + esc(n) + '</td><td class="n">' + per[n].n + '</td><td class="n">' + dur(per[n].t) + '</td></tr>').join('') + '</table>';
  }
  skipRows = (skipRows || []).sort((a, b) => b.at - a.at);
  if (skipRows.length) {
    const per = {}; skipRows.forEach((x) => { per[x.name] = (per[x.name] || 0) + 1; });
    h += '<h3>Skips</h3><p class="small">' + Object.keys(per).sort().map((n) => esc(n) + ': <b>' + per[n] + '</b>').join(' · ') + '</p>';
    h += '<div class="scroll" style="max-height:360px"><table><tr><th>Who</th><th>When</th><th>Group</th><th>Account</th><th class="n">Messages</th><th></th></tr>' + skipRows.map((x, i) =>
      `<tr><td>${esc(x.name)}</td><td>${new Date(x.at).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td>${esc(x.chat)}</td><td>${esc(x.accName || '')}</td><td class="n">${x.count || 1}</td><td><a href="#" data-skip="${i}">open</a></td></tr>`).join('') + '</table></div>';
  }
  $('report').innerHTML = h;
  $('report').querySelectorAll('[data-skip]').forEach((a) => {
    a.onclick = (e) => { e.preventDefault(); const x = skipRows[+a.dataset.skip]; tab('queue'); openChat(key(x.acc, x.chatId), { k: key(x.acc, x.chatId), acc: x.acc, chatId: x.chatId, title: x.chat, kind: 'group' }); };
  });
}

/* тестовый доступ только при локальной проверке */
if (location.hostname === '127.0.0.1' && /[?&]test/.test(location.search)) {
  window.__t = { setSplit: (p, mp) => { split = { parts: p, overflowMin: 10 }; me.part = mp; renderQueue(); }, accBar: renderAccBar, queue, live, ring: (id, r) => { ringing[id] = r; renderCalls(); }, claims: () => claims, setDone: (d) => { myTasks = d; myShiftKey = 'x'; renderMine(); }, setMe: (m) => { me = m; show('scrApp'); tab('queue'); }, openChat, renderQueue, saved: (a) => { saved = a; }, stats: (rows, dash) => { dailyCache = { from: '0000', rows, at: Date.now() + 1e9 }; dashRows = dash; tab('stats'); }, flags: (f) => { groupFlags = f; renderQueue(); renderChatHead(); }, tpls: (t) => { templates = t; }, setNote: (n) => { tnote = n; renderNote(); }, emps: (e) => { employees = e; $("adminTab").classList.remove('hidden'); tab('admin'); renderEmployees(); } };
}
