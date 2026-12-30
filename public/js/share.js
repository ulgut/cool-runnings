// Hand-off to Google Maps. Its links take an origin, a destination and up to nine
// waypoints, never an exact path, so the waypoints are chosen to hold the shape.
import { resample } from './geo.js';

const MAX_WAYPOINTS = 9;

export function googleMapsUrl({ line, passed, length }, start, end, mode) {
  const pointAt = pointFinder(line, length);
  const marks = passed.filter((p) => p.stop).map((p) => p.at).slice(0, MAX_WAYPOINTS);
  // Spend spare waypoints on the longest unguided stretches.
  while (marks.length < MAX_WAYPOINTS) {
    const all = [0, ...marks, length];
    let i = 1;
    for (let j = 2; j < all.length; j++) if (all[j] - all[j - 1] > all[i] - all[i - 1]) i = j;
    if (all[i] - all[i - 1] < 300) break;
    marks.push((all[i] + all[i - 1]) / 2);
    marks.sort((a, b) => a - b);
  }
  const fmt = (p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
  const q = new URLSearchParams({ api: 1, origin: fmt(start), destination: fmt(end || start), travelmode: mode === 'bike' ? 'bicycling' : 'walking' });
  if (marks.length) q.set('waypoints', marks.map((m) => fmt(pointAt(m))).join('|'));
  return `https://www.google.com/maps/dir/?${q}`;
}

function pointFinder(line, length) {
  const pts = resample(line, Math.max(10, length / 2000));
  return (m) => pts.reduce((best, p) => (Math.abs(p.at - m) < Math.abs(best.at - m) ? p : best));
}
