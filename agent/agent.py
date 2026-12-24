"""StudyBalance-агент: значок в трее, который сам засекает игры, сайты и учёбу.

Как работает:
  - раз в poll_seconds смотрит активное окно и адрес сайта (detect.py) и сверяет с config.json;
  - началась игра или учёба — создаёт сессию в Supabase, закончилась — закрывает её;
  - пока игра идёт, раз в 30 с обновляет heartbeat_at. Если ПК выключили, сайт сам
    поймёт, что сессия оборвалась, по старому heartbeat;
  - показывает уведомления поверх игр (notices.py и popup.py);
  - незнакомые сайты и программы копит в unknown.json, чтобы ты отметил их в окне программы.

Запуск:  pythonw agent.py   (без окна консоли)  или  python agent.py  (с логом в консоли)
Проверка правил без облака:  python agent.py --dry
"""
import json
import logging
import os
import sys
import threading
import time
import uuid
import webbrowser
import winreg
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path

import balance as B
import detect
from icon import draw_icon
from notices import Notices

HERE = Path(__file__).resolve().parent
STATE_FILE = HERE / "agent_state.json"     # незакрытая сессия и неотправленные строки
MY_RULES_FILE = HERE / "my_rules.json"     # что ты сам отметил в окне: игра / учёба / не считать
UNKNOWN_FILE = HERE / "unknown.json"       # незнакомые сайты и программы: сколько секунд на них провёл
SLEEP_GAP_MS = 120_000                      # цикл молчал дольше — значит, компьютер спал
UNKNOWN_SHOW_SEC = 180                      # показываем в списке после 3 минут
HEARTBEAT_EVERY = 30                        # сек
PULL_EVERY = 30                             # сек, как часто забирать данные с сервера
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "StudyBalanceAgent"

log = logging.getLogger("agent")


def now_ms() -> float:
    return time.time() * 1000


def load_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_json(path: Path, data: dict):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


def iso(ms_value: float) -> str:
    return datetime.fromtimestamp(ms_value / 1000, tz=timezone.utc).isoformat()


def load_env() -> dict:
    """Читает agent/.env (простые строки КЛЮЧ=значение)."""
    env = {}
    path = HERE / ".env"
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


class Agent:
    def __init__(self, dry: bool = False):
        self.dry = dry
        self.env = load_env()
        self.cfg = {}
        self.cfg_mtime = 0
        self.reload_config()

        self.supa = None
        if not dry:
            from supa import Supa
            missing = [k for k in ("SUPABASE_URL", "SUPABASE_KEY", "EMAIL", "PASSWORD") if not self.env.get(k)]
            if missing:
                raise SystemExit(f"В agent/.env не заполнено: {', '.join(missing)}. Образец — .env.example")
            self.supa = Supa(self.env["SUPABASE_URL"], self.env["SUPABASE_KEY"], self.env["EMAIL"], self.env["PASSWORD"])

        self.current = None        # строка идущей игровой сессии (dict) или None
        self.last_seen = 0.0       # когда игру последний раз видели на экране
        self.last_heartbeat = 0.0
        self.outbox = {}           # id -> строка, ждущая отправки
        self.sessions = {}         # id -> строка (копия с сервера, для баланса)
        self.profile = {}
        self.last_pull = 0.0
        self.last_sync_iso = None
        self.online = False
        self.balance = None
        self.last_step = 0.0       # когда был прошлый шаг: по разрыву узнаём, что ПК спал
        self.urls = detect.UrlReader()
        self.my_rules = load_json(MY_RULES_FILE)
        self.unknown = load_json(UNKNOWN_FILE)   # ключ -> {"name", "sec", "asked"}
        self.last_unknown_save = 0.0
        self.seen_text = ""        # что сейчас на экране (для окна программы)
        self.icon = None
        self.window = None         # окно программы (pywebview)
        self.stop_event = threading.Event()
        self.notices = Notices(self)
        self.restore_state()

    def now(self) -> float:
        return now_ms()

    # ---------- конфиг ----------
    def reload_config(self):
        path = HERE / "config.json"
        mtime = path.stat().st_mtime
        if mtime != self.cfg_mtime:
            self.cfg = json.loads(path.read_text(encoding="utf-8"))
            self.cfg_mtime = mtime
            log.info("config.json загружен")

    # ---------- сохранение состояния между запусками ----------
    def restore_state(self):
        """Если прошлый запуск оборвался посреди игры — закрываем ту сессию на момент, когда её видели последний раз."""
        if not STATE_FILE.exists():
            return
        try:
            st = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        self.outbox = st.get("outbox", {})
        cur = st.get("current")
        if cur:
            cur["ended_at"] = cur.get("heartbeat_at") or cur["started_at"]
            self.outbox[cur["id"]] = cur
            log.info("закрыл оборванную сессию %s", cur["label"])

    def save_state(self):
        STATE_FILE.write_text(json.dumps({"current": self.current, "outbox": self.outbox}, ensure_ascii=False), encoding="utf-8")

    def queue(self, row: dict):
        self.outbox[row["id"]] = dict(row)
        self.sessions[row["id"]] = dict(row)
        self.save_state()

    # ---------- сессия, которую засекла программа (игра или учёба) ----------
    def study_ratio(self, label: str) -> float:
        """Коэффициент учёбы: предмет с таким же названием → первый предмет → 2 (как на сайте и в phone_event)."""
        subjects = (self.profile.get("settings") or {}).get("subjects") or []
        for s in subjects:
            if str(s.get("name", "")).lower() == label.lower():
                return float(s.get("ratio") or 1)
        return float(subjects[0].get("ratio") or 1) if subjects else 2.0

    def open_session(self, act: detect.Activity, t: float):
        study = act.type == "study"
        settings = self.profile.get("settings") or {}
        self.current = {
            "id": str(uuid.uuid4()), "kind": "study" if study else "play", "label": act.label, "source": "agent",
            "started_at": iso(t), "ended_at": None, "heartbeat_at": iso(t),
            # учёба засчитывается не дольше maxStudyMin подряд — как секундомер на сайте
            "planned_end": iso(t + settings.get("maxStudyMin", 120) * 60_000) if study else None,
            "ratio": self.study_ratio(act.label) if study else 1,
            "bonus_pct": 0, "bonus_min": 0, "note": "", "deleted": False,
        }
        self.last_seen = t
        self.last_heartbeat = t
        self.queue(self.current)
        log.info("старт: %s (%s)", act.label, act.type)
        self.notices.started(self.current, t)
        self.update_tray()

    def close_session(self):
        if not self.current:
            return
        # Конец — момент, когда игру видели последний раз (время «на паузе» не списываем)
        self.current["ended_at"] = iso(self.last_seen)
        self.current["heartbeat_at"] = iso(self.last_seen)
        self.queue(self.current)
        log.info("стоп: %s", self.current["label"])
        self.notices.ended(self.current, now_ms())
        self.current = None
        self.update_tray()

    def study_active(self, t: float) -> bool:
        return any(s["kind"] == "study" and B.is_active(s, t) for s in self.sessions.values())

    def other_study_active(self, t: float) -> bool:
        """Учёба уже идёт с сайта или телефона — второй раз её не считаем."""
        return any(s["kind"] == "study" and s.get("source") != "agent" and B.is_active(s, t) for s in self.sessions.values())

    # ---------- незнакомые сайты и программы ----------
    def track_unknown(self, win, t: float, dt: float):
        key = detect.unknown_key(win, self.cfg) if win else None
        if not key or key in self.my_rules:
            return
        item = self.unknown.setdefault(key, {"name": win.domain or win.process.removesuffix(".exe"), "sec": 0})
        item["sec"] += dt / 1000
        if item["sec"] > 600 and not item.get("asked"):
            item["asked"] = True
            # название не пишем: уведомление видно на экране, а сайт бывает личным
            self.notices.send("Нашёл новое, пока не считаю", "Открой StudyBalance и отметь: это игра или учёба?", "warn")
        if t - self.last_unknown_save > 60_000:
            self.last_unknown_save = t
            save_json(UNKNOWN_FILE, self.unknown)

    def unknown_list(self) -> list[dict]:
        rows = [{"key": k, "name": v["name"], "min": int(v["sec"] // 60)}
                for k, v in self.unknown.items() if v["sec"] >= UNKNOWN_SHOW_SEC and k not in self.my_rules]
        return sorted(rows, key=lambda x: -x["min"])[:8]

    def classify(self, key: str, kind: str):
        """Твой ответ из окна: play / study / ignore."""
        if key not in self.unknown or kind not in ("play", "study", "ignore"):
            return
        play_type = "video" if key.startswith("site:") else "game"
        self.my_rules[key] = {"type": play_type if kind == "play" else kind, "label": self.unknown[key]["name"]}
        save_json(MY_RULES_FILE, self.my_rules)
        self.unknown.pop(key, None)
        save_json(UNKNOWN_FILE, self.unknown)
        log.info("отмечено: %s — %s", key, kind)

    # ---------- один шаг цикла ----------
    def step(self):
        self.reload_config()
        t = now_ms()
        dt = t - self.last_step if self.last_step else 0
        self.last_step = t
        if dt > SLEEP_GAP_MS:
            # Компьютер спал: закрываем сессию на моменте, когда игру видели до сна
            log.info("пауза %d мин (сон или выключенный экран) — её не считаю", dt // 60_000)
            self.close_session()
            dt = 0

        win = detect.foreground_window()
        if win and win.process in self.cfg["browsers"]:
            win.url = self.urls.read(win)
        act = detect.match(win, self.cfg, self.my_rules)
        idle = detect.idle_seconds()
        self.seen_text = f"{win.process.removesuffix('.exe')}{' · ' + win.domain if win.domain else ''}" if win else ""
        if act is None and idle < 120 and not self.dry:
            self.track_unknown(win, t, dt)

        if act and idle > self.cfg["afk_minutes"].get(act.type, 10) * 60:
            # Тебя нет за компьютером. Для игр и учёбы конец — последнее нажатие, а не «сейчас»
            if self.current and act.type != "video":
                self.last_seen = max(B.ms(self.current["started_at"]), min(self.last_seen, t - idle * 1000))
            act = None
        if act and act.type == "study" and self.other_study_active(t):
            act = None
        if act and act.type == "video" and self.cfg.get("ignore_video_during_study", True) and self.study_active(t):
            act = None  # во время учёбы видео не считаем

        if self.dry:
            print(f"[{time.strftime('%H:%M:%S')}] {win.process if win else '-'} | {(win.url or win.title if win else '')[:50]!r} => {act}", flush=True)
            return

        # Учёба упёрлась в лимит maxStudyMin: закрываем кусок на лимите и, если ты всё ещё на сайте,
        # ниже сразу откроется новый (присутствие проверяем по мыши/клавиатуре, так что «забыть выключить» нельзя)
        if self.current and self.current.get("planned_end") and t >= B.ms(self.current["planned_end"]):
            self.last_seen = min(self.last_seen, B.ms(self.current["planned_end"]))
            self.close_session()

        grace = min(self.cfg.get("grace_seconds", 60), 120) * 1000
        if act:
            same_kind = self.current and self.current["kind"] == ("study" if act.type == "study" else "play")
            if self.current and same_kind and self.current["label"] == act.label:
                self.last_seen = t
            else:
                self.close_session()
                self.open_session(act, t)
        elif self.current and t - self.last_seen > grace:
            self.close_session()

        # heartbeat = «игру видели вот тогда»
        if self.current and t - self.last_heartbeat > HEARTBEAT_EVERY * 1000:
            self.current["heartbeat_at"] = iso(self.last_seen)
            self.last_heartbeat = t
            self.queue(self.current)

        self.sync(t)
        rows = list(self.sessions.values())
        self.balance = B.compute_balance(rows, t)
        self.notices.check(t, rows, idle)

    # ---------- обмен с сервером ----------
    def sync(self, t: float):
        try:
            if self.outbox:
                rows = list(self.outbox.values())
                self.supa.upsert_sessions(rows)
                for r in rows:
                    self.outbox.pop(r["id"], None)
                self.save_state()
            if t - self.last_pull > PULL_EVERY * 1000:
                since = None
                if self.last_sync_iso:
                    since = iso(B.ms(self.last_sync_iso) - 30_000)
                for row in self.supa.fetch_sessions(since):
                    self.sessions[row["id"]] = row
                    if not self.last_sync_iso or row["updated_at"] > self.last_sync_iso:
                        self.last_sync_iso = row["updated_at"]
                self.profile = self.supa.fetch_profile()
                self.last_pull = t
                self.close_server_orphans(t)
                self.update_tray()
            self.online = True
        except Exception as e:  # сеть упала — ничего страшного, отправим позже
            if self.online:
                log.warning("нет связи с Supabase: %s", e)
            self.online = False

    def close_server_orphans(self, t: float):
        """Сессии агента, которые остались открытыми после выключения ПК, закрываем по последнему heartbeat.
        Живые (heartbeat свежий) не трогаем — вдруг это агент на втором компьютере."""
        mine = self.current["id"] if self.current else None
        for s in list(self.sessions.values()):
            if (s.get("source") == "agent" and not s.get("ended_at") and not s.get("deleted")
                    and s["id"] != mine and not B.is_active(s, t)):
                s = dict(s)
                s["ended_at"] = s.get("heartbeat_at") or s["started_at"]
                self.queue(s)

    # ---------- трей ----------
    def status_text(self) -> str:
        bal = "?" if self.balance is None else B.fmt_min(self.balance)
        return f"Баланс: {bal}" + ("" if self.online else " (нет связи)")

    def current_text(self) -> str:
        if not self.current:
            return "Сейчас: ничего не засекаю"
        what = "учёба" if self.current["kind"] == "study" else "игра"
        return f"Сейчас: {self.current['label']} ({what})"

    def update_tray(self):
        if not self.icon:
            return
        t = now_ms()
        if self.current:
            mode = "study" if self.current["kind"] == "study" else "play"
        elif self.study_active(t):
            mode = "study"
        else:
            mode = "idle"
        if getattr(self, "_icon_mode", None) != mode:
            self.icon.icon = draw_icon(64, mode)
            self._icon_mode = mode
        self.icon.title = f"StudyBalance — {self.status_text()}"[:120]
        try:
            self.icon.update_menu()
        except Exception:
            pass

    def run_loop(self):
        import uiautomation
        uiautomation.Logger.SetLogFile("")  # не создавать @AutomationLog.txt
        with uiautomation.UIAutomationInitializerInThread():  # нужно, чтобы читать адрес сайта
            while not self.stop_event.is_set():
                try:
                    self.step()
                except Exception:
                    log.exception("ошибка в цикле")
                self.stop_event.wait(self.cfg.get("poll_seconds", 5))
        # выходим — закрываем идущую сессию и пробуем отправить
        if not self.dry:
            self.close_session()
            try:
                self.supa.upsert_sessions(list(self.outbox.values()))
                self.outbox.clear()
            except Exception:
                pass
            self.save_state()
            save_json(UNKNOWN_FILE, self.unknown)
            log.info("программа закрыта")


# ---------- автозапуск с Windows ----------
def autostart_enabled() -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            winreg.QueryValueEx(k, RUN_NAME)
            return True
    except OSError:
        return False


def set_autostart(on: bool):
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
        if on:
            pythonw = Path(sys.executable).with_name("pythonw.exe")
            # --tray: при старте Windows окно не показываем, только значок
            winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, f'"{pythonw}" "{HERE / "agent.py"}" --tray')
        else:
            try:
                winreg.DeleteValue(k, RUN_NAME)
            except OSError:
                pass


def main():
    dry = "--dry" in sys.argv
    handlers = [RotatingFileHandler(HERE / "agent.log", maxBytes=500_000, backupCount=1, encoding="utf-8")]
    if sys.stdout:  # под pythonw консоли нет
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", handlers=handlers)
    logging.getLogger("comtypes").setLevel(logging.WARNING)  # не засорять лог

    agent = Agent(dry=dry)
    if dry:
        import uiautomation  # noqa: F401 — включает UI Automation в этом потоке
        print("Режим проверки: ничего не отправляю, только показываю, что вижу. Ctrl+C — выход.")
        while True:
            agent.step()
            time.sleep(2)

    if not single_instance():
        log.info("программа уже запущена — второй экземпляр не нужен")
        return

    log.info("программа запущена")
    import pystray
    import webview
    from pystray import Menu, MenuItem as Item

    site_url = agent.env.get("SITE_URL", "")
    if not site_url:
        raise SystemExit("В agent/.env не заполнен SITE_URL")
    quitting = threading.Event()

    # ---------- окно: тот же сайт, но внутри программы ----------
    class JsApi:
        """То, что сайт в окне может спросить у программы (window.pywebview.api.*)."""
        def get_login(self):
            return {"email": agent.env.get("EMAIL", ""), "password": agent.env.get("PASSWORD", "")}

        def get_status(self):
            """Для карточки «Программа на ПК» в окне."""
            cur = agent.current
            return {"seen": agent.seen_text, "online": agent.online, "unknown": agent.unknown_list(),
                    "activity": {"label": cur["label"], "kind": cur["kind"]} if cur else None,
                    "muted": now_ms() < agent.notices.mute_until}

        def classify(self, key, kind):
            agent.classify(key, kind)
            return self.get_status()

    sep = "&" if "?" in site_url else "?"
    window = webview.create_window(
        "StudyBalance", f"{site_url}{sep}app=1", js_api=JsApi(),
        width=480, height=860, min_size=(380, 560),
        background_color="#0f1115", hidden="--tray" in sys.argv,
    )
    agent.window = window

    def on_closing():
        # Крестик прячет окно в трей, а не закрывает программу
        if quitting.is_set():
            return True
        window.hide()
        return False

    window.events.closing += on_closing

    def show_window(*_):
        window.show()
        try:
            window.restore()  # если было свёрнуто
        except Exception:
            pass

    def run_in_site(js_call: str, fallback: str):
        """Вызывает функцию сайта (window.sbApp.*) — так пауза/помодоро работают одинаково и на сайте, и тут.
        evaluate_js не ждёт промисы, поэтому результат кладём в window.__sbLast и читаем чуть позже."""
        def job():
            try:
                window.evaluate_js(
                    "window.__sbLast = null;"
                    f"window.sbApp ? window.sbApp.{js_call}.then(r => window.__sbLast = r)"
                    " : (window.__sbLast = 'Окно ещё загружается, попробуй через пару секунд'); 0")
                result = None
                for _ in range(20):  # ждём до 4 секунд
                    time.sleep(0.2)
                    result = window.evaluate_js("window.__sbLast")
                    if result:
                        break
                agent.notices.send("StudyBalance", result if isinstance(result, str) else fallback)
            except Exception as e:
                log.warning("не получилось вызвать сайт: %s", e)
                agent.notices.send("StudyBalance", "Окно ещё не загрузилось, попробуй через пару секунд.")
            agent.last_pull = 0  # сразу забрать изменения с сервера
        threading.Thread(target=job, daemon=True).start()

    def toggle_mute(*_):
        n = agent.notices
        n.mute_until = 0 if now_ms() < n.mute_until else now_ms() + 3600_000

    def on_quit(icon, _item):
        quitting.set()
        agent.stop_event.set()
        icon.stop()
        window.destroy()

    menu = Menu(
        Item(lambda _: agent.status_text(), None, enabled=False),
        Item(lambda _: agent.current_text(), None, enabled=False),
        Menu.SEPARATOR,
        Item("Открыть StudyBalance", show_window, default=True),
        Item("Пауза / продолжить учёбу", lambda *_: run_in_site("togglePause()", "Готово")),
        Item("Начать помодоро", lambda *_: run_in_site("startPomodoro()", "Помодоро запущен")),
        Item("Остановить всё", lambda *_: run_in_site("stopAll()", "Всё остановлено")),
        Menu.SEPARATOR,
        Item("Не беспокоить 1 час", toggle_mute, checked=lambda _: now_ms() < agent.notices.mute_until),
        Item("Показать пример уведомления", lambda *_: agent.notices.send(*agent.notices.phrase("care"), "care", force=True)),
        Menu.SEPARATOR,
        Item("Открыть сайт в браузере", lambda *_: webbrowser.open(site_url)),
        Item("Запускать вместе с Windows", lambda *_: set_autostart(not autostart_enabled()),
             checked=lambda _: autostart_enabled()),
        Item("Открыть папку программы", lambda *_: os.startfile(HERE)),
        Menu.SEPARATOR,
        Item("Выход", on_quit),
    )
    icon = pystray.Icon("StudyBalance", draw_icon(64, "idle"), "StudyBalance", menu)
    agent.icon = icon

    def setup(ic):
        ic.visible = True
        threading.Thread(target=agent.run_loop, daemon=True).start()

    # Значок в трее крутится в своём потоке, а главный поток отдаём окну (pywebview этого требует)
    icon.run_detached(setup=setup)
    webview.start(private_mode=False, storage_path=str(HERE / "webdata"))

    # окно закрыто через «Выход» — дожидаемся, пока агент закроет сессию и отправит данные
    quitting.set()
    agent.stop_event.set()
    icon.stop()
    time.sleep(2)


def single_instance() -> bool:
    """Не даём запустить программу дважды (иначе игра засчитается два раза)."""
    import ctypes
    global _mutex  # держим ссылку, пока программа жива
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _mutex = kernel32.CreateMutexW(None, False, "StudyBalanceAgentMutex")
    return ctypes.get_last_error() != 183  # 183 = ERROR_ALREADY_EXISTS


if __name__ == "__main__":
    main()
