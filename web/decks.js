// The decks you keep: each one in the browser's localStorage under a key of its own, so two open tabs never write over
// each other's decks (a tab only writes the deck it has open). No looks and no page in here: web/state.js keeps the open
// deck up to date, web/app.js draws, web/backup.js writes the file outside the browser.
//
// A deck: { id, name (null: its commander's), added, changed, text, picks, answers, games, other (the Compare screen's
//   list), stale (changed since its run), count, cards: [name, how many][], leads: [{ name, image }],
//   run }
// Its run, the last one: { title, picks, cards, answers, run: { result, notFound, warnings }, stats, at, plays }; at: when
//   (null: before this was kept), plays: the version it was played with (web/plays.js; null: before this was kept).
import { PLAYS } from './plays.js';

const DECK = 'edh-goldfish:deck:v1:', GONE = 'edh-goldfish:decks-gone:v1';
export const short = name => String(name ?? '').split(' // ')[0].split(',')[0];
export const title = deck => deck.name || deck.picks.filter(Boolean).map(short).join(' & ');

// ---------- the store ----------
// A deck the browser has no room for (or no storage at all) stays in memory, so it can still be saved to a file
const memory = new Map(), parsed = new Map();
let heard = () => {};
export const onChange = f => { heard = f; };
export const unsaved = () => memory.size > 0;
export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const keys = () => { try { return Array.from({ length: localStorage.length }, (_, k) => localStorage.key(k)).filter(k => k?.startsWith(DECK)); } catch { return []; } };
export const deckOf = key => (key?.startsWith(DECK) ? key.slice(DECK.length) : null);
export function get(id) {
  if (memory.has(id)) return memory.get(id);
  const raw = read(DECK + id);
  if (!raw) return null;
  if (parsed.get(id)?.raw !== raw) { let deck = null; try { deck = JSON.parse(raw); } catch {} parsed.set(id, { raw, deck }); }
  return parsed.get(id).deck;
}
// in the order they were added
export const list = () => [...new Set([...keys().map(deckOf), ...memory.keys()])].map(get).filter(Boolean).sort((a, b) => a.added - b.added || (a.id < b.id ? -1 : 1));
const content = ({ changed, ...deck }) => JSON.stringify(deck);
// false when the browser has no room for it; nothing kept before is lost then
export function put(deck, now = Date.now()) {
  const old = get(deck.id);
  if (old && !memory.has(deck.id) && content(old) === content(deck)) return true;
  const next = { ...deck, changed: now };
  let ok = true;
  try { localStorage.setItem(DECK + deck.id, JSON.stringify(next)); memory.delete(deck.id); } catch { ok = false; memory.set(deck.id, structuredClone(next)); }
  heard();
  return ok;
}
// deleted decks are remembered by id, so the backup in a folder doesn't bring them back
const gone = () => { try { return JSON.parse(read(GONE)) ?? {}; } catch { return {}; } };
const setGone = g => { try { localStorage.setItem(GONE, JSON.stringify(Object.fromEntries(Object.entries(g).sort((a, b) => b[1] - a[1]).slice(0, 300)))); } catch {} };
export function remove(id) {
  const deck = get(id);
  if (!deck) return null;
  setGone({ ...gone(), [id]: Date.now() });
  try { localStorage.removeItem(DECK + id); } catch {}
  memory.delete(id);
  // room came free: what waited in memory goes in
  for (const d of [...memory.values()]) put(d, d.changed);
  heard();
  return deck;
}
export function bringBack(deck) {
  const { [deck.id]: _, ...rest } = gone();
  setGone(rest);
  return put(deck, deck.changed);
}
// a second deck with the same commander gets a number: "Name 2" (null: the commander's name is still free)
export function freeName(name) {
  const taken = new Set(list().map(title));
  if (!taken.has(name)) return null;
  let k = 2;
  while (taken.has(`${name} ${k}`)) k++;
  return `${name} ${k}`;
}

// ---------- one deck or another ----------
// A list is a version of a deck when at most this many cards differ; more, and it is another deck (a quarter of the 99:
// an upgrade pass stays well under it, a different deck far over it)
export const OTHER_DECK = 25;
// a list with this many cards is a whole deck and is kept by itself; a shorter one (you are still typing) once it is played
export const WHOLE = 95;
export const counts = cards => { const m = {}; for (const c of cards ?? []) m[c.name] = (m[c.name] ?? 0) + (c.qty ?? 1); return Object.entries(m); };
// base, now: [name, how many][]. Taking cards out alone never makes another deck, unless hardly anything is left
export function another(base, now) {
  const had = new Map(base), sum = list => list.reduce((n, [, q]) => n + q, 0);
  const shared = now.reduce((n, [name, q]) => n + Math.min(q, had.get(name) ?? 0), 0);
  return sum(now) - shared > OTHER_DECK || shared < sum(base) / 2;
}

// ---------- a run, as it is kept ----------
const RESULT = ['games', 'turns', 'checkTurn', 'identity', 'perTurn', 'start'];
export const keptRun = ({ title, picks, cards, answers, run, stats }, at, plays) => structuredClone({
  title, picks, cards, answers, run: { result: Object.fromEntries(RESULT.map(k => [k, run.result[k]])), notFound: run.notFound ?? [], warnings: run.warnings ?? [] }, stats, at, plays });
// its numbers can stand next to other decks': played, with a version that plays the same
export const comparable = deck => !!deck.run && deck.run.plays === PLAYS;
export const older = deck => !!deck.run && deck.run.plays !== PLAYS;
const day = d => new Date(d).toDateString();
export function when(at, now = Date.now()) {
  if (!at) return 'earlier';
  if (day(at) === day(now)) return 'today';
  if (day(at) === day(now - 864e5)) return 'yesterday';
  const d = new Date(at), year = d.getFullYear() !== new Date(now).getFullYear();
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(year && { year: 'numeric' }) });
}

// ---------- from the version that held one deck ----------
// setup: what was being set up; mine: the last deck played (both may be missing). They become one deck, or two when they
// are different decks. → { id, ok }: the deck that is open (null: what is set up isn't kept as a deck yet), all kept
export function migrate(setup, mine) {
  const run = mine?.run?.result && mine.stats?.inHand ? keptRun(mine, null, null) : null;
  const ready = d => !!d?.text?.trim() && !!d.answers && d.picks?.filter(Boolean).length > 0;
  const deck = (d, more) => ({ id: newId(), name: null, added: Date.now(), text: d.text, picks: d.picks.filter(Boolean), answers: d.answers, games: d.games ?? 1000, other: d.other?.text ?? '', stale: false,
    count: (d.cards ?? []).reduce((n, c) => n + (c.qty ?? 1), 0), cards: counts(d.cards), leads: leads(d.picks, d.cards), run: null, ...more });
  const same = ready(mine) && ready(setup) && !another(counts(mine.cards), counts(setup.cards));
  const played = ready(mine) && !same ? deck(mine, { run }) : null;
  const open = ready(setup) ? deck(setup, { run: same ? run : null, stale: !!setup.stale, added: Date.now() + 1 }) : null;
  let ok = true;
  const ids = [played, open].filter(Boolean).map(d => {
    // an old page still open in another tab writes the old way again: the deck is here already
    const twin = list().find(x => x.text === d.text && JSON.stringify(x.picks) === JSON.stringify(d.picks));
    if (twin) { if (d.run && !twin.run) put({ ...twin, run: d.run }); return twin.id; }
    d.name = freeName(title(d));
    ok = put(d) && ok;
    return d.id;
  });
  return { id: ids.at(-1) ?? null, ok };
}
export const leads = (picks, cards) => (picks ?? []).filter(Boolean).map(name => ({ name, image: cards?.find(c => c.name === name)?.image ?? null }));

// ---------- the backup file ----------
const FORMAT = 'edh-goldfish-decks', VERSION = 1;
export const fileText = (now = new Date()) => `${JSON.stringify({ format: FORMAT, version: VERSION, exportedAt: now.toISOString(), decks: list() })}\n`;

// What comes from a file is checked piece by piece: it ends up in the page, and it may be cut off, edited or not ours
const plain = x => x && typeof x === 'object' && !Array.isArray(x);
const texts = (x, most) => (Array.isArray(x) && x.length <= most && x.every(s => typeof s === 'string') ? x : null);
const numbers = x => x === null || typeof x === 'number' || typeof x === 'boolean' || (typeof x === 'object' && Object.values(x).every(numbers));
const noMarkup = x => (typeof x === 'string' ? !/[<>]/.test(x) : x === null || typeof x !== 'object' || Object.values(x).every(noMarkup));
// a card's image as web/card-data.js writes it: Scryfall's image key, or whole addresses on its image server
const IMAGE_KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jpg(\?\d+)?$/, IMAGE_URL = /^https:\/\/cards\.scryfall\.io\/[\w/.-]+(\?\d+)?$/;
export const image = i => {
  if (!plain(i)) return null;
  const url = u => u == null || (typeof u === 'string' && IMAGE_URL.test(u));
  if (i.imgUrls) return Array.isArray(i.imgUrls) && i.imgUrls.length && i.imgUrls.every(f => plain(f) && url(f.normal) && url(f.small)) ? { imgUrls: i.imgUrls.map(f => ({ normal: f.normal, small: f.small })) } : null;
  return typeof i.img === 'string' && IMAGE_KEY.test(i.img) ? { img: i.img, imgBack: i.imgBack === true || undefined } : null;
};
const KINDS = ['Land', 'Creature', 'Planeswalker', 'Artifact', 'Enchantment', 'Instant', 'Sorcery', 'Battle', 'Other'];
const card = c => (plain(c) && typeof c.name === 'string' ? { name: c.name, qty: +c.qty || 1, kind: KINDS.includes(c.kind) ? c.kind : 'Other', mv: +c.mv || 0, colors: texts(c.colors, 5) ?? [], image: image(c.image) } : null);
function readAnswers(a) {
  if (!plain(a) || !noMarkup(a)) return null;
  const g = a.manaGoal;
  // read as it was written: a deck that didn't change must come back the same (merge below)
  return !g ? { ...a } : { ...a, manaGoal: Number.isInteger(g.mana) && Number.isInteger(g.turn) ? { mana: g.mana, turn: g.turn } : null };
}
function readRun(r) {
  const result = r?.run?.result, s = r?.stats, perTurn = result?.perTurn, T = result?.turns;
  const row = (x, n = T) => Array.isArray(x) && x.length === n && numbers(x);
  const ok = plain(s) && plain(perTurn) && plain(result.start) && Number.isInteger(T) && T >= 1 && T <= 12 && Number.isInteger(result.games) && result.games > 0
    && ['manaAt', 'allColorsAt', 'extraDrawsAt', 'creaturesAt', 'damageAt', 'tokensMadeAt', 'commanderBy'].every(k => row(perTurn[k])) && row(result.start.mulligans, 4) && numbers(result.start)
    && ['mana', 'draws', 'creatures', 'damage', 'drewExtra', 'landDrops', 'could'].every(k => row(s[k])) && row(s.manaAtLeast, 12) && ['used', 'inHand', 'canPay'].every(k => plain(s[k])) && numbers(s)
    && numbers(result.checkTurn) && texts(result.identity, 5) && texts(r.picks, 2)?.length && Array.isArray(r.cards);
  if (!ok) return null;
  const cards = r.cards.map(card);
  if (cards.some(c => !c) || cards.some(c => c.kind !== 'Land' && !['used', 'inHand', 'canPay'].every(k => row(s[k][c.name])))) return null;
  return keptRun({ title: String(r.title ?? ''), picks: r.picks, cards, answers: readAnswers(r.answers) ?? {}, run: { result, notFound: texts(r.run.notFound, 1000) ?? [], warnings: [] }, stats: s }, Number.isFinite(r.at) ? r.at : null, typeof r.plays === 'string' ? r.plays : null);
}
function readDeck(d) {
  if (!plain(d) || typeof d.text !== 'string' || !d.text.trim() || d.text.length > 200000 || !texts(d.picks, 2)?.length) return null;
  const run = readRun(d.run), cards = Array.isArray(d.cards) && d.cards.every(c => Array.isArray(c) && typeof c[0] === 'string' && Number.isInteger(c[1])) ? d.cards : counts(run?.cards);
  const answers = readAnswers(d.answers), time = x => (Number.isFinite(x) ? x : Date.now());
  if (!answers) return null;
  return { id: typeof d.id === 'string' && /^[\w-]{1,80}$/.test(d.id) ? d.id : `file-${hash(d.text)}`, name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 40) : null, added: time(d.added), changed: time(d.changed),
    text: d.text, picks: d.picks, answers, games: [200, 1000, 5000].includes(d.games) ? d.games : 1000, other: typeof d.other === 'string' ? d.other : '', stale: !!d.stale, count: Number.isInteger(d.count) ? d.count : 0, cards,
    leads: (Array.isArray(d.leads) ? d.leads : []).slice(0, 2).filter(l => typeof l?.name === 'string').map(l => ({ name: l.name, image: image(l.image) })), run };
}
export const hash = s => { let a = 5381, b = 52711; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a, 33) ^ c; b = Math.imul(b, 31) + c | 0; } return (a >>> 0).toString(36) + (b >>> 0).toString(36); };
// a file's text → { decks, bad (how many couldn't be read) } or { error }
export function readFile(text) {
  let file = null;
  try { file = JSON.parse(text); } catch {}
  if (file?.format !== FORMAT || !Array.isArray(file.decks)) return { error: 'That file is not a backup of these decks.' };
  if (!(file.version <= VERSION)) return { error: 'That backup was made by a newer version of the app. Reload the page first.' };
  const decks = file.decks.map(readDeck);
  return { decks: decks.filter(Boolean), bad: decks.filter(d => !d).length };
}
const what = d => JSON.stringify([d.text, d.picks, d.answers]);
// The decks of a file join the ones here; nothing here is written over. A deck that is here in another version comes in
// beside it, as "Name (backup)". own: the file is this browser's own backup in a folder: a deck deleted here stays
// deleted, and an older version of a deck here is just the backup of before. → { added, both, here, full }
export function merge(decks, { own = false } = {}) {
  const out = { added: 0, both: 0, here: 0, full: false }, deleted = gone();
  const add = (d, key) => { if (!bringBack(d)) out.full = true; out[key]++; };
  for (const d of decks) {
    const mine = get(d.id);
    if (!mine) { if (own && deleted[d.id]) continue; add({ ...d, name: freeName(title(d)) ?? d.name }, 'added'); continue; }
    if (what(mine) === what(d) || (own && d.changed <= mine.changed)) { if (!mine.run && d.run && what(mine) === what(d)) put({ ...mine, run: d.run, stale: d.stale }); out.here++; continue; }
    const id = `${d.id.slice(0, 60)}-${hash(what(d))}`;
    if (get(id) || (own && deleted[id])) { out.here++; continue; }
    const name = `${title(d)} (backup)`;
    add({ ...d, id, name: freeName(name) ?? name }, 'both');
  }
  return out;
}
