// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { num, SAC_TYPES, OR_INSTEAD, parseAdd } from './shared.js';

// costs and card flow: additional costs, draw, discard, mill, scry and surveil, Treasures, keyword actions
export function readFlow(sent) {
  const { s, go } = sent;
  // --- costs and card flow
  // (a list of types is one choice: "sacrifice a creature or enchantment"; an alternative to the cost, "or pay {2}", "or
  // discard a card", is read but never taken: always paying the first cost is the conservative side, orInstead)
  go(new RegExp(`as an additional cost to cast this spell, discard (\\w+) cards?${OR_INSTEAD}`, 'g'), m => ({ do: 'discard', n: num(m[1]), asCost: true, ...(m[2] ? { orInstead: m[2] } : {}) }));
  go(new RegExp(`as an additional cost to cast this spell, sacrifice (?:an?|\\w+) (${SAC_TYPES}(?:,? or (?:an? )?${SAC_TYPES})*|[a-z ]+?)${OR_INSTEAD}(?= or|\\.|,|$)`, 'g'), m => ({ do: 'sacrifice', what: m[1].trim().replace(/ or an? /g, ' or '), asCost: true, ...(m[2] ? { orInstead: m[2] } : {}) }));
  go(/(?<!then |and )discard (\w+) cards?(?=[,.]? ?(?:then )?draw)/g, m => ({ do: 'discard', n: num(m[1]), asCost: true }));
  go(/(?<!opponents? ?|that player ?|target player ?|target opponent ?|would ?)(?:^|[ ,]|you |each player )draws? (\w+) (?:additional )?cards?(?: for each [^,.]+| equal to [^,.]+)?/g,
    m => /for each opponent (?:who|that)/.test(m[0]) ? null
      : ({ do: 'draw', n: /discarded this way/.test(m[0]) ? 'discarded' : /for each|equal to/.test(m[0]) ? 'variable' : num(m[1]) ?? 1, ...(/each player /.test(m[0]) ? { who: 'each' } : {}) }));
  go(/then (?:you )?discards? (that many|\w+) cards?/g, m => (m[1] !== 'that many' ? { do: 'discard', n: num(m[1]) } : sent.ctx?.when === 'youAttack' ? { do: 'discard', n: 'variable' } : null));
  go(/as ~ enters, choose a (?:color|creature type|card type|basic land type)/g, () => true);
  go(/discard your hand|(?<!each player )discard all (?:the )?cards in your hand/g, () => ({ do: 'discard', n: 'hand' }));
  // "discard up to two cards, then draw that many cards": as many as it allows (the worst cards, then as many draws)
  go(/(?<!then |and )discard up to (\w+) cards?(?=,? then draw that many)/g, m => (num(m[1]) ? { do: 'discard', n: num(m[1]), upTo: true } : null));
  // connive: draw a card, then discard a card (the +1/+1 counter for a discarded nonland card is not modeled)
  go(/(?:~|it|he|she|(?:up to one )?target creature you control) connives(?! x)|you may have (?:~|it) connive/g, () => [{ do: 'draw', n: 1 }, { do: 'discard', n: 1 }]);
  // "choose two cards in your hand drawn this turn. For each of those cards, pay 4 life or put the card on top": assumed one of each
  go(/(?:if you do, )?choose two cards in your hand drawn this turn/g, () => ({ do: 'putBack', n: 1 }));
  go(/^for each of those cards, pay 4 life or put the card on top of your library/g, () => true);
  go(/put (\w+) cards? from your hand on top of your library(?: in any order)?/g, m => ({ do: 'putBack', n: num(m[1]) }));
  go(/(?:^|, |and |then )(?:you )?mills? (\w+) cards?/g, m => ({ do: 'mill', n: num(m[1]), who: 'self' }));
  go(/each player mills (\w+) cards?/g, m => ({ do: 'mill', n: num(m[1]), who: 'each' }));
  go(/surveil (\w+)/g, m => ({ do: 'surveil', n: num(m[1]) }));
  go(/\bscry (\w+)/g, m => ({ do: 'scry', n: num(m[1]) }));
  // "each player creates X treasure tokens" includes you
  // "create a tapped treasure token": usable from our next untap step on (tapped: true)
  go(/(?:for each [^,]+, )?(?:you |each player )?creates? (that many|\w+) (tapped )?treasure tokens?(?: for each [^,.]+)?/g, m => (m[1] === 'that many' && (!sent.ctx?.when || sent.ctx.when === 'resolve')) || /(?:its controller|that player|target (?:opponent|player)|each opponent|an opponent) $/.test(s.slice(0, m.index)) ? null
    : { ...(num(m[1]) === 'X' && !/for each/.test(m[0]) && !/where x is/.test(s) ? { do: 'treasure', n: 'X' }     // X as paid
    : /for each/.test(m[0]) || num(m[1]) === 'X' || m[1] === 'that many'
    ? { do: 'treasure', n: 'variable', note: /opponent|this way|that player/.test(s)
      ? 'Number of treasures depends on opponents; usually 0 in goldfish.'
      : 'Number of treasures varies (X): not modeled exactly.' }
    : { do: 'treasure', n: num(m[1]) }), ...(m[2] ? { tapped: true } : {}) });
  go(/untap up to (\w+) lands/g, m => ({ do: 'untapLands', n: num(m[1]) }));
  // goad (rule 701.38): until your next turn the creature attacks each combat if able, and a player other than you if able
  go(/^goad (each creature target (?:player|opponent) controls|target creature(?: an opponent controls| you don't control)?)$/g, m => ({ do: 'goad', who: /each/.test(m[1]) ? 'player' : 'one' }));
  go(/^(?:~|it|target creature you control) explores$/g, () => ({ do: 'explore' }));
  go(/^adapt (\d+)$/g, m => ({ do: 'adapt', n: +m[1] }));
  go(/^manifest (?:the top card of your library|dread)$/g, m => ({ do: 'manifest', dread: /dread/.test(m[0]) }));
  // cloak (rule 701.58): manifest with ward {2} (ward is the opponents' matter: not played)
  go(/^cloak the top card of your library$/g, () => ({ do: 'manifest', cloak: true }));
  go(/^monstrosity (\d+|x)$/g, m => ({ do: 'monstrosity', n: m[1] === 'x' ? 'X' : +m[1] }));
}

// card flow, second part (it runs after the layers): regeneration, investigate, mana bonuses, each-player discards, extra land drops, "add ..."
export function readFlowMore(sent) {
  const { ctx, go } = sent;
  // regeneration: "{B}: Regenerate ~" (a shield until end of turn: the next time it would be destroyed, it is tapped
  // and removed from combat instead, rule 701.15)
  go(/^regenerate (~|target creature(?: you control)?|it)$/g, m => ({ do: 'regenerate', who: /target/.test(m[1]) ? 'target' : 'self' }));
  go(/\binvestigate(?: (\w+) times)?/g, m => ({ do: 'investigate', n: m[1] ? num(m[1]) : 1 }));
  go(/create an? (?:food|clue|blood|map) token or an? treasure token/g, () => ({ do: 'treasure', n: 1, note: 'Choice between a treasure and another token: modeled as a treasure.' }));
  go(/(?:its controller|you) adds? an additional (\{\w\}|one mana of any (?:one )?color(?: [^.]*)?|one mana of the chosen color|one mana of any type that land produced)/g, m =>
    ({ do: 'landManaBonus', produces: /\{(\w)\}/.test(m[1]) ? [m[1].match(/\{(\w)\}/)[1].toUpperCase()] : ['W', 'U', 'B', 'R', 'G'], amount: 1 }));
  go(/each player discards (?:their|his or her) hand|each player discards all (?:the )?cards in (?:their|his or her) hand/g, () => ({ do: 'discard', n: 'hand', symmetric: true }));
  go(/each player discards (\w+) cards?/g, m => ({ do: 'discard', n: num(m[1]), symmetric: true }));
  go(/draws? that many cards(?: minus one| plus one)?/g, () => ({ do: 'draw', n: 'variable' }));
  go(/untap (?:up to one )?target (?:forest|land|island|swamp|mountain|plains)(?: you control)?/g, () => ({ do: 'untapLands', n: 1 }));
  go(/(?:then )?draws? cards equal to [^.,]+/g, m => ({ do: 'draw', n: /discarded this way/.test(m[0]) ? 'discarded' : 'variable' }));
  go(/you may play (\w+|an) additional lands? on each of your turns/g, m => ({ do: 'extraLand', n: num(m[1]) ?? 1 }));
  go(/you may play (\w+|an) additional lands? this turn/g, m => ({ do: 'extraLand', n: num(m[1]) ?? 1, thisTurn: true }));
  // (as a trigger on an opponent's action it gets that trigger's "when" and never happens in goldfish)
  go(/you may put a land card from your hand onto the battlefield/g, () => ({ do: 'extraLand', n: 1 }));
  go(/you have no maximum hand size/g, () => ({ do: 'noMaxHandSize' }));
  go(/you become the monarch/g, () => ({ do: 'monarch' }));
  // "target opponent becomes the monarch", "target player becomes the monarch" (the pilot picks itself), "you can't become
  // the monarch this turn"
  go(/(?:target|that) (opponent|player) becomes the monarch/g, m => ({ do: 'monarch', ...(m[1] === 'opponent' || /^that/.test(m[0]) ? { who: 'opponent' } : {}) }));
  go(/you can't become the monarch this turn/g, () => ({ do: 'noMonarchThisTurn' }));
  // the initiative (rule 725) and venturing into the dungeon (rule 701.49)
  go(/you take the initiative/g, () => ({ do: 'initiative' }));
  go(/venture into the dungeon/g, () => ({ do: 'venture', n: 1 }));
  go(/^add .+/g, m => { const a = parseAdd(m[0], ctx.identity); return a ? { do: 'addMana', ...a } : null; });

}
