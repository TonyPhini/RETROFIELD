<p align="center">
  <img src="docs/img/banner.jpg" alt="RETROFIELD — 1-Bit Field GIS · RTK GNSS · Topography · Offline" width="100%">
</p>

<p align="center">
  <img src="docs/img/logo.png" width="72" alt="RETROFIELD 1-bit pixel logo">
</p>

# RETROFIELD

[![CI](https://github.com/TonyPhini/RETROFIELD/actions/workflows/ci.yml/badge.svg)](https://github.com/TonyPhini/RETROFIELD/actions/workflows/ci.yml)
[![Android build](https://github.com/TonyPhini/RETROFIELD/actions/workflows/android.yml/badge.svg)](https://github.com/TonyPhini/RETROFIELD/actions/workflows/android.yml)
[![Release](https://img.shields.io/github/v/release/TonyPhini/RETROFIELD?label=Android%20APK&color=e3001b)](https://github.com/TonyPhini/RETROFIELD/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)
![Platforms: iPhone, Android, browser](https://img.shields.io/badge/platforms-iPhone%20·%20Android%20·%20browser-lightgrey.svg)

*English · [Italiano](README.it.md) · [Download Android APK (v0.3.4)](https://github.com/TonyPhini/RETROFIELD/releases/latest)*

**A field companion for [RustGIS](https://github.com/opengeos/RustGIS) projects.** Take an
`.rgis` project to the field on a phone, record points, lines and polygons with forms, photos and
GPS — offline — and sync the edits back to the office. Built for RustGIS and written in Rust.

> **Status: working prototype, version 0.3.4 (November 2026).** The sync engine is tested; the app
> runs in the browser, on iPhone (tested on an iPhone 14 Pro Max, syncing through WebDAV) and on
> Android (so far on the emulator). Three work profiles: **Survey** (land surveyors),
> **Archaeology**, **Geology**. Developed for archaeological, topographic and geological field work
> in Italy. Many of the newest features are built and checked with automated tests but not yet
> used in the field: the table below says which, and [docs/ROADMAP.md](docs/ROADMAP.md) sums up
> what is missing. Design documents are in Italian (see below).

<p align="center">
  <img src="docs/img/survey-map.jpg" width="195" alt="Survey profile: 1-bit high-contrast UI, RTK status bar, coded points and automatic linework on satellite imagery">
  <img src="docs/img/measure.jpg" width="195" alt="Measuring: 1-bit crosshair with vertex snapping, next point name, one-tap codes and GNSS receiver measure">
  <img src="docs/img/points-table.jpg" width="195" alt="Points table: name, code, easting, northing, elevation and GNSS quality, with search and sorting">
  <img src="docs/img/cogo.png" width="195" alt="COGO & Quality report: inverse, polar, intersection, station/offset, typed stakeout and GNSS quality stats">
</p>

<p align="center">
  <img src="docs/img/stereonet.jpg" width="195" alt="1-bit Stereonet of structural measurements: great circles, poles and Fisher mean">
  <img src="docs/img/new-project.png" width="195" alt="1-bit Projects and profile selector (Survey, Archaeology, Geology)">
</p>

*RETROFIELD's sunlight-readable 1-bit Macintosh interface (`#000000`, `#ffffff`, `#e3001b`, bundled `Jersey 10` & `VT323` pixel fonts): RTK status bar, vertex snapping, one-tap survey codes, COGO & GNSS quality report, stereonet and offline projects.*

## Why it fits RustGIS

- **Same file, no conversion.** RETROFIELD reads and writes RustGIS `.rgis` projects directly.
  Projects created on the phone open in RustGIS, and RustGIS round-trips them unchanged (layers,
  fields, coded/range domains, basemaps, CRS) — checked with the RustGIS 0.5 CLI in
  `apps/retrofield/scripts/check-newproject.sh`.
- **Same stack.** The core (format, diff, three-way merge, sync, geodesy) is plain Rust crates;
  the app is Tauri 2 + MapLibre, so the same crates can later power a RustGIS desktop plugin.
- **Field edits merge back cleanly.** Several surveyors can edit the same project offline; the
  merge works per feature id and per field, keeps conflicts for review and never drops field
  data.

## What it does

| | Status |
|---|---|
| Read/write `.rgis` without loss, diff two versions, three-way merge of several surveyors' edits | ✅ |
| Sync server (versions, authors, photos, conflicts) | ✅ |
| Sync through a cloud folder: local/shared folder, WebDAV/Nextcloud | ✅ (also tested with Koofr) |
| Sync through Google Drive API | 🟡 written, not tested |
| Map, layers, forms with value lists and ranges, crosshair drawing, GPS, photos, conflict review | ✅ |
| Create projects on the phone (templates, layers, fields, value lists), RustGIS 0.4/0.5 compatible | ✅ checked with the RustGIS 0.5 CLI |
| Standalone iPhone app (Tauri) | ✅ |
| Offline maps: viewed tiles kept, area download (not for the Esri satellite basemap, which is online only), upscaled tiles when offline; label fonts inside the app (labels show with no network) | ✅ |
| Automatic backup of the open project as `.rgis` in the Exports folder (Files app on iPhone) | 🟡 built, to be tested on the phone |
| Coordinate reference systems (RDN2008/ETRS89/WGS84 UTM, ED50), go-to coordinates | ✅ checked against PROJ 9.8 (max 0.065 mm) |
| Worldwide CRS catalogue: about 3,600 EPSG projected systems in metres, official datum shifts by area, search by code or name | ✅ each system checked against PROJ 9.8 within 1 mm, in the app and in Rust |
| ITRF2020 → ETRF2000 epoch transformation, EGM2008 geoid for Italy | ✅ checked against PROJ |
| Geoid grids loaded from file (GTX, ISG 1.0/2.0), used where they cover the point | ✅ checked against PROJ; 🟡 to be tried on the phone |
| Auto-filled codes, easting/northing/elevation, areas; CSV export in the project CRS | ✅ |
| Archaeological survey database aligned with the Italian national standard (GNA: MOPR, RCG, MOSI) | ✅ |
| Exports for QGIS and CAD: GeoPackage (all layers, 3D points), DXF R12 (layer per code, name and elevation labels, 3D linework), LandXML 1.2, PENZD points CSV, points CSV with the quality of every measurement ([format, in Italian](docs/FORMATO_CSV.md)) | ✅ files checked with GDAL and the LandXML schema; 🟡 not yet exported from the phone |
| Import of points and lines: DXF (including GeoMax Zenith 20 / X-PAD exports), CSV/TXT from total stations and GNSS, as design points to stake out or as control points | ✅ tested on a real Zenith 20 DXF; 🟡 on the phone, to be tried with a file from the controller |
| External RTK GNSS: NMEA reading, solution quality, averaging, acceptance rules (`retrofield-gnss`, `retrofield gnss` command) | ✅ library |
| External RTK GNSS in the app: BLE bridge (ESP32 firmware in `hardware/esp32-bridge`), receiver over the network (TCP), measure with a rule, quality fields | 🟡 tested with a simulated receiver, bridge not yet on hardware |
| NTRIP client on the phone (corrections to the receiver) | 🟡 tested locally, not yet with a real caster |
| Topographic survey: point codes with automatic linework, stakeout of points and lines | 🟡 built, to be tested in the field |
| Survey profile: GNSS status always visible, searchable points table, next point name, one-tap codes, volume keys to measure, press-and-hold for destructive actions | 🟡 tested in the browser and on the Android emulator; iPhone and field to be tested |
| Geology: compass-clinometer with the phone laid on the plane, dip symbols on the map, stereonet with Fisher mean | 🟡 tested with simulated sensors; to be tested on the phone |
| Credentials (server, WebDAV, NTRIP) in the iPhone Keychain / Android Keystore | 🟡 tested on Android; iPhone to be tested |
| Developer setup: live reload on the phone, web inspector, hidden debug panel with a demo project | ✅ [docs/SVILUPPO.md](docs/SVILUPPO.md) |
| Automated checks on every push: Rust tests (sync server included), TypeScript checks, a 20-step end-to-end run of the app in headless Chrome (`npm run e2e`), Android build when its code changes | ✅ |
| Site localization: least-squares Helmert (rotation, scale, shift) + elevation shift or plane on control points, residuals per point | 🟡 built, checked on synthetic data |
| Problem reports from the app: screenshot, error log (kept across restarts, previous session included, crashes detected), native errors from Swift, Kotlin and Rust, device details, mail with attachments; optional automatic reports with each sync, to the project folder on your own server or WebDAV | 🟡 built; log and reports tested in the browser and on the Android emulator |
| Android app | 🟡 runs on the emulator (volume keys and Keystore tested); to be tested on a real phone |
| GPS track recording (pause/resume, EGM2008 elevation gain/loss, 1-bit SVG elevation profile), follow-route off-track alert, GPX 1.1 & KML 2.2 import/export | ✅ |
| Field GIS tools: quick map ruler (distance/bearing/area), vertex snapping & vertex-by-vertex editing, multi-photo gallery + 1-bit photo sketch editor, WMS overlays (Catasto, Geoportale, custom), global search | ✅ |
| Advanced topography: COGO (inverse, polar, intersection, station/offset, typed-coordinate stakeout), GNSS quality report (RMSE on repeated points), Shapefile `.zip` export/import (names, codes, elevations, coordinate system from the `.prj`), the app's own CSV read back, LandXML & Leica GSI import | ✅ |
| Android native Bluetooth Classic (SPP / RFCOMM), for receivers that send NMEA by themselves (GGA and GST) | 🟡 built, never tried on a real receiver; Leica and GeoMax may need NMEA output turned on with their own software first |
| Receivers that reach the app through the phone's own location (Apple-certified accessories such as Bad Elf or Emlid Reach RX, Android mock location): antenna height asked, declared precision kept, saved as `external` | 🟡 tried only with simulated positions; the phone does not say if the solution is fix or float |
| Local offline tile archives (PMTiles v3 & native SQLite MBTiles) + `retrofield-server` 1-bit web dashboard (`/dashboard`) | ✅ |
| RustGIS desktop plugin | ⏳ |

## Archaeological survey

The *Archaeological survey (GNA)* template follows the record chain of the Italian
*Geoportale Nazionale per l'Archeologia*: project area (MOPR) → survey units (RCG) → sites (MOSI),
plus transects, bags, finds, a lab inventory and media. Codes are generated with the year
(`2026-UR-001`), a find dropped inside a survey unit or site picks up its code automatically, and
periods propose their date range. Value lists are in Italian, like the national records.
Details: [docs/BANCA_DATI.md](docs/BANCA_DATI.md).

## Layout

```
crates/rgis-core           the .rgis format: read/write, diff, three-way merge
crates/retrofield-sync     cloud-folder sync (local folder, WebDAV, Google Drive)
crates/retrofield-server   sync server (HTTP, axum)
crates/retrofield-geodesy  CRS, epochs, geoids (data/crs.json curated + data/epsg.json worldwide, shared with the app)
crates/retrofield-gnss     GNSS receivers: NMEA, NTRIP/RTCM, solution quality, averaging, rules
crates/retrofield-export   GeoPackage export
crates/retrofield-cli      `retrofield` command to try everything from a terminal
apps/retrofield            app UI (TypeScript + MapLibre, Vite, Khimaira 1-bit theme):
                           src/ui/ screens, src/*.ts logic checked by scripts/
apps/retrofield/src-tauri  native app (Tauri 2): iPhone and Android
plugins/tauri-plugin-device native code: Keychain/Keystore, file share, screenshot, mail,
                           haptics, volume keys and crash logs (Swift + Kotlin)
hardware/esp32-bridge      Bluetooth bridge for GNSS receivers (ESP32 firmware)
```

## Try it in 10 minutes

You need [Rust](https://rustup.rs) and [Node.js](https://nodejs.org) 24+ (the TypeScript check
scripts run directly with `node`).

```bash
git clone https://github.com/TonyPhini/RETROFIELD.git
cd RETROFIELD
cargo test
cd apps/retrofield && npm install && npm run build && cd ../..
cargo run -p retrofield-server -- --data retrofield-data --web apps/retrofield/dist
```

Open http://127.0.0.1:8787, then *New project* (or upload an `.rgis` saved by RustGIS:
`curl -X POST --data-binary @my-project.rgis http://127.0.0.1:8787/api/projects/demo`).

Cloud-folder sync from a terminal:

```bash
cargo run -p retrofield-cli -- cloud publish ~/RETROFIELD-cloud my-project.rgis demo
cargo run -p retrofield-cli -- cloud clone ~/RETROFIELD-cloud demo work-copy
cargo run -p retrofield-cli -- cloud sync work-copy
```

For a project already full of fake data: `npm run dev` in `apps/retrofield`, then open
`http://localhost:5173/?debug` → *Create a demo project*.

Building the iPhone and Android apps is described (in Italian) in
[README.it.md](README.it.md#lapp-sulliphone).

## Documents (Italian)

- [docs/ARCHITETTURA.md](docs/ARCHITETTURA.md) — architecture, sync and merge rules, phases
- [docs/SVILUPPO.md](docs/SVILUPPO.md) — testing on the phone, inspector, debug panel, checks
- [docs/GEODESIA_SENSORI.md](docs/GEODESIA_SENSORI.md) — CRS, GNSS RTK, LiDAR, accuracy
- [docs/BANCA_DATI.md](docs/BANCA_DATI.md) — the archaeological survey database
- [docs/ROADMAP.md](docs/ROADMAP.md) — what is missing: a summary first, then details
  (topography, geology, LiDAR, photogrammetry, forms and teamwork, tracking)
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to contribute

## License

MIT License (see [LICENSE](LICENSE) and [NOTICE](NOTICE)), for code and documentation: use it,
change it, sell it, just keep the copyright notice. Fonts and the EPSG catalogue keep their own
terms (see NOTICE).

## How to cite

If RETROFIELD helps your work, please cite it. GitHub shows the reference under
«Cite this repository» (from [CITATION.cff](CITATION.cff)):

> Fini, A. M. (2026). *RETROFIELD: 1-bit offline field GIS and RTK GNSS surveying app*
> (version 0.3.4) [Software]. https://github.com/TonyPhini/RETROFIELD
