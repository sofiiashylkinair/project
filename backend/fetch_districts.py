"""Завантажує межі 6 районів Львова з OpenStreetMap (Overpass) у backend/districts.json.

Запуск (з папки backend):   python fetch_districts.py
Робити це потрібно один раз: файл комітиться в репозиторій, і сайт (в тому числі на GitHub Pages)
більше не залежить від Overpass під час показу. Без цього файлу сайт сам завантажить межі
з Overpass і збереже в браузері, просто перший запуск буде повільніший.
"""
import json
import urllib.parse
import urllib.request
from pathlib import Path

NAMES = "Галицький|Залізничний|Личаківський|Сихівський|Франківський|Шевченківський"
QUERY = (
    '[out:json][timeout:60];'
    f'relation["boundary"="administrative"]["name"~"^({NAMES}) район"](49.70,23.80,49.95,24.25);'
    'out geom;'
)

req = urllib.request.Request(
    "https://overpass-api.de/api/interpreter",
    data=urllib.parse.urlencode({"data": QUERY}).encode(),
    headers={"User-Agent": "SafeZone-student-project/1.0"},
)
with urllib.request.urlopen(req, timeout=90) as r:
    data = json.load(r)

found = sorted({e["tags"].get("name", "?") for e in data.get("elements", []) if e.get("tags")})
path = Path(__file__).parent / "districts.json"
path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
print(f"Збережено {path.name}: знайдено {len(found)} районів")
for n in found:
    print("  ", n)
if len(found) < 6:
    print("Увага: знайдено менше 6 районів. Напиши мені, що вивелося, я підкажу, як виправити запит.")
