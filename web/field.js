// The field behind the game menu: a sky that fades through the deck's colors (WUBRG order, top to bottom), drawn in
// 4-pixel squares with ordered dithering like an old console. Clouds by day; at night (dark mode) the colors sink and
// stars come out. Drawn by code at the window's size, so there are no image files.
const MAIN = { W: '#f0c94a', U: '#3d9bf0', B: '#7a5bb5', R: '#e2543a', G: '#2fa35a', C: '#8d97a5' };
const NIGHT = '#0d0f22', P = 4;
const BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
const rgb = c => c.match(/\w\w/g).map(x => parseInt(x, 16));
const mix = (a, b, k) => '#' + rgb(a).map((x, i) => Math.round(x * (1 - k) + rgb(b)[i] * k).toString(16).padStart(2, '0')).join('');
// the same identity always gets the same clouds and stars
const rng = s => { let a = [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761), 7) >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const isDark = () => { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches; };

function draw(cv, ids, dark) {
  const W = innerWidth, H = innerHeight; cv.width = W; cv.height = H;
  const g = cv.getContext('2d'), w = Math.ceil(W / P), h = Math.ceil(H / P), r = rng(ids + dark);
  const px = (x, y, c, ww = 1, hh = 1) => { g.fillStyle = c; g.fillRect(x * P, y * P, ww * P, hh * P); };
  const L = [...ids].map(i => MAIN[i]);
  const cs = (L.length > 1 ? L : [mix(L[0], '#ffffff', 0.35), L[0]]).map(c => (dark ? mix(c, NIGHT, 0.62) : mix(c, '#ffffff', 0.3)));
  for (let y = 0; y < h; y++) {
    const t = (y / Math.max(1, h - 1)) * (cs.length - 1), i = Math.min(Math.floor(t), cs.length - 2), f = t - i;
    for (let x = 0; x < w; x++) px(x, y, f * 16 > BAYER[y % 4][x % 4] + 0.5 ? cs[i + 1] : cs[i]);
  }
  if (dark) for (let k = 0; k < (w * h) / 90; k++) px(Math.floor(r() * w), Math.floor(r() * h * 0.55), r() < 0.2 ? '#fff6c8' : '#c9cff5');
  else for (let k = 0; k < (w * h) / 1000; k++) { const cx = Math.floor(r() * w), cy = Math.floor(r() * h * 0.6), cw = 10 + Math.floor(r() * 14); px(cx, cy, '#ffffff', cw, 2); px(cx + 3, cy - 2, '#ffffff', cw - 6, 2); }
}

// two canvases: the new sky is drawn on the hidden one, which then fades in over the old one
let shown = null, key = '';
const layers = () => { let c = document.querySelectorAll('canvas.field'); if (!c.length) { document.body.insertAdjacentHTML('afterbegin', '<canvas class="field" aria-hidden="true"></canvas><canvas class="field" aria-hidden="true"></canvas>'); c = document.querySelectorAll('canvas.field'); } return c; };
export function field(identity, force = false) {
  const ids = 'WUBRG'.split('').filter(c => identity.includes(c)).join('') || 'C', dark = isDark(), k = `${ids}/${dark}/${innerWidth}x${innerHeight}`;
  if (k === key && !force) return;
  const [a, b] = layers(), next = shown === a ? b : a;
  draw(next, ids, dark);
  next.classList.add('on'); if (shown && shown !== next) shown.classList.remove('on');
  shown = next; key = k; last = identity;
}
let last = 'C', wait;
addEventListener('resize', () => { clearTimeout(wait); wait = setTimeout(() => field(last), 150); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => field(last));
new MutationObserver(() => field(last)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
