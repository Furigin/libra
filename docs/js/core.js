// =====================================================================
//  core.js — вся «математика» без интерфейса: баланс, помодоро, статистика.
//  Здесь нет работы с DOM и сетью, только чистые функции.
//  ВАЖНО: такой же подсчёт баланса продублирован в agent/balance.py —
//  если меняешь правила здесь, поменяй и там.
// =====================================================================

export const MIN = 60_000;          // миллисекунд в минуте
export const AGENT_STALE_MS = 3 * MIN; // агент молчит дольше — считаем, что ПК выключился

// ---------- Настройки по умолчанию ----------
export const DEFAULT_SETTINGS = {
  // Предметы: у каждого свой коэффициент (1 мин учёбы = ratio мин игры)
  subjects: [{ name: 'Учёба', ratio: 2 }],
  pomo: {
    focus: 25,        // минут фокуса
    short: 5,         // короткий перерыв
    long: 15,         // длинный перерыв
    every: 4,         // длинный перерыв после каждого N-го фокуса
    bonusPct: 10,     // бонус за полностью досиженный фокус, %
    autoBreak: true,  // перерыв начинается сам после фокуса
  },
  maxStudyMin: 120,       // учёба без помодоро засчитывается максимум столько минут подряд
  debtLimitMin: 30,       // насколько можно уйти в минус
  warnLeftMin: 10,        // предупредить, когда игрового времени осталось столько
  dailyPlayLimitMin: 0,   // лимит игры в день (0 — без лимита)
  dailyGoalMin: 60,       // цель учёбы в день (для серии дней)
  dayStartHour: 4,        // «день» начинается в 04:00, чтобы ночная учёба шла в прошлый день
  sound: true,
  remind: {
    playEveryMin: 30,     // «играешь уже N мин — отдохни» каждые N минут игры подряд (0 — выкл)
    studyEveryMin: 50,    // «учишься уже N мин без перерыва» (0 — выкл)
    goalHour: 19,         // с этого часа напоминать, если цель по учёбе не выполнена (0 — выкл)
    // Дальше — только для программы на ПК (agent/notices.py):
    careEveryMin: 20,     // спина, вода, глаза — каждые N минут за компьютером (0 — выкл)
    nightHour: 1,         // с этого часа ночи гнать спать (0 — выкл)
    startNote: true,      // «Засёк: Minecraft»
    popupSound: true,     // звук у окошек
  },
};

// Склеивает сохранённые настройки с дефолтными (если добавились новые поля)
export function mergeSettings(saved) {
  const s = { ...DEFAULT_SETTINGS, ...(saved || {}) };
  s.pomo = { ...DEFAULT_SETTINGS.pomo, ...((saved && saved.pomo) || {}) };
  s.remind = { ...DEFAULT_SETTINGS.remind, ...((saved && saved.remind) || {}) };
  if (!Array.isArray(s.subjects) || s.subjects.length === 0) s.subjects = DEFAULT_SETTINGS.subjects;
  return s;
}

const t = (iso) => (iso ? Date.parse(iso) : null);

// ---------- Интервал сессии [start, end] в миллисекундах ----------
// Для идущей сессии конец = «сейчас», но с ограничениями:
//  - planned_end (конец помодоро / лимит учёбы) — дальше не засчитываем;
//  - сессия агента, у которой давно не было heartbeat, обрывается на последнем heartbeat.
export function sessionInterval(s, now) {
  const start = t(s.started_at);
  let end;
  if (s.ended_at) {
    end = t(s.ended_at);
  } else {
    end = now;
    if (s.source === 'agent') {
      const hb = t(s.heartbeat_at) ?? start;
      if (now - hb > AGENT_STALE_MS) end = hb;
    }
  }
  if (s.planned_end) end = Math.min(end, t(s.planned_end));
  return [start, Math.max(start, end)];
}

// Идёт ли сессия прямо сейчас
export function isActive(s, now) {
  if (s.deleted || s.ended_at || s.kind === 'adjust') return false;
  if (s.planned_end && now >= t(s.planned_end)) return false;
  if (s.source === 'agent') {
    const hb = t(s.heartbeat_at) ?? t(s.started_at);
    if (now - hb > AGENT_STALE_MS) return false;
  }
  return true;
}

// Склеивает пересекающиеся интервалы: [[1,5],[3,8]] -> [[1,8]]
export function mergeIntervals(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// Сколько мс отрезка [a,b] перекрыто набором склеенных интервалов
function overlapMs(a, b, merged) {
  let sum = 0;
  for (const [x, y] of merged) {
    const lo = Math.max(a, x), hi = Math.min(b, y);
    if (hi > lo) sum += hi - lo;
  }
  return sum;
}

const totalMs = (merged) => merged.reduce((acc, [a, b]) => acc + (b - a), 0);

// Получил ли помодоро-фокус бонус (досижен до конца)
function focusCompleted(s, end) {
  return s.bonus_pct > 0 && s.planned_end && end >= t(s.planned_end) - 1000;
}

// Сколько минут игры заработала одна сессия учёбы.
// Время, когда параллельно шла игра, НЕ засчитывается (нельзя «учиться» и играть одновременно).
export function studyEarnedMin(s, now, playMerged) {
  const [a, b] = sessionInterval(s, now);
  const creditedMs = Math.max(0, (b - a) - overlapMs(a, b, playMerged));
  let earned = (creditedMs / MIN) * Number(s.ratio || 1);
  if (focusCompleted(s, b)) earned *= 1 + Number(s.bonus_pct) / 100;
  return earned;
}

// ---------- Главное: баланс игрового времени (в минутах) ----------
// Можно передать from/to (мс), чтобы посчитать только за период (для статистики дня).
export function computeBalance(sessions, now, from = -Infinity, to = Infinity) {
  const live = sessions.filter((s) => !s.deleted);
  const clip = ([a, b]) => [Math.max(a, from), Math.min(b, to)];

  // Игры: склеиваем, чтобы YouTube (агент) + «Играю» (вручную) в одно время не списывались дважды
  const playAll = mergeIntervals(live.filter((s) => s.kind === 'play').map((s) => sessionInterval(s, now)));
  const playMerged = mergeIntervals(playAll.map(clip)); // только то, что попало в период

  let earned = 0, studyMs = 0, adjust = 0;
  for (const s of live) {
    if (s.kind === 'study') {
      const [a, b] = sessionInterval(s, now);
      const [ca, cb] = clip([a, b]);
      if (cb <= ca) continue;
      // Засчитанное время = длительность минус куски, когда параллельно шла игра
      const creditedAll = (b - a) - overlapMs(a, b, playAll);
      const creditedHere = (cb - ca) - overlapMs(ca, cb, playAll);
      if (creditedAll <= 0) continue;
      // Если сессия попала в период частично — берём пропорциональную часть заработка
      earned += studyEarnedMin(s, now, playAll) * (creditedHere / creditedAll);
      studyMs += creditedHere;
    } else if (s.kind === 'adjust') {
      const ts = t(s.started_at);
      if (ts >= from && ts < to) adjust += Number(s.bonus_min || 0);
    }
  }
  const spent = totalMs(playMerged) / MIN;
  return {
    balance: earned + adjust - spent, // минут игры доступно (может быть < 0 — долг)
    earned,                            // заработано учёбой (с бонусами)
    adjust,                            // ручные поправки
    spent,                             // потрачено на игру
    studyMin: studyMs / MIN,           // чистое время учёбы
    playMin: spent,
  };
}

// Сколько сейчас «зарабатывается/тратится» в минуту (для подписи «+2 мин/мин»)
export function currentRate(sessions, now) {
  const active = sessions.filter((s) => isActive(s, now));
  const playing = active.some((s) => s.kind === 'play');
  if (playing) return -1;
  const study = active.filter((s) => s.kind === 'study');
  return study.reduce((acc, s) => acc + Number(s.ratio || 1), 0);
}

// ---------- Сколько уже подряд ----------
// Текущий непрерывный блок игры или учёбы: { start, min } или null, если сейчас ничего не идёт.
// Перерывы короче gapMs (alt-tab, смена игры) блок не рвут. Перерыв помодоро (5 мин) — рвёт.
export function continuousBlock(sessions, kind, now, gapMs = 3 * MIN) {
  const list = sessions.filter((s) => !s.deleted && s.kind === kind);
  if (!list.some((s) => isActive(s, now))) return null;
  const blocks = [];
  for (const [a, b] of mergeIntervals(list.map((s) => sessionInterval(s, now)))) {
    const last = blocks[blocks.length - 1];
    if (last && a - last[1] <= gapMs) last[1] = Math.max(last[1], b);
    else blocks.push([a, b]);
  }
  const cur = blocks[blocks.length - 1];
  return cur ? { start: cur[0], min: (cur[1] - cur[0]) / MIN } : null;
}

// ---------- Дни ----------
// Начало «дня» (с учётом dayStartHour) для момента ts
export function dayStart(ts, dayStartHour) {
  const d = new Date(ts - dayStartHour * 3600_000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + dayStartHour * 3600_000;
}

// Ключ дня вида 2026-12-10
export function dayKey(ts, dayStartHour) {
  const d = new Date(dayStart(ts, dayStartHour));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Статистика за последние N дней: [{key, from, to, studyMin, playMin, earned}]
export function dailyStats(sessions, now, settings, days = 7) {
  const out = [];
  let from = dayStart(now, settings.dayStartHour);
  for (let i = 0; i < days; i++) {
    // Следующий день считаем через дату, а не +24ч (переходы на летнее время)
    const d = new Date(from); d.setDate(d.getDate() + 1);
    const to = d.getTime();
    const b = computeBalance(sessions, now, from, to);
    out.unshift({ key: dayKey(from, settings.dayStartHour), from, to, ...b });
    const p = new Date(from); p.setDate(p.getDate() - 1);
    from = p.getTime();
  }
  return out;
}

// Серия дней подряд, когда цель по учёбе выполнена. Сегодня засчитывается, если уже выполнено.
export function streak(sessions, now, settings) {
  const stats = dailyStats(sessions, now, settings, 120).reverse(); // [сегодня, вчера, ...] (смотрим максимум 120 дней)
  let n = 0;
  for (let i = 0; i < stats.length; i++) {
    const ok = stats[i].studyMin >= settings.dailyGoalMin;
    if (ok) n++;
    else if (i === 0) continue; // сегодня ещё не выполнено — не рвём серию
    else break;
  }
  return n;
}

// ---------- Помодоро ----------
// Состояние хранится в profile.state.pomo:
//   { phase: 'idle' | 'focus' | 'break' | 'ready' | 'paused', phaseStart, phaseEnd, done, sessionId, subject }
//   paused — фокус на паузе: { remaining, total } — сколько осталось и сколько было всего (мс).
//            Время не идёт, сама пауза не заканчивается.
//   ready — перерыв закончился, ждём, пока нажмёшь «Начать фокус» (сам фокус не стартует,
//           иначе учёба засчитывалась бы, пока тебя нет).
export const POMO_IDLE = { phase: 'idle', done: 0 };

// Продвигает помодоро по времени. Возвращает { pomo, events }.
// events — что случилось с прошлого раза: 'focusDone' | 'breakDone'
export function advancePomo(pomo, settings, now) {
  let p = { ...(pomo || POMO_IDLE) };
  const events = [];
  for (let guard = 0; guard < 10; guard++) {
    if (p.phase === 'focus' && now >= p.phaseEnd) {
      events.push('focusDone');
      const done = (p.done || 0) + 1;
      if (settings.pomo.autoBreak) {
        const isLong = done % settings.pomo.every === 0;
        const len = (isLong ? settings.pomo.long : settings.pomo.short) * MIN;
        p = { ...p, phase: 'break', long: isLong, done, phaseStart: p.phaseEnd, phaseEnd: p.phaseEnd + len, sessionId: null };
      } else {
        p = { ...p, phase: 'ready', done, phaseStart: p.phaseEnd, phaseEnd: null, sessionId: null };
      }
    } else if (p.phase === 'break' && now >= p.phaseEnd) {
      events.push('breakDone');
      p = { ...p, phase: 'ready', phaseStart: p.phaseEnd, phaseEnd: null };
    } else break;
  }
  return { pomo: p, events };
}

// ---------- Форматирование ----------
// 84.5 -> "1 ч 24 мин"
export function fmtMin(min) {
  const m = Math.floor(Math.abs(min));
  const sign = min < 0 && m > 0 ? '−' : ''; // «−0 мин» не пишем
  const h = Math.floor(m / 60);
  if (h === 0) return `${sign}${m} мин`;
  if (m % 60 === 0) return `${sign}${h} ч`;
  return `${sign}${h} ч ${m % 60} мин`;
}

// мс -> "1:24:05" / "24:05"
export function fmtClock(ms) {
  const sign = ms < 0 ? '−' : '';
  const total = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? `${sign}${h}:${mm}:${ss}` : `${sign}${mm}:${ss}`;
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // запасной вариант для старых браузеров / http без https
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
