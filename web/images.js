// Card image URLs on Scryfall's image CDN (cards.scryfall.io; never the API), from the image key web/build-cards.js
// stores per card. Sizes: 'small' (146 × 204) for thumbnails, 'normal' (488 × 680) for a larger view.
// card: { img, imgBack, imgUrls } as in web/data/cards.json; face: 0 front, 1 back. Returns null without an image.
export function imageUrl(card, size = 'normal', face = 0) {
  if (!card) return null;
  if (card.imgUrls) return card.imgUrls[face]?.[size] ?? card.imgUrls[0][size];
  if (!card.img) return null;
  const side = face && card.imgBack ? 'back' : 'front';
  return `https://cards.scryfall.io/${size}/${side}/${card.img[0]}/${card.img[1]}/${card.img}`;
}

// only the image fields of a card (what the worker sends to the page)
export const imageOf = card => (card ? { img: card.img, imgBack: card.imgBack, imgUrls: card.imgUrls } : null);
