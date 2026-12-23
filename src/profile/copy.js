// Copy effects (rule 707): what a copy is made with besides the copied object's copiable values. Every wording that
// copies a permanent ("enter as a copy of", "becomes a copy of", "create a token that's a copy of", a copy of a permanent
// spell) ends in one effect field, `mods`, read here from its "except ..." clause (rule 707.9) and applied by the
// engine's one copy rule (src/engine/copy.js).
//
// mods: { nonlegendary, legendary, types: [...], subtypes: [...], power, toughness, keywords: [...], effects: [...],
//   name: 'self' (its name is the copier's), keepAbility: true ("it has this ability": the copier's own copy ability),
//   counters: { kind: n | 'X' } (rule 707.9e: an additional effect, it enters with them), temporary: true (it has
//   "at the beginning of the end step, sacrifice/exile this token") }
import { autoProfile } from './auto.js';
import { num, cap, SIMULATED_KEYWORDS } from './read/shared.js';

const CARD_TYPES = ['artifact', 'creature', 'enchantment', 'land', 'planeswalker', 'battle', 'instant', 'sorcery'];
const COLORS = ['white', 'blue', 'black', 'red', 'green', 'colorless'];
const SUBJ = "(?:it|the token|the copy|that token|those tokens|they|each of them|the tokens)";
const IS = "(?:it's|it is|the token is|the copy is|that token is|they're|they are|those tokens are|each of them is|the tokens are)";
const HAS = `${SUBJ} (?:has|have|gains?)`;
// where one clause of the list ends and the next starts: "..., and it has ...", "... and has ...", "... and, if it's a creature, ..."
const NEXT = String.raw`(?=$|,? and,? (?:it|its|the|they|if|has|have|is|isn't|gains?|enters|loses)\b|, (?:it|its|the|they|if)\b)`;

// an ability the copy gets ("it has haste", "it has "{T}: ..."", "has haste and dethrone"): read like a card of its own,
// so whatever the profiler plays a card with, the copy plays too; null when that card isn't fully read
function grantedAbility(keywords, quoted) {
  const known = keywords.filter(k => SIMULATED_KEYWORDS.includes(k));
  const text = [...keywords.filter(k => !known.includes(k)), ...quoted].join('\n').replace(/~/g, 'Copy Source');
  const p = autoProfile({ name: 'Copy Source', type_line: 'Creature', oracle_text: [known.map(cap).join(', '), text].filter(Boolean).join('\n'),
    mana_cost: '', cmc: 0, power: '1', toughness: '1', keywords: known.map(cap) });
  if (p.modeled !== 'full') return null;
  return { keywords: p.keywords, effects: p.effects };
}

// the type words of "it's a 4/4 black Zombie artifact creature (in addition to its other types)"
function typeWords(words, mods) {
  for (const w of words.split(/\s+/).filter(Boolean)) {
    if (COLORS.includes(w)) continue;                       // color: no rule of this engine reads it from a copy
    if (w === 'legendary') mods.legendary = true;
    else if (w === 'snow') (mods.supertypes ??= []).push('snow');
    else if (CARD_TYPES.includes(w)) (mods.types ??= []).push(cap(w));
    else if (/^[a-z][a-z'-]*$/.test(w)) (mods.subtypes ??= []).push(w.split('-').map(cap).join('-'));
    else return false;
  }
  return true;
}

// one clause of an exception list; returns the length it read, or 0
function clause(s, mods) {
  let m;
  if ((m = s.match(new RegExp(`^${SUBJ} (?:isn't|is not|aren't|are not|'s not|is not) legendary|^${IS} not legendary|^${IS} nonlegendary`)))) { mods.nonlegendary = true; return m[0].length; }
  if ((m = s.match(/^its name is ~/))) { mods.name = 'self'; return m[0].length; }
  if ((m = s.match(new RegExp(`^${HAS} this ability`)))) { mods.keepAbility = true; return m[0].length; }
  // "it has haste and "at the beginning of the end step, sacrifice this token"": a copy that leaves at the end of the turn
  if ((m = s.match(new RegExp(`^${HAS} ((?:[a-z ]+?)(?:,? and )?)?"at the beginning of (?:the|the next) end step, (?:sacrifice|exile) (?:this (?:token|creature|permanent)|it)\\.?"`)))) {
    mods.temporary = true;
    const kws = (m[1] ?? '').replace(/,? and $/, '').split(/, (?:and )?|,? and /).map(x => x.trim()).filter(Boolean);
    if (kws.length) { const g = grantedAbility(kws, []); if (!g) return 0; (mods.keywords ??= []).push(...g.keywords); }
    return m[0].length;
  }
  // "it has "<ability>"" / "it has flying and haste" / "has haste and "<ability>""
  if ((m = s.match(new RegExp(`^${HAS} ((?:(?:[a-z]+(?: [a-z]+)?(?![a-z])|"[^"]+")(?:, (?:and )?|,? and )?)+?)${NEXT}`)))) {
    // (a quoted ability is one item, whatever commas and "and"s it holds)
    const quotes = [];
    const items = m[1].replace(/"[^"]+"/g, q => `\u0001${quotes.push(q.slice(1, -1)) - 1}`)
      .split(/, (?:and )?|,? and /).map(x => x.trim()).filter(Boolean);
    const quoted = items.filter(x => x.startsWith('\u0001')).map(x => quotes[+x.slice(1)]);
    const words = items.filter(x => !x.startsWith('\u0001'));
    // (a quoted ability no rule here plays stays unread on its own: the copy is made without it)
    const playable = quoted.filter(q => grantedAbility([], [q]));
    for (const q of quoted.filter(q => !playable.includes(q))) (mods.unread ??= []).push(`it has "${q}"`);
    const g = words.length || playable.length ? grantedAbility(words, playable) : { keywords: [], effects: [] };
    if (!g) return 0;
    if (g.keywords.length) (mods.keywords ??= []).push(...g.keywords);
    if (g.effects.length) (mods.effects ??= []).push(...g.effects);
    return m[0].length;
  }
  // "it enters with an additional +1/+1 counter on it (if it's a creature)", "x additional +1/+1 counters"
  if ((m = s.match(/^(?:it|the token) enters (?:the battlefield )?with (an|a|one|two|three|four|five|x|\d+) additional (\+1\/\+1|loyalty|shield) counters? on it(?: if it's a (creature|planeswalker))?/))) {
    const kind = m[2] === 'loyalty' ? 'loyalty' : m[2];
    (mods.counters ??= {})[kind] = m[1] === 'x' ? 'X' : (num(m[1]) || 1);
    if (m[3] || mods.ifType) (mods.countersIf ??= {})[kind] = cap(m[3] ?? mods.ifType);
    return m[0].length;
  }
  // "if it's a creature, it enters with ... and has changeling": what follows holds only for that card type (counters
  // read it; a keyword only a creature uses needs no condition)
  if ((m = s.match(/^if it's an? (creature|planeswalker), /))) { mods.ifType = m[1]; return m[0].length; }
  // "and it loses all other card types": the card types it names replace the copied ones
  if ((m = s.match(new RegExp(`^${SUBJ} loses? all other card types`)))) { mods.replaceTypes = true; return m[0].length; }
  // "it's 7/7", "it's a 1/1 Bird", "it's an artifact in addition to its other types", "it's legendary and snow in
  // addition to its other types", "they're 3/3 Dragon creatures in addition to their other types"
  if ((m = s.match(new RegExp(`^${IS} (?:a |an )?(?:(\\d+)\\/(\\d+))?((?: ?[a-z'-]+(?![a-z'-]))*?)( creatures?)?( in addition to (?:its|their) other (?:colors and )?(?:creature )?types)?(?: with ([a-z]+(?: [a-z]+)?(?: \\d+)?))?(?:${NEXT}|(?=, and\\b))`)))) {
    if (!m[1] && !m[3].trim() && !m[4]) return 0;
    const words = m[3].replace(/\band\b/g, ' ');
    const t = {};
    if (!typeWords(words, t)) return 0;
    if (m[4]) (t.types ??= []).push('Creature');
    if (m[1]) { mods.power = +m[1]; mods.toughness = +m[2]; }
    // without "in addition to": the creature types it names replace the copied ones (rule 707.9b)
    if (!m[5] && t.subtypes) mods.replaceSubtypes = true;
    for (const k of ['types', 'subtypes', 'supertypes']) if (t[k]) (mods[k] ??= []).push(...t[k]);
    if (t.legendary) mods.legendary = true;
    // "with crew 3": crew is not a keyword of the copy but a number the engine crews by
    if (m[6]) {
      const crew = m[6].match(/^crew (\d+)$/);
      if (crew) mods.crew = +crew[1];
      else { const g = grantedAbility([m[6]], []); if (!g?.keywords.length) return 0; (mods.keywords ??= []).push(...g.keywords); }
    }
    return m[0].length;
  }
  // "it doesn't copy that creature's color" / "the copy is red": color is read by no rule of this engine on a copy
  if ((m = s.match(new RegExp(`^${SUBJ} (?:doesn't|don't) copy (?:that|the) (?:creature|permanent|artifact)'s colou?r|^${IS} (?:${COLORS.join('|')})(?: and (?:${COLORS.join('|')}))*(?= |$)`)))) return m[0].length;
  return 0;
}

// what a copy effect copies: "any creature on the battlefield", "a creature you control", "an artifact or creature
// you control", "any nonland permanent", "a creature card in a graveyard", "another target creature you control with power
// 4 or greater" → { filter, whose: 'you' | 'opponent' (else any player's), from: 'graveyard' }, or null
const KINDS = 'artifact|creature|enchantment|land|planeswalker|permanent|battle';
const SUBKINDS = { equipment: 'artifact', vehicle: 'artifact', aura: 'enchantment' };
// words before "creature" that are no creature type: a reference ("that creature", "another target creature") or a
// state ("attacking", "tapped"): the creature-type slot never takes them (no filter here reads a state)
const NOT_A_TYPE = 'target|that|this|those|these|it|its|each|any|a|an|another|other|one|up|enchanted|equipped|chosen|attacking|blocking|tapped|untapped|nontoken|token|legendary|nonlegendary|non[a-z-]+';
export function readCopyObject(t) {
  const m = t.trim().match(new RegExp(`^(?:any|a|an|another|one|target|another target|up to one (?:other )?target)? ?(nonlegendary )?(non(?:land|token|creature) )?(?:(?!(?:${KINDS}|equipment|vehicle|aura|card|${NOT_A_TYPE})\\b)([a-z]+) (?=creature\\b))?((?:${KINDS}|equipment|vehicle|aura)(?:(?:,| or|, or) (?:${KINDS}))*)( card)?(?: (on the battlefield|you control|an opponent controls|that player controls|defending player controls|in (?:a|your|an opponent's) graveyard))?(?: with power (\\d+) or greater)?$`));
  if (!m) return null;
  const [, nonleg, non, kindOf, kinds, card, where, minPower] = m;
  if (!!card !== /graveyard/.test(where ?? '')) return null;
  const filter = {};
  const sub = SUBKINDS[kinds];
  filter.type = sub ?? kinds.replace(/,? or |, /g, ' or ');
  if (sub) filter.subtypes = [cap(kinds)];
  if (kindOf) filter.subtypes = [cap(kindOf)];
  if (nonleg) filter.nonlegendary = true;
  if (non) { const k = non.trim().slice(3); if (k === 'token') filter.nontoken = true; else filter.nonTypes = [k]; }
  if (minPower) filter.minPower = +minPower;
  return { filter, ...(where === 'you control' || where === 'in your graveyard' ? { whose: 'you' } : /^(?:an opponent|that player|defending player) controls$/.test(where ?? '') || where === "in an opponent's graveyard" ? { whose: 'opponent' } : {}),
    ...(card ? { from: 'graveyard' } : {}) };
}

// ", except it's a 1/1 Bird in addition to its other types and it has flying" → mods, or null when a part isn't read
export function readCopyExcept(text) {
  let s = text.trim().replace(/^,?\s*except (?:that )?/, '').replace(/\.$/, '')
    // a copy that is a named character: "except his name is ~ and he's a 4/4 ..."
    .replace(/\b(?:his|her) (name|other)\b/g, 'its $1').replace(/\b(?:he|she)'s\b/g, "it's");
  const mods = {};
  while (s) {
    // a later clause may leave its subject out: "except it isn't legendary, is an artifact ..., and has myriad"
    if (Object.keys(mods).length && /^(?:is|isn't|has|gains|enters|loses) /.test(s)) s = `it ${s}`.replace(/^it is (?!not\b)(?=a |an |\d|[a-z]+ in addition)/, "it's ");
    const n = clause(s, mods);
    if (!n) return null;
    s = s.slice(n).replace(/^,? ?(?:and,? )?|^ and,? /, '').replace(/^(?:it's|its) other types?\b.*$/, '').trim();
  }
  delete mods.ifType;
  if (mods.supertypes?.includes('snow')) delete mods.supertypes;   // snow: no rule of this engine reads it
  return mods;
}

// the parts of the exceptions no rule here plays ("it has "<an ability the profiler can't read>""), taken out of mods:
// the copy is made without them and they stay out-of-scope text of their own
export function takeUnread(mods) {
  const unread = mods?.unread ?? [];
  if (mods) delete mods.unread;
  return unread;
}

// what the review says about the exceptions ("a 1/1 copy, not legendary, with haste")
export function describeCopyMods(mods) {
  if (!mods) return '';
  const r = [];
  if (mods.power !== undefined) r.push(`${mods.power}/${mods.toughness}`);
  if (mods.nonlegendary) r.push('not legendary');
  if (mods.legendary) r.push('legendary');
  if (mods.types || mods.subtypes) r.push(`${mods.replaceSubtypes || mods.replaceTypes ? 'a' : 'also a'} ${[...(mods.subtypes ?? []), ...(mods.types ?? [])].join(' ')}${mods.replaceTypes ? ' only' : ''}`);
  if (mods.crew) r.push(`with crew ${mods.crew}`);
  if (mods.name) r.push('with its own name');
  if (mods.keywords?.length) r.push(`with ${mods.keywords.join(', ')}`);
  if (mods.effects?.length) r.push('with an added ability');
  if (mods.keepAbility) r.push('keeping this ability');
  if (mods.counters) r.push(`with ${Object.entries(mods.counters).map(([k, n]) => `${n} extra ${k}`).join(', ')} counter(s)`);
  if (mods.temporary) r.push('until the end step');
  return r.length ? ` (except ${r.join(', ')})` : '';
}
