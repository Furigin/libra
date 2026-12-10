"""Подсчёт баланса игрового времени — копия логики из docs/js/core.js.

ВАЖНО: правила должны совпадать с сайтом. Меняешь core.js — поменяй и здесь.
Время везде — миллисекунды с 1970 года (как Date.now() в JS).
"""
from datetime import datetime

MIN = 60_000
AGENT_STALE_MS = 3 * MIN


def ms(iso: str | None) -> float | None:
    """ISO-строка из базы -> миллисекунды."""
    if not iso:
        return None
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000


def session_interval(s: dict, now: float) -> tuple[float, float]:
    start = ms(s["started_at"])
    if s.get("ended_at"):
        end = ms(s["ended_at"])
    else:
        end = now
        if s.get("source") == "agent":
            hb = ms(s.get("heartbeat_at")) or start
            if now - hb > AGENT_STALE_MS:
                end = hb
    if s.get("planned_end"):
        end = min(end, ms(s["planned_end"]))
    return start, max(start, end)


def is_active(s: dict, now: float) -> bool:
    if s.get("deleted") or s.get("ended_at") or s["kind"] == "adjust":
        return False
    if s.get("planned_end") and now >= ms(s["planned_end"]):
        return False
    if s.get("source") == "agent":
        hb = ms(s.get("heartbeat_at")) or ms(s["started_at"])
        if now - hb > AGENT_STALE_MS:
            return False
    return True


def merge_intervals(items):
    out = []
    for a, b in sorted((x for x in items if x[1] > x[0]), key=lambda x: x[0]):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def _overlap(a, b, merged):
    total = 0.0
    for x, y in merged:
        lo, hi = max(a, x), min(b, y)
        if hi > lo:
            total += hi - lo
    return total


def compute_balance(sessions: list[dict], now: float) -> float:
    """Сколько минут игры доступно сейчас (меньше нуля — долг)."""
    live = [s for s in sessions if not s.get("deleted")]
    play = merge_intervals([list(session_interval(s, now)) for s in live if s["kind"] == "play"])
    earned = adjust = 0.0
    for s in live:
        if s["kind"] == "study":
            a, b = session_interval(s, now)
            credited = max(0.0, (b - a) - _overlap(a, b, play))
            e = credited / MIN * float(s.get("ratio") or 1)
            bonus = float(s.get("bonus_pct") or 0)
            if bonus > 0 and s.get("planned_end") and b >= ms(s["planned_end"]) - 1000:
                e *= 1 + bonus / 100
            earned += e
        elif s["kind"] == "adjust":
            adjust += float(s.get("bonus_min") or 0)
    spent = sum(b - a for a, b in play) / MIN
    return earned + adjust - spent


def continuous_block(sessions: list[dict], kind: str, now: float, gap_ms: float = 3 * MIN):
    """Текущий непрерывный блок игры/учёбы: (start_ms, minutes) или None (как continuousBlock в core.js)."""
    items = [s for s in sessions if not s.get("deleted") and s["kind"] == kind]
    if not any(is_active(s, now) for s in items):
        return None
    blocks = []
    for a, b in merge_intervals([list(session_interval(s, now)) for s in items]):
        if blocks and a - blocks[-1][1] <= gap_ms:
            blocks[-1][1] = max(blocks[-1][1], b)
        else:
            blocks.append([a, b])
    if not blocks:
        return None
    start, end = blocks[-1]
    return start, (end - start) / MIN


def study_minutes_between(sessions: list[dict], now: float, frm: float, to: float) -> float:
    """Чистое время учёбы за период (без кусков, когда шла игра) — для напоминания о цели дня."""
    live = [s for s in sessions if not s.get("deleted")]
    play = merge_intervals([list(session_interval(s, now)) for s in live if s["kind"] == "play"])
    total = 0.0
    for s in live:
        if s["kind"] == "study":
            a, b = session_interval(s, now)
            a, b = max(a, frm), min(b, to)
            if b > a:
                total += (b - a) - _overlap(a, b, play)
    return total / MIN


def advance_pomo(pomo: dict, settings: dict, now: float) -> tuple[dict, list[str]]:
    """Продвигает помодоро по времени (как advancePomo в core.js). Возвращает (pomo, events)."""
    p = dict(pomo or {"phase": "idle", "done": 0})
    sp = {"focus": 25, "short": 5, "long": 15, "every": 4, "autoBreak": True, **(settings.get("pomo") or {})}
    events = []
    for _ in range(10):
        if p.get("phase") == "focus" and now >= p["phaseEnd"]:
            events.append("focusDone")
            done = (p.get("done") or 0) + 1
            if sp["autoBreak"]:
                is_long = done % sp["every"] == 0
                length = (sp["long"] if is_long else sp["short"]) * MIN
                p.update(phase="break", long=is_long, done=done, phaseStart=p["phaseEnd"], phaseEnd=p["phaseEnd"] + length)
            else:
                p.update(phase="ready", done=done, phaseStart=p["phaseEnd"], phaseEnd=None)
        elif p.get("phase") == "break" and now >= p["phaseEnd"]:
            events.append("breakDone")
            p.update(phase="ready", phaseStart=p["phaseEnd"], phaseEnd=None)
        else:
            break
    return p, events


def fmt_min(minutes: float) -> str:
    m = int(abs(minutes))
    sign = "−" if minutes < 0 and m > 0 else ""  # «−0 мин» не пишем
    h = m // 60
    if h == 0:
        return f"{sign}{m} мин"
    return f"{sign}{h} ч" if m % 60 == 0 else f"{sign}{h} ч {m % 60} мин"
