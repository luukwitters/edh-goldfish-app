// You goldfish for a reason, so the app is a set of questions and each gets its own answer (docs/design.md). This file
// turns a run into those answers; web/app.js decides how they appear.
import * as g from './state.js';
import * as decks from './decks.js';
import { PLAYS } from './plays.js';
const { app, esc, pct, one, short } = g;

export const QUESTIONS = [
  { id: 'mana', ask: 'How much mana will I have?', tab: 'Mana' },
  { id: 'draw', ask: 'How many extra cards do I draw?', tab: 'Card draw' },
  { id: 'cast', ask: 'When can I cast this card?', tab: 'Casting' },
  { id: 'hand', ask: 'How often can I keep my hand?', tab: 'Opening hand' },
  { id: 'board', ask: 'How fast does my board grow?', tab: 'Board' },
];
// deck: the one picked on My decks; side: the decks shown side by side (null: the first ones)
export const at = { q: null, turn: 4, n: 5, card: null, metric: 'creatures', deck: null, side: null };
// The deck the answers are about: the open deck's last run (d), kept with the deck (web/decks.js). It stays as it was
// played while you change the list or the settings in app, which is what the next run plays. A first visit has none:
// the app starts empty (no example decks, docs/design.md) and opens on the deck list.
const MINE = 'edh-goldfish:mine:v1', SETUP_KEPT = 'edh-goldfish:setup:v1';      // MINE: from when the app held one deck
let v = null, d = null, redraw = () => {};
export const shown = () => d;
function show(deck) {
  d = deck;
  g.remember(d.cards);
  v = g.read(d.run);
  at.card = d.picks[0];
  at.turn = Math.min(at.turn, v.T);
  // a ramp goal (N mana by turn T) is where the Mana answer opens
  const goal = goalOf();
  if (goal) { at.n = goal.mana; at.turn = goal.turn; }
}
// the ramp goal of the run shown, within the turns it played
const goalOf = () => { const m = d?.answers?.manaGoal, goal = m && { ...m, turn: Math.min(g.MAX_TURNS, m.turn) }; return goal && v && goal.turn <= v.T ? goal : null; };
// another deck is open: its run, or none yet
g.onOpen(deck => { at.deck = null; if (deck?.run) show(deck.run); else d = v = null; });
// a run is kept with its deck and shown
export function played({ result, notFound, warnings, stats }) {
  const deck = g.keepDeck(false);
  const run = decks.keptRun({ title: app.picks.filter(Boolean).map(short).join(' & '), picks: app.picks, cards: app.cards, answers: app.answers, run: { result, notFound, warnings }, stats }, Date.now(), PLAYS);
  if (deck) { decks.put({ ...deck, run }); g.save(); }
  show(run);
}
// the screens that set up the next run (deck list, commander, goldfish), the app's own settings, and the run
export const SETUP = ['list', 'commander', 'goldfish', 'settings', 'running'];
// the address holds the screen (#mana): a new screen is a step in the browser's history, so Back works; the running
// screen is never one to go back to
const place = () => `#${at.q ?? 'home'}`;
const keep = () => { if (location.hash === place()) return; if (at.q === 'running' || location.hash.startsWith('#running')) history.replaceState(null, '', place()); else history.pushState(null, '', place()); };
// with no deck list in, only your decks, the deck list and the settings can be opened (the menu shows the rest dimmed)
export const locked = q => !app.text?.trim() && !['list', 'settings', 'decks', 'side'].includes(q);
const screen = q => { const s = QUESTIONS.some(x => x.id === q) || SETUP.slice(0, 4).includes(q) || ['compare', 'decks', 'side'].includes(q) ? q : q === 'versus' ? (c ? q : 'compare') : d ? null : 'list'; return locked(s) ? 'list' : s; };
addEventListener('popstate', () => {
  if (at.q === 'running') return keep();
  at.q = screen(location.hash.slice(1).split('/')[0]);
  if (location.hash !== place()) history.replaceState(null, '', place());
  redraw('question');
});
// The first screen: the one in the address, else your deck at a glance, else (a first visit) the deck list; what you
// were setting up last time comes back with it
export function begin(draw) {
  try { c = JSON.parse(localStorage.getItem(COMPARED)); } catch {}
  d = v = null;
  const moved = moveIn(), kept = g.restore();
  if (moved) app.id = moved;
  const deck = kept && app.id && decks.get(app.id);
  if (deck) { app.base ??= { id: deck.id, cards: deck.cards }; if (deck.run) show(deck.run); g.identify(); }
  else { app.id = null; const last = !kept && decks.list().sort((a, b) => b.changed - a.changed)[0]; if (last) g.openDeck(last.id, false); }
  g.save();
  at.q = screen(location.hash.slice(1).split('/')[0]);
  history.replaceState(null, '', place());
  redraw = draw;
  g.resume();
  draw('open');
}
// a visitor from when the app held one deck: that deck and its run become the first of your decks (web/decks.js)
function moveIn() {
  const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  const setup = read(SETUP_KEPT), mine = read(MINE);
  if (!mine && (!setup || 'id' in setup)) return null;
  const { id, ok } = decks.migrate(setup && !('id' in setup) ? setup : null, mine);
  if (ok) try { localStorage.removeItem(MINE); } catch {}
  return id;
}
export const run = () => v;
export const go = (q, why = 'question') => { at.q = locked(q) && q !== 'running' ? 'list' : q; keep(); scrollTo(0, 0); redraw(why); };

// ---------- the answers: { ask, big, line, cols, facts } ----------
// cols: { values, inner, format, name, innerName, full } one column per turn; facts: [value, words][]
const T = () => v.T, t = () => Math.min(at.turn, v.T), i = () => t() - 1;
export const ANSWERS = {
  mana() {
    const values = d.stats.manaAtLeast[at.n - 1], [lo, , hi] = d.stats.mana[i()];
    const goal = goalOf(), mine = goal && goal.mana === at.n && goal.turn === t();
    return { big: pct(values[i()]), line: mine ? `of games reach your goal: ${at.n} or more mana on turn ${t()}.` : `of games have ${at.n} or more mana on turn ${t()}.`,
      cols: { values, format: pct, full: 1, name: `games with ${at.n} or more mana` },
      facts: [[one(v.p.manaAt[i()]), `mana on average on turn ${t()}`], [lo === hi ? lo : `${lo} to ${hi}`, 'mana in most games (8 out of 10)'], [pct(v.p.allColorsAt[i()]), 'of games have every color']] };
  },
  draw() {
    const values = v.p.extraDrawsAt, hi = d.stats.draws[i()][2];
    return { big: one(values[i()]), line: `extra ${values[i()].toFixed(1) === '1.0' ? 'card' : 'cards'} by turn ${t()}, on top of one a turn.`,
      cols: { values, format: one, name: 'extra cards drawn, on average' },
      facts: [[pct(1 - d.stats.drewExtra[i()]), `of games have drawn nothing extra by turn ${t()}`], hi > 0 ? [hi, 'or more extra cards in the best 1 in 10 games'] : [0, 'extra cards in at least 9 out of 10 games']] };
  },
  cast() {
    const name = esc(short(at.card)), c = d.cards.find(x => x.name === at.card);
    if (at.card !== d.picks[0]) {
      // another card: whether it is in hand by then (drawn or in the opening hand) and whether the mana is there for it
      const values = d.stats.inHand[at.card], pay = d.stats.canPay[at.card];
      return { big: pct(values[i()]), line: `of games have had ${name} in hand by turn ${t()}.`,
        cols: { values, format: pct, full: 1, name: 'had it in hand' }, facts: [[pct(pay[i()]), `of games can pay for it by turn ${t()}`], [c?.mv, 'mana value']] };
    }
    const did = d.stats.used[at.card] ?? v.by, values = d.stats.could;
    return { big: pct(values[i()]), line: `of games can pay for ${name} by turn ${t()}.`,
      cols: { values, inner: did, format: pct, full: 1, name: 'can pay for it', innerName: 'has cast it' },
      facts: [[pct(did[i()]), `have cast it by then, played when it fits`], [c?.mv, 'mana value']] };
  },
  hand() {
    const s = v.r.start, m = s.mulligans, ct = v.r.checkTurn;
    const drops = d.stats.landDrops;
    return { big: pct(m[0]), line: 'of opening hands are a keep.', parts: [[m[0], 'keep seven'], [m[1], 'one mulligan'], [m[2] + m[3], 'two or more']],
      cols: drops && { values: drops, format: pct, full: 1, name: 'games with a land for every turn so far' },
      facts: [...(drops ? [[pct(drops[i()]), `have missed no land drop by turn ${t()}`]] : []), [pct(s.rampByT2), 'of games play ramp by turn 2'], [pct(s.screw), `are short on lands on turn ${ct}`], [pct(s.flood), `hold three or more lands on turn ${ct}`]], split: true };
  },
  board() {
    const dmg = at.metric === 'damage', values = dmg ? v.p.damageAt : v.p.creaturesAt, [lo, , hi] = d.stats[dmg ? 'damage' : 'creatures'][i()];
    return { big: one(values[i()]), line: dmg ? `life lost by your opponents together by turn ${t()}.` : `creatures on the battlefield on turn ${t()}.`,
      cols: { values, format: dmg && Math.max(...values) >= 10 ? g.int : one, name: dmg ? 'life lost, on average' : 'creatures, on average' },
      facts: [[lo === hi ? lo : `${lo} to ${hi}`, 'in most games (8 out of 10)'], ...(dmg ? [] : [[one(v.p.tokensMadeAt[i()]), 'tokens made so far']])] };
  },
};
export const isQuestion = () => QUESTIONS.some(q => q.id === at.q);
export const answer = () => ({ ...QUESTIONS.find(q => q.id === at.q), ...ANSWERS[at.q]() });
// the short answer on the start page: one value and a few words
export const teaser = id => {
  const p = v.p, turn = Math.min(5, T()), x = turn - 1;
  return { mana: [one(p.manaAt[x]), `mana on turn ${turn}`], draw: [one(p.extraDrawsAt.at(-1)), `extra by turn ${T()}`], cast: ['Pick', 'any card'], hand: [pct(v.r.start.mulligans[0]), 'of hands kept'],
    board: [one(p.creaturesAt[x]), `creatures on turn ${turn}`] }[id];
};

// ---------- the controls of a question ----------
export const control = () => (at.q === 'mana' ? `<div class="step" role="group" aria-label="How much mana"><button type="button" data-n="-1" aria-label="Less mana"${at.n <= 1 ? ' disabled' : ''}>−</button><b>${at.n} mana</b><button type="button" data-n="1" aria-label="More mana"${at.n >= 12 ? ' disabled' : ''}>+</button></div>`
  : at.q === 'cast' ? `<select data-card aria-label="Which card">${[...d.picks, ...d.cards.filter(c => c.kind !== 'Land' && !d.picks.includes(c.name)).map(c => c.name).sort()].map(n => `<option${n === at.card ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`
    : at.q === 'board' ? `<div class="two" role="group" aria-label="What to count">${[['creatures', 'Creatures'], ['damage', 'Life they lose']].map(([k, w]) => `<button type="button" data-metric="${k}" aria-pressed="${at.metric === k}">${w}</button>`).join('')}</div>` : '');
// the columns as buttons, one per turn: the same marks in every look, drawn by its CSS
export function columns({ values, inner, format, name, innerName, full }) {
  const max = full ?? Math.max(...values, 0.1);
  return `<div class="cols" role="group" aria-label="${esc(name)} per turn">${values.map((x, k) => `<button type="button" data-turn="${k + 1}" aria-pressed="${k === i()}" aria-label="Turn ${k + 1}: ${format(x)}${inner ? `, ${innerName} ${format(inner[k])}` : ''}" style="--h:${x / max};--k:${k}${inner ? `;--in:${x ? inner[k] / x : 0}` : ''}"><span class="val">${format(x)}</span><span class="stem">${inner ? '<i></i>' : ''}</span><span class="t">${k + 1}</span></button>`).join('')}</div>
    <p class="legend"><span class="outer">${esc(name)}</span>${inner ? `<span class="inner">${esc(innerName)}</span>` : ''}<em>Tap a turn</em></p>`;
}
// ---------- comparing: your deck (A) and a changed version of it (B), on the same seed (web/state.js compare()) ----------
// The last comparison is kept between visits; A's run is also your last run, so every other screen answers for A.
const COMPARED = 'edh-goldfish:compared:v2';
let c = null;
export const compared = () => c;
export function comparedRun(data) {
  played(data.run);
  c = { a: data.a, b: data.b, games: data.games, turns: data.compared.turns, lines: data.compared.lines };
  try { localStorage.setItem(COMPARED, JSON.stringify(c)); } catch {}
}
// A list is a version of the deck when at most this many of A's 99 cards are missing from it; more, and it is another
// deck, played on its own (web/decks.js, which keeps such a list as a deck of its own)
export const OTHER_DECK = decks.OTHER_DECK;
// what B is to A: the commander, and the cards in and out (by count). The commanders are the commander row's: a
// commander moved between the command zone and the 99, or swapped for one not in A, is not a card change
export function differ(a, b) {
  const lead = new Set([...a.picks, ...b.picks]);
  const count = (deck) => { const m = new Map(); for (const x of deck.cards ?? []) if (!lead.has(x.name)) m.set(x.name, (m.get(x.name) ?? 0) + (x.qty ?? 1)); return m; };
  const ca = count(a), cb = count(b), plus = [], minus = [];
  for (const [n, q] of cb) if (q > (ca.get(n) ?? 0)) plus.push([n, q - (ca.get(n) ?? 0)]);
  for (const [n, q] of ca) if (q > (cb.get(n) ?? 0)) minus.push([n, q - (cb.get(n) ?? 0)]);
  const sum = list => list.reduce((n, [, q]) => n + q, 0), out = sum(minus), into = sum(plus);
  return { plus, minus, into, out, moved: out + into, commander: JSON.stringify(a.picks) !== JSON.stringify(b.picks) };
}
// the headline above the changes: "B changes its commander, 3 cards in and 3 out."
export const diffLine = (a, b) => {
  const x = differ(a, b), cards = n => `${n} ${n === 1 ? 'card' : 'cards'}`;
  const parts = [x.commander && 'its commander', x.into && `${cards(x.into)} in`, x.out && `${x.into ? x.out : cards(x.out)} out`].filter(Boolean);
  return parts.length ? `B changes ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}.` : 'B is the same as A.';
};
const sameList = (x, y) => x && y && x.text === y.text && JSON.stringify(x.picks) === JSON.stringify(y.picks);
// where the Compare screen is. a, b: the two setups; why: what is missing before both can play (A not ready, B empty
// or still read, B without a commander); other: B is another deck (more than OTHER_DECK of A's 99 missing); same: B is
// A; ready: Play A and B can start; fresh: the last comparison is of these two lists with these settings
export const comparing = () => {
  const a = g.setup(), o = app.other ?? {}, b = o.analysis ? g.other() : null;
  const x = b && differ(a, b);
  const why = g.whyNot() ? 'Set up your deck first: its list, commander and how it plays.' : !app.answers ? 'Reading your deck…'
    : !o.text?.trim() ? '' : !o.analysis ? o.error || 'Reading the list…' : !b.picks.length ? 'B\'s list needs a Commander section: its commander is not in your deck.' : '';
  const other = !!x && x.out > OTHER_DECK, same = !!x && !x.moved && !x.commander;
  return { a, b, x, why, other, same, ready: !!b && !why && !other && !same,
    fresh: !!c && !!b && sameList(c.a, a) && sameList(c.b, b) && JSON.stringify(c.a.answers) === JSON.stringify(g.asPlayed(a)) && c.games === app.games };
};
// The ten lines of a scoreboard at turn t: [question, words, key, how it is written]. who: whose commander is paid for
// shares as whole percents (a change in points), averages with 1 or 2 decimals
const share = { show: x => `${Math.round(100 * x)}%`, by: (a, b) => `${Math.abs(Math.round(100 * b) - Math.round(100 * a))} pts` };
const dec = n => ({ show: x => x.toFixed(n), by: (a, b) => Math.abs(+b.toFixed(n) - +a.toFixed(n)).toFixed(n) });
const LINES = (t, who) => [
  ['mana', `mana on turn ${t}`, 'mana', dec(2)],
  ['mana', `games with ${at.n} or more mana on turn ${t}`, `atLeast${at.n}`, share],
  ['mana', `games with every color on turn ${t}`, 'colors', share],
  ['draw', `extra cards by turn ${t}`, 'draws', dec(1)],
  ['cast', `can pay for ${who} by turn ${t}`, 'pay', share],
  ['hand', 'hands kept at seven', 'keep', share],
  ['hand', 'ramp by turn 2', 'ramp', share],
  ['hand', `no missed land drop by turn ${t}`, 'drops', share],
  ['board', `creatures on turn ${t}`, 'creatures', dec(1)],
  ['board', `life your opponents lose by turn ${t}`, 'damage', dec(1)],
];
// the lines at the turn picked: { q, words, a, b, change } with change '' when the difference is within chance, or
// when it doesn't show in the numbers as they are written
export function scoreboard() {
  const t = Math.min(at.turn, c.turns), k = t - 1, L = c.lines, same = JSON.stringify(c.a.picks) === JSON.stringify(c.b.picks);
  return LINES(t, same ? short(c.b.picks[0]) : 'its commander').map(([q, words, key, f]) => {
    const { a, b, noise } = L[key][k], shown = f.show(a) !== f.show(b);
    return { q, words, a: f.show(a), b: f.show(b), change: Math.abs(b - a) > noise && shown ? `${b > a ? '▲ +' : '▼ −'}${f.by(a, b)}` : '', up: b > a };
  });
}
// ---------- side by side: the last runs of different decks ----------
// Only runs of a version that plays as this one does (web/decks.js comparable); in your decks' own order, no ranking.
export const SIDE = 4;
// → { all: every deck, can: those with numbers, on: the ones shown, last: the longest of their games in turns }
export function side() {
  const all = decks.list(), can = all.filter(decks.comparable), most = matchMedia('(max-width: 780px)').matches ? 3 : SIDE;
  const on = (at.side ? can.filter(x => at.side.includes(x.id)) : can).slice(0, most);
  return { all, can, on, most, last: Math.max(1, ...on.map(x => x.run.run.result.turns)) };
}
export function pickSide(id) {
  const now = side().on.map(x => x.id);
  at.side = now.includes(id) ? now.filter(x => x !== id) : [...now, id];
}
// { q, words, values } per line; a turn a deck didn't play is a dash. The mana with one decimal, as its own answer has it
export function sideRows({ on, last } = side()) {
  const t = Math.min(at.turn, last);
  return LINES(t, 'its commander').map(([q, words, key, f]) => ({ q, words, values: on.map(({ run: { run: { result: r }, stats: s } }) => {
    const p = r.perTurn, m = r.start, x = { mana: p.manaAt, colors: p.allColorsAt, draws: p.extraDrawsAt, pay: s.could, keep: [], ramp: [], drops: s.landDrops, creatures: p.creaturesAt, damage: p.damageAt }[key] ?? s.manaAtLeast[at.n - 1];
    const y = key === 'keep' ? m.mulligans[0] : key === 'ramp' ? m.rampByT2 : x[t - 1];
    return y == null ? '–' : key === 'mana' ? one(y) : f.show(y);
  }) }));
}
const sideNoise = () => { const least = Math.min(...side().on.map(x => x.run.run.result.games)); return `Each deck's own last run. A share can be ±${(98 / Math.sqrt(least)).toFixed(1)} points off by chance.`; };
export const facts = a => (a.facts.length ? `<ul class="facts">${a.facts.map(([x, w]) => `<li><b>${x}</b> <span>${w}</span></li>`).join('')}</ul>` : '');
export const small = () => (at.q === 'versus' && c ? `${g.int(c.games)} games played with each deck, on the same shuffles. A change is marked only when it is larger than chance.`
  : at.q === 'side' && side().on.length ? sideNoise()
  : v ? `${g.int(v.r.games)} games played. A share can be ${v.noise} off by chance.` : 'No games played yet.');

const act = (change, why) => { change(); redraw(why); };
document.addEventListener('click', ev => {
  const b = ev.target.closest?.('button');
  if (!b) return;
  const d = b.dataset;
  if (d.q) go(d.q);
  else if ('home' in d) go(null, 'home');
  else if (d.turn) { act(() => { at.turn = +d.turn; }, 'turn'); document.querySelector(`[data-turn="${d.turn}"]`)?.focus({ preventScroll: true }); }
  else if (d.n) { act(() => { at.n = Math.max(1, Math.min(12, at.n + +d.n)); }, 'turn'); document.querySelector(`[data-n="${d.n}"]`)?.focus({ preventScroll: true }); }
  else if (d.metric) act(() => { at.metric = d.metric; }, 'turn');
});
document.addEventListener('change', ev => { if ('card' in ev.target.dataset) { act(() => { at.card = ev.target.value; }, 'turn'); document.querySelector('[data-card]')?.focus(); } });
