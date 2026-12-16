"""SafeZone backend: FastAPI + SQLite.
Запуск (з папки backend, з активним venv):  uvicorn main:app --reload      або просто:  python main.py
Документація API:  http://127.0.0.1:8000/docs
"""
import asyncio
import math
import os
from datetime import datetime, timedelta
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

try:  # ключі й налаштування з файлу backend/.env (його немає в git)
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env", override=True)
except ImportError:
    pass

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

import news_collector
from ai_parser import parse_news_text
from db import get_conn, init_db, insert_incident, is_duplicate

WEIGHTS = {"violent": 3, "robbery": 2, "burglary": 2, "theft": 1}
CATEGORIES = {"tourist", "real_estate"}
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN")  # якщо задано, /parse-news і /collect вимагають заголовок X-Admin-Token


def require_admin(token: Optional[str]):
    """Ендпоінти, що витрачають ліміт ШІ, не мають бути відкритими для всього інтернету."""
    if ADMIN_TOKEN and token != ADMIN_TOKEN:
        raise HTTPException(401, "Потрібен X-Admin-Token")


async def auto_collect():
    """Фоновий збір новин кожні COLLECT_EVERY_MIN хвилин (вмикається змінною AUTO_COLLECT=1)."""
    minutes = int(os.getenv("COLLECT_EVERY_MIN", "30"))
    while True:
        try:
            stats = await asyncio.to_thread(news_collector.run_once)
            print("[збирач новин]", stats)
        except Exception as e:
            print("[збирач новин] помилка:", e)
        await asyncio.sleep(minutes * 60)


@asynccontextmanager
async def lifespan(app):
    init_db()
    task = asyncio.create_task(auto_collect()) if os.getenv("AUTO_COLLECT") == "1" else None
    yield
    if task:
        task.cancel()


app = FastAPI(title="SafeZone API", lifespan=lifespan)

# CORS: дозволяє фронтенду з іншого комп'ютера/порту забирати дані через fetch
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def haversine_m(lat1, lon1, lat2, lon2):
    r = 6371000
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


@app.get("/")
def root():
    return {"status": "ok", "docs": "/docs", "incidents": "/incidents"}


@app.get("/incidents")
def list_incidents(
    category: Optional[str] = None,
    crime_type: Optional[str] = None,
    time_of_day: Optional[str] = None,
):
    query, params = "SELECT * FROM incidents WHERE 1=1", []
    if category:
        query += " AND category = ?"
        params.append(category)
    if crime_type:
        query += " AND crime_type = ?"
        params.append(crime_type)
    if time_of_day:
        query += " AND (time_of_day = ? OR time_of_day IS NULL)"
        params.append(time_of_day)
    with get_conn() as conn:
        return [dict(r) for r in conn.execute(query, params).fetchall()]


@app.get("/risk")
def risk(
    lat: float,
    lon: float,
    radius_m: int = 500,
    category: Optional[str] = None,
    time_of_day: Optional[str] = None,
    period: Optional[str] = None,
):
    """Рівень ризику навколо точки: для сторінки вулиці та перевірки адреси."""
    if category == "walk":
        items = list_incidents()
        items = [i for i in items if i.get("crime_type") in {"violent", "robbery", "theft", "accident"}]
    else:
        items = list_incidents(category=category)
    if time_of_day:
        items = [i for i in items if i.get("time_of_day") in (None, time_of_day)]

    now = datetime.now()
    if period in {"1y", "3y", "year"}:
        period_items = []
        for item in items:
            date_text = item.get("date")
            if not date_text:
                continue
            try:
                item_date = datetime.strptime(str(date_text)[:10], "%Y-%m-%d")
            except ValueError:
                continue
            if period == "1y" and item_date >= now - timedelta(days=365):
                period_items.append(item)
            elif period == "3y" and item_date >= now - timedelta(days=365 * 3):
                period_items.append(item)
            elif period == "year" and item_date.year == now.year:
                period_items.append(item)
        items = period_items

    near = [i for i in items if haversine_m(lat, lon, i["latitude"], i["longitude"]) <= radius_m]
    score = sum(WEIGHTS.get(i["crime_type"], 1) for i in near)
    by_type = {}
    by_time = {"morning": 0, "day": 0, "evening": 0, "night": 0}
    unknown_time = 0
    for i in near:
        by_type[i["crime_type"]] = by_type.get(i["crime_type"], 0) + 1
        time_key = i.get("time_of_day")
        if time_key in by_time:
            by_time[time_key] += WEIGHTS.get(i["crime_type"], 1)
        else:
            unknown_time += 1
    level = "low" if score <= 2 else "moderate" if score <= 6 else "high"
    return {
        "level": level,
        "score": score,
        "count": len(near),
        "by_type": by_type,
        "by_time": by_time,
        "unknown_time": unknown_time,
        "radius_m": radius_m,
    }


class IncidentIn(BaseModel):
    latitude: float
    longitude: float
    category: str
    crime_type: str = "theft"
    description: str
    date: Optional[str] = None
    time_of_day: Optional[str] = None


@app.post("/incidents", status_code=201)
def add_incident(body: IncidentIn):
    """Повідомлення від користувачів (краудсорсинг)."""
    if body.category not in CATEGORIES:
        raise HTTPException(400, "category має бути tourist або real_estate")
    if body.crime_type not in WEIGHTS:
        raise HTTPException(400, "crime_type: violent, robbery, burglary або theft")
    data = body.model_dump()
    data["source"] = "user"
    data["approx"] = 1
    with get_conn() as conn:
        data["id"] = insert_incident(conn, data)
    return data


class NewsIn(BaseModel):
    text: str
    url: Optional[str] = None          # посилання на новину (з'явиться на карті як джерело)
    source_name: Optional[str] = None  # назва видання
    published: Optional[str] = None    # дата публікації YYYY-MM-DD


@app.post("/parse-news")
def parse_news(body: NewsIn, x_admin_token: Optional[str] = Header(None)):
    """ШІ-парсер: текст новини -> новий інцидент на карті."""
    require_admin(x_admin_token)
    try:
        data = parse_news_text(body.text, url=body.url, source_name=body.source_name, published=body.published)
    except Exception as e:  # немає ключа, мережа, помилка моделі
        raise HTTPException(502, f"Помилка ШІ-парсера: {e}")
    if not data:
        return {"saved": False, "reason": "не злочин у Львові або адресу не знайдено"}
    with get_conn() as conn:
        if is_duplicate(conn, data):
            return {"saved": False, "reason": "така подія вже є в базі"}
        data["id"] = insert_incident(conn, data)
    return {"saved": True, "incident": data}


@app.post("/collect")
async def collect(x_admin_token: Optional[str] = Header(None)):
    """Запустити збір новин зараз (RSS -> ключові слова -> ШІ -> база)."""
    require_admin(x_admin_token)
    return await asyncio.to_thread(news_collector.run_once)


if __name__ == "__main__":  # дозволяє запускати просто: python main.py
    import uvicorn
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)