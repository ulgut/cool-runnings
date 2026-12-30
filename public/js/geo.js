// Geometry helpers. Points are {lat, lon}; planar work happens in local metres.
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

export function distance(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Equirectangular projection around an origin; accurate enough at city scale. */
export function projector(origin) {
  const kx = R * Math.cos(rad(origin.lat)) * (Math.PI / 180);
  const ky = R * (Math.PI / 180);
  return {
    toXY: (p) => ({ x: (p.lon - origin.lon) * kx, y: (p.lat - origin.lat) * ky }),
    toLL: (q) => ({ lat: origin.lat + q.y / ky, lon: origin.lon + q.x / kx }),
  };
}

/** Decode an encoded polyline (Valhalla uses 6 decimal places). */
export function decodePolyline(str, precision = 6) {
  const f = 10 ** precision;
  const out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, result = 0, byte;
    do {
      byte = str.charCodeAt(i++) - 63;
      result |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push({ lat: lat / f, lon: lon / f });
  }
  return out;
}

/** Points every `step` metres along a line, each with `at` = metres from the start. */
export function resample(line, step) {
  if (!line.length) return [];
  const out = [{ ...line[0], at: 0 }];
  let travelled = 0, nextAt = step;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const d = distance(a, b);
    while (d > 0 && nextAt <= travelled + d) {
      const t = (nextAt - travelled) / d;
      out.push({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t, at: nextAt });
      nextAt += step;
    }
    travelled += d;
  }
  if (travelled - out[out.length - 1].at > 1) out.push({ ...line[line.length - 1], at: travelled });
  return out;
}

/** Small seeded PRNG (mulberry32). */
export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
