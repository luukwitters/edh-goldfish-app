// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { parseCondition } from '../conditions.js';
import { countSpec } from '../amounts.js';
import { num, SUBJECT_WHENS } from './shared.js';
import { parseToken } from '../tokens.js';

// triggers whose event has an amount ("put that many +1/+1 counters on ...": the life gained, the damage dealt)
const AMOUNT_WHENS = ['youGainLife', 'countersPut', 'combatDamage', 'dealtDamage', 'opponentLosesLife', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'youCombatDamageEach'];

// counters: entering with them, putting, doubling and moving them, Role tokens, counters on the permanent itself
export function readCounters(sent) {
  const { s, ctx, go } = sent;
  // --- time counters on suspended cards and permanents (rule 702.62): "remove two time counters from target permanent or
  // suspended card", "put two time counters on each permanent with a time counter on it and each suspended card",
  // "choose a suspended card you own and remove that many time counters from it" (op: remove | put; scope: one | each |
  // own; a suspended card whose last one goes is cast, src/engine/effects.js)
  go(/(remove|put) (a|an|one|two|three|four|five|x|that many) time counters? (?:from|on) (target permanent(?: you control)?(?: with a time counter on it)? or suspended card(?: you own)?|each permanent(?: with a time counter on it)? and each suspended card|target suspended card(?: you own)?)(?![\w'])/g, m => ({
    do: 'timeCounters', op: m[1], n: m[2] === 'that many' ? { count: 'eventAmount' } : m[2] === 'x' ? 'X' : num(m[2]) ?? 1, scope: /^each/.test(m[3]) ? 'each' : 'one' }));
  go(/choose a suspended card you own and (remove|put) (that many|a|an|one|two|three) time counters? (?:from|on) it/g, m => ({
    do: 'timeCounters', op: m[1], n: m[2] === 'that many' ? { count: 'eventAmount' } : num(m[2]) ?? 1, scope: 'own' }));
  // time travel (rule 701.56): for each suspended card you own and each permanent you control with a time counter on it,
  // add or remove one ("time travel three times": that many)
  go(/(?<![\w'])time travel(?: (two|three) times| twice)?(?=$|[.,;])/g, m => ({ do: 'timeTravel', n: m[1] ? num(m[1]) : /twice/.test(m[0]) ? 2 : 1 }));
  // --- "each other angel you control enters with an additional +1/+1 counter on it (for each angel you already control)"
  // ("each dragon you control": itself included; "two additional", "a number of additional ... equal to ~'s power". A rider
  // about the creature itself, "and as a mutant in addition to its other types", stays unread)
  go(/^(each other|each|other) (.+?) you control( of the chosen type)? (?:enters?|enter) with (an|two|three|x|a number of) additional \+1\/\+1 counters? on (?:it|them)(?: for each ([^.,]+?)|,? (equal to|where x is) ([^.,]+?))?(?=$| and as an? )/g, m => {
    const on = parseSubject(`${m[2]}${m[3] ?? ''} you control`);
    const phrase = m[5] ?? m[7];
    if (!on || /^(?:x|a number of)$/.test(m[4]) !== !!m[6]) return null;
    const per = phrase ? countSpec(phrase.replace(/ you already control$/, ' you control')) : null;
    // ("that creature's power" isn't the source's; only counts about the board or the source itself)
    if (phrase && (!per || per.of === 'subject')) return null;
    const times = num(m[4]);
    return { do: 'othersEnterWithCounters', kind: '+1/+1', on: { ...on, ...(m[1] === 'each' ? {} : { another: true }) },
      n: per ? { ...per, ...(per.count === 'permanents' ? { excludeSubject: true } : {}), ...(m[5] && typeof times === 'number' && times > 1 ? { mult: times } : {}) } : times };
  });
  // prepare cards: "~ enters prepared", "(then if ..., ) ~ becomes prepared" (the spell and its cost are filled in from the
  // card's other face, see the faces below)
  go(/^~ enters prepared$/g, () => ({ when: 'etb', do: 'prepared' }));
  go(/~ becomes prepared$/g, () => ({ do: 'prepared' }));
  // --- "~ enters with three +1/+1 counters on it", "enters with X charge counters", "a charge counter for each time it was kicked"
  go(/~ enters (?:the battlefield )?with (a|an|one|two|three|four|five|six|x|\w+) (?:additional )?([a-z+\/0-9-]+) counters? on it(?: for each time it was kicked)?(?:,? (if|for each|where x is) ([^.,;]+?))?(?=$|[.,;])/g, m => {
    // ... "if you attacked this turn" / "for each creature that died this turn" / ", where X is the number of ...": a condition
    // or a count the engine reads as it enters (parseCondition, countSpec); one it can't read leaves the phrase unread
    let extra = {};
    if (m[3]) {
      if (m[3] === 'if') { const c = parseCondition(m[4]); if (!c) return null; extra = { condition: c }; }
      else { const per = countSpec(m[4]); if (!per) return null; extra = { n: per }; }
    }
    return { do: 'entersWithCounters', kind: m[2], n: /for each time it was kicked/.test(m[0]) ? 'kicked' : m[1] === 'x' ? 'X' : num(m[1]) ?? 1, ...extra };
  });
  // "~ enters with a number of +1/+1 counters on it equal to <count>"
  go(/~ enters with a number of ([a-z+\/0-9-]+) counters on it equal to ([^.,;]+?)(?=$|[.,;])/g, m => {
    const per = countSpec(m[2]);
    return per && !per.of ? { do: 'entersWithCounters', kind: m[1], n: per } : null;
  });
  // --- counter keywords. Bolster N (rule 701.39): a creature of ours with the least toughness; support N (701.41): each of
  // up to N other target creatures (a spell has no "other"); "fabricate N" (702.123) and "~ endures N" (701.63): counters on
  // the creature or tokens, whichever is worth more; outlast is an activated ability (auto.js keywordLine)
  // ("bolster X, where X is ...": a count; one it can't read stays unread)
  // (not inside a granted "...", and not the other branch of a choice or condition: "otherwise, put ...", "if you don't, ...")
  const elsewhere = m => (s.slice(0, m.index).match(/"/g) ?? []).length % 2 === 1 || /^(?:otherwise|if (?:you|it|they) (?:don't|doesn't)),? /.test(s);
  const amount = w => (w !== 'x' ? num(w) : /\bwhere x is\b/.test(s) ? whereX() : 'X');
  const whereX = () => { const m = s.match(/\bwhere x is ([^.;]+?)(?= and |[.,;]|$)/); return m ? countSpec(m[1]) : null; };
  const WHERE = '(?:,? where x is [^.;,]+)?';
  go(new RegExp(`(?<![\\w'])bolster (\\d+|x)${WHERE}(?=$|[.,;]| and | then )`, 'g'), m => {
    const n = elsewhere(m) ? null : amount(m[1]);
    return n === null ? null : { do: 'putCounters', kind: '+1/+1', n, target: 'least', filter: { type: 'creature' } };
  });
  go(/(?<![\w'])support (\d+|x)(?=$|[.,;]| and | then )/g, m => ({ do: 'putCounters', kind: '+1/+1', n: 1, target: 'best', count: m[1] === 'x' ? 'X' : num(m[1]),
    ...(ctx?.isSpell ? { filter: { type: 'creature' } } : { which: { types: ['creature'], another: true } }) }));
  go(/(?:(?<=^|, |and |then )(~|it|that creature) endures) (\d+|x)(?:,? where x is [^.;,]+)?(?=$|[.,;]| and )/g, m => {
    const n = amount(m[2]);
    // (the creature itself; "that creature endures" in a moment whose subject is that creature)
    const subject = m[1] !== '~' && SUBJECT_WHENS.includes(ctx?.when);
    if (n === null || (m[1] === 'that creature' && !subject)) return null;
    return { do: 'countersOrTokens', n, ...(subject ? { to: 'subject' } : {}), tokens: 1, token: parseToken('create a 1/1 white spirit creature token').profile, size: true };
  });
  // "distribute three +1/+1 counters among one, two, or three / any number of / up to two target creatures (you control)":
  // how they are divided is the pilot's choice (effects.js putCounters: distribute); count: the most targets
  go(/distribute (?:up to )?(two|three|four|five|six|seven|x|that many) \+1\/\+1 counters among (?:(one or two|one, two, or three|any number of|up to (\w+)) )?((?:other )?target [a-z][a-z' ,\/-]*?)(?:,? where x is [^.;,]+)?(?=$|[.,;]| and (?!\/)| then )/g, m => {
    const n = m[1] === 'that many' ? (AMOUNT_WHENS.includes(ctx?.when) ? { count: 'eventAmount' } : null) : amount(m[1]);
    const on = parseSubject(m[4].replace(/\btarget /, ''));
    if (on?.types && on.subtypes && / and\/or /.test(m[4])) on.either = true;     // ("vehicles and/or creatures")
    const count = m[2] === 'one or two' ? 2 : m[2] === 'one, two, or three' ? 3 : m[3] ? num(m[3]) : m[2] ? null : 1;
    if (n === null || !on || (m[3] && typeof count !== 'number')) return null;
    return { do: 'putCounters', kind: '+1/+1', n, distribute: true, target: 'best', ...(count ? { count } : {}), which: on };
  });
  // --- counters on other permanents: "put two +1/+1 counters on target creature you control", "... on each other elf you
  // control", "... on each of up to two target creatures" (several targets: the best `count` of ours). The subject is read
  // by parseSubject; one it doesn't read ("that entered this turn", "you don't control") stays unread. Harmful counters
  // (-1/-1, stun) on a target anyone may control are interaction, not ours; "x ..., where x is" is a count of its own.
  // A count of its own: "put X +1/+1 counters on ..., where X is <count>", "put a number of +1/+1 counters on ... equal to
  // <count>", "put a number of +1/+1 counters equal to ~'s power on ..."; "that creature's power" after a target or "each"
  // is that of the creature that gets them (of: 'target'). One it can't read leaves the text unread.
  // Untargeted "a creature you control": the same choice. "each creature target player controls": we choose ourselves
  // (only counters that help). "attacking", "that entered this turn": checked as they are put (attacking / entered).
  const put = (m, { n: word, kind, how, obj, tail, where }) => {
    if (elsewhere(m)) return null;
    const HARM = /^-|^stun$/;
    const several = how.match(/up to (\w+)/)?.[1] ?? how.match(/^each of (?!up to)(?:any number of|(\w+))/)?.[1];
    const anyNumber = /any number of/.test(how);
    let count = several ? num(several) : anyNumber ? 99 : null;
    if (several && count === null) return null;
    // ("each of up to X target creatures": X as paid, or a count)
    const whereIs = where ? countSpec(where) : null;
    if (where && /^the exiled card's /.test(where) && !SUBJECT_WHENS.includes(ctx?.when)) return null;     // (no card the engine remembers)
    if (where && !whereIs) return null;
    if (word === 'x' && !where && /\bwhere x is (?:that creature's|its) /.test(s)) return null;
    if (count === 'X') { if (where && word === 'x') return null; count = whereIs ?? 'X'; }
    // (time counters "on ... or / and each suspended card": timeCounters, above)
    if (kind === 'time' && /^ (?:or|and each) suspended card/.test(s.slice(m.index + m[0].length))) return null;
    // "... on target creature for each elf you control": the amount is a count
    const fe = obj.match(/^(.+?) for each (.+)$/);
    const per = fe && num(word) !== null && num(word) !== 'X' ? countSpec(`for each ${fe[2]}`) : null;
    if (fe && (!per || tail)) return null;
    let subj = (fe ? fe[1] : obj).replace(/\bcreature or vehicle\b/, 'creature');
    const each = how === 'each', state = {};
    if (each && /^creatures? target player controls$/.test(subj)) { if (HARM.test(kind)) return null; subj = 'creature you control'; }
    subj = subj.replace(/^((?:other )?)attacking /, (_, o) => { state.attacking = true; return o; }).replace(/ that entered(?: the battlefield)?(?: under your control)? this turn$/, () => { state.entered = true; return ''; });
    const on = parseSubject(subj);
    if (!on) return null;
    const target = each ? 'each' : 'best';
    if ((target === 'best' || state.attacking || state.entered) && !on.yours && HARM.test(kind)) return null;
    // ("a creature" that nobody targets, of anyone: only with "you control")
    if (/^an?(?:other)?$/.test(how) && !on.yours) return null;
    if (/(?:^| )other /.test(how) || /^another/.test(how)) on.another = true;
    let n = per ? (num(word) > 1 ? { ...per, mult: num(word) * (per.mult || 1) } : per) : word === 'x' && count !== whereIs ? whereIs ?? 'X' : word === 'that many' ? (AMOUNT_WHENS.includes(ctx?.when) ? { count: 'eventAmount' } : null) : num(word) ?? 1;
    if (word === 'a number of') n = tail ? countSpec(tail) : null;
    if (n === null || (tail && word !== 'a number of')) return null;
    // (the power of "that creature" / "it": of the one that gets them, not of the event's)
    const said = tail ?? where ?? '';
    if (n?.of === 'subject' && /^(?:that creature's|its) /.test(said)) n = { ...n, of: 'target' };
    // a plain type ("target creature", "each artifact you control") keeps the type filter
    const keys = Object.keys(on).filter(k => k !== 'yours');
    const plain = keys.length === 1 && on.types?.length === 1 && ['creature', 'artifact', 'permanent'].includes(on.types[0]);
    return { do: 'putCounters', kind, n, target, ...(count === 99 || typeof count === 'object' && count || count === 'X' || count > 1 ? { count } : {}), ...state,
      ...(plain || (!keys.length && /^permanents?\b/.test(subj)) ? { filter: { type: on.types?.[0] ?? 'permanent' } } : { which: on }) };
  };
  const HOW = "(each of (?:any number of|up to \\w+|\\w+)(?: other)? target|up to \\w+(?: other)? target|another target|target|each|another(?= [a-z ]*you control)|an?(?= [a-z ]*you control))";
  const KIND = '([+-]\\d\\/[+-]\\d|[a-z]+)', OBJ = "((?:[a-z]+, )+(?:or|and\\/or) [a-z]+(?: you control)?(?: that entered the battlefield this turn| that entered this turn)?|[a-z][a-z' \\/-]*?)", END = '(?=$|[.;:]|,(?! (?:where|or|and) )|,? and (?!\\/)|,? then | until )';
  // "put a number of +1/+1 counters equal to <count> on <object>", "... on <object> equal to <count>"
  go(new RegExp(`put a number of ${KIND} counters equal to ([^.,;]+?) on ${HOW} ${OBJ}${END}`, 'g'), m => put(m, { n: 'a number of', kind: m[1], tail: m[2], how: m[3], obj: m[4] }));
  go(new RegExp(`put a number of ${KIND} counters on ${HOW} ${OBJ} equal to ([^.,;]+?)${END}`, 'g'), m => put(m, { n: 'a number of', kind: m[1], how: m[2], obj: m[3], tail: m[4] }));
  go(new RegExp(`put (that many|\\w+) ${KIND} counters? on ${HOW} ${OBJ}(?:, where x is ([^.;]+?))?${END}`, 'g'), m => put(m, { n: m[1], kind: m[2], how: m[3], obj: m[4], where: m[5] }));
  // counters of our own: "double the number of +1/+1 counters on ~ / each creature you control", "put its counters on target
  // creature you control" (all kinds, as it dies or leaves), "move a +1/+1 counter from ~ onto target creature"
  // ("on target creature (you control)", "each kind of counter on target permanent / up to two target ... you control": kind
  // absent, count: so many targets)
  go(/double the number of (?:([+-]\d\/[+-]\d|[a-z]+) counters|each kind of counter) on (~|each creature you control|(?:any number of |up to (\w+) )?target ([a-z][a-z ,\/]*?))(?=$|[.;]|, then | and (?!\/)| until )/g, m => {
    if (!m[4]) return { do: 'doubleCounters', ...(m[1] ? { kind: m[1] } : {}), target: m[2] === '~' ? 'self' : 'each' };
    const on = parseSubject(m[4]), count = m[3] ? num(m[3]) : /^any number/.test(m[2]) ? 99 : 1;
    return on && typeof count === 'number' ? { do: 'doubleCounters', ...(m[1] ? { kind: m[1] } : {}), target: 'best', ...(count > 1 ? { count } : {}), which: on } : null;
  });
  // player counters (rule 122.1): "you get an experience counter" (countSpec: "experience counters you have")
  go(/(?<![\w'])you get (an|two|three|\w+) experience counters?(?=$|[.,;]| and )/g, m => ({ do: 'playerCounter', kind: 'experience', n: num(m[1]) ?? 1 }));
  go(/put its counters on target creature you control/g, () => ({ do: 'moveCounters', filter: { type: 'creature' } }));
  go(/move (a|an|one|two|three|\w+) ([+-]\d\/[+-]\d|[a-z]+) counters? from (?:~|this \w+) onto target creature/g, m => ({ do: 'moveCounters', kind: m[2], n: num(m[1]) ?? 1, remove: true, filter: { type: 'creature' } }));
  // --- Role tokens (rule 303.7): an Aura token with fixed rules text. Cursed (an opponent's creature) is not ours; the others
  // on our own creature are a lasting +1/+1 (Young Hero's counter on attack is read as the same buff; ward, scry on attack
  // and the drain when the Role leaves are not valued). "up to one target": the best creature of ours, or none.
  go(/create an? (royal|wicked|sorcerer|monster|young hero|virtuous) role token attached to (?:up to one )?(another target creature you control|target creature you control|other target creature you control|another target creature|target creature|that creature|it)(?![\w'])/g, m => {
    if (m[1] === 'virtuous' || (s.slice(0, m.index).match(/"/g) ?? []).length % 2) return null;   // (not inside a granted "...")
    if (m[2] === 'that creature' || m[2] === 'it') return { upgrade: 'countersOnRef', kind: '+1/+1', n: 1, ref: m[2], target: !!(ctx?.targetBefore || /\btarget\b/.test(s.slice(0, m.index))), text: m[0], role: m[1] };
    return { do: 'putCounters', kind: '+1/+1', n: 1, target: 'best', role: m[1], ...(/^(?:another|other)/.test(m[2]) ? { which: { types: ['creature'], yours: true, another: true } } : { filter: { type: 'creature' } }) };
  });
  go(/\bproliferate\b/g, () => ({ do: 'proliferate' }));
  // --- counters on the permanent itself ("put a landmark counter on it", "if there are three or more ... counters on it")
  // "on it", "on that creature", "on them": what "it" is depends on the rest of the ability - an upgrade, read in
  // applyEffects (target: a target was named before it in this ability)
  // the permanent an Equipment or Aura is attached to (rule 301.5, 303.4): "put a +1/+1 counter on equipped creature (if
  // it's red)"; nothing happens while it is attached to nothing. (Not -1/-1 and the like: an Aura that shrinks the creature
  // it enchants is put on an opponent's creature, which the engine doesn't do.)
  go(/put (a|an|one|two|three) (\+\d\/\+\d|[a-z]+) counters? on (?:equipped|enchanted) creature(?: if it's (white|blue|black|red|green))?(?![\w'])/g, m =>
    ({ do: 'addCounter', kind: m[2], n: num(m[1]) ?? 1, to: 'attached', ...(m[3] ? { condition: { attachedColor: m[3] } } : {}) }));
  go(/put (that many|a|an|one|two|three|\w+) ([+-]\d\/[+-]\d|[a-z]+) counters? on (it|~|this \w+|that creature|that token|those creatures|those tokens|them|each of them|him|her)(?![\w'])(?: (for each [^,.;]+))?/g, m => {
    const kind = m[2];
    // "... on it for each creature your opponents control": a count (one it can't read stays unread)
    const per = m[4] && num(m[1]) === 1 ? countSpec(m[4]) : null;
    if (m[4] && !per) return null;
    const n = per ?? (m[1] === 'that many' ? 'variable' : num(m[1]) ?? 1);
    if (/^(?:~|this )/.test(m[3])) return { do: 'addCounter', kind, n };
    // a target earlier in this sentence ("tap target creature and put a stun counter on it", "exile target creature and put
    // two time counters on it"): read with that sentence's rule, unless the sentence put something onto the battlefield
    const before = s.slice(0, m.index);
    if (/\btarget\b/.test(before) && !/\bto the battlefield\b|\bonto the battlefield\b|\bcreate\b|\bgain control\b/.test(before)) return null;
    return { upgrade: 'countersOnRef', kind, n, ref: m[3], target: !!(ctx?.targetBefore || /\btarget\b/.test(before)), text: m[0] };
  });
  // --- removing named counters from the permanent itself ("remove an ice counter from ~", "you may remove a charge counter
  // from ~", "remove all flood counters from it"): what it counts goes down; "when ~ has no ice counters on it" (a state
  // trigger, Game.removeCounters) and "then if it has no task counters on it" read it
  go(/(?:you may )?remove (a|an|one|two|three|four|five|all) ([a-z]+) counters? from (~|it|this \w+)(?![\w'])/g, m =>
    (m[2] === 'loyalty' || (/^you may remove/.test(s) && /^(?:if|when) you do, /.test(ctx?.next ?? '')) ? null : { do: 'removeCounter', kind: m[2], n: m[1] === 'all' ? 'all' : num(m[1]) ?? 1 }));
  // "return target creature card from your graveyard to the battlefield with a finality counter on it": the card the effect
  // put onto the battlefield enters with them (finality, rule 122.1h: it is exiled instead of dying, Game.leave)
  go(/(?<=\b(?:to|onto) the battlefield(?: [a-z' ]+?)?) with (a|an|one|two|three) ([+-]\d\/[+-]\d|[a-z]+) counters? on (it|them)(?![\w'])/g, m =>
    ({ upgrade: 'countersOnRef', kind: m[2], n: num(m[1]) ?? 1, ref: m[3], target: false, text: m[0].trim() }));
  // "then if it has no task counters on it, destroy ~" / "if there are no charge counters on ~, ...": what follows only then
  go(/(?:then )?if (?:there are no ([a-z]+) counters on (?:~|it)|(?:it|~) has no ([a-z]+) counters on it),?/g, m => ({ upgrade: 'noCounters', kind: m[1] ?? m[2] }));
  go(/(?:then )?if (?:there are|it has|~ has) (\w+) or more ([a-z]+) counters on (?:it|~)?,?(?: remove those counters,?)?/g, m => ({
    upgrade: 'counters', n: num(m[1]), kind: m[2], consume: /remove those counters/.test(m[0]) }));

}
