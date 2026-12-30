// Clients for the free, key-less OpenStreetMap services the site relies on.
import { decodePolyline, distance } from './geo.js';
import { buildQuery, parseLandmarks } from './landmarks.js';

/** A problem worth explaining to the person using the site. */
export class UserError extends Error {
  constructor(message, extra) { super(message); Object.assign(this, extra); }
}

const VALHALLA = 'https://valhalla1.openstreetmap.de';
const PHOTON = 'https://photon.komoot.io';
const OVERPASS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];
export const MAX_STOPS = 8; // the router accepts 10 locations, including start and end

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Routing ----------

/** Router preferences. Each one leans hard towards paths and quiet streets. */
export function costing(mode, avoidHills) {
  const use_hills = avoidHills ? 0 : 0.5;
  if (mode === 'bike') {
    return ['bicycle', {
      bicycle_type: 'Hybrid', cycling_speed: 17, use_roads: 0.05, use_living_streets: 1,
      use_hills: avoidHills ? 0 : 0.35, avoid_bad_surfaces: 0.4, use_ferry: 0,
    }];
  }
  return ['pedestrian', {
    walking_speed: mode === 'run' ? 10 : 4.9,
    walkway_factor: 0.6, sidewalk_factor: 0.85, use_living_streets: 1, use_tracks: 0.6,
    alley_factor: 1.6, driveway_factor: 5, step_penalty: mode === 'run' ? 30 : 5, use_hills, use_ferry: 0,
  }];
}

// The public router asks for at most one request a second, so calls are queued.
let queue = Promise.resolve();
let lastCall = 0;
function valhalla(path, body) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      await sleep(Math.max(0, lastCall + 1050 - Date.now()));
      lastCall = Date.now();
      let res;
      try {
        res = await fetch(`${VALHALLA}/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25000),
        });
      } catch {
        if (attempt < 1) continue;
        throw new UserError('The routing service isn’t responding. Try again in a minute.');
      }
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      const detail = await res.json().catch(() => ({}));
      const err = new Error(detail.error || `Router returned ${res.status}`);
      // 4xx: this set of points can't be routed, but another might.
      err.unroutable = res.status >= 400 && res.status < 500 && res.status !== 429;
      if (err.unroutable) throw err;
      throw new UserError('The routing service is busy right now. Try again in a minute.');
    }
  };
  const p = queue.then(run);
  queue = p.catch(() => {});
  return p;
}

export async function route(points, mode, avoidHills) {
  const [name, options] = costing(mode, avoidHills);
  const { trip } = await valhalla('route', {
    locations: points.map((p) => ({ lat: p.lat, lon: p.lon, type: 'break' })),
    costing: name,
    costing_options: { [name]: options },
    directions_type: 'none',
    units: 'kilometers',
  });
  const legs = trip.legs.map((l) => decodePolyline(l.shape));
  return {
    length: trip.summary.length * 1000,
    seconds: trip.summary.time,
    line: legs.flatMap((l, i) => (i ? l.slice(1) : l)),
  };
}

const PATHS = new Set(['footway', 'pedestrian', 'path', 'cycleway', 'steps', 'track', 'mountain_bike', 'bridleway', 'elevator']);
const QUIET_USE = new Set(['living_street', 'alley', 'driveway', 'parking_aisle', 'service_road']);
const QUIET_CLASS = new Set(['residential', 'service_other', 'unclassified']);

/** The kind of way, as it matters to this traveller: a main road is fine with a lane or sidewalk. */
export function wayType(edge, mode) {
  if (edge.use === 'sidewalk' || edge.use === 'pedestrian_crossing') return 'sidewalk';
  if (PATHS.has(edge.use)) return 'path';
  if (mode === 'bike' && /^(dedicated|separated)$/.test(edge.cycle_lane || '')) return 'lane';
  if (QUIET_USE.has(edge.use) || QUIET_CLASS.has(edge.road_class)) return 'quiet';
  if (mode !== 'bike' && /^(left|right|both)$/.test(edge.sidewalk || '')) return 'sidewalk';
  return 'busy';
}

/** Metres of the route on each kind of way. */
export async function wayTypes(line, mode) {
  const [name] = costing(mode);
  const { edges = [] } = await valhalla('trace_attributes', {
    shape: line, shape_match: 'map_snap', costing: name,
    filters: { action: 'include', attributes: ['edge.use', 'edge.road_class', 'edge.length', 'edge.cycle_lane', 'edge.sidewalk'] },
  });
  const totals = { path: 0, sidewalk: 0, lane: 0, quiet: 0, busy: 0 };
  for (const e of edges) totals[wayType(e, mode)] += e.length * 1000;
  return totals;
}

/** Elevation in metres for each sampled point. */
export async function elevation(samples) {
  const { height } = await valhalla('height', { shape: samples.map(({ lat, lon }) => ({ lat, lon })) });
  return height;
}

// ---------- Landmarks ----------

async function overpassOnce(url, query, signal) {
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal });
  if (!res.ok) {
    const wait = Number(res.headers.get('Retry-After')) || (res.status === 429 ? 30 : 0);
    throw Object.assign(new Error(`${res.status}`), { wait: wait * 1000 });
  }
  const json = await res.json();
  // Overpass reports timeouts inside a 200 response.
  if (/error/i.test(json.remark || '')) throw new Error(json.remark);
  return json.elements;
}

/**
 * Public Overpass servers are often briefly "too busy", so each one is retried a few times.
 * They start staggered: a later server only joins in if the earlier ones haven't answered.
 */
async function overpass(query) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  let failures = 0;
  const attempt = async (url, i) => {
    const started = Date.now();
    while (i && !ctl.signal.aborted && failures < i && Date.now() - started < 6000 * i) await sleep(100);
    for (let n = 0; ; n++) {
      ctl.signal.throwIfAborted();
      try {
        return await overpassOnce(url, query, ctl.signal);
      } catch (e) {
        failures++;
        // Told to go away for a while (or blocked)? Leave that server alone.
        if (n >= 3 || e.wait > 15000 || e instanceof TypeError) throw e;
        await sleep(Math.max(e.wait || 0, 3000 + 1500 * n));
      }
    }
  };
  try {
    return await Promise.any(OVERPASS.map(attempt));
  } catch {
    throw new UserError('The landmark database is busy right now. Try again in a minute.');
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}

// Landmarks barely change, so keep recent areas in this browser: remakes and reloads are
// instant, and the shared servers get fewer requests.
const STORE = 'cool-runnings-landmarks-v1';
const WEEK = 7 * 864e5;
const memory = []; // {box, notable, pois: Promise}

// A saved area also serves any smaller one inside it.
const covers = (saved, box, notable) => (!saved.notable || notable)
  && saved.box.south <= box.south && saved.box.west <= box.west && saved.box.north >= box.north && saved.box.east >= box.east;

async function stored(box, notable) {
  try {
    const cache = await caches.open(STORE);
    for (const key of await cache.keys()) {
      const meta = JSON.parse(new URL(key.url).searchParams.get('area'));
      if (Date.now() - meta.time > WEEK) await cache.delete(key);
      else if (covers(meta, box, notable)) return await (await cache.match(key)).json();
    }
  } catch { /* no Cache API (plain http, private mode) */ }
  return null;
}
async function store(box, notable, pois) {
  try {
    const cache = await caches.open(STORE);
    const keys = await cache.keys();
    if (keys.length >= 20) await cache.delete(keys[0]);
    const area = encodeURIComponent(JSON.stringify({ box, notable, time: Date.now() }));
    await cache.put(`/landmarks?area=${area}`, new Response(JSON.stringify(pois)));
  } catch { /* caching is optional */ }
}

export function landmarks(box) {
  const height = distance({ lat: box.south, lon: box.west }, { lat: box.north, lon: box.west }) / 1000;
  const width = distance({ lat: box.south, lon: box.west }, { lat: box.south, lon: box.east }) / 1000;
  const notable = height * width > 60;
  const hit = memory.find((m) => covers(m, box, notable));
  if (hit) return hit.pois;
  const entry = { box, notable };
  entry.pois = (async () => {
    const saved = await stored(box, notable);
    if (saved) return saved;
    const pois = parseLandmarks(await overpass(buildQuery(box, notable)));
    store(box, notable, pois);
    return pois;
  })();
  memory.push(entry);
  entry.pois.catch(() => memory.splice(memory.indexOf(entry), 1));
  return entry.pois;
}

// ---------- Places ----------

function toPlace(f) {
  const p = f.properties;
  const street = [p.housenumber, p.street].filter(Boolean).join(' ');
  const title = p.name || street || p.city || 'Unnamed place';
  const area = [p.name ? street : '', p.city || p.county, p.state, p.country];
  const [lon, lat] = f.geometry.coordinates;
  return { lat, lon, name: title, detail: [...new Set(area)].filter((s) => s && s !== title).join(', ') };
}

export async function searchPlaces(text, near, signal) {
  const c = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  if (c && Math.abs(c[1]) <= 90 && Math.abs(c[2]) <= 180) {
    return [{ lat: +c[1], lon: +c[2], name: `${+c[1]}, ${+c[2]}`, detail: 'Coordinates' }];
  }
  const q = new URLSearchParams({ q: text, limit: 6 });
  if (near) { q.set('lat', near.lat.toFixed(2)); q.set('lon', near.lon.toFixed(2)); }
  const res = await fetch(`${PHOTON}/api/?${q}`, { signal });
  if (!res.ok) throw new Error(`${res.status}`);
  return (await res.json()).features.map(toPlace);
}

/** Name a point on the map; falls back to its coordinates. */
export async function describePoint({ lat, lon }) {
  const fallback = { lat, lon, name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, detail: '' };
  try {
    const res = await fetch(`${PHOTON}/reverse?${new URLSearchParams({ lat, lon })}`, { signal: AbortSignal.timeout(6000) });
    const [f] = (await res.json()).features;
    return f ? { ...toPlace(f), lat, lon } : fallback;
  } catch {
    return fallback;
  }
}
