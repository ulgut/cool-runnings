// What counts as interesting, how to ask OpenStreetMap for it, and how much each thing is worth.
import { distance } from './geo.js';

export const CATEGORIES = {
  history: { label: 'History', color: '#8a4b14' },
  charm: { label: 'Charming streets & shops', short: 'Charm', color: '#b02a6b' },
  nature: { label: 'Nature & views', short: 'Nature', color: '#2f7d32' },
  culture: { label: 'Museums & art', short: 'Culture', color: '#6a3fa0' },
};

const SHOPS = {
  books: 1.3, antiques: 1.3, second_hand: 0.9, art: 1.1, craft: 1, music: 1.2, musical_instrument: 1,
  collector: 1.2, games: 1, toys: 0.8, chocolate: 1, cheese: 1.1, tea: 1, spices: 1, pottery: 1.1,
  photo: 0.6, stationery: 0.8, farm: 1, model: 1, anime: 0.9, vintage: 1.1,
};
// Tagged "historic" but rarely worth a detour.
const DULL_HISTORIC = new Set(['no', 'boundary_stone', 'milestone', 'district']);

/** Overpass query for a bounding box. Large areas are limited to notable (wikidata-linked) places. */
export function buildQuery({ south, west, north, east }, notableOnly) {
  const n = notableOnly ? '["name"]["wikidata"]' : '["name"]';
  const bbox = [south, west, north, east].map((v) => v.toFixed(4)).join(',');
  // Separate outputs, so a city full of plaques can't crowd out its parks.
  return `[out:json][timeout:25][bbox:${bbox}];
(
  nwr["historic"]${n};
  nwr["man_made"="lighthouse"]${n};
);
out center tags 1500;
(
  nwr["tourism"~"^(museum|gallery|attraction|artwork)$"]${n};
  nwr["amenity"="arts_centre"]${n};
);
out center tags 1200;
(
  nwr["tourism"="viewpoint"]["name"];
  nwr["natural"~"^(peak|beach|cape|arch|cave_entrance)$"]${n};
  nwr["waterway"="waterfall"]["name"];
  nwr["leisure"~"^(park|garden|nature_reserve)$"]${n};
);
out center tags 1200;
(
  nwr["shop"~"^(${Object.keys(SHOPS).join('|')})$"]["name"][!"brand"];
  nwr["amenity"="marketplace"]["name"];
  node["place"~"^(village|hamlet)$"]["name"];
);
out center tags 1500;
way["highway"~"^(pedestrian|living_street|residential|footway)$"]["name"]["surface"~"^(sett|cobblestone|unhewn_cobblestone)$"];
out center tags 200;
way["highway"="pedestrian"]["name"];
out center tags 200;`;
}

export function classify(tags) {
  const t = tags;
  if (/^(museum|gallery)$/.test(t.tourism) || t.amenity === 'arts_centre') {
    return { cat: 'culture', kind: t.tourism === 'gallery' ? 'Gallery' : t.amenity ? 'Arts centre' : 'Museum', weight: t.tourism === 'museum' ? 2 : 1.4 };
  }
  if (t.tourism === 'viewpoint') return { cat: 'nature', kind: 'Viewpoint', weight: 2 };
  if (t.waterway === 'waterfall') return { cat: 'nature', kind: 'Waterfall', weight: 2.2 };
  if (t.historic && !DULL_HISTORIC.has(t.historic)) {
    const minor = /^(memorial|wayside_cross|wayside_shrine|plaque)$/.test(t.historic) || t.memorial;
    return { cat: 'history', kind: t.historic === 'yes' ? 'Historic site' : t.historic, weight: minor ? 0.9 : 1.7 };
  }
  if (t.man_made === 'lighthouse') return { cat: 'history', kind: 'Lighthouse', weight: 2 };
  if (t.tourism === 'artwork') return { cat: 'culture', kind: t.artwork_type || 'Artwork', weight: 0.8 };
  if (t.tourism === 'attraction') return { cat: 'culture', kind: 'Attraction', weight: 1.4 };
  if (/^(peak|beach|cape|arch|cave_entrance)$/.test(t.natural)) return { cat: 'nature', kind: t.natural, weight: 1.6 };
  if (/^(park|garden|nature_reserve)$/.test(t.leisure)) {
    return { cat: 'nature', kind: t.leisure, weight: t.leisure === 'park' ? 1 : 1.3 };
  }
  if (t.amenity === 'marketplace') return { cat: 'charm', kind: 'Market', weight: 1.6 };
  if (SHOPS[t.shop]) return { cat: 'charm', kind: t.shop === 'books' ? 'Bookshop' : `${t.shop} shop`, weight: SHOPS[t.shop], shop: true };
  if (/^(village|hamlet)$/.test(t.place)) return { cat: 'charm', kind: t.place, weight: t.place === 'village' ? 1.8 : 1.1 };
  if (/^(sett|cobblestone|unhewn_cobblestone)$/.test(t.surface) && t.highway) return { cat: 'charm', kind: 'Cobbled street', weight: 1.7 };
  if (t.highway === 'pedestrian') return { cat: 'charm', kind: 'Car-free street', weight: 1.4 };
  return null;
}

/** Only ever produce http(s) links: tag values are user-submitted. */
export function infoLink(tags) {
  const m = /^([a-z-]{2,12}):(.+)$/.exec(tags.wikipedia || '');
  if (m) return `https://${m[1]}.wikipedia.org/wiki/${encodeURIComponent(m[2].replace(/ /g, '_'))}`;
  const site = tags.website || tags['contact:website'];
  return /^https?:\/\//i.test(site || '') ? site : null;
}

export function parseLandmarks(elements) {
  const seen = new Set();
  const byName = new Map();
  const out = [];
  for (const el of elements) {
    const id = `${el.type}/${el.id}`;
    const tags = el.tags || {};
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (seen.has(id) || lat == null || !tags.name) continue;
    if (/^(private|no)$/.test(tags.access || '') || /^untitled$/i.test(tags.name)) continue;
    const c = classify(tags);
    if (!c) continue;
    seen.add(id);
    // The same place is often mapped as both a point and a building.
    const twins = byName.get(tags.name) || [];
    if (twins.some((t) => distance(t, { lat, lon }) < 150)) continue;
    const kind = c.kind.replace(/_/g, ' ');
    const poi = {
      id, lat, lon, name: tags.name, cat: c.cat,
      kind: kind[0].toUpperCase() + kind.slice(1),
      weight: c.weight * (tags.wikipedia || tags.wikidata ? 1.7 : 1),
      link: infoLink(tags),
    };
    if (c.shop) poi.shop = true;
    byName.set(tags.name, [...twins, poi]);
    out.push(poi);
  }
  boostShopStreets(out);
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** One shop is a shop; several independents close together are a street worth strolling. */
function boostShopStreets(pois) {
  const shops = pois.filter((p) => p.shop);
  for (const s of shops) {
    const neighbours = shops.filter((o) => o !== s && Math.abs(o.lat - s.lat) < 0.002 && distance(o, s) < 130).length;
    s.weight *= 0.7 + 0.25 * Math.min(neighbours, 5);
  }
}
