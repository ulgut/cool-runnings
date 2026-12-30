import { bindForm } from './form.js';
import { createMap, ll, LngLatBounds, Marker, pickOnMap, pin } from './map.js';
import { defaults, encode, problem } from './state.js';
import { setStatus } from './status.js';

const state = defaults();
let map = null;
let closePicker = () => {};
const markers = {};

const form = bindForm(document.querySelector('#trip'), state, {
  near: () => (map && map.getZoom() > 5 ? { lat: map.getCenter().lat, lon: map.getCenter().lng } : null),
  onChange(what) {
    closePicker();
    if (!what.endsWith('-name')) setStatus('');
    if (what === 'start' || what === 'end') showPlaces();
  },
  onSubmit(showProblem) {
    const p = problem(state);
    if (p) return showProblem(p);
    location.href = `planner.html#${encode(state)}`;
  },
});

function showPlaces() {
  if (!map) return;
  const set = ['start', 'end'].filter((k) => state[k]);
  for (const k of ['start', 'end']) {
    markers[k]?.remove();
    if (state[k]) markers[k] = new Marker({ element: pin(k, k === 'start' ? 'A' : 'B') }).setLngLat(ll(state[k])).addTo(map);
  }
  if (!set.length) return;
  const bounds = set.reduce((b, k) => b.extend(ll(state[k])), new LngLatBounds());
  map.fitBounds(bounds, { padding: 70, maxZoom: 14, duration: 600 });
}

try {
  map = createMap('map');
  closePicker = pickOnMap(map, form.setPlace);
} catch (e) {
  console.error(e);
  document.querySelector('#map').textContent = 'The map needs WebGL, which this browser has turned off. The form still works.';
}
