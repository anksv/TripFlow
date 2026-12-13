# TripFlow

**Every day of your trip, in the right order.**
*Jeder Tag deiner Reise, in der richtigen Reihenfolge.*

TripFlow plans a city trip day by day: which sights to see, in what order, how to get between them
by public transport, where to have lunch, and how to get from the airport or station to the hotel
and back.

**Live:** https://anksv.github.io/TripFlow/ (GitHub Pages, see [Deploy](#deploy)). It is a
static site: the whole planner runs in the browser, so hosting is free and there is no server to run.

It works in any modern browser on a computer, an Android phone or an iPhone, can be installed on the
phone's home screen like an app, and can be built into real Android and iOS apps. The page is in
**English and German**.

The app was called PlanYourTrip before; see [Renamed from PlanYourTrip](#renamed-from-planyourtrip).

## Run locally

```bash
npm start
```

Serves the site at http://localhost:3000 exactly as GitHub Pages does, and opens the browser (set
`PORT` to change, `NO_OPEN=1` to skip opening it). No dependencies to install, Node 18+. The page
loads Leaflet (map) from unpkg and the Fraunces and Inter fonts from Google Fonts.

```bash
npm test
```

```bash
npm run build          # the site in one folder, www/ (what GitHub Pages and the phone apps get)
```

Plan from the terminal with the same code (map data cached in `data/cache/`):

```bash
node scripts/plan.js trip.json          # summary; add --json for the full plan
```

where `trip.json` holds the form's fields, e.g. `{"destination": "Lisbon, Portugal", "hotel":
"Baixa", "arrivalAt": "2027-05-03T10:30", "departureAt": "2027-05-06T18:00", "prefs": ["famous"]}`.
`PLAN_LANG=de` prints the plan in German.

## Deploy

The site is on **GitHub Pages** at https://anksv.github.io/TripFlow/. Every push to `main` runs
the tests and publishes it with GitHub Actions (`.github/workflows/pages.yml`), which builds the site
with `node scripts/build-web.js _site` (`public/` becomes the site root, `lib/` goes under `lib/`).
A deploy takes about half a minute; the Actions tab shows its progress, and you can also run the
workflow by hand from there.

Setup, done once already: **Settings → Pages → Build and deployment → Source: GitHub Actions**. Leave
**Custom domain** empty unless you own a domain (it must be a real one, like `trip.example.com`, with
a DNS record pointing to GitHub). All paths in the site are relative, so it also works from any other
static host or a subfolder.

After a deploy, a phone that has the app installed picks up the new version the next time it opens
the app online.

## Renamed from PlanYourTrip

The app and the repository were called PlanYourTrip until December 2026. The old address,
`https://anksv.github.io/PlanYourTrip/`, no longer works (GitHub does not forward GitHub Pages
addresses after a rename): share the new one, and on a phone that had the old app installed, remove
it and install it again from https://anksv.github.io/TripFlow/. `git` commands to the old repository
URL are still forwarded by GitHub.

## Phones: browser, home-screen app, store app

**In the phone's browser** (Safari, Chrome, Samsung Internet, Firefox) the page has its own phone
layout: the form is one column with fields big enough to tap (and 16 px text, so the iPhone does not
zoom in on a field), the *Create my itinerary* button stays at the bottom of the screen while you
fill in the form, the day tabs swipe sideways, and the map sits under the timeline. It keeps clear of the
iPhone's notch and home bar.

**As an app on the home screen** (no store, no cost). It is a Progressive Web App:

- **Android (Chrome, Edge, Samsung Internet):** tap **Install app** at the top of the page, or menu
  → *Install app* / *Add to Home screen*.
- **iPhone / iPad (Safari):** the page shows a hint; tap **Share** → **Add to Home Screen**. (On
  iOS, only Safari can install it.)

It then opens full screen from its own icon, works offline, and shows the last planned trip again
when you open it (map tiles and new plans need a connection).

**As an app in the Play Store / App Store** (optional). The same site can be wrapped into native
apps with [Capacitor](https://capacitorjs.com); `capacitor.config.json` is ready (app id
`io.github.anksv.tripflow`, web folder `www/`). This needs Android Studio for Android, and a Mac
with Xcode for iOS:

```bash
npm install --save-dev @capacitor/cli @capacitor/core @capacitor/android @capacitor/ios
npx cap add android            # once; creates android/
npx cap add ios                # once; creates ios/
```

```bash
npm run app:android            # build www/, copy it into the Android project, open Android Studio
npm run app:ios                # the same for Xcode
```

Run it on a phone or emulator from Android Studio / Xcode. Publishing costs a one-time USD 25 for a
Google Play developer account, and USD 99 a year for the Apple Developer Program. Inside the app the
install hint and the service worker are switched off, as the app already has its files.

## Languages

The page and the plans are in **English** and **German** (*Deutsch*). The **EN | DE** switch at the
top changes everything: labels, the form, warnings, and the plan's own texts (steps, weekdays,
transport, dates). Switching with a plan on screen plans it again in the new language, which takes a
moment because the map data is cached. The first visit picks German when the phone or browser is
set to German, otherwise English; after that the choice is remembered.

Place names come from OpenStreetMap: a sight's German name is used in German when OSM has one
(`name:de`), otherwise its English or local name.

All texts are in `lib/i18n.js`, one list per language. A test checks that every English text has a
German one with the same placeholders. To add a language, add a list there and a button in
`public/index.html`.

## What you enter

- Destination city, and your hotel (its name, address, or just the area, e.g. "Baixa"). While you
  type the destination, a dropdown suggests cities and countries: "ber" lists Berlin (Germany), Bern,
  Bergen, Bermuda, Bergamo… Pick one with a tap, or with the arrow keys and Enter. Picking a country
  (e.g. Germany) keeps it as a filter above the field, so the list then shows only its cities; ✕ or
  Backspace removes it. You can still type any place without using the list.
- The hotel field has the same kind of dropdown, for hotels, hostels, guest houses, apartments,
  neighbourhoods and train and bus stations in and around the chosen city: "termini" in Rome lists
  Termini station and the hotels by it, "traste" the Trastevere area and the hotels there. Only
  station words ("train station", "Rome train station", "Hauptbahnhof", "stazione", "ZOB") list the
  city's own stations first, since a station's name rarely contains them (Roma Termini). It only
  searches once a destination is filled in. A picked hotel or area is planned from its exact position on the map, so it can't be
  mistaken for a same-named place; typing your own text still works and is looked up by name.
- Optionally a **day trip**: one full day in a town nearby. While the field is empty, its dropdown
  suggests the best-known cities and towns 25–150 km away (for Rome: Orvieto, Tivoli, Viterbo…, by
  how many Wikipedias have an article on them); typing searches any town within about 200 km. The
  longest day that is neither the arrival nor the departure day becomes the trip: leave the hotel,
  train or regional bus there, that town's sights and lunch, the ride back, dinner near the hotel.
  A town closer than 12 km is part of the city and is refused; with no full day free, the plan says
  so and stays in the city.
- When you arrive and leave, and whether at an airport, train station or bus station (optionally
  which one, e.g. "LIS" or "Santa Apolónia"; blank means the city's main one)
- What you like: famous places only, museums & galleries, monuments & history, hidden gems, parks &
  viewpoints, churches/temples/mosques, markets, nightlife
- **Places of worship**: churches, mosques, Hindu temples, Buddhist temples, synagogues, gurdwaras,
  other shrines; all ticked to start with. Untick a faith and its places of worship are left out of
  the plan, even famous ones (e.g. temples but no mosques). Ones whose faith OpenStreetMap doesn't
  record are kept.
- **Food**: vegetarian, vegan, halal, kosher, gluten-free. Lunch and dinner suggestions that cater
  for all of them come first and are tagged. OpenStreetMap lists diets for few restaurants, so when
  none nearby say they do, the plan says so and shows the nearest ones anyway: ask before you order.
- Pace: relaxed (10:00–18:00, up to 5 sights a day), normal (09:00–19:00, up to 7) or packed
  (08:30–21:00, up to 10)

The form and the last plan are remembered in the browser for next time. In the top-right corner,
**EN | DE** switches the language and the other switch turns dark mode on or off; until you use it,
the page follows your system's light/dark setting. While it plans, a small plane animation shows
what it's working on.

## What you get

A summary banner (destination, hotel, arrival/departure points, and totals: days, sights, meals,
time spent getting around), then a tab per day with a timeline next to a map. On the map, sights
are numbered pins in the day's colour joined by the route, the hotel and the airport or station are
violet pins, and suggested restaurants are amber dots. On a phone, the timeline and map stack.

The plan comes in two steps, so you are not kept waiting for the whole city's map data:

1. **Create my itinerary** fetches only the sights and shows every day straight away. Travel
   times are rough estimates from distance, and the restaurant tips are still missing.
2. **Each day fills in when you open its tab** (day 1 at once): one small search for that day's
   metro, tram and bus stops and its restaurants. The day is then re-ordered with the real
   connections (a sight that no longer fits may drop out), and the lunch, dinner and evening tips
   appear. A loaded day is saved, so opening it again is instant. If the map service is busy, that
   day keeps its rough times and shows a **Try again** button; the other days are not affected.

Until every day has been opened, the "getting around" total in the banner is marked **≈**.

- **Arrival day**: arrive at the airport/station → transfer to the hotel → check in → sights with
  what time is left.
- **Each day**: the time to leave the hotel (later if the first sight opens later), each sight with
  its visit time and opening hours, the public transport between them (which kind, from which stop
  to which, about how long), a **lunch break** around 12:30–14:00 with three nearby restaurants open
  at that time, the way back to the hotel, and dinner suggestions near the hotel. With "Nightlife",
  bars and clubs near the hotel for the evening.
- **Departure day**: sights until it's time to collect the luggage → transfer to the airport/station,
  arriving 2 h before a flight (20 min before a train).
- Good sights that didn't fit, as cards below, each with directions from the hotel.

Every travel leg has a **Live directions** link (Google Maps, public transport) for the exact line
and timetable.

## Look and feel

- **Colours:** the header and the trip's summary banner use a sunset gradient (indigo → violet →
  pink → coral) with a yellow highlight in the headline. Each form step has its own colour (1 coral,
  2 violet, 3 teal), and so does each interest chip: gold for famous places, violet for museums,
  amber for history, cyan for hidden gems, green for parks, indigo for places of worship, orange for
  markets, pink for nightlife. A selected chip fills with its colour, darkened just enough for its
  white text to stay readable. The pace cards are green, orange and pink, and the main button runs
  from orange to violet. Each day of the plan has its own colour too, used for its tab, timeline and
  map pins.
- **Dark mode** keeps the same colours on a dark background, with a dimmed sunset.
- **Fonts:** Fraunces for headings, Inter for the rest.
- All colours are CSS variables at the top of `public/style.css` (`--sunset`, `--coral`, `--violet`,
  `--pink`, `--teal-2`); the chip colours are `PREF_COLORS` in `public/app.js`.

## How the plan is made

1. **Geocoding** the city, hotel and hubs (OpenStreetMap Nominatim). A country alone is not enough
   to plan from, so the page asks for a city in it. A typed hotel is looked up with the city's name
   added, then on its own but only within 30 km of the city (150 km for an airport or station); if
   nothing is found that close, the page says so instead of using a namesake elsewhere ("Rome Train
   station" once became a shuttle-bus stop in Civitavecchia, 62 km away, and left no time for
   sights). A hotel more than 15 km from the centre is used, with a warning that the days will
   start and end with a long trip.
2. **Sights** within a radius of the city centre (half the city's size, 5–15 km), plus 5 km around
   the hotel when it is near or past the edge of that circle, from OpenStreetMap (Overpass):
   museums, galleries, castles and palaces, monuments, historic sites, viewpoints, parks, places of
   worship, markets, zoos. Opening hours come from OSM's `opening_hours` (parsed in `lib/openingHours.js`); when a
   sight has none, a typical default for its kind is used and the page says "check before you go".
3. **Ranking** (`lib/places.js`): how well-known a sight is comes from Wikidata, by the number of
   Wikipedia languages with an article on it (São Jorge Castle ~50, a parish church ~3). "Famous
   only" keeps sights with articles in 8+ languages (if that leaves fewer than 4 a day, lesser-known
   ones fill up and the page says so), "Hidden gems" favours the rest, and each chosen interest
   boosts matching sights.
4. **Days** (`lib/planner.js`): the best sights are clustered geographically, one cluster per day,
   so each day stays in one part of town; the richest cluster goes to the longest day.
5. **Routing each day** is a small orienteering / travelling-salesman problem with time windows over
   the complete graph of travel times between hotel and sights: cheapest insertion (value per
   minute spent) picks and orders the stops, then **2-opt** removes crossings to shorten the route.
   Every candidate route is simulated minute by minute, so a sight is only placed when it is open
   for the whole visit, and the lunch break is inserted where it falls. A second pass lets days with
   spare time take good sights left over from other days, and repeated sights of one kind on a day
   (five viewpoints in a row) count for less.
6. **Travel times** (`lib/transport.js`): under 1.2 km you walk; otherwise the best of metro/train,
   tram or bus with a stop within ~900 m of both ends (2 km at an airport/station), estimated from
   distance, typical speed, waiting and walking to the stops. No stop nearby and too far to walk: taxi.
   Steps 4–5 first run with a rough ride time (16 min walking and waiting, 20 km/h for the first
   6 km, regional-train speed of 50 km/h beyond that); each day
   is routed again with real stops when it is loaded (`loadDay` in `lib/trip.js`).
7. **Restaurants** within 800 m of each lunch spot and 1.2 km of the hotel for dinner (bars and
   clubs within 1.5 km for "Nightlife"), preferring places open at that time, that suit the chosen
   diets (OSM `diet:*` tags or the cuisine), with a listed cuisine, and different cuisines.
8. **Day trip**: the town's sights (within 4 km of its centre) are fetched with the city's and kept
   apart; the day's route starts and ends in the town centre, after a ride estimated at
   regional-train speed (and, once the day is loaded, from real stations where they are found).

## Map data

Everything comes from free, public services, called directly from the visitor's browser:
OpenStreetMap (Nominatim, Overpass, map tiles), Wikidata, and [Photon](https://photon.komoot.io) for
the destination and hotel dropdowns (Nominatim does not allow search-as-you-type). Photon answers in
English or German with the page; when it is down, the destination and hotel are plain text fields.
Each visitor's own connection fetches the data, so there is no shared server for the services to
rate-limit. Answers are cached in the browser (Cache Storage) for 14 days, so a city that was
planned before opens at once. Clear the site's data in the browser to re-fetch a city.

How long a new plan takes depends mostly on how busy the public Overpass servers are; on a busy
one, even a small query can wait 30–45 s for its turn. Searching a box instead
of a circle cuts the work for a big city by more than half (Rome's sights: 41 s instead of 112 s on a
busy server). The app asks the servers in turn: the next one as soon as one fails, or after 12 s if
it is only slow (the first answer wins), and once more after a short pause if all of them refused
straight away. The sights search gives up after 60 s, a day's search after 30 s.

Overpass servers may also refuse a network outright: overpass-api.de permanently bans some shared
addresses (e.g. an office network), and then only the other servers are tried. If none work, wait
and retry, or use another server with the `overpass` URL parameter below.

These free services are fine for personal and low traffic. For an app with many users, switch to a
paid provider of tiles and Overpass/geocoding (MapTiler, Stadia, Geoapify and others have free
tiers).

## Configuration

All optional. In the browser, as URL parameters:

| Parameter | Default | Effect |
| --- | --- | --- |
| `overpass` | public servers | Overpass endpoint(s), comma-separated, tried in order |
| `radius` | half the city's size, 5–15 km | How far from the centre sights are searched (km) |

e.g. `https://anksv.github.io/TripFlow/?radius=8`. For `npm start`: `PORT`, `NO_OPEN`. For
`scripts/plan.js`: `OVERPASS_URL`, `SEARCH_RADIUS_KM` and `PLAN_LANG` (environment variables).

## Project layout

```
server.js              Local static server, same layout as GitHub Pages (public/ at /, lib/ at /lib/)
lib/                   The planner: ES modules that run unchanged in the browser and in Node
lib/trip.js            Request validation; planTrip (geocode → sights → rough plan) and loadDay (one day's stops, routes, restaurants)
lib/osm.js             Nominatim, Overpass (server fallback, timeouts) and Wikidata clients, with a pluggable cache
lib/browserCache.js    That cache in the browser (Cache Storage)
lib/places.js          OSM element → sight: category, visit length, default hours, score
lib/openingHours.js    Parser for OSM opening_hours
lib/transport.js       Walk / transit / taxi time estimates and nearest stops
lib/planner.js         Day windows, clustering, routing (insertion + 2-opt), timeline
lib/geo.js             Distances, dates and times
lib/i18n.js            English and German texts, language choice
lib/placeSearch.js     Suggestions as you type (Photon): cities and countries; hotels, areas and stations near a city
public/index.html      Page structure: hero, 3-step form, result area
public/style.css       All styling: colours (top of file), hero, form, timeline, map pins, phone layout, dark mode
public/app.js          Form, language and theme switches, install button, runs the planner, renders the plan and map
public/placeSearch.js  The destination and hotel dropdowns: keyboard, touch, country filter
public/sw.js           Service worker: keeps the site's files for offline use
public/manifest.webmanifest, public/icons/   Install-as-app name, colours and icons
scripts/plan.js        Plan from the terminal (scripts/fileCache.js: data/cache/ on disk)
scripts/build-web.js   Assemble the site into one folder (www/ for the apps, _site/ for Pages)
capacitor.config.json  Android / iOS app settings for Capacitor
test/                  Unit tests (node:test, no network)
.github/workflows/pages.yml   Test and deploy to GitHub Pages
```

## Limits (for now)

- Travel times are estimates from distance, not a timetable: there is no free worldwide transit
  router. The line name is not known, and ferries and cable cars are not modelled (a river crossing
  may show as a bus). Use the Live directions link for the real connection.
- Opening hours ignore public holidays and seasonal (month) rules; tickets and queues are not known.
- Times are the destination's local wall-clock time.
