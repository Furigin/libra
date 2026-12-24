"""Все уведомления программы: когда напоминать и что писать.

Показывает popup.py — своё окошко, которое видно и поверх игры. Тексты лежат в phrases.json.
Как часто напоминать, настраивается на сайте: Настройки → «Напоминания».
"""
import json
import logging
import queue
import random
import subprocess
import sys
import threading
from datetime import datetime, timedelta
from pathlib import Path

import balance as B

HERE = Path(__file__).resolve().parent
log = logging.getLogger("agent")

HOUR = 3600_000
DEFAULTS = {
    "playEveryMin": 30,    # «играешь уже N минут»
    "studyEveryMin": 50,   # «учишься без перерыва»
    "goalHour": 19,        # с этого часа напоминать про цель дня (0 — выкл)
    "careEveryMin": 20,    # спина, вода, глаза — каждые N минут за компьютером (0 — выкл)
    "nightHour": 1,        # с этого часа ночи гнать спать (0 — выкл)
    "startNote": True,     # «Засёк: Minecraft»
    "popupSound": True,
}
NIGHT_END = 6              # после 06:00 спать уже не гоним
QUIET_GAP = 3 * B.MIN      # шуточные напоминания не чаще, чем раз в 3 минуты после любого другого


class Notices:
    def __init__(self, agent):
        self.agent = agent
        self.queue = queue.Queue()
        self.mute_until = 0.0
        self.sound = True
        self.last_sent = 0.0
        self.bags = {}             # категория -> перемешанные фразы, чтобы не повторялись подряд
        self.seen_blocks = {}      # (вид, начало блока) -> сколько раз уже напомнили
        self.seen_pomo = set()
        self.last_end = {}         # (вид, название) -> когда закончилось: вернулся быстро — «Засёк» не повторяем
        self.prev_balance = None
        self.active_ms = 0.0       # сколько уже сидишь за компом с прошлой «заботы»
        self.last_check = 0.0
        self.last_night = 0.0
        self.last_lazy = 0.0
        threading.Thread(target=self._worker, daemon=True).start()

    # ---------- показ ----------
    def send(self, title: str, text: str = "", kind: str = "care", force: bool = False):
        """Поставить уведомление в очередь. force — показать даже в режиме «не беспокоить»."""
        now = self.agent.now()
        if now < self.mute_until and not force:
            return
        self.last_sent = now
        log.info("уведомление: %s — %s", title, text)
        self.queue.put({"title": title, "text": text, "kind": kind, "sound": self.sound})

    def _worker(self):
        """Показывает по одному: следующее появится, когда закроется прошлое."""
        while True:
            self.show(self.queue.get())

    def show(self, note: dict):
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        try:
            code = subprocess.run([str(pythonw), str(HERE / "popup.py"), json.dumps(note)], timeout=20).returncode
            if code:
                raise RuntimeError(f"popup.py завершился с кодом {code}")
        except Exception as e:
            log.warning("окошко не показалось (%s), шлю обычное уведомление Windows", e)
            if self.agent.icon:
                self.agent.icon.notify(note["text"] or note["title"], note["title"])

    def phrase(self, category: str, **values) -> tuple[str, str]:
        """Случайная фраза из phrases.json; пока не кончатся все — не повторяется."""
        if not self.bags.get(category):
            phrases = json.loads((HERE / "phrases.json").read_text(encoding="utf-8"))[category]
            self.bags[category] = random.sample(phrases, len(phrases))
        title, text = self.bags[category].pop()
        for key, value in values.items():
            title, text = title.replace("{" + key + "}", value), text.replace("{" + key + "}", value)
        return title, text.strip()

    # ---------- «засёк» ----------
    def started(self, session: dict, t: float):
        kind = session["kind"]
        quiet = t - self.last_end.get((kind, session["label"]), 0) < 15 * B.MIN
        if quiet or not self.settings()["startNote"]:
            return
        if kind == "study":
            self.send(f"Учёба пошла: {session['label']}", f"Каждая минута даёт {session['ratio']:g} мин игры.", "study")
        else:
            self.send(f"Засёк: {session['label']}", self.balance_text(), "play")

    def ended(self, session: dict, t: float):
        self.last_end[(session["kind"], session["label"])] = t

    def settings(self) -> dict:
        saved = (self.agent.profile.get("settings") or {}).get("remind") or {}
        return {**DEFAULTS, **saved}

    def balance_text(self) -> str:
        b = self.agent.balance
        if b is None:
            return ""
        return f"Долг {B.fmt_min(-b)}." if b < 0 else f"На балансе {B.fmt_min(b)}."

    # ---------- проверка раз в несколько секунд ----------
    def check(self, t: float, rows: list[dict], idle_s: float):
        settings = self.agent.profile.get("settings") or {}
        r = self.settings()
        self.sound = r["popupSound"]
        here = idle_s < 120  # ты за компьютером
        playing = any(s["kind"] == "play" and B.is_active(s, t) for s in rows)
        studying = any(s["kind"] == "study" and B.is_active(s, t) for s in rows)
        pomo = (self.agent.profile.get("state") or {}).get("pomo") or {}

        self._balance(settings, playing)
        self._pomodoro(pomo, settings, t)
        self._long_blocks(rows, r, t)

        local = datetime.fromtimestamp(t / 1000)
        if (here and r["nightHour"] and r["nightHour"] <= local.hour < NIGHT_END
                and t - self.last_night > HOUR / 2 and t - self.last_sent > QUIET_GAP):
            self.last_night = t
            self.send(*self.phrase("night", clock=local.strftime("%H:%M")), "night")
        self._goal(rows, settings, r, t, local, playing, studying, here)

        # Спина, вода, глаза: считаем только время за компьютером, во время фокуса помодоро не отвлекаем
        if here:
            self.active_ms += min(t - self.last_check, B.MIN) if self.last_check else 0
        elif idle_s > 5 * 60:
            self.active_ms = 0  # отошёл — уже размялся
        self.last_check = t
        focus = pomo.get("phase") == "focus" and t < (pomo.get("phaseEnd") or 0)
        if (r["careEveryMin"] and self.active_ms >= r["careEveryMin"] * B.MIN
                and not focus and t - self.last_sent > QUIET_GAP):
            self.active_ms = 0
            self.send(*self.phrase("care"), "care")

    def _balance(self, settings: dict, playing: bool):
        """Игровое время кончается / кончилось / лимит долга."""
        now, prev = self.agent.balance, self.prev_balance
        self.prev_balance = now
        if not playing or prev is None:
            return
        warn, debt = settings.get("warnLeftMin", 10), settings.get("debtLimitMin", 30)
        if prev > warn >= now:
            self.send("Игровое время заканчивается", f"Осталось {B.fmt_min(now)}.", "warn")
        if prev > 0 >= now:
            self.send("Игровое время закончилось", "Дальше в долг. Пора учиться.", "warn")
        if prev > -debt >= now:
            self.send("Лимит долга превышен", f"Минус {B.fmt_min(-now)}. Закругляйся.", "warn")

    def _pomodoro(self, pomo: dict, settings: dict, t: float):
        if pomo.get("phase") not in ("focus", "break"):
            return
        _, events = B.advance_pomo(pomo, settings, t)
        key = (pomo.get("phaseEnd"), tuple(events))
        if not events or key in self.seen_pomo:
            return
        self.seen_pomo.add(key)
        if "breakDone" in events:
            self.send("Перерыв окончен", "Пора обратно, жми «Начать фокус».", "study", force=True)
        else:
            self.send("Фокус окончен", "Перерыв! Встань, разомнись.", "care", force=True)

    def _long_blocks(self, rows: list[dict], r: dict, t: float):
        """«Играешь / учишься уже N минут подряд»."""
        for kind, every in (("play", r["playEveryMin"]), ("study", r["studyEveryMin"])):
            block = B.continuous_block(rows, kind, t) if every else None
            if not block:
                continue
            start, minutes = block
            times = int(minutes // every)
            if times <= self.seen_blocks.get((kind, start), 0):
                continue
            self.seen_blocks[(kind, start)] = times
            category = "play_long" if kind == "play" and minutes >= 120 else kind
            cur = self.agent.current
            name = cur["label"] if cur and cur["kind"] == kind else "Игра"
            self.send(*self.phrase(category, time=B.fmt_min(minutes), name=name, balance=self.balance_text(),
                                   study=B.fmt_min(self.study_today(rows, t))), kind)

    def _goal(self, rows, settings, r, t, local, playing, studying, here):
        """Цель дня не выполнена: вечером раз в 2 часа, а если играешь после полудня — раз в час."""
        if not r["goalHour"] or studying or not here:
            return
        every = HOUR if playing and local.hour >= 12 else 2 * HOUR if local.hour >= r["goalHour"] else None
        if every is None or t - self.last_lazy < every or t - self.last_sent < QUIET_GAP:
            return
        studied = self.study_today(rows, t)
        if studied < settings.get("dailyGoalMin", 60):
            self.last_lazy = t
            self.send(*self.phrase("lazy", study=B.fmt_min(studied)), "warn")

    def study_today(self, rows: list[dict], t: float) -> float:
        """Минуты учёбы за сегодня; день начинается в dayStartHour, как на сайте."""
        hour = (self.agent.profile.get("settings") or {}).get("dayStartHour", 4)
        local = datetime.fromtimestamp(t / 1000)
        start = local.replace(hour=hour, minute=0, second=0, microsecond=0)
        if local.hour < hour:
            start -= timedelta(days=1)
        frm = start.timestamp() * 1000
        return B.study_minutes_between(rows, t, frm, frm + 24 * HOUR)
