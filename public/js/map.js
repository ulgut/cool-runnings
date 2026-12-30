import * as maplibregl from '../vendor/maplibre/maplibre-gl.mjs';

export const { Popup, Marker, LngLatBounds } = maplibregl;
export const ll = (p) => [p.lon, p.lat];

export function createMap(container, options = {}) {
  const map = new maplibregl.Map({
    container,
    style: 'https://tiles.openfreemap.org/styles/bright',
    center: [-122.4376, 37.7678], // San Francisco, until a start is chosen
    zoom: 11.3,
    attributionControl: { compact: false },
    ...options,
  });
  map.addControl(new maplibregl.NavigationControl(), 'top-right');
  return map;
}

export function pin(kind, label) {
  const el = document.createElement('div');
  el.className = `pin pin-${kind}`;
  el.textContent = label;
  return el;
}

/** Click the map to choose the start or destination. Returns a function that closes the popup. */
export function pickOnMap(map, setPlace) {
  let popup = null;
  map.on('click', (e) => {
    if (e.defaultPrevented) return;
    const box = document.createElement('div');
    box.className = 'pick';
    popup?.remove();
    popup = new Popup({ closeButton: false, offset: 6 }).setLngLat(e.lngLat).setDOMContent(box).addTo(map);
    const { lat, lng } = e.lngLat.wrap();
    for (const [key, text] of [['start', 'Start here'], ['end', 'Finish here']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.addEventListener('click', () => { popup.remove(); setPlace(key, { lat, lon: lng }); });
      box.append(b);
    }
  });
  return () => popup?.remove();
}
