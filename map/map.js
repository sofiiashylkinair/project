/* SafeZone map module (Leaflet + OpenStreetMap, без ключів). */
(function (global) {
  "use strict";

  var LEAFLET_CSS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
  var LEAFLET_JS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
  var HEAT_JS = "https://unpkg.com/leaflet.heat@0.2.0/dist/leaflet-heat.js";

  var TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  var TILE_ATTR = "&copy; учасники OpenStreetMap";
  var ROUTER = "https://routing.openstreetmap.de/";
  var PROFILE_URL = {
    foot: "routed-foot/route/v1/foot",
    bike: "routed-bike/route/v1/bike",
    car: "routed-car/route/v1/driving"
  };
  var SPEED = { foot: 1.35, bike: 4.2 }; // м/с
  var OVERPASS = "https://overpass-api.de/api/interpreter";

  var LABELS = {
    violent: "Насильницький злочин", robbery: "Грабіж / напад", burglary: "Квартирна крадіжка",
    theft: "Крадіжка", accident: "ДТП", fire: "Пожежа / вибух", drugs: "Наркотики"
  };
  var COLORS = {
    violent: "#d6453f", robbery: "#e0a12d", burglary: "#7a5cc7", theft: "#1f8f6f",
    accident: "#4a89dc", fire: "#ff7f50", drugs: "#8d6e63"
  };
  var TIMES = { morning: "ранок", day: "день", evening: "вечір", night: "ніч" };
  var LEVEL_TEXT = { low: "Низький ризик", moderate: "Помірний ризик", high: "Високий ризик" };

  // Що саме рахуємо для кожної ситуації
  var STREET = { violent: 1, robbery: 1, theft: 1, accident: 1 }; // вуличні події
  var PROFILES = {
    // Купівля житла: уся статистика, без прив'язки до часу доби, враховує квартирні події
    real_estate: { time: false, street: false, w: { violent: 3, robbery: 2, burglary: 3, theft: 1, fire: 2, accident: 0.5, drugs: 1 } },
    // Туристичний маршрут: те, що найчастіше трапляється з туристами (крадіжки, грабежі)
    tourist: { time: true, street: true, w: { theft: 2, robbery: 3, violent: 2, accident: 1 } },
    // Прогулянка: вуличні ризики в обраний час доби, насильство важить найбільше
    walk: { time: true, street: true, w: { violent: 3, robbery: 2, theft: 1, accident: 1 } },
    all: { time: true, street: false, w: { violent: 3, robbery: 2, burglary: 2, theft: 1 } }
  };
  var DISTRICT_NAMES = ["Галицький", "Залізничний", "Личаківський", "Сихівський", "Франківський", "Шевченківський"];
  var SAFE_EMOJI = { police: "🚓", hospital: "🏥", pharmacy: "💊" };
  var SAFE_TEXT = { police: "Поліція", hospital: "Лікарня", pharmacy: "Аптека (цілодобово)" };

  var depsPromise = null;
  var dataCache = {};

  function loadCss(href) {
    if (document.querySelector('link[href="' + href + '"]')) return;
    var l = document.createElement("link");
    l.rel = "stylesheet"; l.href = href;
    document.head.appendChild(l);
  }
  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src; s.onload = res;
      s.onerror = function () { rej(new Error("Не завантажився " + src)); };
      document.head.appendChild(s);
    });
  }
  function loadDeps() {
    if (!depsPromise) {
      loadCss(LEAFLET_CSS);
      depsPromise = loadScript(LEAFLET_JS).then(function () { return loadScript(HEAT_JS); });
    }
    return depsPromise;
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function dist(a, b) {
    var R = 6371000, r = Math.PI / 180;
    var dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) {
    var r = Math.PI / 180;
    var y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
    var x = Math.cos(a[0] * r) * Math.sin(b[0] * r) -
      Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  function levelOf(score) { return score <= 2 ? "low" : score <= 6 ? "moderate" : "high"; }
  function placeOf(i) {
    var p = String(i.description || "").split(", ").slice(1).join(", ");
    return p || i.description || "Невідоме місце";
  }
  function dateOf(i) {
    if (!i.date) return "";
    var d = new Date(i.date);
    if (isNaN(d)) return String(i.date);
    return d.toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" });
  }
  function whenText(i) {
    var d = i.date_text || dateOf(i);
    var t = i.time_text || (i.time_of_day ? TIMES[i.time_of_day] : "");
    return [d, t].filter(Boolean).join(", ");
  }
  function safeUrl(u) { return /^https?:\/\//i.test(u || "") ? u : ""; }
  function fmtDuration(sec) {
    var min = Math.max(1, Math.round(sec / 60));
    if (min < 60) return min + " хв";
    var h = Math.floor(min / 60), m = min % 60;
    return h + " год" + (m ? " " + m + " хв" : "");
  }
  function fmtDist(m) {
    if (m < 1000) return Math.max(10, Math.round(m / 10) * 10) + " м";
    return (m / 1000).toFixed(1).replace(".", ",") + " км";
  }
  function nearestIdx(pts, ll) {
    var best = 0, bd = Infinity;
    for (var k = 0; k < pts.length; k++) {
      var d = dist(ll, pts[k]);
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  }
  function instruction(s) {
    var m = s.maneuver || {}, mod = m.modifier, nm = s.name ? " на " + s.name : "";
    var dir = { left: "ліворуч", right: "праворуч", "slight left": "трохи ліворуч",
      "slight right": "трохи праворуч", "sharp left": "різко ліворуч", "sharp right": "різко праворуч" }[mod];
    if (m.type === "depart") return "Рушайте" + (s.name ? " по " + s.name : "");
    if (m.type === "arrive") return "Ви прибули до місця призначення";
    if (mod === "uturn") return "Розверніться";
    if (m.type === "roundabout" || m.type === "rotary") return "Виїдьте з кільця" + nm;
    if (dir && (m.type === "turn" || m.type === "end of road" || m.type === "fork" ||
        m.type === "off ramp" || m.type === "on ramp")) return "Поверніть " + dir + nm;
    if (dir) return "Тримайтесь " + dir + nm;
    return "Продовжуйте прямо" + nm;
  }
  function geoMsg(err) {
    if (err && err.code === 1) return "Доступ до геолокації заборонено. Дозвольте його в налаштуваннях сайту";
    if (err && err.code === 3) return "Геолокація не відповіла вчасно";
    return "Не вдалося визначити ваше місцезнаходження";
  }
  function getJson(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  }
  function overpass(q) {
    return fetch(OVERPASS, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "data=" + encodeURIComponent(q)
    }).then(function (r) { if (!r.ok) throw new Error("Overpass HTTP " + r.status); return r.json(); });
  }
  function cacheGet(key, maxAgeMs) {
    try {
      var c = JSON.parse(localStorage.getItem(key) || "null");
      if (c && Date.now() - c.t < maxAgeMs) return c.v;
    } catch (e) {}
    return null;
  }
  function cacheSet(key, v) {
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), v: v })); } catch (e) {}
  }

  function init(opts) {
    var o = {
      container: "map",
      apiUrl: "http://127.0.0.1:8000",
      fallbackUrl: null,
      extraUrl: null,
      districtsUrl: null,
      center: [49.8397, 24.0297],
      zoom: 12,
      radius: 500,
      interactive: true,
      heat: true,
      markers: true,
      onIncidentClick: null, onAreaCheck: null, onRoutes: null, onRouteSelect: null,
      onNav: null, onThreat: null, onLocation: null, onReroute: null, onMove: null, onError: null
    };
    for (var k in (opts || {})) o[k] = opts[k];
    return loadDeps().then(function () { return build(o); });
  }

  function build(o) {
    var el = typeof o.container === "string" ? document.getElementById(o.container) : o.container;
    el.classList.add("szmap");
    var mapOpts = o.interactive ? { zoomControl: false } : {
      dragging: false, touchZoom: false, scrollWheelZoom: false, doubleClickZoom: false,
      boxZoom: false, keyboard: false, zoomControl: false, tap: false
    };
    var map = L.map(el, mapOpts).setView(o.center, o.zoom);
    if (o.interactive) L.control.zoom({ position: "bottomleft" }).addTo(map);
    L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTR }).addTo(map);

    var state = {
      incidents: [], profile: "walk", timeOfDay: null, period: "all", heat: o.heat, markers: o.markers,
      pick: null,
      user: { ll: null, acc: null, marker: null, circle: null, watchId: null },
      routes: [], sel: 0, rmode: "foot", rfrom: null, rdest: null,
      nav: { on: false, idx: 0, off: 0, reAt: 0, follow: true },
      sim: null, districts: [], safe: null, safeOn: false
    };
    var markerLayer = L.layerGroup().addTo(map);
    var districtLayer = L.layerGroup().addTo(map);
    var safeLayer = L.layerGroup();
    var routeLayer = L.layerGroup().addTo(map);
    var pinLayer = L.layerGroup().addTo(map);
    var selLayer = L.layerGroup().addTo(map);
    var userLayer = L.layerGroup().addTo(map);
    var heatLayer = null;
    var pins = {};

    // ---------- фільтри за ситуацією ----------
    function prof() { return PROFILES[state.profile] || PROFILES.all; }
    function indoor(i) { return !!i.indoor || i.crime_type === "burglary"; }
    function profOk(i) { return prof().street ? (STREET[i.crime_type] && !indoor(i)) : true; }
    function wOf(i) { var w = prof().w[i.crime_type]; return w == null ? 1 : w; }
    function timeOk(i) {
      if (!prof().time || !state.timeOfDay) return true;
      return !i.time_of_day || i.time_of_day === state.timeOfDay;
    }
    // Період: усі роки / останні 3 роки / останні 12 місяців / поточний рік. Події без дати є лише в «усі роки».
    function periodOk(i) {
      var p = state.period;
      if (p === "all") return true;
      var t = i.date ? Date.parse(i.date) : NaN;
      if (isNaN(t)) return false;
      var now = Date.now(), day = 86400000;
      if (p === "1y") return t >= now - 365 * day;
      if (p === "3y") return t >= now - 3 * 365 * day;
      if (p === "year") return new Date(t).getFullYear() === new Date().getFullYear();
      return true;
    }
    function visible() { return state.incidents.filter(function (i) { return profOk(i) && periodOk(i) && timeOk(i); }); }
    function pool() { return state.incidents.filter(function (i) { return profOk(i) && periodOk(i); }); }

    function describe(i) {
      return {
        id: i._id, type: i.crime_type, color: COLORS[i.crime_type] || "#555",
        label: LABELS[i.crime_type] || "Подія",
        title: i.title || LABELS[i.crime_type] || "Подія",
        place: placeOf(i), when: whenText(i), summary: i.summary || "",
        source_name: i.source_name || "", source_url: safeUrl(i.source_url),
        note: [i.date_note, i.note, i.approx ? "Місце наближене (за назвою вулиці)." : ""].filter(Boolean).join(" "),
        district: i._district || "", lat: i.latitude, lon: i.longitude, date: i.date || null
      };
    }

    function render() {
      markerLayer.clearLayers();
      if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
      var list = visible();
      if (state.heat) {
        heatLayer = L.heatLayer(list.map(function (i) {
          return [i.latitude, i.longitude, Math.min(1, wOf(i) / 3)];
        }), { radius: 38, blur: 32, maxZoom: 15, minOpacity: 0.35,
          gradient: { 0.25: "#1f8f6f", 0.55: "#e0a12d", 0.85: "#d6453f" } }).addTo(map);
      }
      if (state.markers) {
        list.forEach(function (i) {
          var m = L.circleMarker([i.latitude, i.longitude], {
            radius: 7, color: "#fff", weight: 2,
            fillColor: COLORS[i.crime_type] || "#555", fillOpacity: 0.95,
            bubblingMouseEvents: false
          }).addTo(markerLayer);
          m.bindTooltip("<b>" + esc(i.title || LABELS[i.crime_type]) + "</b><br>" + esc(whenText(i)),
            { direction: "top", offset: [0, -6] });
          m.on("click", function () { if (o.onIncidentClick) o.onIncidentClick(describe(i)); });
        });
      }
    }

    function riskAt(ll, radius, allTimes) {
      var src = allTimes ? pool() : visible();
      var near = src.filter(function (i) { return dist(ll, [i.latitude, i.longitude]) <= radius; });
      var score = 0, by = {}, byTime = { morning: 0, day: 0, evening: 0, night: 0 }, unknown = 0;
      near.forEach(function (i) {
        var w = wOf(i);
        score += w;
        by[i.crime_type] = (by[i.crime_type] || 0) + 1;
        if (i.time_of_day && byTime[i.time_of_day] !== undefined) byTime[i.time_of_day] += w;
        else unknown++;
      });
      return { level: levelOf(score), score: score, count: near.length, byType: by,
               byTime: byTime, unknownTime: unknown, radius: radius };
    }

    function nearIncidents(ll, radius, limit) {
      return visible().map(function (i) {
        var d = dist(ll, [i.latitude, i.longitude]);
        var x = describe(i); x.distance = d; return x;
      }).filter(function (x) { return x.distance <= radius; })
        .sort(function (a, b) { return a.distance - b.distance; }).slice(0, limit || 5);
    }

    function nearby(limit) {
      var c = map.getCenter(), groups = {};
      visible().forEach(function (i) {
        var key = placeOf(i);
        var g = groups[key] || (groups[key] = { place: key, lat: 0, lon: 0, count: 0, score: 0, byType: {} });
        g.lat += i.latitude; g.lon += i.longitude; g.count++;
        g.score += wOf(i);
        g.byType[i.crime_type] = (g.byType[i.crime_type] || 0) + 1;
      });
      return Object.keys(groups).map(function (k) {
        var g = groups[k];
        g.lat /= g.count; g.lon /= g.count;
        g.level = levelOf(g.score);
        g.distance = dist([c.lat, c.lng], [g.lat, g.lon]);
        return g;
      }).sort(function (a, b) { return a.distance - b.distance; }).slice(0, limit || 3);
    }

    function defaultPopup(ll, r) {
      var html = "<b>" + LEVEL_TEXT[r.level] + "</b><br>Подій у радіусі " + r.radius + " м: " + r.count;
      Object.keys(r.byType).forEach(function (t) { html += "<br>• " + (LABELS[t] || t) + ": " + r.byType[t]; });
      L.popup().setLatLng(ll).setContent(html).openOn(map);
    }

    function select(ll, opts) {
      opts = opts || {};
      selLayer.clearLayers();
      L.circle(ll, { radius: o.radius, color: "#10302b", weight: 1.5, dashArray: "4 6",
        fillColor: "#10302b", fillOpacity: 0.04, interactive: false }).addTo(selLayer);
      L.circleMarker(ll, { radius: 11, color: "#10302b", weight: 3, fillColor: "#fff", fillOpacity: 1,
        interactive: false }).addTo(selLayer);
      if (opts.zoom) map.setView(ll, opts.zoom);
      var r = riskAt(ll, o.radius);
      if (o.onAreaCheck) o.onAreaCheck(r, ll, opts.name || null);
      else defaultPopup(ll, r);
      return r;
    }

    function focusIncident(id) {
      var i = state.incidents[id];
      if (!i) return;
      var ll = [i.latitude, i.longitude];
      selLayer.clearLayers();
      L.circleMarker(ll, { radius: 15, color: "#10302b", weight: 3, fillColor: COLORS[i.crime_type] || "#555",
        fillOpacity: 0.9, interactive: false }).addTo(selLayer);
      map.setView(ll, Math.max(map.getZoom(), 17), { animate: true });
      if (o.onIncidentClick) o.onIncidentClick(describe(i));
    }

    // ---------- дані ----------
    function fetchData(force) {
      var key = o.apiUrl + "|" + o.fallbackUrl + "|" + o.extraUrl;
      if (!force && dataCache[key]) return dataCache[key];
      var p = getJson(o.apiUrl + "/incidents")
        .catch(function (err) {
          if (!o.fallbackUrl) throw err;
          return getJson(o.fallbackUrl);
        })
        .then(function (list) {
          if (!o.extraUrl) return list;
          return getJson(o.extraUrl).catch(function () { return []; })
            .then(function (extra) { return list.concat(extra); });
        });
      dataCache[key] = p.catch(function (e) { delete dataCache[key]; throw e; });
      return dataCache[key];
    }
    function load(force) {
      return fetchData(force).then(function (data) {
        state.incidents = data;
        data.forEach(function (i, k) { i._id = k; });
        classify();
        render();
        return data;
      });
    }
    function fail(e) { if (o.onError) o.onError(e.message || String(e)); else alert(e.message || e); }

    // ---------- райони (межі з OpenStreetMap) ----------
    function parseDistricts(json) {
      var byName = {};
      (json.elements || []).forEach(function (el) {
        if (el.type !== "relation" || !el.tags) return;
        var raw = el.tags["name:uk"] || el.tags.name || "";
        var name = raw.replace(/\s*район.*$/i, "");
        if (DISTRICT_NAMES.indexOf(name) < 0) return;
        var d = byName[name] || (byName[name] = { name: name, ways: [], bbox: [90, 180, -90, -180] });
        (el.members || []).forEach(function (m) {
          if (m.type !== "way" || !m.geometry || m.role === "inner") return;
          var w = m.geometry.map(function (p) { return [p.lat, p.lon]; });
          w.forEach(function (p) {
            if (p[0] < d.bbox[0]) d.bbox[0] = p[0];
            if (p[1] < d.bbox[1]) d.bbox[1] = p[1];
            if (p[0] > d.bbox[2]) d.bbox[2] = p[0];
            if (p[1] > d.bbox[3]) d.bbox[3] = p[1];
          });
          d.ways.push(w);
        });
      });
      return Object.keys(byName).map(function (k) { return byName[k]; });
    }
    function inside(d, p) {
      if (p[0] < d.bbox[0] || p[0] > d.bbox[2] || p[1] < d.bbox[1] || p[1] > d.bbox[3]) return false;
      var c = false, y = p[0], x = p[1];
      d.ways.forEach(function (w) {
        for (var i = 1; i < w.length; i++) {
          var a = w[i - 1], b = w[i];
          if ((a[0] > y) !== (b[0] > y)) {
            var xi = (b[1] - a[1]) * (y - a[0]) / (b[0] - a[0]) + a[1];
            if (x < xi) c = !c;
          }
        }
      });
      return c;
    }
    function classify() {
      state.incidents.forEach(function (i) {
        i._district = "";
        for (var k = 0; k < state.districts.length; k++) {
          if (inside(state.districts[k], [i.latitude, i.longitude])) { i._district = state.districts[k].name; break; }
        }
      });
    }
    var distPromise = null;
    function loadDistricts() {
      if (distPromise) return distPromise;
      distPromise = (o.districtsUrl ? getJson(o.districtsUrl) : Promise.reject(new Error("no file")))
        .catch(function () {
          var c = cacheGet("sz_districts_v1", 30 * 24 * 3600 * 1000);
          if (c) return c;
          var q = '[out:json][timeout:60];relation["boundary"="administrative"]["name"~"^(' +
            DISTRICT_NAMES.join("|") + ') район"](49.70,23.80,49.95,24.25);out geom;';
          return overpass(q).then(function (d) { cacheSet("sz_districts_v1", d); return d; });
        })
        .then(function (json) {
          state.districts = parseDistricts(json);
          if (!state.districts.length) throw new Error("Межі районів не знайдено");
          classify();
          return state.districts;
        });
      distPromise.catch(function () { distPromise = null; });
      return distPromise;
    }
    function districtStats() {
      return loadDistricts().then(function () {
        var year = Date.now() - 365 * 24 * 3600 * 1000;
        var vis = visible();
        return state.districts.map(function (d) {
          var items = vis.filter(function (i) { return i._district === d.name; });
          var score = 0, by = {}, last = 0;
          items.forEach(function (i) {
            score += wOf(i);
            by[i.crime_type] = (by[i.crime_type] || 0) + 1;
            if (i.date && Date.parse(i.date) >= year) last++;
          });
          return { name: d.name, total: items.length, last12: last, score: score, level: levelOf(score), byType: by };
        });
      });
    }
    function districtIncidents(name) {
      return visible().filter(function (i) { return i._district === name; }).sort(function (a, b) {
        var da = a.date ? Date.parse(a.date) : -Infinity, db = b.date ? Date.parse(b.date) : -Infinity;
        return db - da;
      }).map(describe);
    }
    function showDistrict(name) { // null = показати межі всіх районів тонко
      districtLayer.clearLayers();
      var bounds = null;
      state.districts.forEach(function (d) {
        var on = name && d.name === name;
        if (name && !on) return;
        d.ways.forEach(function (w) {
          L.polyline(w, { color: on ? "#10302b" : "#6b7f79", weight: on ? 4 : 2, opacity: on ? 0.9 : 0.6,
            dashArray: on ? null : "6 6", interactive: false }).addTo(districtLayer);
        });
        if (on) bounds = L.latLngBounds([[d.bbox[0], d.bbox[1]], [d.bbox[2], d.bbox[3]]]);
      });
      if (bounds) map.fitBounds(bounds, { padding: [30, 30] });
    }
    function hideDistricts() { districtLayer.clearLayers(); }

    // ---------- безпечні місця (Overpass) ----------
    function loadSafe() {
      if (state.safe) return Promise.resolve(state.safe);
      var c = cacheGet("sz_safe_v1", 7 * 24 * 3600 * 1000);
      if (c) { state.safe = c; return Promise.resolve(c); }
      var bb = "(49.74,23.88,49.93,24.18)";
      var q = '[out:json][timeout:60];(nwr["amenity"="police"]' + bb + ';nwr["amenity"="hospital"]' + bb +
        ';nwr["amenity"="pharmacy"]["opening_hours"="24/7"]' + bb + ';);out center tags;';
      return overpass(q).then(function (d) {
        var list = (d.elements || []).map(function (e) {
          var lat = e.lat != null ? e.lat : (e.center && e.center.lat);
          var lon = e.lon != null ? e.lon : (e.center && e.center.lon);
          var t = e.tags || {};
          return { lat: lat, lon: lon, kind: t.amenity, name: t["name:uk"] || t.name || "" };
        }).filter(function (x) { return x.lat != null && SAFE_EMOJI[x.kind]; });
        state.safe = list;
        cacheSet("sz_safe_v1", list);
        return list;
      });
    }
    function setSafe(on) {
      state.safeOn = on;
      if (!on) { map.removeLayer(safeLayer); return Promise.resolve(); }
      return loadSafe().then(function (list) {
        if (!state.safeOn) return;
        safeLayer.clearLayers();
        list.forEach(function (s) {
          L.marker([s.lat, s.lon], {
            icon: L.divIcon({ className: "sz-safe", html: "<span>" + SAFE_EMOJI[s.kind] + "</span>", iconSize: [28, 28] })
          }).bindTooltip(esc((s.name ? s.name + " · " : "") + SAFE_TEXT[s.kind]), { direction: "top" }).addTo(safeLayer);
        });
        safeLayer.addTo(map);
      });
    }

    // ---------- геолокація ----------
    var userIcon = L.divIcon({
      className: "sz-me-wrap", iconSize: [44, 44], iconAnchor: [22, 22],
      html: '<div class="sz-me"><div class="sz-me__pulse"></div><div class="sz-me__arrow"></div><div class="sz-me__dot"></div></div>'
    });
    function setUser(ll, acc, heading) {
      state.user.ll = ll; state.user.acc = acc;
      if (!state.user.marker) {
        state.user.circle = L.circle(ll, { radius: acc || 20, color: "#1a73e8", weight: 1,
          fillColor: "#1a73e8", fillOpacity: 0.12, interactive: false }).addTo(userLayer);
        state.user.marker = L.marker(ll, { icon: userIcon, interactive: false, zIndexOffset: 1000 }).addTo(userLayer);
      } else {
        state.user.marker.setLatLng(ll);
        state.user.circle.setLatLng(ll).setRadius(acc || 20);
      }
      if (heading != null) {
        var e = state.user.marker.getElement();
        if (e) {
          e.querySelector(".sz-me").classList.add("sz-me--dir");
          e.querySelector(".sz-me__arrow").style.transform = "rotate(" + heading + "deg)";
        }
      }
    }
    function fix(ll, acc, heading, fromSim) {
      if (state.sim && !fromSim) return;
      var prev = state.user.ll;
      if (heading == null && prev && dist(prev, ll) > 4) heading = bearing(prev, ll);
      setUser(ll, acc, heading);
      if (o.onLocation) o.onLocation(ll, acc);
      if (state.nav.on) navUpdate(ll);
    }
    function locate() {
      if (!navigator.geolocation) return Promise.reject(new Error("Браузер не підтримує геолокацію"));
      return new Promise(function (resolve, reject) {
        var first = true;
        if (state.user.watchId != null) navigator.geolocation.clearWatch(state.user.watchId);
        state.user.watchId = navigator.geolocation.watchPosition(function (p) {
          var c = p.coords, ll = [c.latitude, c.longitude];
          var h = (typeof c.heading === "number" && !isNaN(c.heading) && (c.speed || 0) > 0.5) ? c.heading : null;
          fix(ll, c.accuracy, h, false);
          if (first) { first = false; resolve(ll); }
        }, function (err) {
          if (first) { first = false; reject(new Error(geoMsg(err))); }
        }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 });
      });
    }

    // ---------- позначки A / B ----------
    function setPin(which, ll) {
      if (pins[which]) { pinLayer.removeLayer(pins[which]); delete pins[which]; }
      if (!ll) return;
      pins[which] = L.marker(ll, { interactive: false, zIndexOffset: 800,
        icon: L.divIcon({ className: "sz-pin-wrap", iconSize: [0, 0],
          html: '<div class="sz-pin sz-pin--' + which + '">' + (which === "from" ? "A" : "B") + "</div>" }) }).addTo(pinLayer);
    }

    // ---------- маршрути ----------
    function lineColor(level) { return level === "low" ? "#1f8f6f" : level === "moderate" ? "#e0a12d" : "#d6453f"; }
    function line(pts, color, w) {
      L.polyline(pts, { color: "#fff", weight: w + 5, lineCap: "round", lineJoin: "round", interactive: false }).addTo(routeLayer);
      return L.polyline(pts, { color: color, weight: w, opacity: 0.95, lineCap: "round", lineJoin: "round",
        bubblingMouseEvents: false }).addTo(routeLayer);
    }
    function label(r, i) {
      var m = r.pts[Math.floor(r.pts.length / 2)];
      L.marker(m, { icon: L.divIcon({ className: "sz-routelabel" + (i === state.sel ? " is-sel" : ""),
        html: "<span>" + fmtDuration(r.dur) + "</span>", iconSize: [0, 0] }) })
        .on("click", function () { selectRoute(i); }).addTo(routeLayer);
    }
    function drawRoutes() {
      routeLayer.clearLayers();
      var rs = state.routes;
      if (!rs.length) return;
      var cur = rs[state.sel];
      if (state.nav.on) {
        var rest = cur.pts.slice(state.nav.idx);
        if (state.user.ll) rest = [state.user.ll].concat(rest);
        line(rest, "#1a73e8", 8);
        return;
      }
      rs.forEach(function (r, i) {
        if (i === state.sel) return;
        line(r.pts, "#8a99a8", 6).on("click", function () { selectRoute(i); });
        label(r, i);
      });
      line(cur.pts, lineColor(cur.level), 8);
      L.polyline(cur.pts, { color: "#fff", weight: 2, dashArray: "2 12", lineCap: "round",
        className: "sz-route-flow", interactive: false }).addTo(routeLayer);
      label(cur, state.sel);
    }
    function summary() {
      return {
        selected: state.sel, mode: state.rmode,
        routes: state.routes.map(function (r) {
          return { dist: r.dist, dur: r.dur, score: r.score, level: r.level, tag: r.tag, threats: r.threats.length };
        })
      };
    }
    function selectRoute(i) {
      if (!state.routes[i]) return;
      state.sel = i;
      drawRoutes();
      if (o.onRouteSelect) o.onRouteSelect(i);
    }

    function planRoute(a, b, mode, silent) {
      mode = mode || state.rmode;
      var url = ROUTER + PROFILE_URL[mode] + "/" + a[1] + "," + a[0] + ";" + b[1] + "," + b[0] +
        "?overview=full&geometries=geojson&alternatives=true&steps=true";
      return fetch(url).then(function (r) { return r.json(); }).then(function (d) {
        if (!d.routes || !d.routes.length) throw new Error("Маршрут не знайдено");
        var list = visible();
        var routes = d.routes.map(function (rt) {
          var pts = rt.geometry.coordinates.map(function (c) { return [c[1], c[0]]; });
          var cum = [0];
          for (var k = 1; k < pts.length; k++) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]));
          var total = cum[cum.length - 1] || rt.distance || 1;
          var score = 0, threats = [];
          list.forEach(function (i) {
            var p = [i.latitude, i.longitude], bd = Infinity, bi = 0;
            for (var j = 0; j < pts.length; j++) {
              var dd = dist(p, pts[j]);
              if (dd < bd) { bd = dd; bi = j; }
            }
            if (bd <= 150) { score += wOf(i); threats.push({ incident: i, idx: bi, alerted: false }); }
          });
          var steps = ((rt.legs && rt.legs[0] && rt.legs[0].steps) || []).map(function (s) {
            var loc = [s.maneuver.location[1], s.maneuver.location[0]];
            return { text: instruction(s), idx: nearestIdx(pts, loc) };
          });
          return { pts: pts, cum: cum, dist: total,
            dur: mode === "car" ? rt.duration : total / SPEED[mode],
            score: score, level: levelOf(score), threats: threats, steps: steps, tag: "" };
        });
        routes.sort(function (x, y) { return x.score - y.score || x.dur - y.dur; });
        var fastest = 0;
        routes.forEach(function (r, i) { if (r.dur < routes[fastest].dur) fastest = i; });
        routes.forEach(function (r, i) {
          if (routes.length < 2) return;
          if (i === 0 && r.score < routes[routes.length - 1].score) r.tag = "Найбезпечніший";
          else if (i === fastest) r.tag = "Найшвидший";
        });
        state.routes = routes; state.sel = 0;
        state.rfrom = a; state.rdest = b; state.rmode = mode;
        if (silent) state.nav.idx = 0;
        drawRoutes();
        if (!silent) {
          var all = []; routes.forEach(function (r) { all = all.concat(r.pts); });
          map.fitBounds(L.latLngBounds(all), { paddingTopLeft: [420, 40], paddingBottomRight: [40, 40] });
        }
        if (o.onRoutes) o.onRoutes(summary());
        return summary();
      });
    }

    function routeThreats() {
      var r = state.routes[state.sel];
      if (!r) return [];
      return r.threats.slice().sort(function (x, y) { return x.idx - y.idx; }).map(function (t) {
        var d = describe(t.incident);
        return { along: r.cum[t.idx], label: d.title, place: d.place, when: d.when, id: d.id };
      });
    }

    // ---------- навігація «тут і зараз» ----------
    function navUpdate(ll) {
      var r = state.routes[state.sel], nv = state.nav;
      if (!r || !nv.on) return;
      var best = nv.idx, bd = Infinity, k, d;
      var end = Math.min(r.pts.length, nv.idx + 80);
      for (k = nv.idx; k < end; k++) { d = dist(ll, r.pts[k]); if (d < bd) { bd = d; best = k; } }
      if (bd > 60) {
        for (k = 0; k < r.pts.length; k++) { d = dist(ll, r.pts[k]); if (d < bd) { bd = d; best = k; } }
      }
      nv.idx = best;
      if (bd > 70) {
        nv.off++;
        if (nv.off >= 3 && Date.now() - nv.reAt > 8000 && state.rdest) {
          nv.reAt = Date.now(); nv.off = 0;
          if (o.onReroute) o.onReroute();
          planRoute(ll, state.rdest, state.rmode, true).catch(fail);
          return;
        }
      } else nv.off = 0;

      var remain = Math.max(0, r.dist - r.cum[best]) + (bd > 60 ? bd : 0);
      var info = { remainM: remain, remainSec: r.dur * remain / (r.dist || 1), step: null, arrived: remain < 20 };
      for (k = 0; k < r.steps.length; k++) {
        if (r.steps[k].idx > best) {
          info.step = { text: r.steps[k].text, dist: Math.max(0, r.cum[r.steps[k].idx] - r.cum[best]) };
          break;
        }
      }
      r.threats.forEach(function (t) {
        if (t.alerted) return;
        var ahead = r.cum[t.idx] - r.cum[best];
        if (ahead >= -20 && ahead <= 300) {
          t.alerted = true;
          var dd = describe(t.incident);
          if (o.onThreat) o.onThreat({ label: dd.title, place: dd.place, when: dd.when, ahead: Math.max(0, ahead) });
        }
      });
      drawRoutes();
      if (nv.follow) map.setView(ll, Math.max(map.getZoom(), 17), { animate: true });
      if (info.arrived) { stopSim(); nv.on = false; }
      if (o.onNav) o.onNav(info);
    }
    function startNav() {
      var r = state.routes[state.sel];
      if (!r) return false;
      state.nav = { on: true, idx: 0, off: 0, reAt: 0, follow: true };
      r.threats.forEach(function (t) { t.alerted = false; });
      var real = !!(state.user.ll && dist(state.user.ll, r.pts[0]) < 300);
      var start = real ? state.user.ll : r.pts[0];
      if (!real) setUser(r.pts[0], 10, bearing(r.pts[0], r.pts[Math.min(5, r.pts.length - 1)]));
      map.setView(start, 18);
      drawRoutes();
      navUpdate(start);
      return real;
    }
    function stopNav() {
      stopSim();
      state.nav.on = false;
      drawRoutes();
      var r = state.routes[state.sel];
      if (r) map.fitBounds(L.latLngBounds(r.pts), { paddingTopLeft: [420, 40], paddingBottomRight: [40, 40] });
    }
    function stopSim() { if (state.sim) { clearInterval(state.sim); state.sim = null; } }
    function simulate() {
      var r = state.routes[state.sel];
      if (!r) return;
      if (!state.nav.on) startNav();
      stopSim();
      var pos = r.cum[state.nav.idx] || 0, k = state.nav.idx, total = r.cum[r.cum.length - 1];
      state.sim = setInterval(function () {
        pos = Math.min(total, pos + 9);
        while (k < r.pts.length - 2 && r.cum[k + 1] < pos) k++;
        var a = r.pts[k], b = r.pts[k + 1] || a;
        var seg = (r.cum[k + 1] || r.cum[k]) - r.cum[k] || 1;
        var t = Math.min(1, Math.max(0, (pos - r.cum[k]) / seg));
        fix([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], 6, bearing(a, b), true);
        if (pos >= total) stopSim();
      }, 600);
    }
    function clearRoute() {
      stopSim();
      state.nav.on = false; state.routes = []; state.rfrom = state.rdest = null;
      routeLayer.clearLayers();
    }

    // ---------- вибір точки кліком ----------
    function pickPoint(cb) {
      state.pick = cb;
      el.classList.add("sz-picking");
    }
    function cancelPick() { state.pick = null; el.classList.remove("sz-picking"); }

    function streetName(ll) {
      var url = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&accept-language=uk&lat=" +
        ll[0] + "&lon=" + ll[1];
      return fetch(url).then(function (r) { return r.json(); }).then(function (d) {
        var a = (d && d.address) || {};
        return a.road || a.pedestrian || a.footway || a.neighbourhood || a.suburb || null;
      });
    }

    if (o.interactive) {
      map.on("click", function (e) {
        if (state.pick) {
          var cb = state.pick; cancelPick();
          cb([e.latlng.lat, e.latlng.lng]);
          return;
        }
        if (state.nav.on) return;
        select([e.latlng.lat, e.latlng.lng]);
      });
      map.on("dragstart", function () { state.nav.follow = false; });
    }
    map.on("moveend", function () { if (o.onMove) o.onMove(); });

    var api = {
      map: map,
      reload: function () { return load(true); },
      setProfile: function (p) { state.profile = PROFILES[p] ? p : "all"; render(); },
      setTimeOfDay: function (t) { state.timeOfDay = t || null; render(); },
      setPeriod: function (p) { state.period = p || "all"; render(); },
      setLayers: function (v) {
        if (v.heat !== undefined) state.heat = v.heat;
        if (v.markers !== undefined) state.markers = v.markers;
        render();
      },
      setSafe: setSafe,
      locate: locate,
      getUser: function () { return state.user.ll; },
      recenter: function () { state.nav.follow = true; },
      setPin: setPin,
      pickPoint: pickPoint,
      cancelPick: cancelPick,
      route: function (a, b, mode) { return planRoute(a, b, mode).catch(fail); },
      setRouteMode: function (m) {
        state.rmode = m;
        if (state.rfrom && state.rdest) return planRoute(state.rfrom, state.rdest, m).catch(fail);
      },
      selectRoute: selectRoute,
      routeThreats: routeThreats,
      getRouteEnds: function () { return state.rfrom && state.rdest ? { from: state.rfrom, to: state.rdest } : null; },
      clearRoute: clearRoute,
      startNav: startNav, stopNav: stopNav, simulate: simulate, stopSim: stopSim,
      isSimulating: function () { return !!state.sim; },
      districts: districtStats,
      districtIncidents: districtIncidents,
      showDistrict: showDistrict,
      hideDistricts: hideDistricts,
      select: function (lat, lon, opts) { return select([lat, lon], opts); },
      clearSelection: function () { selLayer.clearLayers(); },
      focusIncident: focusIncident,
      nearIncidents: function (lat, lon, radius, limit) { return nearIncidents([lat, lon], radius || o.radius, limit); },
      streetName: streetName,
      nearby: nearby,
      riskAt: function (lat, lon, radius, allTimes) { return riskAt([lat, lon], radius || o.radius, allTimes); },
      getVisible: visible
    };
    if (o.interactive && o.districtsUrl !== undefined) loadDistricts().catch(function () {});
    return load().catch(function (e) {
      console.error("SafeZone: не вдалося завантажити дані", e);
      if (o.onError) o.onError("Не вдалося завантажити дані карти");
    }).then(function () { return api; });
  }

  global.SafeZoneMap = { init: init, dist: dist, fmt: { duration: fmtDuration, dist: fmtDist } };
})(window);