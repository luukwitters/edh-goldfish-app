// Dungeons (rule 309) and venturing into them (rule 701.49): the four dungeon cards, each a map of rooms. A room is its
// rules text (read by the profiler as a spell's effects, once) and the rooms it leads to. Venturing enters the first room
// of a dungeon the player picks, or moves on to one of the next rooms; a room's ability triggers as it is entered. The
// dungeon is completed (and leaves the command zone) when its last room's ability has resolved (rule 704.5t).
// Undercity is ventured into only by taking the initiative or by having it at the beginning of the upkeep (rule 725.2).
import { autoProfile } from '../profile/auto.js';

export const DUNGEONS = {
  'Lost Mine of Phandelver': [
    ['Cave Entrance', 'Scry 1.', [1, 2]],
    ['Goblin Lair', 'Create a 1/1 red Goblin creature token.', [3, 4]],
    ['Mine Tunnels', 'Create a Treasure token.', [4, 5]],
    ['Storeroom', 'Put a +1/+1 counter on target creature.', [6]],
    ['Dark Pool', 'Each opponent loses 1 life and you gain 1 life.', [6]],
    ['Fungi Cavern', 'Target creature gets -4/-0 until your next turn.', [6]],
    ['Temple of Dumathoin', 'Draw a card.', []],
  ],
  'Dungeon of the Mad Mage': [
    ['Yawning Portal', 'You gain 1 life.', [1]],
    ['Dungeon Level', 'Scry 1.', [2, 3]],
    ['Goblin Bazaar', 'Create a Treasure token.', [4]],
    ['Twisted Caverns', "Target creature can't attack until your next turn.", [4]],
    ['Lost Level', 'Scry 2.', [5, 6]],
    ['Runestone Caverns', 'Exile the top two cards of your library. You may play them.', [7]],
    ["Muiral's Graveyard", 'Create two 1/1 black Skeleton creature tokens.', [7]],
    ['Deep Mines', 'Scry 3.', [8]],
    ["Mad Wizard's Lair", 'Draw three cards and reveal them. You may cast one of them without paying its mana cost.', []],
  ],
  'Tomb of Annihilation': [
    ['Trapped Entry', 'Each player loses 1 life.', [1, 2]],
    ['Veils of Fear', 'Each player loses 2 life unless they discard a card.', [3]],
    ['Oubliette', 'Discard a card and sacrifice an artifact, a creature, and a land.', [4]],
    ['Sandfall Cell', 'Each player loses 2 life unless they sacrifice an artifact, a creature, or a land.', [4]],
    ['Cradle of the Death God', 'Create a 4/4 black God Horror creature token with deathtouch.', []],
  ],
  'Undercity': [
    ['Secret Entrance', 'Search your library for a basic land card, reveal it, put it into your hand, then shuffle.', [1, 2]],
    ['Forge', 'Put two +1/+1 counters on target creature.', [3, 4]],
    ['Lost Well', 'Scry 2.', [4, 5]],
    ['Trap!', 'Target player loses 5 life.', [6]],
    ['Arena', 'Goad target creature.', [6, 7]],
    ['Stash', 'Create a Treasure token.', [7]],
    ['Archives', 'Draw a card.', [8]],
    ['Catacombs', 'Create a 4/1 black Skeleton creature token with menace.', [8]],
    ['Throne of the Dead Three', 'Reveal the top ten cards of your library. Put a creature card from among them onto the battlefield with three +1/+1 counters on it. It gains hexproof until your next turn. Then shuffle.', []],
  ],
};

// a room's effects, read once from its text as a spell's (the effects that happen as it resolves)
const read = new Map();
export function roomEffects(dungeon, i) {
  const key = `${dungeon}/${i}`;
  if (!read.has(key)) {
    const [name, text] = DUNGEONS[dungeon][i];
    const p = autoProfile({ name, type_line: 'Sorcery', oracle_text: text, mana_cost: '', cmc: 0, colors: [], color_identity: [], keywords: [] }, { identity: ['W', 'U', 'B', 'R', 'G'] });
    read.set(key, (p.effects ?? []).filter(e => e.when === 'resolve').map(({ when, ...e }) => e));
  }
  return read.get(key);
}
