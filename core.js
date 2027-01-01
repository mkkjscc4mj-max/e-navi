// Rechenkern: Strecke, Säulen an der Strecke, Ladestopps. Ohne Browser, siehe core.test.js.
const RAD = Math.PI / 180;
const KM = 111.195; // Kilometer pro Breitengrad

export function distance(a, b) {
  const h = Math.sin((b.lat - a.lat) * RAD / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin((b.lon - a.lon) * RAD / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Fahrtrichtung in Grad, 0 = Norden. */
export function bearing(a, b) {
  const y = Math.sin((b.lon - a.lon) * RAD) * Math.cos(b.lat * RAD);
  const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lon - a.lon) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/** Linienzug von Valhalla, sechs Nachkommastellen. */
export function decodeShape(str) {
  const out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, res = 0, b;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << shift; shift += 5; } while (b >= 32);
    return res & 1 ? ~(res >> 1) : res >> 1;
  };
  while (i < str.length) { lat += next(); lon += next(); out.push({ lat: lat / 1e6, lon: lon / 1e6 }); }
  return out;
}

export class RouteLine {
  constructor(points) {
    this.points = points;
    this.km = [];
    points.forEach((p, i) => this.km.push(i ? this.km[i - 1] + distance(points[i - 1], p) : 0));
  }
  get length() { return this.km.at(-1) ?? 0; }

  /** Nächster Punkt auf der Strecke. `from`/`to` begrenzen die Suche, damit sich kreuzende Abschnitte nicht verwechselt werden. */
  project(c, from = -Infinity, to = Infinity) {
    const kx = Math.cos(c.lat * RAD) * KM, { points: p, km } = this;
    let best = null;
    for (let i = 1; i < p.length; i++) {
      if (km[i] < from || km[i - 1] > to) continue;
      const ax = (p[i - 1].lon - c.lon) * kx, ay = (p[i - 1].lat - c.lat) * KM;
      const dx = (p[i].lon - p[i - 1].lon) * kx, dy = (p[i].lat - p[i - 1].lat) * KM, n = dx * dx + dy * dy;
      const t = n ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / n)) : 0;
      const offset = Math.hypot(ax + t * dx, ay + t * dy);
      if (!best || offset < best.offset) best = { along: km[i - 1] + t * (km[i] - km[i - 1]), offset };
    }
    return best;
  }

  at(target) {
    const { points: p, km } = this;
    if (target <= 0 || p.length < 2) return p[0];
    const i = km.findIndex((k) => k >= target);
    if (i < 1) return p.at(-1);
    const span = km[i] - km[i - 1], t = span ? (target - km[i - 1]) / span : 0;
    return { lat: p[i - 1].lat + (p[i].lat - p[i - 1].lat) * t, lon: p[i - 1].lon + (p[i].lon - p[i - 1].lon) * t };
  }

  slice(a, b) {
    if (b <= a || this.points.length < 2) return [];
    return [this.at(a), ...this.points.filter((_, i) => this.km[i] > a && this.km[i] < b), this.at(b)];
  }
}

/** Säulen höchstens `max` Kilometer neben der Strecke. `reach` sind die Fahrkilometer mit geschätztem Abstecher. */
export function corridor(stations, line, max = 3) {
  const la = line.points.map((p) => p.lat), lo = line.points.map((p) => p.lon), pad = max / 60;
  const lim = (v) => v.reduce(([a, b], x) => [Math.min(a, x), Math.max(b, x)], [Infinity, -Infinity]);
  const [s, n] = lim(la), [w, e] = lim(lo);
  // Grobes Raster entlang der Strecke, damit bei Tausenden Säulen nur nahe genau geprüft werden
  const cells = new Set(), size = 0.1, key = (y, x) => y * 10000 + x;
  line.points.forEach((p, i) => {
    const q = line.points[i + 1] ?? p, n = Math.ceil(Math.max(Math.abs(q.lat - p.lat), Math.abs(q.lon - p.lon)) / size) || 1;
    for (let k = 0; k < n; k++) cells.add(key(Math.floor((p.lat + (q.lat - p.lat) * k / n) / size), Math.floor((p.lon + (q.lon - p.lon) * k / n) / size)));
  });
  const close = (st) => { const y = Math.floor(st.lat / size), x = Math.floor(st.lon / size); for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) if (cells.has(key(y + i, x + j))) return true; return false; };
  const out = [];
  for (const st of stations) {
    if (st.lat < s - pad || st.lat > n + pad || st.lon < w - pad || st.lon > e + pad || !close(st)) continue;
    const p = line.project(st);
    if (p && p.offset <= max) out.push({ st, along: p.along, reach: p.along + p.offset * 1.4 });
  }
  return out.sort((a, b) => a.along - b.along);
}

export const isEWE = (s) => s.op === 'EWE Go';
export const kmPerPercent = (car) => car.kwh / car.use;
/** Verbrauch in kWh/100 km, der zu Restreichweite und Ladestand laut Auto passt; null bei unmöglichen Werten. */
export function useFrom(car, km, percent) {
  const use = Math.round(car.kwh * percent / km * 10) / 10;
  return percent > 0 && percent <= 100 && use >= 8 && use <= 60 ? use : null;
}

/** opt: { car, reserve, partners } */
export function advise(list, total, km, soc, opt, skip = new Set()) {
  const per = kmPerPercent(opt.car), max = km + Math.max(0, soc) * per, safe = km + Math.max(0, soc - opt.reserve) * per;
  if (safe >= total) return { type: 'none', arrival: soc - (total - km) / per };
  const ahead = list.filter((s) => s.along >= km && (opt.partners || isEWE(s.st)) && !skip.has(s.st.id));
  const charge = (s, ok) => ({ type: 'charge', stop: s, arrival: soc - (s.reach - km) / per, ok });
  const good = ahead.filter((s) => s.reach <= safe);
  if (good.length) {
    // EWE Go bevorzugen, wenn die Säule höchstens 50 km früher liegt
    const far = good.at(-1);
    return charge(good.findLast((s) => isEWE(s.st) && far.along - s.along <= 50) ?? far, true);
  }
  const near = ahead.reduce((a, b) => (!a || b.reach < a.reach ? b : a), null);
  if (near && near.reach <= max) return charge(near, false);
  return { type: 'out', near, missing: Math.max(0, (near ? near.reach : total) - max) };
}

export function plan(list, total, soc, opt, first = null, chargeTo = 80) {
  const per = kmPerPercent(opt.car), stops = [], used = new Set();
  let km = 0;
  while (stops.length < 20) {
    let stop = first;
    first = null;
    if (!stop) {
      const a = advise(list, total, km, soc, opt, used);
      if (a.type === 'none') return { stops, arrival: a.arrival, complete: true };
      if (a.type === 'out') break;
      stop = a.stop;
    }
    used.add(stop.st.id);
    stops.push(stop);
    soc = Math.max(chargeTo, soc - (stop.reach - km) / per) - (stop.reach - stop.along) / per;
    km = stop.along;
  }
  return { stops, arrival: soc - (total - km) / per, complete: false };
}

/** Säulen im Umkreis nach Luftlinie. Die echten Fahrkilometer prüft danach der Routendienst. */
export function nearby(stations, here, range, partners, limit = 10) {
  return stations.filter((s) => partners || isEWE(s)).map((s) => ({ s, d: distance(here, s) })).filter((x) => x.d <= range).sort((a, b) => a.d - b.d).slice(0, limit).map((x) => x.s);
}

export const fmtKm = (v) => v < 0.995 ? Math.round(v * 100) * 10 + ' m' : v < 10 ? v.toFixed(1).replace('.', ',') + ' km' : Math.round(v) + ' km';
export const sayKm = (v) => {
  if (v < 0.95) return Math.max(1, Math.round(v * 10)) * 100 + ' Metern';
  const n = Math.round(v);
  return n <= 1 ? 'einem Kilometer' : n + ' Kilometern';
};
export const fmtTime = (s) => { const m = Math.round(s / 60); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };

const WORDS = { zehn: 10, zwanzig: 20, dreißig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90, hundert: 100, einhundert: 100, zweihundert: 200, dreihundert: 300 };

/** Versteht gesprochene Sätze: { type: 'near', km, kw } | { type: 'rest', wc } | { type: 'goal', name } | { type: 'stop' } | null. km und kw sind null, wenn nicht genannt. */
export function parseSpeech(text) {
  const t = text.trim().replace(/[.!?]+$/, '');
  const low = t.toLowerCase().replace(/[a-zäöüß]+/g, (w) => WORDS[w] ?? w);
  if (/^(stopp?|beenden|abbrechen)$|navigation (beenden|stopp?en|abbrechen)/.test(low)) return { type: 'stop' };
  const km = low.match(/(\d+)(?:[.,]\d+)?\s*(?:km|kilometer)/), kw = low.match(/(\d+)\s*(?:kw|kilowatt)/) ?? low.match(/([1-4]\d0)er/);
  const pc = low.match(/(\d+)\s*(?:%|prozent)/);
  if (!km && !kw && /\b(wc|klo|toiletten?)\b/.test(low)) return { type: 'rest', wc: true };
  if (!km && !kw && /\b(rastplatz|raststätte|rasthof|rast|pause|parkplatz)\b/.test(low)) return { type: 'rest', wc: false };
  if (km || kw || pc || /säule|ladestation|reichweite|aufladen|\bladen\b/.test(low)) return { type: 'near', km: km ? Number(km[1]) : null, kw: kw ? Number(kw[1]) : /egal/.test(low) ? 0 : null, percent: pc ? Number(pc[1]) : null };
  const name = t.replace(/^(?:bitte\s+)?(?:ich (?:möchte|will|muss)\s+|navigier\w*\s+|navigation\s+|route\s+|fahr\w*\s+|bring\w*\s+|führ\w*\s+)?(?:(?:mich|uns|wir)\s+)?(?:bitte\s+)?(?:(?:nach|zum|zur|zu|in die|in den)\s+)?/i, '').replace(/\s+(?:fahren|navigieren|bitte)$/i, '').trim();
  return name ? { type: 'goal', name } : null;
}

// Der Routendienst rechnet höchstens 1500 km Luftlinie am Stück. Weiter geht es über einen dieser Orte an der Autobahn.
const HUBS = [[44.80, 20.35], [47.45, 18.98], [48.13, 16.45], [45.77, 15.87], [48.18, 11.72], [45.52, 9.28], [45.75, 4.92], [48.80, 2.48], [41.47, 2.17], [40.39, -3.66], [55.62, 12.45], [59.35, 17.95], [52.18, 20.88], [44.52, 11.27], [42.65, 23.42], [50.02, 14.55]].map(([lat, lon]) => ({ lat, lon }));
export const LIMIT = 1400;
/** null, wenn kein Zwischenpunkt nötig ist; undefined, wenn es auch damit zu weit ist. */
export function hub(a, b) {
  if (distance(a, b) <= LIMIT) return null;
  const l = HUBS.map((h) => ({ h, x: distance(a, h), y: distance(h, b) })).filter((o) => o.x <= LIMIT && o.y <= LIMIT), best = Math.min(...l.map((o) => o.x + o.y));
  return l.find((o) => o.x + o.y <= best * 1.04)?.h; // die Liste ist nach guter Autobahnanbindung sortiert
}

/** Entpackt die Auslandsdaten: rows = [Betreiber, lat, lon, Ladepunkte, kW, Ort, Land, Adresse]. */
export const unpack = (d, first) => d.rows.map(([o, lat, lon, points, kw, c, cc, address], i) => ({ id: first + i, op: d.ops[o], lat, lon, points, kw, city: d.cities[c], cc, address }));

const GREEK = Object.fromEntries('α a β v γ g δ d ε e ζ z η i θ th ι i κ k λ l μ m ν n ξ x ο o π p ρ r σ s ς s τ t υ y φ f χ ch ψ ps ω o'.split(' ').reduce((l, x, i, a) => i % 2 ? l : [...l, [x, a[i + 1]]], []));
const CYRILLIC = Object.fromEntries('а a б b в v г g д d е e ж sch з z и i й j к k л l м m н n о o п p р r с s т t у u ф f х h ц z ч tsch ш sch щ scht ъ a ь j ю ju я ja ј j љ lj њ nj ћ tsch ђ dsch џ dsch ѓ gj ќ kj ѕ ds'.split(' ').reduce((l, x, i, a) => i % 2 ? l : [...l, [x, a[i + 1]]], []));
/** Griechische und kyrillische Straßennamen in lateinischer Schrift, damit man sie lesen und die deutsche Stimme sie sprechen kann. */
export const latin = (t) => !/[\u0370-\u03ff\u0400-\u04ff\u1f00-\u1fff]/.test(t ?? '') ? t : t.replace(/ο[υύ]/g, 'ou').replace(/Ο[υύΥ]/g, 'Ou').replace(/[\u0370-\u03ff\u0400-\u04ff\u1f00-\u1fff]/g, (ch) => {
  const low = ch.toLowerCase(), b = GREEK[low] ?? CYRILLIC[low] ?? GREEK[low.normalize('NFD')[0]] ?? CYRILLIC[low.normalize('NFD')[0]] ?? ch;
  return ch === low ? b : b[0].toUpperCase() + b.slice(1);
});
