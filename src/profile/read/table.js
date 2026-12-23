// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { num, FROZEN } from './shared.js';

// text a goldfish game does not play, recorded with its scope (interaction, combat, opponents, tokens, counters, other)
export function readTable(sent) {
  const { s, go, out } = sent;
  const SUBJ = "(?:(?:that|target|the) creature (?:you control )?|~ |it |they )?";
  // the stack (not simulated in v1: nobody casts spells at us): redirecting, copying-free "can't be countered", new targets
  out('interaction', /(?:you may )?change the target of target [^.]*|(?:you may )?choose new targets for target spell or ability|(?:the next |(?:white |blue |black |red |green |multicolored )?(?:creature |noncreature )?)?spells? (?:you control |you cast this turn )?can't be countered(?: this turn)?|if (?:that|the) spell is countered this way, [^.]*/g);
  // gift: the pilot never promises a gift to an opponent, so the "if the gift was promised" bonus never happens
  out('opponents', /^gift an? [a-z ]+$|^if the gift was promised, [^.]*/g);
  // "they" as a player who puts, reveals or searches: the owner or controller of a target, an opponent
  out('opponents', /(?:^|then |, )they (?:put|reveal|search|shuffle|mill|may copy)[^.]*/g);
  out('combat', /creatures without [a-z]+ can't block[^.]*|(?:one or two|up to (?:one|two|three)) target creatures? can't block[^.]*/g);
  // ward granted to your creatures: protection against opponents' spells
  out('interaction', /(?:other )?creatures you control have "ward[^"]*"/g);
  // protection against opponents' removal and damage: phasing out, a life total that can't change
  out('interaction', /(?:until (?:your next turn|end of turn), )?your life total can't change(?:,? and(?: you)?)?|(?:all |any number of target |up to one target |target )?(?:nonland )?(?:permanents|creatures?) (?:you control )?phases? out/g);
  // untapping during the other players' untap steps: for plays in their turns, which goldfish doesn't have
  out('opponents', /untap [^.]* during each other player's untap step/g);
  // the Duskmourn "Enduring" cycle: back as an enchantment when it dies, which only removal does in goldfish
  out('interaction', /^if it was a creature, return it to the battlefield under its owner's control$|^it's an enchantment$/g);
  // removal in other words: land destruction, "the owner of target permanent ...", creatures dealing damage to their controllers,
  // auras that turn a creature into something harmless
  out('interaction', /destroy target (?:nonbasic )?land(?! you control)[^.]*|the owner of target [^.]*|each creature deals \w+ damage to its controller|enchanted (?:creature|permanent) (?:is an?|loses all) [^.]*/g);
  out('combat', /goad [^.]*/g);
  // tapping down: the creatures a tap spell tapped stay tapped through their controller's next untap step (read with the
  // tap, src/profile/interaction.js: frozen), "tap all creatures your opponents control"
  out('interaction', new RegExp(`${FROZEN.source}|^tap all creatures (?:your opponents control|you don't control)$`, 'g'));
  out('interaction', new RegExp(`destroy all [^.]*|destroy those creatures|exile all [^.]*|${SUBJ}(?:deals? \\w+ damage|deals damage equal to [^.]+?) to each (?:other )?creature[^.]*|each creature (?:with [^.]*?)?(?:gets -|loses)[^.]*|all creatures get -[^.]*|creatures your opponents control get -[^.]*`, 'g'));
  // -N/-N on creatures of the other players: "target creature an opponent controls gets -2/-2 until end of turn (for each ...)",
  // "each non-zombie creature gets -x/-x until end of turn, where x is ..." (src/profile/interaction.js reads the count)
  out('interaction', /(?:(?:until end of turn, )?(?:up to one )?target creature (?:an opponent controls |you don't control )?|(?:all|each) non-?[a-z]+ creatures? )gets? -(\w+)\/-\1 until end of turn[^.]*/g);
  out('interaction', /put (?:a|an|one|two|three|four) -(\d+)\/-\1 counters? on (?:up to one )?target creature(?: (?:an opponent controls|you don't control))?(?![\w'])/g);
  out('interaction', /(?:destroy|exile|tap|untap) (?:(?:up to (?:one|\w+)|one|two|three|four|five) )?(?:other )?(?:another )?target (?!creature card|card)(?!(?:forest|land|island|swamp|mountain|plains)\b)(?![^.]*you control)[^.]*/g);
  out('interaction', new RegExp(`counter target [^.]*|(?:return|put) (?:up to one )?target (?:nonland )?(?:permanent|creature|artifact|enchantment|planeswalker|spell)(?! card)[^.]*|gain control of target [^.]*|target creature (?:gets -|fights)[^.]*|fights (?:another |up to one )target [^.]*|${SUBJ}deals? (?:\\w+|x) damage to (?:any target|target|each opponent|that player|any other target|up to)[^.]*|${SUBJ}deals damage equal to [^.]+? to (?:any target|target|another target|each opponent|that player|any other target)[^.]*|fights? target [^.]*|choose target creature you control`, 'g'));
  // (a permanent that is also the chosen creature type: it counts for its own type effects, not modeled)
  out('other', /^~ is the chosen type in addition to its other types$/g);
  out('other', /(?:when ~ leaves the battlefield, )?that creature's controller sacrifices it|if it's on the battlefield, it loses "[^"]*" and gains "[^"]*"(?: and)?/g);
  out('opponents', /(?:each opponent|target opponent|target player|each other player)s? (?:sacrifices?|discards?|reveals?|loses?|mills?|draws?|creates?|puts?|shuffles?|may|gains?|searches)[^.]*|(?<!(?:attacks?|creatures?|permanents?|artifacts?|lands?) )that player [^.]*|(?:its|that (?:creature|permanent|land)'s) controller (?:may |gains |creates |searches |reveals |loses |manifests |mills )[^.]*/g);
  out('tokens', /create (?:a|an|\w+|x) (?:tapped )?(?:\d+\/\d+|x\/x)[^.]*tokens?[^.]*|create (?:a|an|\w+) (?:food|clue|blood|map|gold|incubator|junk|shard)[^.]*tokens?/g);
  go(/\bamass (?:([a-z]+) )?(\w+|x)\b/g, m => ({ do: 'amass', n: m[2] === 'x' ? 'X' : num(m[2]) ?? 1, subtype: m[1] ?? null }));
  out('tokens', /amass [a-z]+ \w+/g);
  out('counters', /(?:put|with|enters with) (?:a|an|\w+|x) (?:additional )?(?:[+-]\d\/[+-]\d|\w+) counters? on [^.]*|proliferate|lore counter/g);
  out('combat', /target creature (?:gets \+|gains |can't be blocked)[^.]*|(?:all|other) creatures (?:gain|get) [^.]*|(?:as long as [^,]+, )?(?:other )?(?:[a-z]+ )?creatures you control (?:have|get|gain)(?! ")[^.]*|(?:[a-z]+s) you control (?:have|get|gain) (?!")[^.]*|(?:gets?|get) [+-]\w+\/[+-]\w+[^.]*|(?:has|have|gains?) (?:flying|trample|haste|menace|lifelink|deathtouch|vigilance|indestructible|hexproof|shroud|reach|first strike|double strike|protection)[^.]*|can't (?:be )?block(?:ed)?[^.]*|attacks? each combat[^.]*/g);
  // no-op wordings: shuffling after a search, the rest of a look on the bottom (dig does that), looking at a hand
  out('other', /if you search your library this way, shuffle|(?:then )?(?:put|shuffle) the rest (?:on|into) the bottom of (?:your|their) library in (?:a )?random order|(?:then )?each player who searched (?:their library )?this way shuffles|look at (?:target (?:player|opponent)|each opponent)'s hand/g);
  out('other', /this spell can't be countered|(?:it|they|a creature destroyed this way|creatures destroyed this way) can't be regenerated|can't be regenerated|then shuffle|you may shuffle|reveal (?:it|them|that card|those cards|the card)|equipped creature [^.]*|enchanted creature (?:gets|has|can't)[^.]*|attach [^.]*|the ring tempts you|you become the monarch|(?:when you do, )?choose (?:up to )?(?:one|two|three)(?: or more| or both)? ?—|this ability triggers only once each turn|, except [^.]*|^you may exile it$|^choose (?:one|two|both)$|if you control a commander as you cast this spell, you may choose both instead/g);
  out('combat', /you get an emblem with "[^"]*"?[^.]*/g);

}
