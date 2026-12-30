// Trip settings live in the URL fragment, so a reload or bookmark brings the route back. The
// fragment (which holds your location) is never sent to whoever hosts the site.
import { distance } from './geo.js';
import { CATEGORIES } from './landmarks.js';

export const UNITS = { mi: 1609.344, km: 1000 };
export const MAX_KM = { run: 60, walk: 40, bike: 120 };
export const MODES = ['run', 'walk', 'bike'];

const CATS = Object.keys(CATEGORIES);
const place = (p) => [p.lat.toFixed(5), p.lon.toFixed(5), p.name].join(',');
function readPlace(s) {
  const m = /^(-?[\d.]+),(-?[\d.]+),([\s\S]*)$/.exec(s || '');
  if (!m || !(Math.abs(m[1]) <= 90) || !(Math.abs(m[2]) <= 180)) return null;
  return { lat: +m[1], lon: +m[2], name: m[3] || 'Dropped pin' };
}
const positive = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);

export function defaults() {
  const imperial = /-(US|GB|LR|MM)$/.test(globalThis.navigator?.language || '');
  return { start: null, end: null, mode: 'walk', distance: 3, units: imperial ? 'mi' : 'km', cats: Object.keys(CATEGORIES), avoidHills: false, stops: null };
}

export function encode(s) {
  const q = new URLSearchParams();
  if (s.start) q.set('from', place(s.start));
  if (s.end) q.set('to', place(s.end));
  q.set('mode', s.mode);
  if (s.distance) q.set('dist', s.distance);
  q.set('units', s.units);
  if (s.cats.length < Object.keys(CATEGORIES).length) q.set('like', s.cats.join('.'));
  if (s.avoidHills) q.set('flat', '1');
  // "~" separates stops: lat,lon,category number,name
  if (s.stops?.length) {
    q.set('via', s.stops.map((p) => [p.lat.toFixed(5), p.lon.toFixed(5), p.cat ? CATS.indexOf(p.cat) : '', (p.name || '').replaceAll('~', '-')].join(',')).join('~'));
  }
  // These are safe in a fragment, and leaving them readable keeps links short.
  return q.toString().replaceAll('%2C', ',').replaceAll('%7E', '~');
}

/** Parse a fragment. Links can come from anyone, so every field is validated. */
export function decode(hash) {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  const s = defaults();
  s.start = readPlace(q.get('from'));
  s.end = readPlace(q.get('to'));
  if (MODES.includes(q.get('mode'))) s.mode = q.get('mode');
  if (Object.hasOwn(UNITS, q.get('units') || '')) s.units = q.get('units');
  if (q.has('from')) s.distance = positive(q.get('dist'));
  if (q.has('like')) {
    const cats = q.get('like').split('.').filter((c) => Object.hasOwn(CATEGORIES, c));
    if (cats.length) s.cats = cats;
  }
  s.avoidHills = q.get('flat') === '1';
  const via = (q.get('via') || '').split('~').map((v) => /^(-?[\d.]+),(-?[\d.]+),(\d?),([\s\S]*)$/.exec(v));
  if (via.length <= 8 && via.every((m) => m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180)) {
    s.stops = via.map(([, lat, lon, cat, name]) => ({
      id: `via/${lat},${lon}`, lat: +lat, lon: +lon, name: name.slice(0, 200), weight: 1,
      ...(cat && CATS[cat] ? { cat: CATS[cat] } : {}),
    }));
  }
  return s;
}

/** What's wrong with the trip, and in which field; null if nothing. */
export function problem(s) {
  if (!s.start) return { field: 'start', text: 'Choose a starting location from the list, or click the map.' };
  if (!s.end && !s.distance) return { field: 'distance', text: 'Enter a distance.' };
  const max = (MAX_KM[s.mode] * 1000) / UNITS[s.units];
  if (s.distance > max) {
    return { field: 'distance', text: `Keep it under ${Math.floor(max)} ${s.units} for a ${s.mode}.` };
  }
  if (s.distance && s.distance * UNITS[s.units] < 500) {
    return { field: 'distance', text: `That’s too short for a route. Try at least ${s.units === 'mi' ? '0.4 mi' : '0.5 km'}.` };
  }
  if (s.end && s.distance) {
    // Streets are never shorter than a straight line, so this can't work. (The planner checks the streets.)
    const apart = distance(s.start, s.end) / UNITS[s.units];
    if (apart > s.distance) {
      const shown = (Math.ceil(apart * 100) / 100).toFixed(2);
      return { field: 'distance', text: `Your destination is ${shown} ${s.units} away in a straight line, which is over your ${s.distance} ${s.units}. Raise the distance or pick a closer destination.` };
    }
  }
  if (!s.cats.length) return { field: 'cats', text: 'Pick at least one kind of thing to go past.' };
  return null;
}
