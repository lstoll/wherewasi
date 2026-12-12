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
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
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
const geo = { path: EMPTY, pts: EMPTY, checkins: EMPTY, stays: EMPTY, near: EMPTY };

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

map.on("click", (e) => {
  if (map.getLayer("stays")) {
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
for (const layer of ["stays", "stays-halo", "checkins"]) {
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
  if (fit) fitData(d);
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
  $("pick").value = a;
  history.replaceState(null, "", a === b ? `?d=${a}` : `?from=${a}&to=${b}`);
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
  if (map.getLayer("pts")) map.setLayoutProperty("pts", "visibility", state.raw ? "visible" : "none");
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
    const pick = (fn) => () => { closeSearch(); q.blur(); fn(); };
    const item = (label, meta, fn) => el("button", { type: "button", role: "option", onclick: pick(fn) }, label, el("span", { class: "meta", text: meta }));
    const sections = [];
    if (res.people.length) {
      sections.push(el("h2", { text: "People" }), res.people.map((p) => item(p.name,
        `${fNum.format(p.n)} check-ins · last ${fDayMed.format(parseDay(dayOf(p.last)))}`,
        () => { const d = dayOf(p.last); selectRange(d, d); })));
    }
    if (res.places.length) {
      sections.push(el("h2", { text: "Places" }), res.places.map((p) => item(p.name,
        [p.where, `${fNum.format(p.n)} check-ins`].filter(Boolean).join(" · "),
        () => { map.flyTo({ center: [p.lng, p.lat], zoom: 16 }); openNear(p.lng, p.lat, 100); })));
    }
    if (res.trips.length) {
      sections.push(el("h2", { text: "Trips" }), res.trips.map((t) => item(t.name,
        [fmtRange(t.start, t.end), t.where].filter(Boolean).join(" · "),
        () => selectRange(t.start, t.end))));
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
const dayX = (i, w) => (i / daysInYear()) * w;
function dayAtX(x) {
  const n = daysInYear();
  return addDays(yearStart(), Math.min(n - 1, Math.max(0, Math.floor((x / daysC.clientWidth) * n))));
}

let drag = null; // {a, b} while dragging a range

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
  const [g, w] = sizeCanvas(daysC);
  const n = daysInYear(), step = w / n, ys = yearStart();
  const from = drag ? (drag.a < drag.b ? drag.a : drag.b) : state.from;
  const to = drag ? (drag.a < drag.b ? drag.b : drag.a) : state.to;
  const ia = daysBetween(ys, from), ib = daysBetween(ys, to);

  // selection band
  if (ib >= 0 && ia < n) {
    const x0 = dayX(Math.max(0, ia), w), x1 = dayX(Math.min(n, ib + 1), w);
    g.fillStyle = css("--accent-soft");
    g.fillRect(x0, 0, Math.max(2, x1 - x0), MONTH_Y - 6);
  }

  // trips
  g.font = "600 10.5px system-ui, sans-serif";
  g.textBaseline = "middle";
  g.textAlign = "left";
  for (const t of tripsInYear()) {
    const x0 = dayX(Math.max(0, daysBetween(ys, t.start)), w);
    const x1 = dayX(Math.min(n, daysBetween(ys, t.end) + 1), w);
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

  // bars
  const logMax = Math.log(ov.maxN + 1), bar = css("--bar"), accent = css("--accent");
  const bw = step > 3 ? step - 1 : Math.max(1, step);
  for (let i = 0; i < n; i++) {
    const d = ov.byDay.get(addDays(ys, i));
    if (!d || !d.n) continue;
    const bh = Math.max(2, (Math.log(d.n + 1) / logMax) * BAR_H);
    g.fillStyle = i >= ia && i <= ib ? accent : bar;
    g.fillRect(i * step, BAR_TOP + BAR_H - bh, bw, bh);
  }

  // today
  const it = daysBetween(ys, today());
  if (it >= 0 && it < n) {
    g.fillStyle = css("--sel");
    g.fillRect(dayX(it, w), BAR_TOP - 2, 1.5, BAR_H + 4);
  }

  // months
  g.font = "11px system-ui, sans-serif";
  g.textAlign = "left";
  g.fillStyle = css("--muted");
  g.strokeStyle = css("--line");
  g.lineWidth = 1;
  for (let m = 0; m < 12; m++) {
    const first = `${state.year}-${pad(m + 1)}-01`;
    const x = Math.round(dayX(daysBetween(ys, first), w)) + 0.5;
    g.beginPath();
    g.moveTo(x, BAR_TOP + BAR_H + 1);
    g.lineTo(x, BAR_TOP + BAR_H + 6);
    g.stroke();
    g.fillText(fMonth.format(parseDay(first)), x + 3, MONTH_Y);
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

yearsC.addEventListener("click", (e) => {
  if (!ov) return;
  state.year = yearAt(localX(e, yearsC)[0]);
  drawYears();
  drawDays();
});
yearsC.addEventListener("pointermove", (e) => {
  if (!ov) return;
  const [x, , off] = localX(e, yearsC);
  const y = yearAt(x);
  showTip(x + off, `${y} · ${fNum.format(ov.yearTotals.get(y) || 0)} points`);
});
yearsC.addEventListener("pointerleave", () => { tip.hidden = true; });

daysC.addEventListener("pointerdown", (e) => {
  if (!ov || e.button !== 0) return;
  const [x, y] = localX(e, daysC);
  const t = tripAt(x, y);
  if (t) {
    selectRange(t.start, t.end);
    return;
  }
  const d = dayAtX(x);
  drag = { a: d, b: d };
  daysC.setPointerCapture(e.pointerId);
  drawDays();
});
daysC.addEventListener("pointermove", (e) => {
  if (!ov) return;
  const [x, y, off] = localX(e, daysC);
  const d = dayAtX(x);
  if (drag) {
    let b = d;
    if (Math.abs(daysBetween(drag.a, b)) >= MAX_DAYS) b = addDays(drag.a, Math.sign(daysBetween(drag.a, b)) * (MAX_DAYS - 1));
    if (b !== drag.b) { drag.b = b; drawDays(); }
  }
  const t = tripAt(x, y);
  daysC.style.cursor = t ? "pointer" : "crosshair";
  const c = ov.byDay.get(d);
  const parts = [fDayShort.format(parseDay(d)), c ? `${fNum.format(c.n)} points` : "no data"];
  if (c?.c) parts.push(`${c.c} check-ins`);
  if (drag && drag.a !== drag.b) parts.push(`${Math.abs(daysBetween(drag.a, drag.b)) + 1} days`);
  const trip = t || ov.trips.find((tr) => d >= tr.start && d <= tr.end);
  if (trip) parts.push(trip.name);
  showTip(x + off, parts.join(" · "));
});
daysC.addEventListener("pointerup", () => {
  if (!drag) return;
  const { a, b } = drag;
  drag = null;
  selectRange(a, b);
});
daysC.addEventListener("pointercancel", () => { drag = null; drawDays(); });
daysC.addEventListener("pointerleave", () => { if (!drag) tip.hidden = true; });

new ResizeObserver(() => { drawYears(); drawDays(); }).observe(document.querySelector("footer.scrub"));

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
