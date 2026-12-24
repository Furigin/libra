// =====================================================================
//  app.js — интерфейс: экраны, кнопки, таймеры, уведомления.
//  Логика подсчёта — в core.js, хранение и синхронизация — в store.js.
//
//  Как устроена перерисовка:
//   - render*() рисует экран целиком (когда поменялись данные или состав активных сессий);
//   - tick() раз в секунду обновляет только цифры (таймеры, баланс), чтобы не сбивать ввод.
// =====================================================================

import * as C from './core.js';
import { Store, cloudConfigured, SUPABASE_URL, SUPABASE_KEY } from './store.js';

const store = new Store();
let settings = C.mergeSettings();

// Состояние интерфейса (не синхронизируется, живёт в этом браузере)
const ui = {
  tab: 'home',
  subject: localStorage.getItem('studybalance.ui.subject') || '',
  playLabel: localStorage.getItem('studybalance.ui.playLabel') || 'Телефон',
  historyDays: 14,
  editingId: null,
};

// Сайт открыт внутри программы для ПК (окно агента грузит его с ?app=1).
// Тогда уведомления и звуки показывает сама программа, а сайт их не дублирует.
const IN_APP = new URLSearchParams(location.search).has('app');

let homeSignature = '';     // если изменилась — перерисовываем главный экран целиком
let prevBalance = null;     // для уведомлений «время заканчивается»
let streakCache = null;     // серия дней считается только при изменении данных

// ---------- мелкие помощники ----------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const iso = (ms) => new Date(ms).toISOString();
const setText = (id, text) => { const el = document.getElementById(id); if (el && el.textContent !== text) el.textContent = text; };

function subjectRatio(name) {
  const s = settings.subjects.find((x) => x.name === name);
  return Number(s ? s.ratio : settings.subjects[0].ratio) || 1;
}
function currentSubject() {
  return settings.subjects.some((s) => s.name === ui.subject) ? ui.subject : settings.subjects[0].name;
}
function getPomo() { return store.profile.state?.pomo || C.POMO_IDLE; }
async function setPomo(pomo) {
  store.profile.state = { ...(store.profile.state || {}), pomo };
  await store.saveProfile();
}
const activeSessions = (now = Date.now()) => store.list.filter((s) => C.isActive(s, now));

function todayRange(now) {
  const from = C.dayStart(now, settings.dayStartHour);
  const d = new Date(from); d.setDate(d.getDate() + 1);
  return [from, d.getTime()];
}

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3500);
}

// =====================================================================
//  Действия: старт / стоп
// =====================================================================

// Закрыть сессию «сейчас» (но не позже её planned_end)
async function endSession(s, now = Date.now()) {
  let end = now;
  if (s.planned_end) end = Math.min(end, Date.parse(s.planned_end));
  await store.saveSession({ ...s, ended_at: iso(Math.max(end, Date.parse(s.started_at))) });
}

// Остановить все ручные сессии (агентские останавливает сам агент)
async function stopManual(kinds = ['study', 'play', 'rest']) {
  const now = Date.now();
  for (const s of activeSessions(now)) {
    if (s.source === 'manual' && kinds.includes(s.kind)) await endSession(s, now);
  }
  // Если шёл фокус помодоро — он прерван
  const p = getPomo();
  if (p.phase === 'focus' && kinds.includes('study')) await setPomo({ ...C.POMO_IDLE });
}

async function startStudy() {
  await stopManual();
  await clearStudyPaused();
  const now = Date.now();
  const subject = currentSubject();
  await store.saveSession({
    id: C.uuid(), kind: 'study', label: subject, source: 'manual',
    started_at: iso(now), planned_end: iso(now + settings.maxStudyMin * C.MIN),
    ratio: subjectRatio(subject),
  });
  toast(`Учёба: ${subject}. Засчитается максимум ${C.fmtMin(settings.maxStudyMin)} подряд`);
}

async function startPlay() {
  await stopManual();
  const label = ui.playLabel.trim() || 'Игра';
  await store.saveSession({ id: C.uuid(), kind: 'play', label, source: 'manual', started_at: iso(Date.now()) });
}

async function startRest() {
  await stopManual();
  await store.saveSession({ id: C.uuid(), kind: 'rest', label: 'Отдых', source: 'manual', started_at: iso(Date.now()) });
}

// ---------- помодоро ----------
async function pomoStartFocus() {
  const prev = getPomo();
  await stopManual();
  const now = Date.now();
  const subject = currentSubject();
  const id = C.uuid();
  const focusMs = settings.pomo.focus * C.MIN;
  await store.saveSession({
    id, kind: 'study', label: subject, source: 'manual',
    started_at: iso(now), planned_end: iso(now + focusMs),
    ratio: subjectRatio(subject), bonus_pct: settings.pomo.bonusPct,
  });
  // Счётчик циклов продолжается, если это следующий фокус в той же серии
  const done = prev.phase === 'idle' ? 0 : (prev.done || 0);
  await setPomo({ phase: 'focus', phaseStart: now, phaseEnd: now + focusMs, done, sessionId: id, subject });
}

async function pomoStop() {
  const p = getPomo();
  if (p.phase === 'focus' && p.sessionId) {
    const s = store.sessions.get(p.sessionId);
    if (s && !s.ended_at) await endSession(s); // закончил раньше — без бонуса
  }
  await setPomo({ ...C.POMO_IDLE });
}

// ---------- пауза ----------
// Помодоро: кусок до паузы засчитывается, но БЕЗ бонуса; бонус дадут, если досидишь остаток.
async function pomoPause() {
  const p = getPomo();
  if (p.phase !== 'focus') return;
  const now = Date.now();
  const s = store.sessions.get(p.sessionId);
  if (s && !s.ended_at) await store.saveSession({ ...s, ended_at: iso(Math.max(now, Date.parse(s.started_at))), bonus_pct: 0 });
  await setPomo({
    ...p, phase: 'paused', sessionId: null, pausedAt: now,
    remaining: Math.max(0, p.phaseEnd - now), total: p.phaseEnd - p.phaseStart,
  });
}

async function pomoResume() {
  const p = getPomo();
  if (p.phase !== 'paused') return;
  await stopManual();
  const now = Date.now();
  const id = C.uuid();
  await store.saveSession({
    id, kind: 'study', label: p.subject, source: 'manual',
    started_at: iso(now), planned_end: iso(now + p.remaining),
    ratio: subjectRatio(p.subject), bonus_pct: settings.pomo.bonusPct,
  });
  await setPomo({
    phase: 'focus', phaseStart: now - (p.total - p.remaining), phaseEnd: now + p.remaining,
    done: p.done || 0, sessionId: id, subject: p.subject,
  });
}

// Учёба секундомером: пауза = закрыть кусок и запомнить предмет, «Продолжить» = новый кусок
function stopwatchStudy(now = Date.now()) {
  const pomoId = getPomo().sessionId;
  return activeSessions(now).find((s) => s.kind === 'study' && s.source === 'manual' && s.id !== pomoId && !(s.bonus_pct > 0));
}

async function studyPause() {
  const s = stopwatchStudy();
  if (!s) return;
  await endSession(s);
  store.profile.state = { ...(store.profile.state || {}), studyPaused: { subject: s.label, pausedAt: Date.now() } };
  await store.saveProfile();
}

async function studyResume() {
  const sp = store.profile.state?.studyPaused;
  if (sp && settings.subjects.some((x) => x.name === sp.subject)) ui.subject = sp.subject;
  await startStudy(); // startStudy сам сбросит studyPaused
}

async function clearStudyPaused() {
  if (!store.profile.state?.studyPaused) return;
  const { studyPaused, ...rest } = store.profile.state;
  store.profile.state = rest;
  await store.saveProfile();
}

// Одна кнопка «пауза/продолжить» — её же дёргает пункт меню в трее программы для ПК
async function togglePause() {
  const p = getPomo();
  if (p.phase === 'focus') { await pomoPause(); return 'Помодоро на паузе'; }
  if (p.phase === 'paused') { await pomoResume(); return 'Помодоро продолжается'; }
  if (stopwatchStudy()) { await studyPause(); return 'Учёба на паузе'; }
  if (store.profile.state?.studyPaused) { await studyResume(); return 'Учёба продолжается'; }
  return 'Сейчас нечего ставить на паузу';
}

// =====================================================================
//  Звук и уведомления
// =====================================================================
let audioCtx = null;
function beep(pattern = [880, 0, 880]) {
  if (!settings.sound || IN_APP) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    let t = audioCtx.currentTime;
    for (const freq of pattern) {
      if (freq) {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = freq; o.type = 'sine';
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
        o.connect(g).connect(audioCtx.destination);
        o.start(t); o.stop(t + 0.3);
      }
      t += 0.3;
    }
  } catch { /* звук недоступен — не страшно */ }
}

async function notify(title, body) {
  toast(`${title}. ${body}`);
  if (IN_APP) return; // в программе для ПК уведомления Windows показывает сама программа
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    // На Android уведомления работают только через service worker
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) reg.showNotification(title, { body, icon: 'icons/icon-192.png', tag: 'studybalance' });
    else new Notification(title, { body, icon: 'icons/icon-192.png' });
  } catch (e) { console.warn(e); }
}

// =====================================================================
//  Таймер: раз в секунду
// =====================================================================
let ticking = false;
async function tick() {
  if (ticking) return; // прошлый тик ещё ждёт сеть — не наслаиваем
  ticking = true;
  try { await tickInner(); } finally { ticking = false; }
}

async function tickInner() {
  const now = Date.now();

  // 1) Помодоро: фаза закончилась?
  const { pomo, events } = C.advancePomo(getPomo(), settings, now);
  if (events.length) {
    await setPomo(pomo);
    if (events.includes('focusDone')) {
      beep([660, 880, 1100]);
      notify('Фокус окончен', settings.pomo.autoBreak ? 'Перерыв! Встань, разомнись.' : 'Можно сделать перерыв.');
    }
    if (events.at(-1) === 'breakDone') {
      beep([1100, 0, 1100, 0, 1100]);
      notify('Перерыв окончен', 'Пора обратно — жми «Начать фокус».');
    }
  }

  // 2) Учёба, которая упёрлась в лимит или конец фокуса, — закрываем
  for (const s of store.list) {
    if (s.kind === 'study' && s.source === 'manual' && !s.ended_at && !s.deleted && s.planned_end && now >= Date.parse(s.planned_end)) {
      await store.saveSession({ ...s, ended_at: s.planned_end });
      if (!s.bonus_pct) notify('Учёба остановлена', `Прошло ${C.fmtMin(settings.maxStudyMin)} без помодоро. Если учишься дальше — нажми «Учусь» снова.`);
    }
  }

  // 3) Баланс и предупреждения (только пока идёт игра)
  const bal = C.computeBalance(store.list, now).balance;
  const playing = activeSessions(now).some((s) => s.kind === 'play');
  if (playing && prevBalance !== null) {
    const crossed = (x) => prevBalance > x && bal <= x;
    if (crossed(settings.warnLeftMin)) { beep([880]); notify('Игровое время заканчивается', `Осталось ${C.fmtMin(bal)}.`); }
    if (crossed(0)) { beep([440, 0, 440]); notify('Игровое время закончилось', 'Дальше — в долг. Пора учиться.'); }
    if (crossed(-settings.debtLimitMin)) { beep([330, 0, 330, 0, 330]); notify('Лимит долга превышен', `Ты в минусе на ${C.fmtMin(-bal)}. Закругляйся.`); }
  }
  prevBalance = bal;

  // 4) Напоминания «не засиживайся» (в программе для ПК их показывает сама программа)
  if (!IN_APP) checkReminders(now);

  // 5) Перерисовка
  if (ui.tab === 'home') {
    if (homeSignatureNow(now) !== homeSignature) renderHome();
    else updateHomeNumbers(now);
  }
  updateHeader();
  updateTitle(now);
}

// ---------- Напоминания ----------
// Это для телефона и браузера. У программы на ПК свои, подробнее: agent/notices.py
const remindSeen = {};     // «блок игры/учёбы» -> сколько раз уже напомнили
let lastGoalRemind = 0;

function checkReminders(now) {
  const r = settings.remind;
  const rules = [
    ['play', r.playEveryMin, (m) => ['Пора отдохнуть от игры', `Играешь уже ${C.fmtMin(m)}. Встань, разомни спину и глаза минут на 5–10.`]],
    ['study', r.studyEveryMin, (m) => ['Сделай перерыв', `Учишься уже ${C.fmtMin(m)} без перерыва. 5–10 минут отдыха — и голова снова варит.`]],
  ];
  for (const [kind, every, text] of rules) {
    if (!every) continue;
    const block = C.continuousBlock(store.list, kind, now);
    if (!block) continue;
    const times = Math.floor(block.min / every);
    const key = kind + block.start;
    if (times >= 1 && (remindSeen[key] || 0) < times) {
      remindSeen[key] = times;
      beep([660, 880]);
      notify(...text(block.min));
    }
  }
  // Цель на день не выполнена — напоминаем вечером раз в 2 часа (если сейчас не учишься)
  if (r.goalHour > 0 && new Date(now).getHours() >= r.goalHour && now - lastGoalRemind > 2 * 3600_000
      && !activeSessions(now).some((s) => s.kind === 'study')) {
    const [from, to] = todayRange(now);
    const studied = C.computeBalance(store.list, now, from, to).studyMin;
    if (studied < settings.dailyGoalMin) {
      lastGoalRemind = now;
      notify('Цель на сегодня ещё не выполнена', `Учёба: ${C.fmtMin(studied)} из ${C.fmtMin(settings.dailyGoalMin)}. Самое время позаниматься.`);
    }
  }
}

// =====================================================================
//  Главный экран
// =====================================================================
const KIND_NAME = { study: 'Учёба', play: 'Игра', rest: 'Отдых', adjust: 'Поправка' };

function balanceState(bal) {
  if (bal < 0) return 'neg';
  if (bal < settings.warnLeftMin) return 'low';
  return 'ok';
}

function warnings(now) {
  const list = [];
  const bal = C.computeBalance(store.list, now).balance;
  const act = activeSessions(now);
  const playing = act.some((s) => s.kind === 'play');
  const studying = act.some((s) => s.kind === 'study');
  if (playing && studying) list.push(['warn', 'Идёт и учёба, и игра. Пока играешь — учёба не засчитывается.']);
  if (bal <= -settings.debtLimitMin) list.push(['bad', `Лимит долга (${C.fmtMin(settings.debtLimitMin)}) превышен. Сначала учёба.`]);
  if (settings.dailyPlayLimitMin > 0) {
    const [from, to] = todayRange(now);
    const playToday = C.computeBalance(store.list, now, from, to).playMin;
    if (playToday >= settings.dailyPlayLimitMin) list.push(['bad', `Дневной лимит игры (${C.fmtMin(settings.dailyPlayLimitMin)}) исчерпан.`]);
  }
  return list;
}

// «Отпечаток» того, что видно на главном: если он поменялся — нужна полная перерисовка
function homeSignatureNow(now) {
  const p = getPomo();
  const bal = C.computeBalance(store.list, now).balance;
  return JSON.stringify([
    activeSessions(now).map((s) => s.id + s.kind), p.phase, p.done, p.sessionId, store.profile.state?.studyPaused?.pausedAt,
    warnings(now).map((w) => w[1]), balanceState(bal), store.status, settings.subjects.map((s) => s.name), ui.subject,
  ]);
}

function renderHome() {
  const now = Date.now();
  homeSignature = homeSignatureNow(now);
  const el = $('#view-home');
  const pomo = getPomo();
  const act = activeSessions(now).filter((s) => s.id !== pomo.sessionId);

  // Облако настроено, но не вошёл — показываем вход
  if (store.mode === 'cloud' && store.status === 'login') {
    el.innerHTML = loginCard();
    return;
  }

  el.innerHTML = `
    <div class="card balance" id="balance-card">
      <div class="balance-label" id="bal-label"></div>
      <div class="balance-big" id="bal-big"></div>
      <div class="balance-rate" id="bal-rate"></div>
      <div class="balance-today">
        <span>Сегодня учёба <b id="today-study"></b></span>
        <span>игра <b id="today-play"></b></span>
      </div>
    </div>

    ${warnings(now).map(([cls, text]) => `<div class="alert ${cls}">${esc(text)}</div>`).join('')}

    ${pomo.phase !== 'idle' ? pomoCard(pomo) : ''}

    ${act.length ? `
      <div class="card">
        <div class="card-title">Сейчас идёт</div>
        ${act.map((s) => `
          <div class="active-row">
            <span class="dot ${s.kind}"></span>
            <div class="active-info">
              <div class="active-label">${esc(s.label || KIND_NAME[s.kind])}</div>
              <div class="muted small">${KIND_NAME[s.kind]}${s.source === 'agent' ? ' · заметила программа на ПК' : ''}${s.source === 'phone' ? ' · с iPhone' : ''}${s.kind === 'study' ? ` · ×${s.ratio}` : ''}</div>
            </div>
            <span class="mono" id="dur-${s.id}"></span>
            ${s.source === 'manual' && s.kind === 'study' ? `<button class="btn small ghost" data-action="study-pause">Пауза</button>` : ''}
            ${s.source !== 'agent' ? `<button class="btn small ghost" data-action="stop" data-id="${s.id}">Стоп</button>` : ''}
          </div>`).join('')}
      </div>` : ''}

    ${store.profile.state?.studyPaused ? `
      <div class="card paused-card">
        <div class="active-row">
          <span class="dot study"></span>
          <div class="active-info">
            <div class="active-label">Учёба на паузе · ${esc(store.profile.state.studyPaused.subject)}</div>
            <div class="muted small">на паузе <span id="paused-for"></span></div>
          </div>
          <button class="btn small primary study" data-action="study-resume">Продолжить</button>
          <button class="btn small ghost" data-action="study-clear">Закончить</button>
        </div>
      </div>` : ''}

    <div class="card">
      <div class="card-title">Начать</div>
      <label class="field">Предмет
        <select id="subject-select">
          ${settings.subjects.map((s) => `<option ${s.name === currentSubject() ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>
      </label>
      <div class="btn-row">
        <button class="btn primary study" data-action="pomo-start" ${pomo.phase === 'focus' ? 'disabled' : ''}>Помодоро ${settings.pomo.focus} мин</button>
        <button class="btn study-ghost" data-action="study">Учусь (секундомер)</button>
      </div>
      <div class="divider"></div>
      <label class="field">Во что играю
        <input id="play-label" value="${esc(ui.playLabel)}" placeholder="Телефон, Brawl…">
      </label>
      <div class="btn-row">
        <button class="btn play" data-action="play">Играю</button>
        <button class="btn ghost" data-action="rest">Отдых (не считается)</button>
      </div>
      <p class="muted small">Игры, YouTube и TikTok на ПК программа-агент засекает сама. Кнопка «Играю» — для телефона и всего остального.</p>
    </div>
  `;
  updateHomeNumbers(now);
}

function pomoCard(p) {
  const phaseName = {
    focus: `Фокус · ${esc(p.subject || '')}`,
    break: p.long ? 'Длинный перерыв' : 'Перерыв',
    ready: 'Перерыв окончен',
    paused: `Пауза · ${esc(p.subject || '')}`,
  }[p.phase];
  const every = settings.pomo.every;
  const filled = p.phase === 'break' && p.long ? every : (p.done || 0) % every;
  const dots = Array.from({ length: every }, (_, i) => `<span class="pdot ${i < filled ? 'on' : ''}"></span>`).join('');
  const buttons = {
    focus: `<button class="btn" data-action="pomo-pause">Пауза</button>
            <button class="btn ghost" data-action="pomo-stop">Прервать (без бонуса)</button>`,
    paused: `<button class="btn primary study" data-action="pomo-resume">Продолжить</button>
             <button class="btn ghost" data-action="pomo-stop">Закончить</button>`,
    break: `<button class="btn primary study" data-action="pomo-start">Пропустить перерыв</button>
            <button class="btn ghost" data-action="pomo-stop">Закончить</button>`,
    ready: `<button class="btn primary study" data-action="pomo-start">Начать фокус</button>
            <button class="btn ghost" data-action="pomo-stop">Закончить</button>`,
  }[p.phase];
  return `
    <div class="card pomo ${p.phase}">
      <div class="pomo-ring">
        <svg viewBox="0 0 120 120">
          <circle cx="60" cy="60" r="52" class="ring-bg"/>
          <circle cx="60" cy="60" r="52" class="ring-fg" id="pomo-ring" pathLength="100"/>
        </svg>
        <div class="pomo-center">
          <div class="pomo-left mono" id="pomo-left"></div>
          <div class="muted small">${p.phase === 'focus' ? `бонус +${settings.pomo.bonusPct}%` : p.phase === 'paused' ? 'на паузе' : ''}</div>
        </div>
      </div>
      <div class="pomo-side">
        <div class="pomo-phase">${phaseName}</div>
        <div class="pdots" title="Фокусов в этой серии">${dots}</div>
        <div class="btn-col">${buttons}</div>
      </div>
    </div>`;
}

function updateHomeNumbers(now) {
  const b = C.computeBalance(store.list, now);
  const [from, to] = todayRange(now);
  const today = C.computeBalance(store.list, now, from, to);
  const state = balanceState(b.balance);

  const card = $('#balance-card');
  if (!card) return;
  card.dataset.state = state;
  setText('bal-label', b.balance < 0 ? 'Долг по игровому времени' : 'Можно играть');
  setText('bal-big', C.fmtClock(b.balance * C.MIN));
  const rate = C.currentRate(store.list, now);
  setText('bal-rate',
    rate < 0 ? 'Идёт игра: −1 минута за минуту' :
    rate > 0 ? `Идёт учёба: +${+rate.toFixed(2)} мин игры за минуту` :
    'Ничего не идёт');
  setText('today-study', C.fmtMin(today.studyMin));
  setText('today-play', C.fmtMin(today.playMin));

  for (const s of activeSessions(now)) {
    const [a, e] = C.sessionInterval(s, now);
    setText(`dur-${s.id}`, C.fmtClock(e - a));
  }

  const p = getPomo();
  const ring = document.getElementById('pomo-ring');
  if (ring) {
    let left = 0, frac = 1;
    if (p.phase === 'paused') {
      left = p.remaining;
      frac = 1 - p.remaining / p.total;
    } else if (p.phaseEnd) {
      left = Math.max(0, p.phaseEnd - now);
      frac = 1 - left / (p.phaseEnd - p.phaseStart);
    }
    ring.style.strokeDasharray = `${(frac * 100).toFixed(2)} 100`;
    setText('pomo-left', p.phase === 'ready' ? 'готов?' : C.fmtClock(left));
  }
  const sp = store.profile.state?.studyPaused;
  if (sp) setText('paused-for', C.fmtClock(now - sp.pausedAt));
}

// Заголовок вкладки: таймер помодоро или баланс (видно, даже когда открыта другая вкладка)
function updateTitle(now) {
  const p = getPomo();
  document.title = p.phase === 'focus' || p.phase === 'break'
    ? `${C.fmtClock(Math.max(0, p.phaseEnd - now))} · StudyBalance`
    : `${C.fmtClock(C.computeBalance(store.list, now).balance * C.MIN)} · StudyBalance`;
}

function loginCard(error = '') {
  return `
    <div class="card">
      <div class="card-title">Вход</div>
      <p class="muted">Аккаунт нужен, чтобы телефон, ПК и программа-агент видели одни и те же данные.</p>
      <form id="login-form" class="stack">
        <label class="field">Почта <input type="email" name="email" required autocomplete="username"></label>
        <label class="field">Пароль <input type="password" name="password" required minlength="6" autocomplete="current-password"></label>
        <p class="form-error" id="login-error">${esc(error)}</p>
        <div class="btn-row">
          <button class="btn primary" type="submit" name="mode" value="in">Войти</button>
          <button class="btn ghost" type="submit" name="mode" value="up">Создать аккаунт</button>
        </div>
      </form>
      <button class="btn ghost small" data-action="use-local">Без аккаунта, только на этом устройстве</button>
    </div>`;
}

// =====================================================================
//  История
// =====================================================================
function sessionEffect(s, now, playAll) {
  if (s.kind === 'adjust') return Number(s.bonus_min || 0);
  if (s.kind === 'study') return C.studyEarnedMin(s, now, playAll);
  if (s.kind === 'play') { const [a, b] = C.sessionInterval(s, now); return -(b - a) / C.MIN; }
  return 0;
}

function renderHistory() {
  const now = Date.now();
  const el = $('#view-history');
  const stats = C.dailyStats(store.list, now, settings, 7);
  const max = Math.max(30, ...stats.map((d) => Math.max(d.studyMin, d.playMin)));
  const week = stats.reduce((acc, d) => ({ study: acc.study + d.studyMin, play: acc.play + d.playMin, earned: acc.earned + d.earned }), { study: 0, play: 0, earned: 0 });

  const playAll = C.mergeIntervals(store.list.filter((s) => s.kind === 'play' && !s.deleted).map((s) => C.sessionInterval(s, now)));
  const minTs = C.dayStart(now, settings.dayStartHour) - (ui.historyDays - 1) * 86400_000;
  const items = store.list
    .filter((s) => !s.deleted && Date.parse(s.started_at) >= minTs)
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));

  // Группируем по дням
  const groups = new Map();
  for (const s of items) {
    const k = C.dayKey(Date.parse(s.started_at), settings.dayStartHour);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const dayTitle = (k) => {
    const d = new Date(k + 'T12:00:00');
    return d.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  };

  el.innerHTML = `
    <div class="card">
      <div class="card-title">Последние 7 дней</div>
      <div class="chart">
        ${stats.map((d) => `
          <div class="chart-col" title="Учёба ${C.fmtMin(d.studyMin)}, игра ${C.fmtMin(d.playMin)}">
            <div class="bars">
              <div class="bar study" style="height:${(d.studyMin / max) * 100}%"></div>
              <div class="bar play" style="height:${(d.playMin / max) * 100}%"></div>
            </div>
            <div class="chart-label ${d.studyMin >= settings.dailyGoalMin ? 'goal' : ''}">${new Date(d.key + 'T12:00:00').toLocaleDateString('ru-RU', { weekday: 'short' })}</div>
          </div>`).join('')}
      </div>
      <div class="legend"><span><i class="dot study"></i>учёба</span><span><i class="dot play"></i>игра</span><span class="muted">подчёркнут день, где цель ${C.fmtMin(settings.dailyGoalMin)} выполнена</span></div>
      <div class="stats3">
        <div><b>${C.fmtMin(week.study)}</b><span>учёба за неделю</span></div>
        <div><b>${C.fmtMin(week.play)}</b><span>игра за неделю</span></div>
        <div><b>${C.fmtMin(week.study / 7)}</b><span>учёбы в среднем за день</span></div>
      </div>
    </div>

    <div class="btn-row">
      <button class="btn ghost" data-action="add-entry">+ Добавить запись</button>
    </div>

    ${groups.size === 0 ? '<p class="muted center">Пока пусто. Начни учёбу на главном экране.</p>' : ''}
    ${[...groups.entries()].map(([k, list]) => `
      <div class="card">
        <div class="card-title">${dayTitle(k)}</div>
        ${list.map((s) => {
          const [a, b] = C.sessionInterval(s, now);
          const eff = sessionEffect(s, now, playAll);
          const running = C.isActive(s, now);
          return `
            <button class="hist-row" data-action="edit" data-id="${s.id}">
              <span class="dot ${s.kind}"></span>
              <span class="hist-main">
                <span>${esc(s.label || KIND_NAME[s.kind])}${s.source === 'agent' ? ' <span class="badge">ПК</span>' : ''}${s.source === 'phone' ? ' <span class="badge">iPhone</span>' : ''}${s.bonus_pct > 0 ? ' <span class="badge">помодоро</span>' : ''}</span>
                <span class="muted small">${s.kind === 'adjust' ? esc(s.note || 'поправка') : `${C.fmtTime(a)}–${running ? 'сейчас' : C.fmtTime(b)} · ${C.fmtMin((b - a) / C.MIN)}`}</span>
              </span>
              <span class="hist-eff ${eff > 0 ? 'plus' : eff < 0 ? 'minus' : ''}">${eff === 0 ? '' : (eff > 0 ? '+' : '') + C.fmtMin(eff)}</span>
            </button>`;
        }).join('')}
      </div>`).join('')}

    <div class="btn-row center">
      <button class="btn ghost small" data-action="more-history">Показать ещё 14 дней</button>
    </div>
  `;
}

// ---------- Окно добавления / правки ----------
const toLocalInput = (ms) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * C.MIN);
  return d.toISOString().slice(0, 16);
};

function openEntry(id = null) {
  const dlg = $('#entry-dialog');
  const f = $('#entry-form');
  ui.editingId = id;
  const now = Date.now();
  const s = id ? store.sessions.get(id) : null;
  $('#entry-title').textContent = s ? 'Правка записи' : 'Новая запись';
  $('#entry-error').textContent = '';
  $('#entry-delete').hidden = !s;
  f.kind.value = s?.kind || 'study';
  f.label.value = s?.label ?? currentSubject();
  f.start.value = toLocalInput(s ? Date.parse(s.started_at) : now - 30 * C.MIN);
  f.end.value = s && !s.ended_at && C.isActive(s, now) ? '' : toLocalInput(s ? C.sessionInterval(s, now)[1] : now);
  f.end.required = false;
  f.ratio.value = s?.ratio ?? subjectRatio(currentSubject());
  f.bonus.value = s?.bonus_min ?? 0;
  f.note.value = s?.note ?? '';
  // подсказки для названия
  const labels = new Set([...settings.subjects.map((x) => x.name), ...store.list.map((x) => x.label).filter(Boolean)]);
  $('#label-suggestions').innerHTML = [...labels].slice(0, 50).map((l) => `<option value="${esc(l)}">`).join('');
  syncEntryFields();
  dlg.showModal();
}

function syncEntryFields() {
  const kind = $('#entry-form').kind.value;
  for (const el of document.querySelectorAll('#entry-form [data-for]')) {
    el.hidden = !el.dataset.for.split(' ').includes(kind);
  }
}

async function saveEntry() {
  const f = $('#entry-form');
  const err = (t) => { $('#entry-error').textContent = t; };
  const old = ui.editingId ? store.sessions.get(ui.editingId) : null;
  const kind = f.kind.value;
  const now = Date.now();
  const row = { ...(old || { id: C.uuid(), source: 'manual' }), kind, note: f.note.value.trim() };

  if (kind === 'adjust') {
    const bonus = Number(f.bonus.value);
    if (!bonus) return err('Укажи, сколько минут добавить или убрать');
    Object.assign(row, { label: 'Поправка', bonus_min: bonus, started_at: old?.started_at || iso(now), ended_at: old?.ended_at || iso(now), planned_end: null, ratio: 1, bonus_pct: 0 });
  } else {
    const start = new Date(f.start.value).getTime();
    const end = f.end.value ? new Date(f.end.value).getTime() : null;
    if (!start) return err('Укажи начало');
    if (!end && !(old && !old.ended_at)) return err('Укажи конец');
    if (end && end <= start) return err('Конец должен быть позже начала');
    if (end && end > now + C.MIN) return err('Конец не может быть в будущем');
    Object.assign(row, {
      label: f.label.value.trim(),
      started_at: iso(start),
      ended_at: end ? iso(end) : null,
      ratio: kind === 'study' ? Number(f.ratio.value) || 1 : 1,
      bonus_min: 0,
    });
    // Ручная правка снимает лимит; у помодоро оставляем planned_end (от него зависит бонус)
    if (!(row.bonus_pct > 0)) row.planned_end = end ? null : row.planned_end;
  }
  await store.saveSession(row);
  $('#entry-dialog').close();
}

// =====================================================================
//  Настройки
// =====================================================================
function renderSettings() {
  const el = $('#view-settings');
  const p = settings.pomo;
  const num = (path, value, attrs = '') => `<input type="number" data-setting="${path}" value="${value}" ${attrs}>`;
  const notifState = !('Notification' in window) ? 'не поддерживаются этим браузером'
    : Notification.permission === 'granted' ? 'включены' : Notification.permission === 'denied' ? 'запрещены в браузере' : 'выключены';

  el.innerHTML = `
    <div class="card">
      <div class="card-title">Синхронизация</div>
      ${syncSection()}
    </div>

    <div class="card">
      <div class="card-title">Предметы и курс обмена</div>
      <p class="muted small">1 минута учёбы даёт N минут игры. Сложным предметам можно поставить больше.</p>
      ${settings.subjects.map((s, i) => `
        <div class="subject-row">
          <input data-subject="${i}" data-field="name" value="${esc(s.name)}" placeholder="Название">
          <span class="muted">×</span>
          <input type="number" data-subject="${i}" data-field="ratio" value="${s.ratio}" step="0.1" min="0" class="w-num">
          <button class="btn ghost small" data-action="del-subject" data-i="${i}" ${settings.subjects.length < 2 ? 'disabled' : ''} aria-label="Удалить">✕</button>
        </div>`).join('')}
      <button class="btn ghost small" data-action="add-subject">+ Предмет</button>
    </div>

    <div class="card">
      <div class="card-title">Помодоро</div>
      <div class="grid2">
        <label class="field">Фокус, мин ${num('pomo.focus', p.focus, 'min="1"')}</label>
        <label class="field">Перерыв, мин ${num('pomo.short', p.short, 'min="1"')}</label>
        <label class="field">Длинный перерыв, мин ${num('pomo.long', p.long, 'min="1"')}</label>
        <label class="field">Длинный после N фокусов ${num('pomo.every', p.every, 'min="1"')}</label>
        <label class="field">Бонус за полный фокус, % ${num('pomo.bonusPct', p.bonusPct, 'min="0"')}</label>
        <label class="field check"><input type="checkbox" data-setting="pomo.autoBreak" ${p.autoBreak ? 'checked' : ''}> Перерыв начинается сам</label>
      </div>
    </div>

    <div class="card">
      <div class="card-title">Правила и лимиты</div>
      <div class="grid2">
        <label class="field">Учёба без помодоро засчитывается максимум, мин ${num('maxStudyMin', settings.maxStudyMin, 'min="10"')}</label>
        <label class="field">Можно уйти в долг на, мин ${num('debtLimitMin', settings.debtLimitMin, 'min="0"')}</label>
        <label class="field">Предупредить, когда осталось, мин ${num('warnLeftMin', settings.warnLeftMin, 'min="0"')}</label>
        <label class="field">Лимит игры в день, мин (0 — нет) ${num('dailyPlayLimitMin', settings.dailyPlayLimitMin, 'min="0"')}</label>
        <label class="field">Цель учёбы в день, мин ${num('dailyGoalMin', settings.dailyGoalMin, 'min="0"')}</label>
        <label class="field">День начинается в, ч ${num('dayStartHour', settings.dayStartHour, 'min="0" max="12"')}</label>
      </div>
    </div>

    <div class="card" id="iphone-card">
      <div class="card-title">iPhone: автоучёт приложений</div>
      ${iphoneSection()}
    </div>

    <div class="card">
      <div class="card-title">Напоминания «не засиживайся»</div>
      <div class="grid2">
        <label class="field">Отдохни от игры каждые, мин (0 — выкл) ${num('remind.playEveryMin', settings.remind.playEveryMin, 'min="0"')}</label>
        <label class="field">Перерыв в учёбе каждые, мин (0 — выкл) ${num('remind.studyEveryMin', settings.remind.studyEveryMin, 'min="0"')}</label>
        <label class="field">Напомнить про цель дня после, ч (0 — выкл) ${num('remind.goalHour', settings.remind.goalHour, 'min="0" max="23"')}</label>
        <label class="field">ПК: спина, вода, глаза каждые, мин (0 — выкл) ${num('remind.careEveryMin', settings.remind.careEveryMin, 'min="0"')}</label>
        <label class="field">ПК: гнать спать после, ч ночи (0 — выкл) ${num('remind.nightHour', settings.remind.nightHour, 'min="0" max="5"')}</label>
        <label class="field check"><input type="checkbox" data-setting="remind.startNote" ${settings.remind.startNote ? 'checked' : ''}> ПК: сообщать «Засёк: игра»</label>
        <label class="field check"><input type="checkbox" data-setting="remind.popupSound" ${settings.remind.popupSound ? 'checked' : ''}> ПК: звук уведомлений</label>
      </div>
      <p class="muted small">Считается время подряд: короткий alt-tab не сбрасывает счётчик, перерыв помодоро сбрасывает.</p>
    </div>

    <div class="card">
      <div class="card-title">Звук и уведомления</div>
      <label class="field check"><input type="checkbox" data-setting="sound" ${settings.sound ? 'checked' : ''}> Звук</label>
      <p class="muted small">Уведомления: ${notifState}</p>
      <div class="btn-row">
        <button class="btn ghost small" data-action="notif">Разрешить уведомления</button>
        <button class="btn ghost small" data-action="test-sound">Проверить звук</button>
      </div>
      <p class="muted small">На телефоне уведомления надёжно приходят, только пока сайт открыт. Чтобы получать их, когда сайт закрыт, нужен отдельный сервер. На ПК уведомления показывает программа-агент.</p>
    </div>

    <div class="card">
      <div class="card-title">Резервная копия</div>
      <div class="btn-row">
        <button class="btn ghost small" data-action="export">Скачать JSON</button>
        <label class="btn ghost small file-btn">Загрузить JSON <input type="file" accept="application/json" id="import-file" hidden></label>
      </div>
    </div>

    <p class="muted small center">Установить как приложение: в меню браузера «Добавить на главный экран» / «Установить».</p>
  `;
}

function syncSection() {
  if (!cloudConfigured) {
    return `<p>Локальный режим: данные только в этом браузере.</p>
      <p class="muted small">Чтобы телефон, ПК и программа-агент видели одно и то же, подключи Supabase. Это бесплатно, инструкция в README, раздел «Облако».</p>`;
  }
  if (store.mode === 'local') {
    return `<p>Ты выбрал режим без аккаунта: данные только здесь.</p>
      <button class="btn ghost small" data-action="use-cloud">Включить облако</button>`;
  }
  if (!store.user) return `<p>Не выполнен вход.</p><button class="btn ghost small" data-tab-go="home">Войти</button>`;
  const st = { online: 'всё отправлено', offline: 'нет связи, отправлю позже' }[store.status] || store.status;
  const pending = Object.keys(store.pending || {}).length;
  return `<p>${esc(store.user.email)}</p>
    <p class="muted small">Статус: ${st}${pending ? ` · ждут отправки: ${pending}` : ''}</p>
    <div class="btn-row">
      <button class="btn ghost small" data-action="sync-now">Синхронизировать</button>
      <button class="btn ghost small danger" data-action="logout">Выйти</button>
    </div>`;
}

// ---------- iPhone: автоматизации «Команд» ----------
// iPhone при открытии/закрытии выбранных приложений шлёт POST на phone_event с секретным кодом.
function iphoneSection() {
  if (store.mode !== 'cloud' || !store.user) {
    return '<p class="muted small">Нужен вход в аккаунт: время с iPhone записывается в облако.</p>';
  }
  const secret = store.profile.phone_secret;
  if (!secret) {
    return `<p class="muted small">iPhone сам будет засекать игры, TikTok, YouTube — через автоматизации в приложении «Команды»: открыл приложение — пошла игра, закрыл — остановилась.</p>
      <button class="btn primary" data-action="iphone-enable">Включить</button>`;
  }
  const url = `${SUPABASE_URL}/rest/v1/rpc/phone_event`;
  const copy = (label, value) => `
    <div class="copy-row">
      <span class="muted small">${label}</span>
      <code>${esc(value)}</code>
      <button class="btn small ghost" data-action="copy" data-value="${esc(value)}">Копировать</button>
    </div>`;
  return `
    <p class="muted small">Сделай это один раз на iPhone (лучше открыть эту страницу прямо на телефоне — так удобнее копировать).</p>
    <ol class="steps">
      <li>Открой <b>Команды</b> → вкладка <b>Автоматизация</b> → <b>+</b> → <b>Приложение</b>.</li>
      <li><b>Выбрать</b>: отметь TikTok, YouTube, игры — всё, что считать игрой. Отметь <b>«Открыто»</b> (не «Закрыто»). Выбери <b>«Запускать сразу»</b> и выключи «Уведомлять при запуске». Далее.</li>
      <li><b>Новая пустая автоматизация</b> → <b>Добавить действие</b> → найди <b>«Получить содержимое URL»</b>.</li>
      <li>Вставь URL (ниже). Нажми стрелку <b>›</b> у действия: <b>Метод — POST</b>.</li>
      <li><b>Заголовки → Добавить новый заголовок</b>: ключ <code>apikey</code>, значение — ключ ниже.</li>
      <li><b>Текст запроса — JSON</b>. Добавь два поля типа «Текст»: <code>s</code> = код ниже, <code>e</code> = <code>open</code>. Готово.</li>
      <li>Повтори всё то же самое для тех же приложений, но с отметкой <b>«Закрыто»</b> и <code>e</code> = <code>close</code>.</li>
    </ol>
    ${copy('URL', url)}
    ${copy('apikey', SUPABASE_KEY)}
    ${copy('s (код)', secret)}
    <p class="muted small">Если «закрыто» не придёт (заблокировал экран прямо в приложении, сел телефон), игра засчитается как 30 минут. Чтобы считалось точно, сверни приложение перед блокировкой. В истории такие записи помечены «iPhone».</p>
    <div class="btn-row">
      <button class="btn ghost small" data-action="iphone-test">Проверить связь</button>
      <button class="btn ghost small danger" data-action="iphone-reset">Сменить код</button>
    </div>
    <p class="muted small">Код — как пароль только для записи игры: не публикуй его. «Сменить код» отключит старые автоматизации, их нужно будет поправить.</p>

    <div class="divider"></div>
    <div class="card-title">Учебные приложения (Duolingo и т.п.)</div>
    <p class="muted small">Открыл Duolingo — пошла учёба и баланс пополняется, закрыл — остановилась.</p>
    <ol class="steps">
      <li>Сделай ещё <b>две</b> автоматизации точно так же, как для игр (шаги выше), но в шаге 2 отметь только учебные приложения: Duolingo и т.п. Игры в них не отмечай.</li>
      <li>В автоматизации <b>«Открыто»</b> в «Текст запроса — JSON» добавь, кроме <code>s</code> и <code>e</code> = <code>open</code>, ещё два поля типа «Текст»:
        <code>k</code> = <code>study</code> и <code>app</code> = <code>Duolingo</code>.</li>
      <li>В автоматизации <b>«Закрыто»</b> — как у игр: <code>s</code> и <code>e</code> = <code>close</code>.</li>
    </ol>
    <p class="muted small">Коэффициент берётся у предмета с таким же названием, как в поле <code>app</code> — добавь предмет «Duolingo» выше в «Предметы и курс обмена» и поставь ему свой ×. Если такого предмета нет — коэффициент первого предмета.
      Учёба с iPhone засчитывается максимум ${C.fmtMin(settings.maxStudyMin)} подряд и не засчитывается, пока идёт игра.</p>
    <p class="muted small">Можно отметить сразу несколько учебных приложений в одной паре автоматизаций — тогда в <code>app</code> напиши общее название, например <code>Учёба iPhone</code>, и все они пойдут под ним с одним коэффициентом. Разные названия и коэффициенты — только отдельной парой автоматизаций на приложение: iPhone не сообщает, какое именно приложение открылось.</p>

    <div class="divider"></div>
    <div class="card-title">Учебные сайты (slovake.eu)</div>
    <p class="muted small"><b>На ПК</b> ничего делать не надо: программа сама засекает slovake.eu в браузере как учёбу (предмет «Slovake»). Другие сайты добавляются в <code>agent/config.json</code>.</p>
    <p class="muted small"><b>На iPhone</b> «Команды» не видят, какой сайт открыт, поэтому делаем кнопку на экран «Домой», которая сама включает учёбу и открывает сайт:</p>
    <ol class="steps">
      <li><b>Команды</b> → вкладка <b>Команды</b> → <b>+</b>. Назови команду <code>Словацкий</code>.</li>
      <li>Добавь действие <b>«Получить содержимое URL»</b> — заполни так же, как в автоматизациях (URL, Метод POST, заголовок <code>apikey</code>), а в JSON четыре поля: <code>s</code> = код, <code>e</code> = <code>open</code>, <code>k</code> = <code>study</code>, <code>app</code> = <code>Slovake</code>.</li>
      <li>Ниже добавь действие <b>«Открыть URL»</b> и впиши <code>https://slovake.eu</code>. Готово.</li>
      <li>Зажми команду → <b>Поделиться</b> → <b>На экран «Домой»</b>. Теперь учишь словацкий через эту иконку.</li>
      <li>Чтобы учёба останавливалась сама: новая автоматизация → <b>Приложение</b> → <b>Safari</b> (или твой браузер) → <b>Закрыто</b> → <b>Запускать сразу</b> → «Получить содержимое URL» с <code>s</code> и <code>e</code> = <code>close</code>.</li>
    </ol>
    <p class="muted small">Минус: пока браузер открыт, учёбой считается всё, что в нём, — даже если переключишься на другую вкладку. Лимит ${C.fmtMin(settings.maxStudyMin)} подряд страхует от «забыл закрыть».</p>

    <div class="divider"></div>
    <div class="card-title">Виджет на экран «Домой» и экран блокировки</div>
    <p class="muted small">Показывает, сколько можно играть (во время игры — живой обратный отсчёт), что сейчас идёт и таймер помодоро.</p>
    <ol class="steps">
      <li>Установи из App Store бесплатное приложение <b>Scriptable</b>.</li>
      <li>Нажми <b>«Скопировать скрипт виджета»</b> ниже (твой код уже внутри).</li>
      <li>Открой Scriptable → <b>+</b> вверху справа → долгое нажатие на пустом поле → <b>Вставить</b>. Нажми на название вверху (Untitled Script) и назови <code>StudyBalance</code>. Нажми <b>▶</b> внизу справа — должен показаться виджет. Потом <b>Done</b>.</li>
      <li>Экран «Домой»: долгое нажатие на пустом месте → <b>Изменить</b> (вверху слева) → <b>Добавить виджет</b> → найди <b>Scriptable</b> → выбери маленький или средний → <b>Добавить виджет</b>.</li>
      <li>Долгое нажатие на новый виджет → <b>Изменить виджет</b> → <b>Script</b> → выбери <code>StudyBalance</code>.</li>
      <li>Экран блокировки (по желанию): долгое нажатие на заблокированном экране → <b>Настроить</b> → <b>Экран блокировки</b> → нажми на место для виджетов → <b>Scriptable</b> → потом нажми на добавленный виджет и выбери тот же скрипт.</li>
    </ol>
    <div class="btn-row">
      <button class="btn primary" data-action="copy-widget">Скопировать скрипт виджета</button>
    </div>
    <details class="small muted">
      <summary>Не копируется? Показать скрипт</summary>
      <textarea id="widget-code" readonly rows="6" class="code-area">${esc(widgetScript() || 'Скрипт ещё загружается, открой раздел заново через пару секунд')}</textarea>
    </details>
    <p class="muted small">Цифры обновляются примерно раз в 5–15 минут — так решает iOS. Таймер во время игры и помодоро тикает вживую.</p>`;
}

// Шаблон скрипта виджета (docs/widget/widget.js) грузим заранее:
// iPhone разрешает копировать в буфер только сразу по нажатию, без ожидания сети.
let widgetTemplate = null;
fetch('widget/widget.js').then((r) => (r.ok ? r.text() : null)).then((txt) => { widgetTemplate = txt; }).catch(() => {});

function widgetScript() {
  const secret = store.profile.phone_secret;
  if (!widgetTemplate || !secret) return null;
  const site = location.origin + location.pathname.replace(/index\.html$/, '');
  return widgetTemplate
    .replace("'__SECRET__'", JSON.stringify(secret).replace(/"/g, "'"))
    .replace("'__SUPABASE_URL__'", `'${SUPABASE_URL}'`)
    .replace("'__SUPABASE_KEY__'", `'${SUPABASE_KEY}'`)
    .replace("'__SITE_URL__'", `'${site}'`);
}

function newPhoneSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function setSetting(path, value) {
  const keys = path.split('.');
  let obj = settings;
  for (const k of keys.slice(0, -1)) obj = obj[k];
  obj[keys.at(-1)] = value;
  saveSettings();
}

async function saveSettings() {
  store.profile.settings = JSON.parse(JSON.stringify(settings));
  await store.saveProfile();
}

// =====================================================================
//  Шапка и вкладки
// =====================================================================
function updateHeader() {
  const label = { local: 'локально', online: 'синхр.', offline: 'офлайн', login: 'нет входа' }[store.status] || '';
  const sync = $('#sync');
  sync.textContent = label;
  sync.dataset.state = store.status;
  if (streakCache === null) streakCache = C.streak(store.list, Date.now(), settings);
  setText('streak', streakCache > 0 ? `серия ${streakCache} дн.` : 'серия 0');
}

function showTab(tab) {
  ui.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${tab}`;
  renderCurrent();
  if (IN_APP) updatePcCard();
  window.scrollTo(0, 0);
}

function renderCurrent() {
  if (ui.tab === 'home') renderHome();
  if (ui.tab === 'history') renderHistory();
  if (ui.tab === 'settings') renderSettings();
}

// =====================================================================
//  Обработчики кликов и ввода (делегирование: один обработчик на весь документ)
// =====================================================================
const actions = {
  'study': startStudy,
  'play': startPlay,
  'rest': startRest,
  'pomo-start': pomoStartFocus,
  'pomo-stop': pomoStop,
  'pomo-pause': pomoPause,
  'pomo-resume': pomoResume,
  'study-pause': studyPause,
  'study-resume': studyResume,
  'study-clear': clearStudyPaused,
  'pc-classify': async (btn) => {
    const api = await pywebviewApi();
    await updatePcCard(await api.classify(btn.dataset.key, btn.dataset.kind));
    toast({ play: 'Теперь это игра', study: 'Теперь это учёба', ignore: 'Больше не спрошу' }[btn.dataset.kind]);
  },
  'iphone-enable': async () => { await store.setPhoneSecret(newPhoneSecret()); renderSettings(); },
  'iphone-reset': async () => {
    if (!confirm('Сменить код? Автоматизации на iPhone со старым кодом перестанут работать.')) return;
    await store.setPhoneSecret(newPhoneSecret());
    renderSettings();
  },
  'iphone-test': async () => {
    try { toast('Связь есть: ' + await store.testPhoneEvent(store.profile.phone_secret)); }
    catch (e) { toast('Не работает: ' + e.message); }
  },
  'copy-widget': async () => {
    const code = widgetScript();
    if (!code) return toast('Скрипт ещё загружается — попробуй через пару секунд');
    try { await navigator.clipboard.writeText(code); toast('Скрипт скопирован — вставь его в Scriptable'); }
    catch {
      const el = document.getElementById('widget-code');
      el.closest('details').open = true;
      el.value = code; el.focus(); el.select();
      toast('Скопируй текст из поля вручную: выделить всё → Скопировать');
    }
  },
  'copy': async (btn) => {
    try { await navigator.clipboard.writeText(btn.dataset.value); toast('Скопировано'); }
    catch { prompt('Скопируй вручную:', btn.dataset.value); }
  },
  'stop': (btn) => { const s = store.sessions.get(btn.dataset.id); if (s) return endSession(s); },
  'add-entry': () => openEntry(null),
  'edit': (btn) => openEntry(btn.dataset.id),
  'more-history': () => { ui.historyDays += 14; renderHistory(); },
  'add-subject': () => { settings.subjects.push({ name: `Предмет ${settings.subjects.length + 1}`, ratio: 2 }); saveSettings(); renderSettings(); },
  'del-subject': (btn) => { settings.subjects.splice(Number(btn.dataset.i), 1); saveSettings(); renderSettings(); },
  'notif': async () => { if ('Notification' in window) await Notification.requestPermission(); renderSettings(); },
  'test-sound': () => beep([660, 880, 1100]),
  'export': () => {
    const blob = new Blob([store.exportJSON()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `studybalance-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  },
  'sync-now': async () => { await store.sync(); toast(store.status === 'online' ? 'Синхронизировано' : 'Нет связи с сервером'); },
  'logout': async () => { if (confirm('Выйти из аккаунта на этом устройстве?')) await store.signOut(); },
  'use-local': () => store.useLocal(true),
  'use-cloud': () => store.useLocal(false),
};

document.addEventListener('click', async (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) return showTab(tabBtn.dataset.tab);
  const go = e.target.closest('[data-tab-go]');
  if (go) return showTab(go.dataset.tabGo);
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const fn = actions[btn.dataset.action];
  if (!fn) return;
  btn.disabled = true; // защита от двойного нажатия
  try { await fn(btn); } catch (err) { console.error(err); toast('Ошибка: ' + err.message); }
  finally { btn.disabled = false; }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'subject-select') { ui.subject = t.value; localStorage.setItem('studybalance.ui.subject', t.value); }
  if (t.dataset.setting) {
    setSetting(t.dataset.setting, t.type === 'checkbox' ? t.checked : Number(t.value));
  }
  if (t.dataset.subject !== undefined) {
    const s = settings.subjects[Number(t.dataset.subject)];
    s[t.dataset.field] = t.dataset.field === 'ratio' ? Number(t.value) || 1 : (t.value.trim() || s.name);
    saveSettings();
  }
  if (t.id === 'import-file' && t.files[0]) {
    t.files[0].text().then((text) => store.importJSON(text))
      .then(() => toast('Данные загружены'))
      .catch((err) => toast('Не получилось загрузить: ' + err.message));
  }
  if (t.name === 'kind' && t.form?.id === 'entry-form') syncEntryFields();
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'play-label') { ui.playLabel = e.target.value; localStorage.setItem('studybalance.ui.playLabel', e.target.value); }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'entry-form') {
    e.preventDefault();
    await saveEntry();
  }
  if (e.target.id === 'login-form') {
    e.preventDefault();
    const f = e.target;
    const mode = e.submitter?.value;
    const errEl = $('#login-error');
    errEl.textContent = '';
    try {
      if (mode === 'up') {
        const r = await store.signUp(f.email.value, f.password.value);
        if (r === 'confirm') errEl.textContent = 'Аккаунт создан. Подтверди почту по ссылке из письма и войди.';
      } else {
        await store.signIn(f.email.value, f.password.value);
      }
    } catch (err) {
      errEl.textContent = err.message === 'Invalid login credentials' ? 'Неверная почта или пароль' : err.message;
    }
  }
});

$('#entry-cancel').addEventListener('click', () => $('#entry-dialog').close());
$('#entry-delete').addEventListener('click', async () => {
  const s = store.sessions.get(ui.editingId);
  if (s && confirm('Удалить запись? Баланс пересчитается.')) {
    await store.saveSession({ ...s, deleted: true, ended_at: s.ended_at || iso(Date.now()) });
    $('#entry-dialog').close();
  }
});

// =====================================================================
//  Запуск
// =====================================================================
store.onChange = () => {
  settings = C.mergeSettings(store.profile.settings);
  streakCache = null;
  // Не перерисовываем настройки, пока пользователь что-то в них печатает
  if (ui.tab === 'settings' && document.activeElement?.closest('#view-settings')) return;
  if (ui.tab === 'home') homeSignature = ''; // перерисуется на ближайшем тике
  else renderCurrent();
};

// ---------- Связь с программой для ПК ----------
// Трей программы вызывает эти функции через окно (evaluate_js), чтобы не дублировать логику в Python.
window.sbApp = {
  togglePause: () => togglePause(),
  startPomodoro: async () => { await pomoStartFocus(); return `Помодоро: ${currentSubject()}`; },
  stopAll: async () => { await pomoStop(); await stopManual(); await clearStudyPaused(); return 'Всё остановлено'; },
};

// В окне программы входим сами — почта и пароль берутся из agent/.env через pywebview
function pywebviewApi() {
  return new Promise((resolve) => {
    if (window.pywebview?.api) return resolve(window.pywebview.api);
    window.addEventListener('pywebviewready', () => resolve(window.pywebview.api), { once: true });
    setTimeout(() => resolve(null), 5000);
  });
}

// Карточка «Программа на ПК»: что программа видит сейчас и что она не узнала
let pcHtml = '';
async function updatePcCard(status) {
  const el = document.getElementById('pc-card');
  el.hidden = !IN_APP || ui.tab !== 'home' || store.status === 'login';
  if (el.hidden) return;
  try {
    if (!status) status = await (await pywebviewApi())?.get_status?.();
  } catch (e) { console.warn(e); }
  if (!status) { el.hidden = true; return; } // старая версия программы: карточки ещё нет
  const act = status.activity;
  const html = `
    <div class="card pc-card">
      <div class="active-row">
        <span class="dot ${act ? act.kind : ''}"></span>
        <div class="active-info">
          <div class="active-label">${act ? `${act.kind === 'study' ? 'Учёба' : 'Игра'}: ${esc(act.label)}` : 'Программа ничего не засекает'}</div>
          <div class="muted small">Вижу: ${esc(status.seen || 'рабочий стол')}${status.muted ? ' · уведомления выключены на час' : ''}</div>
        </div>
      </div>
      ${status.unknown.length ? `
        <div class="muted small pc-ask">Это я не считаю. Что это?</div>
        ${status.unknown.map((u) => `
          <div class="pc-row">
            <span class="pc-name" title="${esc(u.name)}">${esc(u.name)} <span class="muted small">${C.fmtMin(u.min)}</span></span>
            <button class="btn small ghost" data-action="pc-classify" data-key="${esc(u.key)}" data-kind="play">Игра</button>
            <button class="btn small ghost" data-action="pc-classify" data-key="${esc(u.key)}" data-kind="study">Учёба</button>
            <button class="btn small ghost" data-action="pc-classify" data-key="${esc(u.key)}" data-kind="ignore">Не считать</button>
          </div>`).join('')}` : ''}
    </div>`;
  if (html !== pcHtml) { el.innerHTML = html; pcHtml = html; } // не трогаем кнопки, если ничего не поменялось
}
if (IN_APP) setInterval(updatePcCard, 3000);

async function appAutoLogin() {
  if (!IN_APP || store.mode !== 'cloud' || store.user) return;
  const api = await pywebviewApi();
  const creds = api && await api.get_login();
  if (creds?.email && creds?.password) {
    try { await store.signIn(creds.email, creds.password); }
    catch (e) { toast('Автовход не удался: ' + e.message + '. Проверь EMAIL и PASSWORD в agent/.env'); }
  }
}

async function start() {
  try {
    await store.init();
    await appAutoLogin();
  } catch (e) {
    console.error(e);
    toast('Не удалось подключиться к облаку: ' + e.message);
  }
  settings = C.mergeSettings(store.profile.settings);
  renderCurrent();
  await tick();
  setInterval(tick, 1000);
  store.sync();
  // Подтягиваем изменения (например, от агента на ПК) раз в 15 секунд и при возврате на вкладку
  setInterval(() => { if (!document.hidden) store.sync(); }, 15_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { store.sync(); tick(); } });
  // История: обновляем раз в 30 с, чтобы длительность идущих сессий не застывала
  setInterval(() => { if (ui.tab === 'history' && !$('#entry-dialog').open) renderHistory(); }, 30_000);

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW:', e));
  }
}

start();
