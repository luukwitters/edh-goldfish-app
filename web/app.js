// The page: a handheld creature game's menu (docs/design.md, approved 2026-12-18). A menu with a cursor, a screen, and a
// box that says it. The questions answer the deck that was played; the setup screens (list, commander, goldfish) change
// what the next run plays; settings are the app's own. web/state.js holds the visit and talks to the engine, web/answers.js reads the runs.
import { field } from './field.js';
import * as g from './state.js';
import * as decks from './decks.js';
import * as safe from './backup.js';
import { PLAYS } from './plays.js';
import { OTHER_DECK, QUESTIONS, SETUP, at, answer, begin, columns, compared, comparedRun, comparing, control, diffLine, differ, facts, go, isQuestion, locked, pickSide, played, run, scoreboard, shown, side, sideRows, small, teaser } from './answers.js';
const { app, calm, card, esc, legal, short } = g;

// offline after the first visit, installable as an app (web/sw.js; browsers allow it on https and localhost only)
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn('No offline mode:', e.message));
const root = document.getElementById('app');
let typing = null;
// your deck at a glance comes first (2026-12-20), then the questions and Compare; below the line the setup and the settings
const MENU = [null, ...QUESTIONS.map(q => q.id), 'compare', 'decks', 'list', 'commander', 'goldfish', 'settings'];
const ABOVE = QUESTIONS.length + 2;
const TITLES = { list: 'Insert your deck', goldfish: 'How does this deck play?', compare: 'Compare two versions', side: 'My decks side by side' };
const NAMES = { list: 'Deck list', commander: 'Commander', goldfish: 'Goldfish', settings: 'Settings', compare: 'Compare', decks: 'My decks' };
const n = x => x.toLocaleString('en');
const named = picks => picks.filter(Boolean).map(short).join(' & ');

// ---------- the screen in the middle ----------
// before the first run there is nothing to answer: a short line that points to the deck list
const NONE = 'No answers yet: insert your deck, choose its commander, set how it plays under Goldfish and play some games.';
const nothing = () => `<p class="empty">${NONE}</p>`;
const glance = () => `<div class="party"><div class="lead">${card(shown().picks[0], 'normal', { lazy: false })}</div><ul>${QUESTIONS.filter(q => q.id !== 'cast').map((q, k) => { const [x, w] = teaser(q.id); return `<li class="${q.id}" style="--k:${k}"><button type="button" data-q="${q.id}"><b>${x}</b><span>${w}</span></button></li>`; }).join('')}</ul></div>`;
const result = a => (a.split ? `<div class="split"><h3>Mulligans</h3><div class="bars">${a.parts.map(([x, w]) => `<p><span>${w}</span><i style="--w:${x}"></i><b>${Math.round(100 * x)}%</b></p>`).join('')}</div><h3>Land drops</h3>${columns(a.cols)}</div>`
  : a.cols ? `${a.id === 'cast' ? `<div class="with">${card(at.card, 'normal', { lazy: false })}<div>${columns(a.cols)}</div></div>` : columns(a.cols)}`
  : a.parts ? `<div class="bars">${a.parts.map(([x, w]) => `<p><span>${w}</span><i style="--w:${x}"></i><b>${Math.round(100 * x)}%</b></p>`).join('')}</div>`
    : '');

// a link instead of a list: the app has no server, and Moxfield doesn't let other sites read its decks, so say how to copy the text
const LINK = /^\s*(https?:\/\/)?(www\.)?[\w-]+\.(com|net|org|gg|io)\/\S*\s*$/i;
const linkHelp = () => (/moxfield/i.test(app.text) ? 'That is a Moxfield link. The app can\'t open links: Moxfield doesn\'t let other sites read its decks. On the deck\'s page choose Export, then Text, and paste that here.' : 'That is a link. The app can\'t open links: paste the list itself.');
// what a read list holds: how many cards, and the names nobody knows (the first three)
const found = ({ count, notFound: x }) => `${count} cards, ${x.length ? `${x.length} not found: ${esc(x.slice(0, 3).join(', '))}${x.length > 3 ? ` and ${x.length - 3} more` : ''}` : 'all found'}`;
function listScreen() {
  const a = app.analysis, link = LINK.test(app.text);
  return `<p class="slot${a?.count ? ' on' : ''}"><i></i>${a?.count ? `Deck inserted${named(app.picks) && `: ${esc(named(app.picks))}`}` : 'No deck inserted'}</p>${link ? `<p class="link" role="status">${linkHelp()}</p>` : ''}${g.listBox(15)}<div class="under"><p class="state" role="status">${a ? found(a) : esc(app.error || app.busy || 'Paste a list. From Moxfield: Export, then Text.')}</p>
    ${app.text.trim() ? '<div class="examples"><button type="button" class="chip" data-act="clear">Clear</button></div>' : ''}</div>`;
}
function commanderScreen() {
  const a = app.analysis, l = g.leader();
  if (!a) return `<p class="empty">${esc(g.whyNot())}</p>`;
  const pick = (name, slot, on) => `<button type="button" class="pick" data-lead="${esc(name)}" data-slot="${slot}" aria-pressed="${on}">${card(name, 'normal', { zoom: false })}<span>${esc(short(name))}</span></button>`;
  const leads = [...a.leaders].sort((x, y) => (y.name === app.picks[0]) - (x.name === app.picks[0]));
  return `<div class="picks">${leads.map(x => pick(x.name, 0, x.name === app.picks[0])).join('') || '<p class="empty">No card in this list can lead it.</p>'}</div>
    ${l?.partners.length ? `<h3>${l.alone ? 'A second commander, if you like' : 'Choose a second commander'}</h3><div class="picks">${l.alone ? `<button type="button" class="pick none" data-lead="" data-slot="1" aria-pressed="${!app.picks[1]}"><span>None</span></button>` : ''}${l.partners.map(p => pick(p, 1, p === app.picks[1])).join('')}</div>` : ''}`;
}
// Goldfish: how the deck plays in a run (starts from what the list suggests, yours to change); the line on top says so
const row = (label, body, keys) => `<div class="opt${keys.some(g.isChanged) ? ' changed' : ''}"><span>${label}</span><div>${body}</div></div>`;
function goldfishScreen() {
  if (!app.answers) return `<p class="empty">${esc(g.whyNot() || 'Reading the deck…')}</p>`;
  return `<p class="intro">The goldfish plays your deck the way you set it here. It starts from what your list suggests: change what you know better, before a run or after one.</p><div class="opts"><h3>The games</h3>${row('Games to play', `<span class="seg">${g.GAMES.map(x => `<button type="button" data-games="${x}" aria-pressed="${app.games === x}">${n(x)}</button>`).join('')}</span>`, [])}${row('Turns per game', g.select('turns', 'Turns per game'), ['turns'])}
    <h3>Commander</h3>${row('Its role', g.select('role', 'The commander\'s role'), ['role'])}${row('Cast it', g.select('play', 'When the commander is cast'), ['play'])}
    <h3>Mana</h3>${row('Spend it first on', g.select('priority', 'Mana first to'), ['priority'])}${row('Ramp goal', `${g.select('goalMana', 'Ramp goal: mana')}${g.value('goalMana') ? ` by ${g.select('goalTurn', 'Ramp goal: by turn')}` : ''}`, ['goalMana', 'goalTurn'])}<p class="hint">Mana on a turn is what you can spend at its start, after its land drop. A mana rock cast on turn 2 counts from turn 3.</p>
    <h3>Opening hand</h3>${row('Keep with lands', `${g.select('minLands', 'Fewest lands')} to ${g.select('maxLands', 'Most lands')}`, ['minLands', 'maxLands'])}
    ${row('Most mulligans', g.select('maxMulligans', 'Most mulligans'), ['maxMulligans'])}${row('First mulligan', g.select('freeFirst', 'First mulligan'), ['freeFirst'])}<div class="rules">${g.rulesHtml()}</div>
    <h3>Wins with</h3><div class="seg wrap">${g.choices('winPlan')}</div></div>`;
}
// Settings: the app's own (how the deck plays is under Goldfish)
const settingsScreen = () => `<div class="opts"><h3>Screen</h3>${row('Light or dark', `<span class="seg">${[['', 'As the system'], ['light', 'Light'], ['dark', 'Dark']].map(([x, w]) => `<button type="button" data-theme="${x}" aria-pressed="${g.theme() === x}">${w}</button>`).join('')}</span>`, [])}</div>`;
// ---------- your decks: every deck is its commander's card (web/decks.js), with the backup below (web/backup.js) ----------
// At most one thing at a time in the box: a deck being renamed, a deck just deleted (to bring back), or what a file brought
let naming = false, undo = null, said = '';
const picked = () => decks.get(at.deck) ?? decks.get(app.id) ?? decks.list()[0] ?? null;
const lead = (deck, size) => { g.remember(deck.leads); return deck.picks.slice(0, 1).map(p => card(p, size, { zoom: false })).join(''); };
const state = deck => (deck.id === app.id ? 'open now' : !deck.run ? 'not played yet' : deck.stale ? 'changed since its run' : decks.older(deck) ? 'played with an older version' : `played ${decks.when(deck.run.at)}`);
const views = () => `<div class="two" role="group" aria-label="View">${[['decks', 'Decks'], ['side', 'Side by side']].map(([q, w]) => `<button type="button" data-q="${q}" aria-pressed="${at.q === q}">${w}</button>`).join('')}</div>`;
function decksScreen() {
  const now = picked();
  return `<div class="picks deckbox">${decks.list().map(x => `<button type="button" class="pick" data-deck="${esc(x.id)}" aria-pressed="${x === now}">${lead(x, 'normal')}<span>${esc(decks.title(x))}</span><small${x.id === app.id ? ' class="in"' : ''}>${state(x)}</small></button>`).join('')}<button type="button" class="pick none" data-act="newdeck"><span>+ New deck</span></button></div><div class="backup" id="backup">${backupStrip()}</div>`;
}
function backupStrip() {
  const b = safe.backup, chip = (act, words) => `<button type="button" class="chip" data-act="${act}">${words}</button>`, time = b.at && new Date(b.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const words = b.status === 'on' ? `Backup in the folder "${esc(b.folder)}"${time ? `, saved at ${time}` : ''}` : b.status === 'ask' ? `Backup in the folder "${esc(b.folder)}" is paused` : b.status === 'error' ? esc(b.why) : 'No automatic backup';
  return `<p class="slot${b.status === 'on' ? ' on' : ''}" role="status"><i></i>${words}</p>${b.status === 'ask' ? chip('allow', 'Continue') : ''}${!safe.canFollow() ? '' : b.status === 'on' || b.status === 'ask' ? chip('nofolder', 'Stop') : chip('folder', 'Pick a folder')}${decks.list().length ? chip('savefile', 'Save a file') : ''}${chip('openfile', 'Open a file')}`;
}
function sideScreen() {
  const s = side();
  if (!s.can.length) return '<p class="empty">Play a deck and its numbers stand here, next to those of your other decks.</p>';
  const full = s.on.length >= s.most;
  return `<div class="tog" role="group" aria-label="Decks to show">${s.can.map(x => { const on = s.on.includes(x); return `<button type="button" data-side="${esc(x.id)}" aria-pressed="${on}"${full && !on ? ' disabled' : ''}>${esc(decks.title(x))}</button>`; }).join('')}</div>
    ${s.on.length ? `<div class="vs sbs" style="--n:${s.on.length}"><p class="row head"><span></span>${s.on.map(x => `<span>${lead(x, 'small')}<span>${esc(decks.title(x))}</span>${x.stale ? '<small>changed since</small>' : ''}</span>`).join('')}</p>${sideRows(s).map(r => `<p class="row ${r.q}"><span>${esc(r.words)}</span>${r.values.map((x, k) => `<b><i class="vh">${esc(decks.title(s.on[k]))} </i>${x}</b>`).join('')}</p>`).join('')}</div>` : ''}`;
}
const joined = r => {
  if (r.error) return r.error;
  const n = (k, one, more) => k && `${k} ${k === 1 ? one : more}`;
  const parts = [n(r.added, 'deck added', 'decks added'), n(r.both, 'deck came in beside your own version', 'decks came in beside your own versions'), n(r.here, 'deck was already here', 'decks were already here'), n(r.bad, 'deck couldn\'t be read', 'decks couldn\'t be read')].filter(Boolean);
  return `${parts.length ? `${parts.join(', ')}.` : 'That file has no decks in it.'}${r.full ? ' The browser has no room for all of them.' : ''}`;
};
const FULL = 'The browser has no room to keep every deck. Save a file, then delete a deck you don\'t need.';
function decksTalk() {
  const say = (text, acts = '') => `<p class="say" aria-live="polite">${text}</p><div class="acts">${acts}</div>`, chip = (act, words) => `<button type="button" class="chip" data-act="${act}">${words}</button>`;
  const x = picked();
  if (undo) return say(`${esc(decks.title(undo.deck))} is deleted.`, chip('undo', 'Undo'));
  if (naming && x) return `<label class="say naming">Name <input data-name maxlength="40" value="${esc(decks.title(x))}" autocomplete="off"></label><div class="acts">${chip('noname', 'Cancel')}${chip('savename', 'Save')}</div>`;
  if (said) return say(esc(said), x ? `<button type="button" class="play" data-act="opendeck">Open ${esc(decks.title(x))} ▶</button>` : '');
  if (decks.unsaved()) return say(FULL, x ? chip('delete', `Delete ${esc(decks.title(x))}`) : '');
  if (!x) return say('No decks yet. Insert a list, or open a backup file.', '<button type="button" class="chip" data-q="list">Deck list ▶</button>');
  const r = x.run?.run.result;
  return say(`${esc(decks.title(x))}: ${x.count} cards, ${r ? `${n(r.games)} games played ${decks.when(x.run.at)}` : 'not played yet'}.`, `${chip('rename', 'Rename')}${chip('delete', 'Delete')}<button type="button" class="play" data-act="opendeck"${app.busy === 'playing' ? ' disabled' : ''}>Open ▶</button>`);
}
function sideTalk() {
  const s = side(), out = s.all.filter(x => !s.can.includes(x)).map(x => esc(decks.title(x)));
  const names = out.length > 3 ? `${out.slice(0, 2).join(', ')} and ${out.length - 2} more` : out.length > 1 ? `${out.slice(0, -1).join(', ')} and ${out.at(-1)}` : out[0];
  return `<p class="say" aria-live="polite">${s.can.length ? 'What each deck did in its last run.' : 'No deck to show yet.'}${out.length ? ` To add ${names}, play ${out.length === 1 ? 'it' : 'them'} first.` : ''}</p>`;
}
const toRename = () => document.querySelector('[data-act="rename"]')?.focus({ preventScroll: true });
const decksAct = {
  newdeck: () => { if (g.newDeck()) go('list'); },
  opendeck: () => { const x = picked(); if (x && (x.id === app.id || g.openDeck(x.id))) go(x.run && !x.stale && !decks.older(x) ? null : 'goldfish'); },
  rename: () => { naming = true; at.deck = picked().id; put('turn'); const el = document.querySelector('[data-name]'); el.focus(); el.select(); },
  noname: () => { put('turn'); toRename(); },
  savename: () => { naming = false; g.renameDeck(at.deck, document.querySelector('[data-name]').value); toRename(); },
  delete: () => { undo = g.removeDeck(picked().id); at.deck = null; put('turn'); document.querySelector('[data-act="undo"]')?.focus({ preventScroll: true }); },
  undo: x => { if (x) { at.deck = null; g.undoRemove(x); } put('turn'); document.querySelector('[data-deck][aria-pressed="true"]')?.focus({ preventScroll: true }); },
  savefile: () => { safe.saveFile(); put('turn'); },
  openfile: () => { put('turn'); safe.openFile(r => { said = joined(r); go('decks'); }); },
  folder: async () => { const r = await safe.follow(); if (r?.added || r?.both) said = joined({ ...r, here: 0 }); put('turn'); },
  allow: async () => { await safe.allow(); put('turn'); },
  nofolder: async () => { await safe.stop(); put('turn'); },
};
// the backup's own line changes in place, so a name being typed stays
const showBackup = () => { const el = document.getElementById('backup'); if (el) el.innerHTML = backupStrip(); };
decks.onChange(safe.changed);

// the progress bar: a row of pixel blocks that fill one by one, the next one blinking, the share at its end
const BLOCKS = 20;
const meter = () => `<div class="meter"><div class="blocks" id="meter" role="progressbar" aria-label="Games played" aria-valuemin="0" aria-valuemax="${games()}" aria-valuenow="${app.progress.done}">${'<i></i>'.repeat(BLOCKS)}</div><b id="share">0%</b></div>`;
function fill() {
  const el = document.getElementById('meter');
  if (!el) return;
  const { done } = app.progress, k = done / games(), on = Math.floor(k * BLOCKS + 1e-9);
  [...el.children].forEach((b, j) => { b.className = j < on ? 'on' : j === on && k < 1 ? 'next' : ''; });
  el.setAttribute('aria-valuenow', done);
  document.getElementById('share').textContent = `${Math.floor(100 * k)}%`;
  const c = document.getElementById('played');
  if (c) c.textContent = n(done);
}
const games = () => app.progress.total || app.games;
const runningScreen = () => { const done = app.progress.done >= games(); return `<div class="playing${done ? ' won' : ''}"><div class="lead">${card(app.picks[0], 'normal', { zoom: false, lazy: false })}</div><div><p class="count"><b id="played">${n(app.progress.done)}</b> of ${n(games())} games</p>${meter()}${done ? '<p class="bang">Done!</p>' : '<div class="deal" id="deal" aria-hidden="true"></div>'}</div></div>`; };

// ---------- the box at the bottom ----------
// Compare: your deck (A) and a changed version of it (B), pasted here; both play the same shuffles with the one set of
// settings under Goldfish; after a run, what changed at the turn picked, line by line (docs/design.md "Compare")
const deckBox = (tag, deck, words) => `<div class="deckcard">${card(deck.picks[0], 'small')}<div><h3><span class="tag">${tag}</span>${esc(deck.title)}</h3><span>${words}</span></div></div>`;
function compareScreen() {
  const s = comparing(), o = app.other, a = o.analysis;
  if (g.whyNot()) return nothing();
  const state = a ? found(a) : esc(o.error || o.busy || 'Paste B\'s list, or copy A\'s and change it.');
  return `<p class="intro">For one deck with adjustments: A is your deck as it is set up, B a changed version. Both play the same shuffles with your settings under Goldfish.</p>
    <div class="slots"><div>${deckBox('A', s.a, 'your deck')}</div><div><h3><span class="tag">B</span>the changed version</h3>${g.otherBox(8)}<div class="under"><p class="state" role="status">${state}</p><div class="examples"><button type="button" class="chip" data-act="copya">Copy A's list</button>${o.text.trim() ? '<button type="button" class="chip" data-act="clearb">Clear</button>' : ''}</div></div></div></div>
    ${s.b && !s.other && !s.why ? changes(s.a, s.b, s.x) : ''}`;
}
// the result of the last comparison, a screen of its own (#versus): what B changed, then the scoreboard at the turn picked
function versusScreen() {
  const c = compared(), x = differ(c.a, c.b);
  const face = (tag, deck) => x.commander ? `<span class="face">${deck.picks.map(p => card(p, 'small', { zoom: false })).join('')}${tag}</span>` : tag;
  return `${changes(c.a, c.b, x, true)}<div class="vs"><p class="row head" aria-hidden="true"><span></span><span>${face('A', c.a)}</span><span>${face('B', c.b)}</span><span>change</span></p>${scoreboard().map(r => `<p class="row ${r.q}${r.change ? '' : ' same'}"><span>${esc(r.words)}</span><b><i class="vh">A </i>${r.a}</b><b><i class="vh">B </i>${r.b}</b><em${r.change ? ` class="${r.up ? 'up' : 'down'}"` : ''}>${r.change || 'same'}</em></p>`).join('')}</div>`;
}
// what B changes: the commander on a row of its own (A's and B's cards), then the cards in and out as two lists
const SHOWN = 12;
function changes(a, b, x, compact = false) {
  const list = (items, sign) => `<ul>${items.slice(0, SHOWN).map(([n, q]) => `<li><b>${sign}${q}</b><span>${g.zoomName(n)}</span></li>`).join('')}${items.length > SHOWN ? `<li>and ${items.length - SHOWN} more</li>` : ''}</ul>`;
  const who = deck => `<div class="who">${deck.picks.map(p => card(p, 'small')).join('')}<span>${esc(deck.title)}</span></div>`;
  return `<section class="changes${compact ? ' compact' : ''}" aria-label="What B changes"><p class="diff">${diffLine(a, b)}</p><div class="band">
    ${x.commander ? `<div class="swap"><h4>Commander</h4>${who(a)}<span class="arrow" aria-label="becomes">→</span>${who(b)}</div>` : ''}
    ${x.moved ? `<div class="inout"><div><h4>In <span>${x.into}</span></h4>${x.into ? list(x.plus, '+') : '<p>nothing</p>'}</div><div><h4>Out <span>${x.out}</span></h4>${x.out ? list(x.minus, '−') : '<p>nothing</p>'}</div></div>` : x.commander ? '<p class="rest">The other 99 cards are the same.</p>' : ''}</div></section>`;
}
const turnPicker = turns => `<div class="turnseg" role="group" aria-label="Turn"><span>Turn</span><span class="seg">${Array.from({ length: turns }, (_, k) => `<button type="button" data-turn="${k + 1}" aria-pressed="${k + 1 === Math.min(at.turn, turns)}">${k + 1}</button>`).join('')}</span></div>`;
function versusTalk() {
  const rows = scoreboard(), k = rows.filter(r => r.change).length, all = rows.length, say = (text, acts) => `<p class="say" aria-live="polite">${text}</p><div class="acts">${acts}</div>`;
  return say(k === all ? `All <b>${k}</b> numbers changed more than chance.` : k ? `<b>${k}</b> of ${all} numbers changed more than chance. The rest stays the same.` : 'Nothing changed more than chance.',
    `<button type="button" class="chip" data-q="compare">◀ Change B</button>${comparing().fresh ? '<button type="button" class="chip" data-act="useb">Make B my deck</button>' : ''}`);
}
function compareTalk() {
  const s = comparing(), say = (text, acts = '') => `<p class="say" aria-live="polite">${text}</p><div class="acts">${acts}</div>`;
  if (g.whyNot()) return say(esc(s.why), '<button type="button" class="chip" data-q="list">Deck list ▶</button>');
  if (!app.other.text.trim()) return say('Paste a changed version of your deck as B, or start from a copy of A.', '<button type="button" class="chip" data-act="copya">Copy A\'s list</button>');
  if (s.why) return say(esc(s.why));
  if (s.other) return say(`That is another deck: ${s.x.out} of A's 99 cards are not in B. Compare is for versions with at most ${OTHER_DECK} changed.`, '<button type="button" class="play" data-act="aloneb">Play B on its own ▶</button>');
  if (s.same) return say('B is the same as A. Change something in B\'s list.');
  if (s.fresh) return say('These two are played: their result is on its own screen.', '<button type="button" class="play" data-q="versus">See the result ▶</button>');
  return say('Play both to see what changed.', `<button type="button" class="play" data-act="compare"${app.busy ? ' disabled' : ''}>Play A and B ▶</button>`);
}

// a run starts only on the Goldfish screen, where you set how the deck plays; elsewhere a chip leads there
const toGoldfish = '<button type="button" class="chip" data-q="goldfish">Goldfish ▶</button>';
// the start screen leads on to the next item in the menu, the first question
const toNext = `<button type="button" class="chip" data-q="${QUESTIONS[0].id}">${QUESTIONS[0].tab} ▶</button>`;
const playButton = () => { const no = g.whyNot() || (!app.answers && 'Reading the deck…'); return `<button type="button" class="play" data-act="run"${no ? ' disabled' : ''}>Play ${n(app.games)} games ▶</button>`; };
function talk(a) {
  if (a) return `<p class="say" aria-live="polite"><b>${a.big}</b> ${a.line}</p>${facts(a)}`;
  // the start screen says what the answers come from, and offers a new run when the deck or settings changed since
  // no run yet: the same short line, and the way to the deck list (or straight to Play once the deck is ready)
  if (!run() && (!at.q || isQuestion())) return g.whyNot() || !app.answers ? '<p class="say" aria-live="polite">Start with your deck list.</p><div class="acts"><button type="button" class="chip" data-q="list">Deck list ▶</button></div>' : `<p class="say" aria-live="polite">Set how the deck plays, then play.</p><div class="acts">${toGoldfish}</div>`;
  if (!at.q) { const r = run().r; return `<p class="say" aria-live="polite">${n(r.games)} games of ${r.turns} turns with ${esc(g.deckName() || shown().title)}. ${app.stale ? 'You changed the deck or how it plays since then.' : shown().plays !== PLAYS ? 'That was with an older version: play again to bring it up to date.' : 'Pick a question for its answer, or change how the deck plays under Goldfish.'}</p><div class="acts">${app.stale || shown().plays !== PLAYS ? toGoldfish : ''}${toNext}</div>`; }
  if (at.q === 'compare') return compareTalk();
  if (at.q === 'versus') return versusTalk();
  if (at.q === 'decks') return decksTalk();
  if (at.q === 'side') return sideTalk();
  if (at.q === 'running') { const done = app.progress.done >= games(); return `<p class="say" aria-live="polite">${done ? 'Done!' : 'Shuffling and playing…'}</p>${done ? '<button type="button" class="play" data-act="skip">See the answers ▶</button>' : ''}`; }
  const no = g.whyNot(), changes = app.answers ? g.changes() : 0;
  const say = { list: LINK.test(app.text) ? 'Paste the list itself, not a link.' : no || `${app.analysis.count} cards${app.apart ? `, kept as a new deck beside ${app.apart}` : ''}. Next, choose who leads the deck.`, commander: no || `${named(app.picks)} ${app.picks[1] ? 'lead' : 'leads'} the deck. Next, how it plays.`,
    goldfish: app.error || no || (changes ? `${changes} ${changes === 1 ? 'setting differs' : 'settings differ'} from what the list suggests.` : 'As your list suggests. Change what you know better, then play.'), settings: 'These are for the app itself. How the deck plays is under Goldfish.' }[at.q];
  const next = at.q === 'list' && !no ? '<button type="button" class="chip" data-q="commander">Next ▶</button>' : at.q === 'commander' && !no ? '<button type="button" class="chip" data-q="goldfish">Goldfish ▶</button>' : '';
  return `<p class="say" aria-live="polite">${esc(say)}</p><div class="acts">${at.q === 'goldfish' && changes ? '<button type="button" class="chip" data-act="reset">Use suggestions</button>' : ''}${next}${at.q === 'goldfish' ? playButton() : ''}</div>`;
}

// ---------- drawing: the frame stays, the parts inside it change ----------
// The menu and its cursor are built once, so the cursor can move; a new turn changes the columns in place, so they grow
// to their new height and the number in the box rolls to its new value.
let last = { q: undefined, card: null, big: '' };
const item = k => `<button type="button" ${k ? `data-q="${k}"` : 'data-home'}>${QUESTIONS.find(x => x.id === k)?.tab ?? NAMES[k] ?? 'Deck'}</button>`;
function frame() {
  root.innerHTML = `<header class="top"><button type="button" class="menu-btn" aria-expanded="false" aria-controls="menu">☰ Menu</button><b></b></header><div class="shade" hidden></div><main><nav class="box" id="menu" aria-label="Menu"><i class="cursor still" aria-hidden="true"></i><h1></h1>${MENU.slice(0, ABOVE).map(item).join('')}<hr>${MENU.slice(ABOVE).map(item).join('')}<p class="due" hidden>Changed, not played yet</p><p class="due full" hidden>Not kept: the browser is full</p></nav>
    <section class="box view"></section><section class="box talk"></section></main><footer></footer>`;
}
// the field is a sky in the deck's colors (field.js); the panels' inner line takes the first color
const RIMS = { W: '#c98a00', U: '#2476cf', B: '#6a4ba3', R: '#d94a2b', G: '#2f9e5b', C: '#66788a' };
function paint(identity) {
  const first = 'WUBRG'.split('').find(c => identity.includes(c)) ?? 'C';
  document.documentElement.style.setProperty('--rim', RIMS[first]);
  field(identity);
}
const drawer = open => { document.body.classList.toggle('open', open); root.querySelector('.shade').hidden = !open; root.querySelector('.menu-btn').setAttribute('aria-expanded', open); };
// A redraw makes the controls anew. The one that had the keyboard's focus gets it back when it is still there, found by
// its data attributes and its label (two rules have the same data)
const nameOf = el => (el?.closest?.('.view, .talk') && Object.keys(el.dataset).length ? JSON.stringify([el.tagName, { ...el.dataset }, el.getAttribute('aria-label')]) : '');
function refocus(name) {
  if (name && document.activeElement === document.body) [...root.querySelectorAll('.view button, .view select, .view [tabindex], .talk button')].find(el => nameOf(el) === name)?.focus({ preventScroll: true });
}
function put(why) {
  if (!root.querySelector('nav')) frame();
  const focused = nameOf(document.activeElement);
  drawer(false);
  if (at.q !== 'decks') { naming = false; undo = null; said = ''; }
  const q = isQuestion(), a = q && run() ? answer() : null, id = run()?.r.identity ?? '', title = at.q ? (a?.ask ?? QUESTIONS.find(x => x.id === at.q)?.ask ?? (at.q === 'running' ? 'Playing games' : at.q === 'versus' ? 'What changed from A to B?' : TITLES[at.q] ?? NAMES[at.q])) : 'Your deck at a glance';
  const fresh = why !== 'turn', same = at.q === last.q;
  document.body.className = `${at.q ?? 'start'} ${fresh ? 'fresh' : ''}`; // also closes the menu on phones
  // the field follows the deck being set up: the chosen commanders' colors together, else the played deck's
  const picked = app.picks.map(p => app.analysis?.leaders.find(l => l.name === p)?.identity).filter(s => s != null);
  paint(picked.length ? picked.join('') : id);
  // the menu
  const nav = root.querySelector('nav');
  const name = g.deckName() || shown()?.title || 'EDH Goldfish';
  nav.querySelector('h1').textContent = name;
  root.querySelector('.top b').textContent = name;
  for (const b of nav.querySelectorAll('button')) { b.setAttribute('aria-current', (b.dataset.q ?? null) === (at.q === 'versus' ? 'compare' : at.q === 'side' ? 'decks' : at.q)); b.disabled = locked(b.dataset.q ?? null); }
  nav.querySelector('.due').hidden = !(app.stale && !SETUP.includes(at.q) && !['decks', 'side'].includes(at.q));
  nav.querySelector('.due.full').hidden = !decks.unsaved();
  aim();
  // the screen
  const view = root.querySelector('.view'), body = a ? result(a) : !run() && (!at.q || q) ? nothing() : !at.q ? glance() : { list: listScreen, commander: commanderScreen, goldfish: goldfishScreen, settings: settingsScreen, running: runningScreen, compare: compareScreen, versus: versusScreen, decks: decksScreen, side: sideScreen }[at.q]();
  const head = `<header><h2>${title}</h2>${a ? control() : at.q === 'versus' ? turnPicker(compared().turns) : at.q === 'decks' ? views() : at.q === 'side' ? `<div class="tools">${side().on.length ? turnPicker(side().last) : ''}${views()}</div>` : ''}</header>`;
  if (!fresh && same && a?.cols && at.card === last.card && view.querySelector('.cols')) { view.classList.remove('enter'); patch(view, head, a); }
  else {
    g.draw(view, head + body);
    view.classList.remove('enter');
    if (fresh && !same) { void view.offsetWidth; view.classList.add('enter'); }
  }
  // the box
  const talkEl = root.querySelector('.talk');
  talkEl.innerHTML = talk(a);
  talkEl.classList.toggle('oops', !!app.error && at.q === 'goldfish');
  const big = talkEl.querySelector('.say b');
  if (!fresh && same && big && last.big && big.textContent !== last.big) roll(big, last.big);
  else if (fresh && !calm && (q || !at.q || at.q === 'running' || at.q === 'compare' || at.q === 'versus' || (at.q === 'decks' && !naming) || at.q === 'side')) type(talkEl.querySelector('.say'));
  root.querySelector('footer').innerHTML = `<p>${small()}${g.showTiming && app.timing ? ` Last run: ${(app.timing.totalMs / 1000).toFixed(1)} s for the games on ${app.timing.workers} ${app.timing.workers === 1 ? 'worker' : 'workers'}, ${Math.round(app.timing.profileMs)} ms for the profiles.` : ''}</p>${legal}`;
  if (at.q === 'running') fill();
  if (at.q === 'running' && app.progress.done < app.games) deal(); else stopDeal();
  if (same) refocus(focused);
  last = { q: at.q, card: at.card, big: big?.textContent ?? '' };
}
// the cursor goes to the current menu item
function aim() {
  const nav = root.querySelector('nav'), c = nav.querySelector('.cursor'), b = nav.querySelector('[aria-current="true"]');
  c.hidden = !b; // no menu item while the games run
  if (!b) return;
  c.style.transform = `translate(${b.offsetLeft + 8}px, ${b.offsetTop + b.offsetHeight / 2 - 8}px)`;
  if (c.classList.contains('still')) requestAnimationFrame(() => requestAnimationFrame(() => c.classList.remove('still')));
}
addEventListener('resize', () => { if (root.querySelector('nav')) aim(); });
// the letters load after the first drawing and move the menu items: put the cursor back on its item
document.fonts.addEventListener('loadingdone', () => { if (root.querySelector('nav')) aim(); });
// the same columns with new numbers: copy the new heights and texts onto the old buttons
function patch(view, head, a) {
  view.querySelector('header').outerHTML = head;
  const t = document.createElement('template');
  t.innerHTML = columns(a.cols);
  const now = [...t.content.querySelectorAll('.cols button')], old = [...view.querySelectorAll('.cols button')];
  if (now.length !== old.length) return g.draw(view, head + result(a));
  old.forEach((b, k) => {
    const was = b.getAttribute('aria-pressed');
    for (const name of ['style', 'aria-pressed', 'aria-label']) b.setAttribute(name, now[k].getAttribute(name));
    b.querySelector('.val').textContent = now[k].querySelector('.val').textContent;
    if (was !== 'true' && now[k].getAttribute('aria-pressed') === 'true') { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
  });
  view.querySelector('.legend').replaceWith(t.content.querySelector('.legend'));
}
// a number rolls from its old value to the new one, in the new one's format
function roll(el, from) {
  const to = el.textContent, x0 = parseFloat(from), x1 = parseFloat(to);
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  if (calm || Number.isNaN(x0) || Number.isNaN(x1)) return;
  const dec = (to.split('.')[1] ?? '').replace(/\D/g, '').length, unit = to.replace(/[\d.,\s-]/g, ''), t0 = performance.now();
  const tick = now => { const k = Math.min(1, (now - t0) / 380); el.textContent = k < 1 ? (x0 + (x1 - x0) * (1 - (1 - k) ** 3)).toFixed(dec) + unit : to; if (k < 1) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
// the text appears letter by letter; it takes up its full room from the start, a tap shows the rest at once, and a
// blinking arrow says it is done
function type(el) {
  clearInterval(typing);
  const texts = [...el.childNodes].map(x => (x.nodeType === 3 ? x : x.firstChild)).filter(Boolean), letters = [];
  for (const t of texts) { const f = document.createDocumentFragment(); for (const ch of t.textContent) { const s = document.createElement('span'); s.textContent = ch; s.style.opacity = 0; letters.push(s); f.append(s); } t.replaceWith(f); }
  let k = 0;
  const end = () => { clearInterval(typing); letters.forEach(s => { s.style.opacity = 1; }); el.classList.add('done'); };
  typing = setInterval(() => { for (let j = 0; j < 2; j++) if (letters[k]) letters[k++].style.opacity = 1; if (k >= letters.length) end(); }, 24);
  el.parentElement.onclick = end;
}
// while the games run, cards from the deck are dealt beside the counter (just for show; the count is the real one)
let dealing = null;
function deal() {
  if (dealing || calm) return;
  const pool = app.cards.filter(c => c.kind !== 'Land' && c.image).map(c => c.name);
  dealing = setInterval(() => {
    const el = document.getElementById('deal');
    if (!el || !pool.length) return;
    el.insertAdjacentHTML('beforeend', card(pool[Math.floor(Math.random() * pool.length)], 'small', { zoom: false, lazy: false, style: `--r:${(Math.random() * 16 - 8).toFixed(1)}deg;--x:${Math.random().toFixed(2)}` }));
    while (el.children.length > 6) el.firstElementChild.remove();
  }, 280);
}
const stopDeal = () => { clearInterval(dealing); dealing = null; };

// ---------- input ----------
// keys: a digit picks the turn, + and - change the mana (no arrow keys: they move the page as usual)
document.addEventListener('keydown', ev => {
  if (ev.target.matches('select, textarea, input') || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (/^[1-9]$/.test(ev.key) && document.querySelector(`[data-turn="${ev.key}"]`)) { ev.preventDefault(); document.querySelector(`[data-turn="${ev.key}"]`).click(); }
  else if (['+', '=', '-'].includes(ev.key) && document.querySelector('[data-n]')) document.querySelector(`[data-n="${ev.key === '-' ? -1 : 1}"]`)?.click();
});
document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && document.body.classList.contains('open')) drawer(false); });
// what the box says about a deck goes with the next click, before anything redraws (back: the deck Undo brings back)
let back = null;
document.addEventListener('click', ev => {
  const b = ev.target.closest?.('button');
  if (!b) return;
  back = undo;
  undo = null;
  said = '';
  if (b.dataset.act !== 'savename') naming = false;
}, true);
document.addEventListener('click', ev => {
  if (ev.target.classList?.contains('shade')) return drawer(false);
  const b = ev.target.closest?.('button');
  if (!b) return;
  if (decksAct[b.dataset.act]) return decksAct[b.dataset.act](back);
  if ('deck' in b.dataset) { at.deck = b.dataset.deck; put('turn'); document.querySelector(`[data-deck="${CSS.escape(at.deck)}"]`)?.focus({ preventScroll: true }); }
  else if ('side' in b.dataset) { pickSide(b.dataset.side); put('turn'); document.querySelector(`[data-side="${CSS.escape(b.dataset.side)}"]`)?.focus({ preventScroll: true }); }
  else if (b.classList.contains('menu-btn')) { drawer(!document.body.classList.contains('open')); if (document.body.classList.contains('open')) root.querySelector('nav [aria-current="true"], nav button')?.focus(); }
  else if ('lead' in b.dataset) g.setPicks(b.dataset.slot === '0' ? [b.dataset.lead] : [app.picks[0], b.dataset.lead]);
  else if (b.dataset.act === 'compare') g.compare(comparing().ready);
  else if (b.dataset.act === 'aloneb') { g.setText(app.other.text); g.setOther(''); go('commander'); }
});
// the engine: changes to the list and settings redraw in place; a run goes to its own screen, then back to the deck
g.listen(what => {
  if (what === 'progress') {
    fill();
    if (app.progress.done >= app.progress.total && at.q === 'running') put('turn');
  } else if (what === 'error' && at.q === 'running') go('goldfish');
  else put('turn');
}, (s, data) => { if (s === 'results') { played(data); safe.persist(); go(null, 'deck'); } else if (s === 'compared') { comparedRun(data); go('versus', 'deck'); } else go(s); });
document.addEventListener('keydown', ev => { if (ev.target.matches?.('[data-name]') && ['Enter', 'Escape'].includes(ev.key)) document.querySelector(`[data-act="${ev.key === 'Enter' ? 'savename' : 'noname'}"]`).click(); });
begin(put);
safe.start(showBackup);
