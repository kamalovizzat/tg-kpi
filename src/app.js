/* Рабочий клиент Telegram для команды.
   Сборка: см. README (esbuild собирает этот файл в work/app.js). */
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage } from 'telegram/events';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword, onAuthStateChanged, signOut, updatePassword } from 'firebase/auth';
import { getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, onSnapshot, query, where, getDocs } from 'firebase/firestore';

/* ---------------- утилиты ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
const DOMAIN = '@tg-kpi.app';
const loginToEmail = (l) => l.trim().toLowerCase().replace(/\s+/g, '') + DOMAIN;
const nowSec = () => Math.floor(Date.now() / 1000);
const pad = (n) => (n < 10 ? '0' : '') + n;
const hm = (sec) => { const d = new Date(sec * 1000); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const dur = (s) => { s = Math.max(0, Math.round(s)); if (s < 60) return s + ' с'; const m = Math.floor(s / 60); if (m < 60) return m + ' мин'; return Math.floor(m / 60) + ' ч ' + (m % 60) + ' мин'; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRIVIAL = /^\s*(ok|okay|ок|окей|оке|хорошо|понял|понятно|спасибо|спс|сп|рахмат|thanks|thank you|thank u|thx|ty|good|great|got it|👍|🙏|👌|✅|\+)[\s!.)]*$/i;
const RECENT_SEC = 24 * 3600;          // при запуске смотрим запросы за последние 24 часа
const YELLOW = 5 * 60, RED = 10 * 60;   // пороги ожидания

const SHIFTS = [{ name: 'Утро', from: 7 }, { name: 'День', from: 15 }, { name: 'Ночь', from: 23 }];
function shiftOf(ms) {
  const d = new Date(ms); const h = d.getHours();
  let s = SHIFTS[2];
  if (h >= 7 && h < 15) s = SHIFTS[0]; else if (h >= 15 && h < 23) s = SHIFTS[1];
  const day = new Date(d); if (h < 7) day.setDate(day.getDate() - 1);   // ночь после полуночи относится к прошлому дню
  return { name: s.name, day: day.getFullYear() + '-' + pad(day.getMonth() + 1) + '-' + pad(day.getDate()) };
}

function friendly(e) {
  const m = (e && (e.errorMessage || e.code || e.message)) || String(e);
  if (/auth\/(invalid-credential|wrong-password|user-not-found|invalid-email)/.test(m)) return 'Неверный логин или пароль.';
  if (/auth\/email-already-in-use/.test(m)) return 'Такой логин уже занят.';
  if (/auth\/weak-password/.test(m)) return 'Пароль слишком короткий, нужно минимум 6 символов.';
  if (/auth\/too-many-requests/.test(m)) return 'Слишком много попыток. Подождите пару минут.';
  if (/permission-denied|insufficient permissions/i.test(m)) return 'Нет доступа. Проверьте, что правила базы вставлены, а ваш аккаунт активен.';
  if (/PHONE_CODE_INVALID/.test(m)) return 'Неверный код.';
  if (/PHONE_CODE_EXPIRED/.test(m)) return 'Код устарел, запросите новый.';
  if (/PASSWORD_HASH_INVALID/.test(m)) return 'Неверный пароль двухэтапной проверки.';
  if (/API_ID_INVALID/.test(m)) return 'Неверные api_id / api_hash.';
  if (/PHONE_NUMBER_INVALID/.test(m)) return 'Неверный номер. Пишите с кодом страны, например +998...';
  if (/FLOOD/.test(m)) return 'Telegram просит подождать: ' + esc(m);
  if (/NO_CONNECT/.test(m)) return 'Не удаётся соединиться с Telegram. Выключите VPN или прокси и попробуйте ещё раз.';
  return esc(m);
}

/* ---------------- Firebase ---------------- */
const cfg = window.FIREBASE_CONFIG;
if (!cfg || !cfg.apiKey || /ВСТАВЬТЕ/.test(cfg.apiKey)) {
  document.body.innerHTML = '<main class="pad"><h1>Программа ещё не настроена</h1><p>Нужно вписать настройки Firebase в файл <code>work/config.js</code>.</p></main>';
  throw new Error('no firebase config');
}
const fb = initializeApp(cfg);
const auth = getAuth(fb);
const db = getFirestore(fb);

let me = null;          // {uid, name, login, role}
let employees = {};     // uid -> данные
let tgApi = null;       // {id, hash}
let unsub = [];

/* ---------------- экраны ---------------- */
function show(id) { ['scrLogin', 'scrSetup', 'scrApp'].forEach((x) => $(x).classList.toggle('hidden', x !== id)); }
function note(el, t, bad) { $(el).innerHTML = t || ''; $(el).className = 'note ' + (bad ? 'warn' : 'mute'); }

let settingUp = false;
onAuthStateChanged(auth, async (u) => {
  if (settingUp) return;
  unsub.forEach((f) => { try { f(); } catch (e) {} }); unsub = [];
  if (!u) { me = null; await showLogin(); return; }
  try {
    const snap = await getDoc(doc(db, 'employees', u.uid));
    if (!snap.exists() || snap.data().active === false) {
      note('loginMsg', 'Этот аккаунт не активен. Обратитесь к руководителю.', true);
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
  if (!l || !p) return note('loginMsg', 'Введите логин и пароль.', true);
  note('loginMsg', 'Вхожу…');
  try { await signInWithEmailAndPassword(auth, loginToEmail(l), p); } catch (e) { note('loginMsg', friendly(e), true); }
};
$('loginPw').onkeydown = (e) => { if (e.key === 'Enter') $('loginBtn').onclick(); };

$('setupBtn').onclick = async () => {
  const name = $('setupName').value.trim(), l = $('setupLogin').value.trim(), p = $('setupPw').value;
  if (!name || !l || p.length < 6) return note('setupMsg', 'Заполните имя, логин и пароль (минимум 6 символов).', true);
  note('setupMsg', 'Создаю…');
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
  $('meName').textContent = me.name + (me.role === 'admin' ? ' (руководитель)' : '');
  $('adminTab').classList.toggle('hidden', me.role !== 'admin');
  tick();
  unsub.push(onSnapshot(collection(db, 'employees'), (s) => {
    employees = {}; s.forEach((d) => { employees[d.id] = d.data(); });
    if (me.role === 'admin') renderEmployees();
  }, () => {}));
  unsub.push(onSnapshot(doc(db, 'config', 'telegram'), (s) => {
    tgApi = s.exists() ? s.data() : null;
    renderTg();
    if (tgApi) connectAll();
  }, (e) => note('tgMsg', friendly(e), true)));
  unsub.push(onSnapshot(collection(db, 'claims'), (s) => {
    claims = {}; s.forEach((d) => { claims[d.id] = d.data(); });
    renderQueue(); renderChatHead();
  }, () => {}));
  if (me.role === 'admin') {
    const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    $('rd1').value = iso(new Date(Date.now() - 6 * 86400000)); $('rd2').value = iso(new Date());
  }
  tab('queue');
}

function tick() {
  const s = shiftOf(Date.now());
  $('shiftNow').textContent = 'Смена: ' + s.name;
}
setInterval(() => { if (me) { tick(); renderQueue(); } }, 15000);

document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => tab(b.dataset.tab); });
function tab(t) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  ['queue', 'tg', 'admin'].forEach((x) => $('tab_' + x).classList.toggle('hidden', x !== t));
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
  $('tgConf').classList.toggle('hidden', !!tgApi || me.role !== 'admin');
  $('tgNoConf').classList.toggle('hidden', !!tgApi || me.role === 'admin');
  $('tgMain').classList.toggle('hidden', !tgApi);
  $('tgAccounts').innerHTML = saved.length ? saved.map((a) =>
    `<span class="chip">${live[a.id] ? '🟢' : '⚪️'} ${esc(a.name)}${a.username ? ' <span class="mute">@' + esc(a.username) + '</span>' : ''} <a href="#" data-id="${esc(a.id)}" class="mute">отключить</a></span>`).join('')
    : '<span class="mute">На этом компьютере аккаунты ещё не подключены.</span>';
  $('tgAccounts').querySelectorAll('a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); disconnectAcc(a.dataset.id); }; });
  const n = Object.keys(live).length;
  $('tgState').textContent = saved.length ? (n + ' из ' + saved.length + ' аккаунтов онлайн') : 'Telegram не подключён';
  $('tgState').className = 'pill ' + (saved.length && n === saved.length ? 'ok' : 'warnbg');
}

$('saveConf').onclick = async () => {
  const id = $('apiId').value.trim(), hash = $('apiHash').value.trim();
  if (!/^\d+$/.test(id) || !/^[0-9a-f]{32}$/i.test(hash)) return note('tgMsg', 'api_id это число, api_hash это 32 символа. Проверьте, что скопировали полностью.', true);
  try { await setDoc(doc(db, 'config', 'telegram'), { id, hash }); note('tgMsg', 'Ключи сохранены для всей команды. Теперь подключите аккаунт.'); }
  catch (e) { note('tgMsg', friendly(e), true); }
};

$('sendCode').onclick = async () => {
  const phone = $('phone').value.replace(/[^\d+]/g, '');
  if (phone.length < 8) return note('tgMsg', 'Введите номер с кодом страны.', true);
  const c = makeClient('');
  $('sendCode').disabled = true;
  note('tgMsg', 'Подключаюсь к Telegram…');
  try {
    await withTimeout(c.connect());
    await c.start({
      phoneNumber: async () => phone,
      phoneCode: () => { $('codeL').classList.remove('hidden'); $('signIn').classList.remove('hidden'); note('tgMsg', 'Код пришёл в Telegram этого аккаунта. Введите его и нажмите «Войти».'); return ask('code'); },
      password: () => { $('pwL').classList.remove('hidden'); note('tgMsg', 'Включена двухэтапная проверка. Введите пароль и нажмите «Войти».'); return ask('pw'); },
      onError: async (e) => { note('tgMsg', friendly(e), true); return /API_ID|PHONE_NUMBER/.test((e && e.errorMessage) || ''); },
    });
    const u = await c.getMe();
    const acc = { id: String(u.id), session: c.session.save(), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || String(u.id), username: u.username || '' };
    saved = saved.filter((a) => a.id !== acc.id).concat([acc]); LS.set('work.tg.accounts', saved);
    ['codeL', 'signIn', 'pwL'].forEach((x) => $(x).classList.add('hidden'));
    $('phone').value = ''; $('code').value = ''; $('pw').value = '';
    note('tgMsg', 'Аккаунт «' + esc(acc.name) + '» подключён.');
    await attach(acc, c);
  } catch (e) { note('tgMsg', friendly(e), true); }
  $('sendCode').disabled = false;
};
$('signIn').onclick = () => {
  if (!$('pwL').classList.contains('hidden') && waiters.pw) { const w = waiters.pw; delete waiters.pw; w($('pw').value); note('tgMsg', 'Проверяю пароль…'); return; }
  if (waiters.code) { const w = waiters.code; delete waiters.code; w($('code').value.trim()); note('tgMsg', 'Проверяю код…'); }
};

async function disconnectAcc(id) {
  if (!confirm('Отключить этот аккаунт на этом компьютере?')) return;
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
      if (!(await c.checkAuthorization())) { note('tgMsg', 'Вход в «' + esc(acc.name) + '» больше не действует. Отключите и войдите заново.', true); tab('tg'); continue; }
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
  scan(acc.id).catch((e) => note('tgMsg', friendly(e), true));
}

/* ---------------- очередь ---------------- */
const queue = {};   // key acc_chat -> item
let claims = {};    // key -> {uid, name, at}
let current = null; // ключ открытого чата
let filter = 'all';

const key = (acc, chat) => acc + '_' + chat;
const isTrivial = (m) => !!m.sticker || (!m.media && TRIVIAL.test(m.message || ''));
const titleOf = (e) => (e && (e.title || [e.firstName, e.lastName].filter(Boolean).join(' ') || e.username)) || 'Без имени';

async function scan(accId) {
  const L = live[accId]; if (!L) return;
  note('qMsg', 'Загружаю чаты «' + esc(L.name) + '»…');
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
    } else if (dlg.isGroup) groups.push(dlg);
  }
  renderQueue();
  // упоминания в группах
  for (let i = 0; i < groups.length; i++) {
    const dlg = groups[i];
    note('qMsg', 'Проверяю упоминания в группах «' + esc(L.name) + '»: ' + (i + 1) + ' из ' + groups.length);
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
  const it = queue[k];
  if (it) { it.count += cnt; it.lastAt = last.date; it.lastId = last.id; it.preview = preview(last); }
  else queue[k] = { k, acc, chatId, entity, kind, title: titleOf(entity), firstAt: first.date, firstId: first.id, lastAt: last.date, lastId: last.id, count: cnt, preview: preview(last) };
}
function preview(m) {
  if (m.message) return m.message.slice(0, 90);
  if (m.photo) return '[фото]'; if (m.voice) return '[голосовое]'; if (m.video) return '[видео]'; if (m.document) return '[файл]';
  return '[сообщение]';
}

async function onNewMessage(accId, ev) {
  const m = ev.message; if (!m || m.className !== 'Message') return;
  const chatId = String(m.chatId);
  const k = key(accId, chatId);
  if (ev.isPrivate) {
    if (m.out) { if (queue[k]) resolve(k); }
    else {
      const chat = await m.getChat();
      if (!chat || chat.bot || String(chat.id) === '777000') return;
      if (isTrivial(m)) { if (current === k) loadChat(); return; }
      upsert(accId, chatId, chat, 'private', m, m, 1);
    }
  } else if (ev.isGroup) {
    if (m.out) { if (queue[k]) resolve(k); }
    else if (m.mentioned) { upsert(accId, chatId, await m.getChat(), 'group', m, m, 1); }
  } else return;
  renderQueue();
  if (current === k) loadChat();
}

function resolve(k) {
  delete queue[k];
  if (claims[k]) deleteDoc(doc(db, 'claims', k)).catch(() => {});
}

function renderQueue() {
  if (!me) return;
  const now = nowSec();
  let items = Object.values(queue).sort((a, b) => a.firstAt - b.firstAt);
  if (filter === 'mine') items = items.filter((i) => claims[i.k] && claims[i.k].uid === me.uid);
  if (filter === 'free') items = items.filter((i) => !claims[i.k]);
  const total = Object.keys(queue).length;
  $('qCount').textContent = total;
  $('queueList').innerHTML = items.length ? items.map((i) => {
    const w = now - i.firstAt, cl = claims[i.k];
    const lvl = w >= RED ? 'red' : w >= YELLOW ? 'yel' : '';
    const acc = saved.length > 1 && live[i.acc] ? '<span class="mute small"> · ' + esc(live[i.acc].name) + '</span>' : '';
    return `<div class="qi ${lvl} ${current === i.k ? 'sel' : ''}" data-k="${esc(i.k)}">
      <div class="qt"><b>${i.kind === 'group' ? '👥 ' : ''}${esc(i.title)}</b>${acc}<span class="wait">${dur(w)}</span></div>
      <div class="qp">${i.count > 1 ? '<span class="cnt">' + i.count + '</span>' : ''}${esc(i.preview)}</div>
      <div class="qc">${cl ? (cl.uid === me.uid ? '🔒 Вы взяли' : '🔒 ' + esc(cl.name)) : '<span class="mute">свободен</span>'}</div>
    </div>`;
  }).join('') : '<div class="empty">' + (saved.length ? 'Очередь пуста 🎉' : 'Подключите Telegram на вкладке «Telegram».') + '</div>';
  $('queueList').querySelectorAll('.qi').forEach((el) => { el.onclick = () => openChat(el.dataset.k); });
}
document.querySelectorAll('[data-f]').forEach((b) => {
  b.onclick = () => { filter = b.dataset.f; document.querySelectorAll('[data-f]').forEach((x) => x.classList.toggle('on', x === b)); renderQueue(); };
});
$('rescan').onclick = () => { for (const k of Object.keys(queue)) delete queue[k]; renderQueue(); Object.keys(live).forEach((a) => scan(a)); };

/* ---------------- открытый чат ---------------- */
let openItem = null;   // снимок открытого запроса (сохраняется, даже если он ушёл из очереди)
let replyTo = null;

function openChat(k) {
  current = k; openItem = { ...queue[k] };
  replyTo = openItem.kind === 'group' ? openItem.lastId : null;
  $('chatPane').classList.remove('hidden'); $('chatEmpty').classList.add('hidden');
  $('replyText').value = '';
  renderQueue(); renderChatHead(); loadChat();
  $('replyText').focus();
}

function renderChatHead() {
  if (!openItem) return;
  const cl = claims[openItem.k], inQ = !!queue[openItem.k];
  $('chatTitle').textContent = (openItem.kind === 'group' ? '👥 ' : '') + openItem.title;
  $('chatSub').textContent = inQ ? 'Ждёт ' + dur(nowSec() - openItem.firstAt) + ' · с ' + hm(openItem.firstAt) : 'Запрос закрыт';
  $('claimInfo').innerHTML = cl ? (cl.uid === me.uid ? '🔒 Вы взяли в работу' : '🔒 Взял(а): <b>' + esc(cl.name) + '</b>') : '';
  $('claimBtn').classList.toggle('hidden', !inQ || (cl && cl.uid === me.uid));
  $('claimBtn').textContent = cl ? 'Забрать себе' : 'Взял в работу';
  $('releaseBtn').classList.toggle('hidden', !(cl && cl.uid === me.uid));
  $('doneBtn').classList.toggle('hidden', !inQ);
}

$('claimBtn').onclick = async () => {
  if (!openItem) return;
  const cl = claims[openItem.k];
  if (cl && cl.uid !== me.uid && !confirm('Этот запрос уже взял(а) ' + cl.name + '. Забрать себе?')) return;
  try { await setDoc(doc(db, 'claims', openItem.k), { uid: me.uid, name: me.name, at: Date.now(), reqId: openItem.firstId }); }
  catch (e) { alert(friendly(e)); }
};
$('releaseBtn').onclick = () => { if (openItem) deleteDoc(doc(db, 'claims', openItem.k)).catch(() => {}); };
$('doneBtn').onclick = () => {
  if (!openItem || !confirm('Закрыть запрос без ответа? (например, водитель сам решил вопрос)')) return;
  resolve(openItem.k); renderQueue(); renderChatHead();
};

async function loadChat() {
  const it = openItem; if (!it) return;
  const L = live[it.acc]; if (!L) return;
  const box = $('msgs');
  try {
    const msgs = await L.c.getMessages(it.entity, { limit: 40 });
    if (!openItem || openItem.k !== it.k) return;
    msgs.reverse();
    box.innerHTML = msgs.filter((m) => m.className === 'Message').map((m) => {
      let who = '';
      if (it.kind === 'group' && !m.out) who = '<div class="who">' + esc(titleOf(m.sender)) + '</div>';
      const body = m.message ? esc(m.message).replace(/\n/g, '<br>') : '<i class="mute">' + preview(m) + '</i>';
      const mark = (it.kind === 'group' && m.mentioned) ? ' ment' : '';
      return `<div class="msg ${m.out ? 'out' : 'in'}${mark}" data-id="${m.id}">${who}${body}<div class="tm">${hm(m.date)}</div></div>`;
    }).join('');
    if (it.kind === 'group') {
      box.querySelectorAll('.msg.in').forEach((el) => { el.title = 'Нажмите, чтобы ответить на это сообщение'; el.onclick = () => { replyTo = +el.dataset.id; markReply(); }; });
      markReply();
    }
    box.scrollTop = box.scrollHeight;
    renderChatHead();
  } catch (e) { box.innerHTML = '<div class="warn">' + friendly(e) + '</div>'; }
}
function markReply() {
  $('msgs').querySelectorAll('.msg').forEach((el) => el.classList.toggle('rt', +el.dataset.id === replyTo));
}

async function send() {
  const it = openItem; if (!it) return;
  const text = $('replyText').value.trim(); if (!text) return;
  const L = live[it.acc]; if (!L) return alert('Аккаунт Telegram не подключён на этом компьютере.');
  $('sendBtn').disabled = true;
  try {
    await L.c.sendMessage(it.entity, { message: text, replyTo: replyTo || undefined });
    $('replyText').value = '';
    const wasOpen = !!queue[it.k];
    const req = wasOpen ? queue[it.k] : null;
    resolve(it.k);
    if (req) logReply(req).catch(() => {});
    renderQueue(); loadChat();
  } catch (e) { alert(friendly(e)); }
  $('sendBtn').disabled = false;
}
$('sendBtn').onclick = send;
$('replyText').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } };

async function logReply(req) {
  const cl = claims[req.k];
  const replyAt = Date.now();
  const id = req.k + '_' + req.firstId;
  const s = shiftOf(req.firstAt * 1000);
  await setDoc(doc(db, 'replies', id), {
    uid: me.uid, name: me.name, acc: req.acc, accName: (live[req.acc] && live[req.acc].name) || '',
    chatId: req.chatId, chat: req.title, kind: req.kind, msgs: req.count,
    requestAt: req.firstAt * 1000, replyAt, responseSec: Math.round(replyAt / 1000 - req.firstAt),
    claimedBy: cl ? cl.name : '', claimedAt: cl ? cl.at : null, shift: s.name, shiftDay: s.day,
  });
}

/* ---------------- руководитель: сотрудники и отчёт ---------------- */
function renderEmployees() {
  const list = Object.entries(employees).sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''));
  $('empList').innerHTML = '<table><tr><th>Имя</th><th>Логин</th><th>Роль</th><th>Статус</th><th></th></tr>' + list.map(([uid, e]) =>
    `<tr><td>${esc(e.name)}</td><td>${esc(e.login)}</td><td>${e.role === 'admin' ? 'руководитель' : 'сотрудник'}</td>
     <td>${e.active === false ? '<span class="warn">отключён</span>' : '<span class="ok">активен</span>'}</td>
     <td>${uid === me.uid ? '' : `<a href="#" data-u="${uid}">${e.active === false ? 'включить' : 'отключить'}</a>`}</td></tr>`).join('') + '</table>';
  $('empList').querySelectorAll('a[data-u]').forEach((a) => {
    a.onclick = async (ev) => { ev.preventDefault(); const e = employees[a.dataset.u]; try { await updateDoc(doc(db, 'employees', a.dataset.u), { active: e.active === false }); } catch (x) { alert(friendly(x)); } };
  });
}

$('addEmp').onclick = async () => {
  const name = $('eName').value.trim(), l = $('eLogin').value.trim(), p = $('ePw').value;
  if (!name || !l || p.length < 6) return note('empMsg', 'Нужны имя, логин и пароль (минимум 6 символов).', true);
  if (!/^[a-z0-9._-]+$/i.test(l)) return note('empMsg', 'Логин только латиницей и цифрами, например ali или ali.k', true);
  note('empMsg', 'Создаю…');
  try {
    // отдельный экземпляр, чтобы не выйти из своего аккаунта
    const sec = initializeApp(cfg, 'add-' + Date.now());
    const cred = await createUserWithEmailAndPassword(getAuth(sec), loginToEmail(l), p);
    await signOut(getAuth(sec));
    await setDoc(doc(db, 'employees', cred.user.uid), { name, login: l.toLowerCase(), role: $('eRole').value, active: true, created: Date.now() });
    $('eName').value = ''; $('eLogin').value = ''; $('ePw').value = '';
    note('empMsg', 'Готово. Передайте сотруднику логин «' + esc(l.toLowerCase()) + '» и пароль.');
  } catch (e) { note('empMsg', friendly(e), true); }
};

$('chPw').onclick = async () => {
  const p = prompt('Новый пароль (минимум 6 символов):'); if (!p) return;
  try { await updatePassword(auth.currentUser, p); alert('Пароль изменён.'); }
  catch (e) { alert(/requires-recent-login/.test(e.code || '') ? 'Выйдите и войдите заново, потом повторите.' : friendly(e)); }
};

$('repBtn').onclick = async () => {
  const d1 = $('rd1').value, d2 = $('rd2').value;
  if (!d1 || !d2 || d1 > d2) return note('repMsg', 'Проверьте даты.', true);
  note('repMsg', 'Считаю…');
  try {
    const qs = await getDocs(query(collection(db, 'replies'), where('shiftDay', '>=', d1), where('shiftDay', '<=', d2)));
    const rows = []; qs.forEach((d) => rows.push(d.data()));
    renderReport(rows);
    note('repMsg', rows.length ? '' : 'За эти даты ответов через программу нет.');
  } catch (e) { note('repMsg', friendly(e), true); }
};

function stats(rows) {
  const t = rows.map((r) => r.responseSec).sort((a, b) => a - b);
  const n = t.length; if (!n) return { n: 0 };
  return { n, avg: t.reduce((a, b) => a + b, 0) / n, med: t[Math.floor(n / 2)], fast: rows.filter((r) => r.responseSec <= YELLOW).length / n, slow: rows.filter((r) => r.responseSec > RED).length };
}
function statRow(label, s) {
  return `<tr><td>${label}</td><td class="n">${s.n}</td><td class="n">${s.n ? dur(s.avg) : '—'}</td><td class="n">${s.n ? dur(s.med) : '—'}</td><td class="n">${s.n ? Math.round(s.fast * 100) + '%' : '—'}</td><td class="n">${s.n ? s.slow : '—'}</td></tr>`;
}
const HEAD = '<tr><th></th><th class="n">Ответов</th><th class="n">Среднее время</th><th class="n">Медиана</th><th class="n">До 5 мин</th><th class="n">Дольше 10 мин</th></tr>';
function renderReport(rows) {
  const by = (f) => { const m = {}; rows.forEach((r) => { (m[f(r)] = m[f(r)] || []).push(r); }); return m; };
  const emp = by((r) => r.name);
  let h = '<h3>По сотрудникам</h3><table>' + HEAD + Object.keys(emp).sort().map((n) => statRow(esc(n), stats(emp[n]))).join('') + statRow('<b>Всего</b>', stats(rows)) + '</table>';
  const sh = by((r) => r.shiftDay + ' · ' + r.shift);
  h += '<h3>По сменам</h3><table>' + HEAD.replace('<th></th>', '<th>Смена</th>') + Object.keys(sh).sort().map((n) => {
    const who = [...new Set(sh[n].map((r) => r.name))].join(', ');
    return statRow(esc(n) + '<div class="mute small">' + esc(who) + '</div>', stats(sh[n]));
  }).join('') + '</table>';
  $('report').innerHTML = h;
}
