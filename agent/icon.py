"""Иконка StudyBalance, нарисованная кодом (Pillow).

Используется для значка в трее. Если запустить файл напрямую —
перегенерирует PNG-иконки сайта: python icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

BG = (15, 17, 21)
TRACK = (30, 34, 43)
STUDY = (52, 211, 153)
PLAY = (251, 113, 133)
IDLE = (139, 147, 163)


def _arc(draw, box, start_frac, len_frac, color, width, center, radius):
    """Дуга кольца с круглыми концами. Доли — от полного круга, 0 = верх."""
    import math
    start = -90 + start_frac * 360
    end = start + len_frac * 360
    draw.arc(box, start, end, fill=color, width=width)
    for ang in (start, end):  # круглые концы
        a = math.radians(ang)
        x = center + (radius - width / 2) * math.cos(a)
        y = center + (radius - width / 2) * math.sin(a)
        r = width / 2
        draw.ellipse((x - r, y - r, x + r, y + r), fill=color)


def draw_icon(size=64, mode="logo"):
    """mode: logo — как на сайте; study / play / idle — цвет кольца для трея."""
    s = 4  # рисуем крупнее и уменьшаем — так края гладкие
    big = size * s
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, big - 1, big - 1), radius=int(big * 0.22), fill=BG)

    radius = big * 0.35
    width = int(big * 0.13)
    c = big / 2
    box = (c - radius, c - radius, c + radius, c + radius)
    d.ellipse(box, outline=TRACK, width=width)
    if mode == "logo":
        _arc(d, box, 0.0, 0.62, STUDY, width, c, radius)
        _arc(d, box, 0.70, 0.22, PLAY, width, c, radius)
    else:
        color = {"study": STUDY, "play": PLAY}.get(mode, IDLE)
        _arc(d, box, 0.0, 0.999, color, width, c, radius)
    return img.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    out = Path(__file__).resolve().parent.parent / "docs" / "icons"
    out.mkdir(parents=True, exist_ok=True)
    for px in (192, 512):
        draw_icon(px).save(out / f"icon-{px}.png")
    print("Иконки сохранены в", out)
