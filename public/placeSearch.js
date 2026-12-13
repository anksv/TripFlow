// Search-as-you-type for the destination: a dropdown of matching cities and countries
// (lib/placeSearch.js finds them). Picking a country keeps it as a filter, so the list then shows
// cities in it. If the search service is down, the field is a plain text field as before.

import { t, language } from './lib/i18n.js';
import { searchPlaces, flag, fold } from './lib/placeSearch.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Turns `input` into a combobox. `list` is the <ul> for the dropdown, `chip` the element that shows
 * a chosen country. Returns { value() } for the text to plan with.
 */
function attachPlaceSearch(input, list, chip) {
  const cache = new Map();
  let items = [];
  let active = -1;
  let country = null; // { name, countryCode, extent }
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

  function showMessage(text) {
    items = [];
    list.innerHTML = `<li class="note" role="presentation">${esc(text)}</li>`;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function render() {
    if (!items.length) {
      showMessage(t('ui.noMatches'));
      return;
    }
    list.innerHTML = items.map((p, i) => `
      <li id="${list.id}-${i}" role="option" aria-selected="${i === active}" data-i="${i}">
        <span class="flag" aria-hidden="true">${flag(p.countryCode)}</span>
        <span class="text"><b>${esc(p.name)}</b><small>${esc(p.isCountry ? t('ui.country') : [p.region, p.country].filter(Boolean).join(', '))}</small></span>
        ${p.isCountry ? `<span class="kind">${esc(t('ui.pickCity'))}</span>` : ''}
      </li>`).join('');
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
    const cc = country?.countryCode || '';
    const key = `${language()}|${cc}|${fold(query)}`;
    if (cache.has(key)) return cache.get(key);
    controller?.abort();
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const places = await searchPlaces(query, { lang: language(), country, signal: controller.signal });
      cache.set(key, places);
      return places;
    } finally {
      clearTimeout(timeout);
    }
  }

  function onType() {
    clearTimeout(timer);
    const query = input.value.trim();
    if (query.length < 2) {
      if (country) showMessage(t('ui.countryHint', { country: country.name }));
      else close();
      return;
    }
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const found = await search(query);
        if (mine !== seq || document.activeElement !== input) return; // a newer search or the user left
        items = found;
        active = -1;
        render();
      } catch {
        if (mine === seq) close(); // offline or Photon down: plain text field
      }
    }, 200);
  }

  function setCountry(c) {
    country = c;
    chip.hidden = !c;
    chip.innerHTML = c
      ? `<span aria-hidden="true">${flag(c.countryCode)}</span> ${esc(c.name)} <button type="button" aria-label="${esc(t('ui.removeCountry', { country: c.name }))}">✕</button>`
      : '';
    input.placeholder = c ? t('ui.cityIn', { country: c.name }) : t('ui.destinationPh');
  }

  function choose(i) {
    const p = items[i];
    if (!p) return;
    if (p.isCountry) {
      setCountry({ name: p.name, countryCode: p.countryCode, extent: p.extent });
      input.value = '';
      input.focus();
      showMessage(t('ui.countryHint', { country: p.name }));
      return;
    }
    // "Lisbon, Portugal", "Lisbon, Ohio, United States": the region tells same-named places apart.
    input.value = [p.name, p.region, p.country].filter(Boolean).join(', ');
    setCountry(null);
    close();
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }

  input.addEventListener('input', (e) => { if (e.isTrusted) onType(); });
  input.addEventListener('focus', () => { if (input.value.trim().length >= 2 || country) onType(); });
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', (e) => {
    const open = !list.hidden && items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!open) { onType(); return; }
      e.preventDefault();
      const n = items.length;
      active = e.key === 'ArrowDown' ? (active + 1) % n : (active <= 0 ? n - 1 : active - 1);
      render();
    } else if (e.key === 'Enter' && open && active >= 0) {
      e.preventDefault(); // pick, don't submit the form
      choose(active);
    } else if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      close();
    } else if (e.key === 'Backspace' && !input.value && country) {
      setCountry(null);
      close();
    }
  });
  // mousedown, not click: keeps the focus in the field so blur doesn't close the list first.
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    e.preventDefault();
    choose(Number(li.dataset.i));
  });
  chip.addEventListener('click', (e) => {
    if (!e.target.closest('button')) return;
    setCountry(null);
    input.focus();
    onType();
  });

  return {
    /** The destination to plan with: what is typed, plus the chosen country if any. */
    value() {
      const text = input.value.trim();
      if (!country) return text;
      if (!text) return country.name;
      return fold(text).includes(fold(country.name)) ? text : `${text}, ${country.name}`;
    },
    /** Re-apply texts after a language switch. */
    relabel() { setCountry(country); },
  };
}

export { attachPlaceSearch };
