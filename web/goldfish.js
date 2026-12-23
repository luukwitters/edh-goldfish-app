// The goldfish run of the browser draft, as plain functions: a pasted deck list and the card data in, a plain result
// object out (no functions in it, so it can cross from the Web Worker to the page). Runs the same in Node
// (test/web-draft.js) and in a browser (web/worker.js): it imports only the game core and other plain modules.
//
// The settings are the question round's step 1 (src/proposals.js: proposed from the list, changed on the page), turned
// into a config; the archetype modules detect themselves.
// One difference from the command line: no simulated opponents' cards (it draws them from cache/opponent-pool.json).
import { parseDeckText, setCommanders, cardName, frontFace } from '../src/deck-input.js';
import { proposeAnswers, startConfig, planGoals } from '../src/proposals.js';
import { PLANS, ROLES } from '../src/deck-config.js';
import { HAND_KINDS } from '../src/engine/pilot.js';
import { layeredProfile } from '../src/profile/layers.js';
import { describe } from '../src/profile/describe.js';
import { detectArchetypes } from '../src/archetypes/index.js';
import { simulate, DEFAULTS } from '../src/engine/simulate.js';
import { atAGlance } from '../src/summary.js';
import { commanderOptions, checkChoice } from './commanders.js';
import { imageOf } from './images.js';

const now = () => (globalThis.performance ?? Date).now();
// the card data (web/data/cards.json, built by web/build-cards.js) → a lookup by name: the full name ("A // B") and the
// front face ("A") when no other card has that name or front face. A back face alone is never a key.
export function indexCards(data) {
  const index = new Map();
  for (const c of data.cards) index.set(c.name.toLowerCase(), c);
  const fronts = new Map();
  for (const c of data.cards) if (c.name.includes(' // ')) { const k = frontFace(c.name).toLowerCase(); fronts.set(k, fronts.has(k) ? null : c); }
  for (const [k, c] of fronts) if (c && !index.has(k)) index.set(k, c);
  // a printing's flavor name (data.flavorNames: lower-case flavor name → the card's own name) finds the card too
  for (const [k, name] of Object.entries(data.flavorNames ?? {})) if (!index.has(k) && index.has(name.toLowerCase())) index.set(k, index.get(name.toLowerCase()));
  return index;
}

// cards from elsewhere (fetched by the page: web/new-cards.js) into the index: by full name and front face, never over
// a card the index already has under that name
export function addCards(index, cards) {
  for (const c of cards) for (const k of new Set([c.name, frontFace(c.name)].map(n => n.toLowerCase()))) if (!index.has(k)) index.set(k, c);
}

// a name as a list writes it ("A / B", "A // B" or "A") → the card, or undefined
export const findCard = (index, name) => index.get(cardName(name).toLowerCase()) ?? index.get(frontFace(name).toLowerCase()) ?? undefined;

// the list with every name the card data knows written as the card's own name
function parseList(text, index) {
  const parsed = parseDeckText(text);
  for (const e of [...parsed.commanders, ...parsed.main]) e.name = findCard(index, e.name)?.name ?? e.name;
  return parsed;
}

// the deck list → { commanders, main } with the card data per entry ({ qty, ...card }), and what didn't fit
export function readDeck(text, index, commanderNames = []) {
  const parsed = parseList(text, index);
  if (commanderNames.length) {
    // the choice on the page wins: commanders from the list's own section that weren't chosen go back into the deck
    for (const c of parsed.commanders.filter(c => !commanderNames.some(n => n.toLowerCase() === c.name.toLowerCase()))) parsed.main.push(c);
    parsed.commanders = parsed.commanders.filter(c => commanderNames.some(n => n.toLowerCase() === c.name.toLowerCase()));
    setCommanders(parsed, commanderNames.filter(n => !parsed.commanders.some(c => c.name.toLowerCase() === n.toLowerCase())));
  }
  const notFound = [], warnings = [];
  const enrich = e => {
    const card = findCard(index, e.name);
    if (!card) { notFound.push(e.name); return null; }
    if (card.banned) warnings.push(`${card.name} is banned in Commander (played anyway).`);
    return { qty: e.qty, ...card };
  };
  const deck = { commanders: parsed.commanders.map(enrich).filter(Boolean), main: parsed.main.map(enrich).filter(Boolean) };
  const total = [...parsed.commanders, ...parsed.main].reduce((s, e) => s + e.qty, 0);
  if (total !== 100) warnings.push(`The list has ${total} cards instead of 100.`);
  // the commander is required and must be legal for the list (web/commanders.js)
  const choice = checkChoice([...deck.commanders, ...deck.main], deck.commanders.map(c => c.name));
  return { deck, notFound, warnings, choice };
}

export const identityOf = deck => [...new Set(deck.commanders.flatMap(c => c.color_identity ?? []))];

// card profiles as src/build-profiles.js makes them (automatic profile → card library → no deck overrides here)
export function profileDeck(deck) {
  const identity = identityOf(deck);
  return [...deck.commanders.map(c => [c, true]), ...deck.main.map(c => [c, false])].map(([card, isCommander]) => {
    const { library, banned, img, imgBack, imgUrls, ...raw } = card;
    const p = layeredProfile(raw, { identity, isCommander, library: library ?? null });
    p.rulings = 0;
    return p;
  });
}

// what the archetype modules' detect() reads (as src/deck-context.js builds it for a deck on disk)
function contextOf(deck, profiles) {
  const oracle = Object.fromEntries([...deck.commanders, ...deck.main].map(c => {
    let t = c.oracle_text ?? (c.card_faces ?? []).map(f => f.oracle_text).join('\n');
    for (const n of [c.name, ...(c.card_faces ?? []).map(f => f.name), c.name.split(',')[0]]) if (n && n.length > 2) t = t.split(n).join('~');
    return [c.name, t.toLowerCase().replace(/\bthis (creature|artifact|enchantment|card)\b/g, '~')];
  }));
  return {
    profiles, deck, config: {}, oracle, commander: profiles.find(p => p.commander),
    list: arr => arr.map(p => p.name).join(', ') || '—', text: p => oracle[p.name] ?? '',
  };
}

// The settings the page offers: the question round's step-1 proposals for this deck (src/proposals.js, as
// no Commander Spellbook combos here), plus the two answers that steer the pilot
// (src/proposals.js startConfig): the commander on time when step 1 gives it a turn, else when it fits; no priority.
export function proposeSettings(deck, profiles) {
  const { answers } = proposeAnswers(contextOf(deck, profiles), []);
  return {
    // no target turn proposed: commanderPlay stays empty, so the role alone sets the commander's priority
    answers: { ...answers, answeredBy: 'settings on the page', commanderPlay: answers.start.commanderByTurn ? 'on-time' : null, priority: null },
    nonland: [...new Set(profiles.filter(p => !p.roles.includes('land') && !p.commander).map(p => p.name))].sort(),
    plans: PLANS, roles: ROLES, handKinds: Object.fromEntries(Object.entries(HAND_KINDS).map(([k, v]) => [k, v.label])),
  };
}

// the answers → the config the simulation gets (src/proposals.js); the archetype modules detect themselves
export function configFrom(answers, profiles) {
  const commander = profiles.find(p => p.commander);
  const config = startConfig(answers, commander);
  planGoals(config, answers, { commander, combos: [], profiles });
  delete config.archetypes;
  return config;
}

// what simulate() gets for this deck and these settings (answers null: the proposals)
function runSetup(deck, profiles, answers, games, seed) {
  const settings = answers ?? proposeSettings(deck, profiles).answers;
  const config = configFrom(settings, profiles);
  const found = detectArchetypes({ ...contextOf(deck, profiles), config });
  const identity = identityOf(deck);
  const options = {
    config, identity: identity.length ? identity : undefined, archetypes: found.map(a => a.module),
    // (simulate() hands a runner the archetypes by id only when it has their index; web/games.js imports it itself)
    archetypesUrl: new URL('../src/archetypes/index.js', import.meta.url).href,
    games, seed, pilotNote: 'pilot with the settings',
  };
  return { settings, config, found, options };
}

// plays the games in this thread; returns the plain result for the page. answers: the settings (null: the proposals)
export function runGoldfish(deck, profiles, { games = 500, seed = DEFAULTS.seed, onProgress = null, answers = null } = {}) {
  const s = runSetup(deck, profiles, answers, games, seed);
  const t0 = now();
  const r = simulate(profiles, { ...s.options, onProgress });
  return finish(r, s, deck, profiles, now() - t0);
}

// The same run with its games split into `parts` ranges, each played by play(task, from, to, onPlayed) → a promise of
// the game records (web/worker.js hands each range to its own Web Worker). Every game has its own random stream, so the
// result is the same for any number of parts. simulate() is asked twice through its `parallel` runner: first for the
// task (the options it settles, goals included), then, with the records from all ranges, for the statistics.
export async function runGoldfishSplit(deck, profiles, { games = 500, seed = DEFAULTS.seed, onProgress = null, answers = null, parts = 1, play }) {
  const s = runSetup(deck, profiles, answers, games, seed);
  const t0 = now();
  let task = null;
  const ASKED = {};
  try {
    simulate(profiles, { ...s.options, parallel: { from: 0, available: () => true, play: t => { task = t; throw ASKED; } } });
  } catch (e) { if (e !== ASKED) throw e; }
  const k = Math.max(1, Math.min(parts, games));
  const size = Math.ceil(games / k), played = new Array(k).fill(0);
  const ranges = Array.from({ length: k }, (_, j) => [j * size, Math.min(games, (j + 1) * size)]).filter(([a, b]) => a < b);
  const chunks = await Promise.all(ranges.map(([from, to], j) => play(task, from, to, n => {
    played[j] = n;
    onProgress?.(played.reduce((a, b) => a + b, 0), games);
  })));
  const records = chunks.flat();
  const r = simulate(profiles, { ...s.options, parallel: { from: 0, available: () => true, play: () => ({ games: records, logs: [] }) } });
  const v = finish(r, s, deck, profiles, now() - t0);
  v.parts = ranges.length;
  return v;
}

function finish(r, { settings, config, found }, deck, profiles, ms) {
  const v = view(r, profiles, found, ms);
  v.settings = settings;
  v.config = { commander: config.commander, commanderByTurn: config.commanderByTurn ?? null, priority: config.priority ?? null };
  // the image keys of the cards the page shows (web/images.js makes the URLs)
  const cards = new Map([...deck.commanders, ...deck.main].map(c => [c.name, c]));
  v.commanders = deck.commanders.map(c => c.name);
  v.images = Object.fromEntries([...v.commanders, ...v.notFull.map(p => p.name)].map(n => [n, imageOf(cards.get(n))]));
  v.parts = 1;
  return v;
}

// What the page needs to offer the commander (web/commanders.js): the options for this list, the choice its own
// Commander section makes (if any) and whether that choice is legal.
export function analyzeList(text, index) {
  const parsed = parseList(text, index);
  const entries = [...parsed.commanders, ...parsed.main];
  const cards = [], notFound = [];
  for (const e of entries) { const c = findCard(index, e.name); if (c) { if (!cards.includes(c)) cards.push(c); } else notFound.push(e.name); }
  const options = commanderOptions(cards);
  const section = parsed.commanders.map(e => e.name);
  // a Background listed first in the Commander section: the chooser leads
  if (section.length === 2 && !options.leaders.some(l => l.name === section[0])) section.reverse();
  const sectionCheck = section.length ? checkChoice(cards, section) : null;
  return {
    count: entries.reduce((s, e) => s + e.qty, 0), notFound, ...options, section, sectionCheck,
    images: Object.fromEntries(cards.filter(c => options.leaders.some(l => l.name === c.name || l.partners.includes(c.name))).map(c => [c.name, imageOf(c)])),
  };
}

const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
const rounds = list => list.map(x => round(x));

function view(r, profiles, archetypes, ms) {
  const keyNames = new Set([r.commander, ...r.keyCards].filter(Boolean));
  const uncertain = profiles.filter(p => keyNames.has(p.name) && p.modeled !== 'full').map(p => ({ name: p.name, modeled: p.modeled }));
  const glance = atAGlance({ r, uncertain });
  return {
    games: r.games, turns: r.options.turns, seed: r.options.seed, checkTurn: r.options.checkTurn, opponents: r.options.opponents,
    commander: r.commander, identity: ['W', 'U', 'B', 'R', 'G'].filter(c => r.identity.includes(c)), keyCards: r.keyCards,
    goalsFrom: 'from the settings', archetypes: archetypes.map(a => a.module.name),
    glance,
    perTurn: {
      manaAt: rounds(r.manaAt), landsAt: rounds(r.landsAt), creaturesAt: rounds(r.creaturesAt), tokensMadeAt: rounds(r.tokensMadeAt),
      extraDrawsAt: rounds(r.extraDrawsAt), allColorsAt: rounds(r.allColorsAt), commanderBy: rounds(r.commanderBy),
      damageAt: rounds(r.damageAt), wonBy: rounds(r.wonBy), mvCastAt: rounds(r.mvCastAt),
    },
    extraRows: (r.extraRows ?? []).map(row => ({ label: row.label, values: rounds(row.values) })),
    goals: r.goals.map(g => ({ name: g.name, byTurn: g.byTurn, condition: g.condition, byTurnShare: rounds(g.byTurnShare), missing: g.missing.slice(0, 2) })),
    start: { mulligans: rounds(r.mulligans), rampByT2: r.rampByT2, rampCreatureByT2: r.rampCreatureByT2, rampOtherByT2: r.rampOtherByT2, mana8: r.mana8, screw: r.screw, flood: r.flood },
    notFull: profiles.filter(p => p.modeled !== 'full').map(p => ({ name: p.name, modeled: p.modeled, does: describe(p), notes: p.notes })),
    cards: { total: profiles.reduce((s, p) => s + p.qty, 0), full: profiles.filter(p => p.modeled === 'full').length, partial: profiles.filter(p => p.modeled === 'partial').length, none: profiles.filter(p => p.modeled === 'none').length },
    ms: { games: round(ms, 1), perGame: round(ms / r.games, 3) },
  };
}
