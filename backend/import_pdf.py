"""Імпорт інцидентів з PDF скрам-майстра.

Читає  backend/pdf_rows.json  (54 записи з датою, часом, описом і посиланням на джерело),
знаходить координати вулиць через Nominatim (OpenStreetMap) і створює  backend/incidents_pdf.json.

Запуск (з папки backend, venv активований):   python import_pdf.py
Потрібен інтернет. Займає близько хвилини (правило Nominatim: не частіше 1 запиту/сек).
Результат геокодування кешується в geocode_cache.json, тому повторний запуск швидкий.
"""
import json
import random
import time
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
UA = "SafeZone-student-project/1.0 (sofiafedkevuch@gmail.com)"   # впиши свою пошту

# Якщо вулицю не знайдено: допиши координати вручну, наприклад
# "вул. Миколайчука": (49.8301, 24.0711)
MANUAL = {}

EXPAND = [("вул. ", "вулиця "), ("просп. ", "проспект "), ("пр. ", "проспект "), ("пл. ", "площа ")]


def query(row):
    q = row.get("geoq") or row["street"]
    for short, full in EXPAND:
        if q.startswith(short):
            q = full + q[len(short):]
            break
    return q + ", Львів, Україна"


def geocode(q, cache):
    if q in cache:
        return cache[q]
    params = urllib.parse.urlencode({
        "q": q, "format": "json", "limit": 1, "countrycodes": "ua", "accept-language": "uk",
        "viewbox": "23.85,49.92,24.20,49.75", "bounded": 1,
    })
    req = urllib.request.Request("https://nominatim.openstreetmap.org/search?" + params,
                                 headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.load(r)
    except Exception as e:
        print("  помилка запиту:", e)
        return None
    time.sleep(1.1)
    cache[q] = [float(data[0]["lat"]), float(data[0]["lon"])] if data else None
    return cache[q]


def main():
    rows = json.loads((HERE / "pdf_rows.json").read_text(encoding="utf-8"))
    cache_path = HERE / "geocode_cache.json"
    cache = json.loads(cache_path.read_text(encoding="utf-8")) if cache_path.exists() else {}
    random.seed(7)

    out, missed = [], []
    for row in rows:
        pos = MANUAL.get(row["street"]) or geocode(query(row), cache)
        if not pos:
            missed.append(f'{row["n"]}: {row["street"]}')
            continue
        out.append({
            "crime_type": row["crime_type"],
            "category": "real_estate" if row["indoor"] else "tourist",
            "indoor": row["indoor"],
            "title": row["title"],
            "description": f'{row["title"]}, {row["street"]}',
            "summary": row["summary"],
            # маленьке зміщення, щоб події на одній вулиці не лежали точка в точку
            "latitude": round(pos[0] + random.uniform(-0.0004, 0.0004), 6),
            "longitude": round(pos[1] + random.uniform(-0.0004, 0.0004), 6),
            "time_of_day": row["time_of_day"],
            "time_text": row["time_text"],
            "date": row["date"],
            "date_text": row["date_text"],
            "date_note": row["date_note"],
            "note": row["note"],
            "source_name": row["source_name"],
            "source_url": row["source_url"],
            "approx": True,
        })

    cache_path.write_text(json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8")
    (HERE / "incidents_pdf.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Готово: {len(out)} із {len(rows)} інцидентів -> backend/incidents_pdf.json")
    if missed:
        print("Не знайдено на карті (допиши координати в MANUAL і запусти ще раз):")
        for m in missed:
            print("  ", m)


if __name__ == "__main__":
    main()
