// Variable amounts: "draw a card for each creature you control", "equal to the greatest power among creatures you
// control", "where X is the number of Goblins you control", "add {G} for each creature you control". The profiler turns
// the phrase into a count ({ count, ... }); the engine (countOf) works it out when the effect happens, and the pilot uses
// the same function to value it. A phrase it can't read stays a "variable amount" (counted as 1).
import { parseSubject, matchesEvent } from './events.js';
import { matchesFilter } from './filter.js';

const COLORS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };

// the phrase (lower case, card name as ~) → a count, or null
export function countSpec(text) {
  // ("artifact and/or enchantment": a permanent that is both counts once, the same as "or")
  const t = text.replace(/^(?:for each|equal to|where x is)\s+/, '').trim().replace(/ and\/or /g, ' or ').replace(/^the number of /, '');
  let m;
  // a count plus or minus a number, twice a count: "cards in your hand plus one", "twice the number of creatures you control"
  // ("2 plus the sacrificed permanent's mana value": the number first)
  if ((m = t.match(/^(\d+|one|two|three) plus (.+)$/))) return countSpec(`${m[2]} plus ${m[1]}`);
  if ((m = t.match(/^(.+?) (plus|minus) (\w+)$/)) && /^(?:\d+|one|two|three|four|five|six)$/.test(m[3])) {
    const inner = countSpec(m[1]);
    const k = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 }[m[3]] ?? +m[3];
    return inner && !inner.add ? { ...inner, add: m[2] === 'plus' ? k : -k } : null;
  }
  if ((m = t.match(/^twice (.+)$/))) { const inner = countSpec(m[1]); return inner && !inner.mult ? { ...inner, mult: 2 } : null; }
  // what an earlier part of the same ability moved: "creature destroyed this way", "card exiled this way", "nontoken
  // creature sacrificed this way" (moved; from: the zone it left, for valuing it before it happens)
  if ((m = t.match(/^(.+?) (destroyed|exiled|sacrificed|discarded|milled|put into (?:a|your) graveyard) this way$/))) {
    const on = parseSubject(m[1]);
    if (!on) return null;
    const from = { destroyed: 'battlefield', sacrificed: 'battlefield', discarded: 'hand', milled: 'library' }[m[2]];
    return { count: 'moved', ...(Object.keys(on).length ? { on } : {}), ...(from ? { from } : {}) };
  }
  // the player's own state: "your life total", "the amount of life you gained this turn", "cards you've discarded this
  // turn", "tokens you created this turn"
  if (/^your life total$/.test(t)) return { count: 'life' };
  if (/^(?:the amount of )?life you(?:'ve)? gained this turn$/.test(t)) return { count: 'lifeGainedThisTurn' };
  if (/^cards? you've discarded this turn$/.test(t)) return { count: 'eventsThisTurn', when: 'youDiscard' };
  // "goblins that entered the battlefield under your control this turn", "nontoken creatures you control that entered this turn"
  if ((m = t.match(/^(.+?) (?:you control )?that entered(?: the battlefield)?(?: under your control)? this turn$/))) {
    const on = parseSubject(m[1]);
    return on ? { count: 'eventsThisTurn', when: 'permanentEnters', on } : null;
  }
  if (/^tokens? you(?:'ve)? created this turn$/.test(t)) return { count: 'tokensThisTurn' };
  // party: one each of cleric, rogue, warrior and wizard among the creatures you control (at most four)
  if (/^creatures? in your party$/.test(t)) return { count: 'party' };
  if (/^differently named lands you control$/.test(t)) return { count: 'namedLands' };
  if (/^(?:the )?greatest number of creatures you control that have a creature type in common$/.test(t)) return { count: 'sharedType' };
  // attacking now (before combat, when the effect is valued: the creatures that would attack): "attacking creatures",
  // "other attacking creatures", "attacking elf you control"
  if ((m = t.match(/^(other )?attacking (.+?)(?: you control)?$/))) {
    const on = parseSubject(`${m[1] ?? ''}${m[2]} you control`);
    return on ? { count: 'permanents', on: { ...on, attacking: true } } : null;
  }
  // tapped or untapped permanents and basic lands: "tapped creatures you control", "basic swamp you control", "tapped
  // creature your opponents control" (qualifiers parseSubject leaves to the count)
  if ((m = t.match(/^(.*?)\b(tapped|untapped|basic) (.+)$/)) && !/\b(?:tapped|untapped|basic)\b|^land types?\b/.test(m[3])) {
    const inner = countSpec(`${m[1]}${m[3]}`);
    return inner?.count === 'permanents' ? { ...inner, on: { ...inner.on, [m[2]]: true } } : null;
  }
  // what is attached to the creature (an aura or equipment counts for the creature it's attached to, a creature for itself):
  // "aura and equipment attached to ~" (the caller turns "attached to it" into "~" only where "it" is that creature)
  if ((m = t.match(/^(?:the number of )?(auras?|equipment|auras? (?:and|or) equipment) attached to ~$/))) {
    return { count: 'attached', subtypes: [/aura/.test(m[1]) && 'Aura', /equipment/.test(m[1]) && 'Equipment'].filter(Boolean) };
  }
  // counters a player has (rule 122.1): "experience counters you have"
  if ((m = t.match(/^(experience) counters? you have$/))) return { count: 'playerCounters', kind: m[1] };
  // "for each counter on ~": counters of any kind
  if (/^the result$/.test(t)) return { count: 'roll' };      // (of the die rolled earlier in the ability)
  if (/^(?:the number of )?counters? on (?:~|it)$/.test(t)) return { count: 'counters' };
  if (/^(?:the number of )?opponents?(?: you have)?$/.test(t) || /^opponent$/.test(t)) return { count: 'opponents' };
  if (/^(?:the number of )?players?$/.test(t)) return { count: 'players' };
  if (/^(?:the number of )?cards? in your hand$/.test(t)) return { count: 'hand' };
  // ("instant and sorcery cards": each card that is either)
  if ((m = t.match(/^(?:the number of )?(?:(\w+(?: (?:or|and) \w+)?) )?cards? in your graveyard$/))) return { count: 'graveyard', ...(m[1] ? { type: m[1].replace(' and ', ' or ') } : {}) };
  // (more words: "black creature cards in your graveyard", a filter)
  if ((m = t.match(/^(.+?) cards? in your graveyard$/)) && !/\b(?:of|that|with|named|among|types?|values?)\b/.test(m[1])) { const on = parseSubject(m[1]); return on && Object.keys(on).length ? { count: 'graveyard', on } : null; }
  if (/^the greatest toughness among (?:other )?creatures you control$/.test(t)) return { count: 'greatestToughness' };
  // all graveyards (at a table: every player's; in goldfish only yours): "creature cards in all graveyards", "card types
  // among cards in all graveyards"
  if ((m = t.match(/^(?:the number of )?(?:(\w+) )?cards? in all graveyards$/))) return { count: 'allGraveyards', ...(m[1] ? { type: m[1] } : {}) };
  if (/^(?:the number of )?card types among cards in all graveyards$/.test(t)) return { count: 'cardTypesAllGraveyards' };
  if (/^(?:the number of )?creatures attacking you$/.test(t)) return { count: 'attackingYou' };
  if (/^(?:the number of )?attacking creatures(?: you control)?$/.test(t)) return { count: 'attackers' };     // ours, this combat
  if (/^(?:the number of )?spells? you've cast this turn$/.test(t)) return { count: 'spellsThisTurn' };
  if (/^(?:the number of )?creatures? that died this turn$/.test(t)) return { count: 'diedThisTurn' };
  if (/^(?:the number of )?colou?rs? of mana spent to cast (?:~|this spell|it)$/.test(t)) return { count: 'colorsSpent' };
  // "creature you control with a +1/+1 counter on it"
  if ((m = t.match(/^(?:the number of )?(.+?) you control with (?:an?|one or more) ([a-z+\/0-9-]+) counters? on (?:it|them)$/))) {
    const on = parseSubject(`${m[1]} you control`);
    return on ? { count: 'permanents', on, withCounter: m[2] } : null;
  }
  // "other creature you control with flying", "creature on the battlefield with flying" (a printed keyword)
  if ((m = t.match(/^(?:the number of )?(.+?) (you control|on the battlefield) with (flying|reach|haste|trample|vigilance|deathtouch|lifelink|menace|first strike|double strike|indestructible|hexproof|defender)$/))) {
    const on = parseSubject(`${m[1]} ${m[2] === 'you control' ? 'you control' : ''}`);
    return on ? { count: 'permanents', on: { ...on, keyword: m[3] }, ...(m[2] === 'on the battlefield' ? { all: true } : {}) } : null;
  }
  // distinct values: "mana values among cards in your graveyard", "creatures you control with different powers" (coven)
  if (/^(?:the number of )?(?:different )?mana values? among cards in your graveyard$/.test(t)) return { count: 'graveyardManaValues' };
  if (/^(?:the number of )?(?:permanent types|card types) among cards in your graveyard$/.test(t)) return { count: 'graveyardTypes', ...(/permanent/.test(t) ? { permanent: true } : {}) };
  if (/^creatures (?:you control )?with different powers(?: you control)?$/.test(t)) return { count: 'differentPowers' };
  // domain: "basic land type among lands you control" (distinct ones, of the five)
  if (/^(?:the number of )?basic land types? among lands you control$/.test(t)) return { count: 'basicLandTypes' };
  // what the other players control: "creature your opponents control", "swamp your opponents control" (at a table; in
  // goldfish they have nothing)
  if (!/^(?:the )?greatest number of /.test(t) && (m = t.match(/^(?:the number of )?(.+?) (?:your opponents|an opponent|each opponent) controls?$/))) {
    const on = parseSubject(`${m[1]} you control`);
    return on ? { count: 'permanents', on, opponents: true } : null;
  }
  // one opponent's: "tapped creature target opponent controls" (the opponent chosen with the most), "the greatest number of
  // artifacts an opponent controls"
  if ((m = t.match(/^(.+?) target opponent controls$/)) || (m = t.match(/^(?:the )?greatest number of (.+?) an opponent controls$/))) {
    const inner = countSpec(`${m[1]} your opponents control`);
    return inner?.opponents ? { ...inner, best: true } : null;
  }
  if (/^the greatest power among (?:other )?(?:non-?[a-z]+ )?creatures you control$/.test(t)) return { count: 'greatestPower' };
  if (/^the total power of (?:other )?creatures you control$/.test(t)) return { count: 'totalPower' };
  if (/^the power of (?:the creature that died|that creature)$/.test(t)) return { count: 'power', of: 'subject' };
  // what was sacrificed for it (a cost, or an earlier part of the ability): "the sacrificed creature's power", "the
  // sacrificed permanent's mana value" (what: the kind, for valuing it before it is chosen)
  if ((m = t.match(/^(?:the sacrificed (creature|artifact|permanent|land)'s (power|toughness|mana value)|the (power) of the sacrificed (creature))$/))) {
    const k = m[2] ?? m[3];
    return { count: k === 'mana value' ? 'mv' : k, of: 'sacrificed', what: m[1] ?? m[4] };
  }
  if ((m = t.match(/^(~'s|its|that creature's|that card's|that spell's|the exiled card's) (power|toughness|mana value)$/))) {
    return { count: m[2] === 'mana value' ? 'mv' : m[2], of: m[1] === "~'s" ? 'self' : 'subject' };
  }
  if ((m = t.match(/^(?:the number of )?([a-z+\/0-9-]+) counters? on (?:~|it|this [a-z]+)$/))) return { count: 'counters', kind: m[1] };
  if (/^colou?rs? among permanents you control$/.test(t)) return { count: 'colors' };
  if ((m = t.match(/^your devotion to ([a-z]+)(?: and ([a-z]+))?$/))) return { count: 'devotion', colors: [COLORS[m[1]], COLORS[m[2]]].filter(Boolean) };
  // "half the number of zombies you control, rounded down"
  if ((m = t.match(/^half the number of (.+?) you control(?:, rounded down)?$/))) {
    const on = parseSubject(m[1]);
    return on ? { count: 'permanents', on, half: true } : null;
  }
  // "the number of creatures you control", "artifact you control", "elf you control"; "elf on the battlefield" (all:
  // every player's, at a table; in goldfish only ours)
  if ((m = t.match(/^(?:the number of )?(.+?) (you control|on the battlefield)$/))) {
    const on = parseSubject(m[1]);
    return on ? { count: 'permanents', on, ...(m[2] === 'on the battlefield' ? { all: true } : {}) } : null;
  }
  // "creature you control with power 4 or greater": a qualifier after "you control" that parseSubject reads
  if (/ you control with power \d+ or (?:greater|less)$/.test(t)) {
    const { yours, ...on } = parseSubject(t) ?? {};
    return yours ? { count: 'permanents', on } : null;
  }
  return null;
}

// "discard your hand, then draw that many cards (plus one)": "that many" after an effect that discards or moves cards is
// what that effect moved (mover: the earlier effect of the sentence)
export function thatManyMoved(sentence, mover) {
  const m = sentence.match(/\bthat many(?: cards?)?(?: (plus|minus) (one|two|three|\d+))?\b/);
  if (!m || !mover || !['discard', 'move'].includes(mover.do) || mover.n === 'variable') return null;
  const k = m[2] ? ({ one: 1, two: 2, three: 3 }[m[2]] ?? +m[2]) * (m[1] === 'minus' ? -1 : 1) : 0;
  return { count: 'moved', ...(mover.do === 'discard' || mover.from === 'hand' ? { from: 'hand' } : {}), ...(k ? { add: k } : {}) };
}

// "sacrifice another creature. If you do, draw X cards, where X is that creature's power": "that creature" after an
// effect that sacrifices is the sacrificed one (earlier: the effects before it in the ability)
export function sacrificedRef(text, spec, earlier = []) {
  if (spec?.of !== 'subject' || !/\bthat creature's\b/.test(text)) return spec;
  return earlier.some(e => e.do === 'sacrifice' && !e.asCost) ? { ...spec, of: 'sacrificed' } : spec;
}

// a count phrase anywhere in a sentence (the first one)
export function countIn(sentence) {
  const m = sentence.match(/(?:for each|equal to|where x is) (?:the number of )?[^.,;]+/);
  return m ? countSpec(m[0]) : null;
}

const COLOR_KEYS = ['W', 'U', 'B', 'R', 'G'];
// the permanent a sacrifice of this kind would take now (the least valuable, not a commander, not the source itself)
function sacrificeCandidate(g, what = 'creature', src = null) {
  const cands = (g.battlefield ?? []).filter(x => x !== src && !x.p.commander && (what === 'permanent' || x.p.types.some(t => t.toLowerCase() === what)));
  // (valuing a candidate can ask this again, for its own sacrifice: the cheapest by mana value then, so it doesn't multiply)
  const nested = !g.pilot?.permanentValue || g.pickingSacrifice;
  if (!nested) g.pickingSacrifice = true;
  try {
    const ranked = cands.map(x => ({ x, v: nested ? x.p.mv ?? 0 : g.pilot.permanentValue(g, x.p) }));
    return ranked.sort((a, b) => a.v - b.v)[0]?.x ?? null;
  } finally { if (!nested) g.pickingSacrifice = false; }
}
const BASIC = /^(?:snow-covered )?(?:plains|island|swamp|mountain|forest|wastes)$/i;
const ourTurn = g => (g.table ? g.table.active === g : !g.theirTurn);
// the creatures attacking now (our combat this turn), or before combat the ones that would attack
const attackingNow = g => (g.attackedTurn === g.turn && ourTurn(g) && g.attackingSet ? [...g.attackingSet].filter(y => g.battlefield.includes(y)) : g.attackers?.() ?? []);
// the party: at most one each of cleric, rogue, warrior and wizard, a creature filling one place (the most places filled)
const PARTY = ['Cleric', 'Rogue', 'Warrior', 'Wizard'];
function partySize(creatures) {
  const roles = creatures.map(y => PARTY.filter(r => y.p.subtypes?.includes(r) || y.p.keywords?.includes('changeling'))).filter(r => r.length);
  // (Hall: a set of places can all be filled when every part of it has at least as many creatures that fit as places)
  const sets = [...Array(16).keys()].map(b => PARTY.filter((_, i) => b & (1 << i)));
  const fits = s => roles.filter(r => r.some(x => s.includes(x))).length;
  return Math.max(...sets.filter(s => sets.every(t => !t.every(x => s.includes(x)) || fits(t) >= t.length)).map(s => s.length));
}
const powerOf = x => (Number(x?.p?.power) || 0) + (x?.counters?.['+1/+1'] ?? 0) - (x?.counters?.['-1/-1'] ?? 0);

// work out a count in a game. ctx.src: the permanent with the effect; ctx.subject: what a trigger is about
export function countOf(g, spec, ctx = {}) {
  if (!spec || typeof spec !== 'object') return typeof spec === 'number' ? spec : 1;
  // "plus one", "minus 4", "twice ...": around the count itself (never below 0)
  if (spec.add || spec.mult) return Math.max(0, countOf(g, { ...spec, add: 0, mult: 0 }, ctx) * (spec.mult || 1) + (spec.add || 0));
  // "half ..., rounded up / down"
  if (spec.halved) return Math[spec.halved === 'up' ? 'ceil' : 'floor'](countOf(g, { ...spec, halved: undefined }, ctx) / 2);
  switch (spec.count) {
    // what an earlier part of this resolution moved (ctx.moved, src/engine/effects.js runEffects); valued before it
    // happens: what is there to move now (the rest of the hand; the matching permanents of every player), else 0
    case 'moved': {
      const fits = y => !spec.on || matchesEvent(spec.on, y.p, { x: y });
      if (ctx.moved) return ctx.moved.filter(fits).length;
      if (spec.from === 'hand') return g.hand.filter(c => c !== ctx.src && c !== ctx.src?.card && fits(c)).length;
      if (spec.from === 'battlefield' && spec.on) return [g, ...(g.table?.others(g) ?? [])].reduce((s, o) => s + o.battlefield.filter(fits).length, 0);
      return 0;
    }
    case 'x': return typeof ctx.x === 'number' ? ctx.x : 0;      // the X paid ("twice X", "half X rounded up")
    // the result of the die rolled earlier in this ability (effects.js rollDie); valued before the roll: the average
    case 'roll': return ctx.roll ?? ctx.expectedRoll ?? 0;
    case 'loyalty': return ctx.src?.loyalty ?? 0;
    case 'life': return Math.max(0, g.life ?? 0);
    case 'lifeGainedThisTurn': return ourTurn(g) ? g.lifeGainedThisTurn ?? 0 : 0;
    case 'eventsThisTurn': return ourTurn(g) ? (g.turnEvents ?? []).filter(v => v.when === spec.when && (!spec.on || matchesEvent(spec.on, v.p, { x: v.x }))).length : 0;
    case 'tokensThisTurn': return ourTurn(g) ? Math.max(0, (g.tokensMade ?? 0) - (g.tokensAtTurnStart ?? 0)) : 0;
    case 'party': return partySize(g.battlefield.filter(y => y.p.types.includes('Creature')));
    case 'namedLands': return new Set(g.battlefield.filter(y => y.p.types.includes('Land')).map(y => y.p.name)).size;
    case 'sharedType': {
      const cs = g.battlefield.filter(y => y.p.types.includes('Creature'));
      const all = cs.filter(y => y.p.keywords?.includes('changeling')).length;
      const per = {};
      for (const y of cs) if (!y.p.keywords?.includes('changeling')) for (const s of new Set(y.p.subtypes ?? [])) per[s] = (per[s] ?? 0) + 1;
      return Math.max(0, ...Object.values(per)) + all;
    }
    case 'opponents': return g.opponents ?? 3;
    case 'players': return (g.opponents ?? 3) + 1;
    case 'hand': return g.hand.length;
    case 'graveyard': return g.gy.filter(c => spec.on ? matchesEvent(spec.on, c.p) : !spec.type || matchesFilter({ type: spec.type }, c.p) || c.p.subtypes?.some(s => s.toLowerCase() === spec.type)).length;      // (a card type or a creature type)
    case 'greatestToughness': return Math.max(0, ...g.battlefield.filter(y => y.p.types.includes('Creature')).map(y => (Number(y.p.toughness) || 0) + (y.counters?.['+1/+1'] ?? 0)));
    case 'spellsThisTurn': return g.spellsThisTurn ?? 0;
    case 'diedThisTurn': return g.diedThisTurn ?? 0;
    case 'colorsSpent': return ctx.colorsSpent ?? 0;
    case 'attackingYou': return g.attackedBy ?? 0;
    // (once attackers are declared: those; before combat: the ones that can attack)
    case 'attackers': return attackingNow(g).length;
    case 'greatestAttackingPower': return Math.max(0, ...attackingNow(g).filter(y => !spec.other || y !== ctx.src).map(y => (g.powerOf ? g.powerOf(y) : powerOf(y))));
    case 'allGraveyards': return (g.table ? g.table.games.flatMap(o => o.gy) : g.gy).filter(c => !spec.type || matchesFilter({ type: spec.type }, c.p)).length;
    case 'cardTypesAllGraveyards': {
      const types = new Set((g.table ? g.table.games.flatMap(o => o.gy) : g.gy).flatMap(c => c.p.types));
      return ['Artifact', 'Battle', 'Creature', 'Enchantment', 'Instant', 'Kindred', 'Land', 'Planeswalker', 'Sorcery'].filter(k => types.has(k)).length;
    }
    case 'graveyardManaValues': return new Set(g.gy.map(c => c.p.mv ?? 0)).size;
    case 'graveyardTypes': return new Set(g.gy.flatMap(c => c.p.types).filter(k => !spec.permanent || ['Artifact', 'Battle', 'Creature', 'Enchantment', 'Land', 'Planeswalker'].includes(k))).size;
    case 'differentPowers': return new Set(g.battlefield.filter(y => y.p.types.includes('Creature')).map(y => (g.powerOf ? g.powerOf(y) : powerOf(y)))).size;
    case 'totalPower': return g.battlefield.filter(y => y.p.types.includes('Creature')).reduce((s, y) => s + Math.max(0, powerOf(y)), 0);
    case 'greatestPower': return Math.max(0, ...g.battlefield.filter(y => y.p.types.includes('Creature')).map(powerOf));
    case 'power': case 'toughness': case 'mv': {
      // (of 'target': the creature the effect is on, "target creature gets +x/+0, where x is its power")
      // (of 'sacrificed': as it last existed; valued before it is chosen, the one Game.sacrificeChosen would pick; nothing
      // when this resolution sacrificed nothing)
      const who = spec.of === 'self' ? ctx.src : spec.of === 'target' ? ctx.target : spec.of === 'last' ? ctx.last ?? ctx.moved?.at(-1) ?? ctx.subject
        : spec.of === 'sacrificed' ? ctx.sacrificed !== undefined ? ctx.sacrificed : ctx.subject ?? (ctx.moved ? null : sacrificeCandidate(g, spec.what, ctx.src)) : spec.of === 'linked' ? ctx.src?.linked?.[0] : spec.of === 'saved' ? ctx.saved : (ctx.subject ?? ctx.src);
      const p = who?.p ?? who;
      if (!p) return 0;
      if (spec.count === 'mv') return p.mv ?? 0;
      return spec.count === 'power' ? powerOf(who.p ? who : { p }) : (Number(p.toughness) || 0) + (who?.counters?.['+1/+1'] ?? 0);
    }
    // (a Saga keeps its lore counters apart, x.lore; its first chapter comes with the first one)
    case 'counters': if (spec.kind === 'lore' && ctx.src?.lore !== undefined) return Math.max(1, ctx.src.lore);
      { const x = spec.of === 'subject' ? ctx.subject : ctx.src;
        return spec.kind ? x?.counters?.[spec.kind] ?? 0 : Object.values(x?.counters ?? {}).reduce((s, n) => s + n, 0); }
    case 'playerCounters': return g.playerCounters?.[spec.kind] ?? 0;
    case 'attached': {
      const host = ctx.src?.equippedTo ?? ctx.src;
      return host ? g.battlefield.filter(y => y.equippedTo === host && spec.subtypes.some(s => y.p.subtypes?.includes(s))).length : 0;
    }
    case 'eventAmount': return ctx.amount ?? 1;     // "that much": the life gained, counters put, damage dealt that triggered it
    case 'colors': return COLOR_KEYS.filter(c => g.battlefield.some(y => (y.p.cost?.[c] ?? 0) > 0)).length;
    // best: the devotion to the one color with the most (a chosen color)
    case 'devotion': {
      const to = c => g.battlefield.reduce((s, y) => s + (y.p.cost?.[c] ?? 0), 0);
      return spec.best ? Math.max(0, ...spec.colors.map(to)) : spec.colors.reduce((s, c) => s + to(c), 0);
    }
    // "if you control an Urza's Mine and an Urza's Tower": names compared without case, spaces and hyphens
    case 'ifNamed': {
      const key = s => s.toLowerCase().replace(/[\s-]/g, '');
      return spec.names.every(n => g.battlefield.some(y => key(y.p.name) === key(n))) ? spec.then : spec.else;
    }
    // (excludeSubject: "for each angel you already control", not counting the one entering; half: "half ..., rounded down")
    case 'basicLandTypes': {
      const types = new Set(g.battlefield.filter(y => y.p.types.includes('Land')).flatMap(y => y.p.subtypes ?? []));
      return ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'].filter(k => types.has(k)).length;
    }
    // (opponents: the other players' permanents, at a table; all: ours and theirs, "on the battlefield")
    case 'permanents': {
      // (basic: a land named as a basic land; attacking: in this combat, or before it the creatures that would attack)
      const extra = y => (!spec.on.basic || BASIC.test(y.p.name)) && (!spec.on.attacking || attackingNow(g).includes(y));
      // (best: one opponent's, the one with the most)
      const per = (g.table?.others(g) ?? []).map(o => o.battlefield.filter(y => matchesEvent(spec.on, y.p, { x: y }) && (!spec.on.basic || BASIC.test(y.p.name))).length);
      const theirs = () => (spec.best ? Math.max(0, ...per) : per.reduce((s, n) => s + n, 0));
      if (spec.opponents) return theirs();
      const n = (spec.all ? theirs() : 0) + g.battlefield.filter(y => matchesEvent(spec.on, y.p, { x: y, src: ctx.src }) && extra(y) && (!spec.withCounter || (y.counters?.[spec.withCounter] ?? 0) > 0)
        && !(spec.excludeSubject && y === ctx.subject)).length;
      // ("for each token you control": the Treasures and Clues we only count are tokens too)
      if (spec.on.token && !spec.on.types && !spec.on.subtypes) return n + (g.treasures ?? 0) + (g.tappedTreasures ?? 0) + (g.clues ?? 0);
      return spec.half ? Math.floor(n / 2) : n;
    }
    default: return 1;
  }
}
