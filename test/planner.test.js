import assert from 'node:assert/strict';
import test from 'node:test';
import { distance, projector } from '../public/js/geo.js';
import { wayType } from '../public/js/api.js';
import { parseLandmarks } from '../public/js/landmarks.js';
import { coolFactor, generate, routeStops } from '../public/js/planner.js';
import { googleMapsUrl } from '../public/js/share.js';
import { decode, encode, problem } from '../public/js/state.js';

const start = { lat: 10, lon: 20, name: 'Start' };
const { toLL } = projector(start);
const cats = ['history', 'charm', 'nature', 'culture'];
const pois = Array.from({ length: 200 }, (_, i) => ({
  id: `node/${i}`, name: `Place ${i}`, cat: cats[i % 4], weight: 1 + (i % 3) / 2,
  ...toLL({ x: ((i * 397) % 4000) - 2000, y: ((i * 811) % 4000) - 2000 }),
}));
/** Offline stand-in for the services: streets are `detour` times longer than straight lines. */
const fake = (detour = 1.35, places = pois) => ({
  async route(pts) {
    const length = pts.reduce((s, p, i) => (i ? s + distance(pts[i - 1], p) : 0), 0) * detour;
    return { length, seconds: length / 1.3, line: pts.map(({ lat, lon }) => ({ lat, lon })) };
  },
  async landmarks() { return places; },
  async wayTypes() { return { path: 600, sidewalk: 0, lane: 0, quiet: 300, busy: 100 }; },
});
const base = { start, mode: 'walk', cats, avoidHills: false };

test('the distance is never exceeded, whatever the local street pattern', async () => {
  for (const detour of [1.05, 1.35, 1.9, 2.4]) for (let seed = 0; seed < 15; seed++) {
    const r = await generate({ ...base, limit: 5000, seed }, fake(detour)).catch((e) => e);
    if (r instanceof Error) assert.match(r.message, /into that distance/);
    else assert.ok(r.length <= 5000, `${r.length} at detour ${detour}`);
  }
});

test('loops land near the requested distance and pass landmarks', async () => {
  for (let seed = 0; seed < 15; seed++) {
    const r = await generate({ ...base, limit: 5000, seed }, fake());
    assert.ok(Math.abs(r.length / 5000 - 1) < 0.2, `${r.length}`);
    assert.ok(r.passed.filter((p) => p.stop).length >= 2);
  }
});

test('different seeds give different routes; the same seed repeats', async () => {
  const go = async (seed) => (await generate({ ...base, limit: 5000, seed }, fake())).stops.map((s) => s.id).join();
  assert.equal(await go(1), await go(1));
  assert.ok(new Set(await Promise.all([1, 2, 3, 4, 5, 6].map(go))).size >= 4);
});

test('a destination that is further than the limit is refused with its distance', async () => {
  const end = toLL({ x: 4000, y: 0 });
  await assert.rejects(generate({ ...base, end, limit: 3000, seed: 1 }, fake()), (e) => e.over > 3000);
});

test('one-way trips end at the destination, with or without a distance', async () => {
  const end = toLL({ x: 2000, y: 500 });
  const r = await generate({ ...base, end, limit: 4500, seed: 3 }, fake());
  assert.ok(distance(r.line.at(-1), end) < 1 && r.length <= 4500);
  const free = await generate({ ...base, end, seed: 3 }, fake());
  assert.ok(distance(free.line.at(-1), end) < 1);
});

test('somewhere with no landmarks still gets a loop', async () => {
  const r = await generate({ ...base, limit: 5000, seed: 1 }, fake(1.35, []));
  assert.equal(r.passed.length, 0);
  assert.ok(r.length > 3500);
});

test('skipping a stop cannot break the limit', async () => {
  assert.equal(await routeStops({ ...base, limit: 100 }, pois.slice(0, 2), fake()), null);
});

test('better roads and more landmarks both raise the cool factor', () => {
  const good = { path: 900, quiet: 100, lane: 0, busy: 0 }, bad = { path: 0, quiet: 100, lane: 0, busy: 900 };
  const f = (n, w) => coolFactor(pois.slice(0, n), 5000, w, cats, 'walk').overall;
  assert.ok(f(20, good) > f(20, bad));
  assert.ok(f(40, good) > f(8, good));
});

test('road friendliness depends on how you travel', () => {
  const f = (w, mode) => coolFactor([], 5000, w, cats, mode).roads;
  assert.ok(f({ lane: 1 }, 'bike') > 90 && f({ sidewalk: 1 }, 'walk') > 90);
  assert.ok(f({ sidewalk: 1 }, 'bike') < 50 && f({ busy: 1 }, 'bike') < 20);
  const main = { use: 'road', road_class: 'primary' };
  assert.equal(wayType({ ...main, cycle_lane: 'separated' }, 'bike'), 'lane');
  assert.equal(wayType({ ...main, sidewalk: 'both' }, 'walk'), 'sidewalk');
  assert.equal(wayType(main, 'bike'), 'busy');
});

test('saved trips round-trip, and hostile ones are ignored', () => {
  const s = { ...decode(''), start, distance: 4, stops: [{ lat: 10.01, lon: 20.01, name: 'A, B ~ <i>&=', cat: 'nature' }, { lat: 9.99, lon: 20.02 }] };
  const back = decode(`#${encode(s)}`);
  assert.equal(back.stops[0].name, 'A, B - <i>&=');
  assert.equal(back.stops[0].cat, 'nature');
  assert.equal(back.stops[1].cat, undefined);
  assert.equal(back.distance, 4);
  const bad = decode('#from=999,0,x&mode=__proto__&units=constructor&like=toString&via=1,2,9,x~zzz&dist=-3');
  assert.equal(bad.start, null);
  assert.equal(bad.stops, null);
  assert.equal(bad.distance, null);
  assert.equal(bad.mode, 'walk');
});

test('Google Maps links stay within its nine-waypoint limit, in order', async () => {
  const r = await generate({ ...base, limit: 5000, seed: 2 }, fake());
  const q = new URL(googleMapsUrl({ ...r, length: r.length / 1.35 }, start, null, 'bike')).searchParams;
  const w = q.get('waypoints').split('|');
  assert.ok(w.length > 0 && w.length <= 9);
  assert.equal(q.get('origin'), q.get('destination'));
  assert.equal(q.get('travelmode'), 'bicycling');
});

test('landmark parsing drops duplicates, private places and unsafe links', () => {
  const el = (id, tags, lat = 10) => ({ type: 'node', id, lat, lon: 20, tags });
  const out = parseLandmarks([
    el(1, { name: 'Old Fort', historic: 'fort', website: 'javascript:alert(1)' }),
    el(2, { name: 'Old Fort', historic: 'fort' }, 10.0005),
    el(3, { name: 'Secret', tourism: 'museum', access: 'private' }),
    el(4, { name: 'Books', shop: 'books', wikipedia: 'en:Some Shop' }),
  ]);
  assert.deepEqual(out.map((p) => p.name), ['Old Fort', 'Books']);
  assert.equal(out[0].link, null);
  assert.equal(out[1].link, 'https://en.wikipedia.org/wiki/Some_Shop');
});

test('a destination further away in a straight line than the distance is an error', () => {
  const s = { ...decode(''), start, end: toLL({ x: 5000, y: 0 }), units: 'km' };
  assert.equal(problem({ ...s, distance: 4 }).field, 'distance');
  assert.match(problem({ ...s, distance: 4 }).text, /5\.0\d km away in a straight line/);
  assert.equal(problem({ ...s, distance: 6 }), null);
  assert.equal(problem({ ...s, distance: null }), null);
  assert.equal(problem({ ...s, distance: 4, units: 'mi' }), null);
});
