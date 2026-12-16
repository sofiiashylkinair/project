"""Робота з базою даних SQLite (database.db): створення таблиць, додавання колонок, запис подій.

Цей файл імпортують і main.py (API), і news_collector.py (автозбір новин), тому база в них одна й та сама.
"""
import json
import sqlite3
from pathlib import Path

BASE_DIR = Path(__file__).parent
DB_PATH = BASE_DIR / "database.db"
SEED_PATH = BASE_DIR / "incidents.json"

# Колонки, яких не було в першій версії таблиці. Додаються автоматично (ALTER TABLE).
EXTRA_COLUMNS = [
    ("title", "TEXT"),          # коротка назва події: "Крадіжка в трамваї"
    ("summary", "TEXT"),        # нейтральний опис в одне речення
    ("source_name", "TEXT"),    # назва видання
    ("source_url", "TEXT"),     # посилання на новину
    ("time_text", "TEXT"),      # "~21:00", "вранці"
    ("indoor", "INTEGER NOT NULL DEFAULT 0"),  # 1 = подія всередині житла/під'їзду
]


def get_conn():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def insert_incident(conn, d):
    cur = conn.execute(
        """INSERT INTO incidents
           (latitude, longitude, category, crime_type, description, date, time_of_day, source, approx,
            title, summary, source_name, source_url, time_text, indoor)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (d["latitude"], d["longitude"], d["category"], d.get("crime_type", "theft"),
         d["description"], d.get("date"), d.get("time_of_day"),
         d.get("source", "official"), d.get("approx", 0),
         d.get("title"), d.get("summary"), d.get("source_name"), d.get("source_url"),
         d.get("time_text"), 1 if d.get("indoor") else 0),
    )
    return cur.lastrowid


def is_duplicate(conn, d):
    """Та сама подія вже є? Той самий тип і дата та координати в межах ~150 м."""
    if d.get("source_url"):
        if conn.execute("SELECT 1 FROM incidents WHERE source_url = ?", (d["source_url"],)).fetchone():
            return True
    rows = conn.execute(
        "SELECT latitude, longitude FROM incidents WHERE crime_type = ? AND date IS ?",
        (d.get("crime_type"), d.get("date")),
    ).fetchall()
    for r in rows:
        if abs(r["latitude"] - d["latitude"]) < 0.0015 and abs(r["longitude"] - d["longitude"]) < 0.0025:
            return True
    return False


def init_db():
    with get_conn() as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                category TEXT NOT NULL CHECK (category IN ('tourist','real_estate')),
                crime_type TEXT NOT NULL DEFAULT 'theft',
                description TEXT NOT NULL,
                date TEXT,
                time_of_day TEXT,
                source TEXT NOT NULL DEFAULT 'official',
                approx INTEGER NOT NULL DEFAULT 0
            )"""
        )
        # які новини вже оброблено, щоб не витрачати ліміт ШІ на ті самі посилання
        conn.execute("CREATE TABLE IF NOT EXISTS news_seen (url TEXT PRIMARY KEY, seen_at TEXT NOT NULL)")

        existing = {r["name"] for r in conn.execute("PRAGMA table_info(incidents)")}
        for name, col_type in EXTRA_COLUMNS:
            if name not in existing:
                conn.execute(f"ALTER TABLE incidents ADD COLUMN {name} {col_type}")

        count = conn.execute("SELECT COUNT(*) FROM incidents").fetchone()[0]
        if count == 0 and SEED_PATH.exists():
            for item in json.loads(SEED_PATH.read_text(encoding="utf-8")):
                insert_incident(conn, item)