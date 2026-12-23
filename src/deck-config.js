// Deck-specific settings (decks/<deck>/config.json) as plain data: plan and role names, key cards. Shared by the
// proposals and the engine, and plain JavaScript (a browser runs it). Reading the deck files: src/deck-files.js.

export const PLANS = {
  'combat-big': 'combat with big creatures', 'combat-wide': 'combat with many creatures or tokens', 'commander-damage': 'commander damage',
  combo: 'a combo', drain: 'drain or burn', theft: "using opponents' cards (stealing, casting their spells)",
  control: 'control or a lock until a finisher', 'alt-win': 'an alternative win condition', value: 'card advantage and value',
};
export const ROLES = { engine: 'an engine: cast it as soon as possible', payoff: 'a payoff: cast it when the board is ready', threat: 'a threat that wins on its own', colors: 'mostly for its colors' };

// Key cards: the cards the deck most wants to find and play (engines, win conditions, threats — any card type).
// They come from config.json "keyCards" (the test decks); the app sends none. No default: what matters differs per deck.
export function keyCardNames(config = {}) {
  return new Set(Array.isArray(config.keyCards) ? config.keyCards : []);
}
