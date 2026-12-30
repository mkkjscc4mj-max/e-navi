# E-Navi (Web-App)

Navigation mit Schnellladesäulen von EWE Go und Partnern. Reine statische Seite ohne Server und ohne Schlüssel.

- Alle Dateien auf einen Webspace mit HTTPS legen (GPS geht nur über HTTPS). Lokal: `python3 -m http.server`.
- `core.js`: Rechenkern, Tests mit `npm test`. `app.js`: Karte, Navigation, Bedienung.
- `data/`: Ladesäulenregister der Bundesnetzagentur (CC BY 4.0), Stand 08.12.2026.
- Dienste: Karte OpenFreeMap, Route Valhalla (FOSSGIS e. V.), Adressen Photon (komoot). Kostenlos, für sparsame private Nutzung.
- Kartendaten: © OpenStreetMap-Mitwirkende. Kartensoftware: MapLibre GL JS (`vendor/`, BSD-3).
