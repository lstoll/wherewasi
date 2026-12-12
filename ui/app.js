// wherewasi web UI. Plain ES module, no build step; data comes from /api/.
import { Map as MapLibre, Popup, NavigationControl, ScaleControl, LngLatBounds } from "./vendor/maplibre-gl-6.20.0/maplibre-gl.mjs";

const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MAX_DAYS = 45; // the API's range limit
const NEAR_RADII = [100, 250, 1000, 5000, 25000];
const $ = (id) => document.getElementById(id);

// ---- small helpers ----

// el builds DOM. Text is always set as text, never parsed as HTML.
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid != null && kid !== false && kid !== 0 && kid !== "") e.append(kid instanceof Node ? kid : String(kid));
  }
  return e;
}

// Days ("YYYY-MM-DD") are calendar dates in the chosen time zone. Date
// arithmetic on them is done in UTC, where there's no DST to trip over;
// instants (unix seconds) are converted to days and clock times in the zone.
const pad = (n) => String(n).padStart(2, "0");
const dayStr = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parseDay = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (s, n) => { const d = parseDay(s); d.setUTCDate(d.getUTCDate() + n); return dayStr(d); };
const daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 864e5);
const validDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && dayStr(parseDay(s)) === s;
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

// Formatters for calendar days: they get UTC midnights from parseDay.
const fDayLong = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
const fDayShort = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const fDayMed = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
const fDayNoYear = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
const fMonth = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short" });
const fNum = new Intl.NumberFormat();

// Formatters for instants, in the chosen zone. Set by setZone.
let TZ = BROWSER_TZ, fTime, fParts;
function setZone(tz) {
  TZ = tz;
  fTime = new Intl.DateTimeFormat(undefined, { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  fParts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

function zoned(ms) {
  const p = {};
  for (const { type, value } of fParts.formatToParts(ms)) p[type] = Number(value);
  return p;
}
const dayOf = (unix) => { const p = zoned(unix * 1000); return `${p.year}-${pad(p.month)}-${pad(p.day)}`; };
const hourOf = (unix) => { const p = zoned(unix * 1000); return p.hour + p.minute / 60; };
const today = () => dayOf(Date.now() / 1000);
const time = (unix) => fTime.format(unix * 1000);

// startOf returns the instant (ms) a day starts in the chosen zone.
function startOf(day) {
  const wall = parseDay(day).getTime();
  const offset = (ms) => { const p = zoned(ms); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms; };
  let t = wall - offset(wall);
  t = wall - offset(t); // again, in case the offset changed across the guess
  return t;
}
const fmtRange = (a, b) => (a === b ? fDayMed.format(parseDay(a)) : fDayMed.formatRange(parseDay(a), parseDay(b)));

function fmtDur(secs) {
  const m = Math.round(secs / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h >= 24) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

function fmtDist(km) {
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 10) return `${km.toFixed(1)} km`;
  return `${fNum.format(Math.round(km))} km`;
}

const fmtRadius = (m) => (m < 1000 ? `${m} m` : `${m / 1000} km`);

function haversineM(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lng2 - lng1) * r) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

async function api(path, params, signal) {
  const u = new URL(path, location.origin);
  const entries = params instanceof URLSearchParams ? params : Object.entries(params || {});
  for (const [k, v] of entries) u.searchParams.append(k, v);
  let r;
  try {
    r = await fetch(u, { signal, headers: { accept: "application/json" } });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new Error("Couldn't reach the server. If your login expired, reload the page.");
  }
  if (!(r.headers.get("content-type") || "").includes("application/json")) {
    throw new Error("Unexpected response. If your login expired, reload the page.");
  }
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
  return body;
}

// ---- state ----

const saved = (() => { try { return JSON.parse(localStorage.getItem("wherewasi") || "{}"); } catch { return {}; } })();
const ZONES = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return [BROWSER_TZ]; } })();
setZone(ZONES.includes(saved.tz) ? saved.tz : BROWSER_TZ);
const state = {
  from: null, to: null, // selected days, YYYY-MM-DD, inclusive
  year: Number(today().slice(0, 4)), // year shown in the scrubber
  acc: saved.acc || 250,
  raw: !!saved.raw,
  colorBy: saved.colorBy === "day" ? "day" : "time",
  data: null, // last /api/range response
  sel: -1, // selected stay index
};
const saveSettings = () => localStorage.setItem("wherewasi", JSON.stringify({
  acc: state.acc, raw: state.raw, colorBy: state.colorBy, tz: TZ === BROWSER_TZ ? undefined : TZ,
}));

let ov = null; // overview: per-day counts and trips

// ---- map ----

const darkMQ = matchMedia("(prefers-color-scheme: dark)");
const styleURL = () => `https://tiles.openfreemap.org/styles/${darkMQ.matches ? "dark" : "positron"}`;

const TOD_STOPS = [[0, "#4f46e5"], [5, "#4f46e5"], [7.5, "#0d9488"], [12, "#ca8a04"], [16.5, "#ea580c"], [19.5, "#db2777"], [22.5, "#4f46e5"], [24, "#4f46e5"]];
const DAY_COLORS = ["#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#0891b2", "#dc2626", "#65a30d"];
const todExpr = ["interpolate", ["linear"], ["get", "h"], ...TOD_STOPS.flat()];
const lineColor = () => (state.colorBy === "day" ? ["get", "c"] : todExpr);

const map = new MapLibre({
  container: "map",
  style: styleURL(),
  center: [-40, 30],
  zoom: 1.5,
  attributionControl: { compact: true },
  dragRotate: false,
  pitchWithRotate: false,
});
map.touchZoomRotate.disableRotation();
map.addControl(new NavigationControl({ showCompass: false }), "top-right");
map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");

const EMPTY = { type: "FeatureCollection", features: [] };
const geo = { path: EMPTY, pts: EMPTY, checkins: EMPTY, stays: EMPTY, near: EMPTY, matches: EMPTY };

// The map shows either the selected days ("day") or everything matching the
// search filter ("matches").
let mapMode = "day";
const DAY_LAYERS = ["path-gap", "path-casing", "path", "pts", "checkins", "checkins-sel", "checkins-label", "stays-halo", "stays", "stays-sel", "stays-label"];
const MATCH_LAYERS = ["matches", "matches-label"];

function applyMode() {
  if (!map.getLayer("matches")) return;
  for (const id of DAY_LAYERS) {
    map.setLayoutProperty(id, "visibility", mapMode === "day" && (id !== "pts" || state.raw) ? "visible" : "none");
  }
  for (const id of MATCH_LAYERS) map.setLayoutProperty(id, "visibility", mapMode === "matches" ? "visible" : "none");
}

function setMode(mode) {
  if (mode === mapMode) return;
  mapMode = mode;
  applyMode();
  popup?.remove();
  document.body.classList.toggle("matching", mode === "matches");
  updatePeek();
  if (mode === "matches") {
    setMsg("");
    const t = chips.map((c) => `${CHIP_WORD[c.kind]} ${c.name}`).join(" · ");
    $("title").textContent = t.charAt(0).toUpperCase() + t.slice(1);
  } else {
    $("title").textContent = state.title || "";
  }
}

function setGeo(name, fc) {
  geo[name] = fc;
  map.getSource(name)?.setData(fc);
}

function addLayers() {
  for (const [name, data] of Object.entries(geo)) {
    if (!map.getSource(name)) map.addSource(name, { type: "geojson", data });
  }
  const bg = css("--panel"), accent = css("--accent"), checkin = css("--checkin"), text = css("--text");
  const add = (l) => { if (!map.getLayer(l.id)) map.addLayer(l); };
  add({ id: "near-fill", type: "fill", source: "near", paint: { "fill-color": accent, "fill-opacity": 0.08 } });
  add({ id: "near-line", type: "line", source: "near", paint: { "line-color": accent, "line-width": 1.5, "line-dasharray": [2, 2] } });
  add({
    id: "path-gap", type: "line", source: "path", filter: ["==", ["get", "gap"], true],
    layout: { "line-cap": "round" },
    paint: { "line-color": css("--muted"), "line-width": 1.5, "line-dasharray": [1, 3], "line-opacity": 0.8 },
  });
  add({
    id: "path-casing", type: "line", source: "path", filter: ["!=", ["get", "gap"], true],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": bg, "line-width": 6.5, "line-opacity": 0.9 },
  });
  add({
    id: "path", type: "line", source: "path", filter: ["!=", ["get", "gap"], true],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": lineColor(), "line-width": 3.5 },
  });
  add({
    id: "pts", type: "circle", source: "pts", layout: { visibility: state.raw ? "visible" : "none" },
    paint: { "circle-radius": 3, "circle-color": lineColor(), "circle-stroke-color": bg, "circle-stroke-width": 1 },
  });
  add({
    id: "checkins", type: "circle", source: "checkins",
    paint: { "circle-radius": 4.5, "circle-color": bg, "circle-stroke-width": 2.5, "circle-stroke-color": checkin },
  });
  add({
    id: "checkins-sel", type: "circle", source: "checkins", filter: ["==", ["get", "i"], -1],
    paint: { "circle-radius": 10, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": css("--sel") },
  });
  add({
    id: "checkins-label", type: "symbol", source: "checkins", filter: ["!", ["get", "covered"]],
    layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 11.5,
      "text-offset": [0, 1], "text-anchor": "top", "text-max-width": 10, "text-optional": true,
    },
    paint: { "text-color": text, "text-halo-color": bg, "text-halo-width": 1.5 },
  });
  add({
    id: "stays-halo", type: "circle", source: "stays",
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["get", "mins"], 10, 10, 60, 14, 240, 20, 720, 28],
      "circle-color": ["case", ["get", "checkin"], checkin, accent], "circle-opacity": 0.16,
    },
  });
  add({
    id: "stays", type: "circle", source: "stays",
    paint: {
      "circle-radius": 5.5, "circle-color": bg, "circle-stroke-width": 2.5,
      "circle-stroke-color": ["case", ["get", "checkin"], checkin, accent],
    },
  });
  add({
    id: "stays-sel", type: "circle", source: "stays", filter: ["==", ["get", "i"], state.sel],
    paint: { "circle-radius": 11, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": css("--sel") },
  });
  add({
    id: "stays-label", type: "symbol", source: "stays", filter: ["!=", ["get", "name"], ""],
    layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 12,
      "text-offset": [0, 1.2], "text-anchor": "top", "text-max-width": 10, "text-optional": true,
    },
    paint: { "text-color": text, "text-halo-color": bg, "text-halo-width": 1.5 },
  });
  add({
    id: "matches", type: "circle", source: "matches",
    layout: { "circle-sort-key": ["-", ["get", "n"]] }, // small ones on top
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["sqrt", ["get", "n"]], 1, 5, 4, 9, 10, 15, 25, 24],
      "circle-color": checkin, "circle-opacity": 0.5, "circle-stroke-color": checkin, "circle-stroke-width": 1.5,
    },
  });
  add({
    id: "matches-label", type: "symbol", source: "matches",
    layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 11.5,
      "text-offset": [0, 1.1], "text-anchor": "top", "text-max-width": 10, "text-optional": true,
      "symbol-sort-key": ["-", ["get", "n"]], // busiest places win label collisions
    },
    paint: { "text-color": text, "text-halo-color": bg, "text-halo-width": 1.5 },
  });
  applyMode();
}
map.on("style.load", addLayers);

darkMQ.addEventListener("change", () => {
  map.setStyle(styleURL(), { diff: false });
  drawYears();
  drawDays();
});

function dayColor(unix) {
  const i = daysBetween(state.from, dayOf(unix));
  return DAY_COLORS[((i % DAY_COLORS.length) + DAY_COLORS.length) % DAY_COLORS.length];
}

// buildPath splits the points into short lines, one per half hour (or day),
// so each can be coloured. Long jumps with no points between them are drawn
// as dotted "gap" lines.
function buildPath(pts) {
  const lines = [], dots = [];
  let run = null, runProps = null, runKey = "";
  const flush = () => {
    if (run && run.length > 1) lines.push({ type: "Feature", properties: runProps, geometry: { type: "LineString", coordinates: run } });
  };
  for (let i = 0; i < pts.length; i++) {
    const [lng, lat, t, acc] = pts[i];
    const props = { h: hourOf(t), c: dayColor(t), gap: false };
    const key = `${Math.floor(props.h * 2)}|${props.c}`;
    dots.push({ type: "Feature", properties: { ...props, t, acc }, geometry: { type: "Point", coordinates: [lng, lat] } });
    if (i > 0) {
      const [plng, plat, pt] = pts[i - 1];
      if (t - pt > 1800 && haversineM(plat, plng, lat, lng) > 1000) {
        flush();
        lines.push({ type: "Feature", properties: { gap: true }, geometry: { type: "LineString", coordinates: [[plng, plat], [lng, lat]] } });
        run = null;
      } else if (run) {
        run.push([lng, lat]);
      }
    }
    if (!run || key !== runKey) {
      flush();
      run = [[lng, lat]];
      runProps = props;
      runKey = key;
    }
  }
  flush();
  return { lines: { type: "FeatureCollection", features: lines }, dots: { type: "FeatureCollection", features: dots } };
}

// coveredBy reports whether a check-in is the one a stay was named after, so
// it doesn't need its own label or timeline entry.
function coveredBy(d, c) {
  return d.stays.some((s) => s.checkin && s.name === c.venue && c.t >= s.start - 1200 && c.t <= s.end + 300);
}

function buildCheckins(d) {
  return {
    type: "FeatureCollection",
    features: d.checkins.map((c, i) => ({
      type: "Feature",
      properties: { i, name: c.venue, covered: coveredBy(d, c) },
      geometry: { type: "Point", coordinates: [c.lng, c.lat] },
    })),
  };
}

function buildStays(stays) {
  return {
    type: "FeatureCollection",
    features: stays.map((s, i) => ({
      type: "Feature",
      properties: { i, mins: (s.end - s.start) / 60, name: s.name || "", checkin: !!s.checkin },
      geometry: { type: "Point", coordinates: [s.lng, s.lat] },
    })),
  };
}

// fitData zooms to the loaded range, ignoring the odd stray point.
function fitData(d) {
  const coords = [];
  if (d.points.length > 200) {
    const trim = Math.floor(d.points.length * 0.005);
    const lngs = d.points.map((p) => p[0]).sort((a, b) => a - b);
    const lats = d.points.map((p) => p[1]).sort((a, b) => a - b);
    coords.push([lngs[trim], lats[trim]], [lngs[lngs.length - 1 - trim], lats[lats.length - 1 - trim]]);
  } else {
    for (const p of d.points) coords.push([p[0], p[1]]);
  }
  for (const s of d.stays) coords.push([s.lng, s.lat]);
  for (const c of d.checkins) coords.push([c.lng, c.lat]);
  if (!coords.length) return;
  const b = new LngLatBounds(coords[0], coords[0]);
  for (const c of coords) b.extend(c);
  map.fitBounds(b, { padding: { top: 70, bottom: 50, left: 50, right: 60 }, maxZoom: 15.5, duration: 500 });
}

let popup = null;

// markSelected marks one stay or check-in as selected, on the map and in the
// timeline. kind is "stay" or "checkin"; i -1 clears the selection.
function markSelected(kind, i, scroll) {
  state.sel = kind === "stay" ? i : -1;
  if (map.getLayer("stays-sel")) {
    map.setFilter("stays-sel", ["==", ["get", "i"], kind === "stay" ? i : -1]);
    map.setFilter("checkins-sel", ["==", ["get", "i"], kind === "checkin" ? i : -1]);
  }
  for (const li of $("timeline").querySelectorAll("[data-i]")) {
    const on = li.dataset.kind === kind && Number(li.dataset.i) === i;
    li.classList.toggle("sel", on);
    if (on && scroll) li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

function selectStay(i, fromMap) {
  const s = state.data?.stays[i];
  if (!s) return;
  markSelected("stay", i, fromMap);
  popup?.remove();
  popup = new Popup({ closeButton: false, offset: 14, maxWidth: "260px" })
    .setLngLat([s.lng, s.lat])
    .setDOMContent(el("div", { class: "pop" },
      el("strong", { text: s.name || "Unnamed place" }),
      s.guess && el("div", { class: "muted", text: "Guessed from nearby venues" }),
      el("div", { text: `${time(s.start)} – ${time(s.end)} · ${fmtDur(s.end - s.start)}` }),
      s.with?.length && el("div", { text: `with ${s.with.join(", ")}` })))
    .addTo(map);
  if (!fromMap) map.easeTo({ center: [s.lng, s.lat], zoom: Math.max(map.getZoom(), 15), duration: 400 });
}

function selectCheckin(i, fromMap) {
  const c = state.data?.checkins[i];
  if (!c) return;
  markSelected("checkin", i, fromMap);
  popup?.remove();
  popup = new Popup({ closeButton: false, offset: 12, maxWidth: "260px" })
    .setLngLat([c.lng, c.lat])
    .setDOMContent(el("div", { class: "pop" },
      el("strong", { text: c.venue }),
      el("div", { text: [`Checked in ${stamp(c.t, "")}`, c.category].filter(Boolean).join(" · ") }),
      c.with?.length && el("div", { text: `with ${c.with.join(", ")}` })))
    .addTo(map);
  if (!fromMap) map.easeTo({ center: [c.lng, c.lat], zoom: Math.max(map.getZoom(), 15), duration: 400 });
}

function matchPopup(p, lngLat) {
  popup?.remove();
  const chip = { kind: "place", id: p.venueId, name: p.name, lat: lngLat[1], lng: lngLat[0] };
  const already = chips.some((c) => chipKey(c) === chipKey(chip));
  popup = new Popup({ closeButton: false, offset: 12, maxWidth: "260px" })
    .setLngLat(lngLat)
    .setDOMContent(el("div", { class: "pop" },
      el("strong", { text: p.name }),
      el("div", { text: `${fNum.format(p.n)} ${p.n === 1 ? "check-in" : "check-ins"} · ${fmtRange(p.first, p.last)}` }),
      !already && el("button", { type: "button", class: "popbtn", text: "Only here", onclick: () => addChip(chip) })))
    .addTo(map);
}

map.on("click", (e) => {
  if (mapMode === "matches" && map.getLayer("matches")) {
    const f = map.queryRenderedFeatures(e.point, { layers: ["matches"] })[0];
    if (f) {
      matchPopup(f.properties, f.geometry.coordinates);
      return;
    }
  }
  if (mapMode === "day" && map.getLayer("stays")) {
    // Stays first: they sit on top, and a named stay is the better answer.
    const f = map.queryRenderedFeatures(e.point, { layers: ["stays", "checkins", "stays-halo"] })[0];
    if (f) {
      if (f.layer.id === "checkins") selectCheckin(f.properties.i, true);
      else selectStay(f.properties.i, true);
      return;
    }
  }
  openNear(e.lngLat.lng, e.lngLat.lat);
});
for (const layer of ["stays", "stays-halo", "checkins", "matches"]) {
  map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
}

function setMsg(text) {
  $("msg").hidden = !text;
  $("msg").textContent = text || "";
}

function renderLegend() {
  const lg = $("legend");
  if (state.colorBy === "time") {
    const stops = TOD_STOPS.map(([h, c]) => `${c} ${(h / 24) * 100}%`).join(", ");
    const bar = el("div", { class: "bar" });
    bar.style.background = `linear-gradient(to right, ${stops})`;
    lg.replaceChildren(el("div", { text: "Time of day" }), bar,
      el("div", { class: "ticks" }, ["00", "06", "12", "18", "24"].map((t) => el("span", { text: t }))));
    return;
  }
  const n = Math.min(daysBetween(state.from, state.to) + 1, DAY_COLORS.length);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const sw = el("span", { class: "sw" });
    sw.style.background = DAY_COLORS[i];
    rows.push(el("div", {}, sw, fDayNoYear.format(parseDay(addDays(state.from, i)))));
  }
  const more = daysBetween(state.from, state.to) + 1 > DAY_COLORS.length;
  lg.replaceChildren(el("div", { text: more ? "Day (colours repeat)" : "Day" }), el("div", { class: "days" }, rows));
}

// ---- loading a range ----

let loadCtl = null;
let pendingCheckin = null; // {t, venue} to select once the range loads

async function load({ fit = true } = {}) {
  loadCtl?.abort();
  const ctl = (loadCtl = new AbortController());
  setMsg("Loading…");
  let d;
  try {
    d = await api("/api/range", {
      from: new Date(startOf(state.from)).toISOString(),
      to: new Date(startOf(addDays(state.to, 1))).toISOString(),
      acc: state.acc,
    }, ctl.signal);
  } catch (e) {
    if (e.name !== "AbortError") setMsg(e.message);
    return;
  }
  state.data = d;
  state.sel = -1;
  popup?.remove();
  if (map.getLayer("stays-sel")) {
    map.setFilter("stays-sel", ["==", ["get", "i"], -1]);
    map.setFilter("checkins-sel", ["==", ["get", "i"], -1]);
  }

  const { lines, dots } = buildPath(d.points);
  setGeo("path", lines);
  setGeo("pts", dots);
  setGeo("checkins", buildCheckins(d));
  setGeo("stays", buildStays(d.stays));
  renderTimeline();
  renderLegend();

  if (!d.points.length && !d.checkins.length) {
    setMsg(state.from === state.to ? "No location data for this day" : "No location data for these days");
    return;
  }
  setMsg("");
  const want = pendingCheckin;
  pendingCheckin = null;
  const i = want ? d.checkins.findIndex((c) => c.t === want.t && c.venue === want.venue) : -1;
  if (i >= 0) selectCheckin(i, false);
  else if (fit) fitData(d);
}

// ---- timeline ----

const MODE = { walk: "Walk", drive: "Drive", flight: "Flight", travel: "Travel" };

function renderTimeline() {
  const d = state.data;
  const tl = $("timeline");
  const multi = state.from !== state.to;

  const km = d.moves.reduce((a, m) => a + m.km, 0);
  const named = new Set(d.stays.filter((s) => s.name).map((s) => s.name));
  $("stats").replaceChildren(...[
    el("span", {}, el("b", { text: fNum.format(d.stays.length) }), d.stays.length === 1 ? " stop" : " stops"),
    el("span", {}, el("b", { text: fmtDist(km) }), " moving"),
    el("span", {}, el("b", { text: fNum.format(d.checkins.length) }), d.checkins.length === 1 ? " check-in" : " check-ins"),
    el("span", {}, el("b", { text: fNum.format(d.points.length) }), " points"),
    named.size > 0 && multi && el("span", {}, el("b", { text: fNum.format(named.size) }), " named places"),
    d.sampled && el("span", { class: "note", text: "Lots of points in this range, so the map shows a sample of them." }),
  ].filter(Boolean));

  // Check-ins that didn't get matched to a stay still deserve a line.
  const items = [
    ...d.stays.map((s, i) => ({ kind: "stay", t: s.start, s, i })),
    ...d.moves.map((m) => ({ kind: "move", t: m.start + 0.5, m })),
    ...d.checkins.map((c, i) => ({ kind: "checkin", t: c.t, c, i })).filter((it) => !coveredBy(d, it.c)),
  ].sort((a, b) => a.t - b.t);

  if (!items.length) {
    tl.replaceChildren(el("li", { class: "empty", text: d.points.length ? "Points, but no stops long enough to show." : "Nothing recorded." }));
    updatePeek();
    return;
  }

  const out = [];
  let lastDay = null;
  for (const it of items) {
    const day = listedDay(it.t);
    if (multi && day !== lastDay && it.kind !== "move") {
      out.push(el("li", { class: "day", text: fDayNoYear.format(parseDay(day)) }));
      lastDay = day;
    }
    if (it.kind === "stay") out.push(stayItem(it.s, it.i));
    else if (it.kind === "move") {
      const m = it.m;
      out.push(el("li", { class: "move", text: `${MODE[m.mode] || m.mode} · ${fmtDist(m.km)} · ${fmtDur(m.end - m.start)}` }));
    } else out.push(checkinItem(it.c, it.i));
  }
  tl.replaceChildren(...out);
  tl.parentElement.scrollTop = 0;
  updatePeek();
}

// listedDay is the day an item is listed under: the day it started, or the
// first day of the range for things that started before it.
function listedDay(unix) {
  const d = dayOf(unix);
  return d < state.from ? state.from : d;
}

// stamp shows a time, with the date too if it isn't the day it's listed under.
function stamp(unix, listedDay) {
  const day = dayOf(unix);
  return day === listedDay ? time(unix) : `${fDayNoYear.format(parseDay(day))} ${time(unix)}`;
}

function stayItem(s, i) {
  const listed = listedDay(s.start);
  const name = s.name
    ? el("div", { class: s.guess ? "name guess" : "name" },
      s.guess ? `Near ${s.name}` : s.name,
      s.checkin && el("span", { class: "tag", text: "check-in" }))
    : el("div", { class: "name none", text: "Unnamed place" });
  const sub = [s.category, s.with?.length && `with ${s.with.join(", ")}`, !s.name && `${s.lat.toFixed(4)}, ${s.lng.toFixed(4)}`].filter(Boolean).join(" · ");
  return el("li", { class: s.checkin ? "stay ci" : "stay", "data-kind": "stay", "data-i": i, onclick: () => selectStay(i, false) },
    el("div", { class: "t", text: `${stamp(s.start, listed)} – ${stamp(s.end, listed)} · ${fmtDur(s.end - s.start)}` }),
    name,
    sub && el("div", { class: "sub", text: sub }));
}

function checkinItem(c, i) {
  return el("li", { class: "checkin", "data-kind": "checkin", "data-i": i, onclick: () => selectCheckin(i, false) },
    el("div", { class: "t", text: `${time(c.t)} · check-in` }),
    el("div", { class: "name", text: c.venue }),
    (c.category || c.with?.length) && el("div", { class: "sub", text: [c.category, c.with?.length && `with ${c.with.join(", ")}`].filter(Boolean).join(" · ") }));
}

// ---- selection ----

function selectRange(a, b, opts = {}) {
  if (a > b) [a, b] = [b, a];
  if (daysBetween(a, b) >= MAX_DAYS) b = addDays(a, MAX_DAYS - 1);
  state.from = a;
  state.to = b;
  const ya = parseDay(a).getUTCFullYear(), yb = parseDay(b).getUTCFullYear();
  if (state.year < ya || state.year > yb) state.year = ya;

  const title = a === b ? fDayLong.format(parseDay(a)) : fmtRange(a, b);
  $("title").textContent = title;
  document.title = `${title} · wherewasi`;
  state.title = title;
  setMode("day");
  $("pick").value = a;
  history.replaceState(null, "", a === b ? `?d=${a}` : `?from=${a}&to=${b}`);
  showInWindow(a);
  drawYears();
  drawDays();
  load(opts);
}

function shift(dir) {
  const len = daysBetween(state.from, state.to) + 1;
  selectRange(addDays(state.from, dir * len), addDays(state.to, dir * len));
}

$("prev").addEventListener("click", () => shift(-1));
$("next").addEventListener("click", () => shift(1));
$("pick").addEventListener("change", (e) => { if (validDay(e.target.value)) selectRange(e.target.value, e.target.value); });

$("acc").value = String(state.acc);
$("acc").addEventListener("change", (e) => { state.acc = Number(e.target.value); saveSettings(); load({ fit: false }); });
$("raw").checked = state.raw;
$("raw").addEventListener("change", (e) => {
  state.raw = e.target.checked;
  saveSettings();
  applyMode();
});
const zoneSel = $("tz");
zoneSel.replaceChildren(
  el("option", { value: "", text: `Time zone: this device (${BROWSER_TZ})` }),
  ...ZONES.map((z) => el("option", { value: z, text: z.replaceAll("_", " ") })));
zoneSel.value = TZ === BROWSER_TZ ? "" : TZ;
zoneSel.addEventListener("change", async () => {
  setZone(zoneSel.value || BROWSER_TZ);
  saveSettings();
  try {
    await loadOverview();
  } catch (e) {
    setMsg(e.message);
  }
  if (near) openNear(near.lng, near.lat, near.r);
  selectRange(state.from, state.to, { fit: false });
});

$("colorby").value = state.colorBy;
$("colorby").addEventListener("change", (e) => {
  state.colorBy = e.target.value;
  saveSettings();
  if (map.getLayer("path")) {
    map.setPaintProperty("path", "line-color", lineColor());
    map.setPaintProperty("pts", "circle-color", lineColor());
  }
  renderLegend();
});

// ---- near here ----

let nearCtl = null;
let near = null; // {lng, lat, r}

function circle(lng, lat, r) {
  const ring = [];
  const dLat = r / 111320, dLng = r / (111320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  for (let k = 0; k <= 72; k++) {
    const a = (k / 72) * 2 * Math.PI;
    ring.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }] };
}

function closeNear() {
  nearCtl?.abort();
  near = null;
  $("near").hidden = true;
  setGeo("near", EMPTY);
}

async function openNear(lng, lat, r = near?.r || 250) {
  near = { lng, lat, r };
  setGeo("near", circle(lng, lat, r));
  const panel = $("near");
  const body = el("div", { class: "summary", text: "Looking…" });
  panel.replaceChildren(
    el("header", {}, el("b", { text: "When was I near here?" }), el("button", { class: "x", type: "button", "aria-label": "Close", text: "×", onclick: closeNear })),
    el("span", { class: "meta", text: `${lat.toFixed(5)}, ${lng.toFixed(5)}` }),
    el("div", { class: "chips" }, NEAR_RADII.map((rr) => el("button", {
      type: "button", "aria-pressed": rr === r ? "true" : "false", text: fmtRadius(rr), onclick: () => openNear(lng, lat, rr),
    }))),
    body,
  );
  panel.hidden = false;

  nearCtl?.abort();
  const ctl = (nearCtl = new AbortController());
  let res;
  try {
    res = await api("/api/near", { lat, lng, r, tz: TZ }, ctl.signal);
  } catch (e) {
    if (e.name !== "AbortError") body.textContent = e.message;
    return;
  }
  if (!res.days) {
    body.textContent = `Never within ${fmtRadius(r)} of here.`;
    return;
  }
  const visits = res.spans.length;
  body.replaceWith(...[
    el("div", { class: "summary" },
      el("b", { text: `${fNum.format(res.days)} ${res.days === 1 ? "day" : "days"}` }),
      res.more ? `, the latest ${fNum.format(visits)} visits shown` : `, ${fNum.format(visits)} ${visits === 1 ? "visit" : "visits"}`),
    res.places.length > 0 && el("div", { class: "places", text: `Checked in at ${res.places.map((p) => `${p.name} (${p.n})`).join(", ")}` }),
    el("ol", {}, res.spans.map((s) => el("li", {}, el("button", {
      type: "button",
      onclick: () => selectRange(s.from, s.to),
    }, fmtRange(s.from, s.to), el("span", { class: "meta", text: s.days === 1 ? "1 day" : `${s.days} days${s.days > MAX_DAYS ? ` (opens the first ${MAX_DAYS})` : ""}` }))))),
  ].filter(Boolean));
}

// ---- search ----

let searchCtl = null, searchTimer = 0, searchItems = [], searchIdx = -1;
const q = $("q"), results = $("results");

function closeSearch() {
  results.hidden = true;
  q.setAttribute("aria-expanded", "false");
  searchItems = [];
  searchIdx = -1;
}

function highlight(i) {
  searchIdx = i;
  searchItems.forEach((b, k) => b.classList.toggle("on", k === i));
  searchItems[i]?.scrollIntoView({ block: "nearest" });
}

async function runSearch() {
  const text = q.value.trim();
  if (text.length < 2) return closeSearch();
  searchCtl?.abort();
  const ctl = (searchCtl = new AbortController());
  let res;
  try {
    res = await api("/api/search", { q: text }, ctl.signal);
  } catch (e) {
    if (e.name === "AbortError") return;
    res = null;
    results.replaceChildren(el("div", { class: "none", text: e.message }));
  }
  if (res) {
    const item = (chip, meta) => el("button", { type: "button", role: "option", onclick: () => addChip(chip) },
      chip.name, el("span", { class: "meta", text: meta }));
    const fresh = (c) => !chips.some((x) => chipKey(x) === chipKey(c));
    const people = res.people.map((p) => ({ kind: "person", id: p.id, name: p.name, hit: p })).filter(fresh);
    const places = res.places.map((p) => ({ kind: "place", id: p.id, name: p.name, lat: p.lat, lng: p.lng, hit: p })).filter(fresh);
    const trips = res.trips.map((t) => ({ kind: "trip", name: t.name, from: t.start, to: t.end, hit: t })).filter(fresh);
    const sections = [];
    if (people.length) {
      sections.push(el("h2", { text: "People" }), people.map((c) => item(c,
        `${fNum.format(c.hit.n)} check-ins · last ${fDayMed.format(parseDay(dayOf(c.hit.last)))}`)));
    }
    if (places.length) {
      sections.push(el("h2", { text: "Places" }), places.map((c) => item(c,
        [c.hit.where, `${fNum.format(c.hit.n)} check-ins`].filter(Boolean).join(" · "))));
    }
    if (trips.length) {
      sections.push(el("h2", { text: "Trips" }), trips.map((c) => item(c,
        [fmtRange(c.from, c.to), c.hit.where].filter(Boolean).join(" · "))));
    }
    results.replaceChildren(...(sections.length ? sections.flat() : [el("div", { class: "none", text: "No matches" })]));
    searchItems = [...results.querySelectorAll("button")];
    searchIdx = -1;
  }
  results.hidden = false;
  q.setAttribute("aria-expanded", "true");
}

q.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 180); });
q.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" && searchItems.length) { e.preventDefault(); highlight((searchIdx + 1) % searchItems.length); }
  else if (e.key === "ArrowUp" && searchItems.length) { e.preventDefault(); highlight((searchIdx - 1 + searchItems.length) % searchItems.length); }
  else if (e.key === "Enter" && searchItems.length) { e.preventDefault(); searchItems[Math.max(0, searchIdx)].click(); }
  else if (e.key === "Escape") { closeSearch(); q.blur(); }
  else if (e.key === "Backspace" && q.value === "" && chips.length) { removeChip(chips.length - 1); }
});
q.addEventListener("focus", () => { if (searchItems.length) { results.hidden = false; q.setAttribute("aria-expanded", "true"); } });
document.addEventListener("pointerdown", (e) => { if (!(e.target instanceof Element && e.target.closest(".search"))) closeSearch(); });

document.addEventListener("keydown", (e) => {
  if ((e.target instanceof Element && e.target.closest("input, select, textarea")) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "ArrowLeft") { e.preventDefault(); shift(-1); }
  else if (e.key === "ArrowRight") { e.preventDefault(); shift(1); }
  else if (e.key === "Escape") { closeNear(); popup?.remove(); }
  else if (e.key === "/") { e.preventDefault(); q.focus(); }
});

// ---- combined filters ----
// Picking search results builds up a filter: check-ins at any of the chosen
// places, with all of the chosen people, during any of the chosen trips.

const chips = [];
let filterCtl = null;
let matches = null; // {checkins, more, days: Set, years: Map}
let matchSel = -1;

const CHIP_WORD = { person: "with", place: "at", trip: "during" };
const chipKey = (c) => (c.kind === "trip" ? `trip:${c.from}:${c.to}:${c.name}` : `${c.kind}:${c.id}`);

function addChip(c) {
  delete c.hit;
  if (!chips.some((x) => chipKey(x) === chipKey(c))) chips.push(c);
  q.value = "";
  closeSearch();
  q.focus();
  chipsChanged();
}

function removeChip(i) {
  chips.splice(i, 1);
  chipsChanged();
}

function chipsChanged() {
  $("chips").replaceChildren(...chips.map((c, i) => el("span", { class: "chip", title: `${CHIP_WORD[c.kind]} ${c.name}` },
    el("span", { class: "k", text: CHIP_WORD[c.kind] }),
    el("span", { class: "n", text: c.name }),
    el("button", { type: "button", "aria-label": `Remove ${c.name}`, text: "×", onclick: () => { removeChip(i); q.focus(); } }))));
  q.placeholder = chips.length ? "Add a person, place or trip" : "Search people, places, trips";
  document.body.classList.toggle("has-chips", chips.length > 0);
  runFilter();
}

function showTab(name) {
  $("tab-matches").setAttribute("aria-selected", String(name === "matches"));
  $("tab-day").setAttribute("aria-selected", String(name === "day"));
  $("matches").hidden = name !== "matches";
  $("daypane").hidden = name !== "day";
}
$("tab-matches").addEventListener("click", () => {
  showTab("matches");
  if (matches) {
    setMode("matches");
    fitMatches();
  }
});
$("tab-day").addEventListener("click", () => {
  showTab("day");
  if (mapMode !== "day") {
    setMode("day");
    if (state.data) fitData(state.data);
  }
});

// buildMatches puts one marker per venue, sized by the number of matches.
function buildMatches(checkins) {
  const byVenue = new Map();
  for (const c of checkins) {
    const d = dayOf(c.t);
    const v = byVenue.get(c.venueId);
    if (v) {
      v.properties.n++;
      if (d < v.properties.first) v.properties.first = d;
      if (d > v.properties.last) v.properties.last = d;
    } else {
      byVenue.set(c.venueId, {
        type: "Feature",
        properties: { venueId: c.venueId, name: c.venue, n: 1, first: d, last: d },
        geometry: { type: "Point", coordinates: [c.lng, c.lat] },
      });
    }
  }
  return { type: "FeatureCollection", features: [...byVenue.values()] };
}

function fitMatches() {
  const fs = geo.matches.features;
  if (!fs.length) return;
  const b = new LngLatBounds(fs[0].geometry.coordinates, fs[0].geometry.coordinates);
  for (const f of fs) b.extend(f.geometry.coordinates);
  map.fitBounds(b, { padding: { top: 80, bottom: 50, left: 60, right: 60 }, maxZoom: 15, duration: 600 });
}

async function runFilter() {
  filterCtl?.abort();
  if (!chips.length) {
    matches = null;
    setGeo("matches", EMPTY);
    $("tabs").hidden = true;
    showTab("day");
    if (mapMode !== "day") {
      setMode("day");
      if (state.data) fitData(state.data);
    }
    drawYears();
    drawDays();
    return;
  }
  const params = new URLSearchParams();
  for (const c of chips) {
    if (c.kind === "person") params.append("person", c.id);
    else if (c.kind === "place") params.append("venue", c.id);
    else params.append("range", `${new Date(startOf(c.from)).toISOString()}/${new Date(startOf(addDays(c.to, 1))).toISOString()}`);
  }
  $("tabs").hidden = false;
  $("tab-matches").textContent = "Matches";
  showTab("matches");
  $("matches").replaceChildren(el("div", { class: "empty", text: "Looking…" }));

  const ctl = (filterCtl = new AbortController());
  let res;
  try {
    res = await api("/api/checkins", params, ctl.signal);
  } catch (e) {
    if (e.name !== "AbortError") $("matches").replaceChildren(el("div", { class: "empty", text: e.message }));
    return;
  }
  const days = new Set(), years = new Map();
  for (const c of res.checkins) {
    const d = dayOf(c.t);
    if (!days.has(d)) {
      days.add(d);
      const y = Number(d.slice(0, 4));
      years.set(y, (years.get(y) || 0) + 1);
    }
  }
  matches = { ...res, days, years };
  setGeo("matches", buildMatches(res.checkins));
  if (mapMode === "matches") setMode("day"); // so the title picks up the new chips
  setMode("matches");
  fitMatches();
  if (sheetState === "peek") setSheet("half");
  matchSel = -1;
  renderMatches();
  drawYears();
  drawDays();
}

function renderMatches() {
  const { checkins, more, days } = matches;
  $("tab-matches").textContent = `Matches (${fNum.format(checkins.length)}${more ? "+" : ""})`;

  const acts = [];
  for (const c of chips) {
    if (c.kind === "trip") {
      acts.push(el("button", { type: "button", text: `Show ${c.name}`, onclick: () => { selectRange(c.from, c.to); showTab("day"); } }));
    } else if (c.kind === "place") {
      acts.push(el("button", {
        type: "button", text: `All times near ${c.name}`,
        onclick: () => { map.flyTo({ center: [c.lng, c.lat], zoom: 16 }); openNear(c.lng, c.lat, 100); },
      }));
    }
  }

  let head;
  if (!checkins.length) {
    head = el("div", { class: "head" }, "No check-ins match all of these.",
      chips.some((c) => c.kind === "person") && el("div", { class: "sub", text: "People only count when they were tagged on a check-in." }));
  } else {
    const newest = dayOf(checkins[0].t), oldest = dayOf(checkins[checkins.length - 1].t);
    head = el("div", { class: "head" },
      el("b", { text: `${fNum.format(checkins.length)}${more ? "+" : ""} ${checkins.length === 1 ? "check-in" : "check-ins"}` }),
      ` on ${fNum.format(days.size)} ${days.size === 1 ? "day" : "days"}`,
      el("div", { text: fmtRange(oldest, newest) }),
      more && el("div", { text: "Showing the most recent ones." }));
  }
  if (acts.length) head.append(el("div", { class: "acts" }, acts));

  const items = [];
  let year = null;
  checkins.forEach((c, i) => {
    const d = dayOf(c.t), y = d.slice(0, 4);
    if (y !== year) {
      items.push(el("li", { class: "yr", text: y }));
      year = y;
    }
    items.push(el("li", { class: "m", "data-m": i, onclick: () => openMatch(i) },
      el("div", { class: "t", text: `${fDayNoYear.format(parseDay(d))} · ${time(c.t)}` }),
      el("div", { class: "name", text: c.venue }),
      c.with?.length && el("div", { class: "sub", text: `with ${c.with.join(", ")}` })));
  });
  $("matches").replaceChildren(head, el("ol", {}, items));
  updatePeek();
}

function openMatch(i) {
  const c = matches?.checkins[i];
  if (!c) return;
  matchSel = i;
  for (const li of $("matches").querySelectorAll(".m")) li.classList.toggle("sel", Number(li.dataset.m) === i);
  const d = dayOf(c.t);
  if (state.from === d && state.to === d && state.data) {
    setMode("day");
    const k = state.data.checkins.findIndex((x) => x.t === c.t && x.venue === c.venue);
    if (k >= 0) selectCheckin(k, false);
    setSheet("peek");
    return;
  }
  pendingCheckin = { t: c.t, venue: c.venue };
  setSheet("peek");
  selectRange(d, d);
}

// ---- scrubber ----

const yearsC = $("years"), daysC = $("days"), tip = $("tip");
const TRIP_H = 17, BAR_TOP = 21, BAR_H = 52, MONTH_Y = 88;

function buildOverview(o) {
  const byDay = new Map(o.days.map((d) => [d.d, d]));
  const yearTotals = new Map();
  let maxN = 1, lastDay = null;
  for (const d of o.days) {
    maxN = Math.max(maxN, d.n);
    const y = Number(d.d.slice(0, 4));
    yearTotals.set(y, (yearTotals.get(y) || 0) + d.n);
    if (d.n > 0) lastDay = d.d;
  }
  const thisYear = Number(today().slice(0, 4));
  const firstYear = o.days.length ? Number(o.days[0].d.slice(0, 4)) : thisYear;
  const lastYear = Math.max(thisYear, o.days.length ? Number(o.days[o.days.length - 1].d.slice(0, 4)) : thisYear);
  return { byDay, trips: o.trips, maxN, yearTotals, firstYear, lastYear, lastDay };
}

function sizeCanvas(c) {
  const r = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  c.width = Math.round(r.width * dpr);
  c.height = Math.round(r.height * dpr);
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return [g, r.width, r.height];
}

function yearAt(x) {
  const n = ov.lastYear - ov.firstYear + 1;
  return ov.firstYear + Math.min(n - 1, Math.max(0, Math.floor((x / yearsC.clientWidth) * n)));
}

function drawYears() {
  if (!ov) return;
  const [g, w, h] = sizeCanvas(yearsC);
  const n = ov.lastYear - ov.firstYear + 1, cw = w / n;
  const max = Math.max(1, ...ov.yearTotals.values());
  const selYear = state.from ? parseDay(state.from).getUTCFullYear() : null;
  g.font = "11px system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  for (let i = 0; i < n; i++) {
    const y = ov.firstYear + i, x = i * cw, total = ov.yearTotals.get(y) || 0;
    g.globalAlpha = total ? 0.12 + 0.5 * (Math.log(total + 1) / Math.log(max + 1)) : 0.04;
    g.fillStyle = css("--accent");
    g.fillRect(x + 1, 2, cw - 2, h - 4);
    g.globalAlpha = 1;
    if (y === state.year) {
      g.strokeStyle = css("--accent");
      g.lineWidth = 2;
      g.strokeRect(x + 2, 3, cw - 4, h - 6);
    }
    g.fillStyle = y === state.year ? css("--text") : css("--muted");
    g.font = `${y === state.year ? "600 " : ""}11px system-ui, sans-serif`;
    g.fillText(cw >= 36 ? String(y) : `'${String(y).slice(2)}`, x + cw / 2, h / 2 + 0.5);
    if (matches?.years.get(y)) {
      g.fillStyle = css("--checkin");
      g.beginPath();
      g.arc(x + cw - 6, 6, 2.5, 0, 2 * Math.PI);
      g.fill();
    }
    if (y === selYear && y !== state.year) {
      g.fillStyle = css("--sel");
      g.beginPath();
      g.arc(x + cw / 2, h - 3, 2, 0, 2 * Math.PI);
      g.fill();
    }
  }
}

const yearStart = () => `${state.year}-01-01`;
const daysInYear = () => (isLeap(state.year) ? 366 : 365);

// The day row shows a window of the year: all of it on wide screens, a few
// months on phones (so a tap can hit a day), panned by swiping.
const narrowMQ = matchMedia("(max-width: 820px)");
const isNarrow = () => narrowMQ.matches;
let winStart = 0;
const winLen = () => (isNarrow() ? Math.min(daysInYear(), Math.max(28, Math.round(daysC.clientWidth / 4.5))) : daysInYear());
const clampWin = () => { winStart = Math.max(0, Math.min(daysInYear() - winLen(), winStart)); };
const dayX = (i, w) => ((i - winStart) / winLen()) * w;
const idxAtX = (x) => Math.min(daysInYear() - 1, Math.max(0, winStart + Math.floor((x / daysC.clientWidth) * winLen())));
const dayAtX = (x) => addDays(yearStart(), idxAtX(x));

// showInWindow pans so day is visible, if it's in the scrubber's year.
function showInWindow(day) {
  const i = daysBetween(yearStart(), day), L = winLen();
  if (i < 0 || i >= daysInYear()) return;
  if (i < winStart || i >= winStart + L) winStart = i - Math.floor(L / 2);
  clampWin();
}

let drag = null; // {a, b} while picking a range

function tripsInYear() {
  const a = yearStart(), b = `${state.year}-12-31`;
  return ov.trips.filter((t) => t.end >= a && t.start <= b);
}

function tripAt(x, y) {
  if (y > TRIP_H + 1) return null;
  const w = daysC.clientWidth, ys = yearStart();
  return tripsInYear().find((t) => {
    const x0 = dayX(daysBetween(ys, t.start), w), x1 = dayX(daysBetween(ys, t.end) + 1, w);
    return x >= x0 - 2 && x <= x1 + 2;
  }) || null;
}

function drawDays() {
  if (!ov) return;
  clampWin();
  const [g, w] = sizeCanvas(daysC);
  const L = winLen(), lo = winStart, hi = winStart + L, step = w / L, ys = yearStart();
  const from = drag ? (drag.a < drag.b ? drag.a : drag.b) : state.from;
  const to = drag ? (drag.a < drag.b ? drag.b : drag.a) : state.to;
  const ia = daysBetween(ys, from), ib = daysBetween(ys, to);

  // selection band
  if (ib >= lo && ia < hi) {
    const x0 = dayX(Math.max(lo, ia), w), x1 = dayX(Math.min(hi, ib + 1), w);
    g.fillStyle = css("--accent-soft");
    g.fillRect(x0, 0, Math.max(2, x1 - x0), MONTH_Y - 6);
  }

  // trips
  g.font = "600 10.5px system-ui, sans-serif";
  g.textBaseline = "middle";
  g.textAlign = "left";
  for (const t of tripsInYear()) {
    const ta = daysBetween(ys, t.start), tb = daysBetween(ys, t.end) + 1;
    if (tb <= lo || ta >= hi) continue;
    const x0 = dayX(Math.max(lo, ta), w), x1 = dayX(Math.min(hi, tb), w);
    const tw = Math.max(3, x1 - x0);
    g.fillStyle = css("--trip");
    g.beginPath();
    g.roundRect(x0, 1, tw, TRIP_H - 2, 3);
    g.fill();
    if (tw > 26) {
      g.save();
      g.beginPath();
      g.rect(x0 + 4, 0, tw - 8, TRIP_H);
      g.clip();
      g.fillStyle = css("--trip-text");
      g.fillText(t.name, x0 + 4, TRIP_H / 2);
      g.restore();
    }
  }

  // days matching the search filter
  const hit = css("--checkin");
  const bw = step > 3 ? step - 1 : Math.max(1, step);
  if (matches) {
    g.globalAlpha = 0.3;
    g.fillStyle = hit;
    for (let i = lo; i < hi; i++) {
      if (matches.days.has(addDays(ys, i))) g.fillRect(dayX(i, w), BAR_TOP, Math.max(2, bw), BAR_H);
    }
    g.globalAlpha = 1;
  }

  // bars
  const logMax = Math.log(ov.maxN + 1), bar = css("--bar"), accent = css("--accent");
  for (let i = lo; i < hi; i++) {
    const d = ov.byDay.get(addDays(ys, i));
    if (!d || !d.n) continue;
    const bh = Math.max(2, (Math.log(d.n + 1) / logMax) * BAR_H);
    g.fillStyle = i >= ia && i <= ib ? accent : matches?.days.has(addDays(ys, i)) ? hit : bar;
    g.fillRect(dayX(i, w), BAR_TOP + BAR_H - bh, bw, bh);
  }

  // today
  const it = daysBetween(ys, today());
  if (it >= lo && it < hi) {
    g.fillStyle = css("--sel");
    g.fillRect(dayX(it, w), BAR_TOP - 2, 1.5, BAR_H + 4);
  }

  // months, and weeks when zoomed in
  g.font = "11px system-ui, sans-serif";
  g.textAlign = "left";
  g.fillStyle = css("--muted");
  g.strokeStyle = css("--line");
  g.lineWidth = 1;
  const firstShown = [];
  for (let m = 0; m < 12; m++) {
    const first = `${state.year}-${pad(m + 1)}-01`;
    const i = daysBetween(ys, first);
    if (i < lo || i >= hi) continue;
    firstShown.push(i);
    const x = Math.round(dayX(i, w)) + 0.5;
    g.beginPath();
    g.moveTo(x, BAR_TOP + BAR_H + 1);
    g.lineTo(x, BAR_TOP + BAR_H + 6);
    g.stroke();
    g.fillText(fMonth.format(parseDay(first)), x + 3, MONTH_Y);
  }
  // keep the month we're part-way through labelled at the left edge
  if (!firstShown.includes(lo) && (firstShown.length === 0 || dayX(firstShown[0], w) > 34)) {
    g.fillText(fMonth.format(parseDay(addDays(ys, lo))), 3, MONTH_Y);
  }
  if (step >= 3) {
    g.globalAlpha = 0.6;
    for (let i = lo; i < hi; i++) {
      if (parseDay(addDays(ys, i)).getUTCDay() !== 1) continue; // Mondays
      const x = Math.round(dayX(i, w)) + 0.5;
      g.beginPath();
      g.moveTo(x, BAR_TOP + BAR_H + 1);
      g.lineTo(x, BAR_TOP + BAR_H + 3);
      g.stroke();
    }
    g.globalAlpha = 1;
  }
}

function showTip(x, text) {
  tip.textContent = text;
  tip.hidden = false;
  const fw = tip.parentElement.clientWidth, tw = tip.offsetWidth;
  tip.style.left = `${Math.min(fw - tw / 2 - 4, Math.max(tw / 2 + 4, x))}px`;
}

function localX(e, c) {
  const r = c.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top, r.left - c.parentElement.getBoundingClientRect().left];
}

function dayTip(d, t) {
  const c = ov.byDay.get(d);
  const parts = [fDayShort.format(parseDay(d)), c ? `${fNum.format(c.n)} points` : "no data"];
  if (c?.c) parts.push(`${c.c} check-ins`);
  if (drag && drag.a !== drag.b) parts.push(`${Math.abs(daysBetween(drag.a, drag.b)) + 1} days`);
  const trip = t || ov.trips.find((tr) => d >= tr.start && d <= tr.end);
  if (trip) parts.push(trip.name);
  return parts.join(" · ");
}

// tripTip describes a trip, for hovering its band: short trips have no room
// for a label.
function tripTip(t) {
  const days = daysBetween(t.start, t.end) + 1;
  return [t.name, fmtRange(t.start, t.end), days === 1 ? "1 day" : `${days} days`, t.where].filter(Boolean).join(" · ");
}

function extendDrag(d) {
  let b = d;
  if (Math.abs(daysBetween(drag.a, b)) >= MAX_DAYS) b = addDays(drag.a, Math.sign(daysBetween(drag.a, b)) * (MAX_DAYS - 1));
  if (b !== drag.b) { drag.b = b; drawDays(); }
}

yearsC.addEventListener("click", (e) => {
  if (!ov) return;
  state.year = yearAt(localX(e, yearsC)[0]);
  winStart = 0;
  if (state.from.startsWith(String(state.year))) showInWindow(state.from);
  else if (String(state.year) === today().slice(0, 4)) showInWindow(today());
  drawYears();
  drawDays();
});
yearsC.addEventListener("pointermove", (e) => {
  if (!ov || e.pointerType !== "mouse") return;
  const [x, , off] = localX(e, yearsC);
  const y = yearAt(x);
  showTip(x + off, `${y} · ${fNum.format(ov.yearTotals.get(y) || 0)} points`);
});
yearsC.addEventListener("pointerleave", () => { tip.hidden = true; });

// Mouse: click a day, or drag across a range. Touch: tap a day, swipe to
// pan, or long-press and then drag for a range.
let touch = null; // {x, win, moved, timer, id}
const LONG_PRESS = 350;

daysC.addEventListener("pointerdown", (e) => {
  if (!ov || e.button !== 0) return;
  const [x, y, off] = localX(e, daysC);
  daysC.setPointerCapture(e.pointerId);
  if (e.pointerType === "mouse") {
    const t = tripAt(x, y);
    if (t) {
      selectRange(t.start, t.end);
      return;
    }
    const d = dayAtX(x);
    drag = { a: d, b: d };
    drawDays();
    return;
  }
  touch = {
    x, y, win: winStart, moved: false, id: e.pointerId,
    timer: setTimeout(() => {
      if (!touch || touch.moved) return;
      const d = dayAtX(touch.x);
      drag = { a: d, b: d };
      navigator.vibrate?.(10);
      showTip(touch.x + off, dayTip(d));
      drawDays();
    }, LONG_PRESS),
  };
});

daysC.addEventListener("pointermove", (e) => {
  if (!ov) return;
  const [x, y, off] = localX(e, daysC);
  if (e.pointerType === "mouse") {
    if (drag) extendDrag(dayAtX(x));
    const t = tripAt(x, y);
    daysC.style.cursor = t ? "pointer" : "crosshair";
    showTip(x + off, t && !drag ? tripTip(t) : dayTip(dayAtX(x), t));
    return;
  }
  if (!touch || e.pointerId !== touch.id) return;
  if (drag) {
    extendDrag(dayAtX(x));
    showTip(x + off, dayTip(drag.b));
    return;
  }
  const dx = x - touch.x;
  if (!touch.moved && Math.abs(dx) < 6) return;
  touch.moved = true;
  clearTimeout(touch.timer);
  winStart = touch.win - Math.round((dx / daysC.clientWidth) * winLen());
  drawDays();
});

function endTouch(e, cancelled) {
  if (!touch || e.pointerId !== touch.id) return;
  clearTimeout(touch.timer);
  const t = touch;
  touch = null;
  if (drag) {
    const { a, b } = drag;
    drag = null;
    setTimeout(() => { tip.hidden = true; }, 1200);
    if (!cancelled) selectRange(a, b);
    else drawDays();
    return;
  }
  if (cancelled || t.moved) return;
  const trip = tripAt(t.x, t.y);
  if (trip) selectRange(trip.start, trip.end);
  else {
    const d = dayAtX(t.x);
    selectRange(d, d);
  }
}

daysC.addEventListener("pointerup", (e) => {
  if (e.pointerType !== "mouse") return endTouch(e, false);
  if (!drag) return;
  const { a, b } = drag;
  drag = null;
  selectRange(a, b);
});
daysC.addEventListener("pointercancel", (e) => {
  if (e.pointerType !== "mouse") return endTouch(e, true);
  drag = null;
  drawDays();
});
daysC.addEventListener("pointerleave", (e) => { if (!drag && e.pointerType === "mouse") tip.hidden = true; });
daysC.addEventListener("wheel", (e) => {
  if (!isNarrow() || !ov) return;
  e.preventDefault();
  winStart += Math.round((e.deltaX || e.deltaY) / 8);
  drawDays();
}, { passive: false });

new ResizeObserver(() => { drawYears(); drawDays(); }).observe(document.querySelector("footer.scrub"));

// ---- phone layout ----
// On narrow screens the sidebar is a bottom sheet holding the scrubber and
// the timeline. It snaps between peek (handle and scrubber), half and full.

const side = $("side"), grab = $("grab"), scrub = document.querySelector("footer.scrub");
const SHEET_STATES = ["peek", "half", "full"];
let sheetState = "peek";

function sheetHeights() {
  const vh = window.innerHeight, header = document.querySelector("header.top").offsetHeight;
  const peek = grab.offsetHeight + scrub.offsetHeight;
  return { peek, half: Math.max(peek, Math.round(vh * 0.5)), full: vh - header, max: vh - header };
}

function layoutSheet(animate = true) {
  if (!isNarrow()) {
    side.style.height = "";
    document.body.style.removeProperty("--peek");
    return;
  }
  const h = sheetHeights();
  document.body.style.setProperty("--peek", `${h.peek}px`);
  side.style.transition = animate ? "" : "none";
  side.style.height = `${h[sheetState]}px`;
  grab.setAttribute("aria-label", sheetState === "full" ? "Show less" : "Show more");
}

function setSheet(state) {
  if (!isNarrow() || state === sheetState) return;
  sheetState = state;
  layoutSheet();
}

function placeScrubber() {
  if (isNarrow()) grab.after(scrub);
  else document.body.append(scrub);
  layoutSheet(false);
  drawYears();
  drawDays();
}
narrowMQ.addEventListener("change", placeScrubber);
window.addEventListener("resize", () => layoutSheet(false));
new ResizeObserver(() => layoutSheet(false)).observe(document.querySelector("header.top"));

let sheetDrag = null;
grab.addEventListener("pointerdown", (e) => {
  if (!isNarrow()) return;
  grab.setPointerCapture(e.pointerId);
  sheetDrag = { y: e.clientY, h: side.offsetHeight, t: e.timeStamp, moved: false };
  side.style.transition = "none";
});
grab.addEventListener("pointermove", (e) => {
  if (!sheetDrag) return;
  const dy = e.clientY - sheetDrag.y;
  if (Math.abs(dy) > 4) sheetDrag.moved = true;
  const h = sheetHeights();
  side.style.height = `${Math.min(h.max, Math.max(h.peek, sheetDrag.h - dy))}px`;
});
grab.addEventListener("pointerup", (e) => {
  const d = sheetDrag;
  sheetDrag = null;
  if (!d) return;
  side.style.transition = "";
  if (!d.moved) {
    // a tap cycles through the sizes
    sheetState = SHEET_STATES[(SHEET_STATES.indexOf(sheetState) + 1) % SHEET_STATES.length];
    layoutSheet();
    return;
  }
  const h = sheetHeights(), cur = side.offsetHeight, dy = e.clientY - d.y;
  const v = dy / Math.max(1, e.timeStamp - d.t); // px/ms, positive is down
  let next;
  if (Math.abs(v) > 0.5) {
    // a flick goes one step in its direction
    const i = SHEET_STATES.indexOf(sheetState) + (v < 0 ? 1 : -1);
    next = SHEET_STATES[Math.max(0, Math.min(2, i))];
  } else {
    next = SHEET_STATES.reduce((a, b) => (Math.abs(h[b] - cur) < Math.abs(h[a] - cur) ? b : a));
  }
  sheetState = next;
  layoutSheet();
});
grab.addEventListener("pointercancel", () => { sheetDrag = null; layoutSheet(); });
grab.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  setSheet(SHEET_STATES[(SHEET_STATES.indexOf(sheetState) + 1) % SHEET_STATES.length]);
});

// updatePeek writes the one-line summary shown on the sheet's handle.
function updatePeek() {
  let text = "";
  if (mapMode === "matches" && matches) {
    text = `${fNum.format(matches.checkins.length)}${matches.more ? "+" : ""} matches on ${fNum.format(matches.days.size)} days`;
  } else if (state.data) {
    const d = state.data;
    const km = d.moves.reduce((a, m) => a + m.km, 0);
    text = d.points.length || d.checkins.length
      ? [`${d.stays.length} ${d.stays.length === 1 ? "stop" : "stops"}`, km > 0 && fmtDist(km),
        d.checkins.length && `${d.checkins.length} check-ins`].filter(Boolean).join(" · ")
      : "Nothing recorded";
  }
  $("peek").textContent = text;
}

// Search and map settings fold away behind buttons on phones.
$("searchbtn").addEventListener("click", () => {
  const open = !document.body.classList.contains("search-open");
  document.body.classList.toggle("search-open", open);
  $("searchbtn").setAttribute("aria-expanded", String(open));
  if (open) q.focus();
  else closeSearch();
});
q.addEventListener("blur", () => {
  setTimeout(() => {
    if (q.value === "" && !document.activeElement?.closest?.(".search")) {
      document.body.classList.remove("search-open");
      $("searchbtn").setAttribute("aria-expanded", "false");
    }
  }, 200);
});
$("ctlbtn").addEventListener("click", () => {
  const open = !document.body.classList.contains("ctl-open");
  document.body.classList.toggle("ctl-open", open);
  $("ctlbtn").setAttribute("aria-expanded", String(open));
});
map.on("movestart", () => {
  document.body.classList.remove("ctl-open");
  $("ctlbtn").setAttribute("aria-expanded", "false");
});

placeScrubber();

// ---- start ----

let overviewAt = 0;

async function loadOverview() {
  ov = buildOverview(await api("/api/overview", { tz: TZ }));
  overviewAt = Date.now();
}

// Pick up new data when coming back to the tab after a while.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || Date.now() - overviewAt < 5 * 60 * 1000) return;
  try {
    await loadOverview();
    drawYears();
    drawDays();
    if (state.to >= addDays(today(), -1)) load({ fit: false });
  } catch {
    // keep what we have
  }
});

async function start() {
  try {
    await loadOverview();
  } catch (e) {
    setMsg(e.message);
    ov = buildOverview({ days: [], trips: [] });
  }
  const p = new URLSearchParams(location.search);
  let a = p.get("d") || p.get("from");
  let b = p.get("to") || a;
  if (!validDay(a)) a = b = ov.lastDay || today();
  if (!validDay(b)) b = a;
  state.year = parseDay(a).getUTCFullYear();
  renderLegend();
  selectRange(a, b);
}

start();
