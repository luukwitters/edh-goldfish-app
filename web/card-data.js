// One Scryfall card object → the card as the app's card data holds it (web/data/cards.json), or null for a card the app
// leaves out (not legal or banned in Commander, or not a real card). Used by web/build-cards.js for every card of the
// bulk file and by the page's worker for a card it fetches itself (web/new-cards.js), so both read a card the same way.
// The card library's corrections are not added here: checking them needs Node (web/build-cards.js does it).
import { trim, NON_CARD_LAYOUTS } from '../src/card-fields.js';

// the fields autoProfile() reads (found by watching it profile every card), taken from the same trimmed card that
// src/import-deck.js writes to deck.json, so a card profiles exactly as it does on the command line
const TOP = ['name', 'layout', 'mana_cost', 'cmc', 'type_line', 'oracle_text', 'card_faces', 'power', 'toughness', 'loyalty', 'defense', 'color_identity', 'produced_mana', 'keywords'];
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

const IMAGE = /^https:\/\/cards\.scryfall\.io\/normal\/front\/[0-9a-f]\/[0-9a-f]\/([0-9a-f-]{36}\.jpg\?\d+)$/;
const imageUrl = (key, face) => `https://cards.scryfall.io/normal/${face}/${key[0]}/${key[1]}/${key}`;

export function appCard(c) {
  const legality = c.legalities?.commander;
  if ((legality !== 'legal' && legality !== 'banned') || NON_CARD_LAYOUTS.includes(c.layout)) return null;
  const card = pick(trim(c), TOP);
  if (card.card_faces) card.card_faces = card.card_faces.map(f => pick(f, Object.keys(f)));
  if (legality === 'banned') card.banned = true;
  // the card image on Scryfall's image CDN (cards.scryfall.io, not the API): "<id>?<version>", the front and, for a
  // double-faced card, the back (web/images.js builds the URLs); a URL of another shape is kept whole
  const faces = c.image_uris ? [c.image_uris] : c.card_faces?.every(f => f.image_uris) ? c.card_faces.map(f => f.image_uris) : [];
  if (faces.length) {
    const m = faces[0].normal.match(IMAGE);
    const derived = m && faces.every((f, i) => f.normal === imageUrl(m[1], i ? 'back' : 'front') && f.small === f.normal.replace('/normal/', '/small/'));
    if (derived) { card.img = m[1]; if (faces.length > 1) card.imgBack = true; } else card.imgUrls = faces.map(f => ({ normal: f.normal, small: f.small }));
  }
  return card;
}
