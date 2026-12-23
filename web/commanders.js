// Who can be the commander of a deck list: the deck-construction rules of the Commander variant, as plain functions
// over the card data (Scryfall fields: name, type_line, oracle_text, card_faces, power, color_identity).
//
// Comprehensive Rules (2026-09-25):
//   903.3     a legendary card that is (a) a creature card, (b) a Vehicle card, or (c) a Spacecraft card with
//             power/toughness boxes; 903.3a: or a card whose text says it can be your commander.
//   903.4     the deck's cards must be within the commander's color identity. Here the other way round: the deck's
//             identity is the union of every card in the list, and the commander(s) must cover exactly that.
//   702.124   partner abilities, each allowing two commanders, never combined with another kind (702.124f):
//             partner (both have it) · partner—[text] (both have the same one: Character select, Father & son,
//             Friends forever, Survivors) · partner with [name] (each names the other) · choose a Background (the
//             other is a legendary Background enchantment, which can't be a commander alone) · Doctor's companion
//             (the other is a legendary Time Lord Doctor creature with no other creature types).
// A double-faced card is judged by its front face.

export const COLORS = ['W', 'U', 'B', 'R', 'G'];
export const identityText = ids => COLORS.filter(c => ids.includes(c)).join('') || 'colorless';
const front = c => c.card_faces?.[0] ?? c;
const typeOf = c => front(c).type_line ?? c.type_line ?? '';
const textOf = c => front(c).oracle_text ?? c.oracle_text ?? '';
const identityOf = c => c.color_identity ?? [];
const same = (a, b) => a.length === b.length && a.every(x => b.includes(x));
const within = (a, b) => a.every(x => b.includes(x));
const key = s => s.toLowerCase();

// can this card be a commander on its own? → { ok, why }
export function leaderRule(card) {
  const type = typeOf(card);
  if (/can be your commander/i.test(textOf(card))) return { ok: true };
  if (!/\bLegendary\b/.test(type)) return { ok: false, why: 'not legendary' };
  if (/\bCreature\b/.test(type) || /\bVehicle\b/.test(type)) return { ok: true };
  if (/\bSpacecraft\b/.test(type)) return (front(card).power ?? card.power) != null ? { ok: true } : { ok: false, why: 'a Spacecraft without power/toughness' };
  if (/\bBackground\b/.test(type)) return { ok: false, why: 'a Background: only next to a commander with "choose a Background"' };
  return { ok: false, why: 'not a creature, Vehicle or Spacecraft' };
}

// the partner abilities on a card
export function pairing(card) {
  const lines = textOf(card).split('\n').map(l => l.replace(/\s*\([^)]*\)\s*$/, '').trim());
  const p = { partner: false, variants: [], with: null, background: false, companion: false };
  for (const l of lines) {
    const w = l.match(/^partner with (.+)$/i);      // (a name may hold a comma: the whole line)
    if (w) { p.with = w[1].trim(); continue; }
    for (const part of l.split(/,\s*/)) {
      const v = part.match(/^partner\s*[—-]\s*(.+)$/i);
      if (v) p.variants.push(key(v[1].trim()));
      else if (/^partner$/i.test(part)) p.partner = true;
      else if (/^friends forever$/i.test(part)) p.variants.push('friends forever');      // the older wording
      else if (/^choose a background$/i.test(part)) p.background = true;
      else if (/^doctor's companion$/i.test(part)) p.companion = true;
    }
  }
  const type = typeOf(card);
  p.isBackground = /\bLegendary\b/.test(type) && /\bEnchantment\b/.test(type) && /\bBackground\b/.test(type);
  p.isDoctor = /\bLegendary\b/.test(type) && /\bCreature\b/.test(type) && (type.split('—')[1] ?? '').trim() === 'Time Lord Doctor';
  p.canPair = p.partner || p.variants.length > 0 || !!p.with || p.background || p.companion || p.isDoctor;
  return p;
}

const nameMatches = (name, card) => [card.name, front(card).name].filter(Boolean).some(n => key(n) === key(name));

// may a and b be the deck's two commanders (each legal in its role)?
export function canPair(a, b) {
  if (a === b || a.name === b.name) return false;
  const pa = pairing(a), pb = pairing(b);
  const leader = c => leaderRule(c).ok;
  if (pa.background && pb.isBackground) return leader(a);
  if (pb.background && pa.isBackground) return leader(b);
  if (!leader(a) || !leader(b)) return false;
  if (pa.partner && pb.partner) return true;
  if (pa.variants.some(v => pb.variants.includes(v))) return true;
  if (pa.with && pb.with && nameMatches(pa.with, b) && nameMatches(pb.with, a)) return true;
  if (pa.companion && pb.isDoctor) return /\bCreature\b/.test(typeOf(a));
  if (pb.companion && pa.isDoctor) return /\bCreature\b/.test(typeOf(b));
  return false;
}

// The commander choices for a list. cards: the list's cards (card data, one entry per card).
// Returns { identity, leaders: [{ name, identity, alone, partners: [names] }], why (when there is no leader) }:
// a leader is a card that can be the first commander, alone (exactly the identity) or with one of its partners (the
// two together have exactly the identity).
export function commanderOptions(cards) {
  const identity = COLORS.filter(c => cards.some(x => identityOf(x).includes(c)));
  const fits = c => within(identityOf(c), identity);
  const leaders = [];
  for (const c of cards) {
    if (!leaderRule(c).ok || !fits(c)) continue;
    const alone = same(identityOf(c), identity);
    const partners = cards.filter(p => fits(p) && canPair(c, p) && same(COLORS.filter(x => identityOf(c).includes(x) || identityOf(p).includes(x)), identity)).map(p => p.name);
    if (alone || partners.length) leaders.push({ name: c.name, identity: identityText(identityOf(c)), alone, partners });
  }
  let why = null;
  if (!leaders.length) {
    const possible = cards.filter(c => leaderRule(c).ok);
    why = possible.length
      ? `No card can lead a ${identityText(identity)} list: ${possible.slice(0, 6).map(c => `${c.name} is ${identityText(identityOf(c))}`).join(', ')}${possible.length > 6 ? ', …' : ''}${possible.some(c => pairing(c).canPair) ? ', and no pair of them covers the colors' : ''}.`
      : `No card in the list can be a commander (a legendary creature, Vehicle or Spacecraft, or a card that says it can be your commander) with identity ${identityText(identity)}.`;
  }
  return { identity: identityText(identity), leaders, why };
}

// Is this choice of commander(s) legal for the list? → { ok, why }. names: one or two card names.
export function checkChoice(cards, names) {
  const { identity } = commanderOptions(cards);
  const ids = COLORS.filter(c => cards.some(x => identityOf(x).includes(c)));
  const chosen = names.map(n => cards.find(c => nameMatches(n, c)));
  if (!names.length) return { ok: false, why: 'Choose a commander.' };
  const missing = names.find((n, i) => !chosen[i]);
  if (missing) return { ok: false, why: `${missing} is not in the list.` };
  const [a, b] = chosen;
  const sources = colors => colors.map(col => `${col} from ${cards.filter(c => identityOf(c).includes(col)).slice(0, 2).map(c => c.name).join(', ')}`).join('; ');
  if (!b) {
    const rule = leaderRule(a);
    if (!rule.ok) return { ok: false, why: `${a.name} can't be a commander: ${rule.why}.` };
    if (!same(identityOf(a), ids)) {
      const extra = ids.filter(c => !identityOf(a).includes(c));
      const pairs = pairing(a).canPair ? ' Choose a second commander that adds them, or' : '';
      return { ok: false, why: `${a.name} is ${identityText(identityOf(a))}, the list is ${identity} (${sources(extra)}).${pairs || ' A'} commander must have exactly the list's colors.` };
    }
    return { ok: true };
  }
  if (!canPair(a, b)) return { ok: false, why: `${a.name} and ${b.name} can't be commanders together (no shared partner ability).` };
  const both = COLORS.filter(c => identityOf(a).includes(c) || identityOf(b).includes(c));
  if (!within(both, ids) || !same(both, ids)) {
    const extra = ids.filter(c => !both.includes(c));
    return { ok: false, why: `Together ${a.name} and ${b.name} are ${identityText(both)}, the list is ${identity}${extra.length ? ` (${sources(extra)})` : ''}.` };
  }
  return { ok: true };
}
