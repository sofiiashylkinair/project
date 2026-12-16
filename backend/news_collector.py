"""Автозбір новин: RSS-стрічки -> фільтр за ключовими словами -> ШІ-парсер -> база даних.

Ручний запуск (з папки backend, venv активований):   python news_collector.py
Автоматично: у backend/.env постав AUTO_COLLECT=1, тоді main.py запускатиме збір сам кожні 30 хв.

Як це працює:
  1. Читаємо RSS кожного видання зі списку FEEDS.
  2. Залишаємо тільки новини, де є «злочинні» слова (KEYWORDS), щоб не витрачати ліміт ШІ на все підряд.
  3. Пропускаємо вже оброблені посилання (таблиця news_seen).
  4. ШІ (ai_parser.py) вирішує: це злочин у Львові? Який тип? Яка адреса? Далі адреса -> координати.
  5. Запис у таблицю incidents. Карта бере дані з /incidents, тож подія з'являється сама.
"""
import html
import re
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser

from ai_parser import parse_news_text
from db import get_conn, init_db, insert_incident, is_duplicate

UA = "SafeZoneStudentProject/1.0 (навчальний проєкт)"

# (назва видання, адреса RSS).
# dailylviv.com/rss підтверджено на сайті видання. Інші адреси ПЕРЕВІР у браузері: відкрий і подивись,
# чи з'явився XML зі списком новин. Якщо ні: знайди значок RSS внизу сайту й встав його адресу.
FEEDS = [
    ("DailyLviv", "https://dailylviv.com/rss"),
    # ("LVIV.MEDIA", "https://lviv.media/feed/"),
    # ("Твоє місто", "https://tvoemisto.tv/rss/"),
    # ("ZAXID.NET", "https://zaxid.net/rss/"),
]

# корені слів, щоб ловити різні відмінки: "пограбували", "пограбування", "пограбовано"
KEYWORDS = [
    "крад", "вкрав", "викрав", "пограбув", "пограбуван", "грабіж", "грабіжн", "розбій", "розбійн",
    "напад", "напав", "побит", "побив", "вбив", "вбивств", "ножем", "ножов", "зґвалт", "стрілян",
    "стріляв", "погрожув", "кишеньков", "шахрай", "затрим",
]

MAX_AI_CALLS_PER_RUN = 12      # захист ліміту безкоштовного тарифу
PAUSE_BETWEEN_CALLS = 5        # секунд: ліміт запитів на хвилину + правило Nominatim (1 запит/сек)


def has_keywords(text):
    t = text.lower()
    return any(k in t for k in KEYWORDS)


def _strip_html(s):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html.unescape(s or ""))).strip()


def _child(node, name):
    for ch in node:
        if ch.tag.split("}")[-1] == name:
            return ch
    return None


def _first(node, *names):
    """Перший знайдений дочірній тег з переліку. (Не можна писати `a or b`: порожній XML-елемент вважається False.)"""
    for name in names:
        ch = _child(node, name)
        if ch is not None:
            return ch
    return None


def _parse_date(value):
    if not value:
        return date.today().isoformat()
    try:
        return parsedate_to_datetime(value).astimezone(timezone.utc).date().isoformat()   # RSS
    except (TypeError, ValueError):
        pass
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).date().isoformat()    # Atom
    except ValueError:
        return date.today().isoformat()


def read_feed(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=20) as r:
        root = ET.fromstring(r.read())
    items = []
    for node in root.iter():
        if node.tag.split("}")[-1] not in ("item", "entry"):
            continue
        title = _child(node, "title")
        link = _child(node, "link")
        link_url = None
        if link is not None:
            link_url = (link.text or "").strip() or link.attrib.get("href")
        body = _first(node, "description", "summary", "content")
        when = _first(node, "pubDate", "published", "updated")
        if title is None or not link_url:
            continue
        items.append({
            "title": _strip_html(title.text),
            "link": link_url,
            "summary": _strip_html(body.text if body is not None else ""),
            "date": _parse_date(when.text if when is not None else None),
        })
    return items


class _Paragraphs(HTMLParser):
    """Збирає текст з тегів <p>: це і є основний текст більшості новинних сайтів."""

    def __init__(self):
        super().__init__()
        self.in_p = False
        self.skip = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.skip += 1
        if tag == "p":
            self.in_p = True

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.skip:
            self.skip -= 1
        if tag == "p":
            self.in_p = False

    def handle_data(self, data):
        if self.in_p and not self.skip and data.strip():
            self.parts.append(data.strip())


def fetch_article_text(url):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=20) as r:
            page = r.read(600_000).decode("utf-8", errors="ignore")
        p = _Paragraphs()
        p.feed(page)
        return " ".join(p.parts)[:3000]
    except Exception:
        return ""


def run_once():
    """Один прохід збирача. Повертає статистику (її бачить і /collect)."""
    init_db()
    stats = {"feeds_ok": 0, "news_checked": 0, "sent_to_ai": 0, "saved": 0, "skipped": 0, "errors": 0}
    with get_conn() as conn:
        for name, feed_url in FEEDS:
            try:
                items = read_feed(feed_url)
            except Exception as e:
                print(f"[{name}] RSS недоступний: {e}")
                stats["errors"] += 1
                continue
            stats["feeds_ok"] += 1

            for it in items:
                stats["news_checked"] += 1
                if stats["sent_to_ai"] >= MAX_AI_CALLS_PER_RUN:
                    return stats
                if conn.execute("SELECT 1 FROM news_seen WHERE url = ?", (it["link"],)).fetchone():
                    continue
                if not has_keywords(it["title"] + " " + it["summary"]):
                    continue

                full = fetch_article_text(it["link"])
                text = f'{it["title"]}\n{it["summary"]}\n{full}'[:4000]
                stats["sent_to_ai"] += 1
                try:
                    data = parse_news_text(text, url=it["link"], source_name=name, published=it["date"])
                except Exception as e:
                    print(f"[{name}] помилка ШІ: {e}")
                    stats["errors"] += 1
                    if "GEMINI_API_KEY" in str(e):
                        return stats
                    time.sleep(PAUSE_BETWEEN_CALLS)
                    continue

                conn.execute("INSERT OR IGNORE INTO news_seen (url, seen_at) VALUES (?, ?)",
                             (it["link"], datetime.now().isoformat(timespec="seconds")))
                if not data or is_duplicate(conn, data):
                    stats["skipped"] += 1
                else:
                    insert_incident(conn, data)
                    stats["saved"] += 1
                    print(f'[{name}] + {data["description"]}  ->  {it["link"]}')
                conn.commit()
                time.sleep(PAUSE_BETWEEN_CALLS)
    return stats


if __name__ == "__main__":
    try:
        from dotenv import load_dotenv
        load_dotenv()
    except ImportError:
        pass
    print(run_once())
