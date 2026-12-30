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
  map.addControl(new SatelliteControl(), 'top-right');
  return map;
}

const SATELLITE_KEY = 'cool-runnings-satellite';

/** A button that swaps the drawn map for aerial photos, keeping the labels on top. */
class SatelliteControl {
  onAdd(map) {
    this.map = map;
    try { this.on = localStorage.getItem(SATELLITE_KEY) === '1'; } catch { this.on = false; }
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.className = 'satellite';
    this.button.title = 'Satellite view';
    this.button.setAttribute('aria-label', 'Satellite view');
    this.button.innerHTML = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
      <path d="m9.5 9.5 5 5 2-2a1.4 1.4 0 0 0 0-2l-3-3a1.4 1.4 0 0 0-2 0z"/><path d="m8 3 4 4-3 3-4-4zM17 12l4 4-3 3-4-4zM9 12.5 7 14.5M4 15a5 5 0 0 1 5 5M4 19.5h.01"/></svg>`;
    this.button.addEventListener('click', () => {
      this.on = !this.on;
      try { localStorage.setItem(SATELLITE_KEY, this.on ? '1' : '0'); } catch { /* just not remembered */ }
      this.show();
    });
    this.box = document.createElement('div');
    this.box.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    this.box.append(this.button);
    if (map.isStyleLoaded()) this.show(); else map.once('style.load', () => this.show());
    return this.box;
  }

  onRemove() { this.box.remove(); }

  show() {
    const { map, on } = this;
    this.button.setAttribute('aria-pressed', String(on));
    if (on && !map.getSource('satellite')) {
      map.addSource('satellite', {
        type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Imagery © Esri, Vantor, Earthstar Geographics',
      });
      const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol');
      map.addLayer({ id: 'satellite', type: 'raster', source: 'satellite' }, firstLabel?.id);
    }
    if (map.getLayer('satellite')) map.setLayoutProperty('satellite', 'visibility', on ? 'visible' : 'none');
  }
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
