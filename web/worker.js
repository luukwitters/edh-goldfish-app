// The Web Worker that holds the card data and runs the games, so the page stays responsive. It splits a run's games
// over game workers (web/game-worker.js, one range each) and puts the statistics together; the result is the same with
// any number of workers. The card data is loaded once, on the first message. A name the card data doesn't know (a card
// released after the last build) is asked of Scryfall first (web/new-cards.js), and kept.
//
// in:  { type: 'analyze', id, text, which? }             the commander options for a pasted list, and its cards
//                                                        (which: 'b' for the Compare screen's second list, echoed)
//      { type: 'propose', id, text, commanders }         the settings proposed for that list and commander
//      { type: 'run', text, commanders: [names], games, seed, answers, workers? }
//      { type: 'compare', a: { text, commanders, answers }, b: { … }, games, seed, workers? }   two lists, same seed
// out: { type: 'analyze', id, which, analysis, cards } · { type: 'propose', id, proposal } · { type: 'progress', done, total }
//      · { type: 'run', result, notFound, warnings, stats, timing } · { type: 'error', of, which, message } (of: the message that failed)
//      · { type: 'compare', compared, a: { result, notFound, warnings, stats }, b: { cards, result }, timing }
import { indexCards, readDeck, profileDeck, runGoldfishSplit, analyzeList, proposeSettings } from './goldfish.js';
import { playRange } from './games.js';
import { deckCards } from './deck-cards.js';
import { gameStats, compareStats } from './stats.js';
import { newCards } from './new-cards.js';

let loading = null;
const load = () => loading ??= fetch(new URL('./data/cards.json', import.meta.url)).then(r => {
  if (!r.ok) throw new Error(`No card data (web/data/cards.json: ${r.status}). Build it with: node web/build-cards.js`);
  return r.json();
}).then(indexCards);

// the fetched cards are kept in the browser's Cache Storage (web/sw.js leaves this cache alone)
const NEW_CARDS = 'edh-goldfish-new-cards';
const KEY = new URL('./data/new-cards.json', import.meta.url).href;
const kept = typeof caches === 'undefined' ? null : {
  get: async () => (await (await caches.open(NEW_CARDS)).match(KEY))?.json() ?? [],
  put: async cards => (await caches.open(NEW_CARDS)).put(KEY, new Response(JSON.stringify(cards), { headers: { 'Content-Type': 'application/json' } })),
};
const fresh = newCards({ fetch: (...a) => fetch(...a), store: kept });
let latest = 0;      // the newest list read: an older one stops asking Scryfall

// The game workers: a heavy deck takes ~14 ms a game in one thread, so a run's games are split over several workers,
// one range each. As many as the cores minus one (the page's), at most 6; the page can ask for a number (?workers=N).
// Without nested workers (an older browser, or one that can't load them) every game is played here.
const MAX_WORKERS = 6;
const pool = [];
let nested = typeof Worker !== 'undefined';
function gameWorkers(asked) {
  const cores = self.navigator?.hardwareConcurrency ?? 2;
  const n = nested ? Math.max(1, Math.min(MAX_WORKERS, asked >= 1 ? asked : cores - 1)) : 1;
  if (n === 1) return 1;
  try {
    while (pool.length < n) pool.push(new Worker(new URL('./game-worker.js', import.meta.url), { type: 'module' }));
  } catch {
    nested = false;
    return 1;
  }
  return n;
}
let next = 0;
// one range of games in the next game worker (one range per worker per run)
const playIn = (task, from, to, onPlayed) => new Promise((resolve, reject) => {
  const here = () => { try { resolve(playRange(task, from, to, onPlayed)); } catch (e) { reject(e); } };
  if (!nested) return here();
  const w = pool[next++ % pool.length];
  w.onmessage = ({ data }) => (data.type === 'played' ? onPlayed(data.n) : data.type === 'games' ? resolve(data.games) : reject(new Error(data.message)));
  // it didn't load: play its games here (the same games), and every later run too
  w.onerror = () => { nested = false; pool.length = 0; w.terminate(); here(); };
  w.postMessage({ task, from, to });
});

// One deck's games: its result, the statistics the questions read, and the separate games in the order they were
// played (game k is game k for any number of workers, so two decks on the same seed can be compared game by game).
// progress(done, total) counts this deck's games.
async function playDeck(index, { text, commanders, answers }, { games, seed, workers }, progress) {
  const { deck, notFound, warnings, choice } = readDeck(text, index, commanders);
  if (!choice.ok) throw new Error(choice.why);
  let t = performance.now();
  const profiles = profileDeck(deck);
  const profileMs = performance.now() - t;
  const options = { games, seed, answers, onProgress: progress };
  const n = gameWorkers(workers);
  next = 0;
  // the separate games are kept too: the questions need shares per game ("5 mana on turn 4"), not only averages
  const ranges = new Map(), keep = from => played => { ranges.set(from, played); return played; };
  const play = n > 1 ? (task, from, ...a) => playIn(task, from, ...a).then(keep(from)) : async (task, from, to, onPlayed) => keep(from)(playRange(task, from, to, onPlayed));
  t = performance.now();
  const result = await runGoldfishSplit(deck, profiles, { ...options, parts: n, play });
  const totalMs = performance.now() - t;
  const records = [...ranges].sort(([x], [y]) => x - y).flatMap(([, g]) => g);
  const lead = deck.commanders[0], cards = deckCards(deck);
  const stats = gameStats(records, { T: result.turns, commander: { name: lead.name, mv: lead.cmc }, identity: result.identity, cards: cards.filter(c => c.kind !== 'Land') });
  return { result, notFound, warnings, stats, records, cards, timing: { profileMs, totalMs, workers: result.parts }, lead: { mv: lead.cmc } };
}

self.onmessage = async ({ data }) => {
  const { id, type, text, commanders } = data;
  try {
    if (type === 'analyze' && !data.which) latest = id;
    const index = await load();
    if (type === 'compare') for (const x of [data.a, data.b]) await fresh.fill(x.text, index);
    else await fresh.fill(text, index, type === 'analyze' && !data.which ? () => id === latest : undefined);
    if (type === 'analyze') {
      const { deck } = readDeck(text, index);
      postMessage({ id, type, which: data.which ?? null, analysis: analyzeList(text, index), cards: deckCards(deck) });
    } else if (type === 'propose') {
      const { deck, choice } = readDeck(text, index, commanders);
      if (choice.ok) postMessage({ id, type, proposal: proposeSettings(deck, profileDeck(deck)) });
    } else if (type === 'run') {
      const { result, notFound, warnings, stats, timing } = await playDeck(index, data, data, (done, total) => postMessage({ id, type: 'progress', done, total }));
      postMessage({ id, type, result, notFound, warnings, stats, timing });
    } else if (type === 'compare') {
      // two lists on the same seed with the same settings, A first; progress counts the games of both
      const both = 2 * data.games, step = from => done => postMessage({ id, type: 'progress', done: from + done, total: both });
      const a = await playDeck(index, data.a, data, step(0)), b = await playDeck(index, data.b, data, step(data.games));
      const deck = x => ({ T: x.result.turns, commander: x.lead, identity: x.result.identity });
      const compared = compareStats(a.records, b.records, deck(a), deck(b));
      const timing = { profileMs: a.timing.profileMs + b.timing.profileMs, totalMs: a.timing.totalMs + b.timing.totalMs, workers: b.timing.workers };
      postMessage({ id, type, compared, a: { result: a.result, notFound: a.notFound, warnings: a.warnings, stats: a.stats }, b: { cards: b.cards, result: b.result }, timing });
    }
  } catch (e) {
    postMessage({ id, type: 'error', of: type, which: data.which ?? null, message: e.message });
  }
};
