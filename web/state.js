// The state of one visit (list, commander, settings, run), the connection to the engine (web/worker.js), the settings
// as fields, and card images with a large view. No looks in here: web/app.js draws, web/answers.js reads runs.
import { imageUrl } from './images.js';
import * as decks from './decks.js';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const pct = x => `${Math.round(100 * (x ?? 0))}%`;
export const one = x => (x ?? 0).toFixed(1);
export const int = x => Math.round(x).toLocaleString('en');
export const short = decks.short;
export const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const params = new URLSearchParams(location.search);

// ---------- state ----------
// The deck that is open: what the next run plays (text, picks, answers, games), kept between visits. It is also one of
// your decks (web/decks.js), which follows every change here (keepDeck below).
// other: the Compare screen's second list (B), a changed version of the deck: { text, analysis, cards, busy, error? }
// id: the deck in web/decks.js this is (null: not one yet); base: { id, cards: [name, how many][], answers? }, the deck a
// changed list is held against: a version of it, which keeps its settings (answers), or another deck; apart: the deck another list was just pasted over (its name)
// led: the commander(s) last chosen: { id, picks, cards }, for a changed list that doesn't name its own
export const app = { text: '', analysis: null, cards: [], picks: [], proposal: null, answers: null, games: 1000, stale: false, busy: '', progress: { done: 0, total: 0 }, error: '', timing: null, id: null, base: null, led: null, apart: '', other: { text: '', analysis: null, cards: [], busy: '' } };
const SETUP = 'edh-goldfish:setup:v1';
const KEEP = ['text', 'analysis', 'cards', 'picks', 'proposal', 'answers', 'games', 'stale', 'other', 'id', 'base', 'led'];
let changed = () => {}, goTo = () => {}, opened = () => {};
export const save = () => { try { localStorage.setItem(SETUP, JSON.stringify(Object.fromEntries(KEEP.map(k => [k, app[k]])))); } catch {} };
export const restore = () => { try { const kept = JSON.parse(localStorage.getItem(SETUP)); if (kept) Object.assign(app, kept); return !!kept; } catch { return false; } };
const tell = what => { keepDeck(); save(); changed(what); };
// the look listens: onChange(what) after every change, to(screen) when the engine moves to another screen
export const listen = (onChange, to) => { changed = onChange; goTo = to; };

// The theme: the system's, or the one picked in the settings (kept), or ?theme= in the address
const THEME = 'edh-goldfish:theme';
export const theme = () => document.documentElement.dataset.theme ?? '';
export const setTheme = t => {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { if (t) localStorage.setItem(THEME, t); else localStorage.removeItem(THEME); } catch {}
};
{ let t = params.get('theme'); try { t ??= localStorage.getItem(THEME); } catch {} if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; }

// ---------- the deck that is open, among your decks ----------
// opened(deck or null): the open deck is another one now (web/answers.js shows its run)
export const onOpen = f => { opened = f; };
const setId = id => { if (app.id !== id) { app.id = id; opened(id && decks.get(id)); } };
// The open deck goes into your decks once its list and commander are in, and follows every change after that. A list
// that is not whole waits (you are still typing) until it is played or you leave it (whole = false).
export function keepDeck(whole = true) {
  if (whyNot() || !app.answers || (whole && app.analysis.count < decks.WHOLE)) return null;
  const old = app.id && decks.get(app.id), picks = app.picks.filter(Boolean);
  if (!app.id) app.id = decks.newId();
  const deck = { ...(old || { id: app.id, name: decks.freeName(decks.title({ picks })), added: Date.now(), run: null }),
    text: app.text, picks, answers: app.answers, games: app.games, other: app.other?.text ?? '', stale: app.stale, count: app.analysis.count, cards: decks.counts(app.cards), leads: decks.leads(picks, app.cards) };
  decks.put(deck);
  app.base = { id: app.id, cards: deck.cards };
  return deck;
}
// a changed list: still the deck it was, or another one (then the deck it was stays as it is)
export function identify() {
  if (!app.base?.cards.length || !app.cards.length) return;
  const other = decks.another(app.base.cards, decks.counts(app.cards)), was = decks.get(app.base.id);
  app.apart = other && was ? decks.title(was) : '';
  setId(other || !was ? null : app.base.id);
}
// A changed list or commander leaves the deck's settings as they stand. They and the commander are remembered before the list goes (a
// half-typed or empty list has none). No setting on the Goldfish screen depends on the list, so all of them stay
// possible; only the key cards, which the app doesn't show or play, are names from the list and come from the new one.
function rememberChoices() {
  if (app.picks.length && app.cards.length) app.led = { id: app.id, picks: [...app.picks], cards: decks.counts(app.cards) };
  if (app.base && app.id === app.base.id && app.answers) app.base.answers = structuredClone(app.answers);
}
function ownSettings(proposed) {
  if (!app.id || app.id !== app.base?.id) return null;
  const own = app.base.answers ?? decks.get(app.id)?.answers;
  return own && { ...own, keyCards: proposed.keyCards };
}
// The commander(s) of a list that was just read: its own Commander section, else the ones chosen before, when this is
// still the same deck and they can still lead it
function leads({ section, sectionCheck, leaders }) {
  if (section.length) return sectionCheck?.ok ? section : [];
  const { id, picks: [first, second], cards } = app.led ?? { picks: [] };
  if (!first || id !== app.id) return [];
  // a list that isn't one of your decks yet: the same one while half of its cards are still there
  const now = new Map(decks.counts(app.cards)), sum = list => list.reduce((n, [, q]) => n + q, 0);
  if (!id && sum(cards.map(([name, q]) => [name, Math.min(q, now.get(name) ?? 0)])) < sum(cards) / 2) return [];
  const l = leaders.find(x => x.name === first);
  return l && (!second || l.partners.includes(second)) ? [...app.led.picks] : [];
}
export const deckName = () => { const d = app.id && decks.get(app.id); return d ? decks.title(d) : app.picks.filter(Boolean).map(short).join(' & '); };
const playing = () => app.busy === 'playing';
export function openDeck(id, leave = true) {
  const deck = decks.get(id);
  if (!deck || playing()) return false;
  if (leave) keepDeck(false);
  setId(null);
  Object.assign(app, { base: null, led: null, games: deck.games });
  setText(deck.text, { picks: deck.picks, answers: deck.answers, stale: deck.stale });
  setId(id);
  app.base = { id, cards: deck.cards };
  setOther(deck.other ?? '');
  return true;
}
export function newDeck(leave = true) {
  if (playing()) return false;
  if (leave) keepDeck(false);
  setId(null);
  Object.assign(app, { base: null, led: null, picks: [] });
  setText('');
  setOther('');
  return true;
}
// a deck deleted: when it was open, the one next to it opens. → the deck, to bring back (openIt: it was open)
export function removeDeck(id) {
  if (playing()) return null;
  const all = decks.list(), k = all.findIndex(d => d.id === id), wasOpen = app.id === id, next = all[k + 1] ?? all[k - 1];
  const deck = decks.remove(id);
  if (app.base?.id === id) app.base = null;
  if (deck && wasOpen) { if (next) openDeck(next.id, false); else newDeck(false); }
  return deck && { deck, wasOpen };
}
export function undoRemove({ deck, wasOpen }) { decks.bringBack(deck); if (wasOpen) openDeck(deck.id, false); else changed('decks'); }
export function renameDeck(id, name) {
  const deck = decks.get(id);
  if (deck) decks.put({ ...deck, name: name.trim().slice(0, 40) || null });
  changed('decks');
}
// Another tab changed a deck: the one open here is read again, so this tab doesn't write its older state over it
if (typeof window !== 'undefined') window.addEventListener('storage', ev => {
  const id = decks.deckOf(ev.key);
  if (!id) return;
  if (id !== app.id || playing()) return changed('decks');
  if (ev.newValue) return openDeck(id, false);
  setId(null);
  app.base = null;
  changed('decks');
});

// ---------- the engine ----------
let worker = null, asked = 0, askedB = 0, proposeId = 0, timer = null, timerB = null, onRun = null, keeping = null;
function ask(message) {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => heard(data);
    worker.onerror = e => { app.busy = ''; app.error = e.message || 'The engine failed to start.'; tell('error'); };
  }
  worker.postMessage(message);
}
function heard(d) {
  if (d.type === 'analyze' && d.which === 'b') {
    if (d.id === askedB) { app.other = { ...app.other, analysis: d.analysis, cards: d.cards, busy: '' }; tell('other'); }
  } else if (d.type === 'analyze' && d.id === asked) {
    Object.assign(app, { analysis: d.analysis, cards: d.cards, busy: '' });
    identify();
    app.picks = keeping?.picks ?? leads(d.analysis);
    tell('list');
    propose();
  } else if (d.type === 'propose' && d.id === proposeId) {
    Object.assign(app, { proposal: d.proposal, answers: structuredClone(keeping?.answers ?? ownSettings(d.proposal.answers) ?? d.proposal.answers) });
    keeping = null;
    tell('proposal');
  } else if (d.type === 'progress') { app.progress = d; changed('progress'); }
  else if (d.type === 'run' || d.type === 'compare') onRun?.(d);
  else if (d.type === 'error' && d.of === 'analyze' && (d.which === 'b' || d.id !== asked)) {
    // B's list can't be read: the Compare screen says so; an older version of A's list doesn't matter any more
    if (d.which === 'b' && d.id === askedB) { app.other = { ...app.other, busy: '', error: d.message }; tell('other'); }
  } else if (d.type === 'error') { app.busy = ''; app.error = d.message; onRun = null; tell('error'); }
}
// keep: { picks, answers, stale? } to keep instead of the list's own (a version of the deck made the deck, from Compare;
// one of your decks opened)
export function setText(text, keep = null) {
  if (!keep) rememberChoices();
  keeping = keep && structuredClone(keep);
  Object.assign(app, { text, analysis: null, cards: [], picks: keep?.stale === undefined ? [] : [...keep.picks], proposal: null, answers: null, stale: keep?.stale ?? true, apart: '', error: '', busy: text.trim() ? 'Reading the list…' : '' });
  tell('text');
  clearTimeout(timer);
  const id = ++asked;
  if (text.trim()) timer = setTimeout(() => ask({ type: 'analyze', id, text }), keep ? 0 : 250);
}
export function setOther(text) {
  app.other = { text, analysis: null, cards: [], busy: text.trim() ? 'Reading the list…' : '' };
  tell('other');
  clearTimeout(timerB);
  const id = ++askedB;
  if (text.trim()) timerB = setTimeout(() => ask({ type: 'analyze', id, text, which: 'b' }), 250);
}
export function setPicks(picks) {
  rememberChoices();
  Object.assign(app, { led: null, picks: picks.filter(Boolean), proposal: null, answers: null, stale: true });
  tell('picks');
  propose();
}
function propose() { if (!whyNot()) ask({ type: 'propose', id: ++proposeId, text: app.text, commanders: app.picks }); }
// a setup kept from an earlier visit has its proposal; a list without one is read again
export const resume = () => {
  // one of your decks that was still being read when the page went away comes back with its commander and settings
  const deck = app.id && decks.get(app.id);
  if (deck && deck.text === app.text && !(app.analysis && app.answers)) return openDeck(app.id, false);
  if (app.text.trim() && !app.analysis) setText(app.text); else if (app.analysis && !app.proposal) propose();
  if (app.other?.text.trim() && !app.other.analysis) setOther(app.other.text);
};

export const leader = () => app.analysis?.leaders.find(l => l.name === app.picks[0]);
export function whyNot() {
  const l = leader();
  return !app.text.trim() ? 'Paste a deck list first.' : app.error && !app.analysis ? app.error : !app.analysis ? 'Reading the list…'
    : !app.analysis.leaders.length ? 'No card in this list can be its commander.' : !l ? 'Choose a commander.'
    : !l.alone && !app.picks[1] ? `${short(l.name)} needs a second commander that covers the rest of the deck's colors.` : '';
}

// A run is often over in a second. The running screen stays for at least SHOW ms so there is something to see; the
// progress it shows is the real one, and a tap skips the wait. ?seed=N repeats a run, ?workers=N sets the game workers.
const SHOW = calm ? 0 : 2600;
let skip = () => {};
export const skipWait = () => skip();
// message: what the engine plays (total: its games); done(reply) when the running screen goes
function play(message, total, done) {
  Object.assign(app, { busy: 'playing', error: '', progress: { done: 0, total } });
  const t0 = performance.now();
  goTo('running');
  onRun = d => {
    onRun = null;
    const show = () => {
      clearTimeout(wait);
      skip = () => {};
      Object.assign(app, { busy: '', stale: false, timing: d.timing });
      save();
      done(d);
    };
    console.info(`EDH Goldfish: ${total} games in ${(d.timing.totalMs / 1000).toFixed(1)} s on ${d.timing.workers} workers (profiles ${Math.round(d.timing.profileMs)} ms)`);
    const wait = setTimeout(show, Math.max(0, SHOW - (performance.now() - t0)));
    skip = show;
  };
  const seed = Math.round(+params.get('seed')) || 1 + (crypto.getRandomValues(new Uint32Array(1))[0] % 999999999);
  ask({ ...message, games: app.games, seed, workers: Math.round(+params.get('workers')) || null });
}
export function run() {
  if (whyNot() || !app.answers || app.busy === 'playing') return;
  play({ type: 'run', text: app.text, commanders: app.picks, answers: played(app.answers) }, app.games,
    d => goTo('results', { result: d.result, notFound: d.notFound, warnings: d.warnings, stats: d.stats }));
}
// ---------- comparing: your deck (A) and a changed version of it (B), on the same seed ----------
// Compare is for one deck with adjustments: both lists play with the one set of settings under Goldfish. B's commander
// is its list's Commander section, else A's when B's list holds it (2026-12-20: a changed commander is compared,
// with the same settings). A setup: { title, text, picks, answers, cards }.
export const setup = () => ({ title: app.picks.filter(Boolean).map(short).join(' & '), text: app.text, picks: [...app.picks], answers: structuredClone(app.answers), cards: app.cards });
export function otherPicks() {
  const a = app.other?.analysis;
  if (!a) return [];
  if (a.sectionCheck?.ok) return a.section;
  return app.picks.length && app.picks.every(p => app.other.cards.some(c => c.name === p)) ? [...app.picks] : [];
}
export const other = () => ({ title: otherPicks().map(short).join(' & '), text: app.other.text, picks: otherPicks(), answers: structuredClone(app.answers), cards: app.other.cards });
export const asPlayed = deck => played(deck.answers);
// ready: what web/answers.js comparing() says (both lists read, B a version of A)
export function compare(ready = true) {
  if (!ready || whyNot() || !app.answers || !otherPicks().length || app.busy === 'playing') return;
  const a = setup(), b = other();
  play({ type: 'compare', a: { text: a.text, commanders: a.picks, answers: asPlayed(a) }, b: { text: b.text, commanders: b.picks, answers: asPlayed(b) } }, 2 * app.games,
    d => goTo('compared', { run: d.a, compared: d.compared, a: { ...a, answers: asPlayed(a) }, b: { ...b, answers: asPlayed(b), cards: d.b.cards }, games: app.games }));
}
// B becomes the deck: its list and commander, the settings kept; the Compare screen is empty again
export function useOther() {
  const b = other();
  setText(b.text, { picks: b.picks, answers: app.answers });
  setOther('');
}
export const showTiming = params.has('timing');
// what a run plays: the settings, without key cards and without keeping two-landers for their cheap spells (neither is
// offered, so the list's proposed ones don't play either)
const played = a => ({ ...a, turns: Math.min(MAX_TURNS, a.turns ?? 7), keyCards: [], start: { ...a.start, keyCardByTurn: null, commanderByTurn: a.start?.commanderByTurn && Math.min(MAX_TURNS, a.start.commanderByTurn) }, mulligan: { ...a.mulligan, twoLanders: false } });

// ---------- the settings: one entry per question, with how to read and write the answer ----------
const turn = v => (v ? +v : null);
// the last turn any setting offers (2026-12-20): games, the commander's timing and the ramp goal stop at turn 7;
// a setting kept from when more was offered reads and plays as 7
export const MAX_TURNS = 7;
const turns = (from, to, say) => Array.from({ length: to - from + 1 }, (_, i) => [String(from + i), say(from + i)]);
export const FIELDS = {
  winPlan: { many: true, options: () => Object.entries(app.proposal.plans), get: a => a.winPlan ?? [], set: (a, v) => { a.winPlan = v; } },
  role: { options: () => Object.entries(app.proposal.roles), get: a => a.commanderRole ?? 'colors', set: (a, v) => { a.commanderRole = v; } },
  play: {
    options: () => [['', 'when its role says so'], ['fits', 'when it fits'], ...turns(2, MAX_TURNS, t => `by turn ${t}`)],
    get: a => (a.commanderPlay === 'on-time' && a.start?.commanderByTurn ? String(Math.min(MAX_TURNS, a.start.commanderByTurn)) : a.commanderPlay === 'when-it-fits' ? 'fits' : ''),
    set: (a, v) => { a.commanderPlay = v === 'fits' ? 'when-it-fits' : v ? 'on-time' : null; a.start = { ...a.start, commanderByTurn: v === 'fits' ? null : turn(v) }; },
  },
  priority: { options: () => [['', 'nothing in particular'], ['ramp', 'ramp'], ['board', 'creatures and tokens'], ['cards', 'card draw']], get: a => a.priority ?? '', set: (a, v) => { a.priority = v || null; } },
  // the ramp goal: N mana by turn T, kept by the app only (the Mana answer opens on it); it doesn't change how the deck plays
  goalMana: { options: () => [['', 'no goal'], ...turns(3, 12, m => `${m} mana`)], get: a => String(a.manaGoal?.mana ?? ''), set: (a, v) => { a.manaGoal = v ? { mana: +v, turn: a.manaGoal?.turn ?? 4 } : null; } },
  goalTurn: { options: () => turns(2, MAX_TURNS, t => `turn ${t}`), get: a => String(Math.min(MAX_TURNS, a.manaGoal?.turn ?? 4)), set: (a, v) => { if (a.manaGoal) a.manaGoal = { ...a.manaGoal, turn: +v }; } },
  // 3 to 7 turns: later turns the goldfish plays engines too weakly to answer for (docs/archive/product-scope-2026-12.md)
  turns: { options: () => turns(3, MAX_TURNS, t => `${t} turns`), get: a => String(Math.min(MAX_TURNS, a.turns ?? 7)), set: (a, v) => { a.turns = +v; } },
  minLands: mull('minLands', 3, turns(0, 7, String)), maxLands: mull('maxLands', 5, turns(0, 7, String)),
  maxMulligans: mull('maxMulligans', 3, turns(0, 3, String)),
  freeFirst: mull('freeFirst', true, [['true', 'free'], ['false', 'not free']]),
};
function mull(k, dflt, options) {
  return { options: () => options, get: a => String(a.mulligan?.[k] ?? dflt), set: (a, v) => {
    a.mulligan = { ...a.mulligan, [k]: typeof dflt === 'boolean' ? v === 'true' : +v };
    const m = a.mulligan;
    if (k === 'minLands' && (m.maxLands ?? 5) < m.minLands) m.maxLands = m.minLands;
    if (k === 'maxLands' && (m.minLands ?? 3) > m.maxLands) m.minLands = m.maxLands;
  } };
}
export const value = key => FIELDS[key].get(app.answers);
export function setValue(key, v) { FIELDS[key].set(app.answers, v); app.stale = true; tell('settings'); }
export const isChanged = key => JSON.stringify(FIELDS[key].get(app.answers)) !== JSON.stringify(FIELDS[key].get(app.proposal.answers));
export const changes = () => (app.answers ? Object.keys(FIELDS).filter(isChanged).length + (rules().length !== (app.proposal.answers.mulligan?.require ?? []).length ? 1 : 0) : 0);
export const resetSettings = () => { app.answers = structuredClone(app.proposal.answers); app.stale = true; tell('settings'); };
export const setGames = n => { app.games = n; app.stale = true; tell('settings'); };
export const GAMES = [200, 1000, 5000];
// extra mulligan rules: [{ atLeast, kind }]. The kinds come in the plural ("ramp cards"); after "at least 1" they read
// in the singular
export const rules = () => app.answers?.mulligan?.require ?? [];
export function setRules(list) { app.answers.mulligan = { ...app.answers.mulligan, require: list }; app.stale = true; tell('settings'); }
const SINGULAR = { lands: 'land', 'ramp cards': 'ramp card', 'ramp cards with mana value 2 or less': 'ramp card with mana value 2 or less', creatures: 'creature', tutors: 'tutor', 'key cards': 'key card', 'spells castable with the lands in hand': 'spell castable with the lands in hand' };
const kindFor = (n, label) => (n === 1 ? SINGULAR[label] ?? label : label);
export const rulesHtml = () => rules().map((r, i) => `<span class="rule">Keep only with at least
  <select data-rule="${i}" data-part="atLeast" aria-label="How many">${[1, 2, 3, 4].map(n => `<option${n === r.atLeast ? ' selected' : ''}>${n}</option>`).join('')}</select>
  <select data-rule="${i}" data-part="kind" aria-label="Of what">${Object.entries(app.proposal.handKinds).map(([k, t]) => `<option value="${k}"${k === r.kind ? ' selected' : ''}>${esc(kindFor(r.atLeast, t))}</option>`).join('')}</select>
  <button type="button" class="drop" data-drop="${i}" aria-label="Remove this rule">×</button></span>`).join('')
  + '<button type="button" class="add" data-act="addrule">Add a rule for which hands to keep</button>';

// controls a screen can place: a select or a row of choices
export const select = (key, label) => `<select data-set="${key}" aria-label="${esc(label)}">${FIELDS[key].options().map(([v, t]) => `<option value="${esc(v)}"${v === value(key) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
export const choices = key => { const f = FIELDS[key], v = value(key); return f.options().map(([k, t]) => `<button type="button" class="choice" data-pick="${key}" data-value="${esc(k)}" aria-pressed="${f.many ? v.includes(k) : v === k}">${esc(t)}</button>`).join(''); };

document.addEventListener('change', ev => {
  const t = ev.target;
  if (t.dataset.set) setValue(t.dataset.set, t.value);
  else if (t.dataset.rule) setRules(rules().map((r, i) => (i === +t.dataset.rule ? { ...r, [t.dataset.part]: t.dataset.part === 'atLeast' ? +t.value : t.value } : r)));
});
document.addEventListener('click', ev => {
  const b = ev.target.closest?.('button, a');
  if (!b) return;
  const { pick, value: v, act, drop, games, theme: th } = b.dataset;
  if (pick) {
    const f = FIELDS[pick], now = value(pick);
    setValue(pick, f.many ? (now.includes(v) ? now.filter(x => x !== v) : [...now, v]) : v);
    document.querySelector(`[data-pick="${pick}"][data-value="${CSS.escape(v)}"]`)?.focus({ preventScroll: true });
  } else if (drop) setRules(rules().filter((_, i) => i !== +drop));
  else if (games) setGames(+games);
  else if (th != null) { setTheme(th); changed('theme'); }
  else if (act === 'addrule') setRules([...rules(), { atLeast: 1, kind: 'ramp' }]);
  else if (act === 'reset') resetSettings();
  else if (act === 'run') run();
  else if (act === 'useb') { useOther(); goTo('goldfish'); }
  else if (act === 'copya') setOther(app.text);
  else if (act === 'clearb') setOther('');
  else if (act === 'skip') skipWait();
  else if (act === 'clear') setText('');
});

// ---------- the list box: keeps its text and cursor while the rest redraws ----------
export const listBox = (rows = 14) => `<textarea data-list rows="${rows}" spellcheck="false" aria-label="Deck list" placeholder="Commander&#10;1 Your Commander&#10;&#10;Deck&#10;1 Sol Ring&#10;1 Command Tower">${esc(app.text)}</textarea>`;
// the Compare screen's box for B's list, kept the same way
export const otherBox = (rows = 8) => `<textarea data-other rows="${rows}" spellcheck="false" aria-label="B's list" placeholder="Paste B's list here">${esc(app.other.text)}</textarea>`;
document.addEventListener('input', ev => { if (ev.target.matches?.('[data-list]')) setText(ev.target.value); else if (ev.target.matches?.('[data-other]')) setOther(ev.target.value); });
// puts html in el; a focused list box survives (the same element moves over)
export function draw(el, html) {
  const box = el.querySelector('[data-list], [data-other]'), keep = box && document.activeElement === box;
  const at = keep ? [box.selectionStart, box.selectionEnd, box.scrollTop] : null;
  el.innerHTML = html;
  if (keep) { const b = el.querySelector(box.matches('[data-list]') ? '[data-list]' : '[data-other]'); if (b) { b.focus({ preventScroll: true }); b.setSelectionRange(at[0], at[1]); b.scrollTop = at[2]; } }
}

// ---------- card images: whole, as they are, with the name behind them when an image can't load ----------
const images = new Map();
export const remember = cards => { for (const c of cards ?? []) if (c.image) images.set(c.name, c.image); };
const imageFor = name => app.cards.find(c => c.name === name)?.image ?? images.get(name) ?? app.analysis?.images?.[name] ?? app.other?.cards?.find(c => c.name === name)?.image ?? app.other?.analysis?.images?.[name];
export function card(name, size = 'normal', { zoom = true, cls = '', style = '', lazy = true } = {}) {
  const url = imageUrl(imageFor(name), size), big = imageUrl(imageFor(name), 'normal');
  return `<span class="mc ${cls}"${style ? ` style="${style}"` : ''}${zoom ? ` data-zoom="${esc(big)}" data-name="${esc(name)}" tabindex="0" role="button" aria-label="${esc(name)}, show large"` : ''}><span class="mc-name">${esc(name)}</span>${url ? `<img src="${esc(url)}" alt="${esc(name)}" ${lazy ? 'loading="lazy"' : ''} decoding="async" draggable="false">` : ''}</span>`;
}
// a card's name in running text that shows the card on hover or tap (its name alone when there is no image)
export function zoomName(name) {
  const big = imageUrl(imageFor(name), 'normal');
  return big ? `<span class="zn" data-zoom="${esc(big)}" data-name="${esc(name)}" tabindex="0" role="button" aria-label="${esc(name)}, show the card">${esc(name)}</span>` : esc(name);
}
document.addEventListener('error', ev => { if (ev.target.matches?.('.mc img')) ev.target.remove(); }, true);

const zoom = Object.assign(document.createElement('div'), { className: 'zoom', hidden: true });
document.body.append(zoom);
const hover = matchMedia('(hover: hover)').matches;
const close = () => { zoom.hidden = true; };
// a dataset gives its values back unescaped, so they are escaped again on the way into the markup
export const zoomImage = ({ zoom: url, name }) => `<img src="${esc(url)}" alt="${esc(name)}">`;
function open(el, ev) {
  const modal = !ev;
  zoom.className = `zoom ${modal ? 'modal' : 'float'}`;
  zoom.innerHTML = zoomImage(el.dataset);
  zoom.hidden = false;
  if (modal) { zoom.style.left = zoom.style.top = ''; return; }
  const r = el.getBoundingClientRect(), w = 270, h = 376;
  zoom.style.left = `${Math.max(8, r.right + 14 + w > innerWidth ? r.left - 14 - w : r.right + 14)}px`;
  zoom.style.top = `${Math.max(8, Math.min(innerHeight - h - 8, r.top + r.height / 2 - h / 2))}px`;
}
document.addEventListener('mouseover', ev => { const el = ev.target.closest?.('[data-zoom]'); if (hover && el && el.offsetWidth < 230 && !zoom.matches('.modal:not([hidden])')) open(el, ev); });
document.addEventListener('mouseout', ev => { if (ev.target.closest?.('[data-zoom]') && zoom.matches('.float')) close(); });
document.addEventListener('click', ev => { const el = ev.target.closest?.('[data-zoom]'); if (el) open(el); else close(); });
addEventListener('scroll', () => { if (zoom.matches('.float')) close(); }, { passive: true, capture: true });
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') close();
  else if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches?.('[data-zoom]')) { ev.preventDefault(); open(ev.target); }
});

// ---------- the numbers of a run, ready to show ----------
export function read(run) {
  const r = run.result, p = r.perTurn, T = r.turns;
  return { r, p, T, by: p.commanderBy, noise: `±${(98 / Math.sqrt(r.games)).toFixed(1)} points` };
}
export const legal = `<p>Goldfish only: nobody interacts and nobody blocks. Cards that count opponents assume three of them. Unofficial Fan Content permitted under the <a href="https://company.wizards.com/en/legal/fancontentpolicy" rel="noopener">Fan Content Policy</a>. Not approved or endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. © Wizards of the Coast LLC. Card data and images from <a href="https://scryfall.com" rel="noopener">Scryfall</a>.</p>`;
