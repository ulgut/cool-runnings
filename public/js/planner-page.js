import * as api from './api.js';
import { bindForm } from './form.js';
import { resample } from './geo.js';
import { CATEGORIES } from './landmarks.js';
import { createMap, ll, LngLatBounds, Marker, pickOnMap, pin, Popup } from './map.js';
import { generate, routeStops } from './planner.js';
import { googleMapsUrl } from './share.js';
import { decode, encode, problem, UNITS } from './state.js';
import { setStatus } from './status.js';

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};
const EMPTY = { type: 'FeatureCollection', features: [] };

let state = decode(location.hash);
let route = null;
let run = 0; // identifies the latest request, so stale answers are dropped
let markers = [];

// Interest checkboxes
$('#cats').append(...Object.entries(CATEGORIES).map(([key, c]) => {
  const input = el('input', { type: 'checkbox', name: 'cats', value: key });
  const label = el('label', { className: 'chip' }, input, el('span', { textContent: c.label }));
  label.style.setProperty('--c', c.color);
  return label;
}));

// ---------- Map ----------
let closePicker = () => {};
let map = null, mapReady = Promise.resolve();
try {
  map = createMap('map', state.start ? { center: ll(state.start), zoom: 13 } : {});
  mapReady = new Promise((resolve) => map.once('load', () => {
    for (const id of ['route', 'passed']) map.addSource(id, { type: 'geojson', data: EMPTY });
    const line = { 'line-join': 'round', 'line-cap': 'round' };
    map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: line, paint: { 'line-color': '#fff', 'line-width': 10 } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', layout: line, paint: { 'line-color': '#d9361f', 'line-width': 6.5 } });
    map.addImage('route-arrow', arrowIcon(), { pixelRatio: 2.4 });
    map.addLayer({
      id: 'arrows', type: 'symbol', source: 'route',
      layout: { 'symbol-placement': 'line', 'symbol-spacing': 70, 'icon-image': 'route-arrow', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
    });
    map.addLayer({
      id: 'passed', type: 'circle', source: 'passed',
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 16, 6], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 },
    });
    map.on('click', 'passed', (e) => {
      e.preventDefault();
      const p = route?.passed.find((q) => q.id === e.features[0].properties.id);
      if (p) openPopup(p);
    });
    map.on('mouseenter', 'passed', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'passed', () => { map.getCanvas().style.cursor = ''; });
    resolve();
  }));
} catch (e) {
  console.error(e);
  $('#map').textContent = 'The map needs WebGL, which this browser has turned off. The route details still work.';
}

function arrowIcon() {
  const c = el('canvas', { width: 44, height: 44 }), g = c.getContext('2d');
  g.beginPath(); g.arc(22, 22, 19, 0, 7); g.fillStyle = '#fff'; g.fill();
  g.strokeStyle = '#b32a16';
  g.lineWidth = 5;
  g.lineCap = g.lineJoin = 'round';
  g.beginPath(); g.moveTo(11, 22); g.lineTo(32, 22); g.moveTo(24, 13); g.lineTo(33, 22); g.lineTo(24, 31); g.stroke();
  return g.getImageData(0, 0, 44, 44);
}

let popup = null;
function openPopup(p) {
  if (!map) return;
  popup?.remove();
  const box = el('div', { className: 'place' }, el('b', { textContent: p.name }), el('span', { textContent: p.kind || '' }));
  if (p.link) box.append(infoLink(p));
  popup = new Popup({ offset: p.stop ? 18 : 8, closeButton: false }).setLngLat(ll(p)).setDOMContent(box).addTo(map);
}
const infoLink = (p) => el('a', { href: p.link, target: '_blank', rel: 'noopener noreferrer', textContent: /wikipedia\.org/.test(p.link) ? 'Wikipedia' : 'Website' });

async function drawMap() {
  await mapReady;
  if (!map) return;
  popup?.remove();
  markers.forEach((m) => m.remove());
  markers = [];
  const add = (p, node) => markers.push(new Marker({ element: node }).setLngLat(ll(p)).addTo(map));
  if (state.start) add(state.start, pin('start', 'A'));
  if (state.end) add(state.end, pin('end', 'B'));
  const passed = route?.passed || [];
  passed.filter((p) => p.stop).forEach((p, i) => {
    const node = pin('stop', String(i + 1));
    node.style.setProperty('--c', CATEGORIES[p.cat].color);
    node.addEventListener('click', (e) => { e.stopPropagation(); openPopup(p); });
    add(p, node);
  });
  map.getSource('route').setData(route ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route.line.map(ll) } } : EMPTY);
  map.getSource('passed').setData({
    type: 'FeatureCollection',
    features: passed.filter((p) => !p.stop).map((p) => ({
      type: 'Feature', properties: { id: p.id, color: CATEGORIES[p.cat].color }, geometry: { type: 'Point', coordinates: ll(p) },
    })),
  });
  if (route) {
    const b = route.line.reduce((acc, p) => acc.extend(ll(p)), new LngLatBounds());
    map.fitBounds(b, { padding: 60, duration: 700, maxZoom: 16 });
  } else if (state.start) map.easeTo({ center: ll(state.start), zoom: Math.max(map.getZoom(), 12) });
}

// ---------- Details ----------
const dist = (m) => `${(m / UNITS[state.units]).toFixed(2)} ${state.units}`;
function duration(s) {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

const WAYS = {
  path: ['Paths & footways', '#2f7d32'], sidewalk: ['Sidewalks & crossings', '#5b8fc7'], lane: ['Bike lanes', '#7fb069'],
  quiet: ['Quiet streets', '#e0b03c'], busy: ['Other main roads', '#9a4a3c'],
};

function render() {
  $('#details').hidden = !route;
  $('#share').hidden = !route;
  $('#total').textContent = route ? dist(route.length) : 'No route yet';
  $('#time').textContent = route ? `about ${duration(route.seconds)}` : '';
  $('#remake').textContent = route ? 'Remake route' : 'Make route';
  $('#title').textContent = route ? title() : 'Your route';
  if (!route) return;

  const { cool, ways } = route;
  $('#cool').textContent = cool.overall;
  const rows = state.cats.map((c) => [CATEGORIES[c].short || CATEGORIES[c].label, cool.parts[c], CATEGORIES[c].color]);
  if (cool.roads != null) rows.push([state.mode === 'bike' ? 'Bike-friendly roads' : 'Foot-friendly roads', cool.roads, '#1f4fa3']);
  $('#parts').replaceChildren(...rows.map(([name, v, color]) => {
    const bar = el('i');
    bar.style.cssText = `width:${v}%;background:${color}`;
    return el('li', {}, el('span', { textContent: name }), el('span', { className: 'track' }, bar), el('b', { textContent: v }));
  }));

  const total = ways ? Object.values(ways).reduce((a, b) => a + b, 0) : 0;
  $('#ways').hidden = !total;
  const shown = Object.entries(WAYS).filter(([k]) => total && ways[k] / total >= 0.005);
  $('#waybar').replaceChildren(...shown.map(([k, [, color]]) => {
    const i = el('i');
    i.style.cssText = `flex:${ways[k]};background:${color}`;
    return i;
  }));
  $('#waylist').replaceChildren(...shown.map(([k, [name, color]]) => {
    const dot = el('i');
    dot.style.background = color;
    return el('li', {}, dot, el('span', { textContent: name }), el('b', { textContent: `${Math.round((ways[k] / total) * 100)}%` }));
  }));

  const stops = route.passed.filter((p) => p.stop), extras = route.passed.filter((p) => !p.stop);
  $('#stops').replaceChildren(...stops.map((p, i) => {
    const skip = el('button', { type: 'button', className: 'skip', textContent: 'Skip' });
    skip.setAttribute('aria-label', `Skip ${p.name}`);
    skip.addEventListener('click', () => skipStop(p));
    return placeRow(p, String(i + 1), skip);
  }));
  $('#nostops').hidden = stops.length > 0;
  $('#extras').hidden = !extras.length;
  $('#extras summary').textContent = `Also along the way (${extras.length})`;
  $('#extralist').replaceChildren(...extras.map((p) => placeRow(p, '')));
}

function placeRow(p, number, action) {
  const badge = el('span', { className: number ? 'num' : 'dot', textContent: number });
  badge.style.setProperty('--c', CATEGORIES[p.cat].color);
  const name = el('button', { type: 'button', className: 'name', textContent: p.name });
  name.addEventListener('click', () => { map?.easeTo({ center: ll(p), zoom: Math.max(map.getZoom(), 15) }); openPopup(p); });
  const meta = el('span', { className: 'meta', textContent: `${p.kind || CATEGORIES[p.cat].label}, at ${dist(p.at)}` });
  if (p.link) meta.append(infoLink(p));
  return el('li', {}, badge, el('div', {}, name, meta), ...(action ? [action] : []));
}

function title() {
  const verb = { run: 'Run', walk: 'Walk', bike: 'Ride' }[state.mode];
  return state.end ? `${verb} from ${state.start.name} to ${state.end.name}` : `${verb} around ${state.start.name}`;
}

let profile = null; // {samples, heights, lo, span}
let tracker = null; // the dot on the map
const feet = () => state.units === 'mi';
const height = (m) => `${Math.round(feet() ? m * 3.28084 : m)} ${feet() ? 'ft' : 'm'}`;
const profileX = (p) => (p.at / route.length) * 100;
const profileY = (h) => 92 - ((h - profile.lo) / profile.span) * 80;

async function renderElevation(id) {
  track(null);
  profile = null;
  $('#elevation').hidden = true;
  const samples = resample(route.line, Math.max(20, route.length / 150));
  let raw;
  try { raw = await api.elevation(samples); } catch { return; } // optional extra
  if (id !== run || !raw || raw.some((v) => v == null)) return;
  // Smooth terrain-model noise before adding up the climb.
  const heights = raw.map((_, i) => { const w = raw.slice(Math.max(0, i - 2), i + 3); return w.reduce((a, b) => a + b, 0) / w.length; });
  let up = 0, down = 0;
  heights.forEach((v, i) => { const d = i ? v - heights[i - 1] : 0; if (d > 0) up += d; else down -= d; });
  const lo = Math.min(...heights), hi = Math.max(...heights);
  profile = { samples, heights, lo, span: Math.max(hi - lo, 20) };

  const pts = heights.map((v, i) => `${profileX(samples[i]).toFixed(2)},${profileY(v).toFixed(2)}`);
  $('#profile-line').setAttribute('points', pts.join(' '));
  $('#profile-area').setAttribute('points', `0,100 ${pts.join(' ')} 100,100`);
  $('#up').textContent = height(up);
  $('#down').textContent = height(down);

  // A tick at every whole mile or km, thinned out on long routes.
  const total = route.length / UNITS[state.units];
  const step = [0.5, 1, 2, 5, 10, 20, 50].find((n) => total / n <= 5) || 100;
  const ticks = [];
  for (let v = 0; v <= total * 0.95; v += step) {
    const t = el('span', { textContent: `${v} ${state.units}` });
    t.style.left = `${(v / total) * 100}%`;
    ticks.push(t);
  }
  $('#ticks').replaceChildren(...ticks);
  $('#profile').setAttribute('aria-valuemax', samples.length - 1);
  $('#elevation').hidden = false;
  track(null);
}

/** Show sample `i` on both the profile and the map; null clears it. */
function track(i) {
  const on = i != null && profile;
  $('#cursor').hidden = $('#readout').hidden = !on;
  tracker?.remove();
  if (!on) { $('#profile').setAttribute('aria-valuenow', 0); $('#profile').setAttribute('aria-valuetext', 'Start'); return; }
  const p = profile.samples[i], h = profile.heights[i];
  $('#cursor').style.left = $('#readout').style.left = `${profileX(p)}%`;
  $('#cursor i').style.top = `${profileY(h)}%`;
  $('#readout').textContent = `${dist(p.at)}, ${height(h)}`;
  $('#readout').style.transform = `translateX(-${profileX(p)}%)`;
  $('#profile').setAttribute('aria-valuenow', i);
  $('#profile').setAttribute('aria-valuetext', $('#readout').textContent);
  if (!map) return;
  tracker ||= new Marker({ element: pin('track', '') });
  tracker.setLngLat(ll(p)).addTo(map);
}
{
  const box = $('#profile');
  const follow = (e) => {
    if (!profile) return;
    const r = box.getBoundingClientRect();
    const at = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * route.length;
    track(profile.samples.reduce((best, p, i) => (Math.abs(p.at - at) < Math.abs(profile.samples[best].at - at) ? i : best), 0));
  };
  box.addEventListener('pointerdown', (e) => { box.setPointerCapture(e.pointerId); follow(e); });
  box.addEventListener('pointermove', follow);
  box.addEventListener('pointerleave', () => track(null));
  box.addEventListener('blur', () => track(null));
  box.addEventListener('keydown', (e) => {
    if (!profile) return;
    const last = profile.samples.length - 1, now = Number(box.getAttribute('aria-valuenow'));
    const to = { ArrowRight: now + 2, ArrowUp: now + 2, ArrowLeft: now - 2, ArrowDown: now - 2, Home: 0, End: last }[e.key];
    if (to == null) return;
    e.preventDefault();
    track(Math.max(0, Math.min(last, to)));
  });
}

// ---------- Actions ----------
const options = (s) => ({
  start: s.start, end: s.end, mode: s.mode, cats: s.cats, avoidHills: s.avoidHills,
  limit: s.distance && s.distance * UNITS[s.units],
});

function showError(e) {
  if (e instanceof api.UserError) {
    // A UserError may carry a distance, which only the page knows how to format.
    return setStatus(e.over ? `The most direct way is ${dist(e.over)}, which is over your ${state.distance} ${state.units}. Raise the distance or pick a closer destination.` : e.message, 'error');
  }
  console.error(e);
  setStatus('Something went wrong making this route. Try again.', 'error');
}

async function make({ reuseStops = false } = {}) {
  const id = ++run;
  const o = options(state);
  $('#remake').disabled = true;
  setStatus('Drawing a route…');
  let replaced = false;
  try {
    let result = null;
    if (reuseStops && state.stops) {
      result = await routeStops(o, state.stops, api).catch((e) => { if (e.unroutable) return null; throw e; });
    }
    replaced = Boolean(reuseStops && state.stops && !result);
    result ||= await generate({ ...o, seed: crypto.getRandomValues(new Uint32Array(1))[0], onStatus: (t) => { if (id === run) setStatus(t); } }, api);
    if (id !== run) return;
    accept(result, id);
    if (replaced) setStatus('The saved route can no longer be followed as it was, so here’s a new one from the same start.', 'note');
  } catch (e) {
    if (id === run) showError(e);
  } finally {
    if (id === run) $('#remake').disabled = false;
  }
}

function accept(result, id) {
  route = result;
  state.stops = result.stops;
  history.replaceState(null, '', `#${encode(state)}`);
  setStatus('');
  render();
  drawMap();
  renderElevation(id);
}

async function skipStop(p) {
  const id = ++run;
  const stops = state.stops.filter((s) => s.id !== p.id && !(s.name === p.name && s.lat === p.lat));
  setStatus(`Leaving out ${p.name}…`);
  try {
    if (!stops.length) return void make();
    const result = await routeStops(options(state), stops, api);
    if (id !== run) return;
    if (!result) return setStatus('Leaving that out would push the route over your distance.', 'error');
    accept(result, id);
  } catch (e) {
    if (id === run) showError(e);
  }
}

const form = bindForm($('#trip'), state, {
  near: () => state.start || (map && map.getZoom() > 5 ? { lat: map.getCenter().lat, lon: map.getCenter().lng } : null),
  onChange(what) {
    closePicker();
    if (what.endsWith('-name')) { if (!route) render(); return; }
    // The drawn route no longer matches the form.
    run++;
    route = null;
    track(null);
    setStatus('');
    $('#remake').disabled = false;
    render();
    drawMap();
  },
  onSubmit(showProblem) {
    const p = problem(state);
    if (p) return showProblem(p);
    make();
  },
});
if (map) closePicker = pickOnMap(map, form.setPlace);

$('#share').addEventListener('click', async () => {
  const btn = $('#share');
  try {
    await navigator.clipboard.writeText(googleMapsUrl(route, state.start, state.end, state.mode));
    btn.textContent = 'Link copied';
  } catch {
    btn.textContent = 'Copying was blocked';
  }
  setTimeout(() => { btn.textContent = 'Copy Google Maps link'; }, 2200);
});

window.addEventListener('hashchange', () => location.reload());

render();
const wrong = state.start && problem(state);
if (state.start && !wrong) make({ reuseStops: true });
else {
  if (wrong) setStatus(wrong.text, 'error');
  drawMap();
}
