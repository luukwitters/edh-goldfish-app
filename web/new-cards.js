// Cards newer than the app's card data (a set or a Secret Lair drop released after the last build): when a list names
// a card the card data doesn't know, the page's worker asks Scryfall for it (POST /cards/collection, which browsers may
// call), shapes it as the card data would (web/card-data.js), adds it to the index and keeps it, so it works offline
// afterwards and is asked for once. A card the card data knows always wins over a kept one.
//
// A name Scryfall's collection doesn't know may be a flavor name: the name a printing shows instead of the card's own,
// as crossover reprints do ("Loki's Double" is Spark Double). The card data has the flavor names of its day; for newer
// printings the names /cards/collection didn't find are searched as exact names (GET /cards/search, !"name", which
// matches flavor names too), and a flavor name found becomes another name for its card (fetched too when the card data
// doesn't have it), kept like the fetched cards. A flavor name that is also a card's own name is never one.
//
// Scryfall's rules (scryfall.com/docs/api): at most 75 names a request and 2 requests a second on this endpoint; after a
// 429 (too many requests) it limits access for 30 seconds, so nothing is asked in that time. The browser's own
// User-Agent goes along; the request holds card names only.
//
// newCards({ fetch, store, now, sleep }): store keeps the fetched cards between visits ({ get(), put(cards) }, or
// null); now and sleep are the clock (the tests pass their own). Its fill(text, index, current) asks for the list's
// unknown names and resolves to the number of cards it added; current() false (a newer list came) stops it before the
// next request.
import { parseDeckText, frontFace } from '../src/deck-input.js';
import { findCard, addCards } from './goldfish.js';
import { appCard } from './card-data.js';

export const COLLECTION = 'https://api.scryfall.com/cards/collection';
export const SEARCH = 'https://api.scryfall.com/cards/search';
const BATCH = 75, SEARCH_BATCH = 20, GAP = 500, PAUSE = 30000;
// the name a printing shows instead of the card's own (as web/build-cards.js reads it), or null
const shownName = p => p.flavor_name ?? (p.card_faces?.some(f => f.flavor_name) ? p.card_faces.map(f => f.flavor_name ?? f.name).join(' // ') : null);

export function newCards({ fetch, store = null, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const asked = new Set();          // lower-case names Scryfall answered this visit, found or not
  let kept = null, aliases = null, last = -Infinity, pausedUntil = -Infinity, queue = Promise.resolve();

  // the kept cards and flavor names into the index, once; what the card data has since is dropped from the store
  // (stored: { cards, aliases: { flavor name: card name } }; an older store held the cards alone)
  async function load(index) {
    if (kept) return;
    let stored = {};
    try { stored = (await store?.get()) ?? {}; } catch {}
    const cards = Array.isArray(stored) ? stored : stored.cards ?? [], names = Array.isArray(stored) ? {} : stored.aliases ?? {};
    kept = cards.filter(c => !index.has(c.name.toLowerCase()));
    addCards(index, kept);
    aliases = Object.fromEntries(Object.entries(names).filter(([k, name]) => !index.has(k) && index.has(name.toLowerCase())));
    for (const [k, name] of Object.entries(aliases)) index.set(k, index.get(name.toLowerCase()));
    if (kept.length !== cards.length || Object.keys(aliases).length !== Object.keys(names).length || Array.isArray(stored)) save();
  }
  const save = () => Promise.resolve(store?.put({ cards: kept, aliases })).catch(() => {});
  const take = (cards, index) => { const fresh = cards.map(appCard).filter(c => c && !index.has(c.name.toLowerCase())); addCards(index, fresh); kept.push(...fresh); return fresh.length; };

  // one request, the rate limit kept; the answer's JSON, { notFound: true } for a search that found nothing, or false
  // when Scryfall can't be asked now (offline, limited, an error): those names are asked again later
  async function request(url, init) {
    if (now() < pausedUntil) return false;
    const wait = last + GAP - now();
    if (wait > 0) await sleep(wait);
    last = now();
    let res;
    try { res = await fetch(url, init); } catch { return false; }
    if (res.status === 404 && url.startsWith(SEARCH)) return { notFound: true };
    if (!res.ok) { if (res.status === 429 || res.status >= 500) pausedUntil = now() + PAUSE; return false; }
    try { return await res.json(); } catch { return false; }
  }
  // the names by their own card name: { added, missing } (missing: the names Scryfall didn't find), or false
  async function byName(names, index) {
    const data = await request(COLLECTION, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ identifiers: names.map(name => ({ name })) }) });
    if (!data) return false;
    const missing = new Set((data.not_found ?? []).map(i => i.name?.toLowerCase()));
    for (const n of names) if (!missing.has(n.toLowerCase())) asked.add(n.toLowerCase());
    return { added: take(data.data ?? [], index), missing: names.filter(n => missing.has(n.toLowerCase())) };
  }
  // the names as exact names, flavor names included (every printing, every page): the cards added, or false
  async function byFlavor(names, index) {
    const want = new Set(names.map(n => n.toLowerCase()));
    const q = names.map(n => `!"${n.replace(/"/g, '')}"`).join(' or ');
    let url = `${SEARCH}?q=${encodeURIComponent(q)}&unique=prints&include_extras=true`, added = 0;
    for (let page = 0; url && page < 5; page++) {
      const data = await request(url, { headers: { Accept: 'application/json' } });
      if (!data) return false;
      if (data.notFound) break;
      added += take(data.data ?? [], index);
      for (const p of data.data ?? []) {
        const shown = shownName(p), card = index.get(p.name.toLowerCase());
        if (!shown || !card) continue;
        for (const k of [shown, shown.split(' // ')[0]].map(n => n.toLowerCase())) if (want.has(k) && !index.has(k)) { index.set(k, card); aliases[k] = p.name; added++; }
      }
      url = data.has_more ? data.next_page : null;
    }
    for (const n of names) asked.add(n.toLowerCase());
    return added;
  }

  // one fill at a time, so requests never overlap and their gap holds
  function fill(text, index, current = () => true) {
    const run = queue.then(async () => {
      await load(index);
      const { commanders, main } = parseDeckText(text);
      const names = [...new Set([...commanders, ...main].filter(e => !findCard(index, e.name)).map(e => frontFace(e.name)))]
        .filter(n => n && !asked.has(n.toLowerCase()));
      let added = 0;
      const missing = [];
      for (let i = 0; i < names.length && current(); i += BATCH) {
        const r = await byName(names.slice(i, i + BATCH), index);
        if (r === false) break;
        added += r.added;
        missing.push(...r.missing);
      }
      for (let i = 0; i < missing.length && current(); i += SEARCH_BATCH) {
        const n = await byFlavor(missing.slice(i, i + SEARCH_BATCH), index);
        if (n === false) break;
        added += n;
      }
      if (added) await save();
      return added;
    });
    queue = run.catch(() => {});
    return run;
  }
  return { fill };
}
