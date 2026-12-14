'use strict';
/* Shared by experience.html and tracker.html. Each page defines load(), render() and sortAll(). */

/* ---------- Helpers ---------- */
const $ = s => document.querySelector(s);
const clone = o => JSON.parse(JSON.stringify(o));
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter(x => x != null && x !== false));
  return el;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const month = s => { const m = /^(\d{4})-(\d{2})$/.exec(s || ''); return m ? `${MONTHS[m[2] - 1]} ${m[1]}` : s || ''; };
const slug = s => s.toLowerCase().replace(/\+/g, 'p').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/* ---------- State ---------- */
let data, store, q = '';
const drafts = new Map();   // the edit forms that are open
const undo = [];

class Conflict extends Error {}
let tidy = d => d;   // the tracker replaces this with one that fills in missing parts

/* ---------- Combining edits made here with edits made elsewhere, like by Muse ---------- */
const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const flat = x => JSON.stringify(x, (k, v) => isObj(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v);
const same = (a, b) => flat(a) === flat(b);

// base is what both sides started from. If both changed the same thing differently, mine is kept and clash is true.
function combine(base, mine, theirs) {
  let clash = false;
  const lists = (test, ...all) => all.every(a => Array.isArray(a) && a.every(test));
  const go = (b, m, t) => {
    if (same(m, t) || same(b, t)) return m;
    if (same(b, m)) return t;
    if (isObj(b) && isObj(m) && isObj(t)) {
      const out = {};
      for (const k of new Set([...Object.keys(t), ...Object.keys(m)])) { const v = go(b[k], m[k], t[k]); if (v !== undefined) out[k] = v; }
      return out;
    }
    if (lists(x => isObj(x) && x.id, b, m, t)) {   // jobs and stack items are matched by id
      const get = (l, id) => l.find(x => x.id === id), added = m.filter(x => !get(b, x.id));
      return [...new Set([...added, ...t, ...m].map(x => x.id))].map(id => go(get(b, id), get(m, id), get(t, id))).filter(x => x !== undefined);
    }
    if (lists(isObj, b, m, t)) {   // a job's updates: keep what either side added, drop what either side removed
      const has = (l, x) => l.some(y => same(x, y));
      return [...t.filter(x => !has(b, x) || has(m, x)), ...m.filter(x => !has(b, x) && !has(t, x))];
    }
    clash = true;
    return m;
  };
  return { value: go(base, mine, theirs), clash };
}

// Undo must not take back changes made elsewhere, so they're added to every step. Steps that no longer fit, and any before them, are dropped.
function carryUndo(base, theirs) {
  const steps = undo.map(s => combine(base, JSON.parse(s), theirs)), fits = steps.slice(steps.map(s => s.clash).lastIndexOf(true) + 1);
  undo.splice(0, undo.length, ...fits.map(s => JSON.stringify(s.value)));
}

// The file changed since it was loaded. Brings those changes in, unless they clash with the ones made here.
async function bringIn(force) {
  if (!store.base) return false;
  const before = { ...store }, text = await store.load();
  if (store.past?.has(store.sha)) { Object.assign(store, before); await new Promise(r => setTimeout(r, 1500)); return true; }   // GitHub sent an old copy
  let theirs;
  try { theirs = tidy(JSON.parse(text)); } catch (e) { Object.assign(store, before); throw Error(`${store.file} can’t be read: ${e.message}`); }
  const base = JSON.parse(store.base), { value, clash } = combine(base, data, theirs);
  if (clash && !force) { Object.assign(store, before); return false; }
  carryUndo(base, theirs);
  data = value; store.base = JSON.stringify(theirs);
  sortAll(); render();
  return true;
}

// Opened through one of the .bat files: the local server reads and writes the JSON file.
const serverStore = (url, bat) => ({
  file: url.split('/').pop(),
  etag: null,
  async load() {
    const r = await fetch(url);
    if (!r.ok) throw Error(await r.text());
    this.etag = r.headers.get('ETag');
    return r.text();
  },
  async save(text) {
    let r;
    try {
      r = await fetch(url, { method: 'PUT', body: text, headers: { 'Content-Type': 'application/json', 'If-Match': this.etag } });
    } catch { throw Error(`the app isn’t running. Start “${bat}” again, then try again`); }
    if (r.status === 409) throw new Conflict();
    if (!r.ok) throw Error(await r.text());
    this.etag = r.headers.get('ETag');
  },
  async changed() { const r = await fetch(url); return r.ok && r.headers.get('ETag') !== this.etag; },
});

/* ---------- On the web: the JSON files live in a private GitHub repo, opened with a key saved on this device ---------- */
const REPO = 'alijah1696/job-hunt';
const onWeb = location.hostname.endsWith('.github.io');
const TYPED = 'job-hunt-typed';   // ticket answers being written on the tracker page
const webKey = {
  get: () => localStorage.getItem('job-hunt-key'),
  set: k => localStorage.setItem('job-hunt-key', k),
  clear: () => localStorage.removeItem('job-hunt-key'),
};
class BadKey extends Error {}

async function github(path, options) {
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, { cache: 'no-store', ...options, headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + webKey.get() } });
  } catch { throw Error('GitHub can’t be reached. Check your internet connection'); }
  if (r.ok) return r.json();
  if (r.status === 409 || r.status === 422) throw new Conflict();
  if (r.status === 401) throw new BadKey('your GitHub key doesn’t work or has expired');
  if (r.headers.get('x-ratelimit-remaining') === '0') throw Error('GitHub is busy. Wait a few minutes');
  if (r.status === 403 && options) throw new BadKey('your GitHub key can’t make changes. It needs “Contents” set to “Read and write”');
  if (r.status === 403 || r.status === 404) throw new BadKey('your GitHub key can’t open the job-hunt repo. Make sure that repo is selected on the key');
  throw Error('GitHub had a problem (' + r.status + ')');
}
async function githubFile(path) {   // a picture, as it is
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, { headers: { Accept: 'application/vnd.github.raw+json', Authorization: 'Bearer ' + webKey.get() } });
  if (!r.ok) throw Error('GitHub had a problem (' + r.status + ')');
  return new Blob([await r.arrayBuffer()], { type: 'image/' + path.split('.').pop().toLowerCase().replace('jpg', 'jpeg') });
}
const fromBase64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0)));
const toBase64 = s => btoa(Array.from(new TextEncoder().encode(s), b => String.fromCharCode(b)).join(''));

const githubStore = path => ({
  file: path.split('/').pop(),
  sha: null,
  past: new Set(),   // versions this page already replaced, in case GitHub briefly returns an old one
  async load() { const f = await github(path); this.sha = f.sha; return fromBase64(f.content); },
  async save(text) {
    const r = await github(path, { method: 'PUT', body: JSON.stringify({ message: 'Update ' + this.file, content: toBase64(text), sha: this.sha }) });
    this.past.add(this.sha); this.sha = r.content.sha; this.past.delete(this.sha);
  },
  async changed() { const { sha } = await github(path); return sha !== this.sha && !this.past.has(sha); },
});

// Asks for the key. Runs next() once there is one.
function connect(problem, next = () => start()) {
  const box = $('.open'), input = h('input', { id: 'key', type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const link = 'https://github.com/settings/personal-access-tokens/new?name=Job+tracker&target_name=' + REPO.split('/')[0] + '&contents=write&expires_in=365';
  const why = problem && problem[0].toUpperCase() + problem.slice(1) + '.';
  document.body.classList.add('connecting');
  box.hidden = false;
  box.replaceChildren(h('form', { class: 'connect', novalidate: true, onsubmit: e => {
    e.preventDefault();
    if (!input.value.trim()) return input.focus();
    webKey.set(input.value.trim());
    document.body.classList.remove('connecting');
    box.hidden = true;
    next();
  } },
    h('h2', {}, 'Connect to your jobs'),
    why ? h('p', { class: 'err', role: 'alert' }, why) : h('p', {}, 'Your jobs are private, so this device needs a key to open them. You only do this once on each device.'),
    h('ol', {},
      h('li', {}, h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, 'Create a key on GitHub')),
      h('li', {}, 'Under “Repository access”, choose “Only select repositories”, then pick ', h('b', {}, REPO.split('/')[1]), '.'),
      h('li', {}, 'Under “Permissions”, add ', h('b', {}, 'Contents'), ' if it isn’t there, and set it to ', h('b', {}, 'Read and write'), '.'),
      h('li', {}, 'Choose “Generate token”, copy it, and paste it here.')),
    h('div', { class: 'f' }, h('label', { for: 'key' }, 'GitHub key'), input),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Connect'))));
  input.focus();
}

if (onWeb) document.body.append(h('footer', { class: 'wrap' }, 'Saved to your private GitHub repo. ',
  h('button', { class: 'btn', onclick: () => { webKey.clear(); localStorage.removeItem(TYPED); location.reload(); } }, 'Disconnect this device')));

let queue = Promise.resolve(), edits = 0;
function persist(force) {
  edits++;
  queue = queue.then(async () => {
    $('.status').textContent = 'Saving';
    try {
      for (let tries = 0; ; tries++) {
        const text = JSON.stringify(data, null, 2) + '\n';
        try { await store.save(text); store.base = text; break; }
        catch (e) { if (!(e instanceof Conflict) || tries > 4 || !await bringIn(force)) throw e; }
      }
      $('.status').textContent = 'Saved'; banner();
    } catch (e) {
      $('.status').textContent = 'Not saved';
      if (e instanceof Conflict) banner('The same thing was changed somewhere else, so your last edit isn’t saved yet.',
        ['Keep my edit', () => persist(true)], ['Use the other one', () => { undo.length = 0; load(); $('.status').textContent = ''; }]);
      else if (e instanceof BadKey) banner(`Your last edit isn’t saved: ${e.message}.`, ['Paste a new key', () => connect(e.message, () => persist())], ['Try again', () => persist()]);
      else banner(`Your last edit isn’t saved: ${e.message}.`, ['Try again', () => persist()]);
    }
  });
  return queue;
}

function change(fn) { undo.push(JSON.stringify(data)); fn(); sortAll(); persist(); render(); }
function undoLast() { if (!undo.length) return; data = JSON.parse(undo.pop()); persist(); render(); toast('Undone'); }

function banner(text, ...actions) {
  $('.banner').hidden = !text;
  if (text) $('.banner .wrap').replaceChildren(h('p', {}, text), ...actions.map(([t, f]) => h('button', { class: 'btn', onclick: f }, t)));
}
let toastTimer;
function toast(text, label, fn) {
  const t = $('.toast'); clearTimeout(toastTimer);
  t.replaceChildren(text, label ? h('button', { onclick: () => { t.hidden = true; fn(); } }, label) : '');
  t.hidden = false; toastTimer = setTimeout(() => t.hidden = true, label ? 8000 : 2500);
}

// Pick up edits made to the file elsewhere when coming back to this tab.
let checking = false;
async function refresh() {
  if (checking || !data || drafts.size || !$('.banner').hidden) return;
  checking = true;
  try {
    await queue;
    const n = edits;
    if (await store.changed() && n === edits && !drafts.size) {
      const before = { ...store }, text = await store.load();
      if (n !== edits || drafts.size) Object.assign(store, before);   // something was edited meanwhile, so leave it alone
      else {
        carryUndo(JSON.parse(before.base), tidy(JSON.parse(text)));
        await load(text); toast('Updated with the latest changes');
      }
    }
  } catch {}
  checking = false;
}
addEventListener('focus', refresh);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
addEventListener('beforeunload', e => {
  const open = [...drafts.values()].some(d => JSON.stringify(d.value) !== d.original);
  if (open || $('.status').textContent === 'Not saved') e.preventDefault();
});
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.target.closest('input, textarea')) { e.preventDefault(); undoLast(); }
});

/* ---------- Search and filter ---------- */
function textOf(o) {
  if (o == null) return '';
  if (typeof o !== 'object') return String(o);
  return Object.entries(o).filter(([k]) => k !== 'id').map(([k, v]) => ['start', 'end', 'date'].includes(k) && typeof v === 'string' ? month(v) : textOf(v)).join('\n');
}
const hit = o => !q || textOf(o).toLowerCase().includes(q.toLowerCase());
function lit(s) {   // highlight the search words
  s = String(s ?? '');
  if (!q) return s;
  const out = []; let i = 0, j; const low = s.toLowerCase(), k = q.toLowerCase();
  while ((j = low.indexOf(k, i)) > -1) { out.push(s.slice(i, j), h('mark', {}, s.slice(j, j + k.length))); i = j + k.length; }
  return [...out, s.slice(i)];
}
function search(s) { q = s; $('#q').value = s; render(); }

$('#q').addEventListener('input', e => { q = e.target.value.trim(); render(); });
$('#undo').addEventListener('click', undoLast);
