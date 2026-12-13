// TripFlow front end: the whole planner runs here in the browser (lib/), so the site is static
// and can be hosted anywhere, e.g. GitHub Pages.
//
// Optional URL parameters: ?overpass=<endpoint>[,<endpoint>...] to use other Overpass servers,
// ?radius=<km> to change how far from the centre sights are searched.

import { planTrip, loadDay, InputError, DIETS } from './lib/trip.js';
import { configure } from './lib/osm.js';
import { PREFERENCES, FAITHS } from './lib/places.js';
import { browserCache } from './lib/browserCache.js';
import { t, setLanguage, language, pickLanguage, LANGUAGES } from './lib/i18n.js';
import { attachDestinationSearch, attachHotelSearch, attachTripSearch } from './placeSearch.js';

const params = new URLSearchParams(location.search);
configure({
  cache: browserCache() || undefined,
  overpassUrls: params.get('overpass')?.split(',').map((s) => s.trim()).filter(Boolean),
});
const PLAN_OPTIONS = { searchRadiusKm: Number(params.get('radius')) || undefined };

const form = document.getElementById('trip');
const destSearch = attachDestinationSearch(form.elements.destination, document.getElementById('dest-list'), document.getElementById('dest-country'));
const hotelSearch = attachHotelSearch(form.elements.hotel, document.getElementById('hotel-list'), destSearch);
const tripSearch = attachTripSearch(form.elements.dayTrip, document.getElementById('trip-list'), destSearch);
form.elements.hotel.addEventListener('focus', () => tripSearch.prefetch());
const errorEl = document.getElementById('error');
const result = document.getElementById('result');
const ICONS = { arrive: '🛬', leave: '🛫', hotel: '🏨', depart: '🚪', travel: '➜', visit: '📍', lunch: '🍽️', dinner: '🍷', nightlife: '🌙', note: 'ℹ️' };
const MODE = { walk: '🚶', rail: '🚇', tram: '🚊', bus: '🚌', taxi: '🚕', transit: '🚇' };
const COLORS = ['#ff6b4a', '#2563eb', '#0f9d8a', '#a855f7', '#e11d74', '#d97706', '#0891b2'];
const PREF_ICONS = { famous: '⭐', museums: '🏛️', history: '🏰', hidden: '💎', nature: '🌳', religious: '⛪', markets: '🧺', nightlife: '🍸' };
const DIET_ICONS = { vegetarian: '🥦', vegan: '🌱', halal: '🍢', kosher: '🥯', gluten_free: '🌾' };
const DIET_COLORS = { vegetarian: '#16a34a', vegan: '#10b981', halal: '#0ea5e9', kosher: '#6366f1', gluten_free: '#d97706' };
const FAITH_ICONS = { christian: '⛪', muslim: '🕌', hindu: '🛕', buddhist: '☸️', jewish: '🕍', sikh: '🙏', other: '⛩️' };
const PREF_COLORS = { famous: '#f59e0b', museums: '#8b5cf6', history: '#d97706', hidden: '#06b6d4', nature: '#10b981', religious: '#6366f1', markets: '#f97316', nightlife: '#ec4899' };
const LAST_PLAN = 'tripflow:lastPlan';
const STORE = 'tripflow:form';
const LANG_KEY = 'tripflow:lang';

// The app was called PlanYourTrip: carry what visitors saved under the old names over, once.
try {
  for (const key of ['lastPlan', 'form', 'lang', 'theme', 'iosHintClosed']) {
    const old = localStorage.getItem(`planyourtrip:${key}`);
    if (old !== null && localStorage.getItem(`tripflow:${key}`) === null) localStorage.setItem(`tripflow:${key}`, old);
    localStorage.removeItem(`planyourtrip:${key}`);
  }
} catch { /* storage blocked */ }

let map;
let layer;
let plan;
let shownDay = 0;
// Days whose transport and restaurants are being fetched, or failed: day index -> 'loading' | 'error'
let dayState = new Map();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const link = (href, text) => (href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>` : '');
const wikiUrl = (w) => {
  const m = /^([a-z-]+):(.+)$/.exec(w || '');
  return m ? `https://${m[1]}.wikipedia.org/wiki/${encodeURIComponent(m[2].replace(/ /g, '_'))}` : null;
};

// ---------- form ----------

function renderPrefs(chosen) {
  document.getElementById('prefs').innerHTML = Object.keys(PREFERENCES)
    .map((k) => `<label class="chip" style="--c:${PREF_COLORS[k] || '#64748b'}"><input type="checkbox" name="prefs" value="${esc(k)}" ${chosen.has(k) ? 'checked' : ''}><span>${PREF_ICONS[k] || ''}</span><span>${esc(t(`pref.${k}`))}</span></label>`)
    .join('');
}

function renderChoices(diets, faiths) {
  const chip = (name, k, label, icon, color, on) => `<label class="chip" style="--c:${color}"><input type="checkbox" name="${name}" value="${esc(k)}" ${on ? 'checked' : ''}><span>${icon}</span><span>${esc(label)}</span></label>`;
  document.getElementById('diets').innerHTML = DIETS
    .map((k) => chip('diet', k, t(`diet.${k}`), DIET_ICONS[k], DIET_COLORS[k], diets.has(k))).join('');
  document.getElementById('faiths').innerHTML = FAITHS
    .map((k) => chip('faiths', k, t(`faith.${k}`), FAITH_ICONS[k], PREF_COLORS.religious, faiths.has(k))).join('');
}

const checked = (name) => [...form.querySelectorAll(`input[name=${name}]:checked`)].map((i) => i.value);

function initPrefs() {
  const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
  renderPrefs(new Set(saved.prefs || ['famous', 'museums']));
  renderChoices(new Set(saved.diet || []), new Set(saved.faiths || FAITHS));
  for (const [k, v] of Object.entries(saved)) if (k !== 'prefs' && typeof v === 'string' && form.elements[k]) form.elements[k].value = v;
  hotelSearch.restore(saved.hotel, saved.hotelPoint);
  tripSearch.restore(saved.dayTrip, saved.dayTripPoint);
  if (!form.elements.arrivalAt.value) {
    const d = new Date(Date.now() + 14 * 864e5);
    const day = (offset) => new Date(d.getTime() + offset * 864e5).toISOString().slice(0, 10);
    form.elements.arrivalAt.value = `${day(0)}T10:30`;
    form.elements.departureAt.value = `${day(3)}T18:00`;
  }
  updateDaysHint();
}

function formData() {
  const data = Object.fromEntries(new FormData(form));
  data.prefs = checked('prefs');
  data.diet = checked('diet');
  data.faiths = checked('faiths');
  data.destination = destSearch.value();
  const point = hotelSearch.point();
  if (point) data.hotelPoint = point;
  const tripPoint = tripSearch.point();
  if (tripPoint) data.dayTripPoint = tripPoint;
  return data;
}

function updateDaysHint() {
  const a = form.elements.arrivalAt.value.slice(0, 10);
  const d = form.elements.departureAt.value.slice(0, 10);
  const days = a && d ? Math.round((Date.parse(d) - Date.parse(a)) / 864e5) + 1 : 0;
  document.getElementById('days-hint').textContent = days > 0 ? t('ui.daysNights', { days, nights: days - 1 }) : '';
}
form.addEventListener('input', updateDaysHint);

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const data = formData();
  localStorage.setItem(STORE, JSON.stringify(data));
  document.activeElement?.blur?.(); // close the phone keyboard
  runPlan(data);
});

async function runPlan(data, { scroll = true, message = t('ui.starting') } = {}) {
  const button = form.querySelector('button[type=submit]');
  const loading = document.getElementById('loading');
  const loadingText = document.getElementById('loading-text');
  button.disabled = true;
  errorEl.textContent = '';
  result.hidden = true;
  loading.hidden = false;
  loadingText.textContent = message;
  loading.scrollIntoView({ behavior: 'smooth', block: 'center' });
  try {
    plan = await planTrip(data, {
      ...PLAN_OPTIONS,
      lang: language(),
      onProgress: (message) => { loadingText.textContent = message; },
    });
    dayState = new Map();
    savePlan();
    renderPlan({ scroll });
  } catch (err) {
    console.error(err); // the technical reason (which server, which status) stays in the console
    errorEl.textContent = err instanceof InputError ? err.message
      : navigator.onLine === false ? t('ui.offline')
        : t('ui.busy'); // Overpass, Nominatim or Wikidata overloaded, rate-limited or timed out
    if (plan) result.hidden = false; // keep showing the plan we had
  } finally {
    loading.hidden = true;
    button.disabled = false;
  }
}

// ---------- result ----------

function savePlan() {
  try { localStorage.setItem(LAST_PLAN, JSON.stringify(plan)); } catch { /* too big or blocked: fine */ }
}

/**
 * The first plan has rough travel times and no restaurants; a day's real connections and meal tips
 * are fetched when its tab is opened (one small query instead of the whole city at once).
 */
async function ensureDay(i) {
  const day = plan?.days[i];
  if (!day?.pending || !plan.basis || dayState.has(i)) return; // done, loading, or failed (until Try again)
  const forPlan = plan;
  dayState.set(i, 'loading');
  markTab(i);
  try {
    const loaded = await loadDay(forPlan, i, { lang: language() });
    if (plan !== forPlan) return; // a new plan was made meanwhile
    plan.days[i] = loaded;
    dayState.delete(i);
    const small = document.querySelector(`#day-tabs button[data-day="${i}"] small`);
    if (small) small.textContent = loaded.title; // the sight count may have changed
    savePlan();
  } catch (err) {
    console.error(err); // which server, which status
    if (plan !== forPlan) return;
    dayState.set(i, 'error');
  }
  markTab(i);
  renderSummary();
  if (shownDay === i) showDay(i);
}

function markTab(i) {
  const tab = document.querySelector(`#day-tabs button[data-day="${i}"]`);
  if (tab) tab.classList.toggle('loading', dayState.get(i) === 'loading');
}

function renderPlan({ scroll = true } = {}) {
  result.hidden = false;
  renderSummary();
  document.getElementById('day-tabs').innerHTML = plan.days
    .map((d, i) => `<button role="tab" data-day="${i}"${d.dayTrip ? ' class="trip"' : ''} style="--c:${COLORS[i % COLORS.length]}">
        <strong>${esc(t('ui.dayN', { n: i + 1 }))}</strong><span>${esc(d.weekday)}, ${esc(fmtDate(d.date))}</span><small>${esc(d.title)}</small></button>`)
    .join('');
  document.querySelectorAll('#day-tabs button').forEach((b) => b.addEventListener('click', () => showDay(Number(b.dataset.day))));
  plan.days.forEach((_, i) => markTab(i));

  document.getElementById('extras').innerHTML = plan.unplanned.length
    ? `<h3>${esc(t('ui.alsoWorth'))}</h3><ul class="extras">${plan.unplanned
      .map((p) => `<li class="card"><strong>${esc(p.name)}</strong><span class="muted">${esc(p.category)}</span>${link(p.mapsUrl, t('ui.directions'))}</li>`).join('')}</ul>`
    : '';
  showDay(0);
  if (scroll) result.scrollIntoView({ behavior: 'smooth' });
}

function renderSummary() {
  const count = (kinds) => plan.days.reduce((n, d) => n + d.steps.filter((s) => kinds.includes(s.kind)).length, 0);
  const travel = plan.days.reduce((n, d) => n + d.travelMinutes, 0);
  const rough = plan.days.some((d) => d.pending);
  const stat = (value, label, title = '') => `<div class="stat"${title ? ` title="${esc(title)}"` : ''}><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
  document.getElementById('summary').innerHTML = `
    <div>
      <p class="eyebrow">${esc(t('ui.tripTo'))}</p>
      <h2>${esc(plan.destination.name)}</h2>
      <p class="where">🏨 ${esc(plan.hotel.resolvedAs)}<br>✈︎ ${esc(plan.arrival.resolvedAs)}${plan.departure.resolvedAs !== plan.arrival.resolvedAs ? `<br>🛫 ${esc(plan.departure.resolvedAs)}` : ''}</p>
    </div>
    <div class="stats">
      ${stat(plan.days.length, t('ui.days', { n: plan.days.length }))}
      ${stat(count(['visit']), t('ui.sights'))}
      ${stat(count(['lunch', 'dinner']), t('ui.meals'))}
      ${stat(`${rough ? '≈ ' : ''}${Math.floor(travel / 60)}h${String(travel % 60).padStart(2, '0')}`, t('ui.gettingAround'), rough ? t('ui.roughTotal') : '')}
    </div>
    ${plan.warnings.length ? `<div class="warnings">${plan.warnings.map((w) => `<p class="warn">${esc(w)}</p>`).join('')}</div>` : ''}`;
}

function legHtml(leg) {
  const note = leg.mode === 'transit' ? t('ui.inclWalking') : '';
  return `<div class="leg"><span class="mins">~${leg.minutes} min</span> <span>${esc(leg.text)}</span>
    ${note ? `<span class="muted">${esc(note)}</span>` : ''} ${link(leg.mapsUrl, t('ui.liveDirections'))}</div>`;
}

function placesHtml(list, emptyText, pending, dietNote) {
  if (pending) return `<p class="muted">${esc(t('ui.loadingPlaces'))}</p>`;
  if (!list || !list.length) return `<p class="muted">${esc(emptyText)}</p>`;
  const note = dietNote ? `<p class="diet-note">${esc(dietNote)}</p>` : '';
  return `${note}<ul class="places">${list.map((r) => `<li>
      <strong>${esc(r.name)}</strong>
      ${r.cuisine ? `<span class="tag">${esc(r.cuisine)}</span>` : ''}
      ${(r.diets || []).map((d) => `<span class="tag diet">${DIET_ICONS[d] || ''} ${esc(t(`diet.${d}`))}</span>`).join('')}
      <span class="muted">${Math.round(r.km * 1000)} m${r.open ? ` · ${esc(t('ui.openThen'))}` : ''}</span>
      <span class="links">${link(r.mapsUrl, t('ui.map'))} ${link(r.website, t('ui.website'))}</span>
    </li>`).join('')}</ul>`;
}

function stepHtml(s, pending) {
  const time = `<time>${esc(s.time)}${s.endTime && s.kind !== 'travel' ? `<small>${esc(t('ui.until', { time: s.endTime }))}</small>` : ''}</time>`;
  if (s.kind === 'travel') {
    const icon = s.leg.km > 15 && s.leg.mode === 'transit' ? '🚆' : MODE[s.leg.kind || s.leg.mode] || '➜';
    return `<li class="step travel"><span class="dot">${icon}</span>${time}<div class="body">${legHtml(s.leg)}</div></li>`;
  }
  const dot = s.kind === 'visit' ? s.n : ICONS[s.kind] || '•';
  let body = `<div class="title">${esc(s.title)}`;
  if (s.kind === 'visit') {
    body += ` <span class="pill">${esc(s.subtitle)}</span>${s.famous ? ` <span class="pill gold">${esc(t('ui.landmark'))}</span>` : ''}`;
  }
  body += '</div>';
  if (s.wait) body += `<div style="margin-top:6px"><span class="pill wait">⏳ ${esc(s.wait)}</span></div>`;
  if (s.kind === 'visit') {
    body += `<div class="muted" style="margin-top:6px">🕘 ${esc(s.hours || t('ui.hoursUnknown'))}</div>`;
    const links = [link(s.website, `${t('ui.website')} ↗`), link(wikiUrl(s.wikipedia), 'Wikipedia ↗')].filter(Boolean).join('');
    if (links) body += `<div class="links">${links}</div>`;
  }
  if (s.kind === 'lunch' || s.kind === 'dinner') body += placesHtml(s.restaurants, t('ui.noRestaurants'), pending, s.dietNote);
  if (s.kind === 'nightlife') body += placesHtml(s.venues, t('ui.noBars'), pending);
  if (s.note) body += `<div class="muted" style="margin-top:4px">${esc(s.note)}</div>`;
  return `<li class="step ${esc(s.kind)}"><span class="dot">${esc(dot)}</span>${time}<div class="body">${body}</div></li>`;
}

function showDay(i) {
  shownDay = i;
  const day = plan.days[i];
  document.querySelectorAll('#day-tabs button').forEach((b) => b.setAttribute('aria-selected', String(Number(b.dataset.day) === i)));
  const sights = day.steps.filter((s) => s.kind === 'visit').length;
  const header = `<li class="day-head"><h3>${esc(t('ui.dayN', { n: i + 1 }))} · ${esc(day.weekday)}, ${esc(fmtDate(day.date))}</h3>
    <span class="muted">${day.window ? `<span>🕘 ${esc(t('ui.sightseeing', { window: day.window }))}</span><span>📍 ${esc(t('ui.sightCount', { n: sights }))}</span><span>🚇 ${esc(t('ui.travelMin', { n: day.travelMinutes }))}</span>` : ''}</span></li>`;
  const timeline = document.getElementById('timeline');
  timeline.style.setProperty('--c', COLORS[i % COLORS.length]);
  const state = day.pending && plan.basis ? dayState.get(i) || 'loading' : null;
  const notice = state === 'error'
    ? `<li class="day-note error"><span>${esc(t('ui.dayError'))}</span><button type="button" class="retry">${esc(t('ui.retry'))}</button></li>`
    : state ? `<li class="day-note"><span class="spinner" aria-hidden="true"></span><span>${esc(t('ui.dayLoading'))}</span></li>` : '';
  timeline.innerHTML = header + notice + day.steps.map((s) => stepHtml(s, Boolean(state))).join('');
  timeline.querySelector('.retry')?.addEventListener('click', () => { dayState.delete(i); showDay(i); });
  drawMap(day, COLORS[i % COLORS.length]);
  ensureDay(i);
}

// ---------- map ----------

function drawMap(day, color) {
  if (!window.L) return; // CDN blocked: the timeline still works
  if (!map) {
    map = L.map('map');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
  }
  if (layer) layer.remove();
  layer = L.layerGroup().addTo(map);

  const route = [];
  for (const s of day.steps) {
    if (!s.point) continue;
    const ll = [s.point.lat, s.point.lon];
    if (s.kind !== 'dinner' && s.kind !== 'nightlife') route.push(ll);
    const label = s.kind === 'visit' ? String(s.n) : ICONS[s.kind] || '•';
    L.marker(ll, {
      icon: L.divIcon({
        className: 'pin',
        html: `<span style="background:${s.kind === 'visit' ? color : '#6d28d9'}"><i>${esc(label)}</i></span>`,
        iconSize: [30, 30], iconAnchor: [15, 34], popupAnchor: [0, -30],
      }),
    }).bindPopup(`<strong>${esc(s.time)}</strong> ${esc(s.title)}`).addTo(layer);
    for (const r of [...(s.restaurants || []), ...(s.venues || [])]) {
      L.circleMarker([r.lat, r.lon], { radius: 5, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1 }).bindPopup(`🍽️ ${esc(r.name)}`).addTo(layer);
    }
  }
  if (route.length > 1) {
    L.polyline(route, { color: '#fff', weight: 8, opacity: 0.9 }).addTo(layer);
    L.polyline(route, { color, weight: 4, opacity: 0.9, dashArray: '2 8', lineCap: 'round' }).addTo(layer);
  }
  const bounds = route.length ? L.latLngBounds(route) : L.latLngBounds([[plan.hotel.lat, plan.hotel.lon]]);
  map.fitBounds(bounds.pad(0.15), { maxZoom: 15 });
  setTimeout(() => map.invalidateSize(), 0);
}

// ---------- theme ----------

const THEME_KEY = 'tripflow:theme';
const toggle = document.getElementById('theme-toggle');

function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = theme;
  toggle.setAttribute('aria-checked', String(dark));
  toggle.querySelector('.knob').textContent = dark ? '☾' : '☀';
  toggle.querySelector('.label').textContent = t(dark ? 'ui.dark' : 'ui.light');
}

toggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(THEME_KEY, next); } catch { /* storage blocked: still switch for this visit */ }
  applyTheme(next);
});

// Follow the system setting until the user picks a theme themselves.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* ignore */ }
  if (!saved) applyTheme(e.matches ? 'dark' : 'light');
});

applyTheme(document.documentElement.dataset.theme || 'light');

function fmtDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(language() === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

// ---------- language ----------

function applyLanguage(lang) {
  setLanguage(lang);
  const root = document.documentElement;
  root.lang = language();
  document.title = t('ui.title');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-html]')) el.innerHTML = t(el.dataset.i18nHtml); // our own texts only
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  for (const el of document.querySelectorAll('[data-i18n-content]')) el.setAttribute('content', t(el.dataset.i18nContent));
  for (const b of document.querySelectorAll('.lang-switch button')) {
    b.setAttribute('aria-pressed', String(b.dataset.lang === language()));
    b.title = LANGUAGES[b.dataset.lang];
  }
  const now = formData();
  renderPrefs(new Set(now.prefs));
  renderChoices(new Set(now.diet), new Set(now.faiths));
  destSearch.relabel();
  updateDaysHint();
  applyTheme(root.dataset.theme || 'light');
  if (plan && !result.hidden) renderPlan({ scroll: false });
}

for (const b of document.querySelectorAll('.lang-switch button')) {
  b.addEventListener('click', () => {
    if (b.dataset.lang === language()) return;
    try { localStorage.setItem(LANG_KEY, b.dataset.lang); } catch { /* storage blocked */ }
    applyLanguage(b.dataset.lang);
    // The plan's own texts (steps, warnings) were written in the old language: plan again. The map
    // data is cached, so this takes a moment rather than the full minute.
    const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (plan && plan.lang !== language() && saved) runPlan(saved, { scroll: false, message: t('ui.replanning') });
  });
}

let savedLang = null;
try { savedLang = localStorage.getItem(LANG_KEY); } catch { /* ignore */ }
setLanguage(savedLang || pickLanguage(navigator.languages || [navigator.language]));
initPrefs();
applyLanguage(language());

// Show the last plan again, so a planned trip opens instantly, even offline.
try {
  const saved = JSON.parse(localStorage.getItem(LAST_PLAN) || 'null');
  if (saved?.days?.length) { plan = saved; renderPlan({ scroll: false }); }
} catch { /* nothing saved */ }

// ---------- install as an app ----------

// Android (Chrome, Edge, Samsung Internet) and desktop Chrome: the browser offers its own install
// dialog; show a button for it. iPhone and iPad have no such dialog, so explain Add to Home Screen.
const installBtn = document.getElementById('install');
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  installBtn.hidden = false;
});
installBtn.addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  installBtn.hidden = true;
});
window.addEventListener('appinstalled', () => { installBtn.hidden = true; });

const IOS_HINT = 'tripflow:iosHintClosed';
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const iosHint = document.getElementById('ios-install');
let hintClosed = false;
try { hintClosed = Boolean(localStorage.getItem(IOS_HINT)); } catch { /* ignore */ }
if (isIos && !standalone && !hintClosed && !window.Capacitor) iosHint.hidden = false;
iosHint.querySelector('.close').addEventListener('click', () => {
  iosHint.hidden = true;
  try { localStorage.setItem(IOS_HINT, '1'); } catch { /* ignore */ }
});

// Installable app: cache the site for offline use.
if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !window.Capacitor) {
  // A new version of the site takes over the open page by reloading it once, so old and new files
  // never run together.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => { /* still works online */ });
}
