"""Что сейчас на экране: активное окно, программа, адрес сайта в браузере, бездействие.

Считается только АКТИВНОЕ окно (то, что на переднем плане).
Порядок, в котором решаем, что это (первое совпадение побеждает):
  1. твой выбор из окна программы (my_rules.json);
  2. сайты из config.json → sites (по адресу, а не по заголовку);
  3. игры по имени exe (games) и правила по заголовку (rules);
  4. папки с играми (Steam, Epic, Riot, ...);
  5. список игр, который ведёт сама Windows (Game Bar);
  6. программа в настоящем полноэкранном 3D-режиме.
Не подошло ничего — Activity нет, а сайт/программа попадает в «незнакомые».
"""
import ctypes
import ctypes.wintypes as wt
import re
import time
import winreg
from dataclasses import dataclass

import psutil

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

PLAY_TYPES = ("game", "video", "social")  # всё это тратит баланс; study — пополняет


@dataclass
class Window:
    title: str
    process: str          # имя exe в нижнем регистре, например "javaw.exe"
    exe: str              # полный путь к exe (может быть "", если нет доступа)
    pid: int
    hwnd: int = 0
    url: str = ""         # для браузера: адрес без https:// и www., например "slovake.eu/ru/learning"

    _cmdline: str | None = None

    @property
    def cmdline(self) -> str:
        """Командная строка процесса (читаем только если правило попросило)."""
        if self._cmdline is None:
            try:
                self._cmdline = " ".join(psutil.Process(self.pid).cmdline()).lower()
            except (psutil.Error, OSError):
                self._cmdline = ""
        return self._cmdline

    @property
    def domain(self) -> str:
        return self.url.split("/")[0]


@dataclass
class Activity:
    label: str  # что показывать: «Minecraft», «YouTube», папка игры Steam
    type: str   # game / video / social / study


# ---------- активное окно ----------
def foreground_window() -> Window | None:
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return None
    length = user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    pid = wt.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    name, exe = "", ""
    try:
        p = psutil.Process(pid.value)
        name = p.name().lower()
        exe = p.exe()  # у игр с античитом может не отдаться — тогда узнаём по имени
    except (psutil.Error, OSError):
        pass
    return Window(title=buf.value, process=name, exe=exe, pid=pid.value, hwnd=hwnd)


# ---------- адрес сайта ----------
def clean_url(text: str) -> str:
    """«https://www.youtube.com/watch?v=1» → «youtube.com/watch». Не адрес → пустая строка."""
    text = (text or "").strip().lower()
    if " " in text or re.match(r"^(?!https?:)[a-z-]+:", text):  # поисковый запрос или brave://, about:
        return ""
    text = re.sub(r"^https?://", "", text)
    text = re.split(r"[?#]", text)[0].rstrip("/")
    text = re.sub(r"^(www|m)\.", "", text)
    return text if "." in text.split("/")[0] else ""


class UrlReader:
    """Читает адресную строку браузера через UI Automation (так же, как программы для незрячих).
    Работать должен в одном потоке, внутри uiautomation.UIAutomationInitializerInThread()."""

    def __init__(self):
        self.edits = {}    # hwnd -> найденная адресная строка
        self.retry = {}    # hwnd -> когда пробовать искать снова (если не нашли)
        self.last = {}     # hwnd -> (заголовок, адрес): выручает в полноэкранном видео, где строки нет

    def read(self, win: Window) -> str:
        url = ""
        try:
            url = self._read(win)
        except Exception:  # окно закрылось, браузер перерисовался — найдём строку заново
            self.edits.pop(win.hwnd, None)
        if url:
            self.last[win.hwnd] = (win.title, url)
            return url
        title, last_url = self.last.get(win.hwnd, ("", ""))
        return last_url if title == win.title else ""

    def _read(self, win: Window) -> str:
        import uiautomation as ua
        edit = self.edits.get(win.hwnd)
        if edit is None:
            if time.time() < self.retry.get(win.hwnd, 0):
                return ""
            edit = ua.ControlFromHandle(win.hwnd).EditControl(searchDepth=14)
            if not edit.Exists(0.4, 0.2):
                self.retry[win.hwnd] = time.time() + 15
                return ""
            self.edits[win.hwnd] = edit
        if edit.HasKeyboardFocus:  # в строке сейчас печатают — там ещё не адрес
            return ""
        return clean_url(edit.GetValuePattern().Value)


def match_site(url: str, table: dict) -> str | None:
    """Ищет в таблице {адрес: название} самое точное совпадение: поддомены и пути тоже считаются.
    «ege.sdamgia.ru/test» подходит под «sdamgia.ru», а «vk.com/video» точнее, чем «vk.com»."""
    host, _, path = url.partition("/")
    best = None
    for key in table:
        k_host, _, k_path = key.partition("/")
        if (host == k_host or host.endswith("." + k_host)) and (path + "/").startswith(k_path and k_path + "/"):
            if best is None or len(key) > len(best):
                best = key
    return best


# ---------- бездействие ----------
class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [("cbSize", wt.UINT), ("dwTime", wt.DWORD)]


class _XINPUT_STATE(ctypes.Structure):
    _fields_ = [("dwPacketNumber", wt.DWORD), ("Gamepad", ctypes.c_byte * 12)]


try:
    _xinput = ctypes.windll.xinput1_4
except OSError:
    _xinput = None
_pad_packets = {}
_pad_last = 0.0


def _gamepad_idle() -> float:
    """Секунды с последнего нажатия на геймпаде: Windows не считает его «мышью и клавиатурой»."""
    global _pad_last
    if _xinput:
        for i in range(4):
            st = _XINPUT_STATE()
            if _xinput.XInputGetState(i, ctypes.byref(st)) == 0:
                if _pad_packets.get(i, st.dwPacketNumber) != st.dwPacketNumber:
                    _pad_last = time.time()
                _pad_packets[i] = st.dwPacketNumber
    return time.time() - _pad_last


def idle_seconds() -> float:
    """Сколько секунд не трогали мышь, клавиатуру и геймпад."""
    info = _LASTINPUTINFO()
    info.cbSize = ctypes.sizeof(info)
    if not user32.GetLastInputInfo(ctypes.byref(info)):
        return 0.0
    millis = (kernel32.GetTickCount() - info.dwTime) & 0xFFFFFFFF
    return min(millis / 1000.0, _gamepad_idle())


# ---------- что Windows сама считает игрой ----------
_win_games = (0.0, frozenset())


def windows_games() -> frozenset:
    """Пути exe, которые Game Bar опознал как игры. Перечитываем раз в 5 минут."""
    global _win_games
    if time.time() - _win_games[0] < 300:
        return _win_games[1]
    found = set()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"System\GameConfigStore\Children") as root:
            for i in range(winreg.QueryInfoKey(root)[0]):
                try:
                    with winreg.OpenKey(root, winreg.EnumKey(root, i)) as k:
                        found.add(winreg.QueryValueEx(k, "MatchedExeFullPath")[0].lower())
                except OSError:
                    pass
    except OSError:
        pass
    _win_games = (time.time(), frozenset(found))
    return _win_games[1]


def exclusive_fullscreen() -> bool:
    """Идёт ли программа в настоящем полноэкранном 3D-режиме (QUNS_RUNNING_D3D_FULL_SCREEN = 3)."""
    state = ctypes.c_int()
    return ctypes.windll.shell32.SHQueryUserNotificationState(ctypes.byref(state)) == 0 and state.value == 3


# ---------- решаем, что это ----------
def unknown_key(win: Window, cfg: dict) -> str | None:
    """Ключ для списка «незнакомых»: site:пример.рф или app:game.exe. None — спрашивать не о чем."""
    if win.process in cfg.get("browsers", []):
        # приватные окна не запоминаем
        if not win.domain or re.search(r"инкогнито|incognito|inprivate|приватн|private", win.title, re.I):
            return None
        return None if match_site(win.url, dict.fromkeys(cfg["sites"].get("ignore", []))) else f"site:{win.domain}"
    if not win.process or win.process in cfg.get("apps_ignore", []) or win.exe.lower().startswith("c:\\windows\\"):
        return None
    return f"app:{win.process}"


def match(win: Window | None, cfg: dict, my_rules: dict | None = None) -> Activity | None:
    if win is None:
        return None
    browser = win.process in cfg.get("browsers", [])

    # 1. твой выбор
    key = f"site:{win.domain}" if browser else f"app:{win.process}"
    mine = (my_rules or {}).get(key)
    if mine:
        return None if mine["type"] == "ignore" else Activity(mine["label"], mine["type"])

    # 2. сайты: берём самое точное совпадение среди всех категорий
    if browser and win.url:
        best = None
        for kind, table in cfg.get("sites", {}).items():
            hit = match_site(win.url, table if isinstance(table, dict) else dict.fromkeys(table))
            if hit and (best is None or len(hit) > len(best[0])):
                best = (hit, kind, table)
        if best:
            hit, kind, table = best
            return None if kind == "ignore" else Activity(table[hit], kind)
        return None  # адрес известен, но сайт незнакомый — по заголовку не гадаем

    # 3. игры по exe и правила по заголовку
    if win.process in cfg.get("apps_ignore", []):
        return None
    if win.process in cfg.get("games", {}):
        return Activity(cfg["games"][win.process], "game")
    for rule in cfg.get("rules", []):
        procs = cfg.get("browsers", []) if rule.get("process") == "@browsers" else rule.get("process", [])
        if procs and win.process not in procs:
            continue
        if rule.get("title") and not re.search(rule["title"], win.title, re.IGNORECASE):
            continue
        if rule.get("cmdline") and not re.search(rule["cmdline"], win.cmdline, re.IGNORECASE):
            continue
        if any(x.lower() in win.cmdline for x in rule.get("exclude_cmdline", [])):
            continue
        return Activity(label=rule["label"], type=rule.get("type", "game"))
    if browser:
        return None

    # 4. папки с играми: название игры = папка внутри
    low = win.exe.lower()
    for marker in cfg.get("game_dirs", []):
        if marker in low:
            folder = win.exe[low.index(marker) + len(marker):].split("\\")[0]
            if folder.lower() not in cfg.get("game_dirs_exclude", []):
                return Activity(label=re.sub(r"\.exe$", "", folder, flags=re.I), type="game")
            return None

    # 5–6. подсказки самой Windows (java не берём: под ней и Gradle, и тест модов)
    if win.process not in ("java.exe", "javaw.exe") and (low in windows_games() or exclusive_fullscreen()):
        return Activity(label=win.title.strip()[:40] or win.process.removesuffix(".exe"), type="game")
    return None


if __name__ == "__main__":
    # Проверка: python detect.py — раз в 2 секунды печатает, что видит
    import json
    from pathlib import Path

    import uiautomation

    here = Path(__file__).parent
    cfg = json.loads((here / "config.json").read_text(encoding="utf-8"))
    mine_file = here / "my_rules.json"
    mine = json.loads(mine_file.read_text(encoding="utf-8")) if mine_file.exists() else {}
    urls = UrlReader()
    with uiautomation.UIAutomationInitializerInThread():
        while True:
            w = foreground_window()
            if w and w.process in cfg["browsers"]:
                w.url = urls.read(w)
            print(f"[{time.strftime('%H:%M:%S')}] idle={idle_seconds():.0f}s  "
                  f"{w.process if w else '-'} | {(w.url or w.title)[:60] if w else '-'}  =>  {match(w, cfg, mine)}", flush=True)
            time.sleep(2)
