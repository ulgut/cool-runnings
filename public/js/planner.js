// The optimiser: pick a random but well-shaped set of landmark stops, route it on
// real streets, and keep the best result that respects the distance limits.
import { distance, makeRng, projector, resample } from './geo.js';
import { MAX_STOPS, UserError } from './api.js';

const hyp = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const tourLength = (pts) => pts.reduce((s, p, i) => (i ? s + hyp(pts[i - 1], p) : 0), 0);
const between = (rng, lo, hi) => lo + rng() * (hi - lo);

/** A random curve from a to b (or a loop when b is a) of roughly `length`. */
function randomCurve(a, b, length, rng) {
  const N = 48;
  const d = hyp(a, b);
  if (d < length * 0.12) {
    // Loop: a wobbly ellipse through a, pointing in a random direction.
    const heading = rng() * 2 * Math.PI, squash = between(rng, 0.55, 1), dir = rng() < 0.5 ? 1 : -1;
    const w1 = between(rng, -0.2, 0.2), w2 = rng() * 6.28;
    const raw = Array.from({ length: N + 1 }, (_, i) => {
      const t = (i / N) * 2 * Math.PI;
      const r = 1 + w1 * Math.sin(2 * t + w2) - w1 * Math.sin(w2);
      const u = 1 - r * Math.cos(t), v = dir * squash * r * Math.sin(t);
      return { x: u * Math.cos(heading) - v * Math.sin(heading), y: u * Math.sin(heading) + v * Math.cos(heading) };
    });
    const k = length / tourLength(raw);
    return raw.map((p) => ({ x: a.x + p.x * k, y: a.y + p.y * k }));
  }
  // One way: bow out to a random side until the arc uses up the spare distance.
  const nx = -(b.y - a.y) / d, ny = (b.x - a.x) / d;
  const side = rng() < 0.5 ? 1 : -1, skew = between(rng, 0.7, 1.4);
  const arc = (h) => Array.from({ length: N + 1 }, (_, i) => {
    const t = i / N, off = side * h * Math.sin(Math.PI * t ** skew);
    return { x: a.x + (b.x - a.x) * t + nx * off, y: a.y + (b.y - a.y) * t + ny * off };
  });
  let lo = 0, hi = length;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (tourLength(arc(mid)) < length) lo = mid; else hi = mid;
  }
  return arc(lo);
}

/** Untangle crossings; the endpoints stay fixed. */
function twoOpt(pts) {
  for (let improved = true, guard = 0; improved && guard < 30; guard++) {
    improved = false;
    for (let i = 1; i < pts.length - 2; i++) {
      for (let j = i + 1; j < pts.length - 1; j++) {
        const gain = hyp(pts[i - 1], pts[i]) + hyp(pts[j], pts[j + 1]) - hyp(pts[i - 1], pts[j]) - hyp(pts[i], pts[j + 1]);
        if (gain > 1e-6) {
          pts.splice(i, j - i + 1, ...pts.slice(i, j + 1).reverse());
          improved = true;
        }
      }
    }
  }
  return pts;
}

/** Total worth of some landmarks; each repeat of a category counts for a bit less. */
export function landmarkValue(pois) {
  const n = {};
  let v = 0;
  for (const p of [...pois].sort((a, b) => b.weight - a.weight)) {
    n[p.cat] = (n[p.cat] || 0) + 1;
    v += p.weight * 0.9 ** (n[p.cat] - 1);
  }
  return v;
}

const saturate = (v, half) => 1 - 2 ** (-v / half);

// How friendly each kind of way is, by mode. Cars nearby are fine if there's proper space for you.
const FRIENDLY = {
  bike: { path: 1, lane: 0.95, quiet: 0.9, sidewalk: 0.4, busy: 0.1 },
  foot: { path: 1, sidewalk: 0.95, quiet: 0.9, lane: 0.5, busy: 0.2 },
};
// Rides visit fewer stops: zigzagging between many pulls them off the good bike routes.
const STOPS = { bike: 5, walk: MAX_STOPS, run: MAX_STOPS };

/**
 * The cool factor, 0-100: how much history, charm, nature and culture the route passes for
 * its length, and how pleasant its roads are. `ways` may be null if road data is missing.
 */
export function coolFactor(passed, metres, ways, cats, mode) {
  // Longer routes naturally pass more, so expect more of them (but less than in proportion).
  const scale = Math.max(1, metres / 1000) ** 0.7;
  const parts = {};
  for (const c of cats) parts[c] = saturate(landmarkValue(passed.filter((p) => p.cat === c)) / scale, 3.2);
  const total = ways ? Object.values(ways).reduce((a, b) => a + b, 0) : 0;
  const roads = total ? Object.entries(ways).reduce((s, [k, m]) => s + m * FRIENDLY[mode === 'bike' ? 'bike' : 'foot'][k], 0) / total : null;
  const v = Object.values(parts);
  // Being outstanding at one thing matters more than being fair at everything.
  const places = v.length ? 0.6 * Math.max(...v) + 0.4 * (v.reduce((a, b) => a + b, 0) / v.length) : 0;
  const overall = roads == null ? places : 0.55 * places + 0.45 * roads;
  const pct = (x) => Math.round(x * 100);
  return {
    overall: pct(overall),
    parts: Object.fromEntries(Object.entries(parts).map(([k, x]) => [k, pct(x)])),
    roads: roads == null ? null : pct(roads),
  };
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/**
 * Choose stops for one attempt. `length` is the straight-line length to aim for.
 * Returns {stops, length}, where stops without a `cat` are only there for shape.
 */
export function chooseStops({ start, end, length, pois, rng, maxStops = MAX_STOPS, samples = 160 }) {
  const proj = projector(start);
  const A = proj.toXY(start), B = proj.toXY(end);
  const pool = pois.map((p) => ({ ...p, ...proj.toXY(p) }))
    // Unreachable within the length, or already on the doorstep.
    .filter((p) => hyp(A, p) + hyp(p, B) <= length && hyp(A, p) > 60 && hyp(B, p) > 60);
  const direct = hyp(A, B);
  const isLoop = direct < length * 0.12;
  const plans = [];

  for (let s = 0; s < samples; s++) {
    const curve = randomCurve(A, B, Math.max(direct, length * between(rng, 0.8, 1.08)), rng);
    const k = Math.floor(between(rng, isLoop ? 3 : 1, maxStops + 1));
    const reach = (length / (k + 1)) * 0.5;
    const used = new Set(), cats = {};
    const mid = [];
    for (let i = 1; i <= k; i++) {
      const c = curve[Math.round((i / (k + 1)) * (curve.length - 1))];
      let best = null, bestV = 0;
      for (const p of pool) {
        const d = hyp(c, p);
        if (d > reach || used.has(p.id)) continue;
        const v = p.weight * 0.75 ** (cats[p.cat] || 0) * (1 - (0.6 * d) / reach) * between(rng, 0.6, 1.4);
        if (v > bestV) { best = p; bestV = v; }
      }
      if (best) {
        used.add(best.id);
        cats[best.cat] = (cats[best.cat] || 0) + 1;
        mid.push(best);
      } else if (length > direct * 1.25) {
        mid.push({ ...c, ...proj.toLL(c), weight: 0 }); // nothing here: keep the shape anyway
      }
    }
    const pts = twoOpt([A, ...mid, B]);
    const len = tourLength(pts);
    // Doubling straight back on yourself is dull.
    let spurs = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const u = { x: pts[i].x - pts[i - 1].x, y: pts[i].y - pts[i - 1].y };
      const v = { x: pts[i + 1].x - pts[i].x, y: pts[i + 1].y - pts[i].y };
      const cos = (u.x * v.x + u.y * v.y) / (Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y) || 1);
      if (cos < -0.85) spurs++;
    }
    const fit = Math.exp(-(((len / length - 0.98) / 0.1) ** 2));
    plans.push({ pts, len, quality: fit * 0.8 ** spurs });
  }

  // Credit everything passed along the way, not only the stops themselves.
  plans.sort((a, b) => b.quality - a.quality);
  const top = plans.slice(0, 40);
  for (const plan of top) {
    const near = pool.filter((p) => plan.pts.some((q, i) => i && distToSegment(p, plan.pts[i - 1], q) < 50));
    const stops = plan.pts.filter((p) => p.cat);
    plan.score = plan.quality * (0.5 + landmarkValue(stops) + 0.35 * landmarkValue(near));
  }
  top.sort((a, b) => b.score - a.score);
  // Picking among the leaders, not always the winner, is what makes each remake different.
  const pick = top[Math.floor(rng() ** 1.5 * Math.min(6, top.length))];
  return { stops: pick.pts.slice(1, -1).map(({ x, y, ...p }) => p), length: pick.len };
}

/** Landmarks within `within` metres of the routed line, in the order you reach them. */
export function landmarksAlong(line, pois, stops = [], within = 60) {
  if (!line.length) return [];
  const samples = resample(line, 20);
  const proj = projector(line[0]);
  const cell = 100, grid = new Map();
  const pts = samples.map((s) => ({ ...proj.toXY(s), at: s.at }));
  for (const p of pts) {
    const key = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(p);
  }
  const out = [];
  const stopIds = new Set(stops.map((s) => s.id));
  for (const poi of pois) {
    if (stopIds.has(poi.id)) continue;
    const q = proj.toXY(poi);
    const cx = Math.floor(q.x / cell), cy = Math.floor(q.y / cell);
    let best = Infinity, at = 0;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const p of grid.get(`${cx + i},${cy + j}`) || []) {
        const d = hyp(p, q);
        if (d < best) { best = d; at = p.at; }
      }
    }
    if (best <= within) out.push({ ...poi, at });
  }
  // Stops always count, even when a big building's centre is far from the street.
  // Search forward from the previous stop so a loop's numbering stays in order.
  let from = 0;
  for (const s of stops) {
    if (!s.cat) continue;
    const q = proj.toXY(s);
    let best = Infinity, idx = from;
    for (let i = from; i < pts.length; i++) {
      const d = hyp(pts[i], q);
      if (d < best - 1) { best = d; idx = i; }
    }
    from = idx;
    out.push({ ...s, at: pts[idx].at, stop: true });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Share of the route that retraces ground already covered. */
export function overlapShare(line) {
  const pts = resample(line, 25);
  const proj = projector(line[0]);
  const seen = new Map();
  let repeated = 0;
  for (const s of pts) {
    const p = proj.toXY(s);
    const cx = Math.floor(p.x / 25), cy = Math.floor(p.y / 25);
    let hit = false;
    for (let i = -1; i <= 1 && !hit; i++) for (let j = -1; j <= 1 && !hit; j++) {
      hit = (seen.get(`${cx + i},${cy + j}`) || []).some((q) => s.at - q.at > 150 && hyp(p, q) < 18);
    }
    if (hit) repeated++;
    const key = `${cx},${cy}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push({ ...p, at: s.at });
  }
  return repeated / pts.length;
}

/** Bounding box that holds every place worth considering. */
export function searchBox(start, end, goal) {
  const proj = projector(start);
  const b = proj.toXY(end);
  const d = Math.hypot(b.x, b.y);
  const loop = d < goal * 0.12;
  const pad = loop ? goal * 0.33 : Math.max(300, Math.sqrt(Math.max(0, (goal / 2.3) ** 2 - (d / 2) ** 2)));
  const sw = proj.toLL({ x: Math.min(0, b.x) - pad, y: Math.min(0, b.y) - pad });
  const ne = proj.toLL({ x: Math.max(0, b.x) + pad, y: Math.max(0, b.y) + pad });
  return { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon };
}

/** The area within a short walk of a line. */
function boxAround(line, pad = 0.001) {
  const box = { south: 90, west: 180, north: -90, east: -180 };
  for (const { lat, lon } of line) {
    box.south = Math.min(box.south, lat - pad); box.north = Math.max(box.north, lat + pad);
    box.west = Math.min(box.west, lon - pad); box.east = Math.max(box.east, lon + pad);
  }
  return box;
}

/** Everything the page shows for a routed line, including its cool factor. */
async function describe(routed, stops, pois, o, api) {
  const passed = landmarksAlong(routed.line, pois, stops);
  const ways = await api.wayTypes(routed.line, o.mode).catch(() => null);
  return { ...routed, stops, passed, ways, cool: coolFactor(passed, routed.length, ways, o.cats, o.mode) };
}

/**
 * Generate a route.
 * @param {object} o start, end (null = loop), mode, limit in metres (never exceeded; may be
 *   null when there is an end), cats (enabled categories), avoidHills, seed, onStatus
 * @param {object} api {route, landmarks, wayTypes}; injected so tests can run offline
 */
export async function generate(o, api) {
  const { start, mode, avoidHills } = o;
  const end = o.end || start;
  const limit = o.limit || Infinity;
  const status = o.onStatus || (() => {});
  const rng = makeRng(o.seed);
  const results = [];
  // Aim a little under the limit, since street lengths are only known after routing.
  let goal = limit * 0.94;
  // Streets are longer than straight lines. Start from a typical ratio, then learn the local one.
  let ratio = mode === 'bike' ? 1.45 : 1.3;

  if (o.end) {
    status('Checking the direct way…');
    let direct;
    try {
      direct = await api.route([start, end], mode, avoidHills);
    } catch (e) {
      if (e.unroutable) throw new UserError('There’s no way through between those two places. Try a different start or destination.');
      throw e;
    }
    if (direct.length > limit) throw new UserError('The most direct way is over your distance.', { over: direct.length });
    ratio = Math.min(2.2, Math.max(1.2, direct.length / Math.max(1, distance(start, end))));
    if (limit === Infinity) goal = direct.length * 1.35;
    results.push({ routed: direct, stops: [], fallback: true });
  } else if (limit === Infinity) throw new UserError('Enter a distance so the loop has a length to aim for.');

  status('Finding landmarks…');
  const all = await api.landmarks(searchBox(start, end, goal));
  const pois = all.filter((p) => o.cats.includes(p.cat));

  for (let attempt = 0; attempt < 6; attempt++) {
    status(attempt ? 'Comparing routes…' : 'Drawing a route…');
    const plan = chooseStops({ start, end, length: goal / ratio, pois, rng, maxStops: STOPS[mode] });
    if (!plan.stops.length) break;
    let routed;
    try {
      routed = await api.route([start, ...plan.stops, end], mode, avoidHills);
    } catch (e) {
      if (!e.unroutable) throw e;
      continue; // e.g. a point in the water: try another shape
    }
    ratio = Math.min(2.6, Math.max(1, (ratio + 2 * (routed.length / plan.length)) / 3));
    if (routed.length > limit) continue;
    results.push({ routed, stops: plan.stops });
    const close = results.filter((r) => !r.fallback && Math.abs(r.routed.length / goal - 1) < 0.1);
    if (close.length >= 3) break;
  }

  const found = results.filter((r) => !r.fallback);
  const choices = found.length ? found : results;
  if (!choices.length) {
    throw new UserError('Couldn’t fit a route into that distance from here. Try again, raise it a little, or start closer to a street or path.');
  }
  status('Rating the cool factor…');
  // Road data costs a request each, so only rate the few closest to the right length.
  const off = (r) => r.routed.length / goal - 1;
  choices.sort((a, b) => Math.abs(off(a)) - Math.abs(off(b)));
  choices.length = Math.min(4, choices.length);
  for (const r of choices) {
    r.out = await describe(r.routed, r.stops, pois, o, api);
    r.score = (5 + r.out.cool.overall) * Math.exp(-((off(r) / 0.15) ** 2)) * (1 - 0.7 * overlapShare(r.routed.line));
  }
  choices.sort((a, b) => b.score - a.score);
  return choices[0].out;
}

/** Re-route a known list of stops (after a reload, or skipping one). */
export async function routeStops(o, stops, api) {
  const end = o.end || o.start;
  const lookUp = async (line) => (await api.landmarks(boxAround(line))).filter((p) => o.cats.includes(p.cat));
  const routed = await api.route([o.start, ...stops, end], o.mode, o.avoidHills);
  if (o.limit && routed.length > o.limit) return null;
  const pois = await lookUp(routed.line).catch(() => []); // the route still works without the extras
  const matched = stops.map((s) => (s.cat && pois.find((p) => p.name === s.name && distance(p, s) < 30)) || s);
  return describe(routed, matched, pois, o, api);
}
