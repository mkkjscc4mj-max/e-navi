import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as c from './core.js';

const car = { kwh: 77, use: 20 }; // 3,85 km pro Prozent
const opt = { car, reserve: 15, partners: true };
const s = (id, along, ewe = true, off = 0) => ({ st: { id, op: ewe ? 'EWE Go' : 'IONITY' }, along, reach: along + off * 1.4 });
const near = (a, b, e = 0.01) => assert.ok(Math.abs(a - b) <= e, `${a} statt ${b}`);

test('ohne Stopp, wenn das Ziel mit Reserve erreichbar ist', () => {
  const a = c.advise([s(1, 50)], 100, 0, 62, opt);
  assert.equal(a.type, 'none');
  near(a.arrival, 62 - 100 / 3.85);
});
test('nimmt die fernste sichere Säule', () => assert.equal(c.advise([s(1, 60), s(2, 170), s(3, 200)], 400, 0, 62, opt).stop.st.id, 2));
test('bevorzugt EWE Go innerhalb von 50 km', () => {
  assert.equal(c.advise([s(1, 130), s(2, 170, false)], 400, 0, 62, opt).stop.st.id, 1);
  assert.equal(c.advise([s(1, 110), s(2, 170, false)], 400, 0, 62, opt).stop.st.id, 2);
});
test('rechnet den Abstecher mit', () => assert.equal(c.advise([s(1, 100), s(2, 180, true, 3)], 400, 0, 62, opt).stop.st.id, 1));
test('unter der Reserve zählt die nächste Säule', () => {
  const a = c.advise([s(1, 30), s(2, 35)], 400, 0, 10, opt);
  assert.equal(a.stop.st.id, 1);
  assert.equal(a.ok, false);
});
test('nennt fehlende Kilometer', () => near(c.advise([s(1, 50)], 400, 0, 10, opt).missing, 11.5));
test('Partner lassen sich ausblenden', () => assert.equal(c.advise([s(1, 60), s(2, 170, false)], 400, 0, 62, { ...opt, partners: false }).stop.st.id, 1));
test('Säulen hinter dem Auto zählen nicht', () => assert.equal(c.advise([s(1, 50)], 400, 60, 20, opt).near, null));
test('der Plan hält unterwegs die Reserve ein', () => {
  const p = c.plan(Array.from({ length: 38 }, (_, i) => s(i, 20 + i * 20)), 780, 62, opt);
  assert.ok(p.complete && p.arrival >= 15);
  let km = 0, soc = 62;
  for (const x of p.stops) { soc -= (x.along - km) / 3.85; assert.ok(soc >= 14.99); soc = 80; km = x.along; }
});
test('der Plan meldet Lücken', () => assert.equal(c.plan([s(1, 100)], 900, 62, opt).complete, false));
test('Strecke: Länge, Projektion, Ausschnitt', () => {
  const l = new c.RouteLine([{ lat: 52, lon: 8 }, { lat: 53, lon: 8 }]);
  near(l.length, 111.19, 0.1);
  const p = l.project({ lat: 52.5, lon: 8.01 });
  near(p.along, 55.6, 0.1);
  near(p.offset, 0.677);
  assert.equal(l.slice(10, 20).length, 2);
});
test('Projektion bleibt bei Schleifen im Fenster', () => {
  const l = new c.RouteLine([{ lat: 52, lon: 8 }, { lat: 52.1, lon: 8 }, { lat: 52, lon: 8.0001 }]);
  assert.ok(l.project({ lat: 52.01, lon: 8.0001 }, 0, 5).along < 5);
});
test('Linienzug wird mit sechs Stellen gelesen', () => {
  const [a, b] = c.decodeShape('_izlhA~rlgdF_{geC~ywl@');
  near(a.lat, 38.5, 1e-6); near(a.lon, -120.2, 1e-6);
  near(b.lat, 40.7, 1e-6); near(b.lon, -120.95, 1e-6);
});
test('Himmelsrichtung', () => near(c.bearing({ lat: 52, lon: 8 }, { lat: 52, lon: 9 }), 90, 0.5));
test('mitgelieferte Säulen', () => {
  const all = JSON.parse(readFileSync(new URL('./data/stations.json', import.meta.url)));
  assert.ok(all.filter(c.isEWE).length > 800);
  assert.equal(new Set(all.map((x) => x.id)).size, all.length);
  assert.ok(c.nearby(all, { lat: 53.14, lon: 8.21 }, 20, true).length > 0);
});

test('Sprache: Säulensuche', () => {
  assert.deepEqual(c.parseSpeech('Ich habe noch 50 km Reichweite, such die nächste 300 kW Ladesäule.'), { type: 'near', km: 50, kw: 300, percent: null });
  assert.deepEqual(c.parseSpeech('fünfzig Kilometer dreihundert Kilowatt'), { type: 'near', km: 50, kw: 300, percent: null });
  assert.deepEqual(c.parseSpeech('Nächste 150er Säule'), { type: 'near', km: null, kw: 150, percent: null });
  assert.deepEqual(c.parseSpeech('Nächste Ladesäule'), { type: 'near', km: null, kw: null, percent: null });
  assert.deepEqual(c.parseSpeech('80 Kilometer, Leistung egal'), { type: 'near', km: 80, kw: 0, percent: null });
});

test('Sprache: Ziele und Ende', () => {
  for (const s of ['Hamburg', 'nach Hamburg', 'Navigiere mich nach Hamburg', 'Ich möchte nach Hamburg fahren', 'Bring mich bitte nach Hamburg.']) assert.deepEqual(c.parseSpeech(s), { type: 'goal', name: 'Hamburg' });
  assert.deepEqual(c.parseSpeech('Fahr zur Bahnhofstraße 1 in Wardenburg'), { type: 'goal', name: 'Bahnhofstraße 1 in Wardenburg' });
  assert.deepEqual(c.parseSpeech('Zeven'), { type: 'goal', name: 'Zeven' });
  assert.deepEqual(c.parseSpeech('Navigation beenden'), { type: 'stop' });
  assert.equal(c.parseSpeech('  '), null);
});

test('Korridor findet mit Raster dasselbe wie ohne', () => {
  const pts = Array.from({ length: 400 }, (_, i) => ({ lat: 50 + i * 0.01, lon: 8 + Math.sin(i / 30) }));
  pts.push({ lat: 56, lon: 11 }); // langes gerades Stück
  const line = new c.RouteLine(pts), all = Array.from({ length: 3000 }, (_, i) => ({ id: i, lat: 49.9 + (i * 7919 % 3000) / 480, lon: 6.8 + (i * 104729 % 3000) / 700 }));
  const want = all.filter((x) => line.project(x).offset <= 3).map((x) => x.id).sort((a, b) => a - b);
  assert.ok(want.length > 20);
  assert.deepEqual(c.corridor(all, line).map((x) => x.st.id).sort((a, b) => a - b), want);
});

test('sehr weite Ziele laufen über einen Zwischenpunkt', () => {
  const ol = { lat: 53.14, lon: 8.21 };
  assert.equal(c.hub(ol, { lat: 48.2, lon: 16.4 }), null);
  const h = c.hub(ol, { lat: 37.98, lon: 23.73 });
  assert.equal(h.lon, 20.35);
  assert.equal(c.hub({ lat: 38.7, lon: -9.1 }, { lat: 60.2, lon: 24.9 }), undefined);
});

test('Auslandsdaten sind plausibel', () => {
  for (const f of ['eu-osm', 'eu-ocm']) {
    const l = c.unpack(JSON.parse(readFileSync(new URL(`./data/${f}.json`, import.meta.url))), 10000);
    assert.ok(l.length > 10000);
    for (const x of l) assert.ok(x.op && x.cc.length === 2 && x.kw >= 50 && x.kw <= 1000 && x.points > 0 && x.lat > 27 && x.lat < 72 && x.lon > -32 && x.lon < 32, JSON.stringify(x));
  }
});

test('Griechisch und Kyrillisch werden lesbar', () => {
  assert.equal(c.latin('Links auf Πλατεία Αγίου Δημητρίου abbiegen.'), 'Links auf Plateia Agiou Dimitriou abbiegen.');
  assert.equal(c.latin('Rechts auf Краља Милана'), 'Rechts auf Kralja Milana');
  assert.equal(c.latin('Straße in Köln'), 'Straße in Köln');
});

test('Sprache: Rast und WC', () => {
  assert.deepEqual(c.parseSpeech('Nächster Rastplatz'), { type: 'rest', wc: false });
  assert.deepEqual(c.parseSpeech('Wo ist die nächste Toilette?'), { type: 'rest', wc: true });
  assert.deepEqual(c.parseSpeech('Nach Rastatt'), { type: 'goal', name: 'Rastatt' });
  assert.equal(c.parseSpeech('50 km, Säule mit WC').type, 'near');
});

test('Rast- und WC-Daten sind plausibel', () => {
  const read = (f) => JSON.parse(readFileSync(new URL(`./data/${f}.json`, import.meta.url)));
  const rast = read('rast').rows, tiles = read('wc/index');
  assert.ok(rast.length > 20000 && rast.every((x) => x.length === 6 && x[0] > 27 && x[0] < 72));
  for (const k of tiles) { const [a, b] = k.split('_').map(Number); for (const x of read('wc/' + k)) assert.ok(x[0] >= a - 1e-4 && x[0] <= a + 2.0001 && x[1] >= b - 1e-4 && x[1] <= b + 2.0001, k); }
});

test('Verbrauch aus Reichweite und Ladestand laut Auto', () => {
  const u = c.useFrom(car, 144, 49);
  assert.equal(u, 26.2);
  near(144 / c.kmPerPercent({ kwh: 77, use: u }), 49, 0.1);
  assert.equal(c.useFrom(car, 5, 90), null);
  assert.equal(c.parseSpeech('144 Kilometer, 49 Prozent').percent, 49);
});
