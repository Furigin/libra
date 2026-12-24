"""Своё всплывающее уведомление поверх игры.

Обычные уведомления Windows в играх прячет режим «Не беспокоить», поэтому рисуем окошко сами.
Запускается отдельным процессом, чтобы не мешать основной программе:
    pythonw popup.py '{"title": "...", "text": "...", "kind": "care", "sound": true}'
Фокус у игры не забирает. Клик по окошку — закрыть.
Поверх «настоящего» полноэкранного режима нарисовать нельзя — там будет слышен только звук.
"""
import ctypes
import json
import sys
import tkinter as tk
import winsound

BG, TEXT, MUTED = "#171a21", "#e8eaef", "#a9b0be"
COLORS = {"play": "#fb7185", "study": "#34d399", "care": "#60a5fa", "night": "#a78bfa", "warn": "#fbbf24"}
SHOW_MS = 9000


def main():
    data = json.loads(sys.argv[1])
    user32 = ctypes.windll.user32
    user32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p] + [ctypes.c_int] * 4 + [ctypes.c_uint]
    ctypes.windll.shcore.SetProcessDpiAwareness(1)  # чёткий текст при масштабе 125–150%

    root = tk.Tk()
    root.attributes("-alpha", 0.0)  # пока раскладываем элементы — окно невидимо
    root.overrideredirect(True)
    root.configure(bg=BG)
    k = root.winfo_fpixels("1i") / 96  # масштаб экрана

    color = COLORS.get(data.get("kind"), COLORS["care"])
    tk.Frame(root, bg=color, width=int(6 * k)).pack(side="left", fill="y")
    body = tk.Frame(root, bg=BG, padx=int(16 * k), pady=int(12 * k))
    body.pack(side="left", fill="both", expand=True)
    wrap = int(320 * k)
    tk.Label(body, text=data["title"], bg=BG, fg=TEXT, font=("Segoe UI Semibold", 12),
             wraplength=wrap, justify="left", anchor="w").pack(fill="x")
    if data.get("text"):
        tk.Label(body, text=data["text"], bg=BG, fg=MUTED, font=("Segoe UI", 10),
                 wraplength=wrap, justify="left", anchor="w").pack(fill="x", pady=(int(4 * k), 0))

    root.update_idletasks()
    w, h = max(root.winfo_reqwidth(), int(280 * k)), root.winfo_reqheight()
    x, y = root.winfo_screenwidth() - w - int(20 * k), int(20 * k)
    root.geometry(f"{w}x{h}+{x}+{y}")
    root.update()

    # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW: не забирать фокус и не появляться в alt-tab
    hwnd = user32.GetParent(root.winfo_id()) or root.winfo_id()
    user32.SetWindowLongW(hwnd, -20, user32.GetWindowLongW(hwnd, -20) | 0x08000000 | 0x00000080)

    def raise_up():
        # Игра на весь экран тоже «поверх всех», поэтому раз в полсекунды поднимаемся над ней.
        # SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_SHOWWINDOW
        user32.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0040)
        root.after(500, raise_up)

    raise_up()

    def fade(value, step, then=None):
        value = min(max(value + step, 0), 0.97)
        root.attributes("-alpha", value)
        if 0 < value < 0.97:
            root.after(15, fade, value, step, then)
        elif then:
            then()

    def close(*_):
        fade(0.97, -0.12, root.destroy)

    root.bind_all("<Button-1>", close)
    root.after(SHOW_MS, close)
    root.after(SHOW_MS + 3000, root.destroy)  # на случай, если плавное закрытие не сработало
    if data.get("sound", True):
        winsound.PlaySound("SystemNotification", winsound.SND_ALIAS | winsound.SND_ASYNC)
    fade(0.0, 0.12)
    root.mainloop()


if __name__ == "__main__":
    main()
