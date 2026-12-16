const screens = document.querySelectorAll('.screen');
const startScreen = 'screen-situation';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- Підказка-повідомлення ----------
const toast = $('toast');
let toastTimer;
function showToast(text, ms = 2000) {
  toast.textContent = text;
  toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('is-visible'), ms);
}

// ---------- Константи ----------
const SITUATIONS = { 'Купівля житла': 'real_estate', 'Туристичний маршрут': 'tourist', 'Прогулянка містом': 'walk' };
const TIMES = { 'Ранок': 'morning', 'День': 'day', 'Вечір': 'evening', 'Ніч': 'night', 'Будь-коли': null };
const TIME_KEYS = [null, 'morning', 'day', 'evening', 'night'];   // положення повзунка -> час доби
const TIME_NAMES = { morning: 'Ранок', day: 'День', evening: 'Вечір', night: 'Ніч' };
const LEVELS = {
  low: ['Низький ризик', 'badge--low', 'low'],
  moderate: ['Помірний ризик', 'badge--medium', 'medium'],
  high: ['Високий ризик', 'badge--high', 'high']
};
const TYPE_NAMES = {
  theft: 'Крадіжки', robbery: 'Грабежі', burglary: 'Квартирні крадіжки', violent: 'Напади й насильство',
  accident: 'ДТП', fire: 'Пожежі й вибухи', drugs: 'Наркотики'
};
const TYPE_WORDS = {
  theft: 'крадіжки', robbery: 'грабежі', burglary: 'квартирні крадіжки', violent: 'напади',
  accident: 'ДТП', fire: 'пожежі й вибухи', drugs: 'наркотики'
};
const LVIV = [49.8397, 24.0297];

// Сервер є лише на комп'ютері розробника; на GitHub Pages беремо дані з файлів
const local = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
const MAP_OPTS = {
  apiUrl: local ? 'http://127.0.0.1:8000' : '',
  fallbackUrl: 'backend/incidents.json',
  extraUrl: 'backend/incidents_pdf.json',      // інциденти з PDF (створює import_pdf.py)
  districtsUrl: 'backend/districts.json'       // межі районів (створює fetch_districts.py, необов'язково)
};

// ---------- Стан ----------
let szMap = null;
let szMapLoading = false;
let previewMap = null;
let lastPoint = null;        // { ll, name, risk }
let selectedPlace = null;
let pendingRoute = false;
let nameToken = 0;
let ignoreMoveUntil = 0;
let moveTimer;
let userInLviv = false;
let routeMode = 'foot';
let routeData = null;
let navOn = false;
let rFrom = null;            // { ll, name }
let rTo = null;
let profileNow = 'real_estate';
let mapTime = null;
let distStats = [];

// ---------- Допоміжне ----------
function currentChoice() {
  const situation = document.querySelector('#screen-situation .option.is-selected strong')?.textContent.trim();
  const time = document.querySelector('#screen-situation .chip.is-selected')?.textContent.trim();
  const profile = SITUATIONS[situation] || 'walk';
  const timeOfDay = profile === 'real_estate' ? null : (TIMES[time] ?? null);
  const period = document.querySelector('#period-chips .chip.is-selected')?.dataset.period || 'all';
  return { situation, time, profile, timeOfDay, period };
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}
const eventsText = (n) => `${n} ${plural(n, 'подія', 'події', 'подій')}`;
function topType(byType) {
  const sorted = Object.entries(byType).sort((a, b) => b[1] - a[1]);
  return sorted.length ? TYPE_WORDS[sorted[0][0]] : null;
}
const fmt = () => SafeZoneMap.fmt;

// ---------- Підказки адрес (Photon на даних OpenStreetMap) ----------
async function photon(q) {
  const url = 'https://photon.komoot.io/api/?limit=6&lat=49.8397&lon=24.0297&bbox=23.85,49.72,24.25,49.95&q=' +
    encodeURIComponent(q);
  const r = await fetch(url);
  if (!r.ok) throw new Error('photon');
  const d = await r.json();
  return (d.features || []).map((f) => {
    const p = f.properties || {};
    const street = p.street ? p.street + (p.housenumber ? ', ' + p.housenumber : '') : '';
    const name = p.name || street;
    if (!name || !f.geometry) return null;
    const sub = [p.name && street ? street : '', p.district || p.locality, p.city].filter(Boolean).join(', ');
    return { name, sub, ll: [f.geometry.coordinates[1], f.geometry.coordinates[0]] };
  }).filter(Boolean);
}
async function nominatim(q) {
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=uk&countrycodes=ua' +
    '&viewbox=23.85,49.95,24.25,49.72&bounded=1&q=' + encodeURIComponent(q);
  const r = await fetch(url);
  const d = await r.json();
  return d.map((x) => ({
    name: x.name || x.display_name.split(',')[0],
    sub: x.display_name.split(',').slice(1, 3).join(',').trim(),
    ll: [parseFloat(x.lat), parseFloat(x.lon)]
  }));
}
async function searchPlaces(q, final) {
  const variants = [q];
  const alt = q.replace(/^\s*жк\s+/i, '').trim();      // «ЖК Назва» шукаємо й без «ЖК»
  if (alt && alt !== q) variants.push(alt);
  const out = [];
  try {
    const res = await Promise.all(variants.map(photon));
    res.flat().forEach((it) => {
      if (!out.some((x) => Math.abs(x.ll[0] - it.ll[0]) < 1e-5 && Math.abs(x.ll[1] - it.ll[1]) < 1e-5)) out.push(it);
    });
  } catch (e) { /* Photon недоступний */ }
  if (!out.length && final) {
    try { out.push(...(await nominatim(q))); } catch (e) { /* ignore */ }
  }
  return out.slice(0, 6);
}

function attachSuggest(input, list, onPick) {
  let timer, token = 0, items = [];
  const close = () => { list.hidden = true; list.innerHTML = ''; };
  function render() {
    list.innerHTML = '';
    if (!items.length) { close(); return; }
    items.forEach((it) => {
      const li = document.createElement('li');
      const b = document.createElement('strong');
      b.textContent = it.name;
      const s = document.createElement('span');
      s.textContent = it.sub;
      li.append(b, s);
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(it); });
      list.append(li);
    });
    list.hidden = false;
  }
  function pick(it) { input.value = it.name; close(); onPick(it); }
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) { items = []; close(); return; }
    timer = setTimeout(async () => {
      const my = ++token;
      const found = await searchPlaces(q, false);
      if (my !== token) return;
      items = found;
      render();
    }, 350);
  });
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { close(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (items.length && !list.hidden) { pick(items[0]); return; }
    const q = input.value.trim();
    if (!q) return;
    const found = await searchPlaces(q, true);
    if (found.length) pick(found[0]); else showToast('Нічого не знайдено. Спробуйте інакше написати адресу');
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
}

// ---------- Картка місця ----------
function showCard(name, risk, ll) {
  const [label, cls] = LEVELS[risk.level];
  const badge = $('popup-badge');
  badge.textContent = label;
  badge.className = 'badge ' + cls;
  const situation = (currentChoice().situation || '').toLowerCase();
  $('popup-for').textContent = situation ? 'для: ' + situation : '';
  $('popup-title').textContent = name;
  const main = topType(risk.byType);
  $('popup-text').textContent = risk.count
    ? `${eventsText(risk.count)} у радіусі ${risk.radius} м${main ? ', переважно ' + main : ''}.`
    : `У радіусі ${risk.radius} м подій у базі немає. База неповна, тож це не гарантія безпеки.`;

  const list = $('popup-list');
  list.innerHTML = '';
  szMap.nearIncidents(ll[0], ll[1], risk.radius, 3).forEach((x) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.dataset.id = x.id;
    b.textContent = `${x.title} · ${fmt().dist(x.distance)}`;
    const s = document.createElement('span');
    s.textContent = x.when;
    if (x.when) b.append(s);
    li.append(b);
    list.append(li);
  });
  setMobilePanelCollapsed($('popup-badge').closest('.popup'), true);
}
$('popup-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && szMap) szMap.focusIncident(Number(b.dataset.id));
});

function onArea(risk, ll, name) {
  hideIncident();
  lastPoint = { ll, name: name || 'Обрана точка', risk };
  selectedPlace = name || null;
  showCard(lastPoint.name, risk, ll);
  if (!name) {
    const token = ++nameToken;
    szMap.streetName(ll).then((street) => {
      if (token !== nameToken || !street) return;
      lastPoint.name = street;
      showCard(street, risk, ll);
    }).catch(() => {});
  }
}

// ---------- Картка події: дата, час, опис, джерело ----------
function showIncident(info) {
  const t = $('ic-type');
  t.textContent = info.label;
  t.style.background = info.color + '33';
  $('ic-title').textContent = info.title;
  $('ic-when').textContent = info.when;
  $('ic-when').parentElement.hidden = !info.when;   // немає дати й часу: рядок «Коли» не показуємо
  $('ic-where').textContent = info.place + (info.district ? ' · ' + info.district + ' район' : '');
  $('ic-text').textContent = info.summary || 'Докладного опису немає.';
  const notes = [info.note, 'Дані зібрано з відкритих джерел: звіряйте їх з оригіналом новини.'].filter(Boolean);
  $('ic-note').textContent = notes.join(' ');
  const a = $('ic-source');
  if (info.source_url) {
    a.href = info.source_url;
    a.textContent = 'Читати джерело: ' + (info.source_name || 'новина') + ' ↗';
    a.hidden = false;
  } else {
    a.hidden = true;
    if (info.source_name) $('ic-note').textContent += ' Джерело: ' + info.source_name + ' (посилання немає).';
  }
  $('incident-card').hidden = false;
  setMobilePanelCollapsed($('incident-card'), true);
  document.querySelector('.map-full').classList.add('has-incident');
}
function hideIncident() {
  $('incident-card').hidden = true;
  document.querySelector('.map-full').classList.remove('has-incident');
}
$('ic-close').addEventListener('click', () => { hideIncident(); if (szMap) szMap.clearSelection(); });

// ---------- Список «Місця поруч» ----------
function renderStreets() {
  if (!szMap) return;
  const box = $('streets');
  const items = szMap.nearby(3);
  box.innerHTML = '';
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Для цієї ситуації й часу подій у базі немає.';
    box.append(p);
    return;
  }
  items.forEach((it) => {
    const b = document.createElement('button');
    b.className = 'street' + (it.place === selectedPlace ? ' is-selected' : '');
    b.dataset.lat = it.lat;
    b.dataset.lon = it.lon;
    b.dataset.place = it.place;
    const s = document.createElement('strong');
    s.textContent = it.place;
    const sp = document.createElement('span');
    sp.textContent = `${LEVELS[it.level][0]} · ${eventsText(it.count)} у базі`;
    b.append(s, sp);
    box.append(b);
  });
}
function selectStreet(place, lat, lon) {
  ignoreMoveUntil = Date.now() + 1500;
  szMap.select(lat, lon, { zoom: 16, name: place });
  selectedPlace = place;
  document.querySelectorAll('#streets .street').forEach((b) => {
    b.classList.toggle('is-selected', b.dataset.place === place);
  });
}
$('streets').addEventListener('click', (event) => {
  const b = event.target.closest('.street');
  if (!b || !szMap) return;
  selectStreet(b.dataset.place, Number(b.dataset.lat), Number(b.dataset.lon));
});
function onMapMove() {
  clearTimeout(moveTimer);
  moveTimer = setTimeout(() => {
    if (Date.now() < ignoreMoveUntil) return;
    renderStreets();
  }, 400);
}

// ---------- Вкладки: місця / райони ----------
function setTab(tab) {
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('is-selected', x.dataset.tab === tab));
  $('tab-places').hidden = tab !== 'places';
  $('tab-districts').hidden = tab !== 'districts';
  if (!szMap) return;
  if (tab === 'districts') renderDistricts(); else szMap.hideDistricts();
}
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) setTab(b.dataset.tab);
});

async function renderDistricts() {
  const box = $('districts');
  box.innerHTML = '<p class="muted">Завантажуємо межі районів…</p>';
  try {
    distStats = await szMap.districts();
  } catch (e) {
    box.innerHTML = '<p class="muted">Не вдалося завантажити межі районів (потрібен інтернет). Спробуйте ще раз пізніше.</p>';
    return;
  }
  szMap.showDistrict(null);
  const sorted = [...distStats].sort((a, b) => b.score - a.score);
  box.innerHTML =
    '<button class="btn btn--outline btn--wide" id="btn-safest">Найбезпечніший район</button>' +
    '<p class="note">Рахуємо події з бази для вашої ситуації. База неповна й не враховує кількість мешканців, тому це орієнтир, а не офіційна статистика.</p>' +
    sorted.map((d) => `
      <button class="district" data-name="${esc(d.name)}">
        <div><strong>${esc(d.name)} район</strong><span>${d.total} подій у базі · ${d.last12} за останні 12 міс.</span></div>
        <span class="badge ${LEVELS[d.level][1]}">${LEVELS[d.level][0]}</span>
      </button>`).join('');
}

function renderDistrictDetail(name) {
  const st = distStats.find((d) => d.name === name);
  if (!st) return;
  const items = szMap.districtIncidents(name);
  const types = Object.entries(st.byType).sort((a, b) => b[1] - a[1]);
  $('districts').innerHTML = `
    <div class="district-head"><button class="icon-btn" data-back="1" aria-label="Назад">←</button><h3>${esc(name)} район</h3></div>
    <p class="district-sum">${st.total} подій у базі, з них ${st.last12} за останні 12 місяців.</p>
    <div class="mini-bars">${types.length
      ? types.map(([t, n]) => `<div><span>${TYPE_NAMES[t] || t}</span><b>${n}</b></div>`).join('')
      : '<span>Подій у базі немає.</span>'}</div>
    ${items.length
      ? '<p class="sidebar__title">Що й коли сталося (натисніть, щоб побачити на карті)</p>' +
        items.map((x) => `<button class="event" data-id="${x.id}">${x.when ? `<b>${esc(x.when)}</b>` : ''}<span>${esc(x.title)} · ${esc(x.place)}</span></button>`).join('')
      : '<p class="muted">У цьому районі за вашими фільтрами подій у базі немає.</p>'}`;
  szMap.showDistrict(name);
}

$('districts').addEventListener('click', (e) => {
  const t = e.target;
  if (t.closest('#btn-safest')) {
    const safest = [...distStats].sort((a, b) => a.score - b.score)[0];
    if (safest) {
      renderDistrictDetail(safest.name);
      showToast(`Найменше подій у базі: ${safest.name} район (це орієнтир, не офіційна статистика)`, 5000);
    }
    return;
  }
  if (t.closest('[data-back]')) { renderDistricts(); return; }
  const d = t.closest('.district');
  if (d) { renderDistrictDetail(d.dataset.name); return; }
  const ev = t.closest('.event');
  if (ev) szMap.focusIncident(Number(ev.dataset.id));
});

// ---------- Пошук (адреса, ЖК, район) ----------
attachSuggest($('search'), $('suggest-search'), (it) => {
  if (!szMap) return;
  szMap.select(it.ll[0], it.ll[1], { zoom: 16, name: it.name });
});

// ---------- Час доби: повзунок ----------
function updateTimeUi() {
  const name = mapTime ? TIME_NAMES[mapTime] : 'Весь день';
  $('timebar-value').textContent = name;
  $('time-range').value = TIME_KEYS.indexOf(mapTime);
  $('tag-time').textContent = profileNow === 'real_estate' ? 'Вся статистика' : (mapTime ? name : 'Будь-коли');
}
$('time-range').addEventListener('input', (e) => {
  if (!szMap) return;
  mapTime = TIME_KEYS[Number(e.target.value)] ?? null;
  szMap.setTimeOfDay(mapTime);
  updateTimeUi();
  renderStreets();
  if (lastPoint) szMap.select(lastPoint.ll[0], lastPoint.ll[1], { name: lastPoint.name });
  if (!$('tab-districts').hidden) renderDistricts();
});

$('period-select').addEventListener('change', (e) => {
  if (!szMap) return;
  szMap.setPeriod(e.target.value);
  renderStreets();
  if (lastPoint) szMap.select(lastPoint.ll[0], lastPoint.ll[1], { name: lastPoint.name });
  if (!$('tab-districts').hidden) renderDistricts();
});

// ---------- Шари карти ----------
$('lay-heat').addEventListener('change', (e) => szMap && szMap.setLayers({ heat: e.target.checked }));
$('lay-points').addEventListener('change', (e) => szMap && szMap.setLayers({ markers: e.target.checked }));
$('lay-safe').addEventListener('change', async (e) => {
  if (!szMap) return;
  if (e.target.checked) showToast('Завантажуємо безпечні місця…', 2500);
  try {
    await szMap.setSafe(e.target.checked);
  } catch (err) {
    e.target.checked = false;
    showToast('Не вдалося завантажити безпечні місця: ' + err.message, 5000);
  }
});

// ---------- Геолокація ----------
function startLocation() {
  szMap.locate().then((ll) => {
    if (!userInLviv) {
      showToast('Ви зараз не у Львові: введіть початок маршруту вручну, а навігацію можна пройти в демо-режимі', 6000);
      return;
    }
    szMap.map.setView(ll, 16);
    ignoreMoveUntil = 0;
    setTimeout(renderStreets, 700);
    showToast('Ваше місцезнаходження визначено');
  }).catch((err) => showToast(err.message, 5000));
}
$('btn-locate').addEventListener('click', () => {
  if (!szMap) return;
  const u = szMap.getUser();
  if (u && userInLviv) {
    szMap.recenter();
    szMap.map.setView(u, Math.max(szMap.map.getZoom(), 16));
  } else startLocation();
});

// ---------- Панелі: none | route | nav ----------
const mapFull = document.querySelector('.map-full');
function isMobileMap() {
  return window.matchMedia('(max-width: 768px)').matches;
}
function setMobilePanelCollapsed(panel, collapsed) {
  if (!panel) return;
  panel.classList.toggle('is-collapsed', isMobileMap() && collapsed);
}
function toggleMobilePanel(panel) {
  if (!isMobileMap()) return;
  panel.classList.toggle('is-collapsed');
}
document.querySelector('.popup')?.addEventListener('click', (event) => {
  if (event.target.closest('.popup__buttons')) return;
  toggleMobilePanel(event.currentTarget);
});
$('incident-card').addEventListener('click', (event) => {
  if (event.target.closest('.incident-card__top')) toggleMobilePanel($('incident-card'));
});
$('route-panel').querySelector('.route-panel__head').addEventListener('click', (event) => {
  if (!event.target.closest('#rp-close')) toggleMobilePanel($('route-panel'));
});

function setUi(name) {
  $('route-panel').hidden = name !== 'route';
  $('nav-top').hidden = name !== 'nav';
  $('nav-bottom').hidden = name !== 'nav';
  mapFull.classList.toggle('has-route', name !== 'none');
  if (name === 'route') setMobilePanelCollapsed($('route-panel'), true);
}

// ---------- Маршрут: звідки / куди ----------
function updateHint() {
  let text = '';
  if (!rFrom) {
    text = 'Введіть, звідки йдете, або натисніть ◎ (моє місце) чи 📍 (вибрати на карті).';
    if (!userInLviv) text += ' Вашу позицію не визначено у Львові, тому початок вводьте вручну.';
  } else if (!rTo) text = 'Тепер вкажіть, куди потрібно дійти.';
  $('rp-hint').textContent = text;
}

function setEnd(which, ll, name, build = true) {
  const val = { ll, name };
  if (which === 'from') rFrom = val; else rTo = val;
  $(which === 'from' ? 'rp-from' : 'rp-to').value = name;
  szMap.setPin(which, ll);
  updateHint();
  if (build) maybeBuild();
}
function maybeBuild() { if (rFrom && rTo) buildRoute(); }

function buildRoute() {
  if (!rFrom || !rTo) { showToast('Вкажіть і початок, і кінець маршруту'); return; }
  $('rp-list').innerHTML = '<p class="muted">Будуємо маршрут…</p>';
  $('rp-actions').hidden = true;
  szMap.route(rFrom.ll, rTo.ll, routeMode).then((res) => {
    if (!res) $('rp-list').innerHTML = '';
  });
}

function openRoutePanel(withTo = true) {
  if (!szMap) return;
  setUi('route');
  if (withTo && lastPoint) setEnd('to', lastPoint.ll, lastPoint.name, false);
  if (!rFrom) {
    const u = szMap.getUser();
    if (u && userInLviv) setEnd('from', u, 'Моє місцезнаходження', false);
  }
  updateHint();
  if (!rFrom) $('rp-from').focus();
  maybeBuild();
}

function closeRoute() {
  if (!szMap) return;
  szMap.clearRoute();
  szMap.cancelPick();
  szMap.setPin('from', null);
  szMap.setPin('to', null);
  rFrom = rTo = null;
  routeData = null;
  $('rp-from').value = '';
  $('rp-to').value = '';
  $('rp-list').innerHTML = '';
  $('rp-threats').innerHTML = '';
  $('rp-actions').hidden = true;
  setUi('none');
}

function pickFor(which) {
  showToast('Клікніть на карті потрібну точку', 4000);
  szMap.pickPoint(async (ll) => {
    let name = null;
    try { name = await szMap.streetName(ll); } catch (e) { /* ignore */ }
    setEnd(which, ll, name || 'Точка на карті');
  });
}

attachSuggest($('rp-from'), $('suggest-from'), (it) => setEnd('from', it.ll, it.name));
attachSuggest($('rp-to'), $('suggest-to'), (it) => setEnd('to', it.ll, it.name));
$('rp-from').addEventListener('input', () => { rFrom = null; if (szMap) szMap.setPin('from', null); });
$('rp-to').addEventListener('input', () => { rTo = null; if (szMap) szMap.setPin('to', null); });
$('rp-from-pick').addEventListener('click', () => pickFor('from'));
$('rp-to-pick').addEventListener('click', () => pickFor('to'));
$('rp-from-me').addEventListener('click', () => {
  const u = szMap.getUser();
  if (!u) { startLocation(); showToast('Визначаємо вашу позицію…'); return; }
  if (!userInLviv) {
    const km = Math.round(SafeZoneMap.dist(u, LVIV) / 1000);
    showToast(`Вас визначено за ~${km} км від Львова. Введіть початок вручну`, 5000);
    return;
  }
  setEnd('from', u, 'Моє місцезнаходження');
});
$('rp-swap').addEventListener('click', () => {
  [rFrom, rTo] = [rTo, rFrom];
  $('rp-from').value = rFrom ? rFrom.name : '';
  $('rp-to').value = rTo ? rTo.name : '';
  szMap.setPin('from', rFrom ? rFrom.ll : null);
  szMap.setPin('to', rTo ? rTo.ll : null);
  updateHint();
  maybeBuild();
});
$('rp-build').addEventListener('click', buildRoute);
$('rp-close').addEventListener('click', closeRoute);

$('rp-modes').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  routeMode = b.dataset.mode;
  document.querySelectorAll('#rp-modes button').forEach((x) => x.classList.toggle('is-selected', x === b));
  if (szMap) szMap.setRouteMode(routeMode);
});

function renderRoutePanel(data) {
  routeData = data;
  if (navOn) return;
  setUi('route');
  const f = fmt();
  $('rp-list').innerHTML = data.routes.map((r, i) => `
    <button class="route-card${i === data.selected ? ' is-selected' : ''}" data-i="${i}">
      <div class="route-card__main"><strong>${f.duration(r.dur)}</strong><span>${f.dist(r.dist)}</span></div>
      <div class="route-card__meta">
        <span class="badge ${LEVELS[r.level][1]}">${LEVELS[r.level][0]}</span>
        ${r.tag ? `<span class="route-tag">${r.tag}</span>` : ''}
        <span class="muted">${r.threats ? 'Подій поруч: ' + r.threats : 'Подій поруч немає'}</span>
      </div>
    </button>`).join('');
  $('rp-actions').hidden = false;
  renderThreats();
}
function renderThreats() {
  const f = fmt();
  const list = szMap.routeThreats().slice(0, 5);
  $('rp-threats').innerHTML = list.length
    ? '<p><b>Що на шляху:</b></p>' + list.map((t) =>
        `<p>через ~${f.dist(t.along)}: ${esc(t.label)}, ${esc(t.place)}${t.when ? ' · ' + esc(t.when) : ''}</p>`).join('')
    : '<p>На цьому маршруті подій у базі не знайдено.</p>';
}
$('rp-list').addEventListener('click', (e) => {
  const card = e.target.closest('.route-card');
  if (card) szMap.selectRoute(Number(card.dataset.i));
});

const GMAPS_MODE = { foot: 'walking', bike: 'bicycling', car: 'driving' };
$('rp-transit').addEventListener('click', () => {
  const e = szMap && szMap.getRouteEnds();
  if (!e) return;
  window.open(
    `https://www.google.com/maps/dir/?api=1&origin=${e.from[0]},${e.from[1]}&destination=${e.to[0]},${e.to[1]}&travelmode=transit`,
    '_blank', 'noopener');
});

// ---------- Поділитися ----------
async function share({ title, text, url }) {
  if (navigator.share) {
    try { await navigator.share({ title, text, url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(`${text} ${url}`);
    showToast('Посилання скопійовано, надішліть його друзям');
  } catch (e) {
    window.prompt('Скопіюйте посилання:', `${text} ${url}`);
  }
}
function shareRoute() {
  const e = szMap && szMap.getRouteEnds();
  if (!e || !rFrom || !rTo) { showToast('Спочатку побудуйте маршрут'); return; }
  const r = routeData && routeData.routes[routeData.selected];
  const f = fmt();
  const extra = r ? ` (~${f.duration(r.dur)}, ${f.dist(r.dist)})` : '';
  share({
    title: 'Мій маршрут',
    text: `Я йду з «${rFrom.name}» до «${rTo.name}»${extra}. Маршрут:`,
    url: `https://www.google.com/maps/dir/?api=1&origin=${e.from[0]},${e.from[1]}&destination=${e.to[0]},${e.to[1]}&travelmode=${GMAPS_MODE[routeMode]}`
  });
}
function sharePosition() {
  const u = szMap && szMap.getUser();
  if (!u) { showToast('Позицію ще не визначено. Натисніть ◎ і дозвольте геолокацію', 4000); return; }
  share({ title: 'Моя позиція', text: 'Я тут. Якщо щось не так, зателефонуйте мені:', url: `https://www.google.com/maps?q=${u[0]},${u[1]}` });
}
$('rp-share').addEventListener('click', shareRoute);
$('btn-sos').addEventListener('click', () => {
  const u = szMap && szMap.getUser();
  $('sos-pos').textContent = u
    ? `Ваша позиція: ${u[0].toFixed(5)}, ${u[1].toFixed(5)}`
    : 'Позицію ще не визначено. Натисніть ◎ і дозвольте геолокацію.';
  $('sos').hidden = false;
});
$('sos-close').addEventListener('click', () => { $('sos').hidden = true; });
$('sos-share-pos').addEventListener('click', sharePosition);
$('sos-share-route').addEventListener('click', shareRoute);

// ---------- Навігація ----------
$('rp-start').addEventListener('click', () => {
  if (!szMap) return;
  navOn = true;
  setUi('nav');
  const real = szMap.startNav();
  if (!real) {
    showToast('Ви далеко від початку маршруту: запущено демо-режим руху', 5000);
    szMap.simulate();
  }
  $('nav-sim').textContent = szMap.isSimulating() ? 'Зупинити демо' : 'Демо';
});
$('nav-sim').addEventListener('click', () => {
  if (szMap.isSimulating()) { szMap.stopSim(); $('nav-sim').textContent = 'Демо'; }
  else { szMap.simulate(); $('nav-sim').textContent = 'Зупинити демо'; }
});
$('nav-stop').addEventListener('click', () => {
  szMap.stopNav();
  navOn = false;
  if (routeData) renderRoutePanel(routeData); else setUi('none');
});
function onNav(info) {
  const f = fmt();
  if (info.arrived) {
    navOn = false;
    closeRoute();
    showToast('Ви прибули до місця призначення', 5000);
    return;
  }
  $('nav-text').textContent = info.step ? info.step.text : 'Рухайтесь за маршрутом';
  $('nav-dist').textContent = info.step ? 'через ' + f.dist(info.step.dist) : '';
  const eta = new Date(Date.now() + info.remainSec * 1000)
    .toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
  $('nav-eta').textContent = f.duration(info.remainSec);
  $('nav-rest').textContent = `${f.dist(info.remainM)} · прибуття о ${eta}`;
}
function onThreat(t) {
  showToast(`⚠ Через ${fmt().dist(t.ahead)}: ${t.label}, ${t.place}${t.when ? ' · ' + t.when : ''}`, 8000);
  if (navigator.vibrate) navigator.vibrate(200);
}

// ---------- Велика карта (екран 2) ----------
function showSafeZoneMap() {
  const apply = () => {
    const c = currentChoice();
    profileNow = c.profile;
    mapTime = c.timeOfDay;
    szMap.setProfile(c.profile);
    szMap.setTimeOfDay(mapTime);
    szMap.setPeriod(c.period);
    $('period-select').value = c.period;
    szMap.map.invalidateSize();
    $('timebar').hidden = c.profile === 'real_estate';
    const dark = document.querySelector('.sidebar .tag--dark');
    if (dark && c.situation) dark.textContent = c.situation;
    $('search').placeholder = c.profile === 'real_estate' ? 'Адреса, ЖК або район' : 'Адреса або район';
    updateTimeUi();
    renderStreets();
    if (lastPoint) szMap.select(lastPoint.ll[0], lastPoint.ll[1], { name: lastPoint.name });
    else {
      const first = szMap.nearby(1)[0];
      if (first) selectStreet(first.place, first.lat, first.lon);
    }
    if (!$('tab-districts').hidden) renderDistricts();
    if (pendingRoute) { pendingRoute = false; openRoutePanel(true); }
    else if (c.profile === 'tourist' && !routeData && $('route-panel').hidden && !navOn) openRoutePanel(false);
  };

  if (szMap) { apply(); return; }
  if (szMapLoading || !window.SafeZoneMap) return;
  szMapLoading = true;

  SafeZoneMap.init({
    container: 'map',
    ...MAP_OPTS,
    onAreaCheck: onArea,
    onIncidentClick: showIncident,
    onMove: onMapMove,
    onError: (msg) => showToast(msg, 4000),
    onLocation: (ll) => { userInLviv = SafeZoneMap.dist(ll, LVIV) < 30000; },
    onRoutes: renderRoutePanel,
    onRouteSelect: (i) => {
      if (!routeData) return;
      routeData.selected = i;
      document.querySelectorAll('#rp-list .route-card').forEach((el) =>
        el.classList.toggle('is-selected', Number(el.dataset.i) === i));
      renderThreats();
    },
    onNav,
    onThreat,
    onReroute: () => showToast('Ви зійшли з маршруту: перебудовуємо…', 3000)
  }).then((m) => {
    szMap = m; apply(); startLocation();
    if (local) setInterval(() => szMap.reload().then(renderStreets).catch(() => {}), 5 * 60 * 1000);
  });
}

// ---------- Мала карта (екран 1) ----------
function syncSituationUi() {
  const c = currentChoice();
  $('time-block').hidden = c.profile === 'real_estate';   // для житла час доби не потрібен
  if (previewMap) {
    previewMap.setProfile(c.profile);
    previewMap.setTimeOfDay(c.timeOfDay);
    previewMap.setPeriod(c.period);
  }
}
function initPreviewMap() {
  if (!window.SafeZoneMap) return;
  SafeZoneMap.init({ container: 'map-preview', ...MAP_OPTS, interactive: false, markers: false }).then((m) => {
    previewMap = m;
    syncSituationUi();
  });
}

// ---------- Екран 3: деталі ----------
async function fetchRisk(lat, lon, radius, category, timeOfDay, period) {
  const params = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    radius_m: String(radius)
  });
  if (category) params.set('category', category);
  if (timeOfDay) params.set('time_of_day', timeOfDay);
  if (period) params.set('period', period);

  const timeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(5000)
    : undefined;
  const response = await fetch(`${local ? 'http://127.0.0.1:8000' : ''}/risk?${params}`, {
    signal: timeout
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function fillDetails() {
  const c = currentChoice();
  let p = lastPoint;
  if (!p) {
    const first = szMap.nearby(1)[0];
    if (first) p = { ll: [first.lat, first.lon], name: first.place };
  }
  if (!p) return;

  const [lat, lon] = p.ll;
  let r = szMap.riskAt(lat, lon);
  let rt = szMap.riskAt(lat, lon, undefined, true);
  const category = c.profile || null;
  const period = c.period || $('period-select').value || 'all';

  try {
    const [apiRisk, apiRiskAllTimes] = await Promise.all([
      fetchRisk(lat, lon, r.radius, category, c.profile === 'real_estate' ? null : c.timeOfDay, period),
      fetchRisk(lat, lon, r.radius, category, null, period)
    ]);
    r = {
      ...r,
      level: apiRisk.level,
      score: apiRisk.score,
      count: apiRisk.count,
      byType: apiRisk.by_type || {},
      radius: apiRisk.radius_m || r.radius
    };
    rt = {
      ...rt,
      count: apiRiskAllTimes.count,
      byTime: apiRiskAllTimes.by_time || rt.byTime,
      unknownTime: apiRiskAllTimes.unknown_time ?? rt.unknownTime,
      radius: apiRiskAllTimes.radius_m || rt.radius
    };
  } catch (error) {
    showToast('Локальний резерв: backend /risk недоступний', 3000);
  }
  const PERIODS = { all: 'усі роки', '3y': 'останні 3 роки', '1y': 'останні 12 місяців', year: 'цей рік' };
  const forText = (c.situation || '').toLowerCase() + (c.profile !== 'real_estate' && c.time ? ', ' + c.time.toLowerCase() : '') +
    ', ' + (PERIODS[$('period-select').value] || 'усі роки');

  $('details-title').textContent = p.name;
  $('details-for').textContent = 'Для вашої ситуації: ' + forText;
  $('details-risk').textContent = LEVELS[r.level][0];
  document.querySelectorAll('.scale__item').forEach((el) => el.classList.remove('is-current'));
  document.querySelector('.scale__item--' + LEVELS[r.level][2]).classList.add('is-current');

  const types = ['theft', 'robbery', 'burglary', 'violent', 'accident', 'fire', 'drugs'];
  const maxType = Math.max(1, ...types.map((t) => r.byType[t] || 0));
  $('bars').innerHTML = types.map((t) => {
    const n = r.byType[t] || 0;
    const w = n ? Math.max(8, Math.round((n / maxType) * 100)) : 0;
    return `<div class="bar-row"><span>${TYPE_NAMES[t]} · ${n}</span><div class="bar"><i style="width:${w}%"></i></div></div>`;
  }).join('');

  // події поруч, кожна з джерелом
  const evs = szMap.nearIncidents(lat, lon, r.radius, 12);
  $('details-events').innerHTML = evs.length
    ? evs.map((x) => `
        <div class="event">
          <b>${esc([x.when, fmt().dist(x.distance) + ' від місця'].filter(Boolean).join(' · '))}</b>
          <span>${esc(x.title)} · ${esc(x.place)}</span>
          ${x.summary ? `<span>${esc(x.summary)}</span>` : ''}
          ${x.source_url ? `<a class="event-link" href="${esc(x.source_url)}" target="_blank" rel="noopener noreferrer">Читати джерело: ${esc(x.source_name || 'новина')} ↗</a>` : ''}
        </div>`).join('')
    : `<p class="muted">У радіусі ${r.radius} м подій у базі немає. База неповна, тож це не гарантія безпеки.</p>`;

  const times = ['morning', 'day', 'evening', 'night'];
  const maxScore = Math.max(...times.map((t) => rt.byTime[t]));
  $('columns').innerHTML = times.map((t) => {
    const ratio = maxScore ? rt.byTime[t] / maxScore : 0;
    const h = maxScore ? Math.max(6, Math.round(ratio * 100)) : 6;
    const cls = ratio >= 0.67 ? 'high' : ratio >= 0.34 ? 'medium' : 'low';
    const cur = c.timeOfDay === t ? ' is-current' : '';
    return `<div class="column${cur}"><i class="${cls}" style="height:${h}%"></i>${TIME_NAMES[t]}</div>`;
  }).join('');

  const known = rt.count - rt.unknownTime;
  $('details-note').textContent =
    `Дані: відкриті джерела та локальні новини. Подій у радіусі ${rt.radius} м: ${rt.count}, ` +
    `для ${known} з них відомий час доби. Висота стовпців відносна.`;
}

// ---------- Екрани ----------
function showScreen(id) {
  const target = document.getElementById(id) || document.getElementById(startScreen);
  screens.forEach((screen) => screen.classList.remove('is-active'));
  target.classList.add('is-active');
  window.scrollTo(0, 0);

  if (target.id === 'screen-map') showSafeZoneMap();
  if (target.id === 'screen-details') {
    if (!szMap) { location.hash = 'screen-map'; return; }
    fillDetails();
  }
  if (target.id === startScreen && previewMap) previewMap.map.invalidateSize();
}

document.querySelectorAll('[data-goto]').forEach((button) => {
  button.addEventListener('click', () => { location.hash = button.dataset.goto; });
});
window.addEventListener('hashchange', () => showScreen(location.hash.slice(1)));

// Вибір однієї кнопки в групі (ситуація, час доби)
document.querySelectorAll('[data-group]').forEach((group) => {
  group.addEventListener('click', (event) => {
    const item = event.target.closest('button');
    if (!item) return;
    group.querySelectorAll('button').forEach((b) => b.classList.remove('is-selected'));
    item.classList.add('is-selected');
  });
});
// після вибору: ховаємо час доби для житла й оновлюємо маленьку карту
document.querySelectorAll('#screen-situation [data-group]').forEach((group) => {
  group.addEventListener('click', syncSituationUi);
});

document.querySelectorAll('[data-message]').forEach((button) => {
  button.addEventListener('click', () => showToast(button.dataset.message));
});

// ---------- Кнопки карти ----------
$('btn-route').addEventListener('click', () => openRoutePanel(true));
$('btn-route-details').addEventListener('click', () => {
  pendingRoute = true;
  location.hash = 'screen-map';
});

// ---------- Безкоштовна / Pro версія та вікно підписки ----------
let isPro = localStorage.getItem('sich_pro') === '1';

const DEFAULT_PW_REASON =
  'Відкрийте повний доступ до всіх інструментів безпеки міста без обмежень.';

function openPaywall(reason) {
  $('pw-reason').textContent = reason || DEFAULT_PW_REASON;
  $('paywall').hidden = false;
}

function closePaywall() {
  $('paywall').hidden = true;
}

function applyPlanUi() {
  document.body.classList.toggle('is-pro', isPro);
  document.querySelectorAll('.plan-switch__btn').forEach((btn) => {
    btn.classList.toggle('is-active', (btn.dataset.plan === 'pro') === isPro);
  });

  // Позначаємо платні опції бейджем PRO у безкоштовній версії
  document.querySelectorAll('#period-chips [data-period="all"], #period-chips [data-period="3y"]').forEach((el) => {
    el.classList.toggle('pro-lock', !isPro);
  });
  const safeLabel = $('lay-safe')?.closest('.layer');
  if (safeLabel) safeLabel.classList.toggle('pro-lock', !isPro);

  // Якщо увімкнено безкоштовну версію — скидаємо Pro-фільтри на базові
  if (!isPro) {
    const activePeriod = document.querySelector('#period-chips .chip.is-selected')?.dataset.period;
    if (activePeriod === 'all' || activePeriod === '3y') {
      document.querySelectorAll('#period-chips .chip').forEach((c) => c.classList.remove('is-selected'));
      $('chip-year').classList.add('is-selected');
      syncSituationUi();
    }
    if ($('period-select').value === 'all' || $('period-select').value === '3y') {
      $('period-select').value = 'year';
      if (szMap) {
        szMap.setPeriod('year');
        renderStreets();
      }
    }
    if ($('lay-safe').checked) {
      $('lay-safe').checked = false;
      if (szMap) szMap.setSafe(false).catch(() => {});
    }
  }
}

function setPlan(pro) {
  isPro = Boolean(pro);
  localStorage.setItem('sich_pro', isPro ? '1' : '0');
  applyPlanUi();
  showToast(isPro ? 'Pro версію активовано!' : 'Увімкнено безкоштовну версію');
}

// Натискання на кнопки "Безкоштовна версія" / "Pro версія"
document.querySelectorAll('.plan-switch__btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const wantPro = btn.dataset.plan === 'pro';
    if (wantPro && !isPro) {
      openPaywall();
    } else if (!wantPro && isPro) {
      setPlan(false);
    }
  });
});

// Закриття вікна підписки
document.querySelectorAll('[data-pw-close]').forEach((el) => {
  el.addEventListener('click', closePaywall);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('paywall').hidden) closePaywall();
});

// Перемикання тарифу (місяць / рік) та оновлення тексту на кнопці оплати
document.querySelectorAll('#pw-billing .pw-bill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#pw-billing .pw-bill').forEach((b) => b.classList.remove('is-selected'));
    btn.classList.add('is-selected');
    $('pw-activate').textContent = `Оплатити ${btn.dataset.price}`;
  });
});

// Кнопка "Оплатити"
$('pw-activate').addEventListener('click', () => {
  closePaywall();
  setPlan(true);
});

// Обмеження Pro-функцій у безкоштовній версії
$('period-chips').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip || isPro) return;
  if (chip.dataset.period === 'all' || chip.dataset.period === '3y') {
    e.stopImmediatePropagation();
    openPaywall('Архів інцидентів за 3 роки та весь період доступний у Pro версії.');
  }
}, true);

$('period-select').addEventListener('change', (e) => {
  if (!isPro && (e.target.value === 'all' || e.target.value === '3y')) {
    e.stopImmediatePropagation();
    e.target.value = 'year';
    openPaywall('Повна історія подій відкривається у Pro версії.');
  }
}, true);

$('lay-safe').addEventListener('change', (e) => {
  if (!isPro && e.target.checked) {
    e.stopImmediatePropagation();
    e.target.checked = false;
    openPaywall('Шар «Безпечні місця» (поліція, лікарні, аптеки 24/7) доступний у Pro версії.');
  }
}, true);

// ---------- Старт ----------
const THIS_YEAR = new Date().getFullYear();
$('chip-year').textContent = `${THIS_YEAR} рік`;
$('opt-year').textContent = `Цей рік (${THIS_YEAR})`;

applyPlanUi();
syncSituationUi();
showScreen(location.hash.slice(1));
initPreviewMap();