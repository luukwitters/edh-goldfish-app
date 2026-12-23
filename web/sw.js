// The service worker: after the first visit the page works offline. On install it stores the page, its icons, its font, the card
// data and every module the page and its workers load: it follows the static imports from the entry modules, so a new
// module in src/ is picked up without a list to keep. Card images (cards.scryfall.io) are not stored: they stay online
// only, loaded lazily by the page. Cards the page fetched from Scryfall (web/new-cards.js) have their own cache, kept
// across versions.
//
// Network first: online, every request goes to the server as usual (the HTTP cache revalidates, so an unchanged file
// costs a 304) and the stored copy is refreshed; offline, the stored copy answers. So a new version of the page is never
// mixed with old modules while online.
const CACHE = 'edh-goldfish-v2', NEW_CARDS = 'edh-goldfish-new-cards';
const ENTRIES = ['./', 'index.html', 'style.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'fonts/Jersey10-Regular.ttf', 'data/cards.json', 'app.js', 'worker.js', 'game-worker.js'];

// the module specifiers a file imports statically ("import … from '…'", "export … from '…'", "import '…'")
const IMPORTS = /(?:^|[;\s])(?:import|export)\s*(?:[\w*{}\s,$]+\s+from\s*)?['"]([^'"]+)['"]/g;

async function storeAll() {
  const cache = await caches.open(CACHE);
  const seen = new Set();
  // an entry must be there; a found import that isn't (the pattern read a comment) is skipped
  const store = async (url, required) => {
    if (seen.has(url)) return;
    seen.add(url);
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) { if (required) throw new Error(`${url}: ${res.status}`); return; }
    await cache.put(url, res.clone());
    if (url.endsWith('.js')) {
      const text = await res.text();
      const next = [...text.matchAll(IMPORTS)].map(m => m[1]).filter(s => s.startsWith('.') || s.startsWith('/'));
      await Promise.all(next.map(s => store(new URL(s, url).href, false)));
    }
  };
  await Promise.all(ENTRIES.map(e => store(new URL(e, self.registration.scope).href, true)));
}

self.addEventListener('install', ev => ev.waitUntil(storeAll().then(() => self.skipWaiting())));
self.addEventListener('activate', ev => ev.waitUntil((async () => {
  for (const key of await caches.keys()) if (key !== CACHE && key !== NEW_CARDS) await caches.delete(key);
  await self.clients.claim();
})()));

self.addEventListener('fetch', ev => {
  const req = ev.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;      // card images: the network only
  ev.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    } catch (e) {
      // offline: the stored copy (the page also under ?seed=…)
      const hit = await caches.match(req, { ignoreSearch: req.mode === 'navigate' });
      if (hit) return hit;
      throw e;
    }
  })());
});
