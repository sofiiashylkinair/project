"""Вивантажує всі події з бази (database.db) у backend/incidents.json.

Навіщо: сайт на GitHub Pages не має сервера й бази, він читає лише цей файл.
Запуск (з папки backend):   python export_json.py
Потім:  git add backend/incidents.json  ->  git commit  ->  git push
"""
import json

from db import BASE_DIR, get_conn, init_db

init_db()
with get_conn() as conn:
    rows = [dict(r) for r in conn.execute("SELECT * FROM incidents ORDER BY id")]

path = BASE_DIR / "incidents.json"
path.write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
print(f"Збережено {len(rows)} подій -> {path.name}")