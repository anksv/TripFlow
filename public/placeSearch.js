// Search-as-you-type dropdowns (lib/placeSearch.js finds the places):
// - Destination: cities and countries. Picking a country keeps it as a filter, so the list then
//   shows cities in it.
// - Hotel: hotels, hostels, guest houses and neighbourhoods in and around the chosen city. A picked
//   one carries its exact position to the planner, so it is not looked up again by name.
// - Day trip: well-known towns 25–150 km away as ideas while the field is empty; typing searches
//   any town within about 200 km.
// If the search service is down, both are plain text fields as before.

import { t, language } from './lib/i18n.js';
import { searchPlaces, searchNearby, searchTowns, flag, fold } from './lib/placeSearch.js';
import { dayTripIdeas } from './lib/trip.js';
import { distanceKm } from './lib/geo.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * The shared combobox: keyboard, touch, debouncing, cancelling stale searches.
 * @param o.find (query, signal) => Promise<item[]>   (cached per `o.cacheKey(query)`)
 * @param o.row item => { icon, title, sub, badge? }
 * @param o.choose item => void
 * @param o.idleMessage () => string | null   shown when the field is (nearly) empty
 * @param o.idleItems () => item[] | null   suggestions to list instead, when there are some
 * @param o.blocked () => string | null   a reason not to search yet, shown instead of results
 */
function combobox(input, list, o) {
  const cache = new Map();
  let items = [];
  let active = -1;
  let timer = null;
  let controller = null;
  let seq = 0;

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  list.setAttribute('role', 'listbox');

  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  }

  function message(text) {
    items = [];
    list.innerHTML = `<li class="note" role="presentation">${esc(text)}</li>`;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function render() {
    if (!items.length) {
      message(t('ui.noMatches'));
      return;
    }
    list.innerHTML = items.map((item, i) => {
      const r = o.row(item);
      return `<li id="${list.id}-${i}" role="option" aria-selected="${i === active}" data-i="${i}">
        <span class="flag" aria-hidden="true">${r.icon}</span>
        <span class="text"><b>${esc(r.title)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</span>
        ${r.badge ? `<span class="kind">${esc(r.badge)}</span>` : ''}
      </li>`;
    }).join('');
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (active >= 0) {
      input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
      list.children[active]?.scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  }

  async function search(query) {
    const key = o.cacheKey(query);
    if (cache.has(key)) return cache.get(key);
    controller?.abort();
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const found = await o.find(query, controller.signal);
      cache.set(key, found);
      return found;
    } finally {
      clearTimeout(timeout);
    }
  }

  function update() {
    clearTimeout(timer);
    const query = input.value.trim();
    const blocked = o.blocked?.();
    if (blocked) {
      if (document.activeElement === input) message(blocked);
      return;
    }
    if (query.length < 2) {
      const ideas = o.idleItems?.();
      if (ideas?.length && document.activeElement === input) {
        items = ideas;
        active = -1;
        render();
        return;
      }
      const idle = o.idleMessage?.();
      if (idle && document.activeElement === input) message(idle);
      else close();
      return;
    }
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const found = await search(query);
        if (mine !== seq || document.activeElement !== input) return; // a newer search, or the user left
        items = found;
        active = -1;
        render();
      } catch {
        if (mine === seq) close(); // offline or the service is down: plain text field
      }
    }, 200);
  }

  function pick(i) {
    if (items[i]) o.choose(items[i]);
  }

  input.addEventListener('input', (e) => {
    if (!e.isTrusted) return; // our own event after a pick
    o.onEdit?.();
    update();
  });
  input.addEventListener('focus', update);
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', (e) => {
    const open = !list.hidden && items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!open) { update(); return; }
      e.preventDefault();
      const n = items.length;
      active = e.key === 'ArrowDown' ? (active + 1) % n : (active <= 0 ? n - 1 : active - 1);
      render();
    } else if (e.key === 'Enter' && open && active >= 0) {
      e.preventDefault(); // pick, don't submit the form
      pick(active);
    } else if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      close();
    } else {
      o.onKey?.(e);
    }
  });
  // mousedown, not click: keeps the focus in the field, so blur doesn't close the list first.
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    e.preventDefault();
    pick(Number(li.dataset.i));
  });

  /** Put `text` in the field after a pick, as if typed (for listeners such as the saved form). */
  function fill(text) {
    input.value = text;
    close();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  return { close, message, update, fill };
}

// ---------- destination: cities and countries ----------

function attachDestinationSearch(input, list, chip) {
  let country = null; // { name, countryCode, extent }
  let picked = null; // the city picked from the list, while the text still says it: { label, lat, lon, extent }

  const box = combobox(input, list, {
    cacheKey: (q) => `${language()}|${country?.countryCode || ''}|${fold(q)}`,
    find: (q, signal) => searchPlaces(q, { lang: language(), country, signal }),
    row: (p) => ({
      icon: flag(p.countryCode),
      title: p.name,
      sub: p.isCountry ? t('ui.country') : [p.region, p.country].filter(Boolean).join(', '),
      badge: p.isCountry ? t('ui.pickCity') : null,
    }),
    choose(p) {
      if (p.isCountry) {
        setCountry({ name: p.name, countryCode: p.countryCode, extent: p.extent });
        input.value = '';
        input.focus();
        box.message(t('ui.countryHint', { country: p.name }));
        return;
      }
      // "Lisbon, Portugal", "Lisbon, Ohio, United States": the region tells same-named places apart.
      const label = [p.name, p.region, p.country].filter(Boolean).join(', ');
      setCountry(null);
      picked = { label, lat: p.lat, lon: p.lon, extent: p.extent };
      box.fill(label);
    },
    idleMessage: () => (country ? t('ui.countryHint', { country: country.name }) : null),
    onEdit: () => { picked = null; },
    onKey(e) {
      if (e.key === 'Backspace' && !input.value && country) {
        setCountry(null);
        box.close();
      }
    },
  });

  function setCountry(c) {
    country = c;
    chip.hidden = !c;
    chip.innerHTML = c
      ? `<span aria-hidden="true">${flag(c.countryCode)}</span> ${esc(c.name)} <button type="button" aria-label="${esc(t('ui.removeCountry', { country: c.name }))}">✕</button>`
      : '';
    input.placeholder = c ? t('ui.cityIn', { country: c.name }) : t('ui.destinationPh');
  }

  chip.addEventListener('click', (e) => {
    if (!e.target.closest('button')) return;
    setCountry(null);
    input.focus();
    box.update();
  });

  // Where the destination is, for the hotel search: the picked city, or a quick lookup of the text.
  const located = new Map();
  function location() {
    const text = api.value();
    if (!text) return Promise.resolve(null);
    if (picked && picked.label === input.value.trim()) return Promise.resolve(picked);
    if (!located.has(text)) {
      located.set(text, searchPlaces(text, { lang: language() }).then((r) => r.find((p) => !p.isCountry) || null, () => null));
    }
    return located.get(text);
  }

  const api = {
    /** The destination to plan with: what is typed, plus the chosen country if any. */
    value() {
      const text = input.value.trim();
      if (!country) return text;
      if (!text) return country.name;
      return fold(text).includes(fold(country.name)) ? text : `${text}, ${country.name}`;
    },
    location,
    /** Re-apply texts after a language switch. */
    relabel() { setCountry(country); },
  };
  return api;
}

// ---------- hotel: hotels and neighbourhoods near the destination ----------

function attachHotelSearch(input, list, destination) {
  let picked = null; // { name, lat, lon } while the field still shows the picked name

  const box = combobox(input, list, {
    cacheKey: (q) => `${language()}|${destination.value()}|${fold(q)}`,
    async find(q, signal) {
      // Only near the destination: a worldwide search for "traste" is all villages elsewhere.
      const near = await destination.location();
      return near ? searchNearby(q, { lang: language(), near, signal }) : [];
    },
    blocked: () => (destination.value() ? null : t('ui.destinationFirst')),
    row: (s) => ({
      icon: { stay: '🏨', station: '🚉' }[s.kind] || '📍',
      title: s.name,
      sub: s.detail,
      badge: { area: t('ui.area'), station: t('ui.station') }[s.kind] || null,
    }),
    choose(s) {
      picked = { name: s.name, lat: s.lat, lon: s.lon };
      box.fill(s.name);
    },
    idleMessage: () => (destination.value() ? t('ui.hotelHintNear', { city: destination.value().split(',')[0] }) : null),
    onEdit: () => { picked = null; },
  });

  return {
    /** The exact position of a hotel or area picked from the list, if the field still shows it. */
    point() {
      return picked && picked.name === input.value.trim() ? { lat: picked.lat, lon: picked.lon } : null;
    },
    /** After the saved form is restored: trust its saved position if the name still matches. */
    restore(name, point) {
      if (name && point && Number.isFinite(point.lat) && Number.isFinite(point.lon)) picked = { name, ...point };
    },
  };
}

// ---------- day trip: towns near the destination ----------

function attachTripSearch(input, list, destination) {
  let picked = null; // { name, lat, lon } while the field still shows the picked name
  let ideas = { key: null, list: null };
  const city = () => destination.value().split(',')[0];

  /** Ideas for the current destination: fetched once (map data, can take a while), then kept. */
  function loadIdeas() {
    const key = `${language()}|${destination.value()}`;
    if (!destination.value() || ideas.key === key) return;
    const mine = { key, list: null };
    ideas = mine;
    destination.location()
      .then((near) => (near ? dayTripIdeas(near, { lang: language() }) : []))
      .catch((e) => { console.warn(`Day-trip ideas unavailable: ${e.message}`); return []; })
      .then((found) => {
        mine.list = found;
        if (ideas === mine && document.activeElement === input && input.value.trim().length < 2) box.update();
      });
  }

  const box = combobox(input, list, {
    cacheKey: (q) => `${language()}|${destination.value()}|${fold(q)}`,
    async find(q, signal) {
      const near = await destination.location();
      if (!near) return [];
      const typed = (await searchTowns(q, { lang: language(), near, signal }))
        .map((p) => ({ name: p.name, lat: p.lat, lon: p.lon, km: Math.round(distanceKm(near, p)), region: p.region }))
        .filter((p) => p.km >= 12);
      const fromIdeas = (ideas.list || []).filter((x) => fold(x.name).includes(fold(q)));
      return [...fromIdeas, ...typed.filter((p) => !fromIdeas.some((x) => fold(x.name) === fold(p.name)))].slice(0, 8);
    },
    idleItems: () => { loadIdeas(); return ideas.list; },
    blocked: () => (destination.value() ? null : t('ui.destinationFirst')),
    idleMessage: () => (destination.value() ? t('ui.dayTripIdeas', { city: city() }) : null),
    row: (x) => ({
      icon: '🚆',
      title: x.name,
      sub: [t('ui.dayTripKm', { km: x.km, city: city() }), x.region].filter(Boolean).join(' · '),
    }),
    choose(x) {
      picked = { name: x.name, lat: x.lat, lon: x.lon };
      box.fill(x.name);
    },
    onEdit: () => { picked = null; },
  });

  return {
    /** The town picked from the list, if the field still shows it. */
    point() {
      return picked && picked.name === input.value.trim() ? { lat: picked.lat, lon: picked.lon } : null;
    },
    restore(name, point) {
      if (name && point && Number.isFinite(point.lat) && Number.isFinite(point.lon)) picked = { name, ...point };
    },
    /** Start fetching the ideas early (e.g. while the hotel is typed in). */
    prefetch: loadIdeas,
  };
}

export { attachDestinationSearch, attachHotelSearch, attachTripSearch };
