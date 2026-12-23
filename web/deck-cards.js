// What the app shows of every card in the list: { name, qty, kind, mv, colors, image }, commanders first. colors: the
// colored mana symbols of its (front face's) cost, e.g. ['G'] for {2}{G}{G}; hybrid and Phyrexian symbols are left out.
import { imageOf } from './images.js';

const KINDS = ['Land', 'Creature', 'Planeswalker', 'Artifact', 'Enchantment', 'Instant', 'Sorcery', 'Battle'];
const pips = cost => [...new Set([...(cost ?? '').matchAll(/\{([WUBRG])\}/g)].map(m => m[1]))];
export const deckCards = deck => [...deck.commanders, ...deck.main].map(c => ({
  name: c.name, qty: c.qty, kind: KINDS.find(k => (c.type_line ?? '').split(' // ')[0].includes(k)) ?? 'Other', mv: c.cmc ?? 0,
  colors: pips(c.card_faces?.[0]?.mana_cost ?? c.mana_cost), image: imageOf(c),
}));
