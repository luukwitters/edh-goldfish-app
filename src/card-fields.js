// What of a Scryfall card object the tools keep, without Node: shared by the command line (src/scryfall.js,
// src/bulk.js) and the app, which shapes a card it fetches itself (web/card-data.js) the same way.

// Layouts that are not real playable cards but share names with them.
export const NON_CARD_LAYOUTS = ['token', 'double_faced_token', 'emblem', 'art_series', 'scheme', 'planar', 'vanguard'];

// The fields the simulator, the review and later versions (opponents, board states) need.
export function trim(c) {
  const face = f => ({ name: f.name, mana_cost: f.mana_cost, type_line: f.type_line, oracle_text: f.oracle_text,
    power: f.power, toughness: f.toughness, loyalty: f.loyalty, defense: f.defense });
  return {
    name: c.name, oracle_id: c.oracle_id, layout: c.layout, mana_cost: c.mana_cost ?? null, cmc: c.cmc, type_line: c.type_line,
    oracle_text: c.oracle_text ?? null, card_faces: c.card_faces ? c.card_faces.map(face) : null,
    power: c.power, toughness: c.toughness, loyalty: c.loyalty, defense: c.defense, colors: c.colors, color_identity: c.color_identity,
    produced_mana: c.produced_mana ?? null, keywords: c.keywords,
    legal_commander: c.legalities?.commander, game_changer: !!c.game_changer, edhrec_rank: c.edhrec_rank ?? null,
    price_eur: c.prices?.eur ?? null, scryfall_uri: c.scryfall_uri, rulings_uri: c.rulings_uri,
  };
}
