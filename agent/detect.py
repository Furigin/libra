"""Что сейчас на экране: активное окно, его процесс и время бездействия.

Считаем только АКТИВНОЕ окно (то, что на переднем плане). Свёрнутая игра
или YouTube в фоновой вкладке не считаются. Если YouTube открыт на втором
мониторе, а активно другое окно, он тоже не посчитается: это ограничение
такого подхода.
"""
import ctypes
import ctypes.wintypes as wt
import re
from dataclasses import dataclass

import psutil

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32


@dataclass
class Window:
    title: str
    process: str   # имя exe в нижнем регистре, например "javaw.exe"
    exe: str       # полный путь к exe (может быть "", если нет доступа)
    pid: int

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


@dataclass
class Activity:
    label: str  # что показывать: «Minecraft», «YouTube», папка игры Steam
    type: str   # game (нужен ввод, иначе AFK) или video (можно смотреть без ввода)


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
        exe = p.exe()
    except (psutil.Error, OSError):
        pass
    return Window(title=buf.value, process=name, exe=exe, pid=pid.value)


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [("cbSize", wt.UINT), ("dwTime", wt.DWORD)]


def idle_seconds() -> float:
    """Сколько секунд не трогали мышь и клавиатуру."""
    info = _LASTINPUTINFO()
    info.cbSize = ctypes.sizeof(info)
    if not user32.GetLastInputInfo(ctypes.byref(info)):
        return 0.0
    millis = (kernel32.GetTickCount() - info.dwTime) & 0xFFFFFFFF
    return millis / 1000.0


def match(win: Window | None, cfg: dict) -> Activity | None:
    """Подходит ли окно под одно из правил из config.json."""
    if win is None:
        return None
    for rule in cfg.get("rules", []):
        procs = rule.get("process", [])
        if procs == "@browsers":  # ссылка на общий список браузеров из конфига
            procs = cfg.get("browsers", [])
        procs = [p.lower() for p in procs]
        if procs and win.process not in procs:
            continue
        pattern = rule.get("title")
        if pattern and not re.search(pattern, win.title, re.IGNORECASE):
            continue
        if any(x.lower() in win.cmdline for x in rule.get("exclude_cmdline", [])):
            continue
        return Activity(label=rule["label"], type=rule.get("type", "game"))

    # Любая игра из Steam: exe лежит в ...\steamapps\common\<Игра>\...
    if cfg.get("steam_auto", True) and win.exe:
        low = win.exe.lower()
        marker = "\\steamapps\\common\\"
        if marker in low:
            folder = win.exe[low.index(marker) + len(marker):].split("\\")[0]
            excluded = [x.lower() for x in cfg.get("steam_exclude", [])]
            if folder.lower() not in excluded:
                return Activity(label=folder, type="game")
    return None


if __name__ == "__main__":
    # Проверка: python detect.py — раз в 2 секунды печатает, что видит
    import json
    import time
    from pathlib import Path

    cfg = json.loads((Path(__file__).parent / "config.json").read_text(encoding="utf-8"))
    while True:
        w = foreground_window()
        a = match(w, cfg)
        print(f"[{time.strftime('%H:%M:%S')}] idle={idle_seconds():.0f}s  "
              f"{w.process if w else '-'} | {w.title[:60] if w else '-'}  =>  {a}")
        time.sleep(2)
