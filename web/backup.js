// The backup outside the browser. By hand, in every browser: all decks to one file, and such a file read again. By
// itself, where the browser can write to a folder you pick (Chrome and Edge): the file in it follows every change. The
// folder's handle is kept in IndexedDB; on a later visit the browser may want your permission again, which it only asks
// on a click. A folder is read before it is written: decks in its file that aren't here join first, so picking the
// folder of an earlier backup brings the decks back instead of emptying it.
import * as decks from './decks.js';

export const FILE = 'edh-goldfish-decks.json';
const DUE = 'edh-goldfish:backup-due';
export const canFollow = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window;
// status: off, on, ask (the browser wants permission again), error (why says what)
export const backup = { status: 'off', folder: '', at: null, why: '' };
let handle = null, timer = null, busy = null, tell = () => {};
const set = change => { Object.assign(backup, change); tell(); };

// one value in IndexedDB: the folder
const db = () => new Promise((yes, no) => { const r = indexedDB.open('edh-goldfish', 1); r.onupgradeneeded = () => r.result.createObjectStore('kept'); r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error); });
async function kept(mode, f) {
  const d = await db();
  try { return await new Promise((yes, no) => { const t = d.transaction('kept', mode), r = f(t.objectStore('kept')); t.oncomplete = () => yes(r.result); t.onerror = t.onabort = () => no(t.error); }); } finally { d.close(); }
}
const due = x => { try { if (x === undefined) return !!localStorage.getItem(DUE); if (x) localStorage.setItem(DUE, x); else localStorage.removeItem(DUE); } catch {} return false; };

// one write at a time; what the file has and this browser doesn't comes in first. → what came in
async function write() {
  if (busy) await busy.catch(() => {});
  const work = (async () => {
    let old = '', mark = null;
    try { mark = localStorage.getItem(DUE); } catch {}
    try { old = await (await (await handle.getFileHandle(FILE)).getFile()).text(); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    let joined = null;
    if (old.trim()) {
      const file = decks.readFile(old);
      if (file.error || file.bad) throw Object.assign(new Error(`${FILE} in that folder can't be read, so it is left as it is. Pick another folder.`), { said: true });
      joined = decks.merge(file.decks, { own: true });
    }
    const out = await (await handle.getFileHandle(FILE, { create: true })).createWritable();
    await out.write(decks.fileText());
    await out.close();
    try { if (localStorage.getItem(DUE) === mark) localStorage.removeItem(DUE); } catch {}
    return joined;
  })();
  busy = work;
  try { const joined = await work; set({ status: 'on', at: Date.now(), why: '' }); return joined; } catch (e) {
    if (e.name === 'NotAllowedError') set({ status: 'ask', why: '' });
    else set({ status: 'error', why: e.said ? e.message : `The folder "${backup.folder}" can't be written. Pick it again.` });
    return null;
  } finally { if (busy === work) busy = null; }
}
// a deck changed: the file follows a moment later, or at once when the page goes away
export function changed() {
  if (!handle) return;
  due(`${Date.now()}-${Math.random()}`);
  clearTimeout(timer);
  timer = setTimeout(() => { timer = null; if (backup.status === 'on') write(); }, 1200);
}
const now = () => { if (timer && backup.status === 'on') { clearTimeout(timer); timer = null; write(); } };

// the folder from an earlier visit; redraw: the page shows the status anew
export async function start(redraw) {
  tell = redraw;
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') now(); });
  if (!canFollow()) return;
  try { handle = (await kept('readonly', s => s.get('folder'))) ?? null; } catch {}
  if (!handle) return;
  set({ folder: handle.name });
  const state = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt');
  if (state === 'granted') { set({ status: 'on' }); await write(); } else {
    set({ status: 'ask' });
    // decks changed since the last backup: ask once, on the first click of the visit
    addEventListener('click', ev => { if (backup.status === 'ask' && due() && !ev.target.closest?.('[data-act="folder"], [data-act="allow"], [data-act="nofolder"]')) allow(); }, { once: true });
  }
}
// permission again (from a click)
export async function allow() {
  const state = await handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
  if (state === 'granted') return write();
  set({ status: 'ask' });
  return null;
}
// pick a folder (from a click). → what came in from a backup already in it, or null
export async function follow() {
  let picked;
  try { picked = await window.showDirectoryPicker({ id: 'edh-goldfish', mode: 'readwrite' }); } catch { return null; }      // closed without a choice
  handle = picked;
  set({ folder: handle.name, status: 'on', at: null, why: '' });
  const joined = await write();
  if (backup.status === 'on') await kept('readwrite', s => s.put(handle, 'folder')).catch(() => {});
  return joined;
}
export async function stop() {
  handle = null; clearTimeout(timer); timer = null; due(null);
  set({ status: 'off', folder: '', at: null, why: '' });
  await kept('readwrite', s => s.delete('folder')).catch(() => {});
}

// ---------- by hand ----------
export function saveFile() {
  const url = URL.createObjectURL(new Blob([decks.fileText()], { type: 'application/json' })), d = new Date(), two = x => String(x).padStart(2, '0');
  const a = Object.assign(document.createElement('a'), { href: url, download: `edh-goldfish-decks-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// asks for a file and reads it; done({ added, both, here, full, bad } or { error })
export function openFile(done) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json', hidden: true });
  input.onchange = async () => {
    const file = input.files[0];
    input.remove();
    if (!file) return;
    let read;
    try { read = file.size > 50e6 ? { error: 'That file is not a backup of these decks.' } : decks.readFile(await file.text()); } catch { read = { error: 'That file can\'t be read.' }; }
    done(read.error ? read : { ...decks.merge(read.decks), bad: read.bad });
  };
  input.oncancel = () => input.remove();
  document.body.append(input);
  input.click();
}
// ask the browser not to clear the decks when it runs out of room (Firefox shows a question, so it is asked there once)
export async function persist() {
  try {
    if (!navigator.storage?.persist || await navigator.storage.persisted()) return;
    const asked = 'edh-goldfish:persist-asked';
    if (/firefox/i.test(navigator.userAgent)) { if (localStorage.getItem(asked)) return; localStorage.setItem(asked, '1'); }
    await navigator.storage.persist();
  } catch {}
}
