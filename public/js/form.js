// The trip form. Both pages use the same field names, so both share this wiring.
import { describePoint, searchPlaces } from './api.js';
import { UNITS } from './state.js';
import { setStatus } from './status.js';

const $ = (sel, root = document) => root.querySelector(sel);

function placeField(input, { near, onPick }) {
  const list = document.createElement('ul');
  list.className = 'suggestions';
  list.id = `${input.id}-list`;
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  input.after(list);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  let places = [], active = -1, timer, ctl;

  const close = () => { list.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, j) => li.setAttribute('aria-selected', String(i === j)));
    if (list.children[i]) input.setAttribute('aria-activedescendant', list.children[i].id);
  };
  const pick = (p) => { close(); input.value = p.name; onPick(p); };
  const message = (text) => {
    const li = document.createElement('li');
    li.className = 'note';
    li.textContent = text;
    list.replaceChildren(li);
    list.hidden = false;
  };

  input.addEventListener('input', () => {
    onPick(null);
    clearTimeout(timer);
    ctl?.abort();
    places = [];
    const text = input.value.trim();
    if (text.length < 3) return close();
    timer = setTimeout(async () => {
      ctl = new AbortController();
      const { signal } = ctl;
      try {
        const found = await searchPlaces(text, near(), signal);
        if (signal.aborted) return;
        places = found;
      } catch {
        if (!signal.aborted) message('Address search isn’t responding. You can click the map instead.');
        return;
      }
      if (!places.length) return message('No matches. Try adding a city, or click the map.');
      list.replaceChildren(...places.map((p, i) => {
        const li = document.createElement('li');
        li.id = `${list.id}-${i}`;
        li.setAttribute('role', 'option');
        const b = document.createElement('b'), s = document.createElement('span');
        b.textContent = p.name;
        s.textContent = p.detail;
        li.append(b, s);
        li.addEventListener('pointerdown', (e) => { e.preventDefault(); pick(p); });
        return li;
      }));
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      highlight(0);
    }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (list.hidden || !places.length) return;
    if (e.key === 'ArrowDown') highlight((active + 1) % places.length);
    else if (e.key === 'ArrowUp') highlight((active - 1 + places.length) % places.length);
    else if (e.key === 'Enter') pick(places[active]);
    else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
  });
  input.addEventListener('blur', close);
}

/** Bind the form to `state`; calls onChange(what) after every edit. */
export function bindForm(form, state, { near, onChange, onSubmit }) {
  const f = form.elements;
  const fill = () => {
    f.start.value = state.start?.name || '';
    f.end.value = state.end?.name || '';
    f.distance.value = state.distance ?? '';
    f.units.value = state.units;
    f.mode.value = state.mode;
    if (f.flat) f.flat.checked = state.avoidHills;
    form.querySelectorAll('[name=cats]').forEach((c) => { c.checked = state.cats.includes(c.value); });
    sync();
  };
  const sync = () => {
    f.distance.placeholder = state.end ? 'Any' : '';
    $('[data-clear-end]', form).hidden = !f.end.value;
  };
  const changed = (what) => { state.stops = null; showProblem(null); sync(); onChange(what); };

  placeField(f.start, { near, onPick: (p) => { state.start = p; changed('start'); } });
  placeField(f.end, { near, onPick: (p) => { state.end = p; changed('end'); } });
  $('[data-clear-end]', form).addEventListener('click', () => { f.end.value = ''; state.end = null; changed('end'); f.end.focus(); });

  form.addEventListener('change', (e) => {
    const { name } = e.target;
    if (name === 'distance') state.distance = Number(e.target.value) > 0 ? Number(e.target.value) : null;
    else if (name === 'units') {
      const k = UNITS[state.units] / UNITS[f.units.value];
      state.units = f.units.value;
      if (state.distance) { state.distance = Math.round(state.distance * k * 10) / 10; f.distance.value = state.distance; }
    } else if (name === 'mode') state.mode = f.mode.value;
    else if (name === 'flat') state.avoidHills = f.flat.checked;
    else if (name === 'cats') state.cats = [...form.querySelectorAll('[name=cats]:checked')].map((c) => c.value);
    else return;
    changed(name);
  });

  function showProblem(p) {
    if (p) setStatus(p.text, 'error');
    form.querySelectorAll('[aria-invalid]').forEach((e) => e.removeAttribute('aria-invalid'));
    const field = p && p.field !== 'cats' && f[p.field];
    if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (f.end.value.trim() && !state.end) {
      return showProblem({ field: 'end', text: 'Choose a destination from the list, or clear it to come back to the start.' });
    }
    onSubmit(showProblem);
  });

  const here = $('[data-here]', form);
  here.addEventListener('click', () => {
    if (!navigator.geolocation) return showProblem({ field: 'start', text: 'This browser can’t share your location. Search for an address instead.' });
    here.disabled = true;
    navigator.geolocation.getCurrentPosition(async ({ coords }) => {
      await setPlace('start', { lat: coords.latitude, lon: coords.longitude });
      here.disabled = false;
    }, () => {
      here.disabled = false;
      showProblem({ field: 'start', text: 'Couldn’t get your location. Check the browser’s location permission, or search for an address.' });
    }, { timeout: 12000 });
  });

  /** Set the start or destination from a point on the map. */
  async function setPlace(key, point) {
    const pin = { ...point, name: 'Dropped pin', detail: '' };
    state[key] = pin;
    f[key].value = 'Finding address…';
    changed(key);
    const named = await describePoint(point);
    if (state[key] !== pin) return; // changed again meanwhile
    state[key] = named;
    f[key].value = named.name;
    changed(`${key}-name`);
  }

  fill();
  return { setPlace, showProblem };
}
