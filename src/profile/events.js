// Triggers on our own actions: "whenever you cast an instant or sorcery spell", "whenever another creature you control
// enters", "whenever a creature you control dies", "whenever you sacrifice a permanent", "whenever you discard a card",
// "whenever you draw a card". The profiler turns the condition into { when: <event>, on: <filter> }; the engine raises
// the event with the card it is about and runs the abilities whose filter matches. Shared by both, so they agree.
//
// Events: youCast (a spell), youTargets (a creature of ours that a spell we cast targets), permanentEnters (onto our battlefield), creatureDies (a creature of ours to the graveyard),
// youSacrifice (a permanent of ours, treasures included), youDiscard (a card from our hand), youDraw (a card we draw).
// A condition with a word the parser doesn't know ("attacking", "kicked", "that targets ...") gives null: the trigger
// stays unmodeled rather than firing on the wrong things.

import { subtypeOf } from './subtypes.js';
import { isBasicLand } from './filter.js';
const TYPES = ['creature', 'artifact', 'enchantment', 'planeswalker', 'land', 'instant', 'sorcery', 'battle'];
const COLORS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
// "the twelfth hour counter": ordinal words (an ordinal counter trigger, below)
const ORDINAL = { fir: 1, seco: 2, thi: 3, four: 4, fif: 5, six: 6, seven: 7, eigh: 8, nin: 9, ten: 10, eleven: 11, twelf: 12, thirteen: 13, fourteen: 14, fifteen: 15, twentie: 20 };
// words that carry no restriction
const FILLER = new Set(['a', 'an', 'one', 'or', 'more', 'and', 'of', 'card', 'cards', 'spell', 'spells', 'permanent', 'permanents', 'your', 'under']);
// qualifiers we can't check: the trigger stays unmodeled
const UNKNOWN = /\b(?:attacking|blocking|tapped|untapped|kicked|enchanted|equipped|modified|face-down|face-up|that targets|targets|from (?:exile|your graveyard|a graveyard|anywhere)|copy|with (?:toughness|a|an)|named|chosen(?! type)|opponent|player|each player|if|during|this turn|other than|except)\b/;

const plural = w => w.replace(/ies$/, 'y').replace(/(?<=[a-z]{2})ves$/, 'f').replace(/(?<=[a-z]{3})s$/, '');

// "another nontoken creature you control", "an aura, equipment, or vehicle", "a noncreature", "your second", ...
export function parseSubject(text) {
  let t = ` ${text.trim().replace(/ and\/or /g, ' or ')} `;
  // "with a +1/+1 counter on it", "with one or more counters on them", "with counters on them": on.counter, the kind or
  // 'any' (matchesEvent looks at the permanent's counters now)
  let counter = null;
  t = t.replace(/\bwith (?:(?:a|an|one or more) )?([a-z+\/0-9-]+ )?counters? on (?:it|them)\b/g, (...m) => { counter = m[1]?.trim() ?? 'any'; return ' '; });
  if (UNKNOWN.test(t)) return null;
  const f = counter ? { counter } : {};
  const take = (re, fn) => { t = t.replace(re, (...m) => { fn(m); return ' '; }); };
  take(/\byou control\b/g, () => { f.yours = true; });
  take(/\banother\b|\bother\b/g, () => { f.another = true; });
  take(/\bnontoken\b/g, () => { f.nontoken = true; });
  take(/\btokens?\b/g, () => { f.token = true; });
  take(/\byour (first|second|third) spell each turn\b/g, m => { f.nth = { first: 1, second: 2, third: 3 }[m[1]]; });
  // "your first instant or sorcery spell each turn": the how-many-th of its own kind (matchesEvent: kindNth)
  take(/\byour (first|second|third)(?= .+ spell each turn\b)/g, m => { f.kindNth = { first: 1, second: 2, third: 3 }[m[1]]; });
  if (f.kindNth) take(/\beach turn\b/g, () => {});
  take(/\bwith mana value (\d+) or (greater|less)\b/g, m => { f[m[2] === 'greater' ? 'minMv' : 'maxMv'] = +m[1]; });
  take(/\bwith power (\d+) or (greater|less)\b/g, m => { f[m[2] === 'greater' ? 'minPower' : 'maxPower'] = +m[1]; });
  take(/\bwith (flying|haste|trample|vigilance|deathtouch|lifelink|reach|menace)\b/g, m => { f.keyword = m[1]; });     // a printed keyword (matchesEvent: on.keyword)
  take(/\bof the chosen type\b/g, () => { f.chosenType = true; });       // "as ~ enters, choose a creature type"
  take(/\bfrom your hand\b/g, () => { f.fromHand = true; });
  take(/\blegendary\b/g, () => { f.legendary = true; });
  // "commander creatures you control", "commanders you control" ("you control" is taken out above, so the word ends it)
  take(/\bcommanders?(?= creatures?\b|\s*$)/g, () => { f.commander = true; });
  take(/\bhistoric\b/g, () => { f.historic = true; });
  take(/\bmulticolored\b/g, () => { f.multicolored = true; });
  take(/\bcolorless\b/g, () => { f.colorless = true; });
  take(/\bnon(creature|artifact|enchantment|land|legendary)\b/g, m => { (f.not ??= []).push(m[1]); });
  take(/\bnonbasic\b/g, () => { f.nonbasic = true; });       // (basic is a supertype, not a subtype)
  take(/\bnon-?([a-z]+)\b/g, m => { (f.notSubtypes ??= []).push(plural(m[1])); });     // "non-Human"
  for (const [w, c] of Object.entries(COLORS)) take(new RegExp(`\\b${w}\\b`, 'g'), () => { (f.colors ??= []).push(c); });
  // type words side by side ("artifact creature", "enchantment artifact") are one permanent with all of them (allTypes);
  // joined by "or", "and" or commas they are any of them. Both in one subject isn't read.
  const typeRe = `(?:${TYPES.join('|')})s?`;
  const together = t.match(new RegExp(`\\b${typeRe}(?:\\s+${typeRe})+\\b`, 'g'));
  take(new RegExp(`\\b(${TYPES.join('|')})s?\\b`, 'g'), m => { (f.types ??= []).push(m[1]); });
  if (together) {
    if (together.length > 1 || together[0].trim().split(/\s+/).length !== f.types.length) return null;
    f.allTypes = true;
  }
  const rest = t.split(/[\s,]+/).filter(w => w && !FILLER.has(w));
  // the remaining words are subtypes ("aura", "equipment", "dragon", "elves" → elf); a word that is no real subtype
  // ("with", "and/or", a card name) means the subject isn't understood
  if (rest.length) {
    const subs = rest.map(w => subtypeOf(w));
    if (subs.some(x => !x)) return null;
    f.subtypes = subs;
  }
  return f;
}

// the condition of a triggered ability → { when, on } or null
export function parseEvent(cond) {
  let m;
  if (/^you gain life$/.test(cond)) return { when: 'youGainLife', on: {} };
  // combat (C3): "whenever a creature you control attacks" (each), "one or more creatures you control attack / deal combat damage to a player" (once)
  // ("a creature you control with power 2 or less attacks": on.maxPower, the printed power and counters)
  if ((m = cond.match(/^(?:a|another) (.+?) you control( with power \d+ or (?:less|greater))? attacks$/))) { const on = parseSubject(`${m[1]} you control${m[2] ?? ''}`); return on ? { when: 'youAttack', on } : null; }
  if ((m = cond.match(/^one or more (.+?) you control attack$/))) { const on = parseSubject(`${m[1]} you control`); return on ? { when: 'youAttack', on: { ...on, once: true } } : null; }
  // once for each player attacked: "you attack a player (with one or more ...)", "one or more ... attack a player"
  if (/^you attack a player$/.test(cond)) return { when: 'youAttack', on: { once: true, perPlayer: true } };
  if ((m = cond.match(/^you attack a player with one or more (.+)$/)) || (m = cond.match(/^one or more (.+?) you control attack a player$/)) || (m = cond.match(/^(?:(two|three) or more )(.+?) you control attack a player$/))) {
    const on = parseSubject(`${m[2] ?? m[1]} you control`);
    return on ? { when: 'youAttack', on: { ...on, once: true, perPlayer: true, ...(m[2] ? { atLeast: { two: 2, three: 3 }[m[1]] } : {}) } } : null;
  }
  // tokens: "you create a (creature) token" (each), "you create one or more tokens" (once for what one effect makes)
  if ((m = cond.match(/^you create (an?|one or more) ([a-z ]*?)tokens?$/))) { const on = m[2].trim() ? parseSubject(m[2]) : {}; return on ? { when: /^an?$/.test(m[1]) ? 'youCreateToken' : 'youCreateTokens', on } : null; }
  if (/^you commit a crime$/.test(cond)) return { when: 'youCommitCrime', on: {} };
  // dice: each die, or the roll as a whole; "you roll a 4 or higher", "you roll a 6" (on.rolled: the results that count)
  if (/^you roll a die$/.test(cond)) return { when: 'youRoll', on: {} };
  if (/^you roll one or more dice$/.test(cond)) return { when: 'youRollDice', on: {} };
  if ((m = cond.match(/^you roll an? (\d+)( or higher)?$/))) return { when: 'youRoll', on: { rolled: [+m[1], m[2] ? 999 : +m[1]] } };
  if ((m = cond.match(/^you play a land (from exile|from anywhere other than your hand)$/))) return { when: 'youPlayLand', on: /exile/.test(m[1]) ? { fromExile: true } : { notFromHand: true } };
  if ((m = cond.match(/^you cast a spell (from exile|from anywhere other than your hand)$/))) return { when: 'youCast', on: /exile/.test(m[1]) ? { fromExile: true } : { notFromHand: true } };
  if ((m = cond.match(/^one or more (.+?) you control become tapped$/))) { const on = parseSubject(`${m[1]} you control`); return on ? { when: 'youTapped', on: { ...on, once: true } } : null; }
  if (/^you attack$/.test(cond)) return { when: 'youAttack', on: { once: true } };
  // "you attack with one or more non-Gnome creatures", "you attack with two or more creatures" (on.atLeast: so many attackers)
  if ((m = cond.match(/^you attack with (one|two|three|four|five) or more (.+)$/))) {
    const on = parseSubject(m[2].replace(/ you control$/, '')), k = { one: 1, two: 2, three: 3, four: 4, five: 5 }[m[1]];
    return on ? { when: 'youAttack', on: { ...on, once: true, ...(k > 1 ? { atLeast: k } : {}) } } : null;
  }
  // "a creature you control deals combat damage to a player": once for each such creature (the subject, with the damage)
  if ((m = cond.match(/^(?:a|another) (.+?) you control deals combat damage to (?:a player|an opponent)$/))) { const on = parseSubject(`${/^another/.test(cond) ? 'another ' : ''}${m[1]} you control`); return on ? { when: 'youCombatDamageEach', on } : null; }
  // "a creature you control exploits a creature" (its own exploit included)
  if ((m = cond.match(/^(?:a|another) (.+?) you control exploits a creature$/))) { const on = parseSubject(`${/^another/.test(cond) ? 'another ' : ''}${m[1]} you control`); return on ? { when: 'youExploit', on } : null; }
  // "you cast a spell with {X} in its mana cost" (on.hasX)
  if (/^you cast a spell with \{x\} in its mana cost$/.test(cond)) return { when: 'youCast', on: { hasX: true } };
  if ((m = cond.match(/^(?:a|another) (.+?) you control becomes tapped$/))) { const on = parseSubject(`${m[1]} you control`); return on ? { when: 'youTapped', on } : null; }
  if ((m = cond.match(/^one or more (.+?) you control deal combat damage to a player$/))) { const on = parseSubject(`${m[1]} you control`); return on ? { when: 'youCombatDamage', on } : null; }
  // "a player casts their second spell each turn": in goldfish only you cast spells (opponents' spells would trigger it too)
  if ((m = cond.match(/^a player casts their ((?:first|second|third) spell each turn)$/))) { const on = parseSubject(`your ${m[1]}`); return on ? { when: 'youCast', on } : null; }
  // heroic: "you cast a spell that targets ~", "an instant or sorcery spell that targets a creature (you control)": raised
  // with the creature our spell targets (youTargets); on.spellTypes: the kind of spell, the rest filters the creature
  if ((m = cond.match(/^you cast (?:a|an) (?:(.+?) )?spell that targets (~|an? creature(?: you control)?)$/))) {
    const on = m[2] === '~' ? { self: true } : { types: ['creature'], ...(/you control/.test(m[2]) ? { yours: true } : {}) };
    if (m[1]) {
      const kinds = m[1].split(/ or |, /).map(w => w.trim());
      if (!kinds.every(k => TYPES.includes(k))) return null;
      on.spellTypes = kinds;
    }
    return { when: 'youTargets', on };
  }
  if ((m = cond.match(/^(?:you|a player) casts? (?:or copy )?(.+?) spells?( with (?:mana value|power) \d+ or (?:greater|less)| of the chosen type| from your hand)?$/)) || (m = cond.match(/^you cast (your (?:first|second|third) (?:[^,]+ )?spell each turn)$/))) {
    const on = parseSubject(m[1] + (m[2] ?? ''));
    return on ? { when: 'youCast', on } : null;
  }
  if ((m = cond.match(/^(~ or )?(.+?) (?:enters|enter)(?: the battlefield)?(?: under your control)?(?: or attacks)?$/))) {
    if (/^~$/.test(m[2])) return null;                                   // "~ enters": the etb trigger
    const faceDown = /^(?:a|another|one or more) face-down /.test(m[2]);
    const on = parseSubject(m[2].replace(/^another\b/, 'another').replace(/^(a|another|one or more) face-down /, '$1 '));
    if (!on || (on.types?.includes('land') && on.types.length === 1)) return null;   // lands: landfall
    if (faceDown) on.faceDown = true;
    if (m[1]) on.includeSelf = true;
    if (!/under your control|you control/.test(cond) && !on.yours) on.anyController = true;   // only ours enter in this engine
    return { when: 'permanentEnters', on, ...(/ or attacks$/.test(cond) ? { alsoAttack: true } : {}) };     // "enters or attacks": also a youAttack trigger
  }
  // a state trigger on named counters (rule 603.8): "when ~ has no ice counters on it" (Game.stateBased)
  if ((m = cond.match(/^~ has no ([a-z]+) counters on it$/))) return { when: 'noCounters', on: { self: true, counterKind: m[1] } };
  // a suspended card's own trigger (rule 702.62): "whenever a time counter is removed from ~ while it's exiled", "whenever
  // you remove a time counter from ~ while it's exiled" (Game.tickSuspended)
  if (/^(?:a time counter is removed from ~|you remove a time counter from ~) while it's exiled$/.test(cond)) return { when: 'timeRemovedExiled', on: { self: true } };
  // "when the twelfth hour counter is put on ~": once it reaches that many (on.reaches, matchesEvent)
  if ((m = cond.match(/^the (\w+?)(?:st|nd|rd|th) ([a-z]+) counter is put on ~$/)) && ORDINAL[m[1]]) return { when: 'countersPut', on: { self: true, counterKind: m[2], reaches: ORDINAL[m[1]] } };
  // turning face up (rule 708.8): "when ~ is turned face up", "whenever ~ or another creature you control is turned face
  // up", "whenever a (face-down) permanent you control is turned face up" (only our own are turned face up in this engine)
  if ((m = cond.match(/^(~ or )?(.+?) (?:is|are) turned face up$/))) {
    if (/^~$/.test(m[2])) return { when: 'turnedFaceUp', on: { self: true } };
    const on = parseSubject(m[2].replace(/^(a|another) face-down /, '$1 '));
    if (!on) return null;
    if (m[1]) on.includeSelf = true;
    if (!/you control/.test(m[2]) && !on.yours) on.anyController = true;
    return { when: 'turnedFaceUp', on };
  }
  if ((m = cond.match(/^(~ or )?(.+?) (?:is|are) put into (?:a|your) graveyards? from the battlefield$/))) {
    if (/^~$/.test(m[2])) return null;
    const on = parseSubject(m[2]);
    if (!on) return null;
    if (m[1]) on.includeSelf = true;
    return { when: 'creatureDies', on };
  }
  // "whenever a creature you control leaves the battlefield": a permanent of ours leaving for any zone (died, exiled,
  // bounced, sacrificed)
  if ((m = cond.match(/^(~ or )?(.+?) leaves? the battlefield$/))) {
    if (/^~$/.test(m[2])) return null;
    const on = parseSubject(m[2]);
    if (!on) return null;
    if (m[1]) on.includeSelf = true;
    return { when: 'permanentLeaves', on };
  }
  if ((m = cond.match(/^(~ or )?(.+?) (?:dies|die)$/))) {
    if (/^~$/.test(m[2])) return null;
    const on = parseSubject(m[2]);
    if (!on) return null;
    if (m[1]) on.includeSelf = true;
    return { when: 'creatureDies', on: { ...on, types: on.types ?? ['creature'] } };
  }
  // "one or more +1/+1 counters are put on ~ / a creature you control", "you put one or more counters on ..."
  if ((m = cond.match(/^(?:one or more |a |an )?([a-z+\/0-9-]+ )?counters? (?:is|are) put on (.+?)$/)) || (m = cond.match(/^you put one or more ([a-z+\/0-9-]+ )?counters on (.+?)$/))) {
    const self = /^~$/.test(m[2]);
    const on = self ? {} : parseSubject(m[2]);
    if (!on) return null;
    if (self) on.self = true;
    if (m[1]) on.counterKind = m[1].trim();
    return { when: 'countersPut', on };
  }
  // ("a player sacrifices another permanent": our own; the other players' share is not raised, auto.js droppedHalf)
  if ((m = cond.match(/^(?:you sacrifice|a player sacrifices) (.+?)$/))) {
    const on = parseSubject(m[1]);
    return on ? { when: 'youSacrifice', on } : null;
  }
  if ((m = cond.match(/^you discard (.+?)$/))) {
    const on = parseSubject(m[1].replace(/one or more cards|a card/, ''));
    return on ? { when: 'youDiscard', on } : null;
  }
  if ((m = cond.match(/^you draw (?:a card|your (first|second|third) card each turn)(?: except the first one you draw in each of your draw steps)?$/))) {
    const on = {};
    if (m[1]) on.nth = { first: 1, second: 2, third: 3 }[m[1]];
    if (/except the first one/.test(cond)) on.notFirstInDrawStep = true;
    return { when: 'youDraw', on };
  }
  return null;
}

// does the card (profile p, battlefield item x or card) match the filter of a trigger on src?
// the ways to cast a spell or play a land that take the card from exile (the names Game.cast uses)
const FROM_EXILE = ['exile', 'cascade', 'suspend', 'madness', 'borrowed', 'linked'];
const COLOR_KEYS = ['W', 'U', 'B', 'R', 'G'];
// (chosenColor: the pilot's color for "of the chosen color"; on.keyword: "creatures you control with flying", printed keywords)
export function matchesEvent(on = {}, p, { x = null, src = null, nth = null, chosenType = null, chosenColor = null, from = null, counterKind = null, creatureNth = null, spell = null, amount = null, kindNth = null } = {}) {
  // "the twelfth hour counter is put on ~": the counters put now took it to that many (amount: how many were put)
  if (on.reaches && !(x && (x.counters?.[on.counterKind] ?? 0) >= on.reaches && (x.counters?.[on.counterKind] ?? 0) - (amount ?? 1) < on.reaches)) return false;
  if (on.spellTypes && !(spell && spell.types.some(t => on.spellTypes.includes(t.toLowerCase())))) return false;
  if (on.self && !(x && src && x === src)) return false;
  if (on.firstCreature && creatureNth !== 1) return false;
  if (on.counterKind && counterKind && on.counterKind !== counterKind) return false;
  if (on.chosenType && !(chosenType && p.subtypes.some(s => s.toLowerCase() === chosenType.toLowerCase()))) return false;
  if (on.fromHand && from && from !== 'hand') return false;
  // (a static valuation has no zone: such a spell is the exception, so it doesn't match)
  if (on.notFromHand && (!from || from === 'hand')) return false;
  if (on.fromExile && !FROM_EXILE.includes(from)) return false;
  if (on.rolled && !(amount >= on.rolled[0] && amount <= on.rolled[1])) return false;
  const power = (Number(p.power) || 0) + (x?.counters?.['+1/+1'] ?? 0) - (x?.counters?.['-1/-1'] ?? 0);
  if (on.minPower !== undefined && !(power >= on.minPower)) return false;
  if (on.maxPower !== undefined && !(power <= on.maxPower)) return false;
  if (on.another && !on.includeSelf && x && src && x === src) return false;   // "a creature enters" includes itself
  if (on.nontoken && x?.token) return false;
  if ((on.tapped && !x?.tapped) || (on.untapped && x?.tapped)) return false;   // a static's "tapped/untapped creatures"
  if (on.token && !x?.token) return false;
  if (on.faceDown && !(p.faceDown || x?.faceDown)) return false;      // "a face-down creature you control enters" (rule 708)
  const types = p.types.map(t => t.toLowerCase());
  if (on.either) {     // (a type or a subtype: "a creature, spacecraft, or planet", "vehicles and/or creatures")
    if (!on.types.some(t => types.includes(t)) && !on.subtypes.some(s => p.subtypes.some(x => x.toLowerCase() === s))) return false;
    on = { ...on, types: undefined, subtypes: undefined };
  }
  if (on.types && !(on.allTypes ? on.types.every(t => types.includes(t)) : on.types.some(t => types.includes(t)))) return false;
  if (on.not && on.not.some(t => (t === 'legendary' ? p.legendary : types.includes(t)))) return false;
  if (on.subtypes) {
    const subs = p.subtypes.map(s => s.toLowerCase());
    const kw = p.keywords ?? [];
    if (!on.subtypes.some(s => subs.includes(s) || (kw.includes('changeling') && types.includes('creature')))) return false;
  }
  if (on.notSubtypes && p.subtypes.some(s => on.notSubtypes.includes(s.toLowerCase()))) return false;
  if (on.nonbasic && isBasicLand(p)) return false;
  if (on.legendary && !p.legendary) return false;
  if (on.commander && !p.commander) return false;
  if (on.hasX && !p.cost?.X) return false;
  if (on.keyword && !(p.keywords ?? []).includes(on.keyword)) return false;
  if (on.counter && !Object.entries(x?.counters ?? {}).some(([k, n]) => n > 0 && (on.counter === 'any' || k === on.counter))) return false;
  if (on.historic && !(p.legendary || types.includes('artifact') || p.subtypes.includes('Saga'))) return false;
  const colors = COLOR_KEYS.filter(c => (p.cost?.[c] ?? 0) > 0 || (p.cost?.hybrid ?? []).some(h => h.includes(c)));
  if (on.multicolored && colors.length < 2) return false;
  if (on.colorless && colors.length) return false;
  if (on.colors && !on.colors.some(c => colors.includes(c))) return false;
  if (on.chosenColor && !(chosenColor && colors.includes(chosenColor))) return false;
  if (on.minMv !== undefined && (p.mv ?? 0) < on.minMv) return false;
  if (on.maxMv !== undefined && (p.mv ?? 0) > on.maxMv) return false;
  if (on.nth && nth !== on.nth) return false;
  if (on.kindNth && !(kindNth && kindNth({ ...on, kindNth: undefined }) === on.kindNth)) return false;
  return true;
}
