// Tokens as permanents: "create two 1/1 white Soldier creature tokens with flying", "create a Food token",
// "create a 0/1 colorless Eldrazi Spawn creature token with "Sacrifice this token: Add {C}."". The profiler turns the text
// into a token definition with a full profile of the token (made by the same profiler, so its quoted abilities work);
// the engine puts the tokens onto the battlefield. Treasure and Clue tokens stay counted (g.treasures, g.clues).
import { autoProfile } from './auto.js';
import { parseCost, costMv } from './cost.js';

// the predefined artifact tokens (rules 111.10): their abilities, as on the token
const PREDEFINED = {
  food: '{2}, {T}, Sacrifice this token: You gain 3 life.',
  blood: '{1}, {T}, Discard a card, Sacrifice this token: Draw a card.',
  gold: 'Sacrifice this token: Add one mana of any color.',
  powerstone: '{T}: Add {C}. This mana can\'t be spent to cast a nonartifact spell.',
  junk: '{T}, Sacrifice this token: Exile the top card of your library. You may play that card this turn. Activate only as a sorcery.',
  lander: '{2}, {T}, Sacrifice this token: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
  map: '{1}, {T}, Sacrifice this token: Target creature you control explores. Activate only as a sorcery.',
  shard: '{2}, Sacrifice this token: Scry 1, then draw a card.',
  incubator: '{2}: Transform this artifact.',
  mutagen: '{1}, {T}, Sacrifice this token: Put a +1/+1 counter on target creature. Activate only as a sorcery.',
  vibranium: 'Indestructible\n{T}: Add {C}. Spend this mana only to cast an artifact spell or activate an ability.',
  heartwood: '{T}: Add {R} or {G}.',
};
const COLORS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
const KEYWORDS = ['flying', 'haste', 'vigilance', 'trample', 'lifelink', 'deathtouch', 'menace', 'reach', 'first strike', 'double strike',
  'hexproof', 'indestructible', 'defender', 'ward', 'changeling', 'decayed', 'prowess', 'infect', 'toxic'];
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, twenty: 20 };
// the token counts a "create" sentence can open with (a regex alternation, also used by auto.js)
export const TOKEN_COUNT = 'a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|twenty|x|that many';
const cap = w => w.split(' ').map(x => x[0].toUpperCase() + x.slice(1)).join(' ');

// "It has "Sacrifice this creature: Add {C}."" in the next sentence: the token gets that ability too
export function withAbility(profile, text) {
  return tokenProfile({ name: profile.name, typeLine: `Token ${profile.types.join(' ')}${profile.subtypes.length ? ' — ' + profile.subtypes.join(' ') : ''}`,
    text: [profile.tokenText, text].filter(Boolean).join('\n'), power: profile.power, toughness: profile.toughness, keywords: profile.keywords });
}

function tokenProfile({ name, typeLine, text = '', power, toughness, keywords = [], cost = '' }) {
  // "this token" in its own abilities is the token itself, like a card's name
  const own = text.replace(/\bthis token\b/gi, name);
  const p = autoProfile({ name, type_line: typeLine, oracle_text: [keywords.map(cap).join(', '), own].filter(Boolean).join('\n'),
    mana_cost: cost, cmc: cost ? costMv(parseCost(cost)) : 0, power, toughness, keywords: keywords.map(cap) });
  return { ...p, types: p.types.filter(t => t !== 'Token'), token: true, tokenText: text };
}

// "create" text (lower case, card name replaced by ~) → { n, tapped, profile } or null when it isn't a token we can build
export function parseToken(text) {
  let m;
  const legendary = /^create [a-z][a-z' -]*?, a legendary \d+\/\d+ /.test(text) ? 'Legendary ' : '';      // (the legend rule: one at a time)
  // a named token first: "create <name>, a legendary 20/20 black Avatar creature token with flying" is "create a 20/20
  // black Avatar creature token named <name> with flying"
  text = text.replace(/^create ([a-z][a-z' -]*?), a (?:legendary )?(\d+\/\d+ [a-z ,'-]+? (?:artifact |enchantment )?creature token)\b/, 'create a $2 named $1');
  // predefined artifact tokens: "create a Food token", "create two Blood tokens", "create a tapped Powerstone token"
  if ((m = text.match(new RegExp(`^create (${TOKEN_COUNT}) (tapped )?(food|blood|gold|powerstone|junk|lander|map|shard|incubator) tokens?\\b`)))) {
    const kind = m[3];
    return { n: NUM[m[1]] ?? m[1], tapped: !!m[2], profile: tokenProfile({ name: `${cap(kind)} Token`, typeLine: `Token Artifact — ${cap(kind)}`, text: PREDEFINED[kind] }) };
  }
  // creature tokens: "create two 1/1 white Soldier creature tokens with flying", "... artifact creature token with "..."",
  // "... token named Kobolds of ~" (the name only names it), "... tokens that are tapped and attacking" (rule 506.3: they
  // join the combat without being declared as attackers; outside combat they only enter tapped)
  if ((m = text.match(new RegExp(`^create (${TOKEN_COUNT}) (tapped )?(\\d+)\\/(\\d+) ([a-z ,'-]+?) (artifact |enchantment )?creature tokens?((?: with| that's| that are| named)[^"]*)?(?:"([^"]+)")?`)))) {
    const [, count, tapped, power, toughness, desc, extraType, withText = '', quoted] = m;
    // "white and black Spirit", "colorless Eldrazi Spawn", "green Elf Warrior"
    const words = desc.replace(/,/g, ' ').split(/\s+/).filter(w => w && w !== 'and');
    const colors = words.filter(w => COLORS[w] || w === 'colorless');
    const subtypes = words.filter(w => !COLORS[w] && w !== 'colorless');
    if (!subtypes.length) return null;
    const named = withText.match(/ named (.+?)(?= with\b|,|$)/)?.[1].trim();
    const attacking = /\b(?:that's|that are) tapped and attacking\b/.test(withText);
    const rest = withText.replace(/ named .+?(?= with\b|,|$)/, '');
    const keywords = KEYWORDS.filter(k => new RegExp(`\\b${k}\\b`).test(rest));
    const name = named ? cap(named) : `${cap(subtypes.join(' '))} Token`;
    return { n: NUM[count] ?? count, tapped: !!tapped || attacking, ...(attacking ? { attacking: true } : {}),
      profile: tokenProfile({ name, typeLine: `${legendary}Token ${extraType ? cap(extraType.trim()) + ' ' : ''}Creature — ${cap(subtypes.join(' '))}`, text: quoted ?? '',
        power, toughness, keywords }), colors: colors.map(c => COLORS[c] ?? 'C') };
  }
  // land tokens: "create a tapped Planet land token named New Planet with "{T}: Add one mana of any color."" (a land of that
  // subtype; the quoted ability, usually a mana ability, is the token's own)
  if ((m = text.match(new RegExp(`^create (${TOKEN_COUNT}) (tapped )?((?:[a-z]+ ){0,2}?[a-z]+?) (artifact )?land tokens?((?: named)[^"]*?)?(?= with "|[.,]|$)(?: with "([^"]+)")?`)))) {
    const [, count, tapped, desc, artifact, namedText = '', quoted] = m;
    const subtypes = desc.split(/\s+/).filter(w => w && !COLORS[w] && w !== 'colorless' && w !== 'and');
    if (!subtypes.length) return null;
    const named = namedText.match(/ named (.+?)$/)?.[1].trim();
    const name = named ? cap(named) : `${cap(subtypes.join(' '))} Token`;
    return { n: NUM[count] ?? count, tapped: !!tapped,
      profile: tokenProfile({ name, typeLine: `Token ${artifact ? 'Artifact ' : ''}Land — ${cap(subtypes.join(' '))}`, text: quoted ?? '' }) };
  }
  return null;
}

// ---------- one token group, read whole ----------
// The wordings parseToken leaves: sizes from a count ("an x/x green Spirit creature token", "with base power and toughness
// each equal to ..."), tokens whose size is in their own ability (no printed size), named artifact and Equipment tokens
// ("a colorless artifact token named Munitions with "..."", "... and equip {2}"), Vehicles with crew, land tokens of every
// basic type, numbers past fifteen, "a number of", "twice x", "half x". Every word must be understood, else null.
// text: without "create" ("two tapped x/x blue Shark creature tokens with flying")
// → { kind: 'treasure' | 'clue' } or { profile }, with n (a number, 'X', 'that many' or 'number'; mult, half), size ('X': the
// size is the sentence's X), tapped, attacking, sizePhrase ("each equal to ...")
const TYPE_WORDS = ['artifact', 'creature', 'enchantment', 'land'];
const BASICS = ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'];
export const GROUP_COUNT = `(?:a number of|twice x|half x|your choice of an?|${TOKEN_COUNT})`;
export function readTokenGroup(text) {
  const card = text.match(/^(an?|one|two|three|four|five|x) (tapped )?card-(\d+) tokens?$/);
  if (card) return { n: card[1] === 'x' ? 'X' : NUM[card[1]], ...(card[2] ? { tapped: true } : {}), profile: CARD_TOKENS[+card[3]] };
  let m = text.match(new RegExp(`^(${GROUP_COUNT}) (tapped and attacking |tapped |untapped )?(?:a )?(legendary )?(?:(\\d+|x)\\/(\\d+|x) )?([a-z ,'-]+?) tokens?(?![a-z])(.*)$`));
  // a named token first: "~'s notebook, a legendary colorless book artifact token with ..."
  const first = !m && text.match(/^([a-z~][a-z~' -]*?), (a )(legendary )?((?:(?:\d+|x)\/(?:\d+|x) )?[a-z ,'-]+? token)(?![a-z])(.*)$/);
  if (first) return readTokenGroup(`a ${first[3] ?? ''}${first[4]} named ${first[1]}${first[5]}`);
  if (!m) return null;
  let [, count, state, legendary, power, toughness, desc, tail] = m;
  const out = { n: count === 'x' || /^(?:twice|half) x$/.test(count) ? 'X' : count === 'that many' ? 'that many' : count === 'a number of' ? 'number' : NUM[count] ?? (/^your choice/.test(count) ? 1 : null) };
  if (out.n === null) return null;
  if (count === 'twice x') out.mult = 2;
  if (count === 'half x') out.half = 'down';
  if (/^tapped/.test(state ?? '')) out.tapped = true;
  if (/attacking/.test(state ?? '')) out.attacking = true;
  // what follows "token(s)": a name, "that's tapped and attacking", a size, abilities in quotes, keywords
  let name = null, quotes = [], keywords = [], extra = [];
  for (let guard = 0; tail && guard < 12; guard++) {
    if ((m = tail.match(/^,? rounded (up|down)/)) && out.half) out.half = m[1];
    else if ((m = tail.match(/^ named ([^",.]+?)(?= with\b| that's\b| that is\b| that are\b|,|\.|$)/))) name = m[1].trim();
    else if ((m = tail.match(/^ (?:that's|that are) (?:tapped and )?attacking(?: (?:that player|that opponent|defending player))?(?![a-z ]*\b(?:or|and)\b)/))) { out.attacking = true; if (/tapped/.test(m[0])) out.tapped = true; }
    else if ((m = tail.match(/^ that's every basic land type/) ?? tail.match(/^ that is every basic land type/))) out.allBasics = true;
    else if ((m = tail.match(/^ with base power and toughness each equal to (.+)$/))) out.sizePhrase = m[1];
    else if ((m = tail.match(/^(?: with|,? and|,)? ?"([^"]+)"(?:,(?= and))?/))) quotes.push(m[1]);
    else if ((m = tail.match(/^(?: with|,? and|,) (equip|crew|toxic|mobilize|ward) ((?:\{[^}]+\})+|\d+)/))) { extra.push(`${m[1]} ${m[2]}`); if (KEYWORDS.includes(m[1])) keywords.push(m[1]); }
    else if ((m = tail.match(new RegExp(`^(?: with|,? and|,) (${KEYWORDS.filter(k => !['ward', 'toxic'].includes(k)).join('|')})\\b`)))) keywords.push(m[1]);
    else return null;
    tail = tail.slice(m[0].length);
  }
  if (tail) return null;
  const words = desc.replace(/,/g, ' ').split(/\s+/).filter(w => w && w !== 'and' && w !== 'snow');
  const colors = words.filter(w => COLORS[w] || w === 'colorless');
  const types = words.filter(w => TYPE_WORDS.includes(w)).map(cap);
  const subtypes = words.filter(w => !colors.includes(w) && !TYPE_WORDS.includes(w));
  const kind = subtypes.join(' ');
  if (!types.length) {
    // predefined artifact tokens (rules 111.10)
    if (power !== undefined || quotes.length || keywords.length || extra.length || name || legendary || colors.length || out.allBasics) return null;
    if (kind === 'treasure' || kind === 'clue') return { ...out, kind };
    if (!PREDEFINED[kind]) return null;
    return { ...out, profile: tokenProfile({ name: `${cap(kind)} Token`, typeLine: `Token Artifact — ${cap(kind)}`, text: PREDEFINED[kind] }) };
  }
  const creature = types.includes('Creature'), vehicle = subtypes.includes('vehicle');
  if (types.includes('Enchantment') && !creature) return null;              // (an Aura token needs what it is attached to)
  if (creature && !subtypes.length) return null;
  if (out.allBasics && !types.includes('Land')) return null;
  // a size: printed, a count (both sides), or in its own ability ("this token's power and toughness are each equal to ...")
  const own = quotes.some(q => /^(?:this token|~)'s power (?:and toughness are each|is) equal to /.test(q) || (name && q.startsWith(`${name}'s power `)));
  if ((creature || vehicle) && (power === undefined) !== (own || !!out.sizePhrase)) return null;
  if (!creature && !vehicle && power !== undefined) return null;
  if ((power === 'x') !== (toughness === 'x')) return null;
  if (power === 'x') out.size = 'X';
  const counted = own || out.size || out.sizePhrase;
  // its own name in its abilities is itself; an ability inside one of its abilities stands in single quotes
  const texts = quotes.map(q => (name ? q.split(name).join('this token') : q).replace(/(?<=\b(?:with|and|has|have|gains?) )'(.+?)'(?=$|[\s.,])/g, '"$1"'));
  const profile = tokenProfile({ name: name ? cap(name) : `${cap(kind)} Token`,
    typeLine: `${legendary ? 'Legendary ' : ''}Token ${types.join(' ')}${kind || out.allBasics ? ` — ${[...(out.allBasics ? BASICS : []), ...(kind ? [cap(kind)] : [])].join(' ')}` : ''}`,
    text: [...(out.allBasics ? ['{T}: Add one mana of any color.'] : []), ...texts, ...extra.filter(x => !keywords.includes(x.split(' ')[0]))].join('\n'), keywords, ...(creature || vehicle ? { power: counted ? '*' : power, toughness: counted ? '*' : toughness } : {}) });
  if (colors.length) out.colors = colors.map(c => COLORS[c] ?? 'C');
  // a token whose own ability can't be played is no token we can build
  return (texts.length || extra.length) && (profile.modeled !== 'full' || profile.dropped?.some(d => d.kind === 'condition')) ? null : { ...out, profile };
}
// a token that is a card ("create a <Card Name> token. (It's a {1}{G} Beast creature with "...")"): its reminder text says what
// the card is (rule 111.10). The sentence gets a short name for it ("card token 3"), which readTokenGroup looks up.
const CARD_TOKENS = [];
export function cardTokens(oracle) {
  return oracle.replace(/\b([Cc]reates?) (an?|one|two|three|four|five|x)( tapped)? ([A-Z][\w'-]*(?: (?:of|the|[A-Z][\w'-]*))*) (tokens?)\b([^.(]*\.?"?) \((?:It's an?|They're) ((?:\{[^}]+\})*) ?(?:(\d+)\/(\d+) )?([A-Za-z ]+?)(?: with ((?:[^()]|\([^()]*\))+?))?\.?\)/g, (all, verb, n, tapped, name, word, after, cost, power, toughness, types, has) => {
    if (PREDEFINED[name.toLowerCase()] || ['Treasure', 'Clue'].includes(name)) return all;
    // ('haste, "{2}, {T}: ..." and "..."': keywords, then abilities in quotes)
    const quotes = [...(has ?? '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
    const words = (has ?? '').replace(/"[^"]+"/g, '').split(/,? and |, /).map(w => w.trim()).filter(Boolean);
    if (words.some(w => !KEYWORDS.includes(w.toLowerCase()))) return all;
    const profile = cardToken({ name, cost, types, power, toughness, text: [words.join(', '), ...quotes].filter(Boolean).join('\n') });
    if (!profile) return all;
    let k = CARD_TOKENS.findIndex(p => p.name === name);
    if (k < 0) k = CARD_TOKENS.push(profile) - 1;
    return `${verb} ${n}${tapped ?? ''} card-${k} ${word}${after}`;
  });
}
function cardToken({ name, cost = '', types, text, power, toughness }) {
  const words = types.toLowerCase().split(/\s+/).filter(w => w && !COLORS[w] && !['colorless', 'and'].includes(w)).map(w => w.replace(/s$/, m => (/^(?:creature|artifact|land|enchantment)s$/.test(w) ? '' : m)));
  const kinds = words.filter(w => TYPE_WORDS.includes(w)).map(cap), subs = words.filter(w => !TYPE_WORDS.includes(w)).map(cap);
  const own = /'s power (?:and toughness are each|is) equal to /.test(text);
  if (!kinds.length || (kinds.includes('Creature') && power === undefined && !own)) return null;
  const profile = tokenProfile({ name, typeLine: `Token ${kinds.join(' ')}${subs.length ? ` — ${subs.join(' ')}` : ''}`, text, cost, ...(kinds.includes('Creature') ? { power: power ?? '*', toughness: toughness ?? '*' } : {}) });
  return profile.modeled === 'full' ? profile : null;
}
