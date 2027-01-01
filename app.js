import * as maplibregl from './vendor/maplibre-gl.mjs';
import { RouteLine, advise, bearing, corridor, decodeShape, distance, fmtKm, fmtTime, hub, isEWE, latin, kmPerPercent, nearby, parseSpeech, plan, sayKm, unpack, useFrom } from './core.js?v=6';

const VALHALLA = 'https://valhalla1.openstreetmap.de';
const PHOTON = 'https://photon.komoot.io/api/';
const $ = (id) => document.getElementById(id);
const pct = (v) => Math.round(v) + '\u00a0%';
const title = (s) => s.rest ? s.name : `${s.op} ${s.city}`;

// ---------- Einstellungen ----------
const CARS = [
  { name: 'VW ID.4 (77 kWh)', kwh: 77, use: 20 },
  { name: 'VW ID.4 (52 kWh)', kwh: 52, use: 19 },
  { name: 'VW ID.3 (58 kWh)', kwh: 58, use: 17 },
  { name: 'Eigenes Fahrzeug', kwh: 60, use: 18 },
];
const cfg = { cars: CARS, car: 0, soc: 80, reserve: 15, partners: true, voice: true, kw: 0, pois: true };
try { Object.assign(cfg, JSON.parse(localStorage.getItem('enavi') || '{}')); } catch { /* Standardwerte */ }
const save = () => { try { localStorage.setItem('enavi', JSON.stringify(cfg)); } catch { /* privater Modus */ } };
const car = () => cfg.cars[cfg.car] ?? cfg.cars[0];
const per = () => kmPerPercent(car());
const range = () => cfg.soc * per();
const fast = (s) => s.kw >= cfg.kw;
const from = () => cfg.kw ? ` ab ${cfg.kw} kW` : '';
const opt = () => ({ car: car(), reserve: cfg.reserve, partners: cfg.partners });

// ---------- Zustand ----------
const S = {
  phase: 'idle', // idle, preview, driving, charging
  here: null, heading: 0, speed: 0,
  dest: null, direct: null, list: [], advice: null, plan: null, chosen: null,
  legs: [], progress: 0,
  follow: true, busy: false, job: 0,
};
let stations = [], places = [], spoken = new Set(), off = 0, lastReroute = 0, warned = false;

// ---------- Karte ----------
const dark = matchMedia('(prefers-color-scheme: dark)');
const styleUrl = () => `https://tiles.openfreemap.org/styles/${dark.matches ? 'fiord' : 'liberty'}`;
const map = new maplibregl.Map({ container: 'map', style: styleUrl(), center: [9.5, 51.8], zoom: 5.5, attributionControl: { compact: true } });
const empty = { type: 'FeatureCollection', features: [] };
map.on('style.load', () => {
  // Kartenbeschriftung auf Deutsch
  for (const l of map.getStyle().layers) if (l.type === 'symbol' && JSON.stringify(l.layout?.['text-field'] ?? '').includes('name')) map.setLayoutProperty(l.id, 'text-field', ['coalesce', ['get', 'name:de'], ['get', 'name:latin'], ['get', 'name']]);
  map.addSource('route', { type: 'geojson', data: empty });
  map.addSource('stations', { type: 'geojson', data: empty });
  map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': 11 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 7 } });
  map.addLayer({ id: 'stations', type: 'circle', source: 'stations', paint: {
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, ['case', ['get', 'next'], 11, 4], 12, ['case', ['get', 'next'], 13, 9]],
    'circle-color': ['case', ['get', 'ewe'], '#0a49c2', '#ffffff'],
    'circle-stroke-color': ['case', ['get', 'next'], '#f28a1c', ['get', 'ewe'], '#ffffff', '#0d1b2a'],
    'circle-stroke-width': ['case', ['get', 'next'], 5, 1.5] } });
  map.addSource('pois', { type: 'geojson', data: empty });
  map.addLayer({ id: 'pois', type: 'circle', source: 'pois', paint: { 'circle-radius': 11, 'circle-color': ['case', ['get', 'wc'], '#1f7a4d', '#5b6770'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } }, 'stations');
  map.addLayer({ id: 'pois-text', type: 'symbol', source: 'pois', layout: { 'text-field': ['get', 'text'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true }, paint: { 'text-color': '#fff' } }, 'stations');
  drawMap();
  drawPois();
});
dark.addEventListener('change', () => map.setStyle(styleUrl()));
map.on('click', (e) => {
  if (!map.getLayer('stations')) return;
  const r = 18, f = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ['stations'] });
  const near = f.map((x) => stations.find((s) => s.id === x.properties.id)).filter(Boolean).sort((a, b) => distance(a, { lat: e.lngLat.lat, lon: e.lngLat.lng }) - distance(b, { lat: e.lngLat.lat, lon: e.lngLat.lng }))[0];
  if (near) return openStation(near);
  const poi = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ['pois'] })[0];
  if (poi) openStation(shown.find((s) => s.id === poi.properties.id));
});
map.on('dragstart', () => { S.follow = false; });
map.on('moveend', () => { if (!S.direct && S.phase === 'idle') drawStations(); drawPois(); });

const me = document.createElement('div');
me.className = 'me';
me.innerHTML = '<svg viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="13" fill="#fff"/><path d="M15 4 23 23l-8-4-8 4z" fill="#0a49c2"/></svg>';
const meMarker = new maplibregl.Marker({ element: me, rotationAlignment: 'map', pitchAlignment: 'map' });
const destMarker = new maplibregl.Marker({ color: '#0d1b2a' });

const lineFeature = (pts, color) => ({ type: 'Feature', properties: { color }, geometry: { type: 'LineString', coordinates: pts.map((p) => [p.lon, p.lat]) } });

/** Blau: mit Reserve erreichbar. Orange: nur mit der Reserve. Grau: außer Reichweite. */
function drawMap() {
  const src = map.getSource('route');
  if (!src) return;
  const line = S.phase === 'driving' ? S.legs[0]?.line : S.direct?.line, from = S.phase === 'driving' ? S.progress : 0;
  const features = [];
  if (line) {
    const max = from + range(), safe = Math.max(from, max - cfg.reserve * per());
    for (const [a, b, color] of [[max, line.length, '#7d8a92'], [safe, Math.min(max, line.length), '#f28a1c'], [from, Math.min(safe, line.length), '#0a49c2']]) {
      const pts = line.slice(a, b);
      if (pts.length > 1) features.push(lineFeature(pts, color));
    }
  }
  src.setData({ type: 'FeatureCollection', features });
  drawStations();
}

function drawStations() {
  const src = map.getSource('stations');
  if (!src) return;
  const next = nextStop();
  let show = [];
  if (S.phase === 'driving') show = [S.legs[0]?.station].filter(Boolean);
  else if (S.direct) show = S.list.map((x) => x.st);
  else if (map.getZoom() > 7.5) { const b = map.getBounds(); show = stations.filter((s) => b.contains([s.lon, s.lat])); }
  if (S.phase !== 'driving') show = show.filter((s) => (cfg.partners || isEWE(s)) && fast(s));
  if (next && !show.includes(next)) show.push(next);
  src.setData({ type: 'FeatureCollection', features: show.map((s) => ({ type: 'Feature', properties: { id: s.id, ewe: isEWE(s), next: s === (next ?? S.legs[0]?.station) }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) });
}

function camera(quick) {
  if (!S.here || !S.follow) return;
  const height = innerHeight - $('panel').offsetHeight;
  if (S.phase === 'driving') map.easeTo({ center: [S.here.lon, S.here.lat], bearing: S.heading, pitch: 50, zoom: S.speed > 22 ? 14.5 : 16, duration: quick ? 0 : 900, easing: (t) => t, padding: { top: height * 0.35, bottom: $('panel').offsetHeight, left: 0, right: 0 } });
  else if (S.phase === 'preview' && S.direct) {
    const b = new maplibregl.LngLatBounds();
    S.direct.line.points.forEach((p) => b.extend([p.lon, p.lat]));
    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    map.fitBounds(b, { padding: { top: 100, bottom: $('panel').offsetHeight + 30, left: 40, right: 40 }, bearing: 0, pitch: 0, duration: 600 });
  } else map.easeTo({ center: [S.here.lon, S.here.lat], bearing: 0, pitch: 0, zoom: 12, duration: 600, padding: { top: 80, bottom: $('panel').offsetHeight, left: 0, right: 0 } });
}

// ---------- Sprache und Bildschirm ----------
function say(text, urgent) {
  if (!cfg.voice || !text || !('speechSynthesis' in window)) return;
  if (urgent) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'de-DE';
  const v = speechSynthesis.getVoices().find((x) => x.lang.startsWith('de'));
  if (v) u.voice = v;
  speechSynthesis.speak(u);
}
let lock = null;
async function keepAwake(on) {
  try {
    if (on && !lock && 'wakeLock' in navigator) {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } else if (!on && lock) await lock.release();
  } catch { lock = null; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.phase === 'driving') keepAwake(true); });

let noteTimer;
function note(text, stay) {
  $('note').textContent = text ?? '';
  $('note').hidden = !text;
  clearTimeout(noteTimer);
  if (text && !stay) noteTimer = setTimeout(() => note(''), 12000);
  measure();
}

// ---------- Dienste ----------
async function call(url, body) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal } : { signal: ctl.signal });
    if (!r.ok) throw new Error(r.status === 429 ? 'Der Dienst ist gerade überlastet.' : `Fehler ${r.status}`);
    return await r.json();
  } catch (e) {
    throw e.name === 'AbortError' || e instanceof TypeError ? new Error('Keine Verbindung zum Dienst.') : e;
  } finally { clearTimeout(t); }
}

/** Glättet die Großschreibung in den deutschen Ansagen von Valhalla. */
const german = (t) => latin(t)?.replace(/\b(nach|Dann) (Links|Rechts|Leicht|Weiter|Das|Dem|Den|Die|Auf|An|In)\b/g, (_, a, b) => `${a} ${b.toLowerCase()}`);

/** Route über alle Punkte, ein Abschnitt je Zwischenziel. */
async function route(points, ends) {
  const locations = points.map((p, i) => ({ lat: p.lat, lon: p.lon, type: 'break', ...(i === 0 && S.speed > 3 ? { heading: Math.round(S.heading), heading_tolerance: 60 } : {}) }));
  const { trip } = await call(VALHALLA + '/route', { locations, costing: 'auto', units: 'kilometers', language: 'de-DE' });
  return trip.legs.map((l, i) => {
    const line = new RouteLine(decodeShape(l.shape));
    const steps = l.maneuvers.slice(1).map((m) => ({
      km: line.km[m.begin_shape_index], text: german(m.instruction)?.replace(/(\S)\/(?=\S)/g, '$1 / '),
      soon: german(m.verbal_transition_alert_instruction ?? m.instruction), now: german(m.verbal_pre_transition_instruction ?? m.instruction),
    }));
    return { line, steps, time: l.summary.time, station: ends[i] ?? null };
  });
}

// ---------- Planung ----------
const nextStop = () => S.chosen ?? (S.advice?.type === 'charge' ? S.advice.stop.st : null);

function refresh() {
  if (S.direct && (S.phase === 'preview' || S.phase === 'charging' || S.phase === 'pause')) {
    const total = S.direct.line.length, first = S.chosen && (S.list.find((x) => x.st === S.chosen) ?? null), list = S.list.filter((x) => fast(x.st));
    S.advice = advise(list, total, 0, cfg.soc, opt());
    S.plan = plan(list, total, cfg.soc, opt(), first);
  }
  render();
  drawMap();
}

async function work(fn) {
  const job = ++S.job;
  S.busy = true;
  render();
  try { return await fn(() => job === S.job); } catch (e) { if (job === S.job) note(e.message.includes('zu weit') ? e.message : e.message + ' Bitte versuch es noch einmal.'); } finally { if (job === S.job) { S.busy = false; render(); } }
}

/** Eine Strecke am Stück, bei sehr weiten Zielen aus zwei Teilen zusammengesetzt. */
async function oneLeg(to, station = null) {
  const via = hub(S.here, to);
  if (via === undefined) throw new Error('Das Ziel ist zu weit weg. Wähle ein Zwischenziel.');
  if (!via) return (await route([S.here, to], [station]))[0];
  const [a] = await route([S.here, via], []), [b] = await route([via, to], [station]), line = new RouteLine(a.line.points.concat(b.line.points)), start = a.line.length;
  return { line, time: a.time + b.time, station, steps: a.steps.slice(0, -1).concat(b.steps.map((s) => ({ ...s, km: s.km + start }))) };
}

async function directRoute(current) {
  const leg = await oneLeg(S.dest);
  if (!current()) return false;
  S.direct = leg;
  S.list = corridor(stations, leg.line);
  return true;
}

function setDestination(d) {
  if (!S.here) return note('Dein Standort ist noch nicht da. Bitte gleich noch einmal versuchen.');
  S.dest = d;
  S.chosen = null;
  destMarker.setLngLat([d.lon, d.lat]).addTo(map);
  return work(async (current) => {
    if (!await directRoute(current)) return;
    S.phase = 'preview';
    S.follow = true;
    refresh();
    camera();
  });
}

function drive(station, speech) {
  if (!S.here || (!station && !S.dest)) return note('Dein Standort ist noch nicht da.');
  return work(async (current) => {
    const legs = [await oneLeg(station ?? S.dest, station)]; // nach dem Laden wird neu gerechnet
    if (!current()) return;
    S.chosen = station;
    S.legs = legs;
    S.progress = 0;
    S.phase = 'driving';
    if (!station?.rest) S.after = null;
    S.follow = true;
    off = 0;
    spoken = new Set();
    lastReroute = Date.now();
    keepAwake(true);
    if (speech) say(speech);
    refresh();
    camera();
  });
}

function stop() {
  S.job++;
  Object.assign(S, { phase: 'idle', busy: false, dest: null, direct: null, list: [], advice: null, plan: null, chosen: null, after: null, legs: [], progress: 0, follow: true });
  destMarker.remove();
  keepAwake(false);
  refresh();
  camera();
}

/** Nächste Säule mit den eingegebenen Restkilometern, auch abseits der Strecke. */
function findNearest(km) {
  if (!S.here) return note('Ohne deinen Standort kann ich keine Säule suchen.');
  cfg.soc = Math.min(100, km / per());
  warned = true;
  save();
  let best = null;
  return work(async (current) => {
    const fail = (t) => { note(t, true); say(t); };
    const rank = async (list) => {
      const near = nearby(list, S.here, km, cfg.partners);
      if (!near.length) return [];
      const m = await call(VALHALLA + '/sources_to_targets', { sources: [{ lat: S.here.lat, lon: S.here.lon }], targets: near.map(({ lat, lon }) => ({ lat, lon })), costing: 'auto', units: 'kilometers' });
      return m.sources_to_targets[0].map((x) => ({ s: near[x.to_index], d: x.distance })).filter((x) => x.d != null).sort((a, b) => a.d - b.d);
    };
    const ranked = await rank(stations.filter(fast));
    if (!current()) return;
    if (cfg.kw && !(ranked[0]?.d <= km)) {
      // Lieber eine langsamere Säule nennen, als mit leerem Akku stehen zu bleiben
      const slow = (await rank(stations))[0];
      if (!current()) return;
      if (slow?.d <= km) return fail(`Keine Säule${from()} in Reichweite. Die nächste langsamere ist ${title(slow.s)} mit ${slow.s.kw} kW in ${sayKm(slow.d)}. Tippe auf „Reichweite eingeben“ und wähle „Egal“, um dorthin zu fahren.`);
    }
    if (!ranked.length) return fail(cfg.partners ? 'Keine bekannte Säule in Reichweite.' : 'Keine EWE-Go-Säule in Reichweite. Schalte unter „Auto ändern“ die Ladepartner dazu.');
    if (ranked[0].d > km) return fail(`Es wird knapp: ${title(ranked[0].s)} ist ${fmtKm(ranked[0].d)} entfernt, dir fehlen ${fmtKm(ranked[0].d - km)}.`);
    best = ranked[0];
  }).then(() => {
    if (!best) return refresh();
    const text = `Nächste Säule${from()}: ${title(best.s)}, in ${sayKm(best.d)}. Dort bleiben dir etwa ${Math.max(0, Math.round(km - best.d))} Kilometer.`;
    note('');
    return drive(best.s, text);
  });
}

// ---------- Fahren ----------
const leg = () => S.legs[0];
const left = () => Math.max(0, (leg()?.line.length ?? 0) - S.progress);
const arrival = () => cfg.soc - left() / per();
const nextStep = () => leg()?.steps.find((s) => s.km > S.progress + 0.015);

function moved(pos) {
  const c = pos.coords, now = { lat: c.latitude, lon: c.longitude, t: pos.timestamp, acc: c.accuracy };
  if (c.accuracy > 100 && S.here) return;
  const old = S.here, d = old ? distance(old, now) : 0, dt = old ? (now.t - old.t) / 1000 : 0;
  S.speed = c.speed ?? (dt > 0 && dt < 10 ? d * 1000 / dt : 0);
  if (c.heading != null && !Number.isNaN(c.heading) && S.speed > 1.5) S.heading = c.heading;
  else if (old && d > 0.008) S.heading = bearing(old, now);
  S.here = now;
  meMarker.setLngLat([now.lon, now.lat]).setRotation(S.heading).addTo(map);
  if (!old) { note(''); camera(); runQueued(); }
  if (S.phase !== 'driving') return;

  if (d < 5 && S.speed > 1 && c.accuracy < 50) { cfg.soc = Math.max(0, cfg.soc - d / per()); save(); }
  // Nur ein Stück voraus suchen, damit Schleifen und Gegenfahrbahnen nicht stören
  const l = leg(), p = l.line.project(now, S.progress - 0.2, S.progress + 3);
  if (p && p.offset <= Math.max(0.05, c.accuracy * 1.5 / 1000)) {
    S.progress = Math.max(S.progress, p.along);
    off = 0;
    if (left() < 0.05) return arrived(l);
    announce(l);
  } else if (++off >= 4 && !S.busy && Date.now() - lastReroute > 20000) {
    lastReroute = Date.now();
    off = 0;
    drive(l.station, 'Route wird neu berechnet.');
  }
  render();
  drawMap();
  camera();
}

const once = (key) => !spoken.has(key) && spoken.add(key);
function announce(l) {
  const s = nextStep();
  if (s) {
    const d = s.km - S.progress;
    if (d <= Math.max(0.08, S.speed * 6 / 1000)) { if (once(s.km + 'jetzt')) say(s.now, true); }
    else if (d <= 0.5) { if (once(s.km + 'bald')) say(`In ${sayKm(d)}: ${s.soon}`); }
    else if (d <= 2 && S.speed > 22 && once(s.km + 'früh')) say(`In ${sayKm(d)}: ${s.soon}`);
  }
  if (l.station && left() <= (l.station.rest ? 2 : 10) && once('laden')) say(`In ${sayKm(left())} ${l.station.rest ? 'Pause' : 'laden'}: ${title(l.station)}.`);
  if (!warned && arrival() < (l.station && !l.station.rest ? 5 : cfg.reserve)) {
    warned = true;
    const t = 'Die Reichweite wird knapp. Tippe auf „Reichweite eingeben“, um die nächste Säule zu suchen.';
    note(t, true);
    say(t);
  }
}

function arrived(l) {
  if (!l.station) {
    stop();
    say('Du hast dein Ziel erreicht.');
    return note('Du hast dein Ziel erreicht.');
  }
  say(l.station.rest ? `Du bist da: ${title(l.station)}. Gute Pause.` : `Du bist an der Ladesäule ${title(l.station)}.`);
  note('');
  S.phase = l.station.rest ? 'pause' : 'charging';
  S.pause = title(l.station);
  S.chosen = null;
  S.advice = null;
  S.legs = [];
  S.direct = null;
  keepAwake(false);
  refresh();
}

function continueTrip() {
  if (S.phase === 'charging') { cfg.soc = Number($('charged').value); save(); }
  warned = false;
  if (!S.dest) return stop();
  return work(directRoute).then((ok) => {
    if (!ok) return;
    refresh();
    return drive(S.after ?? nextStop(), 'Weiter geht es.');
  });
}

// ---------- Anzeige ----------
function measure() { document.documentElement.style.setProperty('--panel', $('panel').offsetHeight + 'px'); }
new ResizeObserver(measure).observe($('panel'));

function box(head, text, warn) {
  const b = $('advice');
  b.hidden = !head;
  b.classList.toggle('warn', !!warn);
  if (b.children[0].textContent !== head) b.children[0].textContent = head ?? '';
  if (b.children[1].textContent !== text) b.children[1].textContent = text ?? '';
}

function render() {
  const driving = S.phase === 'driving', preview = S.phase === 'preview', charging = S.phase === 'charging', pause = S.phase === 'pause';
  $('busy').hidden = !S.busy;
  $('destName').textContent = S.dest?.name ?? 'Wohin möchtest du?';
  $('openSearch').hidden = driving;
  $('step').hidden = !driving;
  $('carName').textContent = car().name;
  $('rangeText').textContent = `${fmtKm(range())} · ${pct(cfg.soc)}`;
  $('tiles').hidden = charging;
  $('charging').hidden = !charging;
  $('go').hidden = S.phase === 'idle';
  $('go').classList.toggle('plain', driving);
  $('go').disabled = S.busy && !driving;
  $('more').hidden = !preview;
  $('noStop').hidden = !nextStop();
  if (driving) {
    const s = nextStep(), l = leg();
    $('stepKm').textContent = fmtKm(s ? s.km - S.progress : left());
    $('stepText').textContent = s?.text ?? 'Bis zum Ziel';
    const a = arrival();
    box(`${fmtKm(left())} bis ${l.station ? title(l.station) : S.dest.name}`, a >= 0 ? `${l.station?.kw ? `Bis ${l.station.kw} kW. ` : ''}Ankunft mit etwa ${pct(a)}, das sind noch ${fmtKm(a * per())}.` : 'Die Reichweite genügt dafür nicht.', a < (l.station && !l.station.rest ? 5 : cfg.reserve));
    $('go').textContent = 'Navigation beenden';
  } else if (preview) {
    const p = S.plan, a = S.advice, trip = `${fmtKm(S.direct.line.length)}, ${fmtTime(S.direct.time)} Fahrt.`;
    const rest = p.complete ? `${p.stops.length === 1 ? '1 Ladestopp' : p.stops.length + ' Ladestopps'}, am Ziel noch ${pct(p.arrival)}.` : 'Für den Rest fehlt noch eine passende Säule.';
    if (S.chosen) box(`Dein Stopp: ${title(S.chosen)}`, `${trip} ${rest}`);
    else if (a.type === 'none') box('Du kommst ohne Laden ans Ziel', `${trip} Am Ziel noch ${pct(a.arrival)}.`);
    else if (a.type === 'charge') box(`Laden in ${fmtKm(a.stop.reach)}: ${title(a.stop.st)}`, a.ok ? `Ankunft dort mit ${pct(a.arrival)}. ${trip} ${rest}` : `Ankunft mit nur ${pct(a.arrival)}, unter deiner Reserve. ${trip}`, !a.ok);
    else box(`Keine Säule${from()} in Reichweite`, a.near ? `Die nächste an der Strecke ist ${title(a.near.st)}. Dir fehlen ${fmtKm(a.missing)}.` : 'An der Strecke ist keine passende Säule bekannt.', true);
    $('go').textContent = nextStop() ? 'Losfahren mit Ladestopp' : 'Losfahren';
  } else if (charging) {
    box('Du bist an der Ladesäule', 'Stell nach dem Laden ein, wie voll der Akku ist.');
    $('go').textContent = S.dest ? 'Weiterfahren' : 'Fertig';
  } else if (pause) {
    box(`Pause: ${S.pause}`, S.dest ? `Danach geht es weiter nach ${S.dest.name}.` : 'Gute Erholung!');
    $('go').textContent = S.dest ? 'Weiterfahren' : 'Fertig';
  } else box('');
  measure();
}

// ---------- Bedienung ----------
$('go').onclick = () => {
  if (S.phase === 'driving') return stop();
  if (S.phase === 'charging' || S.phase === 'pause') return continueTrip();
  warned = false;
  const s = nextStop();
  drive(s, s ? `Los geht es. Erster Ladestopp: ${title(s)}.` : 'Los geht es.');
};
$('noStop').onclick = () => { warned = false; drive(null, 'Los geht es.'); };
$('cancel').onclick = stop;
$('center').onclick = () => { S.follow = true; camera(); };
$('charged').oninput = (e) => { $('chargedOut').textContent = pct(e.target.value); };

const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss');
function showHits(list) {
  $('hits').replaceChildren(...list.map((h) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.textContent = h.name;
    if (h.sub) { const s = document.createElement('small'); s.textContent = h.sub; b.append(s); }
    b.onclick = () => { $('dSearch').close(); setDestination(h); };
    li.append(b);
    return li;
  }));
}
$('openSearch').onclick = () => { $('q').value = ''; $('searchNote').textContent = ''; showHits([]); $('dSearch').showModal(); $('q').focus(); };
$('q').oninput = () => {
  const q = norm($('q').value.trim());
  $('searchNote').textContent = '';
  if (!q) return showHits([]);
  // Volltreffer zuerst, dann Orte in Deutschland, dann im Ausland
  const rank = (p) => (p.key === q ? 0 : p.key.startsWith(q) ? 2 : q.length > 2 && p.key.includes(q) ? 4 : 9) + (p.cc ? 1 : 0);
  const groups = [[], [], [], [], [], []];
  for (const p of places) { const k = rank(p); if (k < 6 && groups[k].length < 8) groups[k].push(p); }
  const [x, y, d, e, f, g] = groups;
  showHits([...x, ...y, ...d.slice(0, e.length ? 5 : 8), ...e, ...f, ...g].slice(0, 9));
};
// Adressen nur auf Knopfdruck: Der freie Suchdienst ist für gelegentliche Anfragen gedacht.
$('fSearch').onsubmit = async (e) => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  $('findAddress').disabled = true;
  $('searchNote').textContent = 'Sucht …';
  try {
    const u = new URLSearchParams({ q, lang: 'de', limit: '8' });
    if (S.here) { u.set('lat', S.here.lat.toFixed(1)); u.set('lon', S.here.lon.toFixed(1)); }
    const { features } = await call(`${PHOTON}?${u}`);
    const hits = features.map(({ properties: p, geometry: g }) => {
      const street = [p.street, p.housenumber].filter(Boolean).join(' '), name = p.name ?? (street || p.city || q);
      return { name, sub: [...new Set([street, [p.postcode, p.city].filter(Boolean).join(' '), p.state])].filter((x) => x && x !== name).join(', '), lat: g.coordinates[1], lon: g.coordinates[0] };
    });
    showHits(hits);
    $('searchNote').textContent = hits.length ? '' : 'Nichts gefunden. Versuch es mit Straße und Ort.';
  } catch (err) {
    $('searchNote').textContent = err.message + ' Orte aus der Liste gehen trotzdem.';
  } finally { $('findAddress').disabled = false; }
};

// ---------- Rastplätze und WCs ----------
let rests = [], shown = [], wcIndex = null;
const wcTiles = new Map();
const FEE = ['kostenlos', 'kostet etwas', null];
/** Lädt die WCs im Umkreis von `pad` Grad; die Dateien sind Kacheln von 2 mal 2 Grad. */
async function toilets(p, pad) {
  wcIndex ??= new Set(await call('data/wc/index.json'));
  const out = [], f = (v) => Math.floor(v / 2) * 2;
  for (let a = f(p.lat - pad); a <= f(p.lat + pad); a += 2) for (let o = f(p.lon - pad); o <= f(p.lon + pad); o += 2) {
    const k = `${a}_${o}`;
    if (!wcIndex.has(k)) continue;
    if (!wcTiles.has(k)) wcTiles.set(k, call(`data/wc/${k}.json`).then((l) => l.map(([lat, lon, fee, wheel], i) => ({ id: `w${k}_${i}`, rest: true, toilet: true, wc: true, name: 'Öffentliches WC', lat, lon, fee: FEE[fee], wheel: !!wheel }))).catch((e) => { wcTiles.delete(k); throw e; }));
    out.push(...await wcTiles.get(k));
  }
  return out;
}
const chargeAt = (s) => stations.reduce((m, x) => Math.abs(x.lat - s.lat) < 0.005 && (cfg.partners || isEWE(x)) && distance(x, s) < 0.4 ? Math.max(m, x.kw) : m, 0);
const facts = (s) => (s.toilet ? [s.fee, s.wheel && 'barrierefrei'] : [s.big ? 'Raststätte' : 'Rastplatz', s.wc ? 'mit WC' : 'WC nicht bekannt', chargeAt(s) && `Laden bis ${chargeAt(s)} kW`]).filter(Boolean).join(' · ') || 'Öffentlich';

/** mode: 'wc' (nächste Toilette, auch auf Rastplätzen), 'rastwc' oder 'rast'. Sortiert nach echten Fahrkilometern. */
async function findRests(mode) {
  const line = S.phase === 'driving' ? S.legs[0]?.line : S.phase === 'preview' ? S.direct?.line : null, start = S.phase === 'driving' ? S.progress : 0;
  const ok = rests.filter((s) => mode === 'rast' || s.wc);
  const close = (l, max, n) => l.map((s) => ({ s, d: distance(S.here, s) })).filter((x) => x.d <= max).sort((a, b) => a.d - b.d).slice(0, n);
  let list;
  if (line) list = corridor(ok, { points: line.slice(start, start + 200), project: (c) => line.project(c, start, start + 200) }, 0.8).filter((x) => x.along > start + 0.3).slice(0, 14).map((x) => ({ s: x.st, d: x.along - start, on: true }));
  else list = close(ok, 80, 12);
  if (mode === 'wc') list = close(await toilets(S.here, 0.2), 15, 10).concat(list.slice(0, 6));
  if (!list.length) return [];
  const source = { lat: S.here.lat, lon: S.here.lon, ...(S.speed > 3 ? { heading: Math.round(S.heading), heading_tolerance: 60 } : {}) };
  const m = await call(VALHALLA + '/sources_to_targets', { sources: [source], targets: list.map(({ s }) => ({ lat: s.lat, lon: s.lon })), costing: 'auto', units: 'kilometers' });
  // Rastplätze der Gegenrichtung fallen weg, weil der Weg dorthin deutlich länger ist als die Strecke
  return m.sources_to_targets[0].map((x) => ({ ...list[x.to_index], km: x.distance })).filter((x) => x.km != null && (!x.on || x.km <= x.d + 2)).sort((a, b) => a.km - b.km);
}

function driveRest(s, speech = `Los geht es: ${title(s)}.`) {
  const l = S.phase === 'driving' ? S.legs[0]?.station : S.phase === 'preview' ? S.chosen : null;
  if (l && !l.rest) S.after = l;
  return drive(s, speech);
}

async function nextRest(wc) {
  if (!S.here) return note('Dein Standort ist noch nicht da.');
  let best;
  await work(async (current) => { const l = await findRests(wc ? 'wc' : 'rastwc'); if (current()) best = l[0] ?? null; });
  if (best === undefined) return;
  if (!best) { const t = wc ? 'Ich kenne hier in der Nähe kein öffentliches WC.' : 'Ich kenne hier in der Nähe keinen Rastplatz mit WC.'; note(t); return say(t); }
  return driveRest(best.s, `${title(best.s)} in ${sayKm(best.km)}.`);
}

let restMode = 'rastwc', restJob = 0;
async function showRests(mode) {
  restMode = mode;
  const job = ++restJob;
  for (const b of $('restModes').children) { b.classList.toggle('plain', b.value !== mode); b.setAttribute('aria-pressed', b.value === mode); }
  $('restHits').replaceChildren();
  $('restNote').textContent = S.here ? 'Sucht …' : 'Dein Standort ist noch nicht da.';
  if (!S.here) return;
  try {
    const list = await findRests(mode);
    if (job !== restJob) return;
    $('restNote').textContent = !list.length ? 'Hier ist nichts bekannt.' : list.some((x) => x.on) ? 'Auf deiner Strecke, in deiner Fahrtrichtung' : 'In deiner Nähe';
    $('restHits').replaceChildren(...list.map(({ s, km }) => {
      const li = document.createElement('li'), b = document.createElement('button'), small = document.createElement('small');
      b.textContent = `${fmtKm(km)}: ${title(s)}`;
      small.textContent = facts(s);
      b.append(small);
      b.onclick = () => { $('dRest').close(); driveRest(s); };
      li.append(b);
      return li;
    }));
  } catch (e) { if (job === restJob) $('restNote').textContent = e.message + ' Bitte versuch es noch einmal.'; }
}
$('restModes').replaceChildren(...[['rastwc', 'Rast mit WC'], ['rast', 'Alle Rastplätze'], ['wc', 'Nur WC']].map(([v, t]) => { const b = document.createElement('button'); b.className = 'big'; b.value = v; b.textContent = t; b.onclick = () => showRests(v); return b; }));
$('rest').onclick = () => { $('dRest').showModal(); showRests(restMode); };

let poiJob = 0;
async function drawPois() {
  const src = map.getSource('pois'), z = map.getZoom(), job = ++poiJob;
  if (!src) return;
  shown = [];
  if (cfg.pois && z >= 9.5) {
    const b = map.getBounds(), inside = (s) => b.contains([s.lon, s.lat]);
    shown = rests.filter(inside);
    if (z >= 13) shown = shown.concat((await toilets({ lat: map.getCenter().lat, lon: map.getCenter().lng }, 0.05).catch(() => [])).filter(inside));
    if (job !== poiJob || !map.getSource('pois')) return;
  }
  map.getSource('pois').setData({ type: 'FeatureCollection', features: shown.map((s) => ({ type: 'Feature', properties: { id: s.id, wc: s.wc, text: s.toilet ? 'WC' : 'P' }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) });
}

// ---------- Spracheingabe ----------
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
let rec = null, recTimer;
const TIP = 'Tippe ins Feld und dann auf das Mikrofon der iPhone-Tastatur.';
function stopListening() {
  clearTimeout(recTimer);
  const r = rec;
  rec = null;
  try { r?.abort(); } catch { /* schon beendet */ }
}
function listen() {
  stopListening();
  if (!Recognition) { $('heard').textContent = TIP; return $('spoken').focus(); }
  const r = rec = new Recognition();
  r.lang = 'de-DE';
  r.interimResults = true;
  // Safari meldet Fehler nicht immer, deshalb zusätzlich eine eigene Frist
  const fallback = () => { if (rec !== r) return; stopListening(); $('heard').textContent = 'Das Zuhören klappt gerade nicht. ' + TIP; };
  r.onresult = (e) => {
    if (rec !== r) return;
    clearTimeout(recTimer);
    recTimer = setTimeout(fallback, 8000);
    const last = e.results[e.results.length - 1];
    $('spoken').value = last[0].transcript;
    if (last.isFinal) { stopListening(); command(last[0].transcript); }
  };
  r.onerror = r.onend = fallback;
  recTimer = setTimeout(fallback, 9000);
  $('heard').textContent = 'Ich höre zu …';
  try { r.start(); } catch { fallback(); }
}
$('mic').onclick = () => { speechSynthesis?.cancel(); $('spoken').value = ''; $('dVoice').showModal(); listen(); };
$('dVoice').addEventListener('close', stopListening);
$('fVoice').onsubmit = (e) => { e.preventDefault(); stopListening(); say(' '); command($('spoken').value); };
$('spoken').onfocus = () => { if (rec) { stopListening(); $('heard').textContent = TIP; } };

function command(text) {
  const c = parseSpeech(text);
  if (!c) { $('heard').textContent = 'Das habe ich nicht verstanden.'; return; }
  $('dVoice').close();
  if (c.type === 'stop') return stop();
  if (c.type === 'rest') return nextRest(c.wc);
  if (c.type === 'near') {
    if (c.kw != null) { cfg.kw = Math.min(c.kw, 400); save(); }
    if (c.percent && c.percent <= 100) {
      if (!c.km) cfg.soc = c.percent;
      else if (!calibrate(c.km, c.percent)) { const t = 'Reichweite und Prozent passen nicht zusammen. Bitte sag es noch einmal.'; note(t); return say(t); }
    }
    return findNearest(Math.min(c.km || range(), 100 * per()));
  }
  const key = norm(c.name), hit = places.find((p) => p.key === key);
  if (hit) return setDestination(hit);
  $('openSearch').onclick();
  $('q').value = c.name;
  $('q').oninput();
  $('fSearch').requestSubmit();
}

/** Für Siri-Kurzbefehle: …/e-navi/?s=50 km 300 kW startet, sobald Standort und Säulen da sind. */
let queued = new URLSearchParams(location.search).get('s');
if (queued) history.replaceState(null, '', location.pathname);
function runQueued() {
  if (!queued || !S.here || !places.some((p) => p.cc)) return;
  const text = queued;
  queued = null;
  command(text);
  if (cfg.voice) addEventListener('pointerdown', () => say(' '), { once: true });
}

const kmNow = () => Number($('km').value.replace(/\D/g, '')) || 0;
function setKm(v) {
  $('km').value = Math.max(5, Math.min(900, v));
  for (const b of $('quick').children) b.classList.toggle('plain', Number(b.value) !== kmNow());
}
$('quick').replaceChildren(...[30, 50, 80, 120].map((k) => { const b = document.createElement('button'); b.className = 'big plain'; b.value = k; b.textContent = k + ' km'; b.onclick = () => setKm(k); return b; }));
const showKw = () => { for (const b of $('kws').children) { const on = Number(b.value) === cfg.kw; b.classList.toggle('plain', !on); b.setAttribute('aria-pressed', on); } };
$('kws').replaceChildren(...[0, 150, 200, 300].map((k) => { const b = document.createElement('button'); b.className = 'big'; b.value = k; b.textContent = k ? `${k} kW` : 'Egal'; b.onclick = () => { cfg.kw = k; save(); showKw(); refresh(); }; return b; }));
$('openRange').onclick = () => { showKw(); $('pc').value = ''; $('pcNote').textContent = 'Mit beiden Werten lernt die App den echten Verbrauch.'; setKm(Math.round(range())); $('dRange').showModal(); };
$('less').onclick = () => setKm(kmNow() - 10);
$('plus').onclick = () => setKm(kmNow() + 10);
/** Stimmt den Verbrauch auf die Anzeige im Auto ab. false, wenn die Werte nicht zusammenpassen können. */
function calibrate(km, percent) {
  if (!percent) return true;
  const use = useFrom(car(), km, percent);
  if (!use) return false;
  cfg.cars[cfg.car] = { ...car(), use };
  cfg.soc = percent;
  save();
  return true;
}
function takeRange() {
  const k = kmNow();
  if (!k) return 0;
  if (!calibrate(k, Number($('pc').value.replace(/\D/g, '')))) { $('pcNote').textContent = 'Diese beiden Werte passen nicht zusammen. Bitte prüfe sie noch einmal.'; return 0; }
  $('dRange').close();
  return Math.min(k, 100 * per());
}
$('findNear').onclick = () => { const k = takeRange(); if (!k) return; say(' '); findNearest(k); };
$('takeRange').onclick = () => { const k = takeRange(); if (!k) return; cfg.soc = k / per(); warned = false; save(); refresh(); };

function fillCar() {
  $('car').replaceChildren(...cfg.cars.map((c, i) => new Option(c.name, i, false, i === cfg.car)));
  $('kwh').value = car().kwh;
  $('use').value = car().use;
  $('soc').value = cfg.soc;
  $('socOut').textContent = pct(cfg.soc);
  $('reserve').value = cfg.reserve;
  $('reserveOut').textContent = pct(cfg.reserve);
  $('partners').checked = cfg.partners;
  $('voice').checked = cfg.voice;
  $('pois').checked = cfg.pois;
  $('full').textContent = `Voll geladen etwa ${fmtKm(100 * per())}. Im Winter und auf der Autobahn ist der Verbrauch höher, dann bitte hier anpassen.`;
}
$('openCar').onclick = () => { fillCar(); $('dCar').showModal(); };
$('dCar').addEventListener('change', () => {
  const picked = Number($('car').value);
  if (picked !== cfg.car) cfg.car = picked;
  else {
    const n = (id, old) => { const v = $(id).valueAsNumber; return v >= Number($(id).min) && v <= Number($(id).max) ? v : old; };
    cfg.cars[cfg.car] = { ...car(), kwh: n('kwh', car().kwh), use: n('use', car().use) };
  }
  if (Math.abs(Number($('soc').value) - Math.round(cfg.soc)) >= 1) { cfg.soc = Number($('soc').value); warned = false; }
  cfg.reserve = Number($('reserve').value);
  cfg.partners = $('partners').checked;
  cfg.voice = $('voice').checked;
  cfg.pois = $('pois').checked;
  drawPois();
  save();
  fillCar();
  refresh();
});
$('soc').oninput = (e) => { $('socOut').textContent = pct(e.target.value); };
$('reserve').oninput = (e) => { $('reserveOut').textContent = pct(e.target.value); };

function openStation(s) {
  $('sName').textContent = title(s);
  $('sFacts').hidden = $('sEwe').hidden = !!s.rest;
  if (s.rest) {
    $('sAddr').textContent = facts(s);
    $('sInfo').textContent = 'Ob gerade offen ist, weiß die App nicht.';
    $('sGo').textContent = 'Hierhin fahren';
    $('sGo').onclick = () => { $('dStation').close(); driveRest(s); };
    return $('dStation').showModal();
  }
  $('sAddr').textContent = [s.address, s.city, s.cc && land(s.cc)].filter(Boolean).join(', ');
  $('sPoints').textContent = s.points;
  $('sKw').textContent = `bis ${s.kw} kW`;
  $('sInfo').textContent = s.cc ? 'Säule im Ausland. Bitte prüfe vorher in der EWE-Go-App oder beim Betreiber, ob dein Tarif hier gilt und ob etwas frei ist.' : isEWE(s) ? 'Ob gerade etwas frei ist, zeigt die EWE-Go-App.' : 'Ladepartner. Bitte prüfe in der EWE-Go-App, ob dein Tarif hier gilt und ob etwas frei ist.';
  $('sGo').textContent = S.phase === 'preview' ? 'Hier laden' : 'Hierhin fahren';
  $('sGo').onclick = () => {
    $('dStation').close();
    if (S.phase === 'preview') { S.chosen = s; refresh(); } else drive(s, `Los geht es zu ${title(s)}.`);
  };
  $('dStation').showModal();
}

// ---------- Start ----------
render();
const names = new Intl.DisplayNames(['de'], { type: 'region' }), land = (cc) => cc === 'XK' ? 'Kosovo' : names.of(cc);
const load = (...files) => Promise.all(files.map((f) => call(`data/${f}.json`)));
load('stations', 'places').then(([a, b]) => {
  stations = a;
  places = b.map(([name, lat, lon]) => ({ name, lat, lon, key: norm(name) }));
  drawStations();
  // Ausland im Hintergrund nachladen, damit die App sofort startet
  load('rast').then(([d]) => {
    rests = d.rows.map(([lat, lon, big, wc, name, cc], i) => ({ id: 'r' + i, rest: true, lat, lon, big: !!big, wc: !!wc, name: name || (big ? 'Raststätte' : 'Rastplatz'), cc }));
    drawPois();
  }).catch(() => { /* ohne Rastplätze geht der Rest trotzdem */ });
  return load('eu-osm', 'eu-ocm', 'eu-places').then(([osm, ocm, eu]) => {
    stations = stations.concat(unpack(osm, 10000), unpack(ocm, 50000));
    places = places.concat(eu.map(([name, lat, lon, cc]) => ({ name, lat, lon, cc, sub: land(cc), key: norm(name) })));
    if (S.direct) S.list = corridor(stations, S.direct.line);
    refresh();
  }).catch(() => note('Die Säulen im Ausland konnten nicht geladen werden. In Deutschland geht alles wie gewohnt.')).then(runQueued);
}).catch(() => note('Die Säulenliste konnte nicht geladen werden. Bitte lade die Seite neu.', true));
if ('geolocation' in navigator) {
  navigator.geolocation.watchPosition(moved, (e) => {
    if (e.code === 1) note('Ohne Standort geht es nicht. Erlaube ihn in den iPhone-Einstellungen unter Datenschutz, Ortungsdienste, Safari-Websites.', true);
    else if (!S.here) note('Dein Standort wird noch gesucht …', true);
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
} else note('Dieser Browser kennt deinen Standort nicht.', true);
