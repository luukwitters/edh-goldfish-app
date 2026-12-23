// Removal and board wipes, read from the text the profiler records as out of scope ("interaction"): a goldfish game has
// nothing to remove, but at a table of real players (src/engine/table.js) these cards answer the other players' threats.
//
// interactionOf(text) → { kind, scope, filter, n } or null
//   kind:   destroy | exile | bounce (to its owner's hand) | damage (n to a creature) | minus (-n/-n) | fight (bite: one-
//           sided, our creature deals damage equal to its power and takes none) | tap (it
//           can't block this turn; stun: that many stun counters, frozen: it doesn't untap during its controller's next
//           untap step - set by src/profile/auto.js from the sentence after it) | noBlock (it can't block this turn, not
//           tapped) | graveyard (graveyard hate: cards leave other players' graveyards; scope card/player/theirs/all,
//           cards: a card-type filter - see graveyardHate below)
//   scope:  one (a target) | all (every player's, yours too) | theirs (every other player's) | edict (each other player
//           sacrifices one of their choice)
//   filter: { types: ['creature', ...] or ['permanent'] (any of them), subtypes (any of them, next to types: "creature or
//           vehicle"), nonland, nonbasic, nonTypes, nontoken, nonlegendary, tapped, colors / nonColors (any of them),
//           damaged ("that was dealt damage this turn"), maxMv, minMv, maxPower, minPower, maxToughness, minToughness (as it is now), keyword / noKeyword, combat:
//           attacking | blocking | either (a creature in combat now; spot removal only, src/engine/interact.js) }
//   count:  "up to two target creatures": that many targets (scope one)
//   to:     a tuck: top | bottom (of its owner's library)
//   n:      damage, -N/-N: a number; damage also 'X' (the X paid for the spell) or a count (src/profile/amounts.js)
import { countSpec } from './amounts.js';
import { readReference } from './clause.js';

const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, thirteen: 13 };
const num = w => NUM[w] ?? (/^\d+$/.test(w) ? +w : null);

const TYPES = ['creature', 'artifact', 'enchantment', 'planeswalker', 'land', 'battle'];
// subtypes a removal target names on its own ("destroy target equipment", "destroy all islands", "creature or vehicle")
const SUBTYPES = { equipment: 'Equipment', wall: 'Wall', vehicle: 'Vehicle', aura: 'Aura', plains: 'Plains', island: 'Island', swamp: 'Swamp', mountain: 'Mountain', forest: 'Forest' };
const COLORS = 'white|blue|black|red|green|colorless|multicolored|monocolored';
const KEYWORDS = 'flying|defender|reach|trample|haste|deathtouch|lifelink|vigilance|menace|first strike|double strike|indestructible';
// who controls it: removal at a table only ever chooses another player's permanent (src/engine/interact.js), so these
// say nothing more; "you control" is not among them (a target of your own isn't removal). ("defending player controls"
// is not either: it only sits in an attack trigger, which can reach here without its "whenever ~ attacks" when it was
// quoted inside another ability - read as enters removal, that would be wrong; an attack trigger reads it with
// defendingInteraction below)
const THEIRS = /\b(?:an opponent controls|you don't control|your opponents control|that player controls)\b/g;
// (for every permanent, "all"/"each": only "you don't control" and "your opponents control" are every other player's;
// "that player controls", "an opponent controls" there are one player's, not read)
const theirs = t => /\b(?:you don't control|your opponents control)\b/.test(t);
const onePlayers = t => /\b(?:an opponent controls|that player controls|defending player controls)\b/.test(t);
// "nonland permanent", "artifact or enchantment", "nonblack creature", "white or blue creature", "nonbasic land",
// "creature with power 3 or less", "creature without flying", "creature or vehicle", "equipment"
// (combatOk: "attacking creature", "blocking creature", "attacking or blocking creature", "creature that's attacking or
// blocking" as combat: attacking | blocking | either - only a spot removal reads it, chosen in combat; elsewhere null)
const COMBAT = { attacking: 'attacking', blocking: 'blocking', 'attacking or blocking': 'either' };
function filterOf(what, combatOk = false) {
  let t = what.replace(THEIRS, ' ').replace(/\s+/g, ' ').trim();
  const f = {};
  let m;
  const cut = re => { const x = t.match(re); if (x) t = t.replace(x[0], ' ').replace(/\s+/g, ' ').trim(); return x; };
  if ((m = cut(/^(attacking or blocking|attacking|blocking) (?=creatures?\b)|\bthat's (attacking or blocking|attacking|blocking)$/))) {
    if (!combatOk) return null;
    f.combat = COMBAT[m[1] ?? m[2]];
  }
  // mana value: "with mana value 2 or less", "... or greater", "with mana value 3" (exact), and X as paid for the spell
  // ("with mana value x or less", "with mana value x": maxMv / minMv 'X', resolved with the X chosen, src/engine/interact.js)
  const mvNum = w => (w === 'x' ? 'X' : +w);
  if ((m = cut(/\bwith mana value (\d+|x) or (less|greater)\b/))) f[m[2] === 'less' ? 'maxMv' : 'minMv'] = mvNum(m[1]);
  else if ((m = cut(/\bwith mana value (\d+|x)(?= |$)/))) { f.minMv = mvNum(m[1]); f.maxMv = mvNum(m[1]); }
  // "with mana value equal to the number of charge counters on ~": a count, worked out when the removal resolves
  else if ((m = t.match(/\bwith mana value equal to (.+)$/)) && countSpec(m[1])) { cut(/\bwith mana value equal to (.+)$/); f.minMv = f.maxMv = countSpec(m[1]); }
  if ((m = cut(/\bwith (power|toughness) (\d+|x) or (less|greater)\b/))) f[`${m[3] === 'less' ? 'max' : 'min'}${m[1] === 'power' ? 'Power' : 'Toughness'}`] = mvNum(m[2]);
  // "that was dealt damage this turn": damaged (approximated in src/engine/interact.js)
  if (cut(/\bthat was dealt damage this turn$/)) f.damaged = true;
  // "permanent that's one or more colors": any colored permanent (colors: all five, any of them)
  if (cut(/\bthat's one or more colors$/)) f.colors = ['white', 'blue', 'black', 'red', 'green'];
  if ((m = cut(new RegExp(`\\bwith(out)? (${KEYWORDS})$`)))) f[m[1] ? 'noKeyword' : 'keyword'] = m[2];
  if (cut(/\bnonland\b/)) f.nonland = true;
  if (cut(/\bnonbasic\b/)) f.nonbasic = true;
  if (cut(/\bnontoken\b/)) f.nontoken = true;
  if (cut(/\bnonlegendary\b/)) f.nonlegendary = true;
  if (cut(/^tapped\b/)) f.tapped = true;      // "target tapped creature"
  while ((m = cut(new RegExp(`\\bnon(${TYPES.join('|')})\\b`)))) (f.nonTypes ??= []).push(m[1]);
  while ((m = cut(new RegExp(`\\bnon(${COLORS})\\b`)))) (f.nonColors ??= []).push(m[1]);
  // a creature type left out: "non-Zombie creature" (written with a hyphen; "non-outlaw" names a group of types, not read)
  if ((m = t.match(/\bnon-([a-z]+) (?=creatures?\b)/)) && m[1] !== 'outlaw') {
    cut(/\bnon-[a-z]+ /);
    f.nonSubtypes = [m[1].charAt(0).toUpperCase() + m[1].slice(1)];
  }
  // colors in front: "blue permanent", "white or blue creature" (any of them)
  if ((m = cut(new RegExp(`^((?:${COLORS})(?:(?:,| or|, or) (?:${COLORS}))*)\\b`)))) f.colors = m[1].split(/,? or |, /);
  const words = t.replace(/\b(?:and\/or|or|and)\b/g, ',').split(/[,\s]+/).filter(Boolean).map(w => w.replace(/s$/, ''));
  if (!words.length || !words.every(w => TYPES.includes(w) || w === 'permanent' || SUBTYPES[w])) return null;
  const sub = words.filter(w => SUBTYPES[w]).map(w => SUBTYPES[w]);
  if (sub.length) f.subtypes = [...new Set(sub)];
  f.types = words.includes('permanent') ? ['permanent'] : [...new Set(words.filter(w => TYPES.includes(w)))];
  return f;
}
// Graveyard hate (kind graveyard): cards leave a graveyard for exile (or the bottom of their owner's library), so their
// owner can't reuse them. → { kind: 'graveyard', scope, cards, count, single, to } or null
//   scope: card (target cards in graveyards; single: all from one graveyard) | player (one player's graveyard, the
//          one that loses the most) | theirs (every other player's) | all (every player's, yours too)
//   cards: { types (any of them), nonTypes } for card types, or null (any card)
// "exile target card from a graveyard", "exile up to three target cards from a single graveyard", "you may exile target
// creature card from a graveyard", "exile a card from a graveyard", "exile two target cards from an opponent's
// graveyard", "put target card from a graveyard on the bottom of its owner's library", "exile target player's
// graveyard", "exile each opponent's graveyard", "exile all graveyards", "exile all creature cards from target player's
// graveyard". (Cards from your own graveyard are a cost or part of another effect, not hate: not read.)
const CARD_TYPES = ['creature', 'artifact', 'enchantment', 'planeswalker', 'land', 'battle', 'instant', 'sorcery'];
function cardFilterOf(what) {
  if (!what) return null;
  const words = what.replace(/\b(?:and\/or|or|and)\b/g, ',').split(/[,\s]+/).filter(Boolean);
  const f = {};
  for (const w of words) {
    const non = w.match(/^non-?(\w+)$/);
    if (non && CARD_TYPES.includes(non[1])) (f.nonTypes ??= []).push(non[1]);
    else if (CARD_TYPES.includes(w)) (f.types ??= []).push(w);
    else return undefined;
  }
  return f;
}
function graveyardHate(s) {
  const t = s.replace(/^you may /, '');
  let m;
  const N = '(?:a|an|one|two|three|four|five|six|seven)';
  if ((m = t.match(new RegExp(`^(?:exile|put) (?:(up to ${N}|${N}) )?(?:other )?(target )?(?:([a-z ,/-]+?) )?cards? from (a|a single|an opponent's|target opponent's|target player's) graveyard( on the bottom of its owner's library)?$|^exile (?:(up to ${N}|${N}) )?(?:other )?(target )?(?:([a-z ,/-]+?) )?cards? from graveyards$`)))) {
    const head = m[1] ?? m[6], target = m[2] ?? m[7], what = m[3] ?? m[8], from = m[4] ?? 'graveyards';
    if (/^put/.test(t) && !m[5]) return null;
    if (!target && head && !/^(?:a|an|one)$/.test(head)) return null;      // "exile two cards from a graveyard": not targeted, not read
    const cards = cardFilterOf(what);
    const c = cards !== undefined && (head ? num(head.replace(/^up to /, '')) : 1);
    if (c) return { kind: 'graveyard', scope: 'card', cards, ...(c > 1 ? { count: c } : {}), ...(from !== 'a' && from !== 'graveyards' ? { single: true } : {}), ...(m[5] ? { to: 'bottom' } : {}) };
  }
  if (/^exile (?:target player's|target opponent's) graveyard$/.test(t)) return { kind: 'graveyard', scope: 'player', cards: null };
  if (/^exile (?:each opponent's graveyard|all opponents' graveyards|any number of target players' graveyards|any number of target opponents' graveyards)$/.test(t)) return { kind: 'graveyard', scope: 'theirs', cards: null };
  if (/^exile (?:all graveyards|each player's graveyard|all cards from all graveyards)$/.test(t)) return { kind: 'graveyard', scope: 'all', cards: null };
  if ((m = t.match(/^exile all ([a-z ,/-]+?) cards from (target player's|target opponent's|each opponent's|all opponents'|all) graveyards?$/))) {
    const cards = cardFilterOf(m[1]);
    if (!cards) return null;
    return { kind: 'graveyard', scope: /^target/.test(m[2]) ? 'player' : m[2] === 'all' ? 'all' : 'theirs', cards };
  }
  return null;
}
// "up to two target creatures", "two target artifacts", "up to one target ...": the count (1 when not said)
const countOf = m => (m ? num(m.replace(/^up to /, '')) : 1);

const grantsOf = t => (/protection/.test(t) ? ['hexproof'] : t.split(' and '));

// A spot removal with a life rider for you ("~ deals 3 damage to any target and you gain 3 life", "destroy target
// creature an opponent controls and you gain 4 life", "..., where x is ..."): the removal part is read; the life is
// gained by its own gainLife effect (src/profile/auto.js), so it is not in the interaction.
const LIFE_RIDER = /^(.+?),? and you gain (\w+) life(,? where x is .+)?$/;
// Spot removal of an attack trigger aimed at the player attacked: "destroy target creature defending player controls",
// "tap target creature defending player controls" → the interactionOf reading with filter.defending (the target is one
// of the permanents of the player the attacker attacks, src/engine/effects.js). Only for text of an attack trigger;
// "each creature defending player controls" is not read here.
// player: who the trigger points at - "defending player" in an attack trigger, "that player" in a "deals combat damage to
// a player" trigger (the player dealt damage, also a defending player). An edict aimed at that player ("that player
// sacrifices a creature of their choice") is read the same way: scope edict with filter.defending (only that player
// sacrifices).
export function defendingInteraction(text, player = 'defending player') {
  const t = text.trim();
  const edict = new RegExp(`^${player} sacrifices\\b`);
  if (edict.test(t)) {
    const i = interactionOf(t.replace(edict, 'target opponent sacrifices'));
    return i?.scope === 'edict' ? { ...i, filter: { ...i.filter, defending: true } } : null;
  }
  if (!t.includes(`${player} controls`)) return null;
  // every creature of that player: "~ deals 1 damage to each creature defending player controls", "tap all creatures
  // defending player controls" → the reading of "... your opponents control" (scope theirs), only that player's
  const each = new RegExp(`\\b(each creature|all creatures) ${player} controls\\b`);
  if (each.test(t)) {
    const w = interactionOf(t.replace(each, (m, what) => `${what} your opponents control`));
    return w?.scope === 'theirs' && !['counter', 'protect', 'graveyard'].includes(w.kind) ? { ...w, filter: { ...w.filter, defending: true } } : null;
  }
  const i = interactionOf(t.replace(new RegExp(`\\b${player} controls\\b`, 'g'), 'an opponent controls'));
  return i && i.scope === 'one' && !['counter', 'protect', 'graveyard'].includes(i.kind) ? { ...i, filter: { ...i.filter, defending: true } } : null;
}
// Removal of the permanent a trigger is about, without a target: "destroy that creature", "exile it" in "whenever ~ deals
// combat damage to a creature" → { kind, scope: 'one', ref: 'subject', filter: {} } (the engine takes ctx.subject;
// hexproof doesn't stop it). The reference goes through readReference (ctx: the ability's, with its moment): null when
// it doesn't point at the subject. "At end of combat" is read as at once: the creature was dealt its damage already,
// only a first-strike fight differs (it would still deal its regular damage). In a block moment "that creature" is the
// other creature in the block: "~ deals 1 damage to that creature" → kind damage, n 1; there "at end of combat" is after
// the combat damage, not read.
export function subjectInteraction(text, ctx) {
  const t = text.trim().replace(/\.$/, '');
  const late = / at end of combat$/.test(t);
  if (late && ctx.when !== 'damagesCreature') return null;
  const s = t.replace(/ at end of combat$/, '');
  let m = s.match(/^(destroy|exile) (.+)$/);
  if (m) return readReference(m[2], ctx)?.ref === 'subject' ? { kind: m[1], scope: 'one', ref: 'subject', filter: {} } : null;
  // (an attacking creature, ctx.attacker: also "~ deals damage equal to its power to that creature", the card's power)
  const own = ctx.attacker && s.match(/^~ deals damage equal to its power to (.+)$/);
  if (own) return readReference(own[1], ctx)?.ref === 'subject' ? { kind: 'damage', scope: 'one', ref: 'subject', filter: { types: ['creature'] }, n: { count: 'power', of: 'self' } } : null;
  m = s.match(/^(?:~|it) deals (\w+) damage to (.+)$/);
  const n = m && num(m[1]);
  return n && readReference(m[2], ctx)?.ref === 'subject' ? { kind: 'damage', scope: 'one', ref: 'subject', filter: { types: ['creature'] }, n } : null;
}
// Damage to a player and that player's creatures: "~ deals 10 damage to target player and each creature (and planeswalker)
// they control / that player controls", "... target player or planeswalker and each creature that player or that
// planeswalker's controller controls" → the creatures part, a damage wipe of one player's creatures (filter.defending:
// the player the ability's damage hit, hitPlayer; src/engine/effects.js drain with setsDefender). The damage to the player is read
// by the drain patterns (src/profile/read/life.js). Only where the engine resolves the drain and the wipe as one ability
// (a trigger or loyalty ability: src/profile/auto.js triggerRemoval); "each creature and planeswalker": the creatures.
const PLAYER_AND_CREATURES = /^(?:~|it) deals (\w+) damage to target (?:player|opponent)(?: or planeswalker)? and each creature(?: and (?:each )?planeswalker)? (?:they control|that player controls|that player or that planeswalker's controller controls)$/;
export function playerAndCreatures(text) {
  const m = text.trim().replace(/[.,]$/, '').match(PLAYER_AND_CREATURES);
  const n = m && num(m[1]);
  return n ? { kind: 'damage', scope: 'theirs', filter: { types: ['creature'], defending: true }, n, hitPlayer: true } : null;
}
// "~ deals 1 damage to each opponent and each creature (and planeswalker) they control / your opponents control": the
// creatures part (the damage to the opponents is a drain, src/profile/read/life.js) → "~ deals 1 damage to each
// creature your opponents control". ("each creature and each opponent": no drain reads the opponents there, not read.)
const OPPONENTS_AND_CREATURES = /^((?:~|it) deals? (?:\w+) damage to )each opponent and each creature(?: and (?:each )?planeswalker)? (?:they|your opponents) control((?:,? where x is .+)?)$/;
export function interactionOf(text) {
  const both = text.trim().replace(/[.,]$/, '').match(OPPONENTS_AND_CREATURES);
  if (both) return interactionOf(`${both[1]}each creature your opponents control${both[2]}`);
  // "~ deals 2 damage to each creature and each opponent / each player": the creatures part (the players' part is a drain,
  // src/profile/read/life.js)
  const all = text.trim().replace(/[.,]$/, '').match(/^((?:~|it) deals? (?:\w+) damage to each (?:other )?creature(?: without flying| with flying)?) and each (?:opponent|player)((?:,? where x is .+)?)$/);
  if (all && !(/ x damage /.test(all[1]) && / and each player/.test(text))) return interactionOf(`${all[1]}${all[2]}`);
  const s = text.trim().replace(/[.,]$/, '');
  const r = s.match(LIFE_RIDER);
  if (r) {
    const i = interactionOf(r[1] + (r[3] ?? ''));
    return i && i.scope === 'one' && ['damage', 'destroy', 'exile', 'bounce', 'tuck'].includes(i.kind) ? i : null;
  }
  // "~ deals 4 damage to any target and 2 damage to you": the damage to you is its own loseLife (src/profile/read/life.js)
  const self = s.match(/^(.+? damage to any (?:other )?target) and \w+ damage to you$/);
  if (self) { const i = interactionOf(self[1]); return i?.orPlayer ? i : null; }
  let m;
  // counterspells (full games, the stack): "counter target spell", "counter target noncreature spell", "... unless its
  // controller pays {3}" (spells: the types it may counter; any: every spell)
  if (/^counter target (?:activated or triggered|triggered|activated) ability(?: you don't control)?$/.test(s)) return { kind: 'counter', scope: 'spell', spells: 'ability' };
  if ((m = s.match(/^counter target (?:(noncreature|creature|instant or sorcery|instant|sorcery|artifact|enchantment|artifact or enchantment|creature or planeswalker|legendary) )?spell(?: unless its controller pays \{(\d+)\})?$/))) {
    return { kind: 'counter', scope: 'spell', spells: m[1] ?? 'any', ...(m[2] ? { unless: +m[2] } : {}) };
  }
  // protection (a response to removal on the stack): "target creature you control gains hexproof and indestructible until
  // end of turn", "permanents you control gain indestructible until end of turn", "all permanents you control phase out",
  // "... gains protection from the color of your choice" (as hexproof against that removal)
  if ((m = s.match(/^(?:up to one )?(?:another )?target (creature|permanent|artifact or creature|nonland permanent)(?: you control)? gains (hexproof|indestructible|hexproof and indestructible|indestructible and hexproof|protection from the color of your choice|protection from each color|(?:deathtouch|first strike|double strike|lifelink|trample|flying) and (?:hexproof|indestructible))(?: until end of turn)?$/))) {
    // (a keyword that comes with the protection - "gains deathtouch and indestructible" - is not part of it)
    return { kind: 'protect', scope: 'one', filter: filterOf(m[1]) ?? { types: ['permanent'] }, grants: grantsOf(m[2].replace(/^(?:deathtouch|first strike|double strike|lifelink|trample|flying) and /, '')) };
  }
  // our own bounce: "return target creature you control to its owner's hand", "return another target permanent you control
  // to its owner's hand" - in response to removal it takes the target out of the way (bounce: true; cast again later)
  if ((m = s.match(/^return (?:up to one )?(?:another |other )?target (creature|permanent|artifact or creature|nonland permanent) you control to its owner's hand$/))) {
    return { kind: 'protect', scope: 'one', filter: filterOf(m[1]), grants: [], bounce: true };
  }
  if ((m = s.match(/^(?:other )?(creatures|permanents|nonland permanents) you control gain (hexproof|indestructible|hexproof and indestructible|indestructible and hexproof)(?: until end of turn)?$/))) {
    return { kind: 'protect', scope: 'all', filter: filterOf(m[1]), grants: grantsOf(m[2]) };
  }
  if (/^(?:all|any number of target)(?: nonland)? permanents you control phase out$/.test(s)) return { kind: 'protect', scope: 'all', filter: { types: ['permanent'] }, grants: ['phased'] };
  // graveyard hate (before spot removal: "exile target card from a graveyard" is no permanent)
  const gy = graveyardHate(s);
  if (gy) return gy;
  // spot removal: "destroy target creature", "exile target nonland permanent an opponent controls (until ~ leaves ...)"
  // (several targets: "destroy up to two target artifacts and/or enchantments", count; one target otherwise)
  const spot = (kind, head, what, extra = {}) => {
    const c = countOf(head);
    const filter = c && filterOf(what, !['tap', 'noBlock'].includes(kind));
    return filter ? { kind, scope: 'one', filter, ...(c > 1 ? { count: c } : {}), ...extra } : null;
  };
  const T = "[a-z0-9 ,/'-]+?";
  if ((m = s.match(new RegExp(`^(destroy|exile) (?:(up to (?:one|two|three|four|five)|one|two|three) )?(?:another |other )?target (${T})(?: until ~ leaves the battlefield)?$`)))) {
    return spot(m[1], m[2], m[3]);
  }
  // wipes: "destroy all creatures", "exile all nonland permanents", "destroy all artifacts and enchantments",
  // "destroy each nonland permanent with mana value 2 or less", "destroy all creatures your opponents control"
  if ((m = s.match(new RegExp(`^(destroy|exile) (?:all|each) (${T}(?: with mana value equal to [a-z0-9 ,/'~+-]+?)?)$`)))) {
    const filter = !onePlayers(m[2]) && filterOf(m[2]);
    return filter ? { kind: m[1], scope: theirs(m[2]) ? 'theirs' : 'all', filter } : null;
  }
  // bounce: "return target creature to its owner's hand", "return up to two target creatures to their owners' hands"
  if ((m = s.match(new RegExp(`^return (?:(up to (?:one|two|three|four|five)|one|two|three) )?(?:another |other )?target (${T}) to (?:its owner's hand|their owners?'s? hands?)$`)))) {
    return spot('bounce', m[1], m[2]);
  }
  // tapping down: "tap target creature (an opponent controls)", "tap up to two target creatures", "tap target artifact or
  // creature", "... and put three stun counters on it" / ", then put a stun counter on it" (stun: that many), "tap all
  // creatures your opponents control" (only creatures are worth tapping: src/engine/interact.js)
  if ((m = s.match(new RegExp(`^tap (?:(up to (?:one|two|three|four|five)|one|two|three) )?(?:another )?target (${T})(?:,? (?:and|then) put (a|an|one|two|three|four|five) stun counters? on (?:it|them|each of them))?$`)))) {
    const r = spot('tap', m[1], m[2], m[3] ? { stun: num(m[3]) } : {});
    return r && (r.filter.types.includes('creature') || r.filter.types.includes('permanent')) ? r : null;
  }
  // "target creature can't block this turn", "up to two target creatures can't block this turn", "one or two target
  // creatures can't block this turn", "target creature an opponent controls / with power 2 or less can't block this turn":
  // kind noBlock, a tap that doesn't tap (only creatures block); "creatures (without flying / your opponents control) can't
  // block this turn": every other player's (ours don't block in our own turn). ("can't block ~ this turn", only this
  // attacker, and "for as long as ..." are not read.)
  if ((m = s.match(new RegExp(`^(?:(up to (?:one|two|three|four|five)|one or two|one|two|three) )?(?:another )?target (${T}) can't block this turn$`)))) {
    const r = spot('noBlock', m[1]?.replace(/^one or two$/, 'two'), m[2]);
    return r && r.filter.types.includes('creature') && !r.filter.subtypes ? r : null;
  }
  if ((m = s.match(new RegExp(`^(?:all )?(creatures(?: ${T})?) can't block this turn$`))) && !onePlayers(m[1]) && !/\byou control\b/.test(m[1])) {
    const filter = filterOf(m[1]);
    return filter && filter.types.length === 1 && filter.types[0] === 'creature' && !filter.subtypes ? { kind: 'noBlock', scope: 'theirs', filter } : null;
  }
  if (/^tap all creatures (?:your opponents control|you don't control)$/.test(s)) return { kind: 'tap', scope: 'theirs', filter: { types: ['creature'] } };
  if (/^tap all creatures target (?:player|opponent) controls$/.test(s)) return { kind: 'tap', scope: 'player', filter: { types: ['creature'] } };
  // a tuck: "put target creature on top of its owner's library" (they draw it again), "... on the bottom of ..." (gone)
  if ((m = s.match(new RegExp(`^put (?:another )?target (${T}) on (top|the bottom) of its owner's library$`)))) {
    return spot('tuck', null, m[1], { to: m[2] === 'top' ? 'top' : 'bottom' });
  }
  // damage: "~ deals 3 damage to target creature (or planeswalker)", "to any target" (a creature or a player: orPlayer), "to each creature",
  // "to target creature with flying", "to target creature an opponent controls", "to each creature without flying"
  // (a planeswalker or battle in the target: a creature here; "and each player": the creatures part)
  // X: "~ deals X damage to any target" (n 'X': the X paid for the spell, src/engine/interact.js; read only on a card with
  // {X} in its mana cost, src/profile/auto.js tableInteraction), "..., where X is the number of Dragons you control" (n: a
  // count, src/profile/amounts.js, worked out when the removal is planned). An X damage to players too ("and each player")
  // is not read: there the players' part is the point of the card.
  // "~ deals damage equal to <count> to any target", "~ deals damage to any target equal to <count>" (any count the count
  // reader reads; n: the count, worked out when it is planned; "the sacrificed creature's power": the permanent sacrificed
  // as a cost, carried to the effect as ctx.sacrificed)
  if ((m = s.match(/^(?:~|it) deals damage (?:equal to (.+?) to any (?:other )?target|to any (?:other )?target equal to (.+))$/))) {
    const spec = countSpec(m[1] ?? m[2]);
    return spec ? { kind: 'damage', scope: 'one', filter: { types: ['creature'] }, n: spec, orPlayer: true } : null;
  }
  // "~ deals damage equal to <count> to target creature / to each creature ...": the same as "~ deals x damage to ...,
  // where x is <count>"
  const eq = s.match(/^(~|it) deals damage equal to (.+?) to ((?:up to one )?(?:another |other )?target .+|each .+)$/);
  // ("that card's mana value": a card an earlier part of the ability chose, not carried here: unread)
  const eqSpec = eq && !/\bthat (?:card|spell)'s\b/.test(eq[2]) ? countSpec(eq[2]) : null;
  if (eq && !eqSpec) return null;
  const whereX = eq ? null : s.match(/^(.*?),? where x is (.+)$/);
  const xSpec = eq ? eqSpec : whereX ? countSpec(whereX[2]) : null;
  if (whereX && !xSpec) return null;
  const d = eq ? `${eq[1]} deals x damage to ${eq[3]}` : whereX ? whereX[1] : s;
  if ((m = d.match(new RegExp(`^(?:~|it) deals? (\\w+) damage to (any target|any other target|(?:up to one )?(?:another |other )?target (${T})|each (${T})(?: and each planeswalker)?(?: and each player)?)$`)))) {
    const n = m[1] === 'x' ? (xSpec ?? 'X') : !whereX && num(m[1]);
    if (!n) return null;
    if (m[1] === 'x' && /and each player$/.test(m[2])) return null;
    // ("any target": a creature or a player, orPlayer - chosen when it happens, src/engine/interact.js anyTarget)
    if (/^any/.test(m[2])) return { kind: 'damage', scope: 'one', filter: { types: ['creature'] }, n, orPlayer: true };
    const what = m[3] ?? m[4];
    if (m[4] && onePlayers(what)) return null;
    const filter = filterOf(what, !!m[3]);
    if (!filter?.types.includes('creature') || filter.subtypes || !filter.types.every(t => ['creature', 'planeswalker', 'battle'].includes(t))) return null;
    filter.types = ['creature'];
    return { kind: 'damage', scope: m[3] ? 'one' : theirs(what) ? 'theirs' : 'all', filter, n };
  }
  // -N/-N: "target creature gets -3/-3 until end of turn", "all creatures get -2/-2", "creatures your opponents control get -1/-1"
  if ((m = s.match(/^(target creature gets|all creatures get|each creature gets|creatures your opponents control get) -(\d+)\/-(\d+) until end of turn$/))) {
    const scope = /^target/.test(m[1]) ? 'one' : /opponents/.test(m[1]) ? 'theirs' : 'all';
    return { kind: 'minus', scope, filter: { types: ['creature'] }, n: +m[3] };
  }
  // a static -N/-N on the other players' creatures: "creatures your opponents control get -2/-2", "creatures you don't
  // control get -1/-1": a one-sided sweep of the ones it kills when it enters (`permanent`; a creature that comes later
  // is not shrunk)
  if ((m = s.match(/^(?:each creature your opponents control gets|creatures (?:your opponents control|you don't control) get) -(\d+)\/-(\d+)$/)) && +m[2] > 0) {
    return { kind: 'minus', scope: 'theirs', filter: { types: ['creature'] }, n: +m[2], permanent: true };
  }
  // an aura on a creature of the other players: "enchanted creature gets -2/-2", "... gets -3/-2 and can't block", "...
  // gets -1/-1 for each swamp you control" (n: the toughness part or the count; -N/-0 is no removal). It lasts as long as
  // the aura: `permanent`, as -1/-1 counters
  if ((m = s.match(/^enchanted creature gets -(\d+|x)\/-(\d+|x)(?: for each (.+?))?(?: and can't block)?$/))) {
    if (m[3]) { const spec = m[1] === '1' && m[2] === '1' ? countSpec(m[3]) : null; return spec ? { kind: 'minus', scope: 'one', filter: { types: ['creature'] }, n: spec, permanent: true } : null; }
    return /^\d+$/.test(m[2]) && +m[2] > 0 ? { kind: 'minus', scope: 'one', filter: { types: ['creature'] }, n: +m[2], permanent: true } : null;
  }
  // -N/-M on one creature, also until your next turn (what it kills dies at once, so the duration doesn't matter): "up to
  // one target creature gets -2/-1 until your next turn", "target creature an opponent controls gets -4/-2 until end of
  // turn" (n: the toughness part; -N/-0 is no removal)
  if ((m = s.match(/^(?:up to one )?target creature(?: (?:an opponent controls|you don't control))? gets -(\d+)\/-(\d+) until (?:end of turn|your next turn)$/)) && +m[2] > 0) {
    return { kind: 'minus', scope: 'one', filter: { types: ['creature'] }, n: +m[2] };
  }
  // -N/-N with a count or a narrower subject: "target creature an opponent controls gets -2/-2 until end of turn",
  // "up to one target creature gets -x/-x until end of turn" (n 'X': the X paid, as damage), "..., where x is <count>",
  // "target creature gets -1/-1 until end of turn for each swamp you control" (n: the count), "each non-zombie creature
  // gets -x/-x until end of turn, where x is ...", "all nonartifact creatures get -1/-1 ...". (-N/-0 is no removal, and a
  // creature "other than ~" is not read.)
  if ((m = s.match(/^(?:until end of turn, )?(?:up to one )?(?:(target) creature(?: (?:an opponent controls|you don't control))?|(?:all|each) (?:(non-?[a-z]+) )?creatures?(?: (your opponents control))?|creatures (your opponents control)) gets? -(\d+|x)\/-(\d+|x) until end of turn(?:( for each .+)|(, where x is .+))?$/))) {
    if (m[5] !== m[6]) return null;
    let n = /^\d+$/.test(m[5]) ? +m[5] : null;
    const tail = m[7] ?? m[8];
    if (tail) {
      const spec = countSpec(tail.replace(/^, /, '').replace(/^ /, ''));
      if (!spec || (n !== null && (m[8] || n !== 1))) return null;     // ("-2/-2 for each ..." is not read; where x with a number isn't)
      if (m[7] && n === null) return null;
      n = spec;
    } else if (n === null) n = 'X';
    const filter = { types: ['creature'] };
    if (m[2]) {
      const w = m[2].replace(/^non-?/, '');
      if (['artifact', 'enchantment', 'land'].includes(w)) filter.nonTypes = [w];
      else if (['white', 'blue', 'black', 'red', 'green'].includes(w)) filter.nonColors = [w];
      else filter.nonSubtypes = [w.charAt(0).toUpperCase() + w.slice(1)];
    }
    const scope = m[1] ? 'one' : m[3] || m[4] ? 'theirs' : 'all';
    return { kind: 'minus', scope, filter, n };
  }
  // -1/-1 counters on a creature of the other players: "put a -1/-1 counter on target creature" (shrinks or kills a small one,
  // for good: the same as -N/-N here; a creature we control is not the target the pilot would choose)
  if ((m = s.match(/^put (a|an|one|two|three|four) -(\d+)\/-\2 counters? on (?:up to one )?target creature(?: (?:an opponent controls|you don't control))?$/))) {
    return { kind: 'minus', scope: 'one', filter: { types: ['creature'] }, n: +m[2] * num(m[1]), permanent: true };
  }
  // edicts: "each opponent sacrifices a creature", "target opponent sacrifices a creature" (their choice: the least they lose)
  // ("each player sacrifices": you too, the one you mind least); what they sacrifice is any filter filterOf reads ("a
  // nontoken creature", "a land", "an artifact or enchantment"), not a count
  if ((m = s.match(/^(each opponent|target opponent|target player|each other player|each player) sacrifices (?:a|an) ([a-z ,-]+?)(?: of their choice)?$/))) {
    const filter = filterOf(m[2]);
    return filter ? { kind: 'destroy', scope: m[1] === 'each player' ? 'edict-all' : /^each/.test(m[1]) ? 'edict-each' : 'edict', filter } : null;
  }
  // fight: "target creature you control fights target creature you don't control": our strongest creature against theirs
  if (/^(?:it )?fights? (?:up to one )?target creature (?:you don't control|an opponent controls)$/.test(s)) return { kind: 'fight', scope: 'one', filter: { types: ['creature'] } };
  // a one-sided fight: "target creature you control deals damage equal to its power to target creature (or planeswalker)
  // you don't control", "... to another target creature", "... to target creature with flying" (kind fight, bite: ours
  // takes no damage back; a planeswalker in the target is a creature here, as for damage). A creature of one subtype
  // ("target <subtype> you control") is not read.
  if ((m = s.match(new RegExp(`^target creature you control deals damage equal to its power to (?:up to one )?(?:another |other )?target (${T})$`)))) {
    const filter = filterOf(m[1]);
    if (!filter?.types.includes('creature') || filter.subtypes || !filter.types.every(t => ['creature', 'planeswalker'].includes(t))) return null;
    filter.types = ['creature'];
    return { kind: 'fight', scope: 'one', filter, bite: true };
  }
  return null;
}
