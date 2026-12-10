// StudyBalance — виджет для iPhone (приложение Scriptable).
// Этот файл копируется кнопкой на сайте: Настройки → iPhone → «Скопировать скрипт виджета».
// Код ниже подставляется сайтом сам. Если сменил код на сайте — скопируй скрипт заново.
//
// Показывает: сколько можно играть (во время игры — живой обратный отсчёт),
// что сейчас идёт, таймер помодоро, учёбу и игру за сегодня.
// Подсчёт баланса — копия docs/js/core.js (упрощённая). Меняешь правила там — поменяй и тут.

const SECRET = '__SECRET__';
const SUPABASE_URL = '__SUPABASE_URL__';
const SUPABASE_KEY = '__SUPABASE_KEY__';
const SITE_URL = '__SITE_URL__';

const MIN = 60000;
const STALE = 3 * MIN; // агент ПК молчит дольше — считаем, что ПК выключен
const C = {
  bg: new Color('#0f1115'), text: new Color('#e8eaef'), muted: new Color('#8b93a3'),
  study: new Color('#34d399'), play: new Color('#fb7185'), warn: new Color('#fbbf24'), rest: new Color('#60a5fa'),
};

// ---------- данные: сервер, а если нет сети — последний сохранённый ответ ----------
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.documentsDirectory(), 'studybalance-cache.json');

async function loadData() {
  try {
    const req = new Request(`${SUPABASE_URL}/rest/v1/rpc/phone_status`);
    req.method = 'POST';
    req.headers = { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };
    req.body = JSON.stringify({ s: SECRET });
    req.timeoutInterval = 15;
    const data = await req.loadJSON();
    if (!data || !Array.isArray(data.sessions)) throw new Error(data && data.message ? data.message : 'плохой ответ');
    data.loadedAt = Date.now();
    fm.writeString(cachePath, JSON.stringify(data));
    return data;
  } catch (e) {
    if (fm.fileExists(cachePath)) {
      const data = JSON.parse(fm.readString(cachePath));
      data.offline = true;
      return data;
    }
    return { error: String(e.message || e) };
  }
}

// ---------- подсчёт (как в core.js) ----------
const t = (iso) => (iso ? Date.parse(iso) : null);

function interval(s, now) {
  const start = t(s.started_at);
  let end = s.ended_at ? t(s.ended_at) : now;
  if (!s.ended_at && s.source === 'agent') {
    const hb = t(s.heartbeat_at) || start;
    if (now - hb > STALE) end = hb;
  }
  if (s.planned_end) end = Math.min(end, t(s.planned_end));
  return [start, Math.max(start, end)];
}

function isActive(s, now) {
  if (s.ended_at || s.kind === 'adjust') return false;
  if (s.planned_end && now >= t(s.planned_end)) return false;
  if (s.source === 'agent' && now - (t(s.heartbeat_at) || t(s.started_at)) > STALE) return false;
  return true;
}

function merge(list) {
  const out = [];
  for (const [a, b] of list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

function overlap(a, b, merged) {
  let sum = 0;
  for (const [x, y] of merged) { const lo = Math.max(a, x), hi = Math.min(b, y); if (hi > lo) sum += hi - lo; }
  return sum;
}

// Баланс за всё время (from/to не заданы) или учёба/игра за период
function compute(sessions, now, from = -Infinity, to = Infinity) {
  const playAll = merge(sessions.filter((s) => s.kind === 'play').map((s) => interval(s, now)));
  const playHere = merge(playAll.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]));
  let earned = 0, studyMs = 0, adjust = 0;
  for (const s of sessions) {
    if (s.kind === 'study') {
      const [a, b] = interval(s, now);
      const ca = Math.max(a, from), cb = Math.min(b, to);
      if (cb <= ca) continue;
      const all = (b - a) - overlap(a, b, playAll);
      const here = (cb - ca) - overlap(ca, cb, playAll);
      if (all <= 0) continue;
      let e = (all / MIN) * Number(s.ratio || 1);
      if (s.bonus_pct > 0 && s.planned_end && b >= t(s.planned_end) - 1000) e *= 1 + Number(s.bonus_pct) / 100;
      earned += e * (here / all);
      studyMs += here;
    } else if (s.kind === 'adjust') {
      const ts = t(s.started_at);
      if (ts >= from && ts < to) adjust += Number(s.bonus_min || 0);
    }
  }
  const spent = playHere.reduce((acc, [a, b]) => acc + (b - a), 0) / MIN;
  return { balance: earned + adjust - spent, studyMin: studyMs / MIN, playMin: spent };
}

function dayStart(now, h) {
  const d = new Date(now - h * 3600000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + h * 3600000;
}

// ---------- форматирование ----------
function fmtMin(min) {
  const m = Math.floor(Math.abs(min));
  const sign = min < 0 && m > 0 ? '−' : '';
  const h = Math.floor(m / 60);
  if (!h) return `${sign}${m} мин`;
  return m % 60 ? `${sign}${h} ч ${m % 60} м` : `${sign}${h} ч`;
}
function fmtClock(min) {
  const m = Math.floor(Math.abs(min));
  const sign = min < 0 && m > 0 ? '−' : '';
  return `${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}
const hhmm = (ms) => { const d = new Date(ms); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

// ---------- что показать ----------
function model(data, now) {
  const sessions = data.sessions;
  const settings = data.settings || {};
  const warn = settings.warnLeftMin ?? 10;
  const bal = compute(sessions, now).balance;
  const from = dayStart(now, settings.dayStartHour ?? 4);
  const today = compute(sessions, now, from, from + 24 * 3600000);
  const active = sessions.filter((s) => isActive(s, now));
  const play = active.find((s) => s.kind === 'play');
  const study = active.find((s) => s.kind === 'study');
  const pomo = (data.state || {}).pomo || {};
  const color = bal < 0 ? C.play : bal < warn ? C.warn : C.study;
  let status = 'Ничего не идёт', statusColor = C.muted, timerTo = null;
  if (play) {
    status = `Игра: ${play.label || 'игра'}${play.source === 'phone' ? ' · iPhone' : play.source === 'agent' ? ' · ПК' : ''}`;
    statusColor = C.play;
  } else if (pomo.phase === 'focus' && pomo.phaseEnd > now) {
    status = `Фокус: ${pomo.subject || ''}`; statusColor = C.study; timerTo = pomo.phaseEnd;
  } else if (pomo.phase === 'break' && pomo.phaseEnd > now) {
    status = pomo.long ? 'Длинный перерыв' : 'Перерыв'; statusColor = C.rest; timerTo = pomo.phaseEnd;
  } else if (pomo.phase === 'paused') {
    status = `Помодоро на паузе`; statusColor = C.warn;
  } else if (study) {
    status = `Учёба: ${study.label || ''} · ×${study.ratio}`; statusColor = C.study;
  }
  // Во время игры баланс тает 1:1 — показываем живой обратный отсчёт до нуля
  const zeroAt = play && bal > 0 ? now + bal * MIN : null;
  return { bal, color, today, status, statusColor, timerTo, zeroAt, playing: !!play };
}

// ---------- виджеты ----------
function text(parent, str, size, color, bold = false) {
  const el = parent.addText(str);
  el.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size);
  el.textColor = color;
  el.lineLimit = 1;
  el.minimumScaleFactor = 0.6;
  return el;
}

function timer(parent, date, size, color, bold = true) {
  const el = parent.addDate(new Date(date));
  el.applyTimerStyle();
  el.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size);
  el.textColor = color;
  el.lineLimit = 1;
  el.minimumScaleFactor = 0.6;
  return el;
}

function homeWidget(m, data, family) {
  const w = new ListWidget();
  w.backgroundColor = C.bg;
  w.setPadding(14, 14, 12, 14);
  text(w, m.bal < 0 ? 'Долг по игре' : 'Можно играть', 12, C.muted);
  w.addSpacer(2);
  if (m.zeroAt) timer(w, m.zeroAt, family === 'small' ? 30 : 36, m.color);
  else text(w, fmtClock(m.bal), family === 'small' ? 32 : 38, m.color, true);
  w.addSpacer(4);
  text(w, m.status, 12, m.statusColor, true);
  if (m.timerTo) {
    const row = w.addStack();
    row.layoutHorizontally();
    text(row, 'осталось ', 12, C.muted);
    timer(row, m.timerTo, 12, m.statusColor);
  }
  w.addSpacer();
  text(w, `Сегодня: учёба ${fmtMin(m.today.studyMin)} · игра ${fmtMin(m.today.playMin)}`, 10, C.muted);
  text(w, data.offline ? `нет сети · данные от ${hhmm(data.loadedAt)}` : `обновлено ${hhmm(Date.now())}`, 9, C.muted);
  return w;
}

function lockWidget(m, family) {
  const w = new ListWidget();
  if (family === 'accessoryInline') {
    text(w, `🎮 ${fmtClock(m.bal)}`, 12, Color.white());
    return w;
  }
  if (family === 'accessoryCircular') {
    w.addSpacer();
    const el = text(w, fmtClock(m.bal), 14, Color.white(), true);
    el.centerAlignText();
    const cap = text(w, 'игра', 9, Color.white());
    cap.centerAlignText();
    w.addSpacer();
    return w;
  }
  // accessoryRectangular
  text(w, m.bal < 0 ? 'Долг по игре' : 'Можно играть', 11, Color.white());
  if (m.zeroAt) timer(w, m.zeroAt, 20, Color.white());
  else text(w, fmtClock(m.bal), 20, Color.white(), true);
  text(w, m.status, 11, Color.white());
  return w;
}

function errorWidget(msg) {
  const w = new ListWidget();
  w.backgroundColor = C.bg;
  text(w, 'StudyBalance', 13, C.text, true);
  w.addSpacer(4);
  const el = w.addText(msg === 'bad secret' ? 'Код не подходит. Скопируй скрипт на сайте заново.' : `Нет данных: ${msg}`);
  el.font = Font.systemFont(11);
  el.textColor = C.muted;
  return w;
}

// ---------- запуск ----------
const data = await loadData();
const now = Date.now();
const family = config.widgetFamily || 'small';
let widget;
if (data.error) {
  widget = errorWidget(data.error);
} else {
  const m = model(data, now);
  widget = family.startsWith('accessory') ? lockWidget(m, family) : homeWidget(m, data, family);
  // iOS сам решает, когда обновлять; просим раз в 5 минут, а во время игры — к моменту, когда баланс кончится
  let next = now + 5 * MIN;
  if (m.zeroAt) next = Math.min(next, m.zeroAt + 5000);
  if (m.timerTo) next = Math.min(next, m.timerTo + 5000);
  widget.refreshAfterDate = new Date(next);
}
widget.url = SITE_URL;

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentSmall(); // запуск в самом Scriptable — показать, как выглядит
}
Script.complete();
