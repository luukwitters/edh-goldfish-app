// The subtypes that exist on real cards (creature, land, artifact, enchantment, planeswalker, spell and battle types),
// so that a word in card text can be checked: "elves" is a subtype, "with", "to" or a card name is not.
// The list (library/subtypes.json) is built from the local Scryfall bulk file: node src/build-subtypes.js
// It is imported as a JSON module, so this file runs the same in Node and in a browser.
import LIST from '../../library/subtypes.json' with { type: 'json' };

// artifact token types that appear on no card's own type line
export const TOKEN_SUBTYPES = ['blood', 'clue', 'food', 'treasure', 'map', 'gold', 'powerstone', 'incubator', 'junk', 'shard', 'lander', 'mutagen', 'role', 'army'];
export const SUBTYPES = new Set([...LIST, ...TOKEN_SUBTYPES]);

// "elves" → "elf", "dwarves" → "dwarf", "zombies" → "zombie", "allies" → "ally"; null when it isn't a subtype
export function subtypeOf(word) {
  const w = word.toLowerCase();
  for (const c of [w.replace(/ves$/, 'f'), w.replace(/ies$/, 'y'), w.replace(/s$/, ''), w.replace(/es$/, ''), w]) if (SUBTYPES.has(c)) return c;
  return null;
}
