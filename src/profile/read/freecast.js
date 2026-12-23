// Free casts: "... without paying its mana cost" (rule 118.9: an alternative cost; X is 0, additional costs are still
// paid, and the spell counts as cast). What the text says is read in parts - where the cards come from, which of them may
// be cast, under which limit, and where the ones that aren't cast go - into one effect (src/engine/freecast.js):
//   { do: 'freeCast', from: 'hand' | 'library' | 'graveyard' | 'command', casts: 1 | n | 'all', on, mv, sharesType, play,
//     look | until, rest, restHand, exileAfter }     what: a subject filter (events.js); mv: a limit (readLimit below)
//   { do: 'copyCast', from: 'graveyard' | 'any' | 'opponent' | 'each' | 'linked', what, mv, copies, random, atLeast, link }
//   { do: 'freeSpells' } (static): a permission to cast spells for free, the engine offers those casts itself
//   { do: 'playLinked', free, condition }: the card exiled with the permanent
// A part that can't be read (a limit, a condition, what happens to the rest) leaves the whole text unread: a dropped limit
// would cast spells the card doesn't allow.
//
// Several sentences make one effect, so this reads the whole text of an ability first (auto.js parseMulti) and puts a mark
// in the place of what it read; the sentence reader turns the mark into the effect (markedEffects), in the order of the text.
import { num } from './shared.js';
import { parseSubject } from '../events.js';
import { parseCondition } from '../conditions.js';
import { countSpec } from '../amounts.js';

const MARK = /^(?:(?:then|and) )?«free (\S+)»$/;
const mark = e => `«free ${encodeURIComponent(JSON.stringify(e))}»`;
export function markedEffects(sentence) {
  const m = sentence.match(MARK);
  return m ? [JSON.parse(decodeURIComponent(m[1]))].flat() : null;
}

const DAMAGE_WHENS = ['combatDamage', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'youCombatDamageEach'];
const FREE = ' without paying (?:its|their) mana costs?';
const MADE = 'the free cast was made', NOT_MADE = "the free cast wasn't made";     // (conditions.js)

// which spells: "a spell", "an instant or sorcery spell", "any number of creature spells", "up to two spells" →
// { casts, on } (on null: any spell), or null. plural: "dragon spells" without a number (a permission, or all of them)
function readSpells(text) {
  const t = text.trim().replace(/ and\/or /g, ' or ');
  const m = t.match(/^(?:(an?|up to one|any number of|up to (?:two|three|four|five)) )?(?:(.+?) )?spells?$/);
  if (!m || (!m[1] && !/spells$/.test(t))) return null;
  const casts = !m[1] || m[1] === 'any number of' ? 'all' : /^up to (?!one)/.test(m[1]) ? num(m[1].slice(6)) : 1;
  const on = readKind(m[2]);
  return on === undefined ? null : { casts, ...(on ? { what: on } : {}), plural: !m[1] };
}
// the kind of card or spell → a subject filter, null for any, undefined when it can't be read
function readKind(kind) {
  if (!kind) return null;
  if (kind === 'permanent') return { not: ['instant', 'sorcery', 'land'] };
  const on = parseSubject(kind.replace(/ and /g, ' or '));
  if (!on) return undefined;
  // only what a card itself is; "a wizard or noncreature spell" is either, which one filter can't say
  const allowed = ['types', 'allTypes', 'subtypes', 'notSubtypes', 'not', 'colors', 'multicolored', 'colorless', 'legendary', 'historic', 'minPower', 'maxPower', 'nonbasic'];
  if (Object.keys(on).some(k => !allowed.includes(k))) return undefined;
  if (/ or |, /.test(kind) && !/^(?:non\w+, )+non\w+$/.test(kind) && (on.not || on.notSubtypes || (on.types && on.subtypes))) return undefined;
  return Object.keys(on).length ? on : undefined;
}

// an amount in a limit: a number, 'X' (as paid), or a count
function readAmount(text, ctx) {
  const t = text.trim();
  if (t === 'x') return ctx.whereX ?? (ctx.hasX ? 'X' : null);
  if (num(t)) return num(t);
  if (/^(?:that damage|the damage dealt|the amount of damage dealt|that much damage)$/.test(t)) return DAMAGE_WHENS.includes(ctx.when) ? { count: 'eventAmount' } : null;
  if (/^that spell's mana value$/.test(t)) return ctx.when === 'youCast' ? { count: 'mv', of: 'subject' } : null;
  // (words for something this reader doesn't know as the event's object: "that creature's power", "that card's mana value")
  if (/\b(?:that|those|its|it|other|exiled|sacrificed|chosen)\b/.test(t)) return null;
  if (/^the greatest power among attacking creatures(?: you control)?$/.test(t)) return { count: 'greatestAttackingPower' };
  return countSpec(t);
}
// "mana value 3 or less", "mana value less than or equal to <amount>", "lesser mana value", "mana value equal to <amount>" →
// { max, below } | { min } | { exact } | { odd }, or null
function readLimit(text, ctx) {
  const t = text.trim().replace(/^an? /, '').replace(/\bequal to or less than\b/, 'less than or equal to');
  let m;
  const of = (key, amount, more = {}) => { const a = readAmount(amount, ctx); return a === null || a === undefined ? null : { [key]: a, ...more }; };
  if ((m = t.match(/^mana value (\w+) or (less|greater)$/))) return of(m[2] === 'less' ? 'max' : 'min', m[1]);
  if ((m = t.match(/^mana value less than or equal to (.+)$/))) return of('max', m[1]);
  if ((m = t.match(/^mana value less than (.+)$/))) return of('max', m[1], { below: true });
  if ((m = t.match(/^mana value (?:equal to )?(.+)$/)) && !/ or /.test(m[1])) return of('exact', m[1]);
  if (/^(?:equal or )?lesser mana value$/.test(t)) return ctx.when === 'youCast' ? { max: { count: 'mv', of: 'subject' }, ...(/^equal/.test(t) ? {} : { below: true }) } : null;
  return null;
}
// a condition about the card that may be cast: "if it's a nonland card", "if its mana value is odd", "if that spell's mana
// value is 8 or less", "if it's an instant or sorcery spell with mana value 2 or less" → { on, mv, sharesType }, or null
function readCardCondition(text, ctx) {
  const t = text.trim().replace(/^if /, '');
  let m;
  if ((m = t.match(/^(?:that spell's|the spell's|that card's|its) (mana value) is (.+)$/))) {
    if (m[2] === 'odd') return { mv: { odd: true } };
    const mv = readLimit(`mana value ${m[2]}`, ctx);
    return mv && { mv };
  }
  if ((m = t.match(/^it's an? (?:(.+?) )?(?:card|spell)(?: with (.+?))?( that shares a creature type with a creature you control)?$/))) {
    const on = m[1] === 'nonland' ? null : readKind(m[1]);
    const mv = m[2] ? readLimit(m[2], ctx) : undefined;
    return on === undefined || mv === null ? null : { ...(on ? { what: on } : {}), ...(mv ? { mv } : {}), ...(m[3] ? { sharesType: true } : {}) };
  }
  return null;
}
// two parts that both limit the cast card, together; null when both limit the same thing
const merge = (a, b) => (Object.keys(b).some(k => a[k] !== undefined) ? null : Object.assign(a, b));

// "you may cast <spells> [from among them] [with <limit>] without paying its mana cost [if <condition>]" → what may be
// cast out of the cards looked at or exiled before it: { casts, on, mv, sharesType, play, turn, castIf }, or null
const AMONG = / from among (?:them|(?:those|the)(?: nonland)?(?: exiled| revealed)? cards|(?:the )?(?:nonland )?cards (?:exiled|revealed|looked at) this way)\b/;
const PERMIT = new RegExp(`^(?:(if [^,]+), )?(?:(until end of turn), )?you may (cast|play) (.+?)( this turn)?${FREE}( this turn)?(?: (if .+))?$`);
function readPermit(s, ctx) {
  const m = s.match(PERMIT);
  if (!m) return null;
  const e = { ...(m[3] === 'play' ? { play: true } : {}), ...(m[2] || m[5] || m[6] ? { turn: true } : {}) };
  let what = m[4].replace(AMONG, '');
  const limit = what.match(/^(.+?) with ((?:an? )?(?:equal or )?(?:lesser )?mana value.*)$/);
  if (limit) {
    what = limit[1];
    const mv = readLimit(limit[2], ctx);
    if (!mv) return null;
    e.mv = mv;
  }
  if (/^(?:it|that card|the exiled card|the revealed card)$/.test(what)) e.casts = 1;
  else if (/^(?:those cards|them)$/.test(what)) e.casts = 'all';
  else {
    const spells = AMONG.test(m[4]) ? readSpells(what) : null;
    if (!spells) return null;
    e.casts = spells.casts;
    if (spells.what) e.what = spells.what;
  }
  for (const c of [m[1], m[7]].filter(Boolean)) {
    const card = readCardCondition(c, ctx);
    if (card) { if (!merge(e, card)) return null; continue; }
    const cond = parseCondition(c);
    if (!cond || e.castIf || cond.subjectIs || cond.counters?.of) return null;
    e.castIf = cond;
  }
  return e;
}

// the cards the text starts from, off the top of the library: { verb, look | until }, or null
function readSource(s, ctx) {
  const m = s.match(/^(?:you may )?(exile|reveal|look at) (.+)$/);
  if (!m) return null;
  const what = m[2].replace(/ of it /, ' of your library ');
  const verb = m[1];
  let k;
  if (/^the top card(?: of your library)?$/.test(what)) return { verb, look: 1 };
  if ((k = what.match(/^the top (\w+) cards(?: of your library)?$/))) { const look = readAmount(k[1], ctx); return look ? { verb, look } : null; }
  if (/^that many cards from the top of your library$/.test(what)) return DAMAGE_WHENS.includes(ctx.when) ? { verb, look: { count: 'eventAmount' } } : null;
  if ((k = what.match(/^cards from the top of your library until you (?:exile|reveal) cards with total mana value (\w+) or greater$/))) return num(k[1]) ? { verb, until: { total: num(k[1]) } } : null;
  if ((k = what.match(/^cards from the top of your library until you (?:exile|reveal) an? (.+?) card(?: with (.+))?$/))) {
    const kinds = k[1].replace(/,? nonland$|^nonland,? /, '').trim();
    const on = kinds === 'nonland' ? null : readKind(kinds);
    const mv = k[2] ? readLimit(k[2], ctx) : undefined;
    return on === undefined || mv === null ? null : { verb, until: { ...(on ? { what: on } : {}), ...(mv ? { mv } : {}) } };
  }
  return null;
}

// what happens to the cards that aren't cast
const REST_CARDS = "(?:the rest|the other cards exiled this way|(?:the|all) (?:exiled|revealed) cards (?:that weren't|not) cast this way|all cards (?:exiled|revealed) this way that weren't cast(?: this way)?)";
const REST = new RegExp(`^(?:then )?put ${REST_CARDS} (?:on the bottom of your library(?: in (?:a random|any) order)?|into your (hand|graveyard))$`);
const THE_ONE = new RegExp(`^(?:if you don't(?: cast (?:it|that card|the exiled card|the spell)(?: this way)?)?|otherwise), put (?:it|that card|the exiled card|the revealed card) (?:on the bottom of your library|into your (hand|graveyard))$`);
const EXILE_ONE = /^if you don't(?: (?:cast|play) (?:it|that card)(?: this way)?)?, exile it$/;
const EXILE_INSTEAD = /^if (?:that spell|those spells|a spell cast this way|an instant or sorcery spell cast this way) would be put into (?:your|a) graveyard, exile (?:it|them) instead$/;
// "if you don't [cast it this way], <effect>" / "if you do, <effect>": the effect under the condition that nothing (or
// something) was cast; the sentence reader reads it with that condition
const follow = s => s.replace(/^if you don't(?: cast (?:it|that card|a spell)(?: this way)?)?, /, `if ${NOT_MADE}, `).replace(/^if you (?:do|cast a spell this way), /, `if ${MADE}, `);

// one effect starting at sentence i: { e, used } or null
function readAt(ss, i, ctx) {
  const s = ss[i];
  let m;
  // --- a permission, as long as the permanent is there (static)
  if (ctx.when === 'static' && (m = s.match(new RegExp(`^(once during each of your turns, )?you may cast (.+?)${FREE}$`)))) {
    let what = m[2], from = null;
    what = what.replace(/ from your hand( or the top of your library)?(?= |$)/, (w, top) => { from = top ? ['hand', 'libraryTop'] : ['hand']; return ''; });
    const limit = what.match(/^(.+?) with (mana value .+)$/), mv = limit ? readLimit(limit[2], ctx) : undefined;
    const spells = readSpells(limit ? limit[1] : what);
    if (!spells || mv === null || !!m[1] === spells.plural || (m[1] && spells.casts !== 1)) return null;
    return { e: { do: 'freeSpells', ...(from ? { from } : {}), ...(spells.what ? { what: spells.what } : {}), ...(mv ? { mv } : {}), ...(m[1] ? { oncePerTurn: true } : {}) }, used: 1 };
  }
  // --- from the hand: "you may cast a spell with mana value 5 or less from your hand without paying its mana cost"
  if ((m = s.match(new RegExp(`^(?:(if [^,]+), )?you may cast (.+?)( that shares a card type with it)? from your hand(?: with (.+?))?${FREE}$`)))) {
    const limit = m[2].match(/^(.+?) with (.+)$/);
    if (m[3] && ctx.when !== 'youCast') return null;        // ("it": the spell that was cast)
    const text = m[4] ?? limit?.[2], mv = text ? readLimit(text, ctx) : undefined;
    const spells = readSpells(limit ? limit[1] : m[2]);
    const condition = m[1] ? parseCondition(m[1]) : undefined;
    if (!spells || spells.plural || mv === null || (limit && m[4]) || condition === null || condition?.subjectIs) return null;
    return { e: { do: 'freeCast', from: 'hand', casts: spells.casts, ...(spells.what ? { what: spells.what } : {}), ...(mv ? { mv } : {}), ...(m[3] ? { sharesCardType: true } : {}), ...(condition ? { condition } : {}) }, used: 1 };
  }
  // --- your commander from the command zone (the tax is an additional cost: still paid)
  if (new RegExp(`^you may cast your commander from the command zone${FREE}$`).test(s)) return { e: { do: 'freeCast', from: 'command', casts: 1 }, used: 1 };
  // --- one card from your graveyard: "you may cast target instant card from your graveyard without paying its mana cost"
  if ((m = s.match(new RegExp(`^(?:(if [^,]+), )?you may (?:cast|play) (?:(?:up to one )?target|an?) (.+?) (card|spell)(?: with (.+?))? from your graveyard(?: with (.+?))?${FREE}$`)))) {
    const on = m[2] === 'nonland' ? null : readKind(m[2]), text = m[4] ?? m[5], mv = text ? readLimit(text, ctx) : undefined;
    const condition = m[1] ? parseCondition(m[1]) : undefined;
    if (on === undefined || mv === null || (m[4] && m[5]) || condition === null || condition?.subjectIs) return null;
    const after = EXILE_INSTEAD.test(ss[i + 1] ?? '');
    return { e: { do: 'freeCast', from: 'graveyard', casts: 1, ...(on ? { what: on } : {}), ...(mv ? { mv } : {}), ...(after ? { exileAfter: true } : {}), ...(condition ? { condition } : {}) }, used: after ? 2 : 1 };
  }
  // ("up to two instant and/or sorcery spells with total mana value 6 or less from your graveyard and/or hand")
  if ((m = s.match(new RegExp(`^you may cast (.+?) with total mana value (\\w+) or less from your (graveyard and\\/or hand|hand|graveyard)${FREE}$`)))) {
    const spells = readSpells(m[1]), total = readAmount(m[2], ctx), after = EXILE_INSTEAD.test(ss[i + 1] ?? '');
    if (!spells || spells.plural || !total) return null;
    return { e: { do: 'freeCast', from: m[3].split(' and/or '), casts: spells.casts, ...(spells.what ? { what: spells.what } : {}), mv: { total }, ...(after ? { exileAfter: true } : {}) }, used: after ? 2 : 1 };
  }
  // --- the card this ability just had you discard
  if ((m = s.match(new RegExp(`^(?:(if [^,]+), )?you may cast the discarded card${FREE}$`))) && /\bdiscard a card$/.test(ss[i - 1] ?? '')) {
    const condition = m[1] ? parseCondition(m[1]) : undefined;
    return condition === null ? null : { e: { do: 'freeCast', from: 'discarded', casts: 1, ...(condition ? { condition } : {}) }, used: 1 };
  }
  // --- "you may sacrifice it. if you do, you may cast the exiled card": the card exiled with ~, ~ itself the price
  if (ctx.linked && s === 'you may sacrifice it' && new RegExp(`^if you do, you may cast the exiled card${FREE}$`).test(ss[i + 1] ?? '')) return { e: { do: 'playLinked', free: true, sacrificeSelf: true }, used: 2 };
  // --- the card exiled with the permanent (hideaway), with a condition after it: "... if you attacked with three or more
  // creatures this turn" (without one, or with it in front: the sentence reader)
  if (ctx.linked && (m = s.match(new RegExp(`^you may (?:play|cast) the exiled card${FREE} (if .+)$`)))) {
    const condition = parseCondition(m[1]);
    return condition && !condition.subjectIs ? { e: { do: 'playLinked', free: true, condition }, used: 1 } : null;
  }
  return readCopy(ss, i, ctx) ?? readLibrary(ss, i, ctx);
}

// from the top of the library: source, permission, rest
function readLibrary(ss, i, ctx) {
  const start = i;
  let shuffled = false;
  if (/^shuffle your library$/.test(ss[i])) { shuffled = true; i++; }
  const src = readSource((ss[i] ?? '').replace(/^then /, ''), ctx);
  if (!src || (!shuffled && /^(?:exile|reveal|look at) the top (?:\w+ )?cards?$/.test(ss[i]))) return null;
  i++;
  const e = { do: 'freeCast', from: 'library', ...(src.look ? { look: src.look } : { until: src.until }) };
  // "exile that card and put the rest on the bottom of your library in a random order"
  if (src.until && /^exile that card and put the rest on the bottom of your library(?: in a random order)?$/.test(ss[i] ?? '')) { e.rest = 'bottom'; i++; }
  // "you may exile a nonland card from among them. put the rest on the bottom of your library in a random order": picked to
  // be cast, so only a card that will be
  const pick = src.verb !== 'exile' && (ss[i] ?? '').match(/^you may exile an? (.+?) card(?: with (mana value .+?))? from among them$/);
  if (pick && REST.test(ss[i + 1] ?? '')) {
    const on = pick[1] === 'nonland' ? null : readKind(pick[1]), mv = pick[2] ? readLimit(pick[2], ctx) : undefined;
    if (on === undefined || mv === null) return null;
    Object.assign(e, { ...(on ? { what: on } : {}), ...(mv ? { mv } : {}), rest: ss[i + 1].match(REST)[1] ?? 'bottom' });
    i += 2;
  }
  const permit = readPermit(ss[i] ?? '', ctx);
  if (!permit || !merge(e, permit)) return null;
  i++;
  if (e.turn) {
    // "until end of turn, you may play that card": an impulse draw whose cards cost nothing
    if (e.until || e.mv || e.castIf || e.sharesType || e.rest || src.verb !== 'exile' || (e.casts === 1 && e.look !== 1)) return null;
    return { e: { do: 'impulse', n: e.look, until: 'thisTurn', free: true, ...(e.what ? { what: e.what } : {}), ...(e.play ? {} : { castOnly: true }) }, used: i - start };
  }
  for (; i < ss.length; i++) {
    const t = ss[i];
    let m;
    if ((m = t.match(REST)) && !e.rest) e.rest = m[1] ?? 'bottom';
    else if ((m = t.match(THE_ONE)) && !e.rest) e.rest = m[1] ?? 'bottom';
    else if (!e.rest && EXILE_ONE.test(t)) e.rest = 'exile';
    else if (!e.rest && (m = t.match(/^(?:then )?put the exiled (.+?) cards that weren't cast this way into your hand and the rest on the bottom of your library(?: in a random order)?$/)) && readKind(m[1])) Object.assign(e, { rest: 'bottom', restHand: readKind(m[1]) });
    else break;
  }
  e.rest ??= src.verb === 'exile' ? 'exile' : 'top';
  return { e, used: i - start };
}

// a copy of a card is cast, the card itself stays in exile: "exile target instant or sorcery card from your graveyard. copy
// it. you may cast the copy without paying its mana cost"
const COPY_CARD = /^(?:then )?(?:copy (?:it|that card|the exiled card)|copy each card (exiled with ~)|for each card exiled this way, copy it)(?: (two|three|twice) ?(?:times)?)?$/;
const CAST_COPY = new RegExp(`^(?:(?:then|and) )?you may cast (?:the (?:copy|copies)|(any number of) the copies)${FREE}$`);
function readCopy(ss, i, ctx) {
  const start = i, s = ss[i];
  const e = { do: 'copyCast' };
  let m;
  // the card exiled with the permanent before (imprint): "you may copy the exiled card. if you do, you may cast the copy"
  if (ctx.linked && /^(?:you may )?copy the exiled card$/.test(s)) {
    if (!CAST_COPY.test((ss[i + 1] ?? '').replace(/^if you do, /, ''))) return null;
    return { e: { ...e, from: 'linked' }, used: 2 };
  }
  // "for each graveyard with an instant or sorcery card in it, exile target instant or sorcery card from that graveyard. if
  // two or more cards are exiled this way, choose one of them at random and copy it"
  if ((m = s.match(/^for each graveyard with an? (.+?) card in it, exile target \1 card from that graveyard$/))) {
    const on = readKind(m[1]), k = (ss[i + 1] ?? '').match(/^if (two|three) or more cards are exiled this way, choose one of them at random and copy it$/);
    if (!on || !k || !CAST_COPY.test(ss[i + 2] ?? '')) return null;
    return { e: { ...e, from: 'each', what: on, atLeast: num(k[1]) }, used: 3 };
  }
  // "choose a player at random. that player exiles an instant or sorcery card from their graveyard"
  if (s === 'choose a player at random' && (m = (ss[i + 1] ?? '').match(/^that player exiles an? (.+?) card from their graveyard$/))) { Object.assign(e, { from: 'randomPlayer' }); i++; }
  else if ((m = s.match(/^exile (?:(?:up to one )?target|an?) (?:card that's an? )?(.+?)(?: card)?(?: with (mana value .+?))?( at random)? from (your graveyard|a graveyard|an opponent's graveyard)( at random| chosen at random)?( and copy it)?$/))) {
    Object.assign(e, { from: { 'your graveyard': 'graveyard', 'a graveyard': 'any', "an opponent's graveyard": 'opponent' }[m[4]], ...(m[3] || m[5] ? { random: true } : {}) });
  } else return null;
  const on = /^(?:nonland|card)$/.test(m[1]) ? null : readKind(m[1]), mv = e.from !== 'randomPlayer' && m[2] ? readLimit(m[2], ctx) : undefined;
  if (on === undefined || mv === null) return null;
  if (on) e.what = on;
  if (mv) e.mv = mv;
  const copied = e.from !== 'randomPlayer' && m[6];
  i++;
  if (!copied) {
    const c = (ss[i] ?? '').match(COPY_CARD);
    if (!c) return null;
    if (c[1]) e.link = true;           // (every card it exiled so far is copied)
    if (c[2]) e.copies = c[2] === 'twice' ? 2 : num(c[2]);
    i++;
  }
  if (!CAST_COPY.test(ss[i] ?? '')) return null;
  return { e, used: i + 1 - start };
}

// sentences that are about the cards of an effect read before them ("if it's a land card, put it onto the battlefield"):
// read on their own they would be about something else, so then nothing is read
const ABOUT = /\b(?:exiled|revealed|cast|copied) this way\b|\bthe other (?:cards?|spells?)\b|\b(?:among|of) them\b|\bthe (?:rest|others|copy|copies|revealed card|exiled cards?)\b|\bthose (?:cards|spells)\b|\bthat (?:card|spell)\b|^(?:then )?if (?:it|its|it's)\b/;

// "exile target instant or sorcery card from your graveyard. creatures you control get +x/+0 until end of turn, where x is
// that card's mana value. whenever a creature you control deals combat damage to a player this turn, copy the exiled card.
// you may cast the copy without paying its mana cost": the card the whole ability is about (ctx.saved)
const SAVED_COPY = new RegExp(`^exile target (.+?) card from your graveyard\\. creatures you control get \\+x/\\+0 until end of turn, where x is that card's mana value\\. whenever a creature you control deals combat damage to a player this turn, copy the exiled card\\. you may cast the copy${FREE}\\.?$`);
function readSavedCopy(body) {
  const m = body.match(SAVED_COPY), on = m && readKind(m[1]);
  return on ? [{ do: 'exileSaved', what: on }, { do: 'pump', power: 1, per: { count: 'mv', of: 'saved' }, who: 'all', filter: { type: 'creature' } },
    { do: 'turnTrigger', trigger: { when: 'youCombatDamageEach', on: { types: ['creature'] }, effects: [{ do: 'copyCast', from: 'saved' }] } }] : null;
}

// the free casts in the text of one ability, each replaced by its mark. ctx: { when, hasX, linked } (the moment; whether the
// cost paid for it has {X}; whether an earlier ability exiles a card with the permanent, "the exiled card"); text that isn't read stays as it is.
export function markFreeCasts(body, ctx = {}) {
  if (!/without paying/.test(body) || body.includes('"')) return body;
  const saved = ctx.when === 'resolve' && readSavedCopy(body);
  if (saved) return `${mark(saved)}.`;
  const where = body.match(/, where x is ([^.]+?)(?=\. |\.?$)/);
  const whereX = where ? (/^that spell's mana value$/.test(where[1]) ? readAmount(where[1], ctx) : countSpec(where[1])) : null;
  const c = { ...ctx, whereX, hasX: ctx.hasX && !where };
  const text = (whereX ? body.replace(where[0], '') : body)
    .replace(/(?:,? then |, and |\. then )(?=(?:if [^,]+, )?you may (?:cast|play) |(?:exile|reveal|look at) )/g, '. ').replace(/(?<=\w) and (?=you may cast )/g, '. ')
    .replace(/(?<=from (?:a|your) graveyard),? (?:and|then) copy it(?=\.|$)/g, ' and copy it').replace(/\. copy it, then you may cast/g, '. copy it. you may cast');
  const ss = text.split(/\.\s+|\.$/).map(s => s.trim()).filter(Boolean);
  const out = [];
  let read = false;
  for (let i = 0; i < ss.length;) {
    const r = readAt(ss, i, c);
    if (!r) { out.push(ss[i]); i++; continue; }
    read = true;
    out.push(mark(r.e));
    i += r.used;
    if (i < ss.length && ['freeCast', 'copyCast'].includes(r.e.do)) ss[i] = follow(ss[i]);
    if (i < ss.length && ABOUT.test(ss[i])) return body;
  }
  // ("where x is ..." taken out: it has to be what was read that used it)
  if (!read || (whereX && /\bx\b/.test(out.filter(s => !MARK.test(s)).join(' ')))) return body;
  return `${out.join('. ')}.`;
}
