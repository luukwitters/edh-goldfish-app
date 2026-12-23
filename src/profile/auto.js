// First-draft card profiles from oracle text, using pattern matching.
//
// Every piece of rules text must be accounted for. Per sentence we track which characters were covered by a pattern:
//   - goldfish patterns  -> effects the engine plays (draw, mana, reanimate, ...)
//   - out-of-scope patterns -> kept in `outOfScope` with a scope tag (combat, opponents, interaction, life, ...),
//     so a future version with opponents and board states can build on them
//   - anything left over -> `unmodeled`; the card is then ⚠️/❌, never ✅
// Claude / the user correct the result in library/cards.json (per card) or decks/<deck>/overrides.json (per deck).
import { parseCost } from './cost.js';
import { parseEvent, parseSubject } from './events.js';
import { parseCondition } from './conditions.js';
import { takeCondition } from './clause.js';
import { parseByGrammar, remember, parseObject, PLAYER_MOVE, readsAsPlayerMove } from './grammar.js';
import { parseToken, withAbility, cardTokens } from './tokens.js';
import { countSpec, countIn, thatManyMoved, sacrificedRef } from './amounts.js';
import { interactionOf, defendingInteraction, subjectInteraction, playerAndCreatures } from './interaction.js';
import { num, SYM, SIMULATED_KEYWORDS, protectionKeyword, asKeyword, grantedKeywords, allSimulated, cap, parseAdd, SAC_TYPES, OPP_WHENS, FROZEN, SUBJECT_WHENS, SELF_WHENS, BLOCK_WHENS, ATTACHED_WHENS } from './read/shared.js';
import { readFlow, readFlowMore } from './read/flow.js';
import { readLayers } from './read/layers.js';
import { readSearch } from './read/search.js';
import { readRecursion } from './read/recursion.js';
import { readTokens } from './read/tokens.js';
import { readAttach } from './read/attach.js';
import { readCopyExcept, readCopyObject, describeCopyMods, takeUnread } from './copy.js';
import { readFollowUps } from './read/followups.js';
import { readZones } from './read/zones.js';
import { readTokenMaker, plainTokens, tokenLeavesAgain } from './read/tokenmakers.js';
import { graveyardLine, readGraveyard, upgradeGraveyard, graveyardTrigger, returnsItself } from './read/graveyard.js';
import { readCosts } from './read/costs.js';
import { readCounters } from './read/counters.js';
import { readControl } from './read/control.js';
import { readStatics } from './read/statics.js';
import { readPump } from './read/pump.js';
import { readPrevent } from './read/prevent.js';
import { readLife } from './read/life.js';
import { readTable } from './read/table.js';
import { markFreeCasts, markedEffects } from './read/freecast.js';
export { SIMULATED_KEYWORDS, protectionKeyword, OPP_WHENS };


// Keywords without goldfish effect (evasion, protection, ...). Recorded as out of scope.
const STATIC_KEYWORDS = ['daybound', 'nightbound', 'modular', 'exploit', 'evolve', 'mentor', 'training', 'riot', 'afflict', 'flying', 'trample', 'haste', 'deathtouch', 'menace', 'lifelink', 'vigilance', 'reach', 'first strike', 'double strike',
  'hexproof', 'indestructible', 'defender', 'flash', 'swampwalk', 'islandwalk', 'mountainwalk', 'forestwalk', 'plainswalk', 'nonbasic landwalk', 'intimidate',
  'shroud', 'ward', 'protection', 'devoid', 'fear', 'prowess', 'changeling', 'persist', 'undying', 'enchant', 'equip', 'skulk',
  'shadow', 'horsemanship', 'flanking', 'banding', 'exalted', 'infect', 'wither', 'toxic', 'partner', 'crew', 'annihilator', 'myriad',
  'melee', 'battle cry', 'dethrone', 'afflict', 'training', 'backup', 'bushido', 'rampage', 'provoke', 'frenzy', 'split second', 'aftermath', 'living weapon', 'for mirrodin!', 'job select',
  'choose a background', 'friends forever', "doctor's companion",
  // combat, life or counters on the creature itself; optional extra costs (the card also works without them)
  'extort', 'evolve', 'riot', 'renown', 'bloodthirst', 'adapt', 'mobilize', 'umbra armor', 'totem armor', 'compleated', 'fuse',
  'escalate', 'bargain', 'tiered', 'squad', 'fabricate', 'outlast',
  // counters that run out (read as effects: vanishing, fading)
  'vanishing', 'fading'];
// Keywords without a cost that the engine plays itself (read from p.keywords).
const ENGINE_KEYWORDS = ['storm', 'cascade', 'ascend', 'rebound'];
// the riders of an equipment's or aura's boost, clause by clause ("and has trample and \"whenever ~ attacks, …\"", ", has
// flying, and is an angel in addition to its other types", "and loses flying", "and can't be blocked"):
// { haste, keywords, loses, out: [{ text, scope? }] }, or null for "is goaded" (an aura for an opponent's creature).
// A quoted ability, a type change or any other rider goes to `out`: the boost is still played.
const RIDER_VERB = "(?:has|gains|loses|is|can't|can|attacks|doesn't|must|assigns)";
const attachRiders = text => {
  const quotes = [];
  const s = text.replace(/"([^"]*)"/g, (_, q) => `"${quotes.push(q.replace(/[.,]+$/, '').trim()) - 1}"`);
  const clauses = s.split(new RegExp(`(?:,? and |, )(?=${RIDER_VERB}\\b)`)).map(c => c.trim()).filter(Boolean);
  const r = { haste: false, keywords: [], loses: [], out: [] };
  const items = list => list.replace(/, and /g, ', ').replace(/ and from /g, ' & from ').split(/,? and |, /).map(k => k.trim().replace(/ & from /g, ' and from ')).filter(Boolean);
  for (const c of clauses) {
    let m;
    if ((m = c.match(/^(?:has|gains) (.+)$/))) {
      for (const k of items(m[1])) {
        const q = k.match(/^"(\d+)"$/);
        const kw = asKeyword(k);
        if (q) r.out.push({ text: quotes[+q[1]], quoted: true });
        else if (kw === 'haste') r.haste = true;
        else if (SIMULATED_KEYWORDS.includes(kw) || kw.startsWith('protection:')) r.keywords.push(kw);
        else r.out.push({ text: k, scope: 'keyword' });
      }
    } else if ((m = c.match(/^loses (.+)$/))) {
      for (const k of items(m[1])) if (SIMULATED_KEYWORDS.includes(k)) r.loses.push(k); else r.out.push({ text: `loses ${k}` });
    } else if (c === 'is goaded') return null;
    else if (c === "can't be blocked") r.keywords.push('unblockable');
    else if (c === "can't be blocked by more than one creature") r.keywords.push('one blocker');
    else if (c === "can't block") r.keywords.push("can't block");
    else if (c === 'attacks each combat if able') r.keywords.push('must attack');
    // the pilot attaches it to its own creature: a creature that can't attack its own controller changes nothing
    else if (c === "can't attack you or planeswalkers you control") continue;
    else r.out.push({ text: c.replace(/"(\d+)"/g, (_, i) => `"${quotes[+i]}"`) });
  }
  return r;
};
// Keywords with a cost: modeled ones go to `alt`, others are reported as unmodeled.
const ALT_KEYWORDS = ['cycling', 'flashback', 'miracle', 'escape', 'unearth', 'dredge', 'foretell', 'kicker', 'multikicker', 'buyback',
  'splice onto arcane', 'impending', 'eternalize', 'embalm', 'emerge', 'evoke', 'transmute', 'madness', 'ninjutsu', 'retrace',
  'jump-start', 'encore', 'overload', 'suspend', 'morph', 'megamorph', 'disguise', 'bestow', 'dash', 'blitz', 'plot', 'spectacle',
  'surge', 'prowl', 'echo', 'cumulative upkeep', 'level up', 'reconfigure', 'warp', 'station', 'offspring', 'squad', 'craft', 'disturb',
  'delve', 'convoke', 'improvise', 'affinity'];
const MODELED_ALT = ['cycling', 'flashback', 'miracle'];
// Optional extra/alternative costs: the card also works without them, so ignoring them is conservative, not wrong.
const OPTIONAL_ALT = ['kicker', 'multikicker', 'buyback', 'overload', 'spectacle', 'surge', 'dash', 'blitz', 'bestow', 'morph', 'megamorph',
  'disguise', 'ninjutsu', 'plot', 'squad', 'offspring', 'emerge', 'evoke', 'foretell', 'prowl', 'reconfigure', 'warp', 'craft', 'splice onto arcane',
  'impending'];
// Ways to play a card from the graveyard: relevant for graveyard decks, so a card stays ⚠️ until the engine supports them.
const GRAVEYARD_ALT = ['escape', 'unearth', 'madness', 'retrace', 'jump-start', 'embalm', 'eternalize', 'encore', 'disturb'];
// Static cost reducers: without them the card costs far more than it does in practice.
const COST_REDUCERS = ['delve', 'convoke', 'improvise', 'affinity'];

// Words that carry no rules meaning on their own: leftovers made only of these don't count as unmodeled text.
const STOP = new Set(('a an the and or then you your may it its it\'s that this these those to of on in for from with as at by if do does ' +
  'instead ~ is are be been under control controls own owner owner\'s their they them each any all other another also where n x ' +
  'until end turn way have has can into onto time times not no only one up card cards there here when whenever while so but ' +
  'which who what both either more less than equal number s rest').split(' '));


// ---------- text helpers ----------
function normalize(text, names) {
  let t = (text || '').replace(/\([^)]*\)/g, '');            // reminder text
  for (const n of names) if (n) t = t.split(n).join('~');
  t = t.toLowerCase().replace(/−/g, '-');
  t = t.replace(/\bthis (creature|artifact|land|enchantment|aura|permanent|saga|card|vehicle|equipment|planeswalker|class|case|room|siege|battle)\b/g, '~');
  // a character card names itself "he" or "she" ("whenever ~ attacks, he deals ..."): the same as "it"; "he or she" is an
  // old wording for a player. "him"/"her" after damage is the card itself ("prevent all damage that would be dealt to him
  // this turn"), where "it" could be any creature named before.
  t = t.replace(/\bdealt to (?:him|her)\b/g, 'dealt to ~');
  t = t.replace(/\bhe or she\b/g, 'they').replace(/\b(?:he|she)('s)?\b/g, 'it$1').replace(/\bhim\b/g, 'it').replace(/\bhis\b/g, 'its')
    .replace(/\bher\b(?= (?:owner|controller|power|toughness|loyalty|additional|sneak|name|chosen|other|text|combat|majesty)\b)/g, 'its').replace(/\bher\b/g, 'it');
  // "then add {R} for each card named ~ in each graveyard": Commander is singleton, so it adds nothing in goldfish
  t = t.replace(/, then add \{[wubrgc]\} for each card named ~ in each graveyard/g, '');
  return t.split('\n').map(l => l.trim()).filter(Boolean);
}
// a period inside a quoted ability ("create a token with "{T}: ... Activate only as a sorcery."") doesn't end the sentence
const sentences = line => {
  const out = []; let from = 0, open = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      open = !open;
      // a quote that closes on its own period ends the sentence too ("... with "This token can't block." Creatures you control gain haste")
      if (!open && line[i - 1] === '.' && i < line.length - 1 && /\s/.test(line[i + 1])) { out.push(line.slice(from, i + 1)); from = i + 1; }
    } else if (line[i] === '.' && !open && (i === line.length - 1 || /\s/.test(line[i + 1]))) { out.push(line.slice(from, i)); from = i + 1; }
  }
  out.push(line.slice(from));
  return out.map(s => s.trim()).filter(Boolean);
};
const costMvAny = c => c.generic || c.W || c.U || c.B || c.R || c.G || c.C || c.X || c.hybrid?.length;


// ---------- replacement effects ----------
// "If an effect would create one or more tokens under your control, it creates twice that many ...", counter doublers,
// "that ability triggers an additional time", draw and mana replacements, "if ~ would enter, you may discard a land
// card instead". Returns one effect for the whole sentence, or null.
function replacement(s) {
  let m;
  if ((m = s.match(/^if (?:an effect would create one or more (creature )?tokens(?: under your control)?, it creates (twice|three times) that many of those tokens|one or more (creature )?tokens would be created(?: under your control)?, (twice|three times) that many of those tokens are created) instead$/))) {
    return { do: 'tokenDoubler', factor: (m[2] ?? m[4]) === 'twice' ? 2 : 3, ...(m[1] || m[3] ? { creatures: true } : {}) };
  }
  // "... those tokens plus an additional Food token are created instead", "instead create those tokens plus an additional
  // Treasure token", "those tokens plus that many 1/1 green Squirrel creature tokens"
  if ((m = s.match(/^if (?:one or more ([a-z ]*?)tokens would be created under your control, those tokens plus (an additional|that many|an?) (.+?) are created instead|you would create one or more ([a-z ]*?)tokens, instead create those tokens plus (an additional|that many|an?) (.+?))$/))) {
    const kinds = (m[1] ?? m[4] ?? '').trim();
    const many = (m[2] ?? m[5]) === 'that many';
    const extra = parseToken(`create a ${(m[3] ?? m[6]).replace(/ tokens$/, ' token')}`);
    const treasure = /^treasure tokens?$/.test(m[3] ?? m[6]);
    if (!extra && !treasure) return null;
    return { do: 'tokenExtra', when_: kinds || 'any', ...(many ? { perToken: true } : {}), ...(treasure ? { treasure: true } : { token: extra.profile }) };
  }
  // "that many 4/4 white Angel creature tokens with flying are created instead": each token is that one
  if ((m = s.match(/^if one or more (creature )?tokens would be created under your control, that many (.+?) are created instead$/))) {
    const other = parseToken(`create a ${m[2].replace(/ tokens\b/, ' token')}`);
    return other?.profile.modeled === 'full' ? { do: 'tokenReplace', ...(m[1] ? { creatures: true } : {}), token: other.profile } : null;
  }
  // an ability for a group of ours: "creature tokens you control have training", 'other Goblins you control have "whenever
  // this creature attacks, ..."' (Game.grantedTo: each of them has the trigger itself)
  if ((m = s.match(/^((?:each )?[a-z' -]+? you control) (?:have|has) (?:(training|mentor|melee|battle cry)|"((?:when|whenever) (?:~|this (?:creature|token|permanent)) (?:attacks|dies|enters|deals combat damage to a player), .+?)\.?")$/))) {
    const on = parseSubject(m[1].replace(/^each /, ''));
    if (!on || (!on.types?.includes('creature') && !on.token && !on.subtypes) || on.types?.some(t => t !== 'creature')) return null;
    const own = autoProfile({ name: 'Granted', type_line: 'Creature', oracle_text: m[2] ?? m[3].replace(/^w/, 'W').replace(/~/g, 'this creature'), mana_cost: '', cmc: 0, power: '1', toughness: '1', ...(m[2] ? { keywords: [m[2]] } : {}) });
    const ok = own.modeled === 'full' && !own.outOfScope.length && !own.dropped?.length && !own.interact?.length && own.effects.length && own.effects.every(e => ['attack', 'dies', 'etb', 'combatDamage'].includes(e.when) && e.do !== 'interaction');
    return ok ? { do: 'grantAbility', on, gives: own.effects } : null;
  }
  if ((m = s.match(/^([a-z]+ tokens) you control have "\{t\}: add (one mana of any color|\{([wubrgc])\})\.?"?$/))) {
    const on = parseSubject(`${m[1]} you control`);
    return on ? { do: 'grantMana', filter: { type: on.types?.[0] ?? 'permanent' }, on, produces: m[3] ? [m[3].toUpperCase()] : ['W', 'U', 'B', 'R', 'G'] } : null;
  }
  if (/^if you would create a clue, food, or treasure token, instead create one of each$/.test(s)) return { do: 'tokenExtra', when_: 'clue, food, or treasure', oneOfEach: true };
  if ((m = s.match(/^if (?:an effect would put|you would put) one or more counters on (?:a permanent|a permanent or player)(?: you control)?, (?:it puts|put) twice that many/))) {
    return { do: 'counterModifier', factor: 2, on: {} };
  }
  if ((m = s.match(/^if one or more (\+1\/\+1 )?counters would be put on ((?:an?|another) [a-z, ]+?|a permanent|~)( you control)?, (twice that many|that many plus one)/))) {
    const on = m[2] === '~' ? { self: true } : parseSubject(`${m[2]}${m[3] ?? ''}`);
    if (!on) return null;
    if (on.types && on.subtypes && /, or /.test(m[2])) on.either = true;     // ("a creature, spacecraft, or planet")
    return { do: 'counterModifier', ...(m[1] ? { kind: '+1/+1' } : {}), ...(m[4] === 'twice that many' ? { factor: 2 } : { plus: 1 }), on };
  }
  if ((m = s.match(/^if (an? [a-z ]+?|a permanent) entering(?: the battlefield)? causes a triggered ability of a permanent you control to trigger, that ability triggers an additional time$/))) {
    const on = parseSubject(m[1]);
    return on ? { do: 'etbDoubler', on } : null;
  }
  if (/^if you would draw a card except the first one you draw in each of your draw steps, draw two cards instead$/.test(s)) return { do: 'drawDoubler', exceptFirstInDrawStep: true };
  if ((m = s.match(/^if you tap a permanent for mana, it produces (twice|three times) as much of that mana instead$/))) return { do: 'manaMultiplier', factor: m[1] === 'twice' ? 2 : 3 };
  if (/^if ~ would enter(?: the battlefield)?, you may discard a land card instead$/.test(s)) return { do: 'enterDiscard', what: 'land' };
  // cheaper activations: "activated abilities of creatures you control cost {2} less to activate" (never below one mana)
  if ((m = s.match(/^activated abilities of ([a-z, ]+?)(?: you control)? cost \{(\d+)\} less to activate$/))) {
    const on = parseSubject(`${m[1].replace(/,? and /g, ', ')} you control`);
    return on ? { do: 'abilityCostReduction', n: +m[2], on } : null;
  }
  if ((m = s.match(/^abilities you activate that aren't mana abilities cost \{(\d+)\} less to activate$/))) return { do: 'abilityCostReduction', n: +m[1], on: {} };
  if (/^this effect can't reduce the mana in that cost to less than one mana$/.test(s)) return { do: 'none' };
  // a deck-building rule (a companion condition), nothing that happens in a game
  if (/^each [a-z ]+ in your starting deck /.test(s)) return { do: 'none' };
  // win conditions (F8)
  if (/^if you would draw a card while your library has no cards in it, you win the game instead$/.test(s)) return { do: 'winOnEmptyDraw' };
  // mana and land statics (F9)
  if ((m = s.match(/^each land is an? (plains|island|swamp|mountain|forest) in addition to its other land types$/))) return { do: 'landTypesAdd', types: [m[1][0].toUpperCase() + m[1].slice(1)] };
  if (/^lands you control are every basic land type in addition to their other types$/.test(s)) return { do: 'landTypesAdd', types: ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'] };
  if ((m = s.match(/^(creatures|lands|artifacts|[a-z]+) you control have "\{t\}: add (one mana of any color|\{([wubrgc])\})\.?"?$/))) {
    const w = m[1].replace(/s$/, '');
    const filter = ['creature', 'land', 'artifact'].includes(w) ? { type: w } : w === 'token' ? { token: true } : { subtypes: [w.replace(/ve$/, 'f').replace(/^./, c => c.toUpperCase())] };
    return { do: 'grantMana', filter, produces: m[3] ? [m[3].toUpperCase()] : ['W', 'U', 'B', 'R', 'G'] };
  }
  // "each creature you control with a counter on it has "{T}: Add {G}.""
  if ((m = s.match(/^each (creature you control with [^"]*?counters? on it) has "\{t\}: add (one mana of any color|\{([wubrgc])\})\.?"?$/))) {
    const on = parseSubject(m[1]);
    return on ? { do: 'grantMana', filter: { type: 'creature' }, on, produces: m[3] ? [m[3].toUpperCase()] : ['W', 'U', 'B', 'R', 'G'] } : null;
  }
  if (/^you may spend mana as though it were mana of any (?:color|type)$/.test(s)) return { do: 'anyColorSpend' };
  if (/^if you do, put ~ onto the battlefield$|^if you don't, put (?:it|~) into its owner's graveyard$/.test(s)) return { do: 'none' };
  return null;
}

// Dropped text: rules text the profile consumed without reading it (a condition taken as met, a restriction left out,
// half of a trigger, one of two targets). The effect is still played, but not as the card says, so a full game doesn't
// count the card as full (src/profile/understanding.js). kind: condition | restriction | trigger | target.
const drop = (p, kind, text) => { if (!(p.dropped ??= []).some(d => d.kind === kind && d.text === text)) p.dropped.push({ kind, text }); };

// The half of a trigger condition its moment doesn't cover: a second event ("~ attacks or blocks", "~ enters and
// whenever an opponent draws a card"), or the other players' share of "a player casts ..." read as our own cast.
// (read elsewhere: "~ enters or dies / attacks", "blocks or becomes blocked", "~ or another creature dies")
const EVENT_VERB = '(?:dies|die|attacks?|blocks?|enters?|leaves the battlefield|becomes?|is put into|is turned face up|deals?|casts?|draws?|discards?|sacrifices?|gains?|loses?|untaps?|taps?|cycles?|mills?|explores?)';
const SECOND_EVENT = new RegExp(`(?:,? or|,? and) (?:whenever |when |at the beginning of |(?:~|it|you|an opponent|a player|(?:another|a|an|one or more|enchanted|equipped) [a-z ,'-]+?) )?${EVENT_VERB}\\b.*$| and (?:whenever|at the beginning of) .*$`);
// the moments an event wording belongs to (first match)
const HALF_MOMENTS = [
  [/\battacks?\b/, ['attack', 'youAttack']], [/\bblocks?\b|becomes blocked/, ['blocks', 'becomesBlocked']],
  [/\bdies\b|\bdie\b|is put into (?:a|your) graveyard/, ['dies', 'creatureDies', 'attachedDies', 'attachedLeaves']], [/leaves the battlefield/, ['permanentLeaves']], [/deals? (?:combat )?damage/, ['combatDamage', 'youCombatDamage', 'youCombatDamageEach', 'attachedCombatDamage']],
  [/upkeep/, ['upkeep']], [/end step/, ['endStep']], [/\bcasts?\b/, ['youCast', 'cast']], [/\benters?\b/, ['etb', 'permanentEnters', 'landfall']],
  [/turned face up/, ['turnedFaceUp']], [/\bdraws?\b/, ['youDraw']], [/\bdiscards?\b/, ['youDiscard']], [/\bsacrifices?\b/, ['youSacrifice']], [/gains? life/, ['youGainLife']],
];
// candidates, settled when the card is done (the other half may be read in a moment of its own)
const HALVES = new WeakMap();
function droppedHalf(p, cond, when) {
  if (when.startsWith('other:')) return;                  // the whole trigger is unread already
  if (when === 'attachedLeaves') return;                  // "dies or is put into exile": one moment reads both
  const list = HALVES.get(p) ?? HALVES.set(p, []).get(p);
  if (/^(?:a|each|any) player\b/.test(cond) && when.startsWith('you')) { list.push({ text: cond, others: true }); return; }
  // "when ~ enters <more>": what follows "enters" is a condition on the trigger ("untapped", "from your hand")
  const rest = when === 'etb' ? cond.replace(/^~ (?:enters(?: the battlefield)?|is put onto the battlefield)/, '').trim() : '';
  // "when ~ enters untapped": a condition on the trigger the engine checks (returned to the caller)
  if (rest === 'untapped') return { enteredUntapped: true };
  if (rest && !SECOND_EVENT.test(' ' + rest)) drop(p, 'condition', `enters ${rest}`);
  if (/^~ or another /.test(cond) || /blocks(?: a creature)? or becomes blocked(?: by a creature)?$/.test(cond)) return;
  const m = cond.match(SECOND_EVENT);
  if (m) list.push({ head: cond.slice(0, m.index), tail: m[0].replace(/^,? /, '') });
}
function settleHalves(p) {
  const whens = new Set([...p.effects, ...(p.interact ?? []), ...p.outOfScope].map(x => x.when));
  // is this half's moment on the card? (null: an event no moment stands for)
  const read = text => { const moments = HALF_MOMENTS.find(([re]) => re.test(text))?.[1]; return moments ? moments.some(w => whens.has(w)) : null; };
  for (const h of HALVES.get(p) ?? []) {
    if (h.others) { if (![...whens].some(w => w?.startsWith('opponent'))) drop(p, 'trigger', h.text); continue; }
    // one half read and the other not (neither read: the ability is unread as a whole, and listed as such)
    const head = read(h.head), tail = read(h.tail);
    if (head && !tail) drop(p, 'trigger', h.tail);
    else if (tail && head === false) drop(p, 'trigger', h.head);
  }
}

// What a pattern read past: the text it matched says more than the effect it built.
//   quoted: the effect comes from inside quotes, an ability something else is given (a token, an emblem, a granted
//           ability), read here as an effect of the card's own moment
//   filter: a colour or a "non-..." in the matched text that the effect doesn't carry
const COLOR_FILTER = /\b(?:white|blue|black|red|green|colorless|multicolored|monocolored)(?:,? (?:or|and) (?:white|blue|black|red|green))* (?:[a-z-]+ )*?(?:cards?|spells?|permanents?)\b/;
const NON_FILTER = /\bnon-?[a-z]+\b(?: (?:creature|permanent|artifact|land|card|spell)s?)?/;
function swallowedBy(s, m, items, list) {
  const json = JSON.stringify(items);
  if ((s.slice(0, m.index).split('"').length - 1) % 2 === 1 && items.some(e => e.do)) list.push({ kind: 'quoted', text: m[0].trim() });
  const colour = m[0].match(COLOR_FILTER);
  if (colour && !/[cC]olou?r|"[WUBRG]"/.test(json)) list.push({ kind: 'filter', text: colour[0] });
  const non = m[0].match(NON_FILTER);
  if (non && !/"non|[nN]ot[A-Z"]/.test(json)) list.push({ kind: 'filter', text: non[0] });
}
const noteSwallowed = (p, r) => { for (const d of r.swallowed ?? []) drop(p, d.kind, d.text); };
// the counts of one sentence, with the effects before it in the same ability (earlier): "that creature's power" after a
// sacrifice is the sacrificed creature's; "you gain X life and draw X cards, where X is ...": one count for every X
function shareCount(s, now, earlier) {
  for (const e of now) if (e.n && typeof e.n === 'object') e.n = sacrificedRef(s, e.n, earlier);
  const one = (s.match(/where x is/g) ?? []).length === 1 && !/\bfor each\b|\bequal to\b/.test(s) && now.find(e => e.n?.count);
  if (one) for (const e of now) if (e.n === 'X' || e.n === 'variable') e.n = one.n;
}

// ---------- sentence parsing with coverage ----------
// Returns { effects, outOfScope: [{scope, text}], leftover } for one sentence.
// a sentence of an ability; remembers on ctx when it named a target permanent, so that "put a stun counter on it" in a
// later sentence of the same ability goes on that target, not on this card
const EACH_WHENS = ['youCombatDamageEach', 'youExploit'];
const THEN_PAID = /^(?:if|when) you do, /;
const TARGET_PERMANENT = /\btarget (?:[\w'-]+ )*?(?:creatures?|permanents?|artifacts?|enchantments?|lands?|planeswalkers?)\b/;
function parseSentence(s, ctx) {
  // a reflexive trigger ("you may sacrifice a creature. when you do, return target creature card ..."): it resolves right
  // after the action it waits for, as "if you do," would
  if (/^when you do, (?!choose (?:one|two|three|one or more|one or both)\b)/.test(s)) s = `if you do, ${s.slice(13)}`;
  // (counters as a payment the reader can't read, "you may remove a counter from each of two creatures you control. if you
  // do, ...": what they pay for stays unread too; read without the payment, it would always happen)
  // ("roll a d20. When you do, ...": there is nothing to pay)
  if (ctx?.refs?.rolled && !ctx.refs.pendingPay) s = s.replace(/^if you do, /, '');
  if (ctx?.refs?.unpaid && THEN_PAID.test(s)) return { effects: [], outOfScope: [], leftover: s };
  const owed = THEN_PAID.test(s) && ctx?.refs?.pendingPay;
  // (a vote that nothing won: we don't play votes, and it almost never happens)
  if (/^if no [a-z ]+ got votes, /.test(s)) return { effects: [], outOfScope: [], leftover: s, assumed: null };
  let r = parseSentenceOnce(s, ctx);
  // (several token groups made at the same time; "..., then create ..." is a moment of its own)
  if (!/\bthen\b/.test(s)) {
    const makes = e => /^(?:createToken|createTokenCopy|treasure|investigate)$/.test(e?.do) && e.mode === undefined && !e.branch && !e.condition;
    r = { ...r, effects: r.effects.map((e, i, all) => (makes(e) && makes(all[i - 1]) && !e.together ? { ...e, together: true } : e)) };
  }
  // (a token whose quoted ability can't be read: that ability isn't the card's own, so nothing in the quotes happens)
  if (r.effects.length && /\bcreates? [^"]*\btokens?\b[^"]*"/.test(s) && !r.effects.some(e => e.upgrade || /^(?:createToken|createTokenCopy|treasure|investigate|reanimateCopy)$/.test(e.do))) r = { effects: [], outOfScope: [], leftover: s, assumed: null };
  // (a sentence read without its "if you do,": the first effect pays, the others follow it; with no effect of ours to pay
  // for, it is unread as a whole)
  const owing = owed && ctx.refs.pendingPay ? r.effects.filter(e => e.do && e.do !== 'interaction') : null;
  if (owing) ctx.refs.pendingPay = null;
  if (owing?.length && owing.length === r.effects.length) owing.forEach((e, k) => Object.assign(e, k ? { ifPaid: true } : { payCost: owed }));
  else if (owing && owed.counters) { return { effects: [], outOfScope: [], leftover: s }; }
  if (ctx?.refs && !ctx.refs.pendingPay && THEN_PAID.test(ctx.next) && /^you may remove [^.]*\bcounters? from /.test(s)) ctx.refs.unpaid = true;
  // ("you may pay {X}{X}": a cost has one X, so X would be paid once)
  if (ctx?.refs?.pendingPay && /^you may pay (?:\{[^}]+\})*\{x\}\{x\}/.test(s)) { ctx.refs.pendingPay = null; ctx.refs.unpaid = true; }
  if (ctx && TARGET_PERMANENT.test(s)) ctx.targetBefore = true;
  return r;
}
// (removal in a token's own ability is played by the token: not an effect of the card that makes it)
export const playsItself = (token, o) => o.scope === 'interaction' && token.effects.some(e => e.do === 'interaction');
function parseSentenceOnce(s, ctx) {
  // the previous effect again with a bigger amount while a condition holds: "if you're the monarch, it deals 7 damage
  // instead" (the paragraph loop splits it into the effect with the condition and the one without; kicker: below)
  // (or after it: "create three of those tokens instead if you've completed a dungeon")
  const AGAIN = '(?:it deals (\\w+) damage(?: to that (?:creature|permanent|player))?|create (\\w+) of those tokens) instead';
  const before = s.match(new RegExp(`^if ([^,]+), ${AGAIN}$`)), after = s.match(new RegExp(`^${AGAIN} if (.+)$`));
  const againCond = before?.[1] ?? after?.[3], againN = num(before?.[2] ?? before?.[3] ?? after?.[1] ?? after?.[2] ?? '');
  if (againCond && !/kicked/.test(againCond) && parseCondition(againCond) && typeof againN === 'number')
    return { effects: [], outOfScope: [], leftover: '', assumed: null, instead: true, insteadN: againN, insteadCond: parseCondition(againCond) };
  // kicker: "if this spell / ~ / it was kicked, <effect> [instead]": the effect only when kicked ("it" is the card itself);
  // with "instead" it replaces the unkicked effect of the same kind (marked by the paragraph loop)
  // "if the gift was promised, return ...": the gift is always promised (an opponent's card or token is no cost to us here)
  const gift = s.match(/^if the gift was promised, (?!instead\b)(.+)$/);
  if (gift && !/\binstead\b/.test(gift[1])) {
    const r = parseSentence(gift[1], ctx);
    if (r.effects.some(e => e.do) && !r.outOfScope.length && !r.leftover && !r.assumed) return r;
  }
  const kick = s.match(/^if (?:~|it|this spell) was kicked, (?!choose|instead)(.+)$/);
  if (kick) {
    // the previous effect again with another amount: "create three of those tokens instead", "it deals 4 damage instead"
    const again = kick[1].match(/^(?:create (\w+) of those tokens|it deals (\w+) damage(?: to that (?:creature|permanent|player))?) instead$/);
    if (again) return { effects: [], outOfScope: [], leftover: '', assumed: null, instead: true, insteadN: num(again[1] ?? again[2]) };
    const r = parseSentence(kick[1].replace(/^it /, '~ ').replace(/,? instead$/, ''), ctx);
    for (const e of r.effects) e.condition = { ...(e.condition ?? {}), kicked: true };
    if (/instead$/.test(kick[1])) r.instead = true;
    return r;
  }
  // a condition the whole sentence holds under: "as long as ..., <sentence>" in any moment; in a static also
  // "during your turn, <sentence>" and "<sentence> as long as ..." / "<sentence> during your turn" (takeCondition)
  const asLong = /^as long as [^,]+, /.test(s) || (ctx?.when === 'static' && (/^during your turn, /.test(s) || / (?:as long as [^,]+|during your turn)$/.test(s)))
    ? takeCondition(s) : null;
  if (asLong) {
    const r = parseSentence(asLong.rest, ctx);
    // (a marker for an earlier sentence's token, "it has "{T}: ..."", is no effect of its own: no token here to give it to)
    if ((r.effects.some(e => !e.upgrade) || r.outOfScope.length) && !r.leftover) { for (const e of r.effects) e.condition = { ...asLong.value, ...(e.condition ?? {}) }; return r; }
  }
  const covered = new Uint8Array(s.length);
  const found = [];   // [{i, e}]
  const oos = [];
  const mark = (a, b) => { for (let i = a; i < b; i++) covered[i] = 1; };
  const goAt = [], oosAt = [];   // where each simulated and each out-of-scope piece sits, for joining dangling pieces (below)
  const swallowed = [];          // dropped text inside what a pattern read (swallowedBy)
  const go = (re, fn) => {
    for (const m of s.matchAll(re)) {
      const e = fn(m);
      if (e === null || e === undefined) continue;
      // (a quoted "sacrifice this permanent" is an ability of something else: never our own sacrifice)
      if (e?.do === 'sacrificeSelf' && (s.slice(0, m.index).split('"').length - 1) % 2 === 1) continue;
      mark(m.index, m.index + m[0].length);
      const items = e === true ? [] : [e].flat();
      for (const x of items) found.push({ i: m.index, e: x });
      goAt.push({ a: m.index, b: m.index + m[0].length, items });
      if (items.length) swallowedBy(s, m, items, swallowed);
    }
  };
  const out = (scope, re) => {
    for (const m of s.matchAll(re)) {
      if (covered.subarray(m.index, m.index + m[0].length).every(Boolean)) continue;     // already simulated
      // already simulated but for small words ("each opponent loses 1 life [and] you gain 1 life"): not out of scope
      let rest = '';
      for (let i = m.index; i < m.index + m[0].length; i++) rest += covered[i] ? ' ' : s[i];
      if (covered.subarray(m.index, m.index + m[0].length).some(Boolean) && !rest.split(/[^a-z'+\-/0-9]+/).some(w => w && !STOP.has(w) && !/^[\d+\-/]+$/.test(w))) { mark(m.index, m.index + m[0].length); continue; }
      // (inside quotes: an ability granted to something else - 'has "{T}: destroy target ..."' - whose moment is its own)
      const quoted = scope === 'interaction' && (s.slice(0, m.index).split('"').length - 1) % 2 === 1;
      mark(m.index, m.index + m[0].length); oos.push({ scope, text: m[0].trim(), ...(quoted ? { quoted: true } : {}) });
      oosAt.push({ a: m.index, b: m.index + m[0].length, o: oos[oos.length - 1] });
    }
  };
  // --- replacement effects (F6)
  const repl = replacement(s);
  if (repl) return { effects: [repl], outOfScope: oos, leftover: '' };
  // --- a free cast, read from the whole text (markFreeCasts in parseMulti)
  const free = markedEffects(s);
  if (free) return { effects: free, outOfScope: oos, leftover: '', assumed: null };
  // "If you would draw a card ..., draw two cards instead": a replacement of your draws, not a draw of its own
  if (/^if you would draw /.test(s)) return { effects: [], outOfScope: oos, leftover: s };
  // a trigger inside an ability ("... Whenever that creature deals combat damage this turn, you draw a card"): not the
  // ability's own effect
  // "... you may sacrifice another creature. When you do, choose two —": the modes follow as bullets of this trigger
  if (/^when you do, choose (?:one|two|three|one or more)\s*—?$/.test(s)) return { effects: [], outOfScope: oos, leftover: '' };
  if (/^(?:when|whenever) /.test(s)) {
    const scope = scopeOf(s);
    return scope ? { effects: [], outOfScope: [{ scope, text: s }], leftover: '' } : { effects: [], outOfScope: oos, leftover: s };
  }

  // a player who moves cards ("each opponent mills two cards", "target player draws a card"): the grammar first, as one
  // zone move with its player (grammar.js playerMove, the engine's move executor); the patterns when it can't read all
  if (!ctx.inGrammar && !ctx.noPlayerMove && PLAYER_MOVE.test(s)) {
    const refs = { ...(ctx.refs ?? {}) };
    const g = parseByGrammar(s, { ...ctx, refs }, c => parseSentence(c, { ...ctx, noGrammar: true, inGrammar: true, refs: undefined }));
    if (g && !g.outOfScope.length && g.effects.some(e => e.who && e.who !== 'self')) {
      Object.assign(ctx.refs ??= {}, refs);
      return { effects: g.effects, outOfScope: [], leftover: '', assumed: null };
    }
  }
  // the graveyard as a place to cast from or return from: whole sentences (src/profile/read/graveyard.js)
  const fromGy = readGraveyard(s, ctx);
  if (fromGy) return { effects: [fromGy].flat(), outOfScope: oos, leftover: '', assumed: null };
  // dice: "roll a d20", "roll two six-sided dice" (the result is a count for the sentences after it: refs.rolled)
  const die = s.match(/^(?:then )?roll (?:(a|two|three) )(?:d(\d+)|six-sided di(?:e|ce))( plus an additional six-sided die for each mana from treasures spent to activate this ability)?$/);
  if (die && (die[3] || /equal to the result|where x is the result/.test(ctx.next ?? '') || ctx.activated)) {
    (ctx.refs ??= {}).rolled = true;
    const dice = num(die[1]);
    return { effects: [{ do: 'rollDie', sides: die[2] ? +die[2] : 6, ...(dice > 1 ? { dice } : {}), ...(die[3] ? { perTreasure: true } : {}) }], outOfScope: oos, leftover: '', assumed: null };
  }
  // "if you rolled 6 or higher, instead create that token and a Treasure token": the extra one while the condition holds
  const plus = s.match(/^if ([^,]+), instead create (?:that token|those tokens) and (.+)$/), plusIf = plus && parseCondition(plus[1]);
  const extraTokens = plusIf ? readTokenMaker(`create ${plus[2]}`, ctx) : null;
  // (out-of-scope text in a token's own abilities is the card's out-of-scope text too)
  const tokenScope = list => { for (const e of list) oos.push(...(e.token?.outOfScope ?? []).filter(o => !playsItself(e.token, o)).map(o => ({ scope: o.scope, text: o.text }))); };
  if (extraTokens) tokenScope(extraTokens);
  if (extraTokens) return { effects: extraTokens.map(e => ({ ...e, condition: plusIf })), outOfScope: oos, leftover: '', assumed: null };
  if (/\bcreates? .*\btokens?\b/.test(s) && tokenLeavesAgain(ctx)) return { effects: [], outOfScope: oos, leftover: s, assumed: null };
  // "create two 1/1 ... tokens if an opponent controls more creatures than you": the condition after the sentence
  const late = s.match(/^((?:then )?create [^"]*?tokens?(?: [^"]*?)?) if ([^",]+)$/), lateIf = late && !/instead|\b(?:it|this way)\b/.test(s) && parseCondition(late[2]);
  if (lateIf && conditionFits(lateIf, ctx.when)) {
    const r = parseSentence(late[1], ctx);
    if (r.effects.length && !r.outOfScope.length && !r.leftover && !r.assumed && r.effects.every(e => !e.condition)) {
      const other = /^otherwise, /.test(ctx.next ?? '');
      if (other) (ctx.refs ??= {}).otherwise = lateIf;
      return { ...r, effects: r.effects.map(e => ({ ...e, condition: lateIf, ...(other ? { branch: 'if' } : {}) })) };
    }
  }
  // ("Otherwise, ..." right after it: while that condition doesn't hold)
  if (ctx.refs?.otherwise && /^otherwise, /.test(s)) {
    const not = { not: ctx.refs.otherwise };
    delete ctx.refs.otherwise;
    const r = parseSentence(s.slice(11), ctx);
    if (r.effects.length && !r.outOfScope.length && !r.leftover && !r.assumed && r.effects.every(e => !e.condition)) return { ...r, effects: r.effects.map(e => ({ ...e, condition: not, branch: 'else' })) };
  }
  // tokens the patterns don't read whole (src/profile/read/tokenmakers.js)
  const made = /\bcreates? /.test(s) && !plainTokens(s) && !(ctx.perPlayer && /^target player /.test(s)) ? readTokenMaker(s, ctx) : null;
  if (made) tokenScope(made);
  if (made) return { effects: made, outOfScope: oos, leftover: '', assumed: null };
  // the sentence patterns, in running order (src/profile/read/*.js)
  const sent = { s, ctx, go, out, found, covered, oos, mark, goAt, oosAt };
  readFlow(sent);
  readLayers(sent);
  readFlowMore(sent);
  readSearch(sent);
  readRecursion(sent);
  readTokens(sent);
  readAttach(sent);
  readFollowUps(sent);
  readZones(sent);
  readCosts(sent);
  readCounters(sent);
  readControl(sent);
  readStatics(sent);
  readPump(sent);
  readPrevent(sent);
  readLife(sent);
  readTable(sent);
  // two patterns each built an effect from the same words, with an "or" between them: one of two alternatives is read
  // as both ("create a Food token or a Treasure token")
  const built = goAt.filter(g => g.items.some(e => e.do));
  for (let i = 0; i < built.length; i++) for (let j = i + 1; j < built.length; j++) {
    const [x, y] = [built[i], built[j]], text = s.slice(Math.min(x.a, y.a), Math.max(x.b, y.b));
    if (x.a < y.b && y.a < x.b && / or /.test(text)) swallowed.push({ kind: 'alternative', text: text.trim() });
  }
  found.sort((a, b) => a.i - b.i);
  let effects = found.map(x => x.e);
  const settle = () => {
    // leftover: uncovered text with words that carry meaning
    let left = '';
    for (let i = 0; i < s.length; i++) left += covered[i] ? ' ' : s[i];
    const words = left.replace(/\{[^}]+\}/g, ' ').split(/[^a-z'+\-/0-9]+/).filter(w => w && !STOP.has(w) && !/^[\d+\-/]+$/.test(w));
    // (a condition made of stop words only, "if x is 10 or more,", still carries meaning)
    let leftover = words.length || /^\s*(?:then )?(?:if|as long as|unless) +[^\s,~][^,~]*,?\s*$/.test(left) ? left.replace(/\s+/g, ' ').trim() : '';
    // a bare condition ("if you do,", "if the discarded card was a creature card,") belongs to whatever follows it
    let assumed = null;
    if (/^(?:then )?(?:if|as long as|unless) [^,]*,?$/.test(leftover) && (effects.length || oos.length)) {
      if (!effects.length) oos.push({ scope: oos[oos.length - 1].scope, text: leftover });
      else if (/^if you do,?$/.test(leftover) && ctx.refs?.pendingPay) {
        // "you may pay {1}. if you do, draw a card": the payment of the sentence before belongs to these effects (as in
        // grammar.js parseClause: the first effect pays, the others follow it)
        effects.forEach((e, k) => Object.assign(e, k ? { ifPaid: true } : { payCost: ctx.refs.pendingPay }));
        ctx.refs.pendingPay = null;
      } else if (!/^if you do(?:n't)?,?$/.test(leftover)) {
        // ("discard a card unless you attacked this turn": the effect happens while the condition doesn't hold, `not`)
        const unless = leftover.match(/^unless (.+?),?$/);
        const read = unless ? (parseCondition(unless[1]) ? { not: parseCondition(unless[1]) } : null) : parseCondition(leftover);
        // (about the event's own spell or permanent: only where the event has one)
        const c = conditionFits(read, ctx.when) ? read : null;
        if (c) for (const e of effects) e.condition ??= c;
        // "if you're the monarch, create a 4/4 angel instead": replaces the effect before it while the condition holds
        if (c && effects[0].condition === c && /\binstead\.?$/.test(s.trim())) effects[0].replacesPrevious = true;
        else if (c) { /* read */ }
        else assumed = leftover.replace(/,$/, '');
      }
      leftover = '';
    }
    // "that much" / "that many" in a trigger on an event with an amount: the life gained, the counters put, the damage dealt
    const AMOUNT_EVENTS = ['youGainLife', 'countersPut', 'combatDamage', 'dealtDamage', 'youDiscard', 'permanentEnters', 'opponentLosesLife', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'youCombatDamage', 'youCombatDamageEach', 'youAttack'];   // (discard and enter: one event per card, each amount 1)
    const fromEvent = AMOUNT_EVENTS.includes(ctx.when) && /\bthat (?:much|many)\b/.test(s) ? { count: 'eventAmount' } : null;
    // "discard your hand, then draw that many cards (plus one)": what the earlier effect of the sentence moved
    const fromMove = fromEvent && ctx.when !== 'youAttack' ? null : thatManyMoved(s, found.find(f => ['discard', 'move'].includes(f.e.do))?.e);
    const spec = found.some(f => f.e.n === 'variable' || (f.e.n === 'X' && /where x is/.test(s))) ? countIn(s) ?? (ctx.when === 'youAttack' ? fromMove ?? fromEvent : fromEvent ?? fromMove) : null;
    // ("gain 4 life for each ...", "create two tokens for each ...": a number before "for each" multiplies the count)
    const perEach = f => {
      const at = s.indexOf('for each', f.i);
      const w = at > f.i ? s.slice(f.i, at).match(/(?<![+/{\-\d])\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\b(?![/+}\d])/)?.[1] : null;
      return w && num(w) > 1 ? { ...spec, mult: num(w) * (spec.mult || 1) } : spec;
    };
    if (spec) for (const f of found) if (f.e.n === 'variable' || (f.e.n === 'X' && /where x is/.test(s))) { f.e.n = f.e.n === 'variable' && /^for each/.test(s.match(/(?:for each|equal to|where x is) /)?.[0] ?? '') ? perEach(f) : spec; delete f.e.note; }
    // the count phrase itself, once read, is not left over ("you draw X cards and lose X life, where X is the number of ...")
    if (spec && leftover && !leftover.replace(/,?\s*where x is [^.]*$/, '').replace(/^[\s,]*(?:and|then)?[\s,]*$/, '').trim()) leftover = '';
    // ("for each nontoken creature destroyed this way, create ...": words of the count phrase that are left over)
    const phrase = spec && s.match(/(?:for each|equal to|where x is) [^.,;]+/)?.[0];
    if (phrase && leftover && leftover.split(/[\s,]+/).filter(Boolean).every(w => phrase.split(' ').includes(w))) leftover = '';
    // (a "non-..." filter inside the count phrase is carried by the count: not dropped)
    if (phrase) for (let i = swallowed.length - 1; i >= 0; i--) if (swallowed[i].kind === 'filter' && phrase.includes(swallowed[i].text) && JSON.stringify(spec).includes('"non')) swallowed.splice(i, 1);
    // "where X is <a count that can't be read>": not the X paid for the spell, so a variable amount (not modeled exactly)
    if (!spec && /where x is/.test(s)) for (const f of found) if (f.e.n === 'X') f.e.n = 'variable';
    return { leftover, assumed };
  };
  let { leftover, assumed } = settle();
  // not fully read: try the sentence as clauses with a grammar (grammar.js), with the patterns above as clause readers
  if (leftover && !ctx.noGrammar) {
    const g = parseByGrammar(s, ctx, c => parseSentence(c, { ...ctx, noGrammar: true, inGrammar: true, refs: undefined }));
    if (g) return { effects: g.effects, outOfScope: g.outOfScope, leftover: '', assumed: null };
  }
  // still not read: a piece the patterns above cut off (a subject, a list tail, "twice") joins the piece next to it (not
  // inside the grammar's clauses: the grammar puts the sentence together itself)
  if (leftover && !ctx.inGrammar && joinDangling(s, covered, goAt, oosAt, found)) {
    found.sort((a, b) => a.i - b.i);
    effects = found.map(x => x.e);
    ({ leftover, assumed } = settle());
  }
  if (!ctx.noGrammar) remember(ctx, effects);
  return { effects, outOfScope: oos, leftover, assumed, swallowed };
}

// Pieces of a sentence the patterns cut off. The patterns of parseSentenceOnce mostly start at the verb or stop at the
// first noun, so what stands before or after them is left over on its own: the subject ("target attacking creature" |
// gets +1/+0), the head or tail of a list ("you may tap or" | untap target creature, sacrifice a creature | "or
// enchantment"), the rest of a clause ("~ attacks" | "that player this combat if able"), a repeat ("investigate" |
// "twice"). Such a piece belongs to the out-of-scope piece it touches (only spaces or a comma between): that piece takes
// it in, so the whole clause is out of scope together. A repeat after a simulated effect repeats the effect. A piece with
// a verb of its own is a clause of its own and stays left over (unless it is a list head or tail: "or discard a card", "and gains flying"; not an "and" that puts, draws,
// searches, creates, returns or adds: that is an effect of its own).
// Returns whether anything changed.
const CLAUSE_VERB = /\b(?:draws?|discards?|sacrifices?|destroys?|exiles?|creates?|puts?|returns?|search(?:es)?|gains?|loses?|deals?|adds?|pays?|casts?|counters?|mills?|scry|surveil|untaps?|taps?|fights?|attacks?|blocks?|gets?|get|has|have|is|are|was|were|enters?|dies|chooses?|choose|becomes?|looks?|reveals?|shuffles?|cop(?:y|ies)|transforms?|investigate|proliferate|explores?|connives?|may|can|can't|would|does|did)\b/;
const LEADS_WITH_VERB = new RegExp(`^(?:${CLAUSE_VERB.source.slice(2, -2)}|can't|doesn't|don't)\\b`);
const RESOURCE_VERB = /\b(?:puts?|draws?|search(?:es)?|creates?|returns?|adds?)\b/;
function joinDangling(s, covered, goAt, oosAt, found) {
  const runs = [];
  for (let i = 0; i < s.length;) {
    if (covered[i]) { i++; continue; }
    let j = i;
    while (j < s.length && !covered[j]) j++;
    runs.push([i, j]);
    i = j;
  }
  const touch = (a, b) => /^[\s,]*$/.test(s.slice(a, b));
  let changed = false;
  for (const [ra, rb] of runs) {
    let text = s.slice(ra, rb);
    const lead = text.length - text.replace(/^[\s,]+/, '').length;
    text = text.replace(/^[\s,]+/, '').replace(/[\s,]+$/, '');
    if (!text.split(/[^a-z'+\-/0-9]+/).some(w => w && !STOP.has(w) && !/^[\d+\-/]+$/.test(w))) continue;   // only small words
    if (/^[a-z][a-z' ]*(?: \w+)? ?—/.test(text)) continue;   // a keyword or ability word with its cost ("flashback—{1}{u}")
    let a = ra + lead, b = a + text.length;
    // (an interaction piece stays as it is: it is read again by its exact wording, "destroy up to one target creature
    // ...", "spell can't be countered")
    const before = oosAt.filter(p => p.b <= a && touch(p.b, a) && p.o.scope !== 'interaction').sort((x, y) => y.b - x.b)[0];
    const after = oosAt.filter(p => p.a >= b && touch(b, p.a) && p.o.scope !== 'interaction').sort((x, y) => x.a - y.a)[0];
    const goBefore = goAt.filter(p => p.b <= a && touch(p.b, a) && p.items.length).sort((x, y) => y.b - x.b)[0];
    // a repeat: "investigate twice", "proliferate twice"
    if (/^twice$/.test(text) && goBefore && !before) {
      for (const e of goBefore.items) {
        if (typeof e.n === 'number') e.n *= 2;
        else found.push({ i: goBefore.a + 0.5, e: structuredClone(e) });
      }
      for (let i = a; i < b; i++) covered[i] = 1;
      changed = true;
      continue;
    }
    // "and" with a verb that moves cards or makes resources starts an effect of its own ("and put it into your hand",
    // "search your library for a card and"); it stays left over, so it is not hidden as out of scope. "and gains
    // flying" or "and discards a card" go on with the out-of-scope clause; "or" with a verb is an alternative.
    const andClause = (/^and(?:\/or)? /.test(text) || / and$/.test(text)) && RESOURCE_VERB.test(text);
    const tail = !andClause && /^(?:or|and|and\/or) /.test(text);
    const head = !andClause && / (?:or|and)$/.test(text);
    // a subject: the part after the last comma of the piece, without a verb of its own ("you may have target creature" |
    // get +2/+0: "have" belongs to the piece after it)
    const cut = Math.max(text.lastIndexOf(', '), text.lastIndexOf(': '), text.lastIndexOf('— '));
    const subj = cut >= 0 ? text.slice(cut + 2) : text;
    const bare = !tail && !head && !CLAUSE_VERB.test(subj.replace(/^you may have /, ''));
    let into = null, side = null;
    if (tail && before) { into = before; side = 'before'; }
    else if (head && after) { into = after; side = 'after'; }
    // (a piece that ends in a comma, "for each creature destroyed this way,", only joins a piece without a subject: one
    // with its own subject, "its controller creates ...", is read by its wording)
    else if (bare && after && (LEADS_WITH_VERB.test(s.slice(after.a).trim()) || (!before && !/,\s*$/.test(s.slice(ra, rb))))) {
      into = after; side = 'after';
      // what stands before the subject goes along when it isn't an effect of its own: a duration ("until your next
      // turn,"), a condition or alternative ("otherwise,", "rather than pay this spell's mana cost,"), a cost ("tap
      // enchanted land:"); a piece with a verb of its own stays left over
      const pre = text.slice(0, cut);
      if (cut >= 0 && CLAUSE_VERB.test(pre) && text[cut] !== ':' && !/^(?:if|unless|as long as|for as long as|otherwise|rather than|instead|until|during)\b/.test(pre)) a += cut + 2;
    }
    else if (bare && before && cut < 0 && !/[,]/.test(s.slice(before.b, a))) { into = before; side = 'before'; }
    if (!into) continue;
    if (side === 'before') into.b = b; else into.a = a;
    into.o.text = s.slice(into.a, into.b).trim();
    for (let i = a; i < b; i++) covered[i] = 1;
    changed = true;
  }
  return changed;
}

// Effects that span several sentences, matched on a whole ability before it is split into sentences.
// Returns { effects, rest } where rest is the text that still needs sentence-by-sentence parsing.
const REST = "(?:on the bottom of your library(?: in (?:any|a random) order)?|into your graveyard)";

// Cards from the top of another player's library, and what we may do with them (the engine's opponentCards):
// "<player> exiles the top N cards of their library" / "exile the top N cards of <player>'s library" / "<player> exiles
// cards from the top of their library until they exile a <type> card" / "look at the top N cards of <player>'s library,
// exile one of them face down, then put the rest ...", then optionally "(until ...,) you may cast/play that card / those
// cards / spells from among them (this turn | until end of turn | for as long as it remains exiled) (, and you may spend
// mana as though it were mana of any color to cast it) (without paying its mana cost)". Without a permission the cards
// are only exiled (keep: 0); without a duration, a spell is cast right away or not at all (until: 'now').
const OPP_WHO = "(?:target opponent|each opponent|that player|defending player|target player|each player)";
const OPP_WHOSE = "(?:target opponent's|each opponent's|that player's|defending player's|target player's|each player's)";
const OPP_TYPE = "(?:nonland|instant or sorcery|instant|sorcery|creature|artifact|enchantment|noncreature)";
const ANY_MANA = "(?:you may spend mana as though it were mana of any (?:color|type)|mana of any type can be spent)";
const OPP_FREE = " without paying (?:its|their) mana costs?";
const OPP_PERMIT = `(?:(?<before>until end of turn|until the end of your next turn|this turn|for as long as (?:it|that card) remains exiled), )?you may (?:look at and )?(?<verb>cast|play|play lands and cast)`
  + ` (?<obj>it|that card|those cards|them|the exiled (?:nonland )?cards?|cards exiled this way|those nonland cards|(?:spells|a spell|any number of spells|up to (?<upTo>\\w+) spells|an? (?:instant or sorcery|instant|sorcery|creature|noncreature) spell)(?: with mana value (?<maxMv>\\w+) or less)? from among (?:them|those cards|those (?:nonland|exiled) cards|(?:the nonland )?cards exiled this way|the exiled cards|the revealed cards))`
  + `(?<free0>${OPP_FREE})?(?<dur> this turn| until end of turn| until the end of your next turn| for as long as (?:it|they|that card|those cards) remains? exiled)?`
  + `(?<mana>,? and ${ANY_MANA} to cast (?:it|that spell|them|those spells))?(?<free>${OPP_FREE})?`;
const OPP_SOURCES = [
  `(?:(?<who>${OPP_WHO}) exiles the top (?:(?<n>\\w+) cards|card) of their library|exile the top (?:(?<n2>\\w+) cards|card) of (?<whose>${OPP_WHOSE}) library)(?: face down)?`,
  `(?<who>${OPP_WHO}) exiles cards from the top of their library until they (?:exile an? (?<type>${OPP_TYPE}) card|have exiled cards with total mana value (?<total>\\w+) or greater this way)`,
  `look at the top card of (?<whose>${OPP_WHOSE}|their) library,? (?:and|then) exile (?:it|those cards|that card)(?: face down)?`,
  `(?<who>${OPP_WHO}) reveals the top (?<n>\\w+) cards of their library`,
  `look at the top (?<n>\\w+) cards of (?<whose>${OPP_WHOSE}) library,? (?:and )?exile one of them(?: face down)?,? (?:and |then )*put the rest (?<rest>on the bottom of (?:that|their) library(?: in a random order)?|into (?:their|that player's) graveyard)`,
  `look at the top (?<n>\\w+) cards of (?<whose>${OPP_WHOSE}) library\\. exile one of them face down and put (?<rest>the other|the rest) on the bottom of that library`,
];
const OPP_TAIL = `(?:\\.? (?<thenRest>(?:then )?(?:that player |they )?puts? (?:the exiled cards that weren't cast this way on the bottom of (?:their|that) library in a random order|the rest (?<restGy>into their graveyard)))`
  + `|\\. (?<ifCast>if you cast a spell this way, ${ANY_MANA} to cast (?:it|that spell)))?`;
const OPP_LIBRARY = OPP_SOURCES.map(src => new RegExp(`${src}(?:(?:\\.|,? then| and) (?:if it's an? (?<ifType>${OPP_TYPE}) card, )?${OPP_PERMIT})?${OPP_TAIL}\\.?`, 'g'));
const LINKED_PLAY = new RegExp(`^(?:(?:during your turn, |until end of turn, )?you may (?:play lands and cast spells|play cards|cast spells) from among cards exiled with ~|(?:during your turn, )?you may play cards exiled with ~|you may look at cards exiled with ~, and you may play lands and cast spells from among those cards)(?:, and ${ANY_MANA} to cast (?:those spells|them|it))?$|^if you cast a spell this way, ${ANY_MANA} to cast it$`);
function opponentLibraryCards(body) {
  const effects = [];
  let rest = body;
  for (const re of OPP_LIBRARY) rest = rest.replace(re, (...args) => {
    const whole = args[0], g = args.at(-1), at = args.at(-3), str = args.at(-2);
    if ((str.slice(0, at).split('"').length - 1) % 2 === 1) return whole;     // inside quotes: an ability granted to something else
    const n = g.n ?? g.n2;
    const look = n === undefined ? 1 : n === 'x' ? 'X' : num(n);
    if (look === null) return whole;
    const whoText = g.who ?? g.whose;
    const who = /target/.test(whoText) ? 'target' : /each player/.test(whoText) ? 'all' : /each/.test(whoText) ? 'each' : 'that';
    const total = g.total ? num(g.total) : null;
    if (g.total && total === null) return whole;
    const e = { do: 'opponentCards', zone: 'library', who, ...(g.type ? { revealUntil: true } : total ? { total } : { look }) };
    const type = g.type ?? g.ifType;
    if (type && type !== 'nonland') e.filter = { type };
    const spellType = g.obj?.match(/^an? (instant or sorcery|instant|sorcery|creature|noncreature) spell/)?.[1];
    if (spellType) e.filter = { type: spellType };
    e.rest = g.rest ? (/graveyard/.test(g.rest) ? 'graveyard' : 'bottom') : 'exile';
    if (g.thenRest) e.rest = g.restGy ? 'graveyard' : 'bottom';
    else if (/ reveals the top /.test(whole)) return whole;     // revealed cards stay in the library: where the rest goes must be read
    if (!g.verb) { e.keep = 0; effects.push(e); return ' '; }       // only exiled: nothing of theirs to cast
    e.keep = g.upTo ? num(g.upTo) ?? 1 : g.rest || /^(?:it|that card|the exiled (?:nonland )?card\b|a spell|an? )/.test(g.obj) ? 1 : 'all';
    if (g.maxMv) e.maxMv = g.maxMv === 'x' ? 'X' : num(g.maxMv);
    if (e.maxMv === null) return whole;
    if (g.verb !== 'cast') e.play = true;
    if (g.free || g.free0) e.free = true;
    if (g.mana || g.ifCast) e.anyMana = true;
    const d = `${g.before ?? ''} ${g.dur ?? ''}`;
    e.until = /as long as/.test(d) ? 'always' : /next turn/.test(d) ? 'nextTurn' : /turn/.test(d) ? 'thisTurn' : 'now';
    effects.push(e);
    return ' ';
  });
  // a free cast of one of those cards, later in the same ability ("if you're the monarch, until end of turn, you may cast a
  // spell from among cards exiled with ~ without paying its mana cost"): the engine's freeCastExiled
  if (effects.some(e => e.keep)) rest = rest.replace(LINKED_FREE, (whole, cond) => {
    const condition = cond ? parseCondition(cond) : null;
    if (cond && !condition) return whole;
    effects.push({ do: 'freeCastExiled', ...(condition ? { condition } : {}) });
    return ' ';
  });
  return { effects, rest };
}
const CAST_EXILED = new RegExp(`^you may cast that card for as long as it remains exiled(?:, and ${ANY_MANA} to cast (?:it|that spell))?$`);
const LINKED_FREE =/(?:if ([^,.]+), )?until end of turn, you may cast a spell from among cards exiled with ~ without paying its mana cost\.?/g;
// Cards from another player's hand (the engine's opponentCards with zone 'hand'), read as one reader along the axes of a
// hand as a source: who (target / each / that player), the action on the hand (look at it, they reveal it, or they
// choose cards from it), the pick (who picks: you or they; how many; a type or mana value filter), and then either an
// outcome for the picked card (that player discards it, you exile it - "until ~ leaves the battlefield" or not -, they
// put it on the bottom of their library; "then draws a card") or a permission (cast a spell from among those cards
// free; exile them all and play them while exiled). "that card" / "those cards" / "from it" / "from among them" are
// the cards of the earlier sentence.
//   { do: 'opponentCards', zone: 'hand', who, chooser: 'you'|'they', pick: n|'X'|'all', filter, to: 'graveyard'|'exile'|'bottom',
//     redraw, keep (0: nothing for us), free, anyMana, play, until }
const HAND_WHOSE = "(?<whose>target opponent's|target player's|that player's|an opponent's|each opponent's|defending player's)";
const HAND_WHO = "(?<who>target opponent|target player|each opponent|that player|defending player|they)";
const HAND_SOURCE = `(?:(?:you may )?look at ${HAND_WHOSE} hand|${HAND_WHO} reveals? (?:their|his or her) hand)`;
const HAND_COUNT = "(?<count>a|an|one|up to one|two|up to two|x|up to x)";
const HAND_PICK = `(?:you (?<may>may )?)?choose ${HAND_COUNT} (?<filt>[a-z, ]*?) ?cards?(?: with mana value (?<mv1>\\w+) or (?<dir1>less|greater))? from (?:it|them|their hand|that player's hand)(?: with mana value (?<mv>\\w+) or (?<dir>less|greater))?`;
const HAND_JOIN = "(?:\\.|,|,? and|,? then)(?: if you do,)?(?: then)? ";
const HAND_OUTCOME = `(?:(?<discard>(?:that player|they|the player|its owner) discards? (?:that card|those cards|it|them|the chosen cards?))`
  + `|(?<exile>(?:(?:that player|they) exiles? |exile )(?:that card|those cards|it|them)(?<leaves> until ~ leaves the battlefield)?)`
  + `|(?<bottom>(?:that player|they) (?:reveals the chosen card, )?puts? (?:the chosen card|that card|it) on the bottom of their library)`
  + `|(?<shuffle>(?:that player|they) shuffles? (?:that card|the chosen card|it) into their library)`
  + `|(?<top>put (?:that card|the chosen card|it) on top of (?:that player's|their) library))`
  + `(?<redraw>,? then draws? a card)?`;
const HAND_EXILE = `you may exile (?<count2>a|an|up to one) (?<filt2>[a-z, ]*?) ?card from (?:it|their hand)(?<leaves2> until ~ leaves the battlefield)?`
  + `(?<owner>\\. for as long as that card remains exiled, its owner may play it\\. a spell cast this way costs \\{\\d+\\} more to cast)?`;
const HAND_CAST = `(?:if you do, )?you may cast (?<castObj>a spell|an? (?:instant or sorcery|instant|sorcery|creature|noncreature) spell) from among (?:those cards|them|the revealed cards) without paying its mana cost`;
const HAND_ALL = `(?:exile all cards from ${HAND_WHOSE.replace('<whose>', '<whoseAll>')} hand(?<drawAll>, then (?:they|that player) draws? that many cards)?|${HAND_SOURCE} and exile those cards(?: face down)?)`;
const HAND_READERS = [
  // look / reveal, then you pick: an outcome for the card, or a permission
  new RegExp(`${HAND_SOURCE}${HAND_JOIN}(?:${HAND_PICK}${HAND_JOIN}${HAND_OUTCOME}(?:\\. ${OPP_PERMIT})?|${HAND_EXILE}|${HAND_CAST})\\.?`, 'g'),
  // all of the hand: "exile all cards from that player's hand, then they draw that many cards" / "look at ... hand and exile those cards"
  new RegExp(`${HAND_ALL}\\.? ${OPP_PERMIT}(?:\\. if you cast a spell this way, ${ANY_MANA} to cast it)?\\.?`, 'g'),
  // they pick: "target opponent chooses N cards from their hand. look at those cards. you may cast a spell from among them ..."
  new RegExp(`${HAND_WHO} chooses (?<theyCount>\\w+) cards? from their hand\\. look at those cards\\. ${HAND_CAST}\\.?`, 'g'),
  // the pick without a look first, then a discard ("target player discards two cards", "... at random", "... of their choice"):
  new RegExp(`(?<=^|\\. )${HAND_WHO} discards (?<discardN>a|one|two|three|four|x) cards?(?<random> at random)?(?:\\.(?= |$)|$)`, 'g'),
  // they pick and exile: "each opponent exiles a card from their hand (face down) (until ~ leaves the battlefield)(. you may play that card for as long as it remains exiled)"
  new RegExp(`(?:(?<=^|\\. )|, then )${HAND_WHO} exiles (?<theyExile>a|an) card from their hand(?: face down)?(?<leaves3> until ~ leaves the battlefield)?(?:\\. ${OPP_PERMIT})?(?:\\.(?= |$)|$)`, 'g'),
];
const handFilter = (text, mv, dir) => {
  const f = {};
  const t = (text ?? '').trim();
  if (t) {
    const o = parseObject(`a ${t} card`);
    if (!o?.filter) return null;
    Object.assign(f, o.filter);
  }
  if (mv) { const n = mv === 'x' ? 'X' : num(mv); if (n === null) return null; if (dir === 'less') f.maxMv = n; else if (n === 'X') return null; else f.minMv = n; }
  return f;
};
function opponentHandCards(body) {
  const effects = [];
  let rest = body;
  for (const re of HAND_READERS) rest = rest.replace(re, (...args) => {
    const whole = args[0], g = args.at(-1), at = args.at(-3), str = args.at(-2);
    if ((str.slice(0, at).split('"').length - 1) % 2 === 1) return whole;     // inside quotes: an ability granted to something else
    const whoText = g.who ?? g.whose ?? g.whoseAll ?? 'that player';
    const who = /target|an opponent/.test(whoText) ? 'target' : /each/.test(whoText) ? 'each' : 'that';
    const e = { do: 'opponentCards', zone: 'hand', who };
    if (g.theyExile) {                                      // they exile a card of their choice: ours to play only with a permission
      if (g.who === 'they') return whole;
      Object.assign(e, { chooser: 'they', pick: 1, to: 'exile', keep: 0 });
      if (g.verb) {
        Object.assign(e, { keep: 'all', ...(g.verb !== 'cast' ? { play: true } : {}), ...(g.free || g.free0 ? { free: true } : {}), ...(g.mana ? { anyMana: true } : {}) });
        const d = `${g.before ?? ''} ${g.dur ?? ''}`;
        e.until = /as long as/.test(d) ? 'always' : /next turn/.test(d) ? 'nextTurn' : /turn/.test(d) ? 'thisTurn' : 'now';
      }
    } else if (g.discardN) {                                       // they discard N (their choice, or at random)
      if (g.who === 'they') return whole;                   // ("they": not always a player of the event)
      Object.assign(e, { chooser: g.random ? 'random' : 'they', pick: g.discardN === 'x' ? 'X' : num(g.discardN), to: 'graveyard', keep: 0 });
    } else if (g.theyCount) {                               // they choose N, you may cast one of them
      Object.assign(e, { chooser: 'they', pick: g.theyCount === 'x' ? 'X' : num(g.theyCount), keep: 1, free: true, until: 'now' });
    } else if (g.castObj && !g.count && !g.count2) {          // you may cast a spell from among the hand
      const type = g.castObj.match(/^an? (.+) spell$/)?.[1];
      Object.assign(e, { keep: 1, free: true, until: 'now', ...(type ? { filter: { type } } : {}) });
    } else if (g.count2) {                                  // you may exile a card from it
      const filter = handFilter(g.filt2);
      if (!filter) return whole;
      Object.assign(e, { chooser: 'you', pick: 1, filter, to: 'exile', keep: 0 });
    } else if (g.count) {                                   // you choose: an outcome, maybe a permission after it
      const filter = handFilter(g.filt, g.mv ?? g.mv1, g.dir ?? g.dir1);
      if (!filter) return whole;
      const pick = /x/.test(g.count) ? 'X' : num(g.count.replace('up to ', ''));
      if (pick === null) return whole;
      Object.assign(e, { chooser: 'you', pick, filter, to: g.discard ? 'graveyard' : g.exile ? 'exile' : g.shuffle ? 'library' : g.top ? 'top' : 'bottom', keep: 0 });
      if (g.redraw) e.redraw = true;
      if (g.verb) {
        if (!g.exile) return whole;
        Object.assign(e, { keep: 1, ...(g.verb !== 'cast' ? { play: true } : {}), ...(g.free ? { free: true } : {}), ...(g.mana ? { anyMana: true } : {}) });
        const d = `${g.before ?? ''} ${g.dur ?? ''}`;
        e.until = /as long as/.test(d) ? 'always' : /next turn/.test(d) ? 'nextTurn' : /turn/.test(d) ? 'thisTurn' : 'now';
      }
    } else if (g.verb) {                                    // all of the hand, exiled, then a permission
      Object.assign(e, { pick: 'all', keep: 'all', ...(g.verb !== 'cast' ? { play: true } : {}), ...(g.free ? { free: true } : {}), ...(g.mana || /if you cast a spell this way/.test(whole) ? { anyMana: true } : {}) });
      if (g.drawAll) e.redraw = true;
      const d = `${g.before ?? ''} ${g.dur ?? ''}`;
      e.until = /as long as/.test(d) ? 'always' : /next turn/.test(d) ? 'nextTurn' : /turn/.test(d) ? 'thisTurn' : 'now';
    } else return whole;
    effects.push(e);
    return ' ';
  });
  return { effects, rest };
}
// Cards from another player's graveyard (the engine's opponentCards with zone 'graveyard'), along the same axes: who
// (that player / target opponent / each opponent, "for each opponent, ... that player's graveyard"; "a graveyard": any
// graveyard, ours included), who picks (you: "target <card>", or they: "target opponent chooses a <card> in their
// graveyard"), and the use: put it onto the battlefield under your control, or cast it (free, mana of any type, this turn;
// "if a spell cast this way would be put into a graveyard, exile it instead").
//   { do: 'opponentCards', zone: 'graveyard', who, filter, keep, to: 'battlefield' | (cast: free, anyMana, until), chooser, exileAfter }
const GY_WHOSE = "(?<whose>that player's|target opponent's|an opponent's|each opponent's|defending player's|target player's|their)";
const GY_CARD = "(?<filt>[a-z ,-]*?) ?(?:card|spell)(?: with mana value (?<mv>\\w+) or (?<dir>less|greater))?";
const GY_FROM = `from (?:${GY_WHOSE} graveyard|(?<anyGy>a graveyard))`;
const GY_EXILE_AFTER = "(?<exileAfter>\\. if (?:a spell cast this way|that spell) would be put into (?:a|their) graveyard, exile it instead)?";
const GY_READERS = [
  // you pick, onto the battlefield: "(for each opponent,) (you may) put (up to one) target creature card from that player's graveyard onto the battlefield under your control"
  new RegExp(`(?:(?<forEach>for each opponent), )?(?:you may )?put (?:up to one )?target ${GY_CARD} ${GY_FROM} onto the battlefield under your control\\.?`, 'g'),
  // they pick: "target opponent puts a creature card of their choice from their graveyard onto the battlefield under your
  // control" / "each opponent chooses a creature card in their graveyard. put those cards onto the battlefield under your control"
  new RegExp(`(?<who>target opponent|each opponent) (?:puts an? ${GY_CARD} of their choice from their graveyard onto the battlefield under your control|chooses an? ${GY_CARD.replace(/<(filt|mv|dir)>/g, '<$12>')} in their graveyard\\. put (?:that card|those cards) onto the battlefield under your control)\\.?`, 'g'),
  // you cast: "(for each opponent,) (then) you may cast (up to one) target <card> / a <type> spell from <whose> graveyard (this
  // turn)(, and mana of any type can be spent ...)( without paying its mana cost)"
  new RegExp(`(?:(?<forEach>for each opponent), )?(?:,? ?then )?you may cast (?:up to one )?(?:target |an? )?${GY_CARD} (?:from (?<eachGy>each opponent's) graveyard|${GY_FROM})(?<dur> this turn)?(?<mana>,? and ${ANY_MANA} to cast (?:it|that spell))?(?<free>${OPP_FREE})?${GY_EXILE_AFTER}\\.?`, 'g'),
  // you exile, then cast: "(then) you may exile a creature card from each graveyard. until end of turn, you may cast spells
  // from among cards exiled with ~(, and you may spend mana as though ...)" (each graveyard: the opponents' ones are read)
  // (without the permission: only exiled; a linked permission on another line or chapter reads it, LINKED_PLAY)
  new RegExp(`(?:,? ?then )?(?:you may )?exile an? ${GY_CARD} from (?:(?<eachGy>each) graveyard|${GY_FROM})(?:\\. (?:(?<dur>until end of turn), )?(?<verb>you may cast) (?:spells from among cards exiled with ~|that card|it)(?<mana>,? and ${ANY_MANA} to cast (?:it|that spell|those spells))?(?<free>${OPP_FREE})?)?\\.?$`, 'g'),
  // others' cards in exile: "you may cast up to three spells from among face-up cards your opponents own from exile without paying their mana costs"
  new RegExp(`you may cast up to (?<upTo>\\w+) spells from among face-up cards your opponents own from exile${OPP_FREE}\\.?`, 'g'),
];
function opponentGraveyardCards(body) {
  const effects = [];
  let rest = body;
  for (const [i, re] of GY_READERS.entries()) rest = rest.replace(re, (...args) => {
    const whole = args[0], g = args.at(-1), at = args.at(-3), str = args.at(-2);
    if ((str.slice(0, at).split('"').length - 1) % 2 === 1) return whole;     // inside quotes: an ability granted to something else
    if (i === 4) {
      const n = num(g.upTo);
      if (!n) return whole;
      effects.push({ do: 'opponentCards', zone: 'exile', who: 'any', keep: n, free: true, until: 'now' });
      return ' ';
    }
    const filt = (g.filt ?? g.filt2 ?? '').replace(/^a /, '');
    if (/\b(?:your|you own)\b/.test(filt)) return whole;
    // (a creature card from "a graveyard" / "an opponent's graveyard": the reanimation reader's, read/recursion.js)
    if (i === 0 && !g.forEach && (g.anyGy || g.whose === "an opponent's") && /^(?:non-?\w+ )?creature$|^artifact or creature$|^legendary creature$/.test(filt)) return whole;
    const filter = handFilter(filt === 'spell' ? '' : filt, g.mv ?? g.mv2, g.dir ?? g.dir2);
    if (!filter) return whole;
    const whoText = g.who ?? g.whose ?? g.eachGy ?? '';
    const who = g.anyGy ? 'any' : g.forEach || /each/.test(whoText) ? 'each' : /target|an opponent/.test(whoText) ? 'target' : 'that';
    if (g.whose === 'their' && i !== 1) return whole;                    // "their graveyard" of an unnamed player
    const e = { do: 'opponentCards', zone: 'graveyard', who, keep: 1, ...(Object.keys(filter).length ? { filter } : {}) };
    if (i < 2) e.to = 'battlefield';
    if (i === 1) e.chooser = 'they';
    if (i === 3 && !g.verb && !g.eachGy) return whole;          // (an exile from one graveyard without a use: graveyard hate, read elsewhere)
    if (/^,? ?then /.test(whole) && at > 0) e.afterRest = true;     // ("each player mills four cards. then you may exile ...": after the mill)
    if (i === 3 && !g.verb) Object.assign(e, { keep: 0, pick: 1, to: 'exile' });
    else if (i >= 2) {
      if (g.free) e.free = true;
      if (g.mana) e.anyMana = true;
      if (g.exileAfter) e.exileAfter = true;
      e.until = g.free ? 'now' : 'thisTurn';         // (without a duration: cast while the ability resolves; read as this turn)
    }
    effects.push(e);
    return ' ';
  });
  return { effects, rest };
}
const MULTI = [
  // "Look at the top N cards of your library. Put one of them into your hand and the rest on the bottom ..."
  [new RegExp(`look at the top (\\w+) cards of your library\\. put (\\w+|up to \\w+|any number) of them into your hand and the (?:rest|other) ${REST}\\.?`, 'g'),
    m => ({ do: 'dig', look: num(m[1]), take: num(m[2].replace('up to ', '')) ?? m[2], rest: /graveyard/.test(m[0]) ? 'graveyard' : 'bottom' })],
  // "... you may reveal a creature card from among them and put it into your hand. Put the rest on the bottom ..."
  [new RegExp(`look at the top (\\w+) cards of your library\\. you may reveal (?:an? |up to (?:one|\\w+) )?([^.]*?) cards? from among them and put (?:it|them|that card|those cards) into your hand\\.(?: put the rest ${REST}\\.?)?`, 'g'),
    m => { const o = parseObject(`a ${m[2].trim()} card`); return o ? { do: 'dig', look: num(m[1]), take: 1, optional: true, filter: o.filter, rest: /graveyard/.test(m[0]) ? 'graveyard' : 'bottom' } : null; }],
  // "... you may put a land card from among them onto the battlefield tapped. Put the rest ..."
  [new RegExp(`look at the top (\\w+) cards of your library\\. you may put (?:a|up to \\w+) (?:basic )?land cards? from among them onto the battlefield( tapped)?\\.(?: put the rest ${REST}\\.?)?`, 'g'),
    m => ({ do: 'digLand', look: num(m[1]), tapped: !!m[2] })],
  // impulse draw: "Exile the top N cards of your library. (Until the end of your next turn,) you may play them (this turn)."
  [/exile the top (?:(\w+) cards|card) of your library(?:, then choose one of them)?\. (until (?:the )?end of (?:your next turn|turn), )?you may play (?:it|that card|them|those cards)( this turn| until (?:the )?end of (?:your next turn|turn))?\.?/g,
    m => ({ do: 'impulse', n: m[1] ? num(m[1]) : 1, until: /next turn/.test(m[0]) ? 'nextTurn' : 'thisTurn' })],
  // "reveal the top card of your library and put that card into your hand" (Dark Confidant)
  [/reveal the top card of your library and put (?:that card|it) into your hand\.?/g, () => ({ do: 'draw', n: 1 })],
];
function parseMulti(body, ctx) {
  const opp = opponentLibraryCards(body);
  const hand = opponentHandCards(opp.rest);
  const gy = opponentGraveyardCards(hand.rest);
  const effects = [...opp.effects, ...hand.effects, ...gy.effects];
  let rest = markFreeCasts(gy.rest, ctx);
  for (const [re, fn] of MULTI) {
    rest = rest.replace(re, (...m) => { const e = fn(m); if (!e) return m[0]; effects.push(e); return ' '; });   // null: left for the sentence parser
  }
  return { effects, rest: rest.replace(/\s+/g, ' ').trim() };
}

// Classifies leftover text: things we deliberately don't simulate in goldfish v1 go to out-of-scope.
// text that takes cards from an opponent's library, hand or graveyard (the cards you then may cast are theirs)
const OPPONENT_CARDS = /(?:an opponent's|target opponent's|each opponent's|their|that player's) (?:library|hand|graveyard)|from each graveyard|cards? (?:an opponent owns|your opponents own)|you don't own|(?:target opponent|each opponent|that player|an opponent) (?:reveals|exiles|chooses(?! one of (?:those|the) piles))|top (?:card|w+ cards) of (?:target opponent's|each opponent's|their) library/;

// what a spell or ability costs, not what it does: a cost reduction, an alternative cost, a pact's payment
const COST_CLAUSE = /^this (?:spell|ability) costs (?:\{\w+\}|\w+) less to (?:cast|activate)|rather than pay this spell's mana cost|^pay (?:\{\w+\})+$|^if you don't, you lose the game$/;

// ("them" / "they": that player; an intervening "if" in front is read by parseCondition, "if that player has two or
// fewer cards in hand" checked against that player)
const OPP_BODY = /^(?:(?:~ |it )?deals? (\w+) damage to (?:that player|them)|(?:that player|they) loses? (\w+) life)(?:,? and you gain \w+ life)?\.?$/;
// The moment of an opponent's action, whatever the body does (the engine raises it for each other player,
// Game.opponentEvent; "that player" in the body is that opponent). The action reads as the same event of ours: "an
// opponent casts their first noncreature spell each turn" as "you cast a noncreature spell" (parseEvent) with nth 1,
// "a creature an opponent controls dies" as "a creature you control dies". "during your turn": a condition
// (oppMomentCondition).
// a punisher's choice after a life loss or damage to that player: "unless they discard a card", "unless they sacrifice a
// creature of their choice" (read with the drain, src/profile/read/life.js)
const PUNISHER = /(?<=(?:loses? \w+ life|damage to that player)),? unless (?:that player|they) (?:sacrifices? (?:a|an) (?:nonland permanent|creature|permanent) of their choice|discards? (?:a|two|three) cards?)(?: or (?:sacrifices? (?:a|an) (?:nonland permanent|creature|permanent) of their choice|discards? (?:a|two|three) cards?))?/g;
const OPP_OF = { youCast: 'opponentCast', youDraw: 'opponentDraw', youDiscard: 'opponentDiscard', creatureDies: 'opponentCreatureDies' };
const NTH = { first: 1, second: 2, third: 3 };
// a condition about the event's own object ("if that spell's mana value is 5 or greater", "if it had counters on it") is
// only read in a trigger on that kind of event
const conditionFits = (c, when) => !(c?.subjectIs && when !== 'youCast') && !(c?.counters?.of === 'subject' && !['permanentLeaves', 'creatureDies', 'dies'].includes(when));
function oppEvent(cond) {
  if (/^each (?:opponent|other player)'s upkeep$/.test(cond)) return { when: 'opponentUpkeep', on: {} };
  if (/^each opponent's end step$/.test(cond)) return { when: 'opponentEndStep', on: {} };
  if (/^each (?:opponent|other player)'s draw step$/.test(cond)) return { when: 'opponentDrawStep', on: {} };
  if (/^an opponent plays a land$|^a land an opponent controls enters$/.test(cond)) return { when: 'opponentLandEnters', on: {} };
  // their permanents: "an artifact or creature an opponent controls enters (untapped)"
  const enters = cond.match(/^(an? (?:nontoken )?(?:creature|artifact|artifact or creature|creature or artifact|enchantment)) an opponent controls enters( untapped)?$/);
  if (enters) return { when: 'opponentPermanentEnters', on: { ...parseSubject(enters[1]), ...(enters[2] ? { untapped: true } : {}) } };
  if (/^an opponent loses life$/.test(cond)) return { when: 'opponentLosesLife', on: {} };      // ("that much": the amount)
  const c = cond.replace(/ during your turn$/, '');
  let m, nth = null, ours = null;
  if ((m = c.match(/^an opponent casts their (first|second|third) (.*?)spell each turn$/))) {
    nth = NTH[m[1]];
    ours = `you cast ${m[2] ? `a ${m[2]}` : 'a '}spell`;
  } else if ((m = c.match(/^an opponent casts (.+?spells?(?: with mana value \d+ or (?:greater|less))?)$/))) ours = `you cast ${m[1]}`;
  else if ((m = c.match(/^an opponent draws (a card|their (first|second|third) card each turn)( except the first one they draw in each of their draw steps)?$/))) {
    nth = m[2] ? NTH[m[2]] : null;
    ours = `you draw a card${m[3] ? ' except the first one you draw in each of your draw steps' : ''}`;
  } else if ((m = c.match(/^an opponent discards (.+)$/))) ours = `you discard ${m[1]}`;
  else if ((m = c.match(/^(?:a|an) ((?:nontoken )?(?:creature|artifact or creature|creature or planeswalker)) an opponent controls dies$/))) ours = `a ${m[1]} you control dies`;
  const ev = ours && parseEvent(ours);
  if (!ev || !OPP_OF[ev.when]) return null;
  const { yours, ...on } = ev.on;
  return { when: OPP_OF[ev.when], on: { ...on, ...(nth ? { nth } : {}) } };
}
const oppMomentCondition = cond => (/ during your turn$/.test(cond) ? { yourTurn: true } : null);
// "you may draw a card unless that player pays {1}", "that player may pay {2}. if the player doesn't, <body>": the
// opponent whose action it is may pay to stop it (Game.opponentPays decides). Returns the body without the payment and
// the amount, or null.
// ("{x}, where x is ~'s power": the card's power when it triggers)
function oppTax(body) {
  // "they may tap that permanent. if they don't, ...": their choice (Opponent and table: tapsForIt)
  const tap = body.match(/^they may tap that permanent\. if they don't, (.+)$/);
  if (tap) return { body: tap[1], tax: 'tapIt' };
  let m = body.match(/^(.+?),? unless (?:that player|they|he or she) pays? \{(\d+|x)\}(, where x is ~'s power)?\.?$/);
  if (m && (m[2] !== 'x' || m[3])) return { body: m[1], tax: m[2] === 'x' ? { count: 'power', of: 'self' } : +m[2] };
  m = body.match(/^(?:that player|they) may pay \{(\d+)\}\. if (?:the player|that player|they) (?:doesn't|don't|does not|do not), (.+)$/);
  return m ? { body: m[2], tax: +m[1] } : null;
}

// out-of-scope text whose subject includes you: each player (or each player's), all players, for each player, and
// "you <verb> ... you control/own" (src/profile/auto.js autoProfile: a gap, not out of scope)
const ALSO_YOU = /\b(?:each|all) players?\b|^(?:then )?you (?:sacrifice|destroy|exile|return|discard|put|shuffle)s? [^.]*\byou (?:control|own)\b/;
// ... where only damage to the players or their life is said ("deals 1 damage to each creature and each player",
// "each player's life total becomes 1"): life, out of scope as your own life is; and the shuffle after a search (a
// library is in random order already)
const SEARCH_SHUFFLE = /^(?:then )?each player who searched [^.]*shuffles$/;
const LIFE_ONLY = t => /\bdamage\b|\blife\b/.test(t) && !/\b(?:sacrifices?|destroys?|exiles?|discards?|returns?|search(?:es)?|creates?|draws?|mills?|shuffles?|gets? (?:a|an|\w+) (?:rad|poison)|votes?|chooses?|can't)\b/.test(t);

function scopeOf(text) {
  // "whenever a player taps an Island for mana, that player adds an additional {U}": you are a player too
  if (/whenever a player taps [^,]+ for mana, that player adds/.test(text)) return null;
  if (/\battack|\bblock|combat/.test(text)) return 'combat';
  if (/as though (?:it|they) had flash/.test(text)) return 'other';      // timing: no difference in goldfish
  if (/opponent|each player|that player|target player|defending player|any player|another player|the ring tempts you/.test(text)) return 'opponents';
  if (/leaves the battlefield/.test(text)) return 'interaction';
  if (/\byou gain life\b|\bgains? life\b|\blose(?:s)? life\b/.test(text)) return 'life';
  if (/\bis dealt damage\b|\bdeals? (?:combat |noncombat )?damage\b|\bdealt damage by\b/.test(text)) return 'combat';
  if (/\bcommit a crime\b|\bdon't own\b/.test(text)) return 'opponents';
  if (/\bis turned face up\b|\bface-down\b/.test(text)) return 'other';     // morph and disguise are never used: cards are cast face up
  return null;
}

// ---------- main ----------
// an Equipment or Aura that is no creature: "attach ~ to ..." puts it on a creature (src/profile/read/attach.js)
const attacherOf = p => (p.subtypes.includes('Equipment') || p.subtypes.includes('Aura')) && !p.types.includes('Creature');

export function autoProfile(card, { identity = [], isCommander = false } = {}) {
  const face = card.card_faces?.[0] ?? card;
  const typeLine = face.type_line ?? card.type_line ?? '';
  const [supertypes, subtypesRaw = ''] = typeLine.split(' — ');
  const types = supertypes.split(' ').filter(t => !['Legendary', 'Basic', 'Snow', 'World'].includes(t));
  const p = {
    name: card.name, qty: card.qty ?? 1, mv: card.cmc ?? 0, cost: parseCost(face.mana_cost ?? card.mana_cost),
    types, subtypes: subtypesRaw.split(' ').filter(Boolean), legendary: /Legendary/.test(supertypes), commander: isCommander,
    keywords: (card.keywords ?? []).map(k => k.toLowerCase()),
    // (a double-faced card has its power, toughness and loyalty on its front face)
    ...((card.power ?? face.power) !== undefined && (card.power ?? face.power) !== null ? { power: card.power ?? face.power, toughness: card.toughness ?? face.toughness } : {}),
    ...((card.loyalty ?? face.loyalty) ? { loyalty: card.loyalty ?? face.loyalty } : {}),
    ...((card.defense ?? face.defense) ? { defense: card.defense ?? face.defense } : {}),
    roles: [], effects: [], alt: {}, outOfScope: [], modeled: 'full', notes: [], source: 'auto',
  };
  if (card.unknown) { p.modeled = 'none'; p.notes.push('Unknown card: not found on Scryfall.'); return p; }

  const isLand = types.includes('Land');
  const isCreature = types.includes('Creature');
  const isSpellCard = types.includes('Instant') || types.includes('Sorcery');
  const state = { p, identity, unmodeled: [], modeledCount: 0, noManaCost: !isLand && (face.mana_cost ?? card.mana_cost ?? '') === '', mana: { produces: new Set(), amount: 0, cost: null, sick: isCreature },
    isLand, isCreature };

  if (isLand) {
    p.land = { produces: (card.produced_mana ?? []).slice().sort(), amount: 1, entry: 'untapped', needTypes: [], landTypes: p.subtypes.filter(t => ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'].includes(t)) };
    if (/Basic/.test(supertypes)) { p.roles = ['land']; return p; }
  }

  // faces: split/aftermath/adventure halves are parsed too; MDFC land backs become `backLand`
  const faces = card.card_faces ?? [card];
  parseFace(faces[0], card, state, { types });
  if (faces.length > 1) {
    const back = faces[1];
    if (card.layout === 'modal_dfc' && /Land/.test(back.type_line)) {
      const bt = (back.oracle_text || '').toLowerCase();
      p.backLand = {
        name: back.name, produces: [...new Set((bt.match(/add [^.]*/g) ?? []).flatMap(c => [...c.matchAll(SYM)].map(x => x[1].toUpperCase())))],
        entry: /you may pay \d life/.test(bt) ? 'shock' : /enters tapped/.test(bt) ? 'tapped' : 'untapped',
      };
      p.notes.push(`MDFC: the back (${back.name}) is a land (${p.backLand.produces.join('/')}, ${p.backLand.entry === 'shock' ? 'untapped for life' : p.backLand.entry}).`);
    } else if (['split', 'aftermath', 'adventure'].includes(card.layout)) {
      const backTypes = (back.type_line ?? '').split(' — ')[0].split(' ');
      const before = p.effects.length;
      parseFace(back, card, state, { types: backTypes, face: back.name });
      p.otherFace = { name: back.name, cost: parseCost(back.mana_cost), types: backTypes.filter(t => !['Legendary'].includes(t)) };
      for (const e of p.effects.slice(before)) e.face = back.name;
      if (card.layout === 'aftermath') p.notes.push(`${back.name} can only be cast from your graveyard (aftermath).`);
      if (card.layout === 'adventure') p.notes.push(`Adventure: cast ${back.name} first, then the creature from exile.`);
      if (card.layout === 'split') p.notes.push(`Split card: cast either half.`);
    } else if (card.layout === 'prepare') {
      // a prepare card: while the creature is prepared, you may cast a copy of the spell on the other face, which
      // unprepares it (an activated ability that needs the prepared state, at sorcery speed for a sorcery)
      const backTypes = (back.type_line ?? '').split(' — ')[0].split(' ');
      const before = p.effects.length;
      parseFace(back, card, state, { types: backTypes, face: back.name });
      const cost = parseCost(back.mana_cost);
      p.otherFace = { name: back.name, cost, types: backTypes };
      p.effects = [...p.effects.slice(0, before), ...p.effects.slice(before).map(e => {
        const { when, ...rest } = e;
        return { when: 'activated', requiresPrepared: true, ...(backTypes.includes('Sorcery') ? { sorcery: true } : {}), cost, ...rest, face: back.name };
      })];
      for (const e of p.effects) if (e.do === 'prepared') Object.assign(e, { spell: back.name, cost });
      p.notes.push(`Prepared: you may cast a copy of ${back.name} for ${back.mana_cost}; that unprepares it.`);
    } else if (card.layout === 'transform') {
      // the back face is a profile of its own; "transform ~" turns the permanent into it
      const bt = (back.oracle_text ?? '').toLowerCase();
      const produced = /add [^.]*one mana of any color/.test(bt) ? ['W', 'U', 'B', 'R', 'G'] : [...new Set((bt.match(/add [^.]*/g) ?? []).flatMap(c => [...c.matchAll(SYM)].map(x => x[1].toUpperCase())))];
      p.back = autoProfile({ name: back.name, type_line: back.type_line, oracle_text: back.oracle_text, mana_cost: '', cmc: card.cmc,
        keywords: card.keywords, power: back.power, toughness: back.toughness, loyalty: back.loyalty, produced_mana: produced,
        color_identity: card.color_identity, layout: 'normal' }, { identity });
      p.notes.push(`Transforms into ${back.name} (${back.type_line}): ${p.back.modeled === 'full' ? 'modeled' : 'partly modeled'}.`);
      if (p.back.modeled !== 'full') state.unmodeled.push(`back face ${back.name}: ${p.back.notes.filter(n => n.startsWith('Not modeled')).map(n => n.slice(13)).join('; ')}`);
    } else {
      p.notes.push(`Back face (${back.name}, ${back.type_line}) is not modeled in v1.`);
      state.unmodeled.push(`back face ${back.name}`);
    }
  }

  const { mana, unmodeled } = state;
  // a permission to cast from the graveyard whose cost no sentence gave (a cost that isn't read): not a free one
  for (const e of p.effects.filter(e => e.costUnread)) { p.effects.splice(p.effects.indexOf(e), 1); unmodeled.push('cast from the graveyard: the cost'); }
  // a spell that exiles itself as it resolves goes there, not back to the graveyard to be cast again (Game.resolveSpell)
  if (p.alt.graveyardCast && state.exilesItself) p.exilesItself = true;
  // (an additional cost that isn't read: cast again and again without it)
  if (p.alt.graveyardCast && unmodeled.some(t => /^as an additional cost/.test(t))) { delete p.alt.graveyardCast; unmodeled.push('cast from the graveyard: its additional cost'); }
  // ("if that spell doesn't target a creature you control, it costs {8} more to cast this way")
  if (unmodeled.some(t => /more to cast this way|this way costs/.test(t))) p.effects.splice(0, p.effects.length, ...p.effects.filter(e => e.do !== 'graveyardPermission'));
  // (an ability a Spacecraft only has with enough charge counters: station isn't played, so it never has it)
  if (p.alt.station) for (const e of p.effects.filter(e => e.do === 'playFromGraveyard')) { p.effects.splice(p.effects.indexOf(e), 1); unmodeled.push('cast from the graveyard: only with enough charge counters'); }
  // graveyard exile that wasn't followed by "create a copy" is just graveyard hate
  for (const e of p.effects) if (e.do === 'exileForCopy') Object.assign(e, { do: 'interaction', what: 'removal' });

  if (mana.amount || mana.produces.size) {
    if (isLand) p.land.produces = [...mana.produces].sort();   // parsed abilities beat Scryfall's produced_mana (lands that make any color of your commander's identity)
    else p.mana = { produces: [...mana.produces], amount: mana.amount, cost: mana.cost, sick: mana.sick && !p.keywords.includes('haste'),
      noUntap: mana.noUntap ?? false, ...(mana.oneShot ? { oneShot: true } : {}), ...(mana.onlyCommander ? { onlyCommander: true } : {}), ...(mana.onlyFor && (state.manaAbilities ?? 0) <= 1 ? { onlyFor: mana.onlyFor } : {}),
      ...(mana.perCounter ? { perCounter: mana.perCounter } : {}), ...(mana.perCount ? { perCount: mana.perCount } : {}),
      ...(mana.condition ? { condition: mana.condition } : {}), ...(mana.conditional ? { conditional: mana.conditional } : {}),
      ...(mana.fromLinked ? { fromLinked: true } : {}) };
    if (isLand && mana.onlyFor && (state.manaAbilities ?? 0) <= 1) p.land.onlyFor = mana.onlyFor;
    if (isLand && state.landConditional) p.land.conditional = state.landConditional;
    // (a later ability that makes the same colors freely: those are not restricted)
    const restrictedOnly = state.restricted?.produces.filter(c => !state.freeColors?.has(c)) ?? [];
    if (restrictedOnly.length) (isLand ? p.land : p.mana).restricted = { ...state.restricted, produces: restrictedOnly };
  }

  if (state.tapMana) p.tapMana = state.tapMana;

  // nuance notes
  for (const e of p.effects) {
    if (e.filter?.nonlegendary) p.notes.push('Nonlegendary targets only.');
    if (e.filter?.maxMv !== undefined) p.notes.push(`Only targets with MV ≤ ${e.filter.maxMv}.`);
    if (e.sticks === false) p.notes.push('Temporary: the creature leaves at end of turn.');
    if (e.symmetric) p.notes.push('Symmetric: opponents do the same (ignored in goldfish).');
    if (e.condition?.xAtLeast && e.do === 'reanimate') p.notes.push(`Only reanimates if X ≥ ${e.condition.xAtLeast}, and only a creature with MV ≤ X.`);
    if (e.do === 'reanimate' && e.condition?.graveyardAtLeast) p.notes.push(`Only to the battlefield with ${e.condition.graveyardAtLeast}+ cards in your graveyard, otherwise to hand.`);
    if (e.aura) p.notes.push('Aura: if the aura leaves, the creature goes too.');
    if (e.from === 'opponent') p.notes.push("Only from opponents' graveyards (empty in goldfish).");
    if (e.condition?.castFromGraveyard) p.notes.push('Only if you cast the spell from your graveyard (e.g. flashback).');
    if (e.do === 'discard' && e.n === 'hand') p.notes.push('Discards your whole hand.');
    if (e.do === 'sacrifice' && e.asCost) p.notes.push(`Additional cost: sacrifice a ${e.what}.`);
    if (e.orInstead) p.notes.push(`The alternative "${e.orInstead}" is not used: only the first choice is (conservative).`);
    if (e.n === 'variable') p.notes.push(`Variable amount (${e.do}): not modeled exactly.`);
    if (e.note) { p.notes.push(e.note); delete e.note; }
  }
  if (p.mana?.sick) p.notes.push('Mana creature: usable from your next turn.');
  if (isCreature && p.keywords.includes('haste') && p.effects.some(e => e.tap)) p.notes.push('Haste: tap abilities usable right away.');
  else if (isCreature && p.effects.some(e => e.tap)) p.notes.push('Tap ability: usable from your next turn (summoning sickness).');
  // an X that is a count ("you may pay X life, where X is ... If you do, draw X cards"), not paid for the spell, in another
  // sentence than its "where X is": a variable amount
  const text = [card.oracle_text, ...(card.card_faces ?? []).map(f => f.oracle_text)].filter(Boolean).join('\n').toLowerCase();
  // "starting with you, each player may pay any amount of mana. <effect> X, where X is the total amount of mana paid this
  // way" (join forces) on an instant or sorcery: the mana we pay is an X paid as it resolves, so it plays as an X spell
  // (the other players pay nothing: they gain from it too, so a goldfish opponent doesn't help)
  if ((types.includes('Instant') || types.includes('Sorcery')) && /\beach player may pay any amount of mana\b/.test(text)
    && /\bwhere x is the total amount of mana paid this way\b/.test(text)) {
    const resolveX = p.effects.filter(e => e.when === 'resolve' && (e.n === 'variable' || e.n === 'X'));
    if (resolveX.length) {
      p.cost = { ...p.cost, X: true };
      for (const e of resolveX) e.n = 'X';
      p.notes = p.notes.filter(n => !resolveX.some(e => n === `Variable amount (${e.do}): not modeled exactly.`));
      state.joinForces = true;          // (its payment clause is read: dropped from the unread text below)
    }
  }
  if (!p.cost?.X && /where x is/.test(text)) for (const e of p.effects) if (e.n === 'X' && !(e.when === 'activated' && e.cost?.X)) e.n = 'variable';
  // a count of what an earlier part moved ("for each creature destroyed this way", "draw that many") is read only where
  // the engine does that part first: a discard or move earlier in the same ability and mode, or the removal of an instant
  // or sorcery (src/engine/game.js resolveSpell)
  const spell = types.includes('Instant') || types.includes('Sorcery');
  p.effects.forEach((e, k) => {
    if (e.n?.count !== 'moved' && e.perCount?.count !== 'moved') return;
    const before = p.effects.slice(0, k).some(f => f.when === e.when && f.mode === e.mode && ['discard', 'move', 'sacrifice'].includes(f.do) && !f.asCost);
    if (before || (spell && e.when === 'resolve' && p.outOfScope.some(o => (o.when ?? 'resolve') === 'resolve' && tableInteraction(o, p)))) return;
    if (e.perCount) { delete e.perCount; e.n = 'variable'; } else e.n = 'variable';
  });
  // ("roll a d20" with a table of results, "1—9 | ...": the rows aren't read, so neither is the roll)
  if (/^\d+(?:[—–-]\d+)? \| /m.test(text)) for (const e of p.effects.filter(e => e.do === 'rollDie')) { p.effects.splice(p.effects.indexOf(e), 1); unmodeled.push(`roll a d${e.sides}`); }
  // (an X nothing gives: "as an additional cost, sacrifice X lands" isn't a cost we can count)
  for (const e of p.effects) if (e.when === 'resolve' && e.size === 'X' && !p.cost?.X) e.n = 'variable';
  if (p.effects.some(e => e.n === 'variable')) unmodeled.push('variable amount');
  // multikicker with an effect per kick ("enters with a charge counter for each time it was kicked"): the engine kicks
  if (p.alt.multikicker && p.effects.some(e => e.n === 'kicked')) {
    p.notes = p.notes.filter(n => !n.startsWith('Optional multikicker'));
    p.notes.push('Multikicker: kicked as often as the mana allows (at most 5).');
  }
  // kicker with an effect that only happens kicked: the engine kicks when the mana allows it
  if (p.alt.kicker && typeof p.alt.kicker === 'object' && !p.alt.kicker.X && p.effects.some(e => e.condition?.kicked)) {
    p.notes = p.notes.filter(n => !n.startsWith('Optional kicker'));
    p.notes.push('Kicker: paid when the mana allows it.');
  }
  // "exile another target creature or artifact (until ~ leaves the battlefield). you may cast that card for as long as it
  // remains exiled": the exiled permanent of another player becomes a card we may cast (the engine's opponentCards from
  // the battlefield, which also takes it from a real player at a table; its return when ~ leaves is not played)
  const castExiled = unmodeled.findIndex(u => CAST_EXILED.test(u));
  const exileOne = castExiled < 0 ? [] : p.outOfScope.map(o => ({ o, i: !o.face && !o.quoted && tableInteraction(o, p) })).filter(({ i }) => i && i.kind === 'exile' && i.scope === 'one' && i.filter?.types?.length);
  if (exileOne.length === 1) {
    const [{ o, i }] = exileOne;
    p.effects.push({ when: o.when ?? (isSpellCard ? 'resolve' : 'etb'), do: 'opponentCards', zone: 'battlefield', who: 'target', filter: { type: i.filter.types.join(' or ') }, keep: 1, until: 'always', ...(/any (?:color|type)/.test(unmodeled[castExiled]) ? { anyMana: true } : {}) });
    o.played = 'cast exiled';
    unmodeled.splice(castExiled, 1);
  }
  // a card that does nothing in goldfish (a counterspell, removal, a board wipe): a cost reduction or an alternative cost
  // only decides when that card is cast, so it is out of scope too
  // (a creature, an equipment bonus or a vehicle still attacks: its cost matters)
  const doesNothing = !p.effects.some(e => e.do && e.do !== 'interaction' && e.do !== 'none') && !p.mana && !isLand && !p.back && !isCreature && !p.equipBoost && !p.crew
    && p.outOfScope.some(o => o.scope === 'interaction' || o.scope === 'opponents');
  if (doesNothing && unmodeled.length && unmodeled.every(u => COST_CLAUSE.test(u))) {
    const scope = p.outOfScope.some(o => o.scope === 'interaction') ? 'interaction' : p.outOfScope[0].scope;
    for (const u of unmodeled) p.outOfScope.push({ scope, text: u });
    unmodeled.length = 0;
    p.notes = p.notes.filter(n => n !== 'Cost reduction not modeled.');
  }
  // out-of-scope text that also acts on you ("each player sacrifices four lands", "you destroy four lands you control"):
  // not the opponents' business only, so a gap unless a full game plays your half too (an edict on each player, a wipe
  // of everyone's creatures); damage to and life of each player stay out of scope, like your own life
  p.outOfScope = p.outOfScope.filter(o => {
    if (o.unread) { unmodeled.push(o.text); return false; }      // (text a reader met but could not place: applyEffects)
    if (!['opponents', 'interaction'].includes(o.scope) || !ALSO_YOU.test(o.text) || LIFE_ONLY(o.text) || SEARCH_SHUFFLE.test(o.text) || o.played || ['edict-all', 'all'].includes(tableInteraction(o, p)?.scope)) return true;
    unmodeled.push(o.text);
    return false;
  });

  if (state.joinForces) for (let i = unmodeled.length - 1; i >= 0; i--)
    if (/each player may pay any amount of mana|where x is the total amount of mana paid this way/.test(unmodeled[i])) unmodeled.splice(i, 1);
  for (const u of unmodeled) p.notes.push(`Not modeled: «${u}»`);
  p.modeled = unmodeled.length === 0 ? 'full' : state.modeledCount > 0 || isLand ? 'partial' : 'none';
  p.notes = [...new Set(p.notes)];
  // removal and board wipes for full games (src/profile/interaction.js): out of scope in goldfish, played at a table
  // (protection often sits in the combat scope: "gains hexproof and indestructible until end of turn")
  // pain: mana that costs life, paid when the source is spent (src/engine/mana.js)
  const manaSrc = p.land ?? p.mana;
  const pain = manaSrc && painOf(face.oracle_text ?? '', card.name);
  if (pain) {
    manaSrc.pain = pain;
    // "whenever ~ becomes tapped, it deals 1 damage to you" is that pain, not a second loss of life
    if (!pain.colors) p.effects = p.effects.filter(e => !(e.when === 'selfTapped' && e.do === 'loseLife'));
    p.outOfScope = p.outOfScope.filter(o => !/^(?:~|it) deals \w+ damage to you\.?$/.test(o.text));
  }
  const interact = p.outOfScope.filter(o => o.played !== 'cast exiled').map(o => { const i = tableInteraction(o, p); return i && { when: o.when ?? (isSpellCard ? 'resolve' : 'etb'), ...i }; }).filter(Boolean);
  // what the removal gives its victim ("its controller creates a 3/3 token"): per moment, with the one spot removal there
  for (const when of new Set(interact.map(i => i.when))) {
    attachGifts(p.outOfScope.filter(o => !o.face && (o.when ?? (isSpellCard ? 'resolve' : 'etb')) === when), interact.filter(i => i.when === when));
  }
  // (a modal card, "choose one" / "choose two": the engine uses that many of them, the best)
  // (the out-of-scope text has lost its "this": "spell can't be countered")
  if (p.outOfScope.some(o => /^(?:this )?spell can't be countered$/.test(o.text))) p.uncounterable = true;
  // "creature spells you control can't be countered", "spells can't be countered" on a permanent: checked when a spell is
  // countered (src/engine/stack.js); the one-turn versions are not read
  // (only the whole sentence: "creature and enchantment spells ..." and "sliver spells ..." lose their head in the out-of-scope text)
  const oracle = (face.oracle_text ?? '').toLowerCase();
  const grant = isSpellCard ? null : p.outOfScope.map(o => o.text.match(UNCOUNTERABLE_GRANT)).find(m => m && new RegExp(`(?:^|[.\n] ?)${m[0]}\\.`).test(oracle));
  if (grant) p.uncounterableSpells = { who: grant[3] ? 'you' : 'all',
    filter: { ...(grant[2] === 'creature ' ? { type: 'creature' } : grant[2] ? { nonTypes: ['creature'] } : {}), ...(grant[1] ? { colors: [grant[1]] } : {}) } };
  if (p.auraLayer) p.outOfScope = p.outOfScope.filter(o => o.text !== 'enchant creature');
  // what an Aura can enchant on the battlefield (rule 303.4a): p.enchant, a subject ("enchant creature you control",
  // "enchant land", "enchant creature or planeswalker"), `theirs` for one "an opponent controls" / "you don't control";
  // Game.enter attaches every Aura to such a permanent (an Aura that enchants a card in a graveyard or a player: not here)
  const enchantText = p.types.includes('Enchantment') && p.subtypes.includes('Aura') && oracle.match(/^enchant ([a-z ,-]+?)$/m)?.[1];
  if (enchantText && !/\b(?:card|player|opponent)\b/.test(enchantText)) {
    const theirs = / (?:an opponent controls|you don't control)$/.test(enchantText);
    const on = parseSubject(enchantText.replace(/ (?:an opponent controls|you don't control)$/, '').replace(/, or /, ' or ').replace(/, /g, ' or '));
    if (on) p.enchant = { ...on, ...(theirs ? { theirs: true } : {}) };
  }
  // a linked permission on its own line ("you may play lands and cast spells from among cards exiled with ~"): the cards
  // another ability of the card exiled from another player's library may be played for as long as they stay exiled
  const linkedPlay = p.outOfScope.filter(o => !o.face && !o.level && LINKED_PLAY.test(o.text));
  const exiledTheirs = p.effects.filter(e => e.do === 'opponentCards' && e.keep === 0 && (e.rest === 'exile' || ['hand', 'graveyard'].includes(e.zone) && e.to === 'exile'));
  if (linkedPlay.length && exiledTheirs.length) {
    // (from a graveyard: the card picked from each; from a hand: the card they exiled)
    for (const e of exiledTheirs) { Object.assign(e, { keep: e.zone === 'graveyard' ? e.pick : 'all', play: true, until: 'always' }); if (e.zone === 'graveyard') { delete e.pick; delete e.to; } }
    for (const o of linkedPlay) { if (/any color|any type/.test(o.text)) for (const e of exiledTheirs) e.anyMana = true; o.played = 'linked'; }
  }
  if (p.outOfScope.some(o => /can't be regenerated/.test(o.text))) for (const i of interact) i.noRegen = true;
  // "that creature doesn't untap during its controller's next untap step" after a tap in the same moment: frozen
  for (const o of p.outOfScope.filter(o => FROZEN.test(o.text) && !o.face && !o.quoted)) {
    const taps = interact.filter(i => i.kind === 'tap' && i.when === (o.when ?? (isSpellCard ? 'resolve' : 'etb')));
    if (!taps.length) continue;
    for (const i of taps) i.frozen = true;
    o.played = 'frozen';
  }
  // "if that spell is countered this way, exile it instead" / "put it on top of its owner's library instead"
  const counteredTo = p.outOfScope.find(o => /^if (?:that|the) spell is countered this way, (?:exile it instead|put it on top of its owner's library instead)/.test(o.text));
  if (counteredTo) for (const i of interact) if (i.kind === 'counter') i.to = /exile/.test(counteredTo.text) ? 'exile' : 'libraryTop';
  // "each player sacrifices a creature": our own sacrifice plays in a game without the other players too (at a table the
  // edict itself takes ours: the effect is skipped there, src/engine/effects.js sacrifice)
  // (a filter beyond the types and "nontoken" isn't carried by the effect: such an edict stays a table one)
  if (!p.modal) for (const i of interact) if (i.scope === 'edict-all' && (i.when === 'etb' || i.when === 'resolve') && Object.keys(i.filter ?? {}).every(k => ['types', 'nontoken'].includes(k)))
    p.effects.push({ when: i.when, do: 'sacrifice', what: (i.filter?.types ?? ['creature']).join(' or '), ...(i.filter?.nontoken ? { nontoken: true } : {}), edict: true });
  if (interact.length) p.interact = p.modal === 'one' || p.modal === 'two' ? interact.map(i => ({ ...i, choose: p.modal === 'two' ? 2 : 1 })) : interact;
  p.roles = deriveRoles(p);
  settleHalves(p);
  // "any target" is read as one effect with both sides: a spell's damage to a creature with orPlayer, a permanent's damage
  // to a player with orCreature (chosen when it happens, src/engine/interact.js anyTarget). A reading with one kind of
  // target and neither mark never chooses the other kind.
  if (/deals? [^.]*damage[^.]* to any (?:other )?target/i.test([card.oracle_text, ...(card.card_faces ?? []).map(f => f.oracle_text)].filter(Boolean).join('\n'))) {
    // the same damage read twice in one moment (a drain by the life reader, an interaction by the removal reader: "it
    // deals x damage to any target, where x is ..."): one effect, the drain, which chooses both sides
    const same = (e, f) => f.do === 'drain' && f.orCreature && f.when === e.when && JSON.stringify(f.on) === JSON.stringify(e.on) && JSON.stringify(f.n) === JSON.stringify(e.interact.n);
    p.effects = p.effects.filter(e => !(e.do === 'interaction' && e.interact?.orPlayer && p.effects.some(f => same(e, f))));
    const interacts = [...(p.interact ?? []), ...p.effects.map(e => e.interact).filter(Boolean)];
    const creature = interacts.some(i => i.kind === 'damage' && i.scope === 'one');
    const player = p.effects.some(e => e.do === 'drain' && e.who === 'one');
    const both = interacts.some(i => i.orPlayer) || p.effects.some(e => e.orCreature);
    if (creature !== player && !both) drop(p, 'target', creature ? 'any target (a player is never chosen)' : 'any target (a creature is never chosen)');
  }
  return p;
}

// Mana that costs life: "{T}: Add {U} or {R}. This land deals 1 damage to you.", "{T}, Pay 1 life: Add one mana of any
// color.", "whenever this land becomes tapped, it deals 1 damage to you". → { n, colors } or null; colors: only mana of
// these colors hurts (a pain land's "{T}: Add {C}" doesn't), null: every use hurts
function painOf(text, name) {
  const lines = text.toLowerCase().split('\n').map(l => l.replaceAll(name.toLowerCase(), '~').replace(/\bthis (?:land|artifact|creature)\b/g, '~'));
  const tapped = lines.map(l => l.match(/^whenever ~ becomes tapped, it deals (\w+) damage to you\.?$/)).find(Boolean);
  if (tapped) return { n: num(tapped[1]) ?? 1, colors: null };
  const colorsIn = l => /any (?:color|type)/.test(l) ? ['W', 'U', 'B', 'R', 'G'] : [...new Set([...l.matchAll(/\{([wubrgc])\}/g)].map(m => m[1].toUpperCase()))];
  let n = 0;
  const hurts = new Set(), free = new Set();
  for (const l of lines) {
    const m = l.match(/^\{t\}(?:, pay (\w+) life)?: add ([^.]+)\.(?: ~ deals (\w+) damage to you\.?)?/);
    if (!m) continue;
    const life = num(m[1] ?? m[3] ?? '') ?? 0;
    colorsIn(m[2]).forEach(c => (life ? hurts : free).add(c));
    n = Math.max(n, life);
  }
  return n ? { n, colors: free.size ? [...hurts].filter(c => !free.has(c)) : null } : null;
}

// an interaction that needs the X paid for the spell: "X damage", "with mana value X (or less)"
const usesX = i => i?.n === 'X' || i?.filter?.maxMv === 'X' || i?.filter?.minMv === 'X' || i?.filter?.maxPower === 'X';
// The out-of-scope text a full game plays through p.interact (removal, wipes, counters, fight, protection), or null.
// (p: the profile - an amount X is the X paid for the spell, so only read on a card with {X} in its mana cost)
export function tableInteraction(o, p) {
  // (quoted: removal inside an ability this card grants to something - not this card's own enters or resolve)
  if (!['interaction', 'opponents', 'combat'].includes(o.scope) || o.face || o.quoted || !['resolve', 'etb', undefined].includes(o.when)) return null;
  const i = interactionOf(o.text);
  if (usesX(i) && !p?.cost?.X) return null;
  // (combat text: protection, can't block, and removal of a creature in combat - "put target attacking creature ..."; "any
  // target" damage the line reader files under combat - "deals damage to any target equal to ...")
  return i && (o.scope !== 'combat' || ['protect', 'noBlock'].includes(i.kind) || i.filter?.combat || i.orPlayer) ? i : null;
}
// What removal gives its victim: "its controller creates a 3/3 green Beast creature token", "its controller gains life
// equal to its power", "its controller may search their library for a basic land card, put it onto the battlefield
// tapped, then shuffle", "that player draws a card". Read as the same text said by "you" (the victim plays it):
// → effects for the victim's controller, or null. ("its"/"that creature's" in an amount: the removed permanent.)
const GIFT_EFFECTS = ['createToken', 'gainLife', 'fetchBasic', 'draw', 'treasure'];
const GIFT_HEAD = /^(?:, )?(?:then )?(?:(?:its|that (?:creature|permanent|land)'s) controller|that player) (?=(?:may )?(?:creates?|gains?|draws?|search(?:es)?)\b)/;
export function giftOf(text) {
  const m = text.match(GIFT_HEAD);
  if (!m) return null;
  // life equal to the removed permanent's power, toughness or mana value
  const life = text.slice(m[0].length).match(/^gains life equal to (?:its|that creature's|that permanent's) (power|toughness|mana value)$/);
  if (life) return [{ do: 'gainLife', n: { count: life[1] === 'mana value' ? 'mv' : life[1], of: 'subject' } }];
  const said = text.slice(m[0].length).replace(/^may /, '').replace(/^creates /, 'create ').replace(/^gains /, 'gain ').replace(/^draws /, 'draw ')
    .replace(/^search(?:es)? their library/, 'search your library');
  const r = autoProfile({ name: 'Gift', type_line: 'Sorcery', oracle_text: said, mana_cost: '', cmc: 0 });
  if (r.modeled !== 'full' || r.outOfScope.some(o => !/^(?:then )?shuffle$/.test(o.text)) || !r.effects.length || !r.effects.every(e => GIFT_EFFECTS.includes(e.do))) return null;
  return r.effects.map(e => { const { when, ...rest } = e; return rest; });
}
// A gift in out-of-scope list `list` goes with the one spot removal or counterspell among `interacts` (i.gift: effects
// for the removed permanent's or countered spell's controller, src/engine/interact.js and stack.js); the gift text is
// then played (o.played). Only one of each: with two (modes of a modal card) it isn't clear which gift is whose.
function attachGifts(list, interacts) {
  const spots = interacts.filter(i => i.scope === 'one' || i.kind === 'counter').filter(i => i.kind !== 'protect');
  const gifts = list.filter(o => ['opponents', 'life'].includes(o.scope) && GIFT_HEAD.test(o.text));
  if (spots.length !== 1 || gifts.length !== 1) return;
  const gift = giftOf(gifts[0].text);
  if (!gift) return;
  spots[0].gift = gift;
  gifts[0].played = 'gift';
}
// The out-of-scope text of an activated ability that a full game plays as removal (an effect do: 'interaction'), or null.
// (an amount X there - an {X} in the ability's cost, a reflexive "you may pay {X}" - is not read: no X is chosen for it)
export function activatedInteraction(o) {
  const i = ['interaction', 'opponents', 'combat'].includes(o.scope) && !o.quoted ? interactionOf(o.text) : null;
  return i && !['counter', 'protect'].includes(i.kind) && !usesX(i) && (o.scope !== 'combat' || i.kind === 'noBlock' || i.filter?.combat) ? i : null;
}
// Removal in a trigger or a loyalty ability ("when ~ dies, destroy target creature", "whenever ~ deals combat damage to a
// player, destroy target artifact that player controls", "-3: destroy target creature"): an effect do: 'interaction' of
// that moment, which a table puts on the stack with its target when the engine fires the moment (src/engine/effects.js);
// in a goldfish game it does nothing. Enters and resolve removal go through p.interact; text on another face, quoted in
// a granted ability, or in a moment the engine doesn't fire ("other:...") is left alone. list: the ability's out-of-scope
// text, effects: the ability's effects (gets the removal), when: its moment.
function defendingRemoval(o, player) {
  const i = ['interaction', 'opponents', 'combat'].includes(o.scope) && !o.quoted ? defendingInteraction(o.text, player) : null;
  return i && !usesX(i) && (o.scope !== 'combat' || i.kind === 'noBlock' || i.filter.combat) ? i : null;
}
// the body of an upkeep trigger that is nothing but removal aimed at "that player" (the player whose upkeep it is):
// "that player sacrifices a creature of their choice", "tap target creature that player controls" (and a rider the
// table reads, TABLE_MODIFIERS: "it can't be regenerated")
const SYMMETRIC_EDICT = new RegExp(`^that player sacrifices an? ${SAC_TYPES}(?:(?:,|,? or) (?:an? )?${SAC_TYPES})*(?: of their choice)?\\.?$`);
function upkeepRemoval(body) {
  const [first, ...rest] = body.replace(/\.$/, '').split(/\. /);
  return rest.every(s => TABLE_MODIFIERS.test(s)) && !!defendingInteraction(first, 'that player');
}
// the body of a trigger the engine fires only for removal: nothing but one removal (and a rider the table reads,
// TABLE_MODIFIERS) - "destroy that creature (at end of combat)" in "whenever ~ deals combat damage to a creature"
// (damagesCreature), "exile target creature an opponent controls" in "whenever ~ is dealt damage" (dealtDamage). Other
// text in those moments stays unread ("other:..."): its references ("it", "that much") are not checked there.
// an effect read about the permanent an Equipment is attached to (ref 'subject'), for ~ itself
function selfInstead(e) {
  for (const k of ['who', 'to', 'of']) if (e[k] === 'subject') e[k] = 'self';
  if (e.n?.of === 'subject') e.n = { ...e.n, of: 'self' };
  if (e.condition?.counters?.of) delete e.condition.counters.of;
  if (e.interact?.ref === 'subject') e.interact = { ...e.interact, ref: 'self' };
  return e;
}
function removalOnly(body, when) {
  const [first, ...rest] = body.replace(/\.$/, '').split(/\. /);
  if (!rest.every(s => TABLE_MODIFIERS.test(s))) return false;
  const s = first.replace(/^you may /, '');
  if (when === 'damagesCreature') return !!subjectInteraction(s, { when });
  const i = interactionOf(s) ?? defendingInteraction(s);
  return !!i && !['counter', 'protect'].includes(i.kind) && !usesX(i);
}
// the body of "whenever ~ is dealt damage" that is damage to a player, which the life reader reads (src/profile/read/
// life.js): "it deals that much damage to target opponent / each opponent / you / each player", "it deals 2 damage to
// target opponent or planeswalker", "it deals that much damage to any (other) target" (a creature or a player: orCreature).
const PLAYER_DAMAGE_ONLY = /^(?:it|~) deals (?:that much|\w+) damage to (?:you|each player|each opponent|target opponent|target player|target (?:opponent|player) or planeswalker|any (?:other )?target)\.?$/;
// a block trigger whose "that creature" the engine knows: "whenever ~ blocks (a creature)" (the creature it blocks),
// "... becomes blocked by a creature" (each creature blocking it; plain "becomes blocked" has no one creature)
const BLOCK_SUBJECT = /^~ blocks(?: a creature)?(?: or becomes blocked by a creature)?$|^~ becomes blocked by a creature$/;
// "whenever a creature (with / without flying) attacks you (or a planeswalker you control)": fired once per attacking
// creature, which is "it / that creature" there (ctx.subject)
const ATTACKER_SUBJECT = /^a creature(?: with flying| without flying)? attacks you(?: or a planeswalker you control)?$/;
// a blocked creature's own bite, and its "if you do" (it then deals no combat damage)
const SELF_BITE = /^you may have (?:it|~) deal damage equal to its power to target creature\.?$/;
const NO_COMBAT_AFTER = /^if you do, ~ assigns no combat damage this turn\.?$/;
const OWN_MOMENT = w => !!w && !['resolve', 'etb', 'activated', 'static'].includes(w) && !w.startsWith('other:');
function triggerRemoval(list, effects, when, cond = '') {
  if (!OWN_MOMENT(when)) return;
  const acts = [];
  for (const o of list) {
    // "~ deals 10 damage to target player and each creature they control": the drain read for the player (the one
    // damage to one player of the ability) picks the player, the creatures of that player are dealt the damage too
    const burnt = !o.face && !o.quoted && o.when === when && playerAndCreatures(o.text);
    const drains = burnt ? effects.filter(e => e.do === 'drain' && e.damage && e.who === 'one') : [];
    if (burnt && drains.length === 1 && drains[0].n === burnt.n) {
      drains[0].setsDefender = true;
      acts.push(burnt);
      effects.push({ do: 'interaction', interact: burnt });
      o.played = 'trigger';
      continue;
    }
    // (in an attack or becomes-blocked trigger, "... defending player controls": a target of the player attacked,
    // filter.defending; in a "deals combat damage to a player" trigger "that player" is the player dealt damage, in
    // an opponent's upkeep trigger the player whose upkeep it is: "... that player controls", "that player sacrifices
    // a creature" aim at that player, read before the reading that takes "that player controls" as any other player's)
    // (in a "deals combat damage to a creature" trigger "destroy that creature" is the creature dealt damage: ref subject)
    // (in a block trigger "that creature" is the other creature in the block: "~ deals 1 damage to that creature")
    // (a condition the engine checks before it: "if you're the monarch, creatures can't block this turn")
    const lead = o.text.match(/^if ([^,]+), (.+)$/), leadCond = lead && !/^you do(?:n't)?$/.test(lead[1]) ? parseCondition(lead[1]) : null;
    const i = (o => o.face || o.when !== when ? null
      : BLOCK_WHENS.includes(when) && BLOCK_SUBJECT.test(cond) && !o.quoted && subjectInteraction(o.text, { when }) ? subjectInteraction(o.text, { when })
      : when === 'attacksYou' && ATTACKER_SUBJECT.test(cond) && !o.quoted && subjectInteraction(o.text, { when, attacker: true }) ? subjectInteraction(o.text, { when, attacker: true })
      : when === 'damagesCreature' ? (['interaction', 'combat'].includes(o.scope) && !o.quoted ? subjectInteraction(o.text, { when }) : null)
      : ['combatDamage', 'opponentUpkeep'].includes(when) ? defendingRemoval(o, 'that player') ?? activatedInteraction(o)
      : activatedInteraction(o) ?? (['attack', 'becomesBlocked', 'equippedAttack'].includes(when) ? defendingRemoval(o) : null))(leadCond ? { ...o, text: lead[2] } : o);
    if (!i) continue;
    if (list.some(r => r.when === when && /can't be regenerated/.test(r.text))) i.noRegen = true;
    acts.push(i);
    effects.push({ do: 'interaction', interact: i, ...(leadCond ? { condition: leadCond } : {}) });
    o.played = 'trigger';
  }
  // "that creature doesn't untap during its controller's next untap step" after a tap in the same ability: frozen
  for (const o of list.filter(o => FROZEN.test(o.text) && !o.face && !o.quoted)) {
    const taps = acts.filter(i => i.kind === 'tap');
    if (!taps.length) continue;
    for (const i of taps) i.frozen = true;
    o.played = 'frozen';
  }
  attachGifts(list, acts);
}
export const UNCOUNTERABLE_GRANT =/^(?:(white|blue|black|red|green|multicolored) )?(creature |noncreature )?spells (you control )?can't be countered$/;
export const TABLE_MODIFIERS = new RegExp(`^(?:this )?spell can't be countered$|can't be regenerated|`
  + /^if (?:that|the) spell is countered this way, (?:exile it instead|put it on top of its owner's library instead)/.source);

// Parses the rules text of one face into the shared state.
function parseFace(face, card, state, { types, face: faceName }) {
  const { p, identity, unmodeled, mana } = state;
  // legendary cards are also called by their short name ("Name" for "Name of the Something")
  const short = /Legendary/.test(face.type_line ?? card.type_line ?? '') ? face.name?.split(/,| of | the /)[0] : null;
  const names = [card.name, face.name, face.name?.split(',')[0], short].filter((n, i, a) => n && a.indexOf(n) === i && n.length > 2);
  // saga chapters: "I, II, III — ..." triggers on each of those chapters (rule 714.2): chapter I is read as the
  // enter-the-battlefield effect, the later ones as their own line; the final chapter is the highest number (rule 714.2c),
  // whether or not its text is modeled - the saga is sacrificed after it
  const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi'];
  // (a modal chapter, "I, II — Choose one —", takes its "• " modes along to both lines)
  const lines = [];
  for (const [i, l, all] of normalize(cardTokens(face.oracle_text ?? card.oracle_text ?? ''), names).map((l, i, a) => [i, l, a])) {
    if (/^• /.test(l) && all.slice(0, i).reverse().find(x => !/^• /.test(x))?.match(/^i, /)) continue;    // added with its header
    const m = l.match(/^i((?:, (?:ii|iii|iv|v|vi))+) — (.+)$/);
    if (!m) { lines.push(l); continue; }
    const modes = [];
    for (let j = i + 1; j < all.length && /^• /.test(all[j]); j++) modes.push(all[j]);
    lines.push(`i — ${m[2]}`, ...modes, `${m[1].slice(2)} — ${m[2]}`, ...modes);
  }
  // a symmetric punisher, "whenever a player casts a spell / draws a card, ~ deals 2 damage to that player": for you it is
  // damage to you on your own cast or draw, for each opponent damage to that opponent (two triggers, oppEvent)
  const toYou = body => body.replace(/\b(?:that player|they) loses?\b/g, 'you lose').replace(/\bthat player\b|\bthem\b/g, 'you');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^whenever a player (casts|draws) ([^,]+), (.+)$/);
    if (!m || !OPP_BODY.test(m[3])) continue;
    lines.splice(i, 1, `whenever you ${m[1] === 'casts' ? 'cast' : 'draw'} ${m[2]}, ${toYou(m[3])}`, `whenever an opponent ${m[1]} ${m[2]}, ${m[3]}`);
  }
  // "whenever a player casts / draws ..., <body>" whose body doesn't name that player ("you draw a card", "put a +1/+1
  // counter on ~"): our own cast or draw, and each opponent's (two triggers, oppEvent)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^whenever a player (casts|draws) ([^,]+), (.+)$/);
    if (!m || /\b(?:that player|they|their|them|its controller|that spell's controller)\b|—$/.test(m[3]) || / during their turn$/.test(m[2])) continue;
    lines.splice(i, 1, `whenever you ${m[1] === 'casts' ? 'cast' : 'draw'} ${m[2].replace(/^their\b/, 'your')}, ${m[3]}`, `whenever an opponent ${m[1]} ${m[2]}, ${m[3]}`);
  }
  // a trigger with two events and one body, "when ~ enters and whenever <another event>, <body>", "whenever ~ attacks or
  // blocks, <body>": a line per event, each read in its own moment (a modal trigger: each copy with its modes)
  for (let i = lines.length - 1; i >= 0; i--) {
    let n = 1;
    while (/^• /.test(lines[i + n] ?? '')) n++;
    const modes = lines.slice(i + 1, i + n);
    let m = lines[i].match(/^(when|whenever) ([^,]+?) and whenever ([^,]+), (.+)$/);
    if (m) { lines.splice(i, n, `${m[1]} ${m[2]}, ${m[4]}`, ...modes, `whenever ${m[3]}, ${m[4]}`, ...modes); continue; }
    // ("whenever an opponent ... and when ~ dies": each on its own)
    m = lines[i].match(/^whenever (an opponent [^,]+?) and when(?:ever)? (~ [^,]+), (.+)$/);
    if (m) { lines.splice(i, n, `whenever ${m[1]}, ${m[3]}`, ...modes, `when ${m[2]}, ${m[3]}`, ...modes); continue; }
    // "whenever you create or sacrifice a token", "whenever you play a card from exile" (a land or a spell), "whenever you
    // play a land or cast a spell from ..."
    m = lines[i].match(/^whenever you create or sacrifice (a [a-z ]*?token), (.+)$/);
    if (m) { lines.splice(i, n, `whenever you create ${m[1]}, ${m[2]}`, ...modes, `whenever you sacrifice ${m[1]}, ${m[2]}`, ...modes); continue; }
    m = lines[i].match(/^(?:pact boon — |[a-z' -]+ — )?whenever you play a (?:card|land|land from exile|land or cast a spell) ?(?:or cast a spell )?(from exile|from anywhere other than your hand), (.+)$/);
    if (m) { lines.splice(i, n, `whenever you play a land ${m[1]}, ${m[2]}`, ...modes, `whenever you cast a spell ${m[1]}, ${m[2]}`, ...modes); continue; }
    m = lines[i].match(/^whenever ~ attacks or blocks, (.+)$/);
    if (m) lines.splice(i, n, `whenever ~ attacks, ${m[1]}`, ...modes, `whenever ~ blocks, ${m[1]}`, ...modes);
  }
  // symmetric upkeep damage or life loss, "at the beginning of each player's upkeep, ~ deals 1 damage to that player (to
  // them)": damage to you on your upkeep, to each opponent on theirs (oppEvent). Only a body that is nothing else
  // (OPP_BODY, no condition in front), so both halves read.
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^at the beginning of each player's upkeep, (.+)$/);
    if (!m || !OPP_BODY.test(m[1])) continue;
    lines.splice(i, 1, `at the beginning of your upkeep, ${toYou(m[1])}`, `at the beginning of each opponent's upkeep, ${m[1]}`);
    p.notes.push("Symmetric: on your upkeep it is yours, on each opponent's upkeep it is aimed at that opponent.");
  }
  // a symmetric step trigger that moves that player's cards or changes their life, "at the beginning of each player's
  // draw step, that player draws an additional card": on your step it is yours (rewritten for you below), on each
  // opponent's step it is that opponent's (a line of its own: opponentUpkeep / opponentDrawStep)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^at the beginning of each player's (upkeep|draw step), ((?:if [^,]+, )?)(that player .+?)\.?$/);
    if (!m || OPP_BODY.test(m[3]) || !readsAsPlayerMove(m[3], m[1] === 'upkeep' ? 'opponentUpkeep' : 'opponentDrawStep')) continue;
    lines.splice(i + 1, 0, lines[i].replace(/each player's/, "each opponent's"));
  }
  // a symmetric upkeep edict, "at the beginning of each player's upkeep, that player sacrifices a creature": on your
  // upkeep it is yours (the line is rewritten for you below), on each opponent's upkeep it is aimed at that opponent (a
  // line of its own, read as an opponentUpkeep trigger). Only when your half reads as well (a sacrifice of card types):
  // the other half alone would play the card as all gain.
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^at the beginning of each player's upkeep, (.+)$/);
    if (m && SYMMETRIC_EDICT.test(m[1]) && upkeepRemoval(m[1])) lines.splice(i + 1, 0, `at the beginning of each opponent's upkeep, ${m[1]}`);
  }
  const chapters = lines.map(l => l.match(/^((?:i|ii|iii|iv|v|vi)(?:, (?:i|ii|iii|iv|v|vi))*) — /)).filter(Boolean).flatMap(m => m[1].split(', ').map(r => ROMAN.indexOf(r)));
  if (chapters.length) p.sagaFinal = Math.max(...chapters);
  const isSpell =types.includes('Instant') || types.includes('Sorcery');
  const isPlaneswalker = types.includes('Planeswalker');
  // out-of-scope text, with the trigger it belongs to ("etb", "attack", "activated", ...) for later analysis
  // (from: the parsed fragment, which may say it was found inside a quoted ability)
  const addOut = (scope, text, when, from) => p.outOfScope.push({ scope, text, ...(when && when !== 'static' ? { when } : {}), ...(from?.quoted ? { quoted: true } : {}), ...(faceName ? { face: faceName } : {}) });
  const handleLeftover = (left, context) => {
    if (!left) return;
    const scope = scopeOf(context ?? left);
    if (scope) addOut(scope, left); else unmodeled.push(left);
  };
  // the second half of "exile cards from an opponent's library or hand ... you may cast/play them": needs opponents too
  // (where the cards come from decides it, not the word "opponent" somewhere else in the ability)
  const OPP_SOURCE = OPPONENT_CARDS;
  const CONTINUES = /you may (?:cast|play)|mana of any type|spend mana as though|without paying|look at those cards|if you cast a spell this way/;
  // "cards exiled with ~" on a later line are the opponents' cards when another line of the card exiles them
  const exilesOpponentCards = lines.some(l => OPP_SOURCE.test(l));
  const leftoverContext = (left, line) => ((OPP_SOURCE.test(line) || (exilesOpponentCards && /exiled with ~/.test(line))) && CONTINUES.test(left) ? 'opponent' : undefined);

  let lastWhen = null, lastEv = null;
  // Class levels: the lines after "{2}{U}: Level 2" belong to level 2 (their effects get `level`)
  let level = 1, tagFrom = p.effects.length;
  const seenOut = new Set();     // (a linked permission of a higher level isn't there from the start)
  const tagLevel = () => { if (level > 1) { for (const e of p.effects.slice(tagFrom)) e.level ??= level; for (const o of p.outOfScope) if (!seenOut.has(o) && LINKED_PLAY.test(o.text)) o.level ??= level; } for (const o of p.outOfScope) seenOut.add(o); tagFrom = p.effects.length; };
  for (let line of lines) {
    tagLevel();
    const maxSpeed = /^max speed — /.test(line);
    if (isSpell && /\bexile ~\.?$/.test(line)) state.exilesItself = true;
    // "as ~ is turned face up, ...": a replacement as it turns face up (rule 708.11), played as the moment it does
    line = line.replace(/^as ~ is turned face up, /, 'when ~ is turned face up, ');
    // an animation that grants an ability in quotes ('becomes a 3/3 ... creature with "whenever this creature attacks, ..."'):
    // the quoted ability belongs to the creature it becomes, not to this ability - it is taken out and recorded as out of scope
    const grant = line.match(/becomes an? \d+\/\d+ [^"]*creature with ("[^"]*")/);
    // (an attack trigger the profiler reads whole: the creature has it, layer effect e.gives)
    let gives = null;
    if (grant && /^"whenever ~ attacks, /.test(grant[1])) {
      const own = autoProfile({ name: 'Animated', type_line: 'Creature', oracle_text: grant[1].replace(/"/g, '').replace(/^w/, 'W').replace(/~/g, 'this creature'), mana_cost: '', cmc: 0 }, { identity });
      if (own.modeled === 'full' && !own.outOfScope.length && own.effects.every(e => e.when === 'attack')) gives = own.effects;
    }
    if (grant) { if (!gives) addOut('combat', grant[1].replace(/"/g, '').replace(/\.$/, '')); line = line.replace(` with ${grant[1]}`, ''); }
    state.animationGives = gives;
    const lvl = line.match(/^((?:\{[^}]+\})+): level (\d+)$/);
    if (lvl) {
      level = +lvl[2];
      p.effects.push({ when: 'activated', cost: parseCost(lvl[1]), do: 'levelUp', level });
      tagFrom = p.effects.length; state.modeledCount++;
      continue;
    }
    // "as ~ enters, choose khans or dragons" before named modes ("• Khans — ..."): a permanent that keeps one mode, chosen
    // as it enters (its effects carry entryMode; Game.enter picks the mode, runAll plays only that one)
    if (/^as ~ enters, choose [a-z]+ or [a-z]+\.?$/.test(line) && lines.some(l => /^• /.test(l))) { p.entryChoice = true; state.entryChoice = true; state.modeledCount++; continue; }
    // saga chapters, modal bullets ("• ...") and ability words ("Starscourge — ...")
    let forcedWhen = null;
    const becomes = line.match(/^when ~ becomes level (\d+), (.+)$/);
    if (becomes) { forcedWhen = 'levelUp'; line = becomes[2]; }
    if (/choose (?:one or more|one or both|two|three|any number)\b|you may choose both/.test(line)) state.modalMany = true;
    // "choose two —": the pilot picks the two best modes (not all of them)
    if (/\bchoose two\s*—/.test(line)) state.chooseTwo = true;
    const saga = line.match(/^((?:i|ii|iii|iv|v|vi)(?:, (?:i|ii|iii|iv|v|vi))*) — (.+)$/);
    if (saga) {
      const ch = saga[1].split(', ');
      forcedWhen = ch.includes('i') ? 'etb' : 'saga:' + ch.join(',');
      // a chapter with an ability word ("II — Lightning — ..."): the word has no rules meaning (rule 207.2c)
      line = saga[2].replace(/^[a-z][a-z' !\/.-]{1,30}? — (?=\S)/, m => ALT_KEYWORDS.some(k => m.startsWith(k)) ? m : '');
    }
    else if (/^• /.test(line)) {
      // (a mode kept from entering on, "• Sultai — You may play lands from your graveyard": static unless it says when)
      forcedWhen = state.entryChoice && /^• [^—]+ — (?!(?:when|whenever|at) )/.test(line) ? 'static' : lastWhen; line = line.slice(2).replace(/^[a-z][a-z' -]{2,30} — /, '');   // named modes: "• Sell Contraband — ..."
      state.modeIndex = (state.modeIndex ?? -1) + 1;
      if (!state.modalMany) p.modal = 'one';
      else if (state.chooseTwo) p.modal = 'two';
      if (!p.notes.some(n => n.startsWith('Modal'))) p.notes.push(p.modal === 'two' ? 'Modal: you choose two options (the best two).' : state.modalMany ? 'Modal: you may choose several options.' : 'Modal: you choose one option.');
      // the modes of an activated ability ("{2}, sacrifice two artifacts: choose one —"): each mode is an ability with that cost
      if (lastWhen === 'activated' && state.modalCost) {
        const before = p.effects.length;
        handleActivated(state.modalCost, line, line, state, addOut, handleLeftover);
        for (const e of p.effects.slice(before)) e.abilityMode = state.modeIndex;     // its own ability, not merged with the other modes
        continue;
      }
    }
    else { const aw = line.match(/^[a-z~][a-z~' -]{2,30} — (.+)$/); if (aw && !ALT_KEYWORDS.some(k => line.startsWith(k))) line = aw[1]; }
    if (/^choose (?:up to )?(?:one|two|three|one or more|one or both|any number) ?—?$/.test(line)) continue;

    if (/^at the beginning of each player's (?:draw step|upkeep)/.test(line) && /that player/.test(line)) {
      const split = lines.includes(line.replace(/each player's/, "each opponent's"));
      const step = line.match(/each player's (draw step|upkeep)/)[1];
      // (in agreement: "that player controls" → "you control", "that player sacrifices" → "you sacrifice"; a split edict
      // loses "of their choice", which is yours)
      line = line.replace(/each player's/, 'your').replace(/\bthat player's\b/g, 'your').replace(/\bthat player (?:controls|sacrifices)\b/g, m => m.replace('that player', 'you').slice(0, -1))
        .replace(/\bthat player\b/g, 'you');
      // ("you loses 2 life and draws two cards": your verbs)
      line = line.replace(/\byou (loses|gains|draws|mills|discards|puts)\b/g, (w, v) => `you ${v.slice(0, -1)}`).replace(/\b(you (?:lose|gain|draw|mill|discard|put) [^.]*?(?:,? then|,? and)) (loses|gains|draws|mills|discards)\b/g, (w, a, v) => `${a} ${v.slice(0, -1)}`)
        .replace(/\b(you (?:discard|put|mill) [^.]*?)\btheir (hand|library|graveyard)\b/g, (w, a, z) => `${a}your ${z}`).replace(/\b(you (?:discard|put|mill) [^.]*?)\btheir (hand|library|graveyard)\b/g, (w, a, z) => `${a}your ${z}`);
      if (split) line = line.replace(/ of their choice\b/g, '');
      p.notes.push(split ? `Symmetric: on your ${step} it is yours, on each opponent's ${step} it is aimed at that opponent.` : 'Symmetric: works for every player; modeled for you only.');
    }
    if (/target player draws/.test(line) && !/opponent/.test(line)) {
      line = line.replace(/target player draws/g, 'you draw').replace(/that player/g, 'you')
        .replace(/\b(you draw [^.]*?),? and loses (\w+) life\b/g, '$1 and you lose $2 life');
      p.notes.push('Target player: assumed to be you.');
    }
    // costed keyword followed by more text, e.g. "Flashback {8}{R}{R}. This spell costs {X} less to cast this way, ..."
    const first = line.split(/\.\s+/)[0];
    if (first !== line && ALT_KEYWORDS.some(k => line.startsWith(k))) {
      keywordLine(first.replace(/\.$/, ''), state, addOut);
      line = line.slice(first.length).replace(/^\.\s*/, '');
      if (/costs \{x\} less to cast this way, where x is the greatest mana value of a commander you own/.test(line)) {
        p.alt.minusCommanderMv = true;
        p.notes.push("Flashback costs less by your commander's MV (also while it's in the command zone).");
        continue;
      }
    }

    // --- land entry conditions
    if (state.isLand && !forcedWhen) {
      let m;
      if ((m = line.match(/^~ enters tapped unless you control an? (\w+) or an? (\w+)\.?$/))) { Object.assign(p.land, { entry: 'check', needTypes: [cap(m[1]), cap(m[2])] }); state.modeledCount++; continue; }
      if (/^~ enters tapped unless you control two or more basic lands\.?$/.test(line)) { p.land.entry = 'battle'; state.modeledCount++; continue; }
      if (/^~ enters tapped unless you control two or more other lands\.?$/.test(line)) { p.land.entry = 'slow'; state.modeledCount++; continue; }
      if (/^~ enters tapped unless you control two or fewer other lands\.?$/.test(line)) { p.land.entry = 'fast'; state.modeledCount++; continue; }
      // a Commander table always has two or more opponents (three, src/profile/amounts.js)
      if (/^~ enters tapped unless you have (?:two|2) or more opponents\.?$/.test(line)) { p.land.entry = 'untapped'; state.modeledCount++; continue; }
      if ((m = line.match(/^as ~ enters, you may reveal an? (\w+) or (\w+) card from your hand\. if you don't, ~ enters tapped\.?$/))) { Object.assign(p.land, { entry: 'snarl', needTypes: [cap(m[1]), cap(m[2])] }); state.modeledCount++; continue; }
      if (/^as ~ enters, you may pay \d life\. if you don't, it enters tapped\.?$/.test(line)) { p.land.entry = 'shock'; state.modeledCount++; continue; }
      if (/^~ enters tapped\.?$/.test(line)) { p.land.entry = 'tapped'; state.modeledCount++; continue; }
      // "~ enters tapped with two charge counters on it" (vivid lands, depletion lands)
      if ((m = line.match(/^~ enters tapped with (\w+) ([a-z]+) counters? on it\.?$/)) && num(m[1])) {
        p.land.entry = 'tapped';
        p.effects.push({ when: 'static', do: 'entersWithCounters', kind: m[2], n: num(m[1]) });
        state.modeledCount++; continue;
      }
      // "~ enters tapped. As it enters, choose a color.": the rest of the line is read as usual
      if ((m = line.match(/^~ enters tapped\. (.+)$/))) { p.land.entry = 'tapped'; state.modeledCount++; line = m[1]; }
      // any other condition the engine can check: "unless you control a legendary creature / a mountain / three or more other
      // islands / a basic land", "unless a player has 13 or less life", "if you control two or more other lands, ~ enters tapped"
      if ((m = line.match(/^~ enters tapped unless (.+?)\.?$/)) && parseCondition(m[1])) { Object.assign(p.land, { entry: 'unless', unless: parseCondition(m[1]) }); state.modeledCount++; continue; }
      if ((m = line.match(/^if (.+?), ~ enters tapped\.?$/)) && parseCondition(m[1])) { Object.assign(p.land, { entry: 'if', tappedIf: parseCondition(m[1]) }); state.modeledCount++; continue; }
      // "you may reveal a Faerie card from your hand. If you don't, ~ enters tapped"
      if ((m = line.match(/^as ~ enters, you may reveal an? (\w+) card from your hand\. if you don't, ~ enters tapped\.?$/))) { Object.assign(p.land, { entry: 'snarl', needTypes: [cap(m[1])] }); state.modeledCount++; continue; }
      if (/^when ~ enters, return a land you control to its owner's hand\.?$/.test(line)) { p.land.bounce = true; p.notes.push('Bounce land: returns a land to your hand.'); state.modeledCount++; continue; }
    }
    if (/^~ enters tapped\.?$/.test(line)) { p.entersTapped = true; continue; }   // nonland permanents: matters for mana rocks
    if (/^if ~ is in your opening hand, you may begin the game with it on the battlefield\.?$/.test(line)) {
      p.startsOnBattlefield = true; p.notes.push('In the opening hand: starts the game on the battlefield.'); state.modeledCount++; continue;
    }
    if (/^~ can be your commander\.?$/.test(line)) { p.notes.push('Can be your commander.'); continue; }
    {
      // entering as a copy (rule 707.5), of what the wording names, with its exceptions (rule 707.9: src/profile/copy.js)
      // ("... a creature card in a graveyard. When you do, exile that card.": the copied card is exiled)
      const exiles = /\. when you do, exile (?:that card|it)\.?$/;
      // "you may have ~ enter tapped as a copy of any land", "if you attacked this turn, you may have ~ enter as a copy ...",
      // "as ~ enters, you may have it become a copy of any creature ... until end of turn" (it enters as the copy and
      // turns back into itself at the end of the turn), "... with mana value less than or equal to the amount of mana
      // spent to cast ~"
      const copy = line.replace(exiles, '').replace(/\.$/, '')
        .match(/^(?:if ([^,]+), )?(?:you may have ~ enter( tapped)? as a copy of|as ~ enters, you may have it become a copy of) (.+?)( with mana value less than or equal to the amount of mana spent to cast ~)?( until end of turn)?(,? except .+)?$/);
      const cond = copy?.[1] ? parseCondition(copy[1]) : null;
      if (copy) copy.splice(1, 2, ...[copy[3], copy[6]]);      // (copy[1]: what it copies, copy[2]: the exceptions, as below)
      const [tappedCopy, spentMax, eotCopy] = copy ? [line.match(/enter tapped as a copy/), copy[4], copy[5]] : [];
      const what = copy && (!copy.input.startsWith('if ') || cond) && readCopyObject(copy[1]);
      const mods = copy?.[2] ? readCopyExcept(copy[2]) : {};
      if (what) {
        for (const u of takeUnread(mods)) addOut('other', u, 'etb');
        p.effects.push({ when: 'etb', do: 'enterAsCopy', ...what, ...(mods && Object.keys(mods).length ? { mods } : {}), ...(what.from === 'graveyard' && exiles.test(line) ? { exileCopied: true } : {}),
          ...(tappedCopy ? { tapped: true } : {}), ...(spentMax ? { spentMax: true } : {}), ...(eotCopy ? { eot: true } : {}), ...(cond ? { condition: cond } : {}) });
        // (exceptions not read: the copy is made without them, the text stays out of scope)
        if (!mods) addOut('other', copy[2].replace(/^[,\s]+/, ''), 'etb');
        if (exiles.test(line) && what.from !== 'graveyard') addOut('other', line.match(exiles)[0].replace(/^\. /, ''), 'etb');
        p.notes.push(`Enters as a copy of the best ${copy[1].replace(/^(?:any|an?|another|one) /, '')}${describeCopyMods(mods)} (with its enter-the-battlefield effects).`);
        state.modeledCount++; continue;
      }
    }
    if (/^~ doesn't untap during your untap step\.?$/.test(line)) { mana.noUntap = true; continue; }
    { const dv = line.match(/where x is your devotion to (white|blue|black|red|green)/); if (dv) line = line.replace(/if x is greater than or equal to the number of cards in your library/, `if your devotion to ${dv[1]} is greater than or equal to the number of cards in your library`); }
    // "whenever a player taps a land for mana, that player adds one mana of any type that land produced" (F9)
    // ("... for mana while you're the monarch": only while the condition holds; "one mana of any color")
    const lm = line.match(/^whenever (a player|you) taps? an? (land|plains|island|swamp|mountain|forest) for mana(?: while ([^,]+))?, (?:(?:that player|you|its controller) adds?|add) (?:an additional )?(one mana of any type that land produced|\{([wubrgc])\}|one mana of any color)\.?$/);
    const lmCond = lm?.[3] ? parseCondition(lm[3]) : null;
    if (lm && (!lm[3] || lmCond)) {
      p.effects.push({ when: 'static', do: 'landExtraMana', ...(lm[2] !== 'land' ? { landType: lm[2][0].toUpperCase() + lm[2].slice(1) } : {}), ...(lm[5] ? { produces: [lm[5].toUpperCase()] } : /any color/.test(lm[4]) ? { produces: ['W', 'U', 'B', 'R', 'G'] } : {}), ...(lmCond ? { condition: lmCond } : {}) });
      if (lm[1] === 'a player') p.notes.push('Symmetric: opponents get the extra mana too (ignored in goldfish).');
      state.modeledCount++; continue;
    }

    // --- keyword lines
    // equipment (B5): "Equip {1}" is an activated ability that attaches; "Equipped creature gets +1/-1 and has haste" changes
    // what the creature can do (toughness and haste matter here; the rest is combat)
    const equipLine = !forcedWhen && line.match(/^equip (\{[^}]+\}(?:\{[^}]+\})*)\.?$/);
    if (equipLine) { p.equip = parseCost(equipLine[1]); state.modeledCount++; continue; }
    // "Equip legendary creature {3}", "Equip commander {3}", "Equip Knight {1}": a cheaper equip for those creatures only
    // (p.equipFor: [{ cost, legendary | commander | subtype }])
    // "whenever ~ becomes unattached from a permanent, sacrifice that permanent" (an Equipment moved to another creature or
    // gone: the creature it left is sacrificed; when 'unattached', the engine passes that creature as the subject)
    if (!forcedWhen && /^whenever ~ becomes unattached from a permanent, sacrifice that permanent\.?$/.test(line)) {
      p.effects.push({ when: 'unattached', do: 'sacrificeSubject' });
      state.modeledCount++;
      continue;
    }
    // an equip ability granted to all our Equipment (702.6): "Equipment you control have equip {0} (as long as you control
    // three or more artifacts)", "Equipment you control have equip Knight {0}" (static: equipGrant { cost, subtype?, condition? })
    const equipGrant = !forcedWhen && line.match(/^equipment you control (?:have|has) equip (?:([a-z]+) )?(\{[^}]+\}(?:\{[^}]+\})*)(?: as long as ([^.]+))?\.?$/);
    const grantCond = equipGrant?.[3] ? parseCondition(equipGrant[3]) : null;
    if (equipGrant && (!equipGrant[3] || grantCond)) {
      p.effects.push({ when: 'static', do: 'equipGrant', cost: parseCost(equipGrant[2]), ...(equipGrant[1] ? { subtype: cap(equipGrant[1]) } : {}), ...(grantCond ? { condition: grantCond } : {}) });
      state.modeledCount++;
      continue;
    }
    const equipFor = !forcedWhen && line.match(/^equip (legendary creature|commander|[a-z]+) (\{[^}]+\}(?:\{[^}]+\})*)\.?$/);
    if (equipFor) {
      const who = equipFor[1] === 'legendary creature' ? { legendary: true } : equipFor[1] === 'commander' ? { commander: true } : { subtype: cap(equipFor[1]) };
      (p.equipFor ??= []).push({ cost: parseCost(equipFor[2]), ...who });
      state.modeledCount++;
      continue;
    }
    // the boost of an equipment or aura: "+2/+2", "+1/+1 for each artifact you control", "+x/+0, where x is the number of
    // forests you control" ({ power, toughness, per? }, or null when the count isn't read). "it" in the count is the
    // creature it's attached to ("for each aura and equipment attached to it").
    const attachBoost = (pw, tg, forEach, whereX) => {
      if (!pw) return { power: 0, toughness: 0 };
      const phrase = (forEach ?? whereX)?.replace(/ attached to it$/, ' attached to ~');
      const per = phrase ? countSpec(phrase) : null;
      if (phrase && !per) return null;
      const isX = [pw, tg].map(v => /x$/.test(v));
      // "+x/+1": a counted side next to a fixed one has no field yet
      if (isX.some(Boolean) !== !!whereX || (whereX && isX.some((x, i) => !x && +[pw, tg][i] !== 0))) return null;
      const n = (v, x) => x ? (v.startsWith('-') ? -1 : 1) : +v;
      return { power: n(pw, isX[0]), toughness: n(tg, isX[1]), ...(per ? { per } : {}) };
    };
    // "equipped/enchanted creature gets +2/+2 (for each … / , where x is …) (and has …, loses …, is a … in addition to its
    // other types, …)" or "… creature has …": [power, toughness, forEach, whereX, riders]
    const attachLine = who => {
      const m = line.match(new RegExp(`^${who} creature (?:gets ([+-](?:\\d+|x))\\/([+-](?:\\d+|x))(?: for each ([^.,"]+?)|, where x is ([^.,"]+?))?)?((?:(?:,? and |, )|(?<=creature ))${RIDER_VERB}\\b.*?)?\\.?$`));
      return m && (m[2] || m[5]) ? m : null;
    };
    // the boost goes in combat damage, the keywords the engine reads with it; every other rider stays out of scope on its
    // own (so the boost is played and the rest still shows); a goaded creature is an opponent's, not one to boost
    const takeAttach = (m, boost) => {
      const riders = attachRiders(m[5] ?? '');
      if (!riders) return false;
      const { per, ...pt } = boost;
      p.equipBoost = { ...pt, haste: riders.haste, ...(riders.keywords.length ? { keywords: riders.keywords } : {}),
        ...(riders.loses.length ? { loses: riders.loses } : {}), ...(per ? { per } : {}) };
      // a granted trigger of the creature itself ('has "whenever this creature attacks, ..."'): the same as the Equipment's or
      // Aura's own "whenever equipped creature attacks, ..." while it is attached, read as that line (attacks, combat damage
      // to a player, damage to an opponent, dies)
      const who = m[0].startsWith('equipped') ? 'equipped' : 'enchanted';
      for (const o of riders.out) {
        const trig = o.quoted && o.text.match(/^(whenever|when) (?:this creature|~) (attacks|deals combat damage to a player(?: or planeswalker| or battle)?|deals damage to an opponent|dies), (.+)$/);
        // (an effect that names the creature itself - "~", "this creature" - stays unread: it would read as this card)
        if (trig && !/this creature|~/.test(trig[3])) lines.push(`${trig[1]} ${who} creature ${trig[2]}, ${trig[3]}.`);
        else addOut(o.scope ?? scopeOf(o.text) ?? 'other', o.text);
      }
      state.modeledCount++;
      return true;
    };
    const equipped = !forcedWhen && attachLine('equipped');
    const equipBoost = equipped && attachBoost(equipped[1], equipped[2], equipped[3], equipped[4]);
    if (equipped && equipBoost && takeAttach(equipped, equipBoost)) continue;
    // an aura on your creature ("Enchant creature" + "Enchanted creature gets +2/+2 and has flying"): the same boost as
    // equipment, attached as it enters (to the creature the pilot picks), and gone when that creature leaves
    // ("enchant green creature", "enchant nonlegendary creature": only such a creature; p.enchantWhich, a subject)
    // an aura that holds another player's permanent down (rule 303.4): "enchanted creature can't attack or block",
    // "enchanted permanent doesn't untap during its controller's untap step", "enchanted creature loses all abilities",
    // "when ~ enters, tap enchanted creature": p.auraHarm ({ keywords, lose, tap }), a layer on the permanent of another
    // player it enchants (Game.enter); its controller's attacks, blocks and untap step read the keywords
    const harmAura = !forcedWhen && types.includes('Enchantment') && /\bAura\b/.test(card.type_line ?? '');
    const harmTap = harmAura && /^when ~ enters(?: the battlefield)?, tap enchanted (?:creature|permanent|artifact|land)\.?$/.test(line);
    const harmLine = harmAura && !harmTap && line.match(/^enchanted (?:creature|permanent|artifact|land|planeswalker) (.+?)\.?$/);
    const harmParts = harmLine ? harmLine[1].split(/,? and |, /).map(s => s.trim()) : null;
    const HARM = { "can't attack or block": ["can't attack", "can't block"], "can't attack": ["can't attack"], "can't block": ["can't block"],
      "doesn't untap during its controller's untap step": ["doesn't untap"], 'loses all abilities': ['lose'],
      "its activated abilities can't be activated": ['no activated abilities'], "its activated abilities can't be activated unless they're mana abilities": ['no activated abilities'] };
    if (harmTap || (harmParts && harmParts.every(s => HARM[s]))) {
      const h = (p.auraHarm ??= { keywords: [] });
      if (harmTap) h.tap = true;
      for (const k of (harmParts ?? []).flatMap(s => HARM[s])) if (k === 'lose') h.lose = true; else if (!h.keywords.includes(k)) h.keywords.push(k);
      state.modeledCount++; continue;
    }
    const enchantLine = lines.map(l => l.match(/^enchant ((?:[a-z-]+ )*?creature)(?: you control)?$/)).find(Boolean);
    const enchantWhich = enchantLine && enchantLine[1] !== 'creature' ? parseSubject(enchantLine[1]) : null;
    const enchantsCreature = !!enchantLine && (enchantLine[1] === 'creature' || !!enchantWhich);
    if (enchantWhich && types.includes('Enchantment')) p.enchantWhich = enchantWhich;
    const enchanted = !forcedWhen && types.includes('Enchantment') && /\bAura\b/.test(card.type_line ?? '')
      && enchantsCreature && attachLine('enchanted');
    // "+1/+1 for each enchantment you control": the boost is per count (`per`, a count spec)
    const auraBoost = enchanted && attachBoost(enchanted[1], enchanted[2], enchanted[3], enchanted[4]);
    // (a keyword-only aura counts when it gives one of ours something good and nothing else: "enchanted creature has
    // flying"; one that also changes the creature - "is a 0/1 … and loses all other abilities" - is for an opponent's)
    const auraRiders = enchanted && auraBoost?.power === 0 && auraBoost.toughness >= 0 && attachRiders(enchanted[5] ?? '');
    const auraKeyword = auraRiders && !auraRiders.out.length && !auraRiders.loses.length
      && auraRiders.keywords.some(k => !['defender', "can't block", 'must attack'].includes(k));
    // (a toughness-only boost - "+0/+2", "+0/+10" - helps one of ours survive damage and fights)
    const auraTough = auraRiders && !auraRiders.out.length && !auraRiders.loses.length && auraBoost.toughness > 0;
    if (enchanted && auraBoost && (auraBoost.power > 0 || auraKeyword || auraTough || /\bhaste\b/.test(enchanted[5] ?? '')) && takeAttach(enchanted, auraBoost)) {
      p.auraBoost = true;
      continue;
    }
    // an aura that shrinks the creature it enchants ("enchanted creature gets -2/-2", "-1/-1 for each swamp you control",
    // "gets -3/-2 and can't block"): removal of a creature of the other players for as long as it stays (interactionOf
    // reads the line: -N/-N with the toughness part, src/profile/interaction.js)
    if (enchanted && auraBoost && auraBoost.toughness < 0 && auraBoost.power <= 0) {
      const riders = attachRiders(enchanted[5] ?? '');
      if (riders && !riders.out.length && interactionOf(line.replace(/\.$/, ''))) {
        addOut('interaction', line.replace(/\.$/, ''));
        state.modeledCount++; continue;
      }
    }
    // another boost line of an aura or equipment, also while a condition holds: "enchanted creature has vigilance as long
    // as you control a black or green permanent", "as long as enchanted creature is white, it gets +1/+1 and has
    // lifelink", "as long as equipped creature is legendary, it has hexproof", "enchanted creature gets +2/+2 as long as
    // it's a vampire": a part of the boost (equipBoost.parts) with a condition on the game (`condition`, read by
    // conditionMet) or on the creature it is attached to (`is`, a subject); the engine adds the parts that hold
    // (Game.attachedParts). Without a condition it adds to the boost of an earlier line.
    const attachedPart = (() => {
      if (forcedWhen) return null;
      const isEquip = /\bEquipment\b/.test(card.type_line ?? '');
      const isAura = types.includes('Enchantment') && /\bAura\b/.test(card.type_line ?? '') && enchantsCreature;
      if (!isEquip && !isAura) return null;
      const who = isEquip ? 'equipped' : 'enchanted';
      let body = line.replace(/\.$/, ''), condText = null, isText = null;
      let m;
      if ((m = body.match(new RegExp(`^as long as ${who} creature is (?:an? )?([a-z, -]+?), (?:it|${who} creature) (.+)$`)))) { isText = m[1]; body = `${who} creature ${m[2]}`; }
      else if ((m = body.match(new RegExp(`^as long as (.+?), ${who} creature (.+)$`)))) { condText = m[1]; body = `${who} creature ${m[2]}`; }
      else if ((m = body.match(new RegExp(`^(${who} creature .+?) as long as (?:it's (?:an? )?([a-z, -]+)|(.+))$`)))) { body = m[1]; isText = m[2] ?? null; condText = m[3] ?? null; }
      else if (!p.equipBoost) return null;
      if (!body.startsWith(`${who} creature `)) return null;
      const is = isText ? parseSubject(/creature$/.test(isText) ? isText : `${isText} creature`) : null;
      const condition = condText ? parseCondition(condText) : null;
      if ((isText && !is) || (condText && !condition)) return null;
      const am = body.match(new RegExp(`^${who} creature (?:gets ([+-](?:\\d+|x))\\/([+-](?:\\d+|x))(?: for each ([^.,"]+?)|, where x is ([^.,"]+?))?)?((?:(?:,? and |, )|(?<=creature ))${RIDER_VERB}\\b.*?)?$`));
      if (!am || !(am[2] || am[5])) return null;
      const boost = attachBoost(am[1], am[2], am[3], am[4]);
      const riders = attachRiders(am[5] ?? '');
      if (!boost || !riders || riders.loses.length || boost.power < 0 || boost.toughness < 0) return null;
      if (!(boost.power > 0 || boost.toughness > 0 || riders.keywords.length || riders.haste)) return null;
      return { boost, riders, is, condition };
    })();
    if (attachedPart) {
      const { boost, riders, is, condition } = attachedPart;
      const part = { ...boost, ...(riders.keywords.length ? { keywords: riders.keywords } : {}), ...(riders.haste ? { haste: true } : {}) };
      if (!is && !condition && p.equipBoost && !part.per && !p.equipBoost.per) {
        const b = p.equipBoost;
        b.power += part.power; b.toughness += part.toughness;
        if (part.keywords) b.keywords = [...new Set([...(b.keywords ?? []), ...part.keywords])];
        if (part.haste) b.haste = true;
      } else {
        p.equipBoost ??= { power: 0, toughness: 0, haste: false };
        (p.equipBoost.parts ??= []).push({ ...part, ...(is ? { is } : {}), ...(condition ? { condition } : {}) });
        if (!/\bEquipment\b/.test(card.type_line ?? '')) p.auraBoost = true;
      }
      for (const o of riders.out) addOut(o.scope ?? scopeOf(o.text) ?? 'other', o.text);
      state.modeledCount++; continue;
    }
    // "~ can't be blocked": a blocker never stops it (as an evasion keyword)
    if (!forcedWhen && /^~ can't be blocked\.?$/.test(line)) { p.keywords = [...p.keywords, 'unblockable']; state.modeledCount++; continue; }
    // power and toughness from a count (a characteristic-defining ability, rule 604.3): "~'s power and toughness are each
    // equal to the number of artifacts you control", "~'s power is equal to ... and its toughness is equal to that number plus 1"
    const ptBoth = !forcedWhen && line.match(/^~'s power and toughness are each equal to (.+?)\.?$/);
    const ptSplit = !forcedWhen && line.match(/^~'s power is equal to (.+?)(?: and its toughness is equal to (that number|.+?)(?: plus (\d+))?)?\.?$/);
    // "as ~ enters, exile an instant or sorcery card from your graveyard": the card "the exiled card" then is
    const asEnters = !forcedWhen && line.match(/^as ~ enters, exile an? (.+?) card from your graveyard\.?$/);
    if (asEnters && /^(?:instant|sorcery|creature|artifact|enchantment)(?: or (?:instant|sorcery|creature|artifact|enchantment))?$/.test(asEnters[1])) {
      p.effects.push({ when: 'asEnters', do: 'exileLinked', from: 'graveyard', filter: { type: asEnters[1] } });
      state.modeledCount++; continue;
    }
    const ptPower = ptBoth && /^the exiled card's mana value$/.test(ptBoth[1]) && p.effects.some(e => e.do === 'exileLinked') ? { count: 'mv', of: 'linked' } : ptBoth ? countSpec(ptBoth[1]) : ptSplit ? countSpec(ptSplit[1]) : null;
    if (ptPower) {
      const tough = ptBoth || ptSplit[2] === 'that number' ? ptPower : ptSplit[2] ? countSpec(ptSplit[2]) : null;
      p.ptCount = { power: ptPower, ...(tough ? { toughness: tough, plus: ptSplit?.[3] ? +ptSplit[3] : 0 } : {}) };
      state.modeledCount++; continue;
    }
    // an aura that turns the creature into something else (layers 4, 6, 7b): "enchanted creature loses all abilities and is a
    // green Elk creature with base power and toughness 3/3", "enchanted creature is an Insect artifact creature with base power
    // and toughness 0/1 and has indestructible, and it loses all other abilities, card types, and creature types"
    const turned = !forcedWhen && line.match(/^enchanted creature (loses all abilities and )?is an? ([a-z ]+?)creature with base power and toughness (\d+)\/(\d+)(?: and has ([a-z, ]+?))?(, and it loses all other abilities, card types, and creature types)?\.?(?: \(.*\))?$/);
    if (turned && (turned[1] || turned[6])) {
      const words = turned[2].replace(/\b(?:white|blue|black|red|green|colorless|and)\b/g, ' ').trim().split(/\s+/).filter(Boolean);
      p.auraLayer = { lose: true, replaceTypes: true, types: ['Creature', ...words.filter(w => w === 'artifact').map(() => 'Artifact')],
        subtypes: words.filter(w => w !== 'artifact').map(w => w[0].toUpperCase() + w.slice(1)), power: +turned[3], toughness: +turned[4],
        keywords: grantedKeywords(turned[5] ?? '').keywords ?? [] };
      state.modeledCount++; continue;
    }
    // its own boost by a count: "~ gets +1/+1 for each color among permanents you control" (no "until end of turn")
    const selfBoost = !forcedWhen && line.match(/^~ gets \+(\d+)\/\+(\d+) for each (.+?)\.?$/);
    // ("attached to it" is this creature: the count reads "attached to ~")
    const boostCount = selfBoost ? countSpec(selfBoost[3].replace(/ attached to it$/, ' attached to ~')) : null;
    if (boostCount) { p.ptBoost = { power: +selfBoost[1], toughness: +selfBoost[2], per: boostCount }; state.modeledCount++; continue; }
    // its own boost while a condition holds: "~ gets +2/+2 as long as you control an artifact", "as long as there are seven
    // or more cards in your graveyard, ~ gets +1/+0 and has flying": an anthem on itself with that condition
    // Also after an ability word ("delirium — as long as ..., this creature gets +2/+2, has flying, and attacks each combat if
    // able"), with the riders an aura's boost reads (attachRiders: keywords, "can't block", "can't be blocked", "attacks each
    // combat if able"; any other rider stays out of scope on its own), "during your turn" (a condition), "as long as it's
    // attacking" (on.attacking), and a smaller number ("gets -1/-0", "+1/-1": its own size, no condition needed when a
    // rider comes with it: "~ gets +1/+1 and can't block")
    const selfIf = !forcedWhen && line.match(new RegExp(`^(?:[a-z' ]+ — )?(?:(as long as [^,]+|during your turn), )?(?:~|this creature) gets ([+-]\\d+)\\/([+-]\\d+)((?:,? and |, )${RIDER_VERB}\\b.*?)?(?: (as long as .+?|during your turn))?\\.?$`));
    const selfCondText = selfIf && !(selfIf[1] && selfIf[5]) ? (selfIf[1] ?? selfIf[5] ?? null) : undefined;
    const selfAttacking = selfCondText === "as long as it's attacking";
    const selfCond = selfCondText && !selfAttacking ? parseCondition(selfCondText.replace(/^as long as /, '')) : null;
    const selfRiders = selfIf && selfCondText !== undefined && attachRiders(selfIf[4] ?? '');
    if (selfRiders && !selfRiders.haste && !selfRiders.loses.length && (selfCond || selfAttacking || (!selfCondText && selfIf[4]))
      && (+selfIf[2] !== 0 || +selfIf[3] !== 0 || selfRiders.keywords.length)) {
      p.effects.push({ when: 'static', do: 'anthem', power: +selfIf[2], toughness: +selfIf[3], ...(selfRiders.keywords.length ? { keywords: selfRiders.keywords } : {}),
        on: { self: true, ...(selfAttacking ? { attacking: true } : {}) }, ...(selfCond ? { condition: selfCond } : {}) });
      for (const o of selfRiders.out) addOut(o.scope ?? scopeOf(o.text) ?? 'other', o.text);
      state.modeledCount++; continue;
    }
    // "~ has first strike as long as it's attacking": an anthem on itself that counts only while it attacks
    const selfAtk = !forcedWhen && line.match(/^(?:~|this creature) has ([a-z, ]+?) as long as it's attacking\.?$/);
    if (selfAtk && allSimulated(selfAtk[1].replace(/, and /g, ', ')) && grantedKeywords(selfAtk[1]).keywords && !/\bhaste\b/.test(selfAtk[1])) {
      p.effects.push({ when: 'static', do: 'anthem', power: 0, toughness: 0, ...grantedKeywords(selfAtk[1].replace(/, and /g, ', ')), on: { self: true, attacking: true } });
      state.modeledCount++; continue;
    }
    // its own keywords while a condition holds: "during your turn, ~ has first strike","this creature has flying as long
    // as you control a wizard", "metalcraft — it has indestructible as long as you control three or more artifacts": an
    // anthem of +0/+0 on itself. ("it" only when the condition is about the creature itself or the game, not another
    // creature; haste is left out: it would need a conditional grantHaste)
    const selfKw = !forcedWhen && line.match(/^(?:[a-z' ]+ — )?(?:(during your turn|as long as [^,]+), )?(~|this creature|it) has ([a-z, :]+?)(?: (as long as .+?|during your turn))?\.?$/);
    const selfKwCond = selfKw && !!selfKw[1] !== !!selfKw[4] ? selfKw[1] ?? selfKw[4] : null;
    const selfKwOk = selfKwCond && !/\b(?:enchanted|equipped|that|target) creature|\bhaste\b/.test(line)
      && allSimulated(selfKw[3]) && grantedKeywords(selfKw[3]).keywords;
    const selfKwParsed = selfKwOk ? parseCondition(selfKwCond) : null;
    if (selfKwParsed) {
      p.effects.push({ when: 'static', do: 'anthem', power: 0, toughness: 0, ...grantedKeywords(selfKw[3]), on: { self: true }, condition: selfKwParsed });
      state.modeledCount++; continue;
    }
    // life gain replacements: "if you would gain life, you gain twice that much life instead", "... that much life plus 1 instead"
    const life = !forcedWhen && line.match(/^if you would gain life, you gain (twice that much|that much) life(?: plus (\d+))? instead\.?$/);
    if (life && (life[1] === 'twice that much' || life[2])) { p.effects.push({ when: 'static', do: 'lifeMod', ...(life[2] ? { plus: +life[2] } : { factor: 2 }) }); state.modeledCount++; continue; }
    // prevention on a creature of its own (rule 615): "prevent all combat damage that would be dealt to ~", "... to and dealt
    // by ~" (keywords: "no combat damage to", "no damage to", "no combat damage by")
    const prevent = !forcedWhen && (line.match(/^prevent all (combat )?damage that would be dealt to (and dealt by )?~\.?$/) ?? line.match(/^if damage would be dealt to ~, prevent that damage\.?$/));
    if (prevent) { p.keywords = [...p.keywords, prevent[1] ? 'no combat damage to' : 'no damage to', ...(prevent[2] ? ['no combat damage by'] : [])]; state.modeledCount++; continue; }
    // damage modifiers: "if a source you control would deal damage to an opponent or a permanent an opponent controls, it
    // deals double that damage instead", "... that much damage plus 2 instead" (a red source: Torbran), "if a source would
    // deal damage to a permanent or player, it deals double that damage to that permanent or player instead"
    const dmg = !forcedWhen && line.match(/^if a (red |white |blue |black |green )?source( you control)? would deal (noncombat |combat )?damage to (an opponent or a permanent an opponent controls|a permanent or player|an opponent), it deals (double|triple|that much) (?:that )?damage(?: plus (\d+))?(?: to that (?:permanent or player|player or permanent|player))? instead\.?$/);
    if (dmg && (dmg[6] || dmg[5] !== 'that much')) {
      const color = dmg[1] ? { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' }[dmg[1].trim()] : null;
      p.effects.push({ when: 'static', do: 'damageMod', by: dmg[2] ? 'yours' : 'any', to: /opponent/.test(dmg[4]) ? 'opponents' : 'any',
        ...(dmg[4] === 'an opponent' ? { playersOnly: true } : {}), ...(dmg[3] ? { only: dmg[3].trim() } : {}), ...(color ? { colors: [color] } : {}),
        ...(dmg[6] ? { plus: +dmg[6] } : { factor: dmg[5] === 'double' ? 2 : 3 }) });
      state.modeledCount++; continue;
    }
    // graveyards replaced by exile (rule 614): "if a card or token would be put into a graveyard from anywhere, exile it
    // instead"; "... into an opponent's graveyard ..." (also "a card you didn't control")
    const toExile = !forcedWhen && line.match(/^if a (?:card|card or token|nontoken permanent|card you didn't control) would be put into (a|an opponent's) graveyard from anywhere, exile it instead\.?$/);
    if (toExile) { p.effects.push({ when: 'static', do: 'graveyardReplace', who: toExile[1] === 'a' ? 'any' : 'opponents' }); state.modeledCount++; continue; }
    // a replacement of dying (rule 614): "if a creature an opponent controls would die, exile it instead", "if ~ would die,
    // exile it instead", "... would die, instead exile that card and create a 2/2 black zombie creature token"
    const dies = !forcedWhen && line.match(/^if (~|a (nontoken )?creature(?: an opponent controls| you control| your opponents control)?|another (nontoken )?creature(?: you control)?) would die, (?:exile it instead|instead exile (?:it|that card)(?: and (create .+?))?)\.?$/);
    if (dies) {
      const extra = dies[4] ? parseToken(dies[4]) : null;
      if (!dies[4] || extra) {
        const who = dies[1] === '~' ? 'self' : /opponent/.test(dies[1]) ? 'opponents' : /you control/.test(dies[1]) ? 'yours' : 'any';
        p.effects.push({ when: 'static', do: 'dieReplace', who, ...(dies[2] || dies[3] ? { nontoken: true } : {}), ...(/^another/.test(dies[1]) ? { another: true } : {}),
          ...(extra ? { then: [{ do: 'createToken', n: extra.n ?? 1, token: extra.profile, ...(extra.tapped ? { tapped: true } : {}) }] } : {}) });
        state.modeledCount++; continue;
      }
    }
    // block restrictions of its own: "~ can't block", "~ can't be blocked by more than one creature", "~ can't be blocked
    // by creatures with power 2 or less"
    if (!forcedWhen && /^~ attacks each combat if able\.?$/.test(line)) { p.keywords = [...p.keywords, 'must attack']; state.modeledCount++; continue; }
    if (!forcedWhen && /^~ can't block\.?$/.test(line)) { p.keywords = [...p.keywords, "can't block"]; state.modeledCount++; continue; }
    if (!forcedWhen && /^~ can't be blocked by more than one creature\.?$/.test(line)) { p.keywords = [...p.keywords, 'one blocker']; state.modeledCount++; continue; }
    // "untap all permanents you control during each other player's untap step", "untap ~ during ...": our permanents untap in
    // every other player's untap step too (opponentUntap, Game.opponentEvent)
    const otherUntap = !forcedWhen && line.match(/^(?:as long as ([^,]+), )?untap (?:(?:all|each) (.+?) you control( with (?:a|an|one or more) [a-z+\/0-9-]+ counters? on (?:it|them))?|~) during each other player's untap step\.?$/);
    const untapOn = otherUntap && (otherUntap[2] ? parseSubject(`${otherUntap[2]} you control${otherUntap[3] ?? ''}`) : { self: true });
    const untapCond = otherUntap?.[1] ? parseCondition(otherUntap[1]) : null;
    if (untapOn && (!otherUntap[1] || untapCond)) { const { yours, ...on } = untapOn; p.effects.push({ when: 'opponentUntap', do: 'untapYours', on, ...(untapCond ? { condition: untapCond } : {}) }); state.modeledCount++; continue; }
    const blockTax = !forcedWhen && line.match(/^(as long as ~ is attacking, )?creatures can't block unless their controller pays \{(\d+)\} for each (?:of those creatures|creature they control that's blocking)\.?$/);
    if (blockTax) { p.blockTax = { n: +blockTax[2], ...(blockTax[1] ? { whileAttacking: true } : {}) }; state.modeledCount++; continue; }
    const minPower = !forcedWhen && line.match(/^~ can't be blocked by creatures with power (\d+) or less\.?$/);
    if (minPower) { p.minBlockerPower = +minPower[1] + 1; state.modeledCount++; continue; }
    const hide = !forcedWhen && line.match(/^hideaway (\d+)$/);
    if (hide) { p.effects.push({ when: 'etb', do: 'exileLinked', from: 'library', look: +hide[1] }); state.modeledCount++; continue; }
    // casting this card from the graveyard, or an ability that works there (src/profile/read/graveyard.js)
    const fromGy = forcedWhen ? null : graveyardLine(line, p);
    if (fromGy && maxSpeed) { unmodeled.push(`max speed — ${line}`); continue; }        // (a condition, not an ability word: rule 702.179)
    if (fromGy) {
      if (fromGy.casts) p.alt.graveyardCast = [...(p.alt.graveyardCast ?? []), ...fromGy.casts];
      if (fromGy.effects) p.effects.push(...fromGy.effects);
      if (fromGy.counters) for (const w of p.alt.graveyardCast) if (w.name === 'escape') w.counters = fromGy.counters;
      state.modeledCount++; continue;
    }
    if (!forcedWhen && keywordLine(line, state, addOut)) continue;

    // --- planeswalker loyalty abilities "+1: ...", "-3: ..."
    const loyal = isPlaneswalker && !forcedWhen ? line.match(/^([+-]?(?:\d+|x)): (.+)$/) : null;
    if (loyal) {
      const multi = parseMulti(loyal[2], { when: 'loyalty', linked: p.effects.some(e => e.do === 'exileLinked') });
      const effects = [...multi.effects];
      const sctx = { identity, refs: {}, attacher: attacherOf(p), noGrammar: OPPONENT_CARDS.test(line) }; remember(sctx, effects);
      const outBefore = p.outOfScope.length;
      for (const [i, s] of sentences(multi.rest).entries()) {
        sctx.next = sentences(multi.rest)[i + 1] ?? '';
        const r = parseSentence(s, sctx); shareCount(s, r.effects, effects);
        applyEffects(effects, r.effects, p);
        if (r.assumed) { p.notes.push(`Condition not modeled, assumed met: «${r.assumed}».`); drop(p, 'condition', r.assumed); }
        noteSwallowed(p, r);
        r.outOfScope.forEach(o => addOut(o.scope, o.text, 'loyalty', o));
        handleLeftover(r.leftover, leftoverContext(r.leftover ?? '', line));
      }
      triggerRemoval(p.outOfScope.slice(outBefore), effects, 'loyalty');
      const real = effects.filter(e => e.do);
      p.effects.push(...real.map(e => ({ when: 'loyalty', loyalty: loyal[1], ...e })));
      if (real.some(e => e.do !== 'interaction')) state.modeledCount++;
      continue;
    }

    // 'enchanted land has "{1}{G}, {T}: create a ... token"', 'lands you control have "{T}: create a Treasure token"': the
    // ability is ours all the same, with the enchanted permanent (or one of our lands) tapped for its {T}
    const given = forcedWhen ? null : line.match(/^(enchanted (?:land|creature)|lands you control) ha(?:s|ve) "((?:\{[^}]+\})*(?:, )?\{t\}): (create [^"]+?)\.?"\.?$/);
    if (given && !/this (?:creature|land)|~/.test(given[3])) {
      const before = p.effects.length, gaps = unmodeled.length, outs = p.outOfScope.length;
      handleActivated(given[2].replace(/,? ?\{t\}$/, '') || '{0}', given[3], line, state, addOut, handleLeftover);
      const own = p.effects.slice(before);
      if (own.length && own.every(e => e.do === 'createToken' || e.do === 'treasure' || e.do === 'investigate') && unmodeled.length === gaps && p.outOfScope.length === outs) {
        for (const e of own) e.tapOther = { n: 1, ...(/^enchanted/.test(given[1]) ? { attached: true } : { filter: { type: 'land' } }) };
        lastWhen = 'activated'; lastEv = null;
        continue;
      }
      p.effects.length = before; unmodeled.length = gaps; p.outOfScope.length = outs;
    }

    // --- activated abilities "cost: effect"
    const act = forcedWhen ? null : line.match(/^([^.:"]{1,120}?):\s(.+)$/);
    if (act && /\{|sacrifice|discard|exile|pay|remove|tap an|tap \w+ untapped|return|put an? |put \w+ [a-z+\/0-9-]+ counters? on/.test(act[1]) && !/^(when|whenever|at |as )/.test(act[1])) {
      lastWhen = 'activated'; lastEv = null;
      state.modalCost = null;
      if (/^choose (?:one|two|one or more|one or both)\s*—?$/.test(act[2].trim())) { state.modalCost = act[1]; continue; }   // the modes follow as bullets
      handleActivated(act[1], act[2], line, state, addOut, handleLeftover);
      continue;
    }

    if (/^∞/.test(line)) { addOut('other', line, 'harnessed'); continue; }

    // --- triggered abilities and spell/static text
    let when = forcedWhen ?? (isSpell ? 'resolve' : 'static'), body = line;
    // "whenever ~ dies or another artifact you control is put into a graveyard from the battlefield, ...": one moment, "~ or another ..."
    line = line.replace(/^(whenever ~) dies( or another [a-z ]+ is put into a graveyard from the battlefield, )/, '$1$2');
    // "whenever a creature you control dies while ~ is in your graveyard, ...": the same as "..., if ~ is in your graveyard, ..."
    line = line.replace(/^(whenever [^,]+) while (~ is in your graveyard), /, '$1, if $2, ');
    // condition may itself contain a list: "whenever you cast an artifact, instant, or sorcery spell, ..."
    const trig = line.match(/^(when|whenever|at the beginning of) ([^,]+(?:, (?:or |and )?(?:artifact|instant|sorcery|creature|enchantment|planeswalker|land|aura|equipment|vehicle|battle|legendary|noncreature)\b[^,]*)*), (.+)$/);
    // a mode ("• ...") of a triggered ability belongs to that trigger: the same event filter ("whenever you attack": once)
    let ev = forcedWhen && forcedWhen === lastWhen && !trig ? lastEv : null;
    let trigCond = null, tax = null;
    if (trig) {
      const cond = trig[2];
      body = trig[3];
      ev = /^~ leaves the battlefield$/.test(cond) && /^(?:create |it deals \w+ damage to (?:any target|each opponent))/.test(body) ? { when: 'permanentLeaves', on: { self: true, includeSelf: true } } : parseEvent(cond);   // our own actions: you cast, enters, dies, sacrifice, discard, draw (src/profile/events.js)
      when = /you cast (?:this spell|~)/.test(cond) ? 'cast'
        : /^~ enters|^~ is put onto the battlefield/.test(cond) ? 'etb'
        : /~ dies|^~ is put into (?:a|your) graveyard from the battlefield$/.test(cond) ? 'dies'
        // the permanent an Equipment or Aura is attached to (rule 301.5, 303.4): it dies ("that card", "it" in the effect is
        // that creature's card: ref 'attached'), "dies or is put into exile"; it attacks; it deals combat damage to a player
        // ("deals damage to an opponent": the damage a creature deals, in combat)
        : /^(?:equipped|enchanted) creature dies$|^enchanted (?:creature|permanent) is put into a graveyard$/.test(cond) ? 'attachedDies'
        : /^enchanted (?:creature|permanent) dies or is put into exile$/.test(cond) ? 'attachedLeaves'
        : /^(?:equipped|enchanted) creature attacks$|^(?:~|this creature) or (?:equipped|enchanted) creature attacks$/.test(cond) ? 'equippedAttack'
        // "deals combat damage" with no recipient: to a player or a creature; "becomes blocked (by a creature)"
        : /^(?:equipped|enchanted) creature deals combat damage$/.test(cond) ? 'attachedAnyCombatDamage'
        : /^(?:~ or )?(?:equipped|enchanted) creature becomes blocked(?: by a creature)?$/.test(cond) ? 'attachedBlocked'
        : /^(?:equipped|enchanted) creature deals (?:combat )?damage to (?:a player|an opponent)$|^(?:equipped|enchanted) creature deals combat damage to a player or (?:planeswalker|battle)$/.test(cond) || /^(?:~|this creature) or (?:equipped|enchanted) creature deals combat damage to a player$/.test(cond) ? 'attachedCombatDamage'
        : /^~ becomes tapped$/.test(cond) ? 'selfTapped'          // (simulated when it attacks: the way a creature without a tap ability gets tapped)
        : /^~ becomes monstrous$/.test(cond) ? 'monstrous'       // when its monstrosity ability resolves (the first time, rule 702.94)
        : /^(?:the next turn's|your next) upkeep$/.test(cond) && isSpell ? 'resolve'     // a delayed action of a spell (delay: 'upkeep' below)
        : /your upkeep|^each upkeep$/.test(cond) ? 'upkeep'
        : /your draw step/.test(cond) ? 'drawStep'
        : /^~ and at least \w+ other creatures attack$/.test(cond) ? 'attack'     // battalion: a condition on the number of attackers (below)
        : /^~ exploits a creature$/.test(cond) ? 'exploits'
        : /~ attacks/.test(cond) ? 'attack'
        // blocks: "whenever ~ blocks (a creature)", "whenever ~ becomes blocked", "whenever ~ blocks or becomes blocked"
        : /^~ blocks(?: a creature)?(?: or becomes blocked(?: by a creature)?)?$/.test(cond) ? 'blocks'
        : /^~ becomes blocked(?: by a creature)?$/.test(cond) ? 'becomesBlocked'
        // being attacked (at a table): "whenever a creature attacks you or a planeswalker you control" (each attacker),
        // "whenever an opponent attacks you" (once); "a creature with / without flying": only such attackers (on.flying)
        : /^a creature(?: with power \d+ or greater| with flying| without flying)? attacks you(?: or a planeswalker you control)?$|^(?:an opponent|a player) attacks you(?: and\/or (?:one or more )?planeswalkers? you control| or a planeswalker you control)?$|^one or more creatures attack you$/.test(cond) ? 'attacksYou'
        : /^~ deals (?:combat )?damage to (?:a player|an opponent)$|^~ deals combat damage to a player or (?:planeswalker|battle)$/.test(cond) ? 'combatDamage'
        : /^~ deals combat damage$/.test(cond) && /^you may sacrifice it\. if you do, you may cast the exiled card without paying its mana cost\.?$/.test(trig[3]) ? 'combatDamage'
        // the monarch changes hands (rule 724): "whenever you / an opponent / a player becomes the monarch" (on.who)
        : /^(?:you|an opponent|a player) becomes? the monarch$/.test(cond) ? 'becomesMonarch'
        : /^you complete a dungeon$/.test(cond) ? 'completeDungeon'
        // combat damage between creatures at a table, only for a body that is removal (removalOnly): "whenever ~ deals
        // (combat) damage to a creature, destroy that creature", "whenever ~ is dealt damage, <removal> / <damage to a
        // player>" (PLAYER_DAMAGE_ONLY), and an
        // equipment's "whenever equipped creature attacks, <removal>"
        : /^~ deals (?:combat )?damage to a creature$/.test(cond) && removalOnly(trig[3], 'damagesCreature') ? 'damagesCreature'
        : /^~ is dealt damage$/.test(cond) && (removalOnly(trig[3], 'dealtDamage') || PLAYER_DAMAGE_ONLY.test(trig[3])) ? 'dealtDamage'
        : /combat on your turn/.test(cond) ? 'combat'
        : /you cycle ~/.test(cond) ? 'cycle'
        : /enchanted (?:land|forest|island|swamp|mountain|plains) is tapped for mana/.test(cond) ? 'landTapped'
        : /^a land you control enters|^a land enters the battlefield under your control|^one or more lands you control enter|^a land enters$/.test(cond) ? 'landfall'
        : /postcombat main phase/.test(cond) && /additional beginning phase/.test(trig[3]) ? 'postcombatMain'   // the enchanted player: assumed to be you
        : /main phase/.test(cond) ? 'mainPhase'
        : /^(?:your|each|the) end step$/.test(cond) ? 'endStep'
        : /^each opponent's upkeep$/.test(cond) && upkeepRemoval(trig[3]) ? 'opponentUpkeep'
        : ev ? ev.when
        : oppEvent(cond)?.when ?? 'other:' + cond;
      if (ev && when !== ev.when) ev = null;
      if (!ev && OPP_WHENS.includes(when)) ev = oppEvent(cond);
      if (when === 'cast') p.notes.push('Triggers on cast: works even if the spell is countered.');
      trigCond = droppedHalf(p, cond, when) ?? null;
      if (OPP_WHENS.includes(when)) {
        trigCond = oppMomentCondition(cond) ?? trigCond;
        const t = oppTax(body);
        if (t) { body = t.body; tax = t.tax; }
        // another choice of that player ("unless they discard a card", "unless they pay {x}"): the whole ability stays
        // unread (read without it, it would always happen)
        // (our own optional payment, "you may pay {1}. if you do, draw a card", is read with its effects: grammar payCost)
        // (a punisher the life reader reads, "loses 5 life unless they discard a card": src/profile/read/life.js)
        else if (/\bunless\b|\bmay pay\b/.test(body.replace(/^you may pay (?:\{[^}]+\})+\. if you do, /, '').replace(PUNISHER, ''))) when = 'other:' + cond;
        // an intervening "if" the condition reader can't read ("if that player controls more creatures than you"): the
        // whole ability stays unread (read without it, it would always happen)
        const lead = body.match(/^if ([^,]+), /);
        if (lead && !parseCondition(lead[1])) when = 'other:' + cond;
      }
    }
    lastWhen = when; lastEv = ev;
    const alsoDies = when === 'etb' && trig && /or (?:is put into a graveyard from the battlefield|dies)/.test(trig[2]);
    // "when ~ enters or attacks": the same effects on attack too (C3: the goldfish combat step)
    const alsoAttacks = when === 'etb' && trig && /or attacks/.test(trig[2]);
    // "when ~ enters and at the beginning of your upkeep": the same effects each upkeep
    const alsoUpkeep = when === 'etb' && trig && / and at the beginning of your upkeep$/.test(trig[2]);
    // "when ~ enters or is turned face up": the same effects as it turns face up (Game.turnFaceUp)
    const alsoTurnedUp = when === 'etb' && trig && /or is turned face up/.test(trig[2]);
    // "whenever ~ or equipped creature attacks" (a creature that can become an Equipment, reconfigure 702.151): the same
    // effects when ~ itself does it, "it" then ~ itself
    const alsoSelf = ATTACHED_WHENS.includes(when) && trig && /^(?:~|this creature) or /.test(trig[2]) ? { equippedAttack: 'attack', attachedCombatDamage: 'combatDamage', attachedBlocked: 'becomesBlocked' }[when] : null;
    const condScope = when.startsWith('other:') && (!/enters|is tapped for mana/.test(when) || /opponent/.test(when)) ? scopeOf(when) : null;
    if (condScope) {                 // e.g. "whenever an opponent draws a card, ..." or attack triggers: whole ability out of scope
      addOut(condScope, line, when);
      continue;
    }
    // removal of the creature dealt damage (removalOnly checked the body): its sentences as they are, for triggerRemoval
    // (the sentence patterns would take "exile that creature" for a zone move of the card's own)
    if (when === 'damagesCreature') {
      const outBefore = p.outOfScope.length;
      const effects = [];
      for (const s of body.replace(/\.$/, '').split(/\. /)) addOut(TABLE_MODIFIERS.test(s) ? 'other' : 'interaction', s.replace(/^you may /, ''), when);
      triggerRemoval(p.outOfScope.slice(outBefore), effects, when);
      p.effects.push(...effects.map(e => ({ when, ...e })));
      continue;
    }

    // the permanent an Equipment or Aura is attached to, named again in its trigger's effect: "that creature" (the subject)
    if (ATTACHED_WHENS.includes(when)) body = body.replace(/\b(?:equipped|enchanted) creature\b/g, 'that creature');
    const oncePerTurn = /(?:this ability triggers|do this) only once each turn/.test(body);
    if (oncePerTurn) body = body.replace(/\.?\s*(?:this ability triggers|do this) only once each turn\.?/, '.');
    let gyLife = 0;
    const inGraveyard = !!trig && /^if ~ is in your graveyard(?:,| and you control )/.test(body);      // (the ability works there: graveyardTrigger)
    if (inGraveyard) body = body.replace(/^if ~ is in your graveyard(?:, | and (?=you control ))/, m => (m.endsWith(', ') ? '' : 'if '));
    if (inGraveyard) body = body.replace(/^you may pay (\d+) life\. if you do, /, (_, n) => { gyLife = +n; return ''; });
    // an intervening "if" the engine can check ("at the beginning of your upkeep, if you have the city's blessing, ...")
    const ifm = body.match(/^if ([^,]+), /);
    let bodyCond = ifm ? parseCondition(ifm[1]) : null;
    if (!conditionFits(bodyCond, when)) bodyCond = null;
    // (that player's hand: only in an opponent's event, where the engine knows that player)
    if (bodyCond && (bodyCond.thatHandAtMost !== undefined || bodyCond.thatHandAtLeast !== undefined || bodyCond.thatControlsMore) && !OPP_WHENS.includes(when)) bodyCond = null;
    if (bodyCond) body = body.slice(ifm[0].length);
    // ("copy it. If it's a permanent spell, the copy gains haste and "... sacrifice this permanent"": that isn't read, so only
    // instants and sorceries are copied)
    if (ev?.when === 'youCast' && /\bcopy\b.* permanent spell, (?:the copy|it) gains haste/.test(body)) ev = { ...ev, on: { ...ev.on, types: ['instant', 'sorcery'] } };
    if (bodyCond?.kicked) body = body.replace(/^it /, '~ ');           // "if ~ was kicked, it enters with ...": the card itself
    const multi = parseMulti(body, { when, hasX: isSpell && !!p.cost?.X, linked: p.effects.some(e => e.do === 'exileLinked') });
    // ("you may pay {1}. If you do, look at the top two cards. Put one ...": the payment for what those sentences do)
    const pays = multi.effects.length && multi.rest.match(/^you may pay ((?:\{[^}x]+\})+)\. (?:if|when) you do,?$/);
    if (pays) { multi.effects.forEach((e, k) => Object.assign(e, k ? { ifPaid: true } : { payCost: parseCost(pays[1]) })); multi.rest = ''; }
    const effects = [...multi.effects];
    const leftovers = [], assumed = [];
    let lastScope = null;
    const sctx = { identity, isSpell, when, refs: {}, ...(lines.some(l => /each mode must target a different player/.test(l)) ? { perPlayer: true } : {}), attacher: attacherOf(p), noGrammar: OPPONENT_CARDS.test(line), ...(['attachedDies', 'attachedLeaves'].includes(when) ? { attachedLeft: true } : {}) }; remember(sctx, effects);
    const outBefore = p.outOfScope.length;
    for (const [i, s] of sentences(multi.rest).entries()) {
      sctx.next = sentences(multi.rest)[i + 1] ?? '';
      const r = parseSentence(s, sctx); shareCount(s, r.effects, effects);
      // a kicked effect "instead": the unkicked effect of the same kind happens only when not kicked
      if (r.instead) for (const k of r.effects) for (const e of effects) if (e.do === k.do && !e.condition?.kicked) e.condition = { ...e.condition, notKicked: true };
      if (r.insteadN != null) {
        const prev = effects.filter(e => e.do && !e.condition?.kicked).at(-1);
        if (prev && typeof prev.n === 'number' && r.insteadCond) {
          effects.push({ ...prev, n: r.insteadN, condition: { ...prev.condition, ...r.insteadCond } });
          prev.condition = { ...prev.condition, not: r.insteadCond };
        } else if (prev && typeof prev.n === 'number') {
          effects.push({ ...prev, n: r.insteadN, condition: { ...prev.condition, kicked: true } });
          prev.condition = { ...prev.condition, notKicked: true };
        } else if (lastScope) addOut(lastScope, s, when);   // the same removal, bigger: at the table its unkicked amount is used
        else leftovers.push(s);
      }
      if (r.outOfScope.length) lastScope = r.outOfScope.at(-1).scope;
      applyEffects(effects, r.effects, p, when, trig && bodyCond ? `${trig[2]}, ${ifm[0]}` : trig?.[2]);
      if (r.assumed) assumed.push(r.assumed);
      noteSwallowed(p, r);
      r.outOfScope.forEach(o => addOut(o.scope, o.text, when, o));
      if (r.leftover) leftovers.push(r.leftover);
      if (/costs? \{?\w+\}? less to cast/.test(s) && r.leftover) p.notes.push('Cost reduction not modeled.');
    }
    // "whenever a creature token you control leaves the battlefield, draw a card if it was attacking. otherwise, ...": with
    // a condition that can't be read the whole ability stays unread (read without it, it would happen for every permanent
    // that leaves)
    // (the same for a trigger on each creature's combat damage or exploit: "draw a card if that creature entered this turn";
    // "you may sacrifice it. when you do, ...": it is that creature, not ~)
    const each = EACH_WHENS.includes(when);
    if ((when === 'permanentLeaves' || each) && (assumed.length || leftovers.some(l => /^otherwise\b/.test(l)) || each && effects.some(e => e.do === 'sacrificeSelf'))) {
      p.outOfScope.splice(outBefore);
      unmodeled.push(line);
      if (each) lastWhen = `other:${trig?.[2] ?? when}`;     // (its modes, "when you do, choose one —", stay unread with it)
      continue;
    }
    // a sentence the grammar skipped (it names an opponent's cards: "exile each opponent's graveyard") that reads as
    // interaction belongs to this moment, not to the enters or resolve (so does "defending player sacrifices a creature",
    // which no sentence pattern takes, in an attack trigger)
    const DEFENDING_WHENS = ['attack', 'becomesBlocked', 'equippedAttack'];
    if (!when.startsWith('other:')) for (let k = leftovers.length - 1; k >= 0; k--) {
      const sc = scopeOf(leftovers[k]);
      if (sc && (interactionOf(leftovers[k]) || (DEFENDING_WHENS.includes(when) && defendingInteraction(leftovers[k])))) addOut(sc, leftovers.splice(k, 1)[0], when);
      // "that creature" in a block trigger, when the engine knows the other creature: the creature ~ blocks, or each
      // creature blocking it ("becomes blocked by a creature"; plain "becomes blocked" has no one creature)
      else if (BLOCK_WHENS.includes(when) && BLOCK_SUBJECT.test(trig?.[2] ?? '') && subjectInteraction(leftovers[k], { when })) addOut('interaction', leftovers.splice(k, 1)[0], when);
      // ... and the attacking creature in "whenever a creature attacks you": "~ deals 1 damage to it / that creature"
      else if (when === 'attacksYou' && ATTACKER_SUBJECT.test(trig?.[2] ?? '') && subjectInteraction(leftovers[k], { when, attacker: true })) addOut('interaction', leftovers.splice(k, 1)[0], when);
    }
    // "whenever ~ becomes blocked, you may have it deal damage equal to its power to target creature. if you do, ~ assigns
    // no combat damage this turn": damage of its own power to a creature the pilot picks (only when one is worth it: the
    // "may"), and then it deals no combat damage (i.noCombat)
    const bite = when === 'becomesBlocked' ? leftovers.findIndex(l => SELF_BITE.test(l)) : -1;
    if (bite >= 0 && NO_COMBAT_AFTER.test(leftovers[bite + 1] ?? '')) {
      effects.push({ do: 'interaction', interact: { kind: 'damage', scope: 'one', filter: { types: ['creature'] }, n: { count: 'power', of: 'self' }, noCombat: true } });
      for (const t of leftovers.splice(bite, 2)) {
        addOut('interaction', t, when);
        p.outOfScope.at(-1).played = 'trigger';
      }
    }
    // a several-sentence effect read first that opens with "then": it happens after the sentences before it
    for (const e of effects.filter(e => e.afterRest)) { effects.splice(effects.indexOf(e), 1); delete e.afterRest; effects.push(e); }
    triggerRemoval(p.outOfScope.slice(outBefore), effects, when, trig?.[2]);
    const real = effects.filter(e => e.do);
    if (bodyCond) for (const e of real) e.condition = { ...bodyCond, ...e.condition };
    if (trigCond) for (const e of real) e.condition = { ...trigCond, ...e.condition };
    // "if it has three or more +1/+1 counters on it" in a trigger about the permanent an Aura or Equipment is attached to
    if (ATTACHED_WHENS.includes(when)) for (const e of real) if (e.condition?.counters) e.condition = { ...e.condition, counters: { ...e.condition.counters, of: 'subject' } };
    // ("it explores": that creature explores, rule 701.44)
    if (ATTACHED_WHENS.includes(when)) for (const e of real) if (e.do === 'explore') e.who = 'subject';
    if (tax) for (const e of real) e.tax = tax;          // (oppTax: the opponent may pay to stop it)
    const battalion = trig && trig[2].match(/^~ and at least (\w+) other creatures attack$/);
    if (battalion) for (const e of real) e.condition = { ...e.condition, attackersAtLeast: (num(battalion[1]) ?? 2) + 1 };
    if (trig && /^(?:the next turn's|your next) upkeep$/.test(trig[2]) && when === 'resolve') for (const e of real) e.delay = 'upkeep';
    // an opponent's moment whose body reads to nothing ("counter that spell"): the whole ability out of scope, as an
    // unread opponent trigger is
    if (OPP_WHENS.includes(when) && !real.length && leftovers.length) {
      p.outOfScope.splice(outBefore);
      addOut('opponents', line, when);
      continue;
    }
    // ("you may pay 1 life. if you do, return ~": a cost of the trigger, read above; another choice, "you may discard a card.
    // if you do, ...", isn't read: it would always be made)
    const gyEffects = trig ? graveyardTrigger(real, when, { inGraveyard, unread: assumed.length > 0 || leftovers.length > 0 || /\byou may (?!pay|return)[^.]*\. if you do\b/.test(body), life: gyLife }) : null;
    if (gyEffects === false) { p.outOfScope.splice(outBefore); unmodeled.push(line); continue; }
    if (gyEffects) real.splice(0, real.length, ...gyEffects);
    if (when.startsWith('other:') && (real.some(e => e.do !== 'interaction') || leftovers.length)) {
      unmodeled.push(trig ? `${trig[1]} ${trig[2]}: ${body}` : `${when.slice(6)}: ${line}`);
      continue;
    }
    for (const a of assumed) if (!/was kicked/.test(a)) { p.notes.push(`Condition not modeled, assumed met: «${a}».`); drop(p, 'condition', a); }
    leftovers.forEach(l => handleLeftover(l, leftoverContext(l, line)));
    // "choose one": each mode's effects carry its number (the engine uses one mode)
    const chosen = p.modal === 'one' || p.modal === 'two';
    const mode = /^• /.test(lines[lines.indexOf(line)] ?? '') || (forcedWhen && chosen && state.modeIndex !== undefined) || (state.entryChoice && state.modeIndex !== undefined) ? state.modeIndex : undefined;
    const attackedOn = when === 'attacksYou' ? { ...(/power (\d+) or greater/.test(trig[2]) ? { minPower: +trig[2].match(/power (\d+)/)[1] } : {}), ...(/^a creature with(out)? flying /.test(trig[2]) ? { flying: !/without/.test(trig[2]) } : {}), ...(/opponent|player|one or more/.test(trig[2]) ? { once: true } : {}) } : null;
    // "becomes blocked by a creature": once for each creature blocking it (that creature: ctx.subject)
    const blockedOn = trig && /becomes blocked by a creature$/.test(trig[2]) ? { perBlocker: true } : null;
    if (when === 'becomesMonarch') ev = { on: { who: /^you/.test(trig[2]) ? 'you' : /^an opponent/.test(trig[2]) ? 'opponent' : 'any' } };
    p.effects.push(...real.map(e => ({ when, ...(ev ? { on: ev.on } : {}), ...(attackedOn ? { on: attackedOn } : {}), ...(blockedOn && when === 'becomesBlocked' ? { on: blockedOn } : {}), ...(oncePerTurn ? { oncePerTurn: true } : {}), ...e, ...(chosen && mode !== undefined ? (state.entryChoice ? { entryMode: mode } : { mode, ...(p.modal === 'two' ? { choose: 2 } : {}) }) : {}) })));
    if (alsoDies) p.effects.push(...real.map(e => ({ when: 'dies', ...structuredClone(e) })));
    if (alsoAttacks) p.effects.push(...real.map(e => ({ when: 'attack', ...structuredClone(e) })));
    if (alsoUpkeep) p.effects.push(...real.map(e => ({ when: 'upkeep', ...structuredClone(e) })));
    if (alsoTurnedUp) p.effects.push(...real.map(e => ({ when: 'turnedFaceUp', on: { self: true }, ...structuredClone(e) })));
    if (alsoSelf) p.effects.push(...real.map(e => selfInstead({ ...structuredClone(e), when: alsoSelf })));
    if (ev?.alsoAttack) p.effects.push(...real.map(e => ({ when: 'youAttack', on: ev.on, ...structuredClone(e), ...(e.when === 'inGraveyard' ? { event: 'youAttack' } : {}) })));
    if (when === 'blocks' && /or becomes blocked/.test(trig?.[2] ?? '')) p.effects.push(...real.map(e => ({ ...structuredClone(e), when: 'becomesBlocked', ...(blockedOn ? { on: blockedOn } : {}) })));
    if (real.some(e => e.do !== 'interaction')) state.modeledCount++;
  }
  tagLevel();
}

// "if <condition>, add three mana of that type instead" after a mana ability: { amount, condition, text }
function ofThatType(rest) {
  const m = rest.match(/^if ([^,]+), add (\w+) mana of that (?:type|color) instead\.?$/), condition = m && parseCondition(m[1]);
  return condition && typeof num(m[2]) === 'number' ? { amount: num(m[2]), condition, text: m[1] } : null;
}
function handleActivated(costText, effText, line, state, addOut, handleLeftover) {
  const { p, identity, mana } = state;
  costText = costText.replace(/^((?:.*, )?remove [^,]* from ~) and sacrifice (?:it|~)$/, '$1, sacrifice ~');     // two costs
  const cost = parseCost(costText.replace(/\{t\}/g, '').replace(/\{q\}/g, ''));
  const tap = /\{t\}/.test(costText);
  const extra = {};
  for (const part of costText.split(/,\s*/)) {
    if (/^(\{[^}]+\})+$/.test(part.trim())) continue;
    if (/^sacrifice (?:~|this)/.test(part)) extra.sacrifice = true;
    else if (/^sacrifice (?:an?|another|two|three|four|five|six|seven|x) (?!.*with different names$)(.+)$/.test(part)) {
      const [, n, what] = part.match(/^sacrifice (\w+) (.+)$/);
      extra.sacrificeOther = what.replace(/^other /, '');
      if (num(n) !== 1 && n !== 'another') extra.sacrificeCount = num(n);
    }
    else if (/^discard (\w+) (?:\w+ )?cards?$/.test(part)) extra.discardCost = num(part.match(/^discard (\w+)/)[1]);
    else if (/^discard ~$/.test(part)) extra.fromHand = true;
    else if (/^exile ~ from your hand$/.test(part)) { extra.fromHand = true; extra.exileSelf = true; }
    else if (/^return ~ to its owner's hand$/.test(part)) extra.returnSelf = true;
    else if (/^exile ~$/.test(part)) extra.exileSelf = true;
    else if (/^put (a|an|one|two|three|\w+) ([a-z+\/0-9-]+) counters? on ~$/.test(part)) {
      const [, n, kind] = part.match(/^put (\w+) ([a-z+\/0-9-]+) counters? on ~$/);
      extra.putCounter = { kind, n: num(n) ?? 1 };
    }
    else if (/^tap (an|one|two|three|four|five|x|\w+) untapped (.+?) you control$/.test(part) && tapFilter(part.match(/^tap \w+ untapped (.+?) you control$/)[1])) {
      const [, n, what] = part.match(/^tap (\w+) untapped (.+?) you control$/);
      extra.tapOther = { n: num(n) ?? 1, filter: tapFilter(what) };
    }
    else if (/^exile (a|an|one|two|three|four|five|six|seven|\w+) (?:other )?(?:(creature|artifact|land|instant|sorcery|instant or sorcery) )?cards? from your graveyard$/.test(part)) {
      const [, n, type] = part.match(/^exile (\w+) (?:other )?(?:(creature|artifact|land|instant|sorcery|instant or sorcery) )?cards? from your graveyard$/);
      extra.exileGraveyard = { n: num(n) ?? 1, ...(type ? { filter: { type } } : {}) };
    }
    else if (/^pay \w+ life$/.test(part)) extra.lifeCost = num(part.match(/^pay (\w+)/)[1]);
    else if (/^pay life equal to /.test(part)) extra.lifeCost = 'variable';
    else if (/^exile ~ from your graveyard$/.test(part)) extra.fromGraveyard = true;
    else if (/^remove (a|an|one|two|three|x|\w+) ([a-z+\/0-9-]+) counters? from ~$/.test(part)) {
      const [, n, kind] = part.match(/^remove (\w+) ([a-z+\/0-9-]+) counters? from ~$/);
      extra.removeCounter = { kind, n: num(n) ?? 1 };
    }
    else extra.unknownCost = (extra.unknownCost ? extra.unknownCost + ', ' : '') + part;
  }
  if (extra.unknownCost) state.unmodeled.push(`activation cost: ${extra.unknownCost}`);

  // mana abilities
  // "For each color among permanents you control, add one mana of that color": one mana per color you have out
  if (/^for each color among permanents you control, add one mana of that color\.?$/.test(effText)) {
    ['W', 'U', 'B', 'R', 'G'].forEach(c => mana.produces.add(c));
    mana.amount = Math.max(mana.amount, 1); mana.perCount = { count: 'colors' };
    if (!tap) mana.sick = false;
    p.notes.push('One mana per color among your permanents (modeled; the colors are taken as any color).');
    state.modeledCount++;
    return;
  }
  if (/^add one mana of any of the exiled card's colors\.?$/.test(effText)) {
    mana.fromLinked = true; mana.amount = Math.max(mana.amount, 1);
    ['W', 'U', 'B', 'R', 'G'].forEach(c => mana.produces.add(c));
    p.notes.push("Mana in the colors of the card exiled with it (modeled).");
    state.modeledCount++;
    return;
  }
  if (/^add /.test(effText)) {
    const a = parseAdd(effText, identity);
    // "{T}: Add {C} for each charge counter on ~. Spend this mana only on costs that contain {X}", next to a mana ability
    // without that limit: the limited mana isn't played (as free mana it would pay for everything)
    if (a?.perCounter && mana.amount && /spend this mana only/.test(effText)) { state.unmodeled.push(`mana condition: ${effText.match(/spend this mana only[^.]*/)[0]}`); state.modeledCount++; return; }
    const rest = effText.replace(/^add [^.]*\.?\s*/, '');
    if (a) {
      // mana only for spells you don't own (CR 108.3: the cards of other players we may cast): an activated ability that
      // makes that much mana for this turn's casts of others' cards (the engine's notOwnedMana)
      if (/^spend this mana only to cast spells you don't own\.?$/.test(rest) && !extra.unknownCost) {
        p.effects.push({ when: 'activated', ...(costMvAny(cost) ? { cost } : {}), ...(tap ? { tap } : {}), do: 'notOwnedMana', amount: a.amount });
        p.notes.push("Its mana can only be spent on spells you don't own.");
        state.modeledCount++;
        return;
      }
      if (extra.tapOther && !extra.unknownCost && !costMvAny(cost)) {
        // "tap an untapped creature you control: add one mana" — mana from permanents that make none themselves
        (state.tapMana ??= []).push({ ...extra.tapOther, produces: a.produces, amount: a.amount, selfTap: tap });
        p.notes.push(`Mana by tapping ${extra.tapOther.n > 1 ? extra.tapOther.n + ' ' : 'an '}untapped ${extra.tapOther.filter.legendary ? 'legendary ' : ''}${extra.tapOther.filter.type ?? extra.tapOther.filter.subtypes.join('/')} you control (modeled: permanents that make no mana themselves; tapping as a cost ignores summoning sickness).`);
        state.modeledCount++;
        return;
      }
      if (extra.fromHand && extra.exileSelf && !extra.unknownCost && !costMvAny(cost)) {
        p.handMana = { produces: a.produces, amount: a.amount };
        p.notes.push('Mana from hand: exiled from your hand for its mana (modeled as a one-shot source, used after lands and rocks).');
        state.modeledCount++;
        return;
      }
      if (extra.putCounter && !tap) p.notes.push(`Mana that costs a ${extra.putCounter.kind} counter: the counters themselves are not tracked.`);
      if (!tap && (extra.sacrificeOther || extra.discardCost || extra.lifeCost)) {   // "sacrifice a creature: add mana", "discard a card: add mana": not a free repeatable source
        const { unknownCost, ...flags } = extra;
        p.effects.push({ when: 'activated', ...(costMvAny(cost) ? { cost } : {}), ...flags, do: 'addMana', ...a });
        state.unmodeled.push(`mana that costs ${extra.sacrificeOther ? 'a sacrificed ' + extra.sacrificeOther : extra.discardCost ? 'a discard' : 'life'}`);
        state.modeledCount++;
        return;
      }
      state.manaAbilities = (state.manaAbilities ?? 0) + 1;
      const producedBefore = new Set(mana.produces);
      a.produces.forEach(x => mana.produces.add(x));
      if (state.isLand && costMvAny(cost)) {
        // filter land ("{W/B}, {T}: Add {W}{W}, {W}{B}, or {B}{B}"): still 1 net mana per land, but better colors
        p.notes.push('Filter ability: modeled as fixing (1 net mana in any of these colors).');
        state.modeledCount++;
        return;
      }
      const onlyIf = rest.match(/^activate only if ([^.]+)\.?$/);
      const manaCond = onlyIf ? parseCondition(onlyIf[1]) : null;
      // a land: gated only when this is its one mana ability; next to "{T}: Add {C}" it is extra colors (usually available)
      if (manaCond && state.isLand && !mana.amount) { p.land.condition = manaCond; p.notes.push(`Taps for mana only while «${onlyIf[1]}» holds (modeled).`); }
      // next to another mana ability: the colors only this ability makes are there only while the condition holds
      else if (manaCond && state.isLand) {
        const only = a.produces.filter(c => !producedBefore.has(c));
        if (only.length) { (state.landConditional ??= []).push({ produces: only, condition: manaCond }); p.notes.push(`These colors only while «${onlyIf[1]}» holds (modeled).`); }
      }
      if (manaCond && mana.amount && !state.isLand) {
        // a second, conditional mana ability ("Ferocious — {T}: Add {G}{G}{G}{G}. Activate only if ..."): used when the condition holds
        mana.conditional = { produces: a.produces, amount: a.amount, condition: manaCond };
        p.notes.push(`Makes ${a.amount} mana instead while «${onlyIf[1]}» holds (modeled).`);
        state.modeledCount++;
        return;
      }
      if (manaCond && !state.isLand) { mana.condition = manaCond; p.notes.push(`Mana only while «${onlyIf[1]}» holds (modeled).`); }
      const prevAmount = mana.amount, prevLandAmount = p.land?.amount;     // (a restricted second ability does not add usable mana)
      mana.amount = Math.max(mana.amount, a.amount);
      if (a.perCounter) mana.perCounter = a.perCounter;
      if (a.perCount) { if (state.isLand) p.land.perCount = a.perCount; else mana.perCount = a.perCount; }
      if (costMvAny(cost)) mana.cost = cost;
      if (extra.sacrifice) { mana.oneShot = true; p.notes.push('One-shot: sacrificed for the mana.'); }
      if (!tap) mana.sick = false;
      if (a.note) p.notes.push(a.note);
      if (state.isLand) p.land.amount = Math.max(p.land.amount, a.amount);
      const onlyCast = rest.match(/^spend this mana only to cast (?:an? )?(.+?) spells?( of the chosen type)?(?: or activate [^.,]*)?(?:,? and that spell can't be countered)?\.?$/);
      const onlyOn = onlyCast && !/your commander/.test(onlyCast[1]) ? parseSubject(onlyCast[1] + (onlyCast[2] ?? '')) : null;
      if (!onlyOn && !manaCond && !/spend this mana only/.test(rest)) a.produces.forEach(c => (state.freeColors ??= new Set()).add(c));
      if (/spend this mana only to cast your commander/.test(rest)) { mana.onlyCommander = true; p.notes.push('Mana can only be spent on your commander.'); }
      else if (onlyOn && state.manaAbilities === 1) { mana.onlyFor = onlyOn; p.notes.push(`Its mana can only be spent on «${onlyCast[1]}» spells (modeled).`); }
      // a second ability with colors of its own for some spells only ("{T}: Add {C}. {T}: Add one mana of any color. Spend
      // this mana only to cast creature spells"): one unit that pays anything as the free colors, those spells as any
      else if (onlyOn && a.amount <= prevAmount && !state.restricted && a.produces.some(c => !producedBefore.has(c))) {
        mana.amount = prevAmount; if (state.isLand) p.land.amount = prevLandAmount;
        state.restricted = { produces: a.produces.filter(c => !producedBefore.has(c)), onlyFor: onlyOn };
        p.notes.push(`Its other colors only for «${onlyCast[1]}» spells (modeled).`);
      }
      else if (onlyOn) {
        mana.amount = prevAmount; if (state.isLand) p.land.amount = prevLandAmount;
        p.notes.push(`Extra mana only for «${onlyCast[1]}» spells: its colors are assumed available, more mana is not counted.`);
        drop(p, 'restriction', `spend this mana only to cast ${onlyCast[1]} spells`);
      }
      else if (/when that mana is spent/.test(rest)) addOut('other', rest);
      // "if ~ has a +1/+1 counter on it, add three mana of that type instead"
      else if (!state.isLand && ofThatType(rest)) { const t = ofThatType(rest); mana.conditional = { produces: a.produces, amount: t.amount, condition: t.condition }; p.notes.push(`Makes ${t.amount} mana instead while «${t.text}» holds (modeled).`); }
      else if (/^activate only once each turn\.?$/.test(rest)) { /* a mana unit is used once per turn anyway */ }
      else if (manaCond) { /* read above */ }
      // "If you control an Urza's Mine and an Urza's Power-Plant, add {C}{C}{C} instead": more mana while you control
      // permanents with those names
      else if (state.isLand && /^if you control an? [^,]+, add (?:\{[wubrgc]\})+ instead\.?$/.test(rest)) {
        const names = rest.match(/^if you control (.+?), add/)[1].split(/,? and |, /).map(s => s.replace(/^an? /, ''));
        const amount = rest.match(/\{[wubrgc]\}/g).length;
        p.land.perCount = { count: 'ifNamed', names, then: amount, else: p.land.amount ?? 1 };
        p.notes.push(`Makes ${amount} mana while you control ${names.join(' and ')} (modeled).`);
      }
      else if (rest &&!/^(?:~|this land|this artifact|this creature) deals \w+ damage to you\.?$/.test(rest)) {
        const r = parseSentence(rest, { identity, noPlayerMove: true });     // (a rider that moves cards or life: not played)
        r.outOfScope.forEach(o => addOut(o.scope, o.text, 'activated', o));
        if (r.leftover) state.unmodeled.push(`mana condition: ${rest}`);
        // "If you control a creature with power 4 or greater, add two mana of any one color instead": the bigger mana
        // while the condition holds; any other effect read here would be lost, so it counts as not modeled
        const up = r.effects.find(e => e.do === 'addMana' && e.condition);
        if (up && /\binstead\b/.test(rest) && !state.isLand) mana.conditional = { produces: up.produces, amount: up.amount, condition: up.condition };
        else if (r.effects.some(e => e.do && e.do !== 'none')) state.unmodeled.push(`mana rider: ${rest}`);
      } else if (rest) addOut('life', rest);
      state.modeledCount++;
      return;
    }
    state.unmodeled.push(line);
    return;
  }
  if (/^untap ~\.?$/.test(effText)) { p.notes.push('Untapping is not used (no net mana gain).'); return; }
  if (/^~ doesn't untap during your untap step/.test(line)) { mana.noUntap = true; return; }

  const multi = parseMulti(effText, { when: 'activated', hasX: !!cost?.X, linked: p.effects.some(e => e.do === 'exileLinked') });
  const effects = [...multi.effects];
  const leftovers = [];
  const sctx = { identity, activated: true, refs: {}, attacher: attacherOf(p), noGrammar: OPPONENT_CARDS.test(line) }; remember(sctx, effects);
  const outBefore = p.outOfScope.length;
  for (const [i, s] of sentences(multi.rest).entries()) {
    sctx.next = sentences(multi.rest)[i + 1] ?? '';
    const r = parseSentence(s, sctx); shareCount(s, r.effects, effects);
    applyEffects(effects, r.effects, p);
        if (r.assumed) { p.notes.push(`Condition not modeled, assumed met: «${r.assumed}».`); drop(p, 'condition', r.assumed); }
        noteSwallowed(p, r);
    r.outOfScope.forEach(o => addOut(o.scope, o.text, 'activated', o));
    if (r.leftover) leftovers.push(r.leftover);
  }
  // costs and restrictions the engine can't check: the effect is recorded, but the engine won't activate it
  const { unknownCost, ...costFlags } = extra;
  // (a protection that costs another creature - "sacrifice a creature: ..." - is not played: which creature goes isn't chosen)
  const real = effects.filter(e => e.do && !(e.do === 'shield' && costFlags.sacrificeOther));
  // (what the ability does, without what only makes the ability itself cheaper)
  const acting = real.filter(e => !(e.do === 'abilityCostReduction' && e.self));
  if (effects.some(e => e.do === 'shield') && costFlags.sacrificeOther) addOut('interaction', effText.replace(/^s*[^:]*:s*/, ''), 'activated');
  if (unknownCost) costFlags.unknownCost = true;
  // "<cost>: return ~ from your graveyard to your hand": activated while it is in the graveyard, where it stays until then
  if (acting.some(returnsItself)) {
    costFlags.fromGraveyard = true; costFlags.stays = true;
    const lands = unknownCost?.match(/^return (an?|two|three) lands? you control to (?:its|their) owner's hand$/);
    if (lands) { delete costFlags.unknownCost; costFlags.returnLands = num(lands[1]); state.unmodeled.splice(state.unmodeled.indexOf(`activation cost: ${unknownCost}`), 1); }
    // (a sacrifice the engine can't pick: "sacrifice a food"; a life payment it can't count)
    const sac = costFlags.sacrificeOther && !/^(?:land|creature|artifact|enchantment|artifact or creature|creature or artifact|permanent|treasure)s?$/.test(costFlags.sacrificeOther);
    if (sac || costFlags.lifeCost === 'variable') { costFlags.unknownCost = true; state.unmodeled.push(`activation cost: ${sac ? `sacrifice ${costFlags.sacrificeOther}` : 'life'}`); }
  }
  // (what else happens isn't read - "you skip your next turn", "if it would leave the battlefield, exile it instead": bringing
  // it back again and again without it would be worth too much)
  if (costFlags.stays && (leftovers.some(l => !/^activate only /.test(l) && !COST_CLAUSE.test(l) && !scopeOf(l)) || p.outOfScope.slice(outBefore).some(o => o.scope !== 'interaction'))) costFlags.unknownCost = true;
  const only = effText.match(/activate only ([^.]+)/);
  // (two restrictions: "activate only during your upkeep and only once each turn", "only as a sorcery and only once each turn")
  if (only) for (const part of only[1].split(/ and only /)) {
    if (/^as a sorcery$/.test(part)) costFlags.sorcery = true;
    else if (/^once each turn$/.test(part)) costFlags.oncePerTurn = true;
    else if (/^during your turn$/.test(part)) { /* the pilot only acts in its own turn */ }
    // (the engine activates nothing during combat: "activate only if ~ is attacking" stays unread)
    else { const c = parseCondition(part); if (c && !c.selfAttacking && !costFlags.condition) costFlags.condition = c; else { costFlags.unknownCondition = true; drop(p, 'restriction', `activate only ${only[1]}`); } }
  }
  if (costFlags.stays && costFlags.unknownCondition) state.unmodeled.push(`activate only ${only[1]}`);
  p.effects.push(...real.map(e => ({ when: 'activated', ...(costMvAny(cost) ? { cost } : {}), ...(tap ? { tap } : {}), ...costFlags, ...e, ...(e.do === 'layer' && state.animationGives ? { gives: state.animationGives } : {}) })));
  // removal from an activated ability ("{2}, {T}: destroy target creature"): played at a table (src/engine/stack.js); in a
  // goldfish game it does nothing (do: 'interaction'). A sentence the grammar skipped (it names an opponent's cards: "exile
  // each opponent's graveyard") is still this ability's, not an enters or resolve effect.
  for (let k = leftovers.length - 1; k >= 0; k--) {
    const sc = scopeOf(leftovers[k]);
    if (sc && activatedInteraction({ scope: sc, text: leftovers[k] })) addOut(sc, leftovers.splice(k, 1)[0], 'activated');
  }
  const acts = [];
  for (const o of p.outOfScope.slice(outBefore)) {
    const i = activatedInteraction(o);
    if (i) { acts.push(i); p.effects.push({ when: 'activated', ...(costMvAny(cost) ? { cost } : {}), ...(tap ? { tap } : {}), ...costFlags, do: 'interaction', interact: i }); }
  }
  attachGifts(p.outOfScope.slice(outBefore), acts);
  // the cost itself can matter even if the effect is out of scope ("discard a card: <an effect out of scope>" is still a discard outlet)
  if (!acting.length && (costFlags.discardCost || costFlags.sacrificeOther)) p.effects.push({ when: 'activated', ...(costMvAny(cost) ? { cost } : {}), ...(tap ? { tap } : {}), ...costFlags, do: 'none' });
  // an ability that does nothing in goldfish (channel: destroy target artifact): what makes it cheaper doesn't matter either
  const ownOut = p.outOfScope.slice(outBefore).find(o => o.scope !== 'other');
  if (!acting.length && ownOut && leftovers.length && leftovers.every(l => COST_CLAUSE.test(l))) { leftovers.forEach(l => addOut(ownOut.scope, l, 'activated')); leftovers.length = 0; }
  // the restrictions read above are not leftovers
  leftovers.filter(l => !/^activate only (?:as a sorcery|once each turn|during your turn)$/.test(l) && !(costFlags.condition && /^activate only if /.test(l)))
    .forEach(l => handleLeftover(l, OPPONENT_CARDS.test(line) && /you may (?:cast|play)|without paying|mana of any type/.test(l) ? 'opponent' : undefined));
  if (acting.some(e => e.do !== 'interaction')) state.modeledCount++;
}

// Adds effects; "upgrades" modify an earlier effect, also from an earlier ability line (Stitch Together's threshold).
// effects that put permanents onto the battlefield ("it" after them is what entered); trigger moments whose "it" is the
// permanent that triggered them (the engine passes it as the subject); moments whose "it" is the card itself (and any
// trigger whose condition names the card: "whenever you cast a spell that targets ~, put a +1/+1 counter on it")
const ENTERS_EFFECTS = ['createToken', 'createTokenCopy', 'reanimate', 'reanimateCopy', 'gainControl'];
// moments whose subject has left the battlefield ("whenever another creature you control dies", "whenever you sacrifice
// an artifact"): "that creature" is the permanent as it last existed
const LEFT_WHENS = ['creatureDies', 'youSacrifice', 'permanentLeaves'];
const COPY_EFFECTS = ['createTokenCopy', 'reanimateCopy', 'copyOf', 'copySpell', 'copyTarget', 'enterAsCopy'];
function applyEffects(effects, found, p, when = null, cond = null) {
  const findPrev = test => [...effects].reverse().find(test) ?? [...(p?.effects ?? [])].reverse().find(test);
  let castFromGraveyard = false;
  let counters = null, controls = null, instead = null, opponentMoreLands = false, notOwned = null, noCounters = null;
  for (const e of found) {
    if (e.upgrade === 'graveyard') {
      if (!upgradeGraveyard(effects, e) && !upgradeGraveyard(p?.effects.filter(x => x.when === 'static') ?? [], e)) p?.outOfScope.push({ scope: 'other', text: e.text, unread: true, ...(when ? { when } : {}) });
      else if (e.unread) p?.outOfScope.push({ scope: 'other', text: e.unread, unread: true, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'threshold') {
      const prev = findPrev(x => x.do === 'regrow');
      if (prev) { prev.do = 'reanimate'; prev.from = 'own'; prev.sticks = true; prev.condition = { graveyardAtLeast: e.n }; prev.otherwise = 'hand'; }
    } else if (e.upgrade === 'temporary') {
      const prev = findPrev(x => ['reanimate', 'reanimateCopy', 'createToken', 'createTokenCopy', 'gainControl'].includes(x.do));
      if (prev) prev.sticks = false;
    } else if (e.upgrade === 'haste') {
      // only within this ability: "it" never reaches back into another ability
      const prev = [...effects].reverse().find(x => ['createToken', 'createTokenCopy', 'reanimate', 'reanimateCopy', 'gainControl'].includes(x.do) || (x.do === 'move' && x.to === 'battlefield'));
      if (prev) prev.haste = true;
      // "put X +1/+1 counters on another target creature you control. that creature gains haste": the creature that got them
      else if (effects.filter(x => x.do).at(-1)?.do === 'putCounters') effects.filter(x => x.do).at(-1).haste = true;
      // "whenever a creature you control enters, it gains haste": the creature that triggered it
      else if (when === 'permanentEnters') effects.push({ do: 'grantHaste', subject: true, filter: { type: 'creature' } });
      else p?.outOfScope.push({ scope: 'combat', text: e.text });
    } else if (e.upgrade === 'gains') {
      // "it gains K until end of turn" right after counters in this ability: the creatures that got them ("it" never
      // reaches back into another ability, nor past another effect)
      const prev = effects.filter(x => x.do).at(-1);
      if (prev?.do === 'putCounters') { if (e.keywords) prev.gains = e.keywords; if (e.haste) prev.haste = true; }
      else if (prev?.do === 'addCounter' && p && !p.types?.includes('Instant') && !p.types?.includes('Sorcery')) {
        if (e.keywords) effects.push({ do: 'pump', power: 0, keywords: e.keywords, who: 'self' });
        if (e.haste) p.outOfScope.push({ scope: 'combat', text: e.text });
      // nothing to attach to: protection only ("those creatures gain indestructible") saves them from removal, the rest is combat
      } else p?.outOfScope.push({ scope: e.protective ? 'interaction' : 'combat', text: e.text });
    } else if (e.upgrade === 'countersOnRef') {
      // "put a +1/+1 counter on it": only within this ability, on the last effect
      const c = { kind: e.kind, n: e.n };
      const last = effects.filter(x => x.do).at(-1);
      const several = /^(?:them|each|those)/.test(e.ref);
      const tap = e.target && e.kind === 'stun' && !effects.some(x => x.do) ? p?.outOfScope.at(-1) : null;
      // what the last effect put onto the battlefield (a token, a returned card, a stolen creature)
      if (last && (ENTERS_EFFECTS.includes(last.do) || (last.do === 'move' && last.to === 'battlefield'))) last.counters = c;
      // the creature a target pump went on ("target creature gets +2/+2 until end of turn. Put a +1/+1 counter on it")
      else if (last?.do === 'pump' && last.who === 'target' && !several) last.counters = c;
      // a tap in the sentence before ("tap target creature. Put a stun counter on it."): read as one tap with stun
      else if (tap?.scope === 'interaction' && /^tap\b/.test(tap.text) && !/\bstun\b/.test(tap.text)) tap.text = `${tap.text} and put ${e.text.match(/^put (\w+)/)[1]} stun counter${e.n > 1 ? 's' : ''} on ${/^(?:them|each of them)$/.test(e.ref) ? e.ref : 'it'}`;
      // a Role on the creature a sentence before targeted, with no effect of ours to hang it on ("target creature you
      // control gains hexproof until end of turn. Create a Royal Role token attached to that creature"): our best creature
      else if (e.target && e.role && !several) effects.push({ do: 'putCounters', kind: '+1/+1', n: 1, target: 'best', role: e.role, filter: { type: 'creature' } });
      else if (e.target) p?.outOfScope.push({ scope: 'counters', text: e.text, ...(when ? { when } : {}) });
      // the permanent that triggered it ("whenever a creature you control enters, put a +1/+1 counter on it")
      else if (SUBJECT_WHENS.includes(when) && !several) effects.push({ do: 'addCounter', kind: e.kind, n: e.n, to: 'subject' });
      // the permanent itself, in an ability about itself ("{T}: put a charge counter on it"); not on a spell
      else if (/^(?:it|him|her)$/.test(e.ref) && (!when || SELF_WHENS.includes(when) || /^other:~ /.test(when) || /~/.test(cond ?? '')) && p && !p.types?.includes('Instant') && !p.types?.includes('Sorcery')) effects.push({ do: 'addCounter', kind: e.kind, n: e.n });
      else p?.outOfScope.push({ scope: 'counters', text: e.text, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'attachRef') {
      // "attach ~ to it" (rule 701.3): only within this ability. After an effect that put a creature onto the battlefield
      // ("create a 1/1 Soldier token, then attach ~ to it"): onto what it put there (`attach` on that effect, run after
      // it); in a moment whose subject is a permanent ("whenever a creature you control enters, attach ~ to it"): onto it
      const last = effects.filter(x => x.do).at(-1);
      // (an Aura that returned the creature is attached to it already: `aura` on the reanimation)
      if (last?.aura && e.what === 'self') continue;
      if (last && (ENTERS_EFFECTS.includes(last.do) || (last.do === 'move' && last.to === 'battlefield') || last.do === 'manifest')) last.attach = e.what === 'chosen' ? 'chosen' : 'self';
      else if (when === 'permanentEnters' && !last) effects.push({ do: 'attach', what: e.what, to: 'subject', ...(e.upTo ? { upTo: true } : {}), ...(e.what === 'chosen' ? { equipment: { yours: true, subtypes: ['equipment'] } } : {}) });
      else p?.outOfScope.push({ scope: 'other', text: e.text, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'untapTaken') {
      // "untap that creature" after a control change in this ability: it can attack or tap right away; after counters on a
      // target ("put a +1/+1 counter on target creature. Untap it."): that creature untaps
      const prev = [...effects].reverse().find(x => x.do === 'gainControl') ?? (effects.filter(x => x.do).at(-1)?.do === 'putCounters' && e.text === 'untap it' ? effects.filter(x => x.do).at(-1) : null);
      if (prev) prev.untap = true;
      else p?.outOfScope.push({ scope: 'other', text: e.text, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'payLife') {
      const prev = findPrev(x => x.do === 'playFromTop');
      if (prev) prev.payLife = true;
    } else if (e.upgrade === 'tokenAbility') {
      const prev = findPrev(x => x.do === 'createToken');
      if (prev) prev.token = withAbility(prev.token, e.text);
      // (no token before it: an ability the permanent itself gains, "as long as ~ is modified, it has "{T}: ..."": unread)
      else p?.outOfScope.push({ scope: 'other', text: `it has "${e.text}"`, unread: true });
    } else if (e.upgrade === 'copyExcept') {
      // the exceptions belong to the copy effect of this ability (rule 707.9); they become its copiable values
      const prev = [...effects].reverse().find(x => COPY_EFFECTS.includes(x.do));
      const unread = takeUnread(e.mods);
      if (prev) for (const u of unread) p?.outOfScope.push({ scope: 'other', text: u, ...(when ? { when } : {}) });
      if (prev) { prev.mods = { ...(prev.mods ?? {}), ...e.mods }; if (e.mods.temporary) prev.sticks = false; }
      else p?.outOfScope.push({ scope: 'other', text: e.text, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'copyOfExiled') {
      const prev = findPrev(x => x.do === 'exileForCopy');
      const extra = { ...(e.n ? { n: e.n } : {}), ...(e.tapped ? { tapped: true } : {}), ...(e.payCost ? { payCost: e.payCost } : {}), ...(e.ifPaid ? { ifPaid: true } : {}) };
      if (prev) Object.assign(prev, { do: 'reanimateCopy', sticks: true, filter: { type: 'creature' } });
      // "that creature": the permanent that triggered the ability (the engine passes it as the subject); one that died or
      // was sacrificed is copied as it last existed on the battlefield (rule 707.2 with 608.2h). "You may exile it. If you
      // do, create a token that's a copy of that creature": its card leaves the graveyard first, no copy without it.
      else if (!e.named || SUBJECT_WHENS.includes(when) || LEFT_WHENS.includes(when)) {
        const exiled = LEFT_WHENS.includes(when) ? p?.outOfScope.findLastIndex(o => o.when === when && /^(?:you may )?exile (?:it|that card)$/.test(o.text)) : -1;
        if (exiled >= 0) p.outOfScope.splice(exiled, 1);
        effects.push({ do: 'createTokenCopy', of: 'subject', filter: {}, ...extra, ...(exiled >= 0 ? { exileSubject: true } : {}) });
      }
      else p?.outOfScope.push({ scope: 'other', text: e.text, unread: true, ...(when ? { when } : {}) });
    } else if (e.upgrade === 'castFromGraveyard') {
      castFromGraveyard = true;
    } else if (e.upgrade === 'notOwned') {
      notOwned = e.n;
    } else if (e.upgrade === 'opponentMoreLands') {
      opponentMoreLands = true;
    } else if (e.upgrade === 'instead') {
      instead = e.condition;
    } else if (e.upgrade === 'controls') {
      controls = { n: e.n, type: e.type };
    } else if (e.upgrade === 'counters') {
      counters = { kind: e.kind, n: e.n, consume: e.consume };
    } else if (e.upgrade === 'noCounters') {
      noCounters = e.kind;
    } else {
      if (castFromGraveyard) e.condition = { ...e.condition, castFromGraveyard: true };
      if (counters) e.condition = { ...e.condition, counters };
      if (noCounters) e.condition = { ...e.condition, noCounters };
      if (controls) e.condition = { ...e.condition, controlsAtLeast: controls };
      if (opponentMoreLands) e.condition = { ...e.condition, opponentMoreLands: true };
      if (notOwned) e.condition = { ...e.condition, controlsNotOwnedAtLeast: notOwned };
      if (instead) { e.condition = { ...e.condition, unknown: instead }; e.replacesPrevious = true; }
      effects.push(e);
    }
  }
}

// "untapped creature", "untapped legendary creature", "untapped artifact", "untapped elves": the filter for a tap cost
function tapFilter(what) {
  const legendary = /\blegendary\b/.test(what);
  const w = what.replace(/\blegendary\b/, '').trim();
  const types = ['artifact or creature', 'creature', 'artifact', 'permanent', 'land'];
  const type = types.find(t => w === t || w === t + 's');
  if (type) return { type, ...(legendary ? { legendary } : {}) };
  if (/^[a-z]+$/.test(w)) {
    const sing = w.replace(/ves$/, 'f').replace(/s$/, '');
    return { subtypes: [sing[0].toUpperCase() + sing.slice(1)], ...(legendary ? { legendary } : {}) };
  }
  return null;
}

// Returns true if the whole line is keywords (handled); records costs in p.alt and unknown costed keywords as unmodeled.
function keywordLine(line, state, addOut) {
  const { p, unmodeled } = state;
  // "enchant creature, land, or planeswalker": one keyword with a list, not three keywords
  if (/^enchant [a-z]+(?:, [a-z]+)*,? or [a-z]+$/.test(line)) { addOut('keyword', line); return true; }
  // landcycling: cycling that finds a land instead of drawing ("basic landcycling {1}", "swampcycling {2}")
  const lc = line.match(/^(basic land|plains|island|swamp|mountain|forest|land)cycling (\{[^}]+\}(?:\{[^}]+\})*)$/);
  if (lc) {
    p.alt.cycling = parseCost(lc[2]);
    p.alt.landcycling = true;
    p.effects.push({ when: 'cycle', do: 'fetchBasic', n: 1, toHand: 1, ...(lc[1] === 'basic land' ? {} : { anyLandWithType: true, ...(lc[1] === 'land' ? {} : { landTypes: [cap(lc[1])] }) }) });
    state.modeledCount++;
    return true;
  }
  const parts = line.split(/,\s*|;\s*/).map(x => x.trim());
  const isKw = part => ENGINE_KEYWORDS.includes(part) || ALT_KEYWORDS.some(k => part.startsWith(k)) || STATIC_KEYWORDS.some(k => part === k || part.startsWith(k + ' ') || part.startsWith(k + '—'));
  if (!parts.every(isKw)) return false;
  for (const part of parts) {
    // ward with a cost other than mana ("ward—pay 3 life", "ward—discard a card"): the same tax on removal as ward {N}
    if (/^ward—/.test(part)) { if (!p.keywords.includes('ward')) p.keywords.push('ward'); state.modeledCount++; continue; }
    // landwalk from the text (Scryfall lists "nonbasic landwalk" only as "landwalk")
    if (/walk$/.test(part) && SIMULATED_KEYWORDS.includes(part) && !p.keywords.includes(part)) p.keywords.push(part);
    if (ENGINE_KEYWORDS.includes(part) || SIMULATED_KEYWORDS.some(k => part === k || part.startsWith(k + ' '))) { state.modeledCount++; continue; }
    // crew N: the engine taps creatures with total power N or more to let the vehicle attack
    const crew = part.match(/^crew (\d+)$/);
    if (crew) { p.crew = +crew[1]; state.modeledCount++; continue; }
    // deck-building keywords (who may be your commander, a companion): not something that happens in a game
    if (/^(?:partner(?: with .+)?|choose a background|doctor's companion|friends forever|companion\b.*)$/.test(part)) { state.modeledCount++; continue; }
    // keywords that are triggers or counters of their own
    if (part === 'prowess') { p.effects.push({ when: 'youCast', on: parseEvent('you cast a noncreature spell').on, do: 'pump', power: 1, toughness: 1, who: 'self' }); state.modeledCount++; continue; }
    if (part === 'daybound' || part === 'nightbound') { p.dayNight = part; state.modeledCount++; continue; }
    if (part === 'exploit') { p.effects.push({ when: 'etb', do: 'exploit' }); state.modeledCount++; continue; }
    if (part === 'evolve') { p.effects.push({ when: 'permanentEnters', on: { yours: true, types: ['creature'] }, do: 'evolve' }); state.modeledCount++; continue; }
    if (part === 'mentor') { p.effects.push({ when: 'attack', do: 'mentor' }); state.modeledCount++; continue; }
    if (part === 'training') { p.effects.push({ when: 'attack', do: 'training' }); state.modeledCount++; continue; }
    // fabricate N (702.123): N +1/+1 counters on it or N Servos as it enters; mobilize N (702.181): N attacking Warriors
    // when it attacks, gone at the next end step; outlast {cost} (702.107): {cost}, {T}: a +1/+1 counter, as a sorcery
    const fabricate = part.match(/^fabricate (\d+)$/), mobilize = part.match(/^mobilize (\d+)$/), outlast = part.match(/^outlast ((?:\{[^}]+\})+)$/);
    if (fabricate) { p.effects.push({ when: 'etb', do: 'countersOrTokens', n: +fabricate[1], token: parseToken('create a 1/1 colorless servo artifact creature token').profile }); state.modeledCount++; continue; }
    if (mobilize) { p.effects.push({ when: 'attack', do: 'createToken', n: +mobilize[1], token: parseToken('create a 1/1 red warrior creature token').profile, tapped: true, attacking: true, sticks: false }); state.modeledCount++; continue; }
    if (outlast) { p.effects.push({ when: 'activated', cost: parseCost(outlast[1]), tap: true, sorcery: true, do: 'addCounter', kind: '+1/+1', n: 1 }); state.modeledCount++; continue; }
    if (part === 'riot') { p.effects.push({ when: 'etb', do: 'riot' }); state.modeledCount++; continue; }
    // extort (702.101): whenever you cast a spell, you may pay {W/B}; if you do, each opponent loses 1 life and you gain
    // that much life (each instance triggers on its own)
    if (part === 'extort') {
      p.effects.push({ when: 'youCast', on: {}, do: 'drain', who: 'each', n: 1, payCost: parseCost('{W/B}') }, { when: 'youCast', on: {}, do: 'gainLife', n: { count: 'opponents' }, ifPaid: true });
      state.modeledCount++; continue;
    }
    // an Equipment that brings its own creature (living weapon 702.92, For Mirrodin! 702.163, job select): as it enters,
    // a creature token, then it is attached to that token (`attach` on the token effect, before the 0/0 Germ would die)
    const bearer = { 'living weapon': 'a 0/0 black phyrexian germ', 'for mirrodin!': 'a 2/2 red rebel', 'job select': 'a 1/1 colorless hero' }[part];
    // umbra armor (702.89, once totem armor) on an Aura: the creature it enchants is saved from being destroyed, the Aura
    // goes instead (Game.regenerate, Game.umbraOf: read from p.keywords)
    if ((part === 'umbra armor' || part === 'totem armor') && p.subtypes.includes('Aura')) {
      if (!p.keywords.includes(part)) p.keywords.push(part);
      state.modeledCount++; continue;
    }
    if (bearer && p.subtypes.includes('Equipment')) {
      p.effects.push({ when: 'etb', do: 'createToken', n: 1, token: parseToken(`create ${bearer} creature token`).profile, attach: 'self' });
      state.modeledCount++; continue;
    }
    const afflict = part.match(/^afflict (\d+)$/);
    if (afflict) { p.effects.push({ when: 'becomesBlocked', do: 'drain', who: 'subject', n: +afflict[1] }); state.modeledCount++; continue; }
    if (part === 'persist' || part === 'undying') { p.effects.push({ when: 'dies', do: 'returnWithCounter', kind: part === 'persist' ? '-1/-1' : '+1/+1' }); state.modeledCount++; continue; }
    const modular = part.match(/^modular (\d+)$/);
    if (modular) { p.effects.push({ when: 'static', do: 'entersWithCounters', kind: '+1/+1', n: +modular[1] }, { when: 'dies', do: 'moveCounters', kind: '+1/+1', filter: { type: 'artifact' } }); state.modeledCount++; continue; }
    // vanishing N (702.63): enters with N time counters, one removed each upkeep, sacrificed when the last one goes;
    // fading N (702.32): N fade counters, one removed each upkeep, sacrificed when none can be (no number: the counters
    // come from elsewhere, "it gains vanishing")
    const fade = part.match(/^(vanishing|fading)(?: (\d+|x))?$/);
    if (fade) {
      const kind = fade[1] === 'vanishing' ? 'time' : 'fade';
      if (fade[2]) p.effects.push({ when: 'static', do: 'entersWithCounters', kind, n: fade[2] === 'x' ? 'X' : +fade[2] });
      p.effects.push({ when: 'upkeep', do: 'removeCounter', kind, n: 1, ...(kind === 'fade' ? { orSacrifice: true } : {}) });
      if (kind === 'time') p.effects.push({ when: 'noCounters', on: { self: true, counterKind: 'time' }, do: 'sacrificeSelf' });
      state.modeledCount++; continue;
    }
    const prot = protectionKeyword(part);
    if (prot) { p.keywords = [...p.keywords.filter(k => k !== 'protection'), prot]; state.modeledCount++; continue; }
    const alt = ALT_KEYWORDS.find(k => part.startsWith(k));
    if (!alt) { addOut('keyword', part); continue; }
    const costStr = part.slice(alt.length).trim();
    if (MODELED_ALT.includes(alt)) p.alt[alt] = parseCost(costStr.replace(/—.*$/, ''));
    else if (alt === 'madness' && /\{/.test(costStr)) { p.alt.madness = parseCost(costStr.replace(/—.*$/, '')); state.modeledCount++; }
    else if (alt === 'unearth' && /\{/.test(costStr)) { p.alt.unearth = parseCost(costStr.replace(/—.*$/, '')); state.modeledCount++; }
    else if (alt === 'suspend' && /^(\w+)—(.+)$/.test(costStr)) {
      // "suspend 4—{U}": exiled with N time counters, cast for free when the last one is removed
      const [, n, c] = costStr.match(/^(\w+)—(.+)$/);
      p.alt.suspend = { n: num(n) ?? 1, cost: parseCost(c), ...(state.noManaCost ? { only: true } : {}) };
      state.modeledCount++;
    }
    else if (alt === 'echo' && /^(?:\{[^}]+\})+$|^—(?:discard a card|sacrifice (\w+) lands?)\.?$/.test(costStr)) {
      // echo: at our next upkeep the echo cost is paid or the permanent is sacrificed (Game.payEchoes); the cost is mana,
      // "discard a card" or "sacrifice two lands"
      const sac = costStr.match(/^—sacrifice (\w+) lands?/);
      p.alt.echo = /^\{/.test(costStr) ? parseCost(costStr) : sac ? { sacrifice: 'land', n: num(sac[1]) ?? 1 } : { discard: 1 };
      state.modeledCount++;
    }
    // cumulative upkeep (702.24): each upkeep an age counter, then its cost once per age counter or the permanent is
    // sacrificed (Game.payCumulative); a mana cost or "pay N life"
    else if (alt === 'cumulative upkeep' && (/^(?:\{[^}]+\})+$/.test(costStr) || /^—pay (\w+) life\.?$/.test(costStr))) {
      const life = costStr.match(/^—pay (\w+) life/);
      p.alt.cumulativeUpkeep = life ? { life: num(life[1]) ?? 1 } : parseCost(costStr);
      state.modeledCount++;
    }
    else if (alt === 'dredge') p.alt.dredge = num(costStr) ?? costStr;
    else if (COST_REDUCERS.includes(alt)) {
      p.alt[alt] = costStr || true;
      if (alt === 'affinity' && !parseSubject(costStr.replace(/^for /, ''))) unmodeled.push(`affinity ${costStr}`);
    } else {
      const key = alt.replace(/ onto arcane$/, '').replace(/ /g, '');
      p.alt[key] = /\{/.test(costStr) ? parseCost(costStr.replace(/—.*$/, '')) : (costStr || true);
      // morph, megamorph, disguise with a mana cost: cast face down for {3} and turned face up for it (Game.turnFaceUp)
      if (['morph', 'megamorph', 'disguise'].includes(alt) && typeof p.alt[key] === 'object') state.modeledCount++;
      else if (OPTIONAL_ALT.includes(alt)) p.notes.push(`Optional ${alt} not used by the engine: the card is played at its normal cost.`);
      else unmodeled.push(`${alt}${alt === 'madness' ? ' (cast when discarded)' : GRAVEYARD_ALT.includes(alt) ? ' (play from graveyard)' : ''}: cost recorded, not used by the engine yet`);
    }
  }
  return true;
}

export function deriveRoles(p) {
  const r = new Set();
  const has = d => p.effects.some(e => e.do === d);
  if (p.land) r.add('land');
  if (p.backLand) r.add('mdfc-land');
  // untapping lands is only ramp when it nets mana (a spell that untaps exactly what it cost is free, not ramp)
  const netUntap = p.effects.some(e => e.do === 'untapLands' && (e.when !== 'resolve' || e.n > p.mv));
  if (p.mana || has('fetchBasic') || has('treasure') || has('extraLand') || netUntap || (p.land?.amount ?? 1) > 1
    || p.effects.some(e => e.do === 'addMana' && e.when !== 'resolve')) r.add('ramp');
  if (p.effects.some(e => e.do === 'addMana' && e.when === 'resolve')) r.add('ritual');
  if (has('draw')) r.add(has('discard') ? 'loot' : 'draw');
  // a dig is card advantage when a pick goes to the hand (or can be played from exile); a land onto the battlefield is ramp
  const picks = p.effects.filter(e => e.do === 'dig').flatMap(e => [e, ...(e.also ?? [])]);
  if (picks.some(k => !k.to || k.to === 'hand' || k.to === 'impulse') || has('impulse')) r.add('draw');
  if (has('digLand') || picks.some(k => k.to === 'battlefield' && k.filter?.type === 'land')) r.add('ramp');
  if (p.effects.some(e => e.do === 'dig' && e.rest === 'graveyard')) r.add('self-mill');
  if (p.effects.some(e => e.when === 'activated' && e.discardCost)) r.add('discard-outlet');
  if (p.effects.some(e => e.do === 'tutor' && e.to !== 'graveyard')) r.add('tutor');
  if (p.effects.some(e => e.do === 'tutor' && /graveyard/.test(e.to))) r.add('graveyard-tutor');
  if (p.effects.some(e => (e.do === 'mill' && e.who !== 'opponent') || e.do === 'surveil')) r.add('self-mill');
  if (has('reanimate') || has('reanimateCopy')) r.add('reanimate');
  if (p.types.includes('Creature')) { r.add('creature'); if (p.mv >= 6) r.add('big'); }
  const inter = p.outOfScope.filter(o => o.scope === 'interaction').map(o => o.text);
  const isWipe = t => /destroy all|exile all (?!cards from all graveyards|graveyards)|each (?:other )?creature|all creatures|those creatures|creatures your opponents control get -|sacrifices? (?:all|each) [^.]*permanents?|sacrifices? all (?:creatures|nonland permanents|other creatures)/.test(t);
  const isGraveHate = t => /graveyard/.test(t) && !/from your graveyard/.test(t);
  const isCounter = t => /^counter target/.test(t);
  // (tapping a creature down, or its "doesn't untap" rider, removes nothing)
  const isTap = t => /^(?:you may )?tap (?:up to \w+ )?(?:another )?target |^tap all creatures|^untap /.test(t) || FROZEN.test(t);
  if (p.effects.some(e => e.what === 'removal') || inter.some(t => !isWipe(t) && !isGraveHate(t) && !isCounter(t) && !isTap(t))) r.add('removal');
  if (p.effects.some(e => e.what === 'wipe') || inter.some(t => isWipe(t) && !isTap(t))) r.add('wipe');
  if (inter.some(isCounter)) r.add('counter');
  if (inter.some(isGraveHate)) r.add('graveyard-hate');
  if (has('landManaBonus')) r.add('ramp');
  if (!r.size) r.add('other');
  return [...r];
}
