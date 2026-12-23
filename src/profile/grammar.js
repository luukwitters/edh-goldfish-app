// A small grammar for effect sentences.
//
// The pattern parser in auto.js reads a sentence by matching known phrases; whatever is left is "not modeled". This module
// reads a sentence as clauses with a structure instead:
//
//   [then] [if <condition>,] [you may] [subject] <verb> <object> [from <zone>] [to <zone>] [modifiers]
//
// and resolves references ("it", "that card", "them", "the rest") to the object of an earlier clause, also across the
// sentences of one ability. Each clause is first given to the pattern parser (so every known phrase keeps working);
// only clauses it can't read completely are parsed here. A sentence counts as understood only when every clause is.
import { parseCondition } from './conditions.js';
import { SUBJECT_WHENS } from './read/shared.js';
import { subtypeOf } from './subtypes.js';
import { parseCost } from './cost.js';
import { countIn, thatManyMoved, countSpec } from './amounts.js';

const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, twenty: 20 };
const num = w => NUM[w] ?? (/^\d+$/.test(w) ? +w : w === 'x' ? 'X' : null);
const TYPES = ['artifact', 'creature', 'enchantment', 'land', 'planeswalker', 'instant', 'sorcery', 'battle', 'kindred'];
const COLORS = ['white', 'blue', 'black', 'red', 'green', 'colorless', 'multicolored', 'monocolored'];
// verbs that start a new clause after ", " or " and "
const VERBS = 'draw|discard|mill|return|put|exile|destroy|sacrifice|untap|tap|shuffle|reveal|look|search|create|scry|surveil|counter|gain|lose|' +
  'cast|play|choose|copy|deal|deals|add|investigate|proliferate|transform|attach|fight|goad|populate|explore|connive|amass|regenerate';
const CLAUSE_SPLIT = new RegExp(`(,? then |, and then |, (?=(?:you may |you |then )?(?:${VERBS})\\b)| and (?=(?:you may |you )?(?:${VERBS})\\b)| and (?=the rest\\b|all other\\b|the other\\b|all cards revealed\\b|up to \\w+ [a-z ]+? cards? from among\\b))`);

// ---------- objects ----------
// "target creature card with mana value 3 or less from your graveyard", "it", "the rest", "~", "two cards", "each land you control"
export function parseObject(text) {
  let t = ` ${text.trim().replace(/\s+/g, ' ')} `;
  const o = { n: 1, filter: {} };
  const take = (re, fn) => { let hit = false; t = t.replace(re, (...m) => { hit = true; fn?.(m); return ' '; }); return hit; };
  if (/^ (?:it|them|that card|those cards|that creature|those creatures|that permanent|those permanents|that land|those lands|that token|those tokens|the card|the cards|that spell|the exiled cards?|the revealed cards?|the chosen cards?|the milled cards?|the discarded cards?) $/.test(t)) {
    return { ref: true, n: /them|those|cards\b/.test(t) ? 'all' : 1, filter: {} };
  }
  if (/^ (?:the rest|the other|the other one|all other cards(?: revealed this way)?|the rest of (?:the revealed cards|those cards|the cards|them)|all cards revealed this way that weren't put onto the battlefield) $/.test(t)) return { ref: true, rest: true, n: 'all', filter: {} };
  // a pick from the cards a look saw: "one of them", "two of those cards", "up to two of them", "one" (with the look before it)
  let pm = t.match(/^ (up to |any number of )?(\w+)?(?: of (?:them|those cards|the revealed cards|the chosen cards))? $/);
  if (pm && (pm[2] && num(pm[2]) !== null || pm[1] === 'any number of ') && / of | one | two | three /.test(t)) {
    const n = pm[1] === 'any number of ' ? 'all' : num(pm[2]);
    return { pick: true, fromAmong: / of /.test(t), n, ...(pm[1] ? { upTo: true } : {}), filter: {} };
  }
  if (/^ (?:one|that|the chosen) pile $/.test(t)) return { pile: true, n: 1, filter: {} };
  if (/^ ~ $/.test(t)) return { self: true, n: 1, filter: {} };
  // the top cards of the library
  let m = t.match(/^ the top (?:(\w+) )?cards? of (?:your|their) library $/);
  if (m) return { top: true, n: m[1] ? num(m[1]) : 1, filter: {} };
  take(/^ (?:those|these|that) /, () => { o.ref = true; o.n = 'all'; });
  take(/^ up to (\w+) /, mm => { o.n = num(mm[1]); o.upTo = true; });
  take(/^ (?:another |up to one )?target /, () => { o.target = true; });
  take(/^ (?:each|all(?: the)?|the(?= cards in your hand )) /, () => { o.n = 'all'; });      // ("the cards in your hand": all of them)
  take(/^ any number of /, () => { o.n = 'all'; o.upTo = true; });
  take(/^ (a|an|one|two|three|four|five|six|seven|x) /, mm => { o.n = num(mm[1]); });
  take(/^ (?:other )?target /, () => { o.target = true; });
  take(/^ another /, () => { o.filter.another = true; });
  take(/\bother\b/, () => { o.filter.another = true; });
  // "with mana value equal to the number of charge counters on ~": a count, worked out when the effect resolves (one the
  // count reader doesn't read stays in the text: no object)
  const mvEq = t.match(/ with mana value equal to (.+?)(?= from | in | onto | $)/);
  if (mvEq && countSpec(mvEq[1])) take(/ with mana value equal to (.+?)(?= from | in | onto | $)/, () => { o.filter.minMv = o.filter.maxMv = countSpec(mvEq[1]); });
  take(/ with mana value (\w+) or less /, mm => { o.filter.maxMv = num(mm[1]); });
  take(/ with mana value (\w+) or greater /, mm => { o.filter.minMv = num(mm[1]); });
  take(/ with power (\w+) or less /, mm => { o.filter.maxPower = num(mm[1]); });
  take(/ with power (\w+) or greater /, mm => { o.filter.minPower = num(mm[1]); });
  take(/ of the chosen (?:creature )?type /, () => { o.filter.chosenType = true; });
  take(/ of the chosen color /, () => { o.filter.chosenColor = true; });
  take(/ you control /, () => { o.controller = 'you'; });
  take(/ you own /, () => { o.controller = 'you'; });
  take(/ (?:an opponent|target opponent|your opponents|each opponent|that player) controls? | you don't control /, () => { o.controller = 'opponent'; });
  take(/ (?:from|in) your (graveyard|hand|library) /, mm => { o.zone = mm[1]; });
  take(/ (?:(?:from|in) (?:a|any|a single) graveyard|from graveyards) /, () => { o.zone = 'graveyard'; o.anyGraveyard = true; });
  take(/ from among (?:them|those cards|the revealed cards|the milled cards|cards exiled this way|(?:the )?cards (?:milled|revealed) this way) /, () => { o.fromAmong = true; });
  take(/ (?:revealed|exiled|milled) this way /, () => { o.thisWay = true; });
  take(/ (tapped|untapped) /, mm => { o.filter[mm[1]] = true; });
  take(/\bnon-?legendary\b/, () => { o.filter.nonlegendary = true; });
  take(/\blegendary\b/, () => { o.filter.legendary = true; });
  take(/\bhistoric\b/, () => { o.filter.historic = true; o.card = true; });
  take(/\bnon-?token\b/, () => { o.filter.nontoken = true; });
  take(/\bnon-?(land|creature|artifact|enchantment)\b/g, mm => { (o.filter.nonTypes ??= []).push(mm[1]); });
  take(/\bnon-([a-z]+)\b/, mm => { o.filter.not = mm[1]; });
  take(/\bbasic\b/, () => { o.filter.basic = true; });
  for (const c of COLORS) take(new RegExp(`\\b${c}\\b`), () => { (o.filter.colors ??= []).push(c); });
  const types = [];
  for (const ty of TYPES) take(new RegExp(`\\b${ty}s?\\b`, 'g'), () => { if (!types.includes(ty)) types.push(ty); });
  take(/\b(?:permanents?)\b/g, () => { o.permanent = true; });
  take(/\b(?:cards?)\b/g, () => { o.card = true; });
  take(/\b(?:spells?)\b/g, () => { o.spell = true; });
  take(/\btokens?\b/, () => { o.filter.token = true; });
  take(/,|\band\/or\b|\bor\b|\band\b/g);
  take(/(?<=\s)an?(?=\s)/g);       // the articles inside a list ("an angel card, a demon card, and/or a dragon card")
  const left = t.trim().split(/\s+/).filter(Boolean);
  // the words left are subtypes ("zombie card", "elf or warrior"); a word that is no real subtype is not understood
  if (left.length) {
    const subs = left.map(w => subtypeOf(w));
    if (subs.some(x => !x)) return null;
    o.filter.subtypes = subs.map(w => w[0].toUpperCase() + w.slice(1));
  }
  if (types.length) o.filter.type = types.join(' or ');
  else if (o.permanent) o.filter.type = 'permanent';
  if (!types.length && !o.permanent && !o.card && !o.spell && !o.filter.subtypes && !o.filter.token) return null;
  return o;
}

// ---------- zones ----------
const TO = [
  [/ (?:to|into) (?:your|its owner's|their owner's|their owners'|their) hands? /, 'hand'],
  [/ (?:onto|to) the battlefield(?: under (?:your|its owner's|their owners') control)? /, 'battlefield'],
  [/ on top of (?:your|its owner's|their) library /, 'libraryTop'],
  [/ on the bottom of (?:your|its owner's|their) library(?: in (?:any|a random) order)? /, 'libraryBottom'],
  [/ on the bottom(?: in (?:any|a random) order)? /, 'libraryBottom'],
  [/ (?:into|in) (?:your|its owner's|their owner's|their) graveyards? /, 'graveyard'],
  [/ into (?:your|its owner's|their) library(?: \w+ from the top)? /, 'library'],
];

// ---------- clauses ----------
// Returns { effects, oos } or null (not understood). ctx.refs carries the objects of earlier clauses.
function parseClause(c, ctx) {
  let t = c.trim().replace(/[.,]$/, '').replace(/^then /, '');
  const res = { effects: [], oos: [] };
  // the free Commander spells: an alternative cost while you control your commander
  if (/^if you control a commander, (?:you may )?cast this spell without paying its mana cost$/.test(t)) { res.effects.push({ do: 'freeIfCommander' }); return res; }
  let condition = null, payCost = null, paid = 0;
  const seen = ctx.refs.seen;
  ctx.refs.ifNot = false; ctx.refs.otherwise = false;
  // the one card a look saw, tested: "if it's a land card, put it onto the battlefield" (the pick takes only such a card);
  // "otherwise, put it into your hand": where it goes when it isn't one
  const itIs = seen?.n === 1 && (t.match(/^if (?:it's|it is|that card is) (an? [^,]+), (.+)$/) ?? t.match(/^if (an? [^,]+?) is revealed this way, (.+)$/));
  if (itIs) { const o = parseObject(itIs[1]); if (!o) return null; ctx.refs.seenIf = o.filter; t = itIs[2]; }
  // ("you may put that card onto the battlefield if it's a permanent card with mana value 3 or less")
  const itIsAfter = seen?.n === 1 && !itIs && t.match(/^(.+?) if (?:it's|it is) (an? [^,]+)$/);
  if (itIsAfter) { const o = parseObject(itIsAfter[2]); if (!o) return null; ctx.refs.seenIf = o.filter; t = itIsAfter[1]; }
  if (seen?.dig && /^otherwise, /.test(t)) { ctx.refs.otherwise = true; t = t.replace(/^otherwise, /, ''); }
  const iff = t.match(/^(?:if|as long as) ([^,]+), (.+)$/);
  if (iff) {
    if (/^you do(?:n't)?$/.test(iff[1])) {
      condition = iff[1] === "you don't" ? { unknown: true } : null;
      if (iff[1] === "you don't") ctx.refs.ifNot = true;
      // "you may pay {2}. If you do, ...": the payment belongs to these effects
      if (iff[1] === 'you do' && ctx.refs.pendingPay) { payCost = ctx.refs.pendingPay; ctx.refs.pendingPay = null; }
    } else { condition = parseCondition(iff[1]); if (!condition) return null; }
    t = iff[2];
  }
  t = t.replace(/^(?:you may |you )/, '').replace(/^(?:then )/, '');
  // "at the beginning of the next end step": a delayed action; "until end of turn": an effect that ends with the turn
  let delay = null, untilEot = false;
  t = t.replace(/,? at the beginning of the next end step$/, () => { delay = 'endStep'; return ''; }).replace(/^at the beginning of the next end step, /, () => { delay = 'endStep'; return ''; });
  t = t.replace(/,? at the beginning of (?:the next turn's|your next) upkeep$/, () => { delay = 'upkeep'; return ''; }).replace(/^at the beginning of (?:the next turn's|your next) upkeep, /, () => { delay = 'upkeep'; return ''; });
  t = t.replace(/^until end of turn, /, () => { untilEot = true; return ''; }).replace(/ until end of turn$/, () => { untilEot = true; return ''; }).replace(/ this turn$/, () => { untilEot = true; return ''; });
  // (the effect object itself, so a later clause can still complete it: "put that card onto the battlefield")
  const add = e => res.effects.push(Object.assign(e, condition ? { condition } : {}, delay ? { delay } : {}, payCost ? (paid++ ? { ifPaid: true } : { payCost }) : {}));
  // (what an out-of-scope clause talks about is remembered: "it" in the next clause is out of scope too)
  const out = scope => { res.oos.push({ scope, text: c.trim() }); ctx.refs.lastObject = { oos: scope }; return res; };
  let m;

  // nothing to simulate
  if (/^(?:then )?shuffle(?: (?:your|their) library)?$/.test(t) || /^reveal (?:it|them|that card|those cards|the card|the cards|those cards)$/.test(t)) return res;
  // piles: an opponent separates the cards a look saw into two piles and chooses one; the pick follows ("put one pile into
  // your hand and the other into your graveyard"): about half of the cards, and not the best ones together
  const PILES = '(?:two piles|a face-down pile and a face-up pile)';
  if ((m = c.trim().replace(/[.,]$/, '').match(new RegExp(`^(?:target opponent|an opponent) looks at the top (\\w+) cards of your library and separates them into ${PILES}$`)))) {
    ctx.refs.seen = { n: num(m[1]), piles: true }; return res;
  }
  if (seen && new RegExp(`^(?:an opponent|target opponent) (?:separates (?:those cards|them) into ${PILES}|chooses one of (?:those|the) piles)$`).test(c.trim().replace(/[.,]$/, ''))) {
    seen.piles = true; return res;
  }
  if (seen?.piles && (m = t.match(/^put (one pile|that pile|the chosen pile|a card from the chosen pile) into your hand$/))) {
    const e = { do: 'dig', look: seen.n, take: /a card/.test(m[1]) ? 1 : 'half', pile: true, filter: {}, rest: 'graveyard' };
    seen.dig = e; add(e); return res;
  }
  // a player moves cards ("each opponent mills two cards", "target player shuffles their graveyard into their library")
  const pm = playerMove(t, ctx);
  if (pm) { pm.forEach(add); return res; }
  // opponents act: out of scope
  if (/^(?:each opponent|target opponent|that player|its controller|its owner|each other player|an opponent)\b/.test(c.trim())) return out('opponents');

  // "you may pay {2}": an optional payment for the effects of the next "if you do"
  if ((m = t.match(/^pay ((?:\{[^}]+\})+)$/)) && /^(?:then )?you may pay/.test(c.trim())) { ctx.refs.pendingPay = parseCost(m[1]); return res; }
  // "you may remove a +1/+1 counter from ~", "... three quest counters from among permanents you control": counters as the payment
  if ((m = t.match(/^remove (an?|one|two|three|four|five) ([a-z+\/0-9-]+) counters? from (~|it|among (?:permanents|creatures) you control)$/)) && /^(?:then )?you may remove/.test(c.trim()) && /^(?:if|when) you do, /.test(ctx.next ?? '') && !(m[3] === 'it' && SUBJECT_WHENS.includes(ctx.when))) {
    ctx.refs.pendingPay = { counters: { kind: m[2], n: num(m[1]), ...(/^among/.test(m[3]) ? { among: m[3].split(' ')[1] } : {}) } }; return res;
  }
  // "exile one of them. you may play the exiled card this turn": the card a dig exiled can be played (an impulse pick)
  const exilePick = seen?.dig && [seen.dig, ...(seen.dig.also ?? [])].find(k => k.to === 'exile');
  if (exilePick && /^(?:(?:until end of turn|this turn), )?(?:play|cast) (?:the exiled card|it|that card)(?: this turn| until end of turn)?$/.test(t)) { exilePick.to = 'impulse'; return res; }
  // "you may play the exiled card without paying its mana cost" (hideaway, imprint)
  if (/^(?:play|cast) (?:the exiled card|the card exiled with ~|it)(?: without paying its mana cost)?$/.test(t) && (/exiled/.test(t) || ctx.refs.lastObject?.linked)) {
    add({ do: 'playLinked', free: /without paying/.test(t) }); return res;
  }
  // restrictions on an activated ability: read with the ability (auto.js handleActivated)
  if (/^activate (?:this ability )?only\b/.test(t)) return res;
  // "as an additional cost to cast this spell, sacrifice a creature or pay 3 life": the first option the engine knows
  if ((m = t.match(/^as an additional cost to cast this spell, (.+)$/))) {
    for (const opt of m[1].split(/,? or /)) {
      const k = ctx.known?.(`as an additional cost to cast this spell, ${opt}`);
      if (k && !k.leftover && k.effects.length) { res.effects.push(...k.effects); return res; }
      if (/^pay \w+ life$/.test(opt)) return out('life');
    }
    return null;
  }
  // abilities and P/T for creatures ("target creature you control gains indestructible until end of turn",
  // "creatures you control get +1/+1", "it has flying and vigilance"): combat, out of scope
  if ((m = t.match(/^(.+?) (?:gains?|gets?|has|have|can't be blocked|can't block)\b(.*)$/))) {
    const subj = m[1];
    const obj = /^(?:it|they|~|that creature|those creatures|each of them)$/.test(subj) ? { ref: true } : parseObject(subj);
    if (obj && (/^ (?:[+-]\w+\/[+-]\w+|flying|trample|haste|menace|lifelink|deathtouch|vigilance|indestructible|hexproof|shroud|reach|first strike|double strike|protection|ward|fear|intimidate|shadow|skulk|infect|wither|can't be blocked|this turn)/.test(` ${m[2].trim()}`) || /can't b/.test(t))) {
      // a pump ("~ gets +1/+0 until end of turn", "creatures you control get +2/+0 until end of turn", "target creature gets +3/+3
      // until end of turn"): more combat damage when it happens before combat
      const pump = m[2].match(/^ \+(\d+|x)\/[+-](?:\d+|x)(.*?) until end of turn$/);
      const ours = obj.filter && !obj.ref && (obj.n === 'all' || obj.controller === 'you') && (!obj.filter.type || obj.filter.type === 'creature');
      const who = /^(?:~|this creature)$/.test(subj) ? 'self' : obj.target ? 'target' : ours ? 'all' : null;
      if (pump && who && pump[1] !== '0') {
        res.effects.push({ do: 'pump', power: pump[1] === 'x' ? 'X' : +pump[1], who, ...(who !== 'self' ? { filter: obj.filter ?? { type: 'creature' } } : {}) });
        if (!/\bhaste\b/.test(pump[2])) return pump[2].trim() ? out('combat') : res;
      }
      if (/\bhaste\b/.test(m[2]) && obj.filter && !obj.target && (obj.n === 'all' || obj.controller === 'you') && (!obj.filter.type || obj.filter.type === 'creature')) {
        res.effects.push({ do: 'grantHaste', filter: obj.filter });       // (trample and the rest stay combat)
        return m[2].replace(/\bhaste\b|\band\b|,|until end of turn/g, '').trim() ? out('combat') : res;
      }
      return out(/indestructible|hexproof|shroud|protection|ward/.test(m[2]) && !/[+-]\d/.test(m[2]) ? 'interaction' : 'combat');
    }
  }
  // power and toughness, creatures that a permanent becomes ("~ becomes a 3/3 elemental creature"), "it's still a land": combat
  if (/^(?:~|it|its|that creature)(?:'s)? (?:base )?power(?: and toughness)? (?:is|are)\b/.test(t)) return out('combat');
  if (/^(?:~|it|target [a-z ]+?|each [a-z ]+?|up to one target [a-z ]+?) becomes? (?:an? )?(?:\d+|x)\/(?:\d+|x)\b/.test(t)) return out('combat');
  if (/^it's still a land$/.test(t)) return res;
  if (/^double the (?:power|toughness|power and toughness) of\b/.test(t)) return out('combat');
  // copies of spells and abilities on the stack (copySpell covers "copy that spell" in a cast trigger)
  if (/^copy target (?:activated or triggered ability|instant or sorcery spell|permanent spell|spell|instant spell|sorcery spell)\b/.test(t)) return out('interaction');
  // "choose two target creature cards in your graveyard": remembered for "the chosen cards"
  if ((m = t.match(/^choose (.+)$/)) && !(seen && / from among /.test(t))) {
    const obj = parseObject(m[1]);
    if (!obj || !obj.zone) return null;
    ctx.refs.lastObject = { filter: obj.filter, zoneNow: obj.zone, n: obj.n };
    return res;
  }
  // "reveal cards from the top of your library until you reveal a creature card" (+ "put that card onto the battlefield")
  if ((m = t.match(/^reveal cards from the top of (?:your library|it) until you reveal (an?|one|two|three|x) (.+?)$/))) {
    const obj = parseObject(`${m[1]} ${m[2]}`);
    if (!obj) return null;
    const e = { do: 'digUntil', n: obj.n, filter: obj.filter, to: 'hand', rest: 'bottom' };
    ctx.refs.revealUntil = e; add(e); ctx.refs.lastObject = null;
    return res;
  }
  // ("look at that many cards from the top of your library": the amount of the event that triggered it)
  if (EVENT_AMOUNT.includes(ctx.when) && /^(?:look at|reveal) that many cards from the top of your library$/.test(t)) { ctx.refs.seen = { n: { count: 'eventAmount' } }; return res; }
  // look at / reveal the top N cards: the cards seen, for "from among them", "one of them", "it", "the rest" in the
  // clauses and sentences after it (ctx.refs.seen; a pick from them makes the dig effect, seen.dig)
  if ((m = t.match(new RegExp(`^(?:look at|reveal) the top (?:(\\w+) )?cards? of your library( and separate them into ${PILES})?(, where x is .+)?$`)))) {
    let n = m[1] ? num(m[1]) : 1;
    if (n === null) return null;
    if (m[3]) { if (n !== 'X') return null; n = countIn(t); if (!n) return null; }
    ctx.refs.seen = { n, ...(m[2] ? { piles: true } : {}) };
    return res;
  }
  // "look at the top three cards of your library, then put them back in any order": nothing changes
  if (seen && !seen.dig && /^put (?:them|those cards) back in any order$/.test(t)) return res;
  // "you may reveal a creature card from among them", "choose a land card from among them": the card chosen, which "it" /
  // "that card" / "the chosen cards" in the next clause put somewhere
  if (seen && (m = t.match(/^(?:reveal|choose) (.+)$/))) {
    const obj = parseObject(m[1]);
    if (obj?.fromAmong && !obj.target) { ctx.refs.chosen = { n: obj.n, filter: obj.filter, upTo: obj.upTo || /\byou may\b/.test(c) }; return res; }
  }

  // impulse: "exile the top N cards of your library" + "you may play them this turn"
  if ((m = t.match(/^exile the top (?:(\w+) )?cards? of your library(?: face down)?$/))) {
    const e = { do: 'impulseExile', n: m[1] ? num(m[1]) : 1 };
    ctx.refs.exiledTop = e; add(e);
    ctx.refs.seen = { n: e.n, from: e, rest: 'exile' };      // (a pick from them makes it a dig)
    return res;
  }
  if ((m = t.match(/^(?:until (?:the )?end of (?:your next )?turn|until the end of your next turn|this turn|until your next end step),? (?:you may )?(?:play|cast) (?:it|them|that card|those cards|cards exiled this way)(?: this turn| until end of turn| until the end of your next turn)?$/))
    || (m = t.match(/^(?:you may )?(?:play|cast) (?:it|them|that card|those cards|cards exiled this way)(?: this turn| until end of turn| until the end of your next turn)$/))) {
    const prev = ctx.refs.exiledTop;
    if (!prev) return null;
    prev.do = 'impulse'; prev.until = /next turn/.test(t) ? 'nextTurn' : undefined;
    if (!prev.until) delete prev.until;
    return res;
  }

  // zone moves: return / put
  // a list of picks: "put one of those cards into your hand, one on top of your library, and one on the bottom of your library"
  if (seen && (m = t.match(/^put (.+?), (?:and )?((?:one|two|three) (?:into|on|onto) .+)$/))) {
    const parts = [m[1], ...m[2].split(/, (?:and )?(?=(?:one|two|three) (?:into|on|onto) )/)];
    for (const part of parts) { const r = parseClause(`put ${part}`, ctx); if (!r) return null; res.effects.push(...r.effects); res.oos.push(...r.oos); }
    return res;
  }
  if ((m = t.match(/^(return|put) (.+)$/))) {
    let rest = ` ${m[2]} `;
    let to = null;
    let at = -1, toRe = null;
    for (const [re, z] of TO) { const i = rest.search(re); if (i > at) { at = i; to = z; toRe = re; } }
    if (toRe) rest = rest.replace(toRe, ' ');
    if (!to) return null;
    const mods = {};
    rest = rest.replace(/ (tapped)(?: and attacking)? /, () => { mods.tapped = true; return ' '; });
    rest = rest.replace(/ with (?:a|an|one|two) ([+-]\d\/[+-]\d|\w+) counters? on (?:it|them) /, (_, k) => { mods.counter = k; return ' '; });
    rest = rest.replace(/ at random /, () => { mods.random = true; return ' '; });
    rest = rest.replace(/ (?:in any order|in a random order) /, ' ');
    const obj = parseObject(rest);
    if (!obj) return null;
    return moveEffect(obj, to, mods, ctx, add, out) ? res : null;
  }
  if ((m = t.match(/^exile (.+)$/))) {
    const obj = parseObject(m[1]);
    if (!obj) return null;
    if (obj.self) { add({ do: 'move', self: true, to: 'exile' }); return res; }
    if (obj.pick && seen) { digPick(ctx, add, obj, 'exile', {}); return res; }
    if (obj.ref) return res;                       // "exile it": a card already being handled
    if (obj.controller === 'you' && !obj.zone && (obj.target || obj.n === 1)) { ctx.refs.pendingBlink = { filter: obj.filter }; return res; }
    // "exile a nonland card from your hand" (imprint): the card is linked to the source ("the exiled card")
    if (obj.zone === 'hand' && !obj.target) { add({ do: 'exileLinked', from: 'hand', filter: obj.filter }); ctx.refs.lastObject = { linked: true }; return res; }
    // "exile target creature, then return it to the battlefield": a blink of our own best one (removal is not simulated anyway)
    if (obj.target && !obj.zone && obj.controller !== 'opponent') { ctx.refs.pendingBlink = { filter: obj.filter }; return res; }
    if (obj.anyGraveyard || obj.controller === 'opponent' || obj.target) return out('interaction');
    return null;
  }
  // (a mana value that is a count - "with mana value equal to the number of charge counters on ~" - the removal reader
  // reads, src/profile/interaction.js)
  if ((m = t.match(/^destroy (.+)$/)) && parseObject(m[1].replace(/ with mana value equal to .+$/, ''))) return out('interaction');
  if ((m = t.match(/^(?:tap|untap) (.+)$/))) {
    const obj = parseObject(m[1]);
    if (!obj) return null;
    if (/^untap/.test(t) && obj.ref && ctx.refs.last?.do === 'fetchBasic') { ctx.refs.last.tapped = false; return res; }
    if (/^untap/.test(t) && obj.self) { add({ do: 'untapSelf' }); return res; }
    if (/^untap/.test(t) && obj.filter.type === 'land') { add({ do: 'untapLands', n: obj.n === 'all' ? 99 : num(obj.n) ?? 1 }); return res; }
    return out(obj.controller === 'you' || obj.self || obj.ref ? 'other' : 'interaction');
  }
  if ((m = t.match(/^discard (\w+) cards?(?: at random)?$/))) { add({ do: 'discard', n: num(m[1]) }); return res; }
  if ((m = t.match(/^shuffle (.+?) into (?:its owner's|your|their) library$/))) {
    const obj = parseObject(m[1]);
    if (!obj) return null;
    if (obj.self) { add({ do: 'move', self: true, to: 'library' }); return res; }
    return obj.target && obj.controller !== 'you' ? out('interaction') : res;
  }
  // what is left after the condition and the timing may be a phrase the patterns know ("draw a card")
  if (t !== c.trim().replace(/[.,]$/, '') && ctx.known) {
    const k = ctx.known(t);
    if (k && !k.leftover && (k.effects.length || k.outOfScope.length)) { k.effects.forEach(add); res.oos.push(...k.outOfScope); return res; }
  }
  return null;
}

// ---------- players as subjects ----------
// "<player> <moves cards>": a zone move by a player (rule 400.7), the effect kinds of the engine's move executor with `who`
// (src/engine/effects.js move). The player: each player, each opponent, target opponent, target player, the player of
// the event ("that player", "defending player"); "they" / "that player" after an earlier player
// subject of the ability is that player again (ctx.refs.player). A clause with no subject of its own after one that had
// one ("each opponent discards a card, then mills a card") keeps it. Not an object's controller or owner ("its
// controller", "that creature's controller"): after removal that is what the removed object's controller gets (the gift,
// read with the removal), and in a trigger the object's player the engine doesn't know.
const PLAYERS = [
  [/^each player /, 'each'],
  [/^(?:each opponent|each other player|each of your opponents) /, 'opponents'],
  [/^(?:target opponent|an opponent|up to one target opponent) /, 'opponent'],
  [/^target player /, 'target'],
  [/^defending player /, 'defender'],
  [/^(?:that player|they|enchanted player) /, 'that'],
];
export const PLAYER_MOVE = /\b(?:each player|each opponent|each other player|target player|target opponent|an opponent|that player|defending player|enchanted player) (?:may )?(?:mills?|discards?|draws?|shuffles?|exiles?|puts?|lo(?:se|ses) \w+ life|gains? \w+ life)\b/;
const AMOUNT_WHEN = ['youGainLife', 'countersPut', 'combatDamage', 'dealtDamage', 'opponentLosesLife', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'youCombatDamageEach'];
// (third person: "draw a card" is you; after "<player> may ... and": the base form is that player's too, PLAYER_MAY)
export const MOVE_VERBS = /^(?:mills|discards|draws|shuffles|exiles|puts|loses|gains) /;
export const PLAYER_MAY = /^(?:mill|discard|draw|lose|gain) /;
const THIRD = { mill: 'mills', discard: 'discards', draw: 'draws', lose: 'loses', gain: 'gains' };
// life with a player (rule 119.3): ours is loseLife / gainLife; another player's loss is the engine's drain with that
// player, their gain gainLife with who
const LOSS_WHO = { opponents: 'each', opponent: 'one', target: 'one', that: 'that', defender: 'defender' };
function playerMove(t, ctx) {
  // ("you may have target player mill two cards": the player acts)
  let who = null, rest = `${t.replace(/^have (?=(?:each|target|that|an?) )/, '')} `;
  for (const [re, w] of PLAYERS) if (re.test(rest)) { who = w; rest = rest.replace(re, ''); break; }
  // a clause with no subject of its own: the player of the clause before ("each player discards their hand, then draws
  // seven cards"; "each player may discard their hand and draw seven cards")
  if (!who && ctx.refs.player && ctx.refs.playerMay && PLAYER_MAY.test(rest)) rest = rest.replace(PLAYER_MAY, v => `${THIRD[v.trim()]} `);
  if (!who) { if (!ctx.refs.player || !MOVE_VERBS.test(rest)) return null; who = ctx.refs.player; }
  else { if (who === 'that' && ctx.refs.player && /^(?:they|that player) /.test(`${t} `)) who = ctx.refs.player; ctx.refs.playerMay = /^may /.test(rest); }
  rest = rest.trim().replace(/^may /, '').replace(PLAYER_MAY, v => `${THIRD[v.trim()]} `);
  // one subject, several verbs: "draws a card and loses 1 life", "discards a card, then loses 2 life"
  const parts = rest.split(/,? and (?=(?:mills|discards|draws|loses|gains) )/);
  const out = [];
  for (const part of parts) {
    const e = oneMove(part, who, ctx);
    if (!e) return null;
    out.push(...e);
    ctx.refs.last = e.at(-1);
  }
  ctx.refs.player = who;
  return out;
}
// does every clause of a sentence read as a player's zone move or life change ("that player draws an additional card")
export function readsAsPlayerMove(s, when) {
  const ctx = { refs: {}, when };
  return s.split(CLAUSE_SPLIT).filter((_, i) => i % 2 === 0).every(c => !!playerMove(c.trim().replace(/[.,]$/, '').replace(/^then /, ''), ctx));
}
function oneMove(rest, who, ctx) {
  // ("that many": the amount of the event that triggered it, "whenever an opponent loses life, that player mills that many cards")
  const n = w => (w === 'their hand' ? 'hand' : w === 'that many' ? (AMOUNT_WHEN.includes(ctx.when) ? { count: 'eventAmount' } : null) : num(w));
  const N = '(\\w+|that many)';
  let m, e = null;
  // life: "loses 2 life", "gains 1 life"
  if ((m = rest.match(/^(loses|gains) (\w+) life$/)) && typeof n(m[2]) !== 'object' && n(m[2]) !== null) {
    const k = n(m[2]);
    if (m[1] === 'loses') return who === 'self' ? [{ do: 'loseLife', n: k }] : who === 'each' ? [{ do: 'loseLife', n: k }, { do: 'drain', who: 'each', n: k }] : [{ do: 'drain', who: LOSS_WHO[who] ?? 'one', n: k }];
    // (target player gains life: you)
    return who === 'self' || who === 'target' ? [{ do: 'gainLife', n: k }] : who === 'each' ? [{ do: 'gainLife', n: k }, { do: 'gainLife', who: 'opponents', n: k }] : [{ do: 'gainLife', who, n: k }];
  }
  if ((m = rest.match(new RegExp(`^mills? ${N} cards?$`))) && n(m[1]) !== null) e = [{ do: 'mill', n: n(m[1]) }];
  else if ((m = rest.match(/^puts? the top (\w+) cards? of (?:their|his or her) library into (?:their|his or her) graveyard$/)) && n(m[1]) !== null) e = [{ do: 'mill', n: n(m[1]) }];
  else if ((m = rest.match(new RegExp(`^draws? ${N} (?:additional )?cards?$`))) && n(m[1]) !== null) e = [{ do: 'draw', n: n(m[1]) }];
  // ("that player draws a card for each +1/+1 counter on ~": a count, the same for each player)
  else if ((m = rest.match(/^draws? a card (for each .+)$/)) && countSpec(m[1])) e = [{ do: 'draw', n: countSpec(m[1]) }];
  // ("each player may draw up to two cards": all of them, a card being worth more than what not drawing gives)
  else if ((m = rest.match(new RegExp(`^draws? up to ${N} cards?$`))) && typeof n(m[1]) === 'number') e = [{ do: 'draw', n: n(m[1]) }];
  // ("that player puts the cards in their hand on the bottom of their library in any order, then draws that many cards")
  else if (/^puts? (?:all )?the cards in (?:their|his or her|your) hand on the bottom of (?:their|his or her|your) library(?: in any order)?$/.test(rest)) e = [{ do: 'move', from: 'hand', to: 'libraryBottom', chooser: 'all', n: 'all', what: {} }];
  // (a wheel: "then draws cards equal to the greatest number of cards a player discarded this way": every player the
  // most; "that many cards (minus one)", "cards equal to the number of cards they discarded this way": each player as
  // many as they themselves discarded or moved, Game/Opponent lastMovedN)
  else if (/^draws? cards equal to the greatest number of cards a player discarded this way$/.test(rest) && ctx.refs.last?.do === 'discard') e = [{ do: 'draw', n: 'mostDiscarded' }];
  else if (/^draws? cards equal to the number of cards (?:they )?discarded this way$/.test(rest) && ctx.refs.last?.do === 'discard') e = [{ do: 'draw', n: 'discarded' }];
  else if ((m = rest.match(/^draws? that many cards(?: (plus|minus) (\w+))?$/)) && (ctx.refs.last?.do === 'discard' || (ctx.refs.last?.do === 'move' && ctx.refs.last.from === 'hand')) && (!m[1] || typeof num(m[2]) === 'number')) {
    e = [{ do: 'draw', n: 'thatMany', ...(m[1] ? { plus: num(m[2]) * (m[1] === 'minus' ? -1 : 1) } : {}) }];
  }
  else if ((m = rest.match(new RegExp(`^discards? ${N} cards? at random$`))) && typeof n(m[1]) === 'number') e = [{ do: 'discard', n: n(m[1]), random: true }];
  else if ((m = rest.match(new RegExp(`^discards? ${N} cards?$`))) && n(m[1]) !== null) e = [{ do: 'discard', n: n(m[1]) }];
  else if (/^discards? (?:their|his or her) hand$|^discards? all (?:the )?cards in (?:their|his or her) hand$/.test(rest)) e = [{ do: 'discard', n: 'hand' }];
  else if ((m = rest.match(/^puts? (\w+) cards? from (?:their|his or her) hand on top of (?:their|his or her) library$/)) && n(m[1]) !== null) e = [{ do: 'putBack', n: n(m[1]) }];
  else if (/^shuffles? (?:their|his or her) graveyard into (?:their|his or her) library$/.test(rest)) e = [{ do: 'move', from: 'graveyard', to: 'library', chooser: 'all', n: 'all', what: {} }];
  else if (/^shuffles? (?:all )?the cards from (?:their|his or her) hand into (?:their|his or her) library$|^shuffles? (?:their|his or her) hand into (?:their|his or her) library$/.test(rest)) e = [{ do: 'move', from: 'hand', to: 'library', chooser: 'all', n: 'all', what: {} }];
  else if (/^shuffles? (?:their|his or her) hand and graveyard into (?:their|his or her) library$/.test(rest)) e = [{ do: 'move', from: 'hand', to: 'library', chooser: 'all', n: 'all', what: {} }, { do: 'move', from: 'graveyard', to: 'library', chooser: 'all', n: 'all', what: {} }];
  else if ((m = rest.match(/^shuffles? (up to )?(\w+) target cards? from (?:their|his or her) graveyard into (?:their|his or her) library$/)) && n(m[2]) !== null) e = [{ do: 'move', from: 'graveyard', to: 'library', chooser: 'best', n: n(m[2]), what: {}, ...(m[1] ? { upTo: true } : {}) }];
  else if (/^exiles? (?:their|his or her) graveyard$|^exiles? all (?:the )?cards from (?:their|his or her) graveyard$/.test(rest)) e = [{ do: 'move', from: 'graveyard', to: 'exile', chooser: 'all', n: 'all', what: {} }];
  else if ((m = rest.match(/^exiles? (\w+) cards? from (?:their|his or her) graveyard$/)) && n(m[1]) !== null) e = [{ do: 'move', from: 'graveyard', to: 'exile', chooser: 'worst', n: n(m[1]), what: {} }];
  else if ((m = rest.match(/^exiles? the top (\w+) cards? of (?:their|his or her) library$/)) && n(m[1]) !== null) e = [{ do: 'move', from: 'library', to: 'exile', chooser: 'top', n: n(m[1]), what: {} }];
  if (!e) return null;
  return e.map(x => (who === 'self' ? x : { ...x, who }));
}

// "return/put <object> <to zone>": the existing effect types where they fit, else a generic move
function moveEffect(obj, to, mods, ctx, add, out) {
  // after "reveal cards until you reveal ...": "that card" is the one found, "the rest" / "all other cards revealed this way" the others
  const until = ctx.refs.revealUntil;
  if (until && (obj.ref || obj.thisWay)) {
    if (ctx.refs.ifNot) return true;       // "you may put that card onto the battlefield. if you don't, put it into your hand"
    if (obj.rest || obj.thisWay || obj.filter.another) until.rest = to === 'graveyard' ? 'graveyard' : to === 'hand' ? 'hand' : 'bottom';
    else { until.to = to; if (mods.tapped) until.tapped = true; }
    return true;
  }
  // the cards a look saw (ctx.refs.seen): a pick from them, "it" when it saw one card, the card chosen, the rest
  const seen = ctx.refs.seen;
  if (seen && !obj.zone && !obj.target) {
    if (obj.rest) {
      const r = REST_OF[to];
      if (!r) return false;
      if (seen.dig) seen.dig.rest = r; else seen.rest = r;
      return true;
    }
    if (obj.ref && seen.dig && ctx.refs.otherwise) { const r = REST_OF[to]; if (!r) return false; seen.dig.rest = r; return true; }
    if (seen.dig && ctx.refs.ifNot && (obj.ref || obj.fromAmong)) return true;      // the other branch of a "may": the first one is played
    const ch = ctx.refs.chosen;
    if (ch && obj.ref) { ctx.refs.chosen = null; digPick(ctx, add, ch, to, mods); return true; }
    if (obj.pick || obj.fromAmong || (obj.thisWay && !obj.ref)) { digPick(ctx, add, obj, to, mods); return true; }
    if (obj.ref && !seen.dig && (seen.n === 1 || obj.n === 'all')) { digPick(ctx, add, { n: obj.n, filter: {} }, to, mods); return true; }
  }
  let from = obj.zone ?? null;
  // "that card" / "it" in the trigger of an Equipment or Aura on a permanent that left ("when enchanted creature dies,
  // return that card to the battlefield"): that permanent's card, not the Equipment or Aura (rule 603.10a)
  if (obj.ref && !obj.rest && obj.n === 1 && ctx.attachedLeft && !ctx.refs.lastObject && !ctx.refs.last) {
    add({ do: 'move', of: 'attached', to, ...(from ? { from } : {}), ...(mods.tapped ? { tapped: true } : {}) });
    ctx.refs.lastObject = { attached: true }; return true;
  }
  // "it" with nothing mentioned before it is the source itself ("when ~ dies, return it to its owner's hand")
  if (obj.ref && !obj.rest && obj.n === 1 && !ctx.isSpell && !ctx.refs.lastObject && !ctx.refs.pendingBlink && !ctx.refs.revealUntil && !ctx.refs.last) obj = { ...obj, self: true };
  if (obj.ref && !obj.rest) {
    const last = ctx.refs.lastObject;
    if (last?.self) obj = { ...obj, self: true };
    else if (last?.oos) { out(last.oos); return true; }
    else if (last) { from = from ?? last.zoneNow; obj = { ...obj, filter: last.filter ?? {}, n: last.n ?? obj.n }; }
  }
  if (obj.fromAmong || obj.pick) return false;          // "from among them" with no look before it
  if (obj.ref && to === 'battlefield' && ctx.refs.pendingBlink) {
    add({ do: 'blink', filter: { type: ctx.refs.pendingBlink.filter.type ?? 'permanent' } });
    ctx.refs.pendingBlink = null;
    return true;
  }
  if (obj.self) {
    const e = { do: 'move', self: true, to, ...(from ? { from } : {}), ...(mods.tapped ? { tapped: true } : {}) };
    add(e); ctx.refs.lastObject = { self: true }; return true;
  }
  if (obj.target && !obj.zone && obj.controller !== 'you') { out('interaction'); return true; }   // bouncing or tucking an opponent's permanent
  if (obj.anyGraveyard && to !== 'battlefield' && to !== 'hand') { out('interaction'); return true; }
  if (!from) return false;
  // the existing effect types
  if (from === 'graveyard' && to === 'hand' && !obj.anyGraveyard) add({ do: 'regrow', filter: obj.filter, ...(obj.n !== 1 ? { n: obj.n } : {}) });
  else if (from === 'graveyard' && to === 'battlefield' && obj.filter.type === 'creature' && obj.n === 1)
    add({ do: 'reanimate', from: obj.anyGraveyard ? 'any' : 'own', sticks: true, filter: obj.filter });
  else add({ do: 'move', what: obj.filter, n: obj.n, from, to, ...(obj.anyGraveyard ? { anyGraveyard: true } : {}), ...(mods.tapped ? { tapped: true } : {}) });
  ctx.refs.lastObject = { filter: obj.filter, zoneNow: to === 'libraryTop' || to === 'libraryBottom' ? 'library' : to };
  return true;
}

// where "the rest" of the cards seen go: dig.rest
// the triggers whose event has an amount ("that many"), as in auto.js
const EVENT_AMOUNT = ['youGainLife', 'countersPut', 'combatDamage', 'dealtDamage'];
const REST_OF = { graveyard: 'graveyard', hand: 'hand', libraryTop: 'top', libraryBottom: 'bottom', library: 'bottom', exile: 'exile' };

// A pick from the cards seen: the first one makes the dig effect (or turns the mill or exile of the top cards that showed
// them into one), a later one is added to it (dig.also: "put one of them into your hand and one into your graveyard")
function digPick(ctx, add, src, to, mods) {
  const seen = ctx.refs.seen;
  const filter = { ...(src.filter ?? {}), ...(ctx.refs.seenIf ?? {}) };
  ctx.refs.seenIf = null;
  const p = { take: src.n === 'all' ? 'all' : src.n ?? 1, ...(src.upTo ? { optional: true } : {}), filter, ...(to !== 'hand' ? { to } : {}), ...(mods.tapped ? { tapped: true } : {}) };
  if (seen.dig) { (seen.dig.also ??= []).push(p); return; }
  const rest = seen.rest ?? (seen.n === 1 ? 'top' : 'bottom');
  if (seen.from) { delete seen.from.n; delete seen.from.who; if (ctx.refs.exiledTop === seen.from) ctx.refs.exiledTop = null; }
  const e = Object.assign(seen.from ?? {}, { do: 'dig', look: seen.n, ...p, rest });
  if (!seen.from) add(e);
  seen.dig = e;
}

// What a sentence the pattern parser read completely leaves for the next one to refer to
export function remember(ctx, effects) {
  ctx.refs ??= {};
  const last = effects[effects.length - 1];
  if (!last) return;
  ctx.refs.last = last;
  if (last.do === 'tutor' || last.do === 'regrow') ctx.refs.lastObject = { filter: last.filter, zoneNow: last.to ?? 'hand' };
  if (last.do === 'fetchBasic') ctx.refs.lastObject = { filter: { type: 'land' }, zoneNow: 'battlefield' };
  if (last.do === 'dig' || last.do === 'digLand') ctx.refs.seen = { n: last.look, dig: last };
  // "mill four cards, then return a creature card from among them to your hand": the milled cards are the cards seen
  if (last.do === 'mill' && last.who === 'self') ctx.refs.seen = { n: last.n, from: last, rest: 'graveyard' };
}

// Parse a whole sentence. `known` is the pattern parser for one clause: it returns { effects, outOfScope, leftover }.
export function parseByGrammar(s, ctx, known) {
  ctx.refs ??= {};
  ctx.known = known;
  // [clause, separator, clause, separator, ...]
  const parts = s.split(CLAUSE_SPLIT);
  // a bare condition belongs to the clause after it ("then if you control four or more lands, untap that land")
  for (let i = 0; i + 2 < parts.length; i += 2) if (/^(?:then )?(?:if|unless|as long as)\b[^,]*$|^otherwise$/.test(parts[i].trim())) { parts.splice(i, 3, parts[i] + parts[i + 1] + parts[i + 2]); i -= 2; }
  const clauses = parts.filter((_, i) => i % 2 === 0);
  const seps = parts.filter((_, i) => i % 2 === 1);
  const effects = [], oos = [];
  // a leading condition covers the clauses after it in the sentence ("if you control a Demon, each opponent loses 2 life
  // and you gain 2 life")
  let lead = null, mark = 0, prev = '';
  const settle = () => {
    for (const e of effects.slice(mark)) if (lead && !e.condition && !e.ifPaid && !e.payCost) e.condition = lead;
    if (/^(?:then )?if (?!you do)[^,]+, /.test(prev)) lead = effects.slice(mark).find(e => e.condition)?.condition ?? lead;
    mark = effects.length;
  };
  for (let i = 0; i < clauses.length; i++) {
    settle(); prev = clauses[i].trim();
    // a player who moves cards: the grammar's own reading first (the patterns read most of these as out of scope)
    const ci = clauses[i].trim();
    if (PLAYER_MOVE.test(ci) || (ctx.refs.player && (MOVE_VERBS.test(ci.replace(/^then /, '')) || (ctx.refs.playerMay && PLAYER_MAY.test(ci))))) {
      const g = parseClause(ci, ctx);
      if (g && g.effects.length && !g.oos.length) { effects.push(...g.effects); ctx.refs.last = g.effects[g.effects.length - 1]; continue; }
    }
    // the longest run of clauses a known pattern reads completely ("search your library for a card, put that card into your hand")
    let done = false;
    for (let j = Math.min(clauses.length - 1, i + 3); j >= i && !done; j--) {
      let text = clauses[i];
      for (let q = i + 1; q <= j; q++) text += seps[q - 1] + clauses[q];
      if (!text.trim()) continue;
      if (j > i && clauses.slice(i + 1, j + 1).some(q => PLAYER_MOVE.test(q.trim()))) continue;
      const k = known(text.trim());
      if (k && !k.leftover && (k.effects.length || k.outOfScope.length)) {
        // "..., then draw that many cards": what an earlier clause of the sentence discarded or moved
        const mover = [...effects].reverse().find(e => ['discard', 'move'].includes(e.do));
        for (const e of k.effects) if (e.n === 'variable') e.n = thatManyMoved(text, mover) ?? 'variable';
        effects.push(...k.effects); oos.push(...k.outOfScope);
        if (!k.effects.length && k.outOfScope.length) ctx.refs.lastObject = { oos: k.outOfScope[0].scope };
        remember(ctx, k.effects);
        i = j; done = true;
      }
    }
    if (done) continue;
    let c = clauses[i].trim();
    // "... into your hand and the rest on the bottom": the second object shares the verb
    if (/^(?:the rest|all other|the other|all cards revealed)\b|^up to \w+ [a-z ]+? cards? from among\b/.test(c)) c = `put ${c}`;
    if (!c) continue;
    const g = parseClause(c, ctx);
    if (!g) { globalThis.grammarMisses?.push(c); return null; }      // (a diagnosis script can collect these)
    effects.push(...g.effects); oos.push(...g.oos);
    if (g.effects.length) ctx.refs.last = g.effects[g.effects.length - 1];
  }
  settle();
  return { effects, outOfScope: oos };
}
