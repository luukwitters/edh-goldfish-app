// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { countSpec } from '../amounts.js';
import { num, OPP_WHENS } from './shared.js';

// the trigger moments whose event is damage dealt, where "that much" is that damage
const DAMAGE_EVENTS = ['combatDamage', 'dealtDamage'];
// life: the opponents' (drain, burn, punishers) and your own
// the moments with a card or permanent of their own ("that spell", "that creature")
const SUBJECT_EVENTS = ['youCast', 'permanentEnters', 'creatureDies', 'permanentLeaves', 'youDiscard', 'youSacrifice'];
export function readLife(sent) {
  const { s, ctx, go, out } = sent;
  // "whenever a creature ... attacks you, its controller loses 2 life": the attacking player
  if (ctx.when === 'attacksYou') go(/(?:its|that creature's) controller loses (\w+) life/g, m => ({ do: 'drain', who: 'subject', n: num(m[1]) ?? 1 }));
  // the player attacked, in an attack or becomes-blocked trigger and in "whenever a creature you control attacks" (the
  // player that creature attacks: ctx.defender): "it deals 1 damage to defending player", "~ deals 1 damage to the
  // player or planeswalker it's / that creature is attacking", "... equal to the number of artifacts you control" (a
  // count the count reader reads; at a planeswalker the player is dealt the damage)
  if (['attack', 'becomesBlocked', 'youAttack'].includes(ctx.when)) {
    const ATTACKED = "(?:defending player|the player or planeswalker (?:it's|that creature is) attacking)";
    // (x only with "where x is ...", which the sentence reader turns into a count; an x paid or tapped for is not read)
    go(new RegExp(`(?:~ |it |that creature )?deals? (\\w+) damage to ${ATTACKED}(?= *$|[.,])`, 'g'), m => num(m[1]) == null || (num(m[1]) === 'X' && !/where x is/.test(s)) ? null : { do: 'drain', who: 'defender', damage: true, n: num(m[1]) });
    go(new RegExp(`(?:~ |it |that creature )?deals? damage (?:equal to (the number of [^.,]+?) to ${ATTACKED}|to ${ATTACKED} equal to (the number of [^.,]+?))(?= *$|[.,])`, 'g'), m => {
      const spec = countSpec(m[1] ?? m[2]);
      return spec ? { do: 'drain', who: 'defender', damage: true, n: spec } : null;
    });
  }
  // "whenever ~ deals combat damage to an opponent, it deals that much damage to each other opponent": every opponent
  // but the one dealt the damage (ctx.defender)
  if (ctx.when === 'combatDamage') go(/(?:~ |it )?deals? (\w+|that much) damage to each other opponent(?=$|[.,])/g, m => {
    const n = m[1] === 'that much' ? 'variable' : num(m[1]);
    return n == null || n === 'X' ? null : { do: 'drain', damage: true, who: 'others', n };
  });
  // "whenever an opponent draws a card, ~ deals 1 damage to that player": the opponent who did it (oppEvent below; "whenever
  // an opponent becomes the monarch": that opponent)
  if (OPP_WHENS.includes(ctx.when) || ctx.when === 'becomesMonarch') {
    go(/(?:~ |it )?deals? (\w+) damage to (?:that player|them)(?! or)/g, m => num(m[1]) == null ? null : { do: 'drain', who: 'that', damage: true, n: num(m[1]) });
    go(/(?:that player|they) loses? (\w+) life/g, m => num(m[1]) == null ? null : { do: 'drain', who: 'that', n: num(m[1]) });
  }
  // opponents' life (C2): "each opponent loses 2 life", "~ deals 3 damage to each opponent / target opponent / target player"
  // ("any target" stays removal: interaction)
  const N = '(\\w+|x|that much)';
  // a life loss or damage to players of a count: "target opponent loses life equal to the number of elves you control",
  // "~ deals damage to each opponent equal to your devotion to red", "~ deals damage equal to the number of goblins you
  // control to target player"; only a count the count reader reads (an unread one leaves the text unread). "the number of
  // creatures they control" after one target opponent is that opponent's (the one with the most); a count of each
  // opponent's own permanents for each opponent ("that player controls") is not read.
  const PLAYERS = '(each opponent|each other player|target opponent|target player)';
  const counted = (who, count, damage) => {
    const one = !/each/.test(who);
    const c = one ? count.replace(/ (?:they control|that player controls)$/, ' target opponent controls') : count;
    const spec = /\bthat player\b|\bthey\b|\btheir\b/.test(c) ? null : countSpec(c);
    // ("that card's mana value", "its power" here is the event's card or creature: "that spell" in a cast trigger; a card
    // an earlier sentence revealed or returned is not known, so that text stays unread)
    if (spec?.of === 'subject' && !SUBJECT_EVENTS.includes(ctx.when)) return null;
    return spec ? { do: 'drain', who: one ? 'one' : 'each', n: spec, ...(damage ? { damage: true } : {}) } : null;
  };
  go(new RegExp(`${PLAYERS} loses? life equal to ([^.,]+?)(?=$|[.,])`, 'g'), m => counted(m[1], m[2]));
  // the life loss at the end of an opponent's list: "target opponent sacrifices a creature of their choice, discards a
  // card, and loses 3 life" (the rest is the opponent's, table-only)
  go(/(?<=(?:^|[.,] )(target opponent|each opponent) [^.]*?),? and loses (\w+) life(?=$|[.,])/g, m => (num(m[2]) == null ? null : { do: 'drain', who: /each/.test(m[1]) ? 'each' : 'one', n: num(m[2]) }));
  out('opponents', /(?:(?<=^)|(?<=[.,] ))(?:target opponent|each opponent) [^.]*?(?=,? and loses \w+ life(?:$|[.,]))/g);
  // "~ deals 2 damage to each creature and each opponent": the opponents' part (the creatures' is the table's wipe,
  // src/profile/interaction.js); "each player" is each opponent and you
  go(/(?<=deals? (\w+) damage to each (?:other )?creature(?: without flying| with flying)? )and each (opponent|player)(?=$|[.,])/g, m => {
    // (X damage that also hits each player, you included, stays unread, as the X damage removal does)
    const n = m[1] === 'x' ? (m[2] === 'player' ? null : 'X') : num(m[1]);
    return n == null ? null : [{ do: 'drain', damage: true, who: 'each', n }, ...(m[2] === 'player' ? [{ do: 'loseLife', n }] : [])];
  });
  // "target creature you control deals damage equal to its power to each other creature and each opponent": the creature
  // chosen is our most powerful one, its power to each opponent (the creatures' part is the table's)
  go(/(?<=target creature you control deals damage equal to its power to each other creature )and each opponent(?=$|[.,])/g, () => ({ do: 'drain', damage: true, who: 'each', n: { count: 'greatestPower' } }));
  out('interaction', /target creature you control deals damage equal to its power to each other creature(?= and each opponent(?:$|[.,]))/g);
  // "~ deals 10 damage to an opponent chosen at random": one opponent
  go(/(?:~ |it )?deals? (\w+) damage to an opponent chosen at random(?=$|[.,])/g, m => (num(m[1]) == null ? null : { do: 'drain', damage: true, who: 'one', n: num(m[1]) }));
  // ("target player or planeswalker": in goldfish a player, as the burn below)
  const DMG_PLAYERS = '(each opponent|each other player|target opponent|target player)(?: or planeswalker|, planeswalker, or battle| or battle)?';
  go(new RegExp(`(?:~ |it |that creature |this creature )?deals? damage (?:equal to (?!(?:its|~'s|that creature's) power\\b)([^.,]+?) to ${DMG_PLAYERS}|to ${DMG_PLAYERS} equal to ([^.,]+?))(?=$|[.,])`, 'g'),
    m => counted(m[2] ?? m[3], m[1] ?? m[4], true));
  go(new RegExp(`(?:each opponent|each other player) loses? ${N} life(?: for each [^,.]+| equal to [^,.]+)?`, 'g'), m => ({ do: 'drain', who: 'each', n: /for each|equal to|that much/.test(m[0]) ? 'variable' : m[1] === 'x' ? 'X' : num(m[1]) ?? 1 }));
  go(new RegExp(`(?:target opponent|target player) loses ${N} life(?: for each [^,.]+| equal to [^,.]+)?`, 'g'), m => ({ do: 'drain', who: 'one', n: /for each|equal to|that much/.test(m[0]) ? 'variable' : m[1] === 'x' ? 'X' : num(m[1]) ?? 1 }));
  go(new RegExp(`(?:~ |it |that creature |this creature )?deals? ${N} damage to (each opponent|target opponent|target player|each other player)(?![a-z ]*or (?:planeswalker|creature|battle))(?: for each [^,.]+)?`, 'g'), m =>
    ({ do: 'drain', damage: true, who: /each/.test(m[2]) ? 'each' : 'one', n: /for each/.test(m[0]) || m[1] === 'that much' ? 'variable' : m[1] === 'x' ? 'X' : num(m[1]) ?? 1 }));
  // "~ deals 1 damage to each player": each opponent and you (damage to yourself is life loss, as below); a number only
  // ("each player who ...", "each player and each creature" are other wordings)
  // ("that much": the damage of a damage event, DAMAGE_EVENTS, which the sentence reader turns into the event's amount)
  go(/(?:~ |it |this creature )?deals? (\w+|that much) damage to each player(?=$|[.,])/g, m => { const n = m[1] === 'that much' ? (DAMAGE_EVENTS.includes(ctx.when) ? 'variable' : null) : num(m[1]);
    return n == null ? null : [{ do: 'drain', damage: true, who: 'each', n }, { do: 'loseLife', n }]; });
  // a permanent's burn ("whenever ..., ~ deals 1 damage to any target", pingers): in goldfish it goes to an opponent's face;
  // "any target" is a creature or a player (orCreature: chosen when it happens, src/engine/interact.js anyTarget).
  // An instant or sorcery with "any target" stays removal (interaction, with orPlayer): held for a creature or a kill.
  // "target opponent or planeswalker" is face damage for spells too.
  const burn = m => ({ do: 'drain', damage: true, who: 'one', n: /for each/.test(m[0]) || m[1] === 'that much' ? 'variable' : m[1] === 'x' ? 'X' : num(m[1]) ?? 1 });
  go(new RegExp(`(?:~ |it |that creature |this creature |they )?deals? ${N} damage to (?:target (?:opponent|player) or planeswalker|target (?:opponent|player), planeswalker, or battle|target player or battle)(?: for each [^,.]+)?`, 'g'), burn);
  if (!ctx.isSpell) go(new RegExp(`(?:~ |it |that creature |this creature |they )?deals? ${N} damage to (?:any target|any other target)(?: for each [^,.]+)?`, 'g'), m => ({ ...burn(m), orCreature: true }));
  // "~ deals 1 damage to any target and 1 damage to you": the damage to you is life loss (as "deals N damage to you" below)
  // "~ deals 4 damage to any target and 3 damage to each of up to two other targets": more burn, each a target of its own
  // (`other`: not a player this ability already hit; on a permanent, as the "any target" burn above)
  if (!ctx.isSpell) go(/(?<=damage to any target )and (\w+) damage to each of up to (two|three) other targets(?=$|[.,])/g, m =>
    (num(m[1]) == null ? null : Array.from({ length: num(m[2]) }, () => ({ do: 'drain', damage: true, who: 'one', n: num(m[1]), orCreature: true, other: true }))));
  go(/(?<=damage to any (?:other )?target )and (\w+) damage to you(?=$|[.,])/g, m => (num(m[1]) == null ? null : { do: 'loseLife', n: num(m[1]) }));
  // "~ deals damage equal to the number of creature tokens you control to any target": face damage of a count (to a player:
  // `counted` above)
  if (!ctx.isSpell) go(/(?:~ |it )?deals? damage equal to (the number of [^.]+?) to any target/g, m => {
    const spec = countSpec(m[1]);
    return spec ? { do: 'drain', who: 'one', n: spec, orCreature: true } : null;
  });
  // "~ deals damage equal to <count> to any target", "~ deals damage to any target equal to <count>": any count the count
  // reader reads (an unread count leaves the text unread; "the sacrificed creature's power" too: the permanent sacrificed
  // as a cost is not carried to the effect)
  if (!ctx.isSpell) go(/(?:~ |it )?deals? damage (?:equal to (?!the number of|(?:its|~'s|that creature's) power to)([^.,]+?) to any (?:other )?target|to any (?:other )?target equal to ([^.,]+))(?=$|[.,])/g, m => {
    const spec = /\bthe sacrificed\b/.test(m[1] ?? m[2]) ? null : countSpec(m[1] ?? m[2]);
    return spec ? { do: 'drain', damage: true, who: 'one', n: spec, orCreature: true } : null;
  });
  // "it deals damage equal to its power to any target" (a creature entering): face damage of that creature's power
  if (!ctx.isSpell) go(/(?:~ |it |that creature |they )?deals? damage equal to (?:its|~'s|that creature's) power to (?:any target|any other target|target opponent|target player|each opponent)(?! or planeswalker)/g, m => ({ do: 'drain', who: /each opponent/.test(m[0]) ? 'each' : 'one', n: { count: 'power', of: /~'s/.test(m[0]) ? 'self' : 'subject' }, ...(/any (?:other )?target/.test(m[0]) ? { orCreature: true } : {}) }));
  // "you lose life equal to its mana value" after a draw, a return or a removal: the mana value of the card the earlier
  // effect moved (count `of: 'last'`)
  go(/(?:^|(?<=[,.] |and |then ))(?:you )?(gain|lose) life equal to (?:its|that card's|that permanent's|that creature's) mana value(?=$|[.,])/g, m =>
    ({ do: m[1] === 'gain' ? 'gainLife' : 'loseLife', n: { count: 'mv', of: 'last' } }));
  // your own life total (C1): "you gain 3 life", "and gain 3 life"; "gains/loses" (third person) is another player (out of scope)
  go(/(?<!(?:opponent|player|controller|creature|it|they|that \w+) )(?:^|(?<=[,.] |and |then ))(?:you )?(gain|lose) (\w+|that much) life(?: equal to [^,.]+| for each [^,.]+)?/g, m =>
    ({ do: m[1] === 'gain' ? 'gainLife' : 'loseLife', n: /equal to|for each|that much/.test(m[0]) || (m[2] === 'x' && /where x is/.test(s)) ? 'variable' : m[2] === 'x' ? 'X' : num(m[2]) ?? 1 }));
  // "~ deals x damage to each opponent, where x is the number of artifacts you control", "each opponent loses x life,
  // where x is your devotion to <color>": the count phrase right after a damage to players or a life loss read above
  // belongs to it (the sentence reader turns the X into the count, auto.js settle); only
  // a count the count reader reads, so an unread count leaves the text out of scope ("any target" not: there the whole
  // text stays the table's removal, src/profile/interaction.js)
  go(/,? where x is ([^.]+)$/g, m => {
    const before = sent.goAt.find(g => g.b === m.index && g.items.some(e => e.do === 'drain' && e.n === 'X') && !/any (?:other )?target/.test(s.slice(g.a, g.b)));
    return before && countSpec(m[1]) ? true : null;
  });
  // a punisher: "each opponent loses 3 life unless that player sacrifices a nonland permanent of their choice or discards
  // a card", "~ deals 2 damage to that player unless they sacrifice a creature of their choice": the opponent may give a
  // card or a permanent instead (unless: { discard, sacrifice }, src/engine/effects.js drain)
  const GIVE = '(?:sacrifices? (?:a|an) ([a-z ]+?) of their choice|discards? (a|two|three) cards?)';
  go(new RegExp(`,? unless (?:that player|they) ${GIVE}(?: or ${GIVE})?(?=$|[.,])`, 'g'), m => {
    const before = sent.goAt.find(g => g.b === m.index && g.items.length === 1 && g.items[0].do === 'drain' && typeof g.items[0].n === 'number');
    const sac = m[1] ?? m[3], disc = m[2] ?? m[4];
    const filter = sac === 'nonland permanent' ? { nonland: true } : sac === 'creature' ? { types: ['creature'] } : sac === 'permanent' ? {} : null;
    if (!before || (sac && !filter)) return null;
    before.items[0].unless = { ...(sac ? { sacrifice: filter } : {}), ...(disc ? { discard: num(disc) } : {}) };
    // (the opponent's sacrifice or discard is not ours: an earlier reader's "sacrifice a creature" inside it goes)
    const inside = i => i >= m.index && i < m.index + m[0].length;
    for (let k = sent.found.length - 1; k >= 0; k--) if (inside(sent.found[k].i)) sent.found.splice(k, 1);
    for (let k = sent.goAt.length - 1; k >= 0; k--) if (inside(sent.goAt[k].a)) sent.goAt.splice(k, 1);
    return true;
  });
  // "~ deals 2 damage to you": damage to yourself is life loss in goldfish (pain lands are read separately, painOf)
  go(/(?:~ |it |this creature |this land |this artifact )?deals (\w+|that much) damage to you(?! or| and (?:each|target|any|another|other))\b/g, m => m[1] === 'that much' && !DAMAGE_EVENTS.includes(ctx.when) ? null : ({ do: 'loseLife', n: m[1] === 'x' ? 'X' : num(m[1]) ?? 'variable' }));
  out('life', /(?:~ |it )?deals \w+ damage to you\b/g);
  out('life', /(?:you |its controller |target player |that player |each player )?(?:gains?|loses?) (?:\w+ |that much )?life(?: equal to [^,.]+| for each [^,.]+)?/g);
  out('life', /pay \w+ life/g);
}
