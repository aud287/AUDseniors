/* CLASS OF 2026 — backend (Google Apps Script) · v7  "video memories"
   v7 = v6 + VIDEO posts (up to 3 minutes, trimmed in the browser): the browser uploads the clip in 1 MB pieces (`vidstart` + `vidchunk`, straight into Google Drive through its resumable-upload API),
   then `video` creates the post (poster picture + the video's Drive id in the new columns `video` / `vdur` of the Photos tab). Deleting a video post trashes the video file too.
   v6 = v5 + (1) likes on photos use the SAME durable reaction pipeline as the wall messages (a photo id is a valid reaction target everywhere an id is checked),
   (2) a photo post can hold up to 10 pictures (column `more` in Photos, extra pictures are added one request at a time by `photoadd`),
   (3) a reply keeps the FULL text of the message it answers, (4) the blocked-devices list keeps the FULL name + text/caption.
   Setup: README.md.  Paste this file, keep your own ADMIN_KEY / FOUNDER_KEY, then Deploy > Manage deployments > Edit > New version.
   REACTION BLOCKS (added on top of v7): paste a device code in column A of the new 'ReactBlocks' tab (sheet only, no screen shows it). Its reactions are deleted and it can never react again; its taps just don't stick. Optional: run installReactBlockTrigger() once so a new row applies instantly.
   (Running setup() once is optional: missing tabs are created automatically and old reaction data is converted by itself the first time it is needed.)

   WHY v4 EXISTS — the wall reactions used to vanish after a refresh once the site got busy (about 1000 reactions in):
   • every single reaction read the WHOLE reactions sheet, rewrote a copy of ALL public data into the script cache (a new set of cache entries each time)
     and held the one global lock while doing it. CacheService keeps at most 1000 entries, so the cache thrashed constantly, and the work per tap grew with
     the amount of data until taps queued up behind the lock, timed out and were silently dropped (the page shows the tap first and reverts it later).
   • v5: a tap is one tiny row in an INBOX tab (constant work, whatever the history). The inbox is folded into per-device state + per-message counts in
     BATCHES (one pass for any number of taps). Counts live in their own small sheet and in a small fixed cache entry, so nothing grows with the number of
     reactions in the cache. v5 also runs a one-time recovery import from the old reaction tabs, so a previously completed migration cannot hide preserved
     legacy reactions when MsgState was emptied or a prior import was incomplete. */
const ADMIN_KEY = 'aud287**';           // the graduation team's secret (yoursite/#admin).   Better: put it in Project Settings > Script properties as ADMIN_KEY and leave this file without secrets
const FOUNDER_KEY = 'Bntawakl2030**';   // the FOUNDER's secret (yoursite/#founder). Must differ from ADMIN_KEY. Same: Script property FOUNDER_KEY overrides this value
const SHEET_ID = '1tJ_KcZX9P7Od9zWN0_APuiSqGRlP2mwnhnw7LMR_mCo';
const FOLDER = 'Class2026 Photos';        // Drive folder (created automatically)
const MAX_B64 = 4000000;                  // max photo size (base64 chars)
const MAX_FRAME_B64 = 9000000;            // max size of a replacement frame picture (a square PNG with a transparent middle)
const MAX_VID = 48000000;                 // max video size in BYTES (the browser trims to 3 minutes and compresses to stay under this)
const MAX_VID_SEC = 185;                  // longest video a post may declare (3 minutes + a little slack)
const VID_MIME = ['video/mp4', 'video/webm'];
const VID_UP = 'https://www.googleapis.com/upload/drive/v3/files?';   // the only address a chunk may be sent to
// Each visitor device may post ONE main message + REPLY_MAX replies, for ever (staff are never limited). The device is remembered in the MsgDevs tab, so deleting a message does not give it another turn. Only messages posted since this limit started are counted.
const REPLY_MAX = 2;
const COOLDOWN = 15;                      // seconds between photo/message posts from the same visitor
const MSG_WINDOW = 200;                   // newest messages sent with the first load (older ones are fetched page by page: nothing is ever hidden)
const MSG_PAGE = 100;                     // messages per "older notes" page (the page may ask for up to 500 with &n= when it needs them all)
const PHOTO_WINDOW = 1000;                // newest photos sent with the first load
const MAX_MORE = 9;                       // extra pictures per photo post (a carousel = the first picture + up to 9 more)
const ADD_WINDOW = 900000;                // ms after posting during which the same device may still add pictures to its own post
const REBUILD_MS = 300000;                // public data is re-read from the sheets after this long (a manual edit in the sheet shows up within minutes)
const RID_TTL = 600;                      // seconds a finished write is remembered by its request id (a retry gets the same answer instead of posting twice)
const LOCK_WAIT = 25000;                  // ms an ordinary write may wait for its turn
const REACT_WAIT = 20000;                 // ms a reaction may wait for its turn (its work inside the lock is a single row)
const FOLD_GAP = 2500;                    // ms: minimum pause between two folds (a fold handles every tap waiting in the inbox, so a burst costs one pass, not one per tap)
const CHUNK = 30000;                      // cache chunk size in characters (a cache value is limited to 100 KB)
const MSG_EMO = ['love', 'haha', 'sad', 'wow', 'party', 'grad'];   // the five reactions (the site shows them as ❤️ 😂 😢 🎉 🎓)
const MSG_COUNT_COLS = MSG_EMO.length + 1;       // message id + one column per reaction
const HEAD = {
  Messages: ['id', 'name', 'message', 'date', 'pin', 'badge', 'reply', 'rname', 'rtext', 'dev', 'hide'],   // pin: '1' = pinned to the top (only one) · badge: 'founder' | 'team' | '' · reply = id of the message this one answers (+ rname / rtext copied at reply time) · hide: '0' = shown to everyone · '1' or EMPTY = hidden from visitors (staff still see it, in grey). Every message that existed before this column was added has it empty, so ALL the old messages start hidden; every new message is written with '0'
  Photos: ['id', 'name', 'category', 'caption', 'date', 'fileId', 'uid', 'dev', 'more', 'badge', 'video', 'vdur'],   // more = comma-separated Drive ids of the EXTRA pictures of a carousel post (fileId is the first one) · dev = anonymous id of the device that posted it (never sent to visitors; lets the admin / founder block that device) · video = Drive id of the video file when this post is a video (fileId is then its poster picture) · vdur = its length in seconds
  MsgDevs: ['dev', 'date', 'kind'],                                // one row per message a visitor device posted since the limit started: kind 'm' (its ONE main message) or 'r' (one of its 2 replies). Kept even if the message is deleted later
  Votes: ['poll', 'option', 'date'],
  Bans: ['dev', 'msg', 'photo', 'from', 'until', 'label', 'by'],   // devices staff (admin or founder) blocked: msg / photo = '1' when blocked from that kind of post · from, until = ms since 1970 · by = 'founder' | 'admin' (who set the block: a founder block can only be lifted by the founder)
  Settings: ['key', 'value'],                               // msgLock = '1' while visitor messages are paused · mr6 = '1' once the recovery import has run
  MsgState: ['msg', 'dev', 'emoji', 'date'],                // STATE: one row per (message, device) = that device's current reaction (emoji '' = removed). Rows are reused, never duplicated. (The tab 'MsgReactions' of earlier versions is only READ, once, to import old reactions: it is never written, so a Google Sheets Table / dropdown rules on it can not break anything)
  MsgCounts: ['msg', 'love', 'haha', 'sad', 'wow', 'party', 'grad'], // reaction totals per message (derived from MsgState on every fold)
  MsgInbox: ['line'],                                      // taps waiting to be folded: emoji|messageId|deviceId|time
  ReactBlocks: ['dev', 'date', 'note', 'by'],                     // REACTION BLOCKS (sheet only, no screen of the site shows it): paste a device code (the 'dev' column of MsgState) into column A. That device's reactions are all deleted and it can not add one again. The admin page has a REACTION BLOCKS list that edits this same tab. Column B (the 'date' header) is OPTIONAL: leave it empty = blocked for ever; type a date there = blocked until the end of that day. It sees nothing different on the site: its tap simply does not stick. Delete the row to lift the block
  AdminVisits: ['date', 'deviceId', 'link', 'deviceType', 'platform', 'browser', 'userAgent'] // one row per opening of #admin or #founder
};
/* The old posts page (Users, Reactions, Comments, Notes, PollVotes tabs) was removed from the site. Those tabs are left exactly as they are in your sheet;
   this file simply no longer reads them, which is a big part of why the site is faster now. */

/* ---------- sheet helpers (every cell is written as plain text, so nothing a visitor types can become a formula) ---------- */
const TABS = {};                                       // sheets opened during this request
let SS = null;
function cache() { return CacheService.getScriptCache(); }
function book() { return SS || (SS = SpreadsheetApp.openById(SHEET_ID)); }       // opened once per request (it used to be re-opened for every tab)
function tab(n) {
  if (TABS[n]) return TABS[n];
  const ss = book(); let t = ss.getSheetByName(n);
  if (!t) {
    try { t = ss.insertSheet(n); } catch (x) { t = ss.getSheetByName(n); if (!t) throw x; }       // two requests creating the same tab at once: the loser just uses it
    if (t.getLastRow() < 1) t.getRange(1, 1, 1, HEAD[n].length).setValues([HEAD[n]]);
  } else if (!cache().get('hd_' + n + '_' + HEAD[n].length)) {                  // older sheet: add the new columns at the end (checked once, then remembered)
    const lc = Math.max(1, t.getLastColumn()), h = t.getRange(1, 1, 1, lc).getValues()[0].map(String), miss = HEAD[n].filter(k => h.indexOf(k) < 0);
    if (miss.length) t.getRange(1, lc + 1, 1, miss.length).setValues([miss]);
    cache().put('hd_' + n + '_' + HEAD[n].length, '1', 21600);
  }
  return TABS[n] = t;
}
function txt(r) { try { r.setNumberFormat('@'); } catch (e) {} return r; }          // plain-text cells; a Google Sheets Table column refuses a number format ("can't set the number format in a typed column"), and that must never stop a write
function heads(t) { return t.getRange(1, 1, 1, t.getLastColumn()).getValues()[0].map(String); }
function asObj(h, r) { const o = {}; h.forEach((k, i) => o[k] = r[i]); return o; }
function rows(n) { const v = tab(n).getDataRange().getValues(), h = v.shift().map(String); return v.map(r => asObj(h, r)); }
function tailRows(n, k) {                              // the last k data rows of a tab as objects (oldest first) + whether older rows exist: reads only what is needed
  const t = tab(n), lr = t.getLastRow(), lc = t.getLastColumn(); if (lr < 2 || lc < 1) return { list: [], more: false, first: 2 };
  const h = heads(t), from = Math.max(2, lr - k + 1);
  return { list: t.getRange(from, 1, lr - from + 1, lc).getValues().map(r => asObj(h, r)), more: from > 2, first: from };
}
function put(n, o) {
  const t = tab(n), h = heads(t), r = t.getLastRow() + 1;
  if (r > t.getMaxRows()) t.insertRowsAfter(t.getMaxRows(), 500);
  txt(t.getRange(r, 1, 1, h.length)).setValues([h.map(k => o[k] == null ? '' : String(o[k]))]);
}
function find(n, col, val) {                              // first row where col == val  ->  {row, o}  (row is 1-based)
  const v = tab(n).getDataRange().getValues(), h = v[0].map(String), c = h.indexOf(col);
  for (let i = 1; i < v.length; i++) if (String(v[i][c]) === String(val)) return { row: i + 1, o: asObj(h, v[i]) };
  return null;
}
function setRow(n, row, o) {
  const t = tab(n), h = heads(t);
  Object.keys(o).forEach(k => { const c = h.indexOf(k); if (c >= 0) txt(t.getRange(row, c + 1)).setValue(String(o[k])); });
}
function dropRows(n, test) {                           // delete every row where test(rowObject) is true, in a few calls; returns the removed rows (as objects)
  const t = tab(n), lr = t.getLastRow(), lc = t.getLastColumn(); if (lr < 2 || lc < 1) return [];
  const h = heads(t), v = t.getRange(2, 1, lr - 1, lc).getValues(), keep = [], gone = [];
  v.forEach(r => { const o = asObj(h, r); if (test(o)) gone.push(o); else keep.push(r); });
  if (!gone.length) return gone;
  if (keep.length) txt(t.getRange(2, 1, keep.length, lc)).setValues(keep);   // write the survivors first ...
  t.getRange(keep.length + 2, 1, gone.length, lc).clearContent();                           // ... then clear the leftover rows (a failure in between can only duplicate a row, never lose one)
  return gone;
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function raw(s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.JSON); }
function folder() { const f = DriveApp.getFoldersByName(FOLDER); return f.hasNext() ? f.next() : DriveApp.createFolder(FOLDER); }
function clean(x, n) { return String(x || '').replace(/[<>]/g, '').trim().slice(0, n); }
function limited(key, secs) { if (!key) return false; const c = cache(), k = 'rl_' + key; if (c.get(k)) return true; c.put(k, '1', secs); return false; }
function trashFile(id) { if (id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (x) {} } }
function setup() { Object.keys(HEAD).forEach(tab); folder(); const lock = LockService.getScriptLock(); lock.waitLock(30000); try { migrateOnce(); bump(); } finally { lock.releaseLock(); } Logger.log('OK: sheets + Drive folder are ready, reactions are in the v5 format.'); }

/* ---------- identity: the admin / founder keys ---------- */
const DEF_ADMIN = 'CHANGE_THIS_SECRET', DEF_FOUNDER = 'CHANGE_THIS_FOUNDER_SECRET';
const KEYS = {};
function secret(name, dflt) {                            // a Script property (Project Settings) wins over the value written in this file
  if (KEYS[name] != null) return KEYS[name];
  let v = ''; try { v = String(PropertiesService.getScriptProperties().getProperty(name) || ''); } catch (e) {}
  return KEYS[name] = v || dflt;
}
function role(k) {                                       // whose key is this?  'founder' | 'admin' | ''.  A default (unchanged) key never works, and the founder key must differ from the admin key
  k = String(k || ''); if (!k) return '';
  const A = secret('ADMIN_KEY', ADMIN_KEY), F = secret('FOUNDER_KEY', FOUNDER_KEY);
  if (F !== DEF_FOUNDER && F !== A && k === F) return 'founder';
  if (A !== DEF_ADMIN && k === A) return 'admin';
  return '';
}
function adminState(k) {                                 // 'ok' (admin OR founder: every moderation power) | 'key' (wrong key) | 'unset' (no key was changed from its default)
  if (role(k)) return 'ok';
  return secret('ADMIN_KEY', ADMIN_KEY) === DEF_ADMIN && secret('FOUNDER_KEY', FOUNDER_KEY) === DEF_FOUNDER ? 'unset' : 'key';
}
function isHid(o) { return String(o.hide) !== '0'; }                 // a message is hidden from visitors unless it was explicitly written / switched to '0'
function usedOf(dev) {                                   // how much of its allowance has this device used? m = main messages, r = replies (only the MsgDevs tab counts: older messages never limit anyone)
  const u = { m: 0, r: 0 }; if (!dev) return u;
  rows('MsgDevs').forEach(x => { if (String(x.dev) === dev) { if (String(x.kind) === 'r') u.r++; else u.m++; } });
  return u;
}
function pubMsg(m) { const x = noDev(m); delete x.hide; x.rtext = ''; return x; }       // what a VISITOR may see of a message: never the device id, never the hide flag
function pubModel() {                                    // the whole thread structure: main notes (reply = '') + replies, ONE level (a reply to a reply hangs under the same main note)
  const all = rows('Messages').filter(m => String(m.id)), byId = {}; all.forEach(m => { byId[String(m.id)] = m; });
  const rootOf = m => { let c = m, n = 0; while (c && c.reply && n++ < 20) c = byId[String(c.reply)]; return c && !c.reply ? c : null; };      // null = the original is gone: such a reply is never shown
  const tops = [], repRoot = {}, reps = [];
  all.forEach(m => { if (!m.reply) tops.push(m); else { const r = rootOf(m); if (r) { repRoot[String(m.id)] = String(r.id); reps.push(m); } } });
  const vis = tops.filter(m => !isHid(m)), visSet = {}; vis.forEach(m => { visSet[String(m.id)] = 1; });
  const by = {}; reps.forEach(m => { const r = repRoot[String(m.id)]; if (!isHid(m) && visSet[r]) (by[r] = by[r] || []).push(m); });      // visible replies of VISIBLE notes only
  const pub = m => { const x = pubMsg(m), rs = by[String(m.id)]; if (rs) x.replies = rs.map(r => { const y = pubMsg(r); y.reply = repRoot[String(r.id)]; return y; }); return x; };
  return { all: all, byId: byId, tops: tops, reps: reps, repRoot: repRoot, vis: vis, visSet: visSet, by: by, pub: pub };
}
function setGet(k) { const f = find('Settings', 'key', k); return f ? String(f.o.value) : null; }        // small named values (null = never set)
function setPut(k, v) { const f = find('Settings', 'key', k); if (f) setRow('Settings', f.row, { value: String(v) }); else put('Settings', { key: k, value: String(v) }); }
function setDel(k) { dropRows('Settings', x => String(x.key) === k); }
function frameCfg() { const c = setGet('frameCap'), f = setGet('frameFile') || '', o = setGet('frameOpens'); return (c === null && !f && o === null) ? null : { cap: c, file: f, opens: o }; }      // staff-chosen Frame caption + picture + unlock time (null = the default from config.js; opens '' = no lock at all)
function lockOn() { const f = find('Settings', 'key', 'msgLock'); return !!f && String(f.o.value) === '1'; }          // are visitor messages paused?
const DEV_RE = /^[a-z0-9]{6,32}$/i;
function devId(v) { v = String(v || ''); return DEV_RE.test(v) ? v : ''; }                                // the id a browser keeps for itself (anonymous, random)
function noDev(o) { const x = Object.assign({}, o); x.bn = devId(o.dev) ? 1 : 0; delete x.dev; return x; }   // what visitors get to see: never the device id, only "can staff block this one?"
function banOf(dev, what) {                              // the active block that stops this device from posting `what` ('msg' | 'photo'), or null
  const f = dev ? find('Bans', 'dev', dev) : null; if (!f) return null;
  const o = f.o, until = Number(o.until);
  if (!(until > Date.now()) || String(o[what]) !== '1') return null;
  return { from: Number(o.from) || 0, until: until, msg: String(o.msg) === '1', photo: String(o.photo) === '1' };
}
function banInfo(b, what) { return { what: what, scope: b.msg && b.photo ? 'both' : b.msg ? 'msg' : 'photo', from: b.from, until: b.until, now: Date.now() }; }
function banErr(b, what) { return out(Object.assign({ ok: 0, error: 'banned' }, banInfo(b, what))); }
function addSpan(t0, Y, Mo, D, H) {                      // calendar years + months (the day is kept inside the month: Jan 31 + 1 month = Feb 28), then days + hours
  const d = new Date(t0), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCFullYear(d.getUTCFullYear() + Y); d.setUTCMonth(d.getUTCMonth() + Mo);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime() + D * 864e5 + H * 36e5;
}
function hideOn() { const f = find('Settings', 'key', 'msgHide'); return !!f && String(f.o.value) === '1'; }          // is the whole MESSAGES section hidden from the site? (nothing is deleted)
function setHide(on) { const f = find('Settings', 'key', 'msgHide'), v = on ? '1' : '0'; if (f) setRow('Settings', f.row, { value: v }); else put('Settings', { key: 'msgHide', value: v }); }
function admHideOn() { const f = find('Settings', 'key', 'admMsgHide'); return !!f && String(f.o.value) === '1'; }      // has the founder allowed ADMINS to hide / show the whole messages section?
function setAdmHide(on) { const f = find('Settings', 'key', 'admMsgHide'), v = on ? '1' : '0'; if (f) setRow('Settings', f.row, { value: v }); else put('Settings', { key: 'admMsgHide', value: v }); }
function setLock(on) { const f = find('Settings', 'key', 'msgLock'), v = on ? '1' : '0'; if (f) setRow('Settings', f.row, { value: v }); else put('Settings', { key: 'msgLock', value: v }); }

/* ---------- the cache: a handful of FIXED entries, overwritten in place (the cache is limited to 1000 entries in total, so nothing here may grow with traffic) ----------
   A blob is a string stored as  b_<name>  (meta: stamp:chunks:builtAt)  +  b_<name>_0 … b_<name>_n  (each chunk starts with the 8-character stamp, so a reader can tell
   if it caught a half-overwritten blob and then simply treats it as missing). Stamps change on every write, so they double as the version the page compares. */
function stampNew() { return Utilities.getUuid().replace(/-/g, '').slice(0, 8); }
function blobPut(name, str, at) {                     // -> {v, at} or null when the cache refused it (the data is then simply read from the sheets next time)
  const c = cache(), stamp = stampNew();
  for (const size of [CHUNK, 12000]) {
    const kv = {}; let n = 0;
    for (let i = 0; i < str.length;) {                  // never cut between the two halves of an emoji
      let j = Math.min(i + size, str.length); if (j < str.length) { const k = str.charCodeAt(j - 1); if (k >= 0xD800 && k <= 0xDBFF) j--; }
      kv['b_' + name + '_' + n++] = stamp + str.slice(i, j); i = j;
    }
    if (!n) kv['b_' + name + '_' + n++] = stamp;
    const when = at || Date.now();
    try { c.putAll(kv, 21600); c.put('b_' + name, stamp + ':' + n + ':' + when, 21600); return { v: stamp, at: when }; } catch (e) { /* value too large for the cache: retry with smaller chunks */ }
  }
  c.remove('b_' + name); return null;
}
function metaOf(m) { if (!m) return null; const p = String(m).split(':'); return p.length === 3 ? { v: p[0], n: Number(p[1]), at: Number(p[2]) } : null; }
function blobGet(name, meta) {                         // -> {v, at, str} or null (missing, expired, evicted or torn)
  const c = cache(); meta = meta || metaOf(c.get('b_' + name)); if (!meta) return null;
  const keys = []; for (let i = 0; i < meta.n; i++) keys.push('b_' + name + '_' + i);
  const got = c.getAll(keys); let s = '';
  for (let i = 0; i < keys.length; i++) { const x = got[keys[i]]; if (x == null || x.slice(0, 8) !== meta.v) return null; s += x.slice(8); }
  return { v: meta.v, at: meta.at, str: s };
}
function bump() { const c = cache(); c.remove('b_pub'); c.remove('b_mr'); }      // throw the public data away: the next read rebuilds it from the sheets

/* ---------- reactions: inbox -> fold -> state + counts ---------- */
function noteErr(where, err) {                         // remember the last server-side problem (Script properties) so diagnose() can show it
  try { console.error(where, err); PropertiesService.getScriptProperties().setProperty('lastErr', new Date().toISOString() + ' ' + where + ': ' + String((err && err.stack) || err).slice(0, 500)); } catch (e) {}
}
function legacyRows() {                                 // every row of the OLD reaction tabs (oldest first). Read only: these tabs are never written by this version
  const ss = book(); let out = [];
  ['MsgReactionsOld', 'MsgReactions'].forEach(n => { const t = ss.getSheetByName(n); if (!t) return; const lr = t.getLastRow(); if (lr > 1) out = out.concat(t.getRange(2, 1, lr - 1, Math.max(4, 1)).getValues().map(r => r.slice(0, 4))); });
  return out;
}
function importLegacy() {                               // old reactions -> MsgState. A (message, device) pair that already has a state row is never touched (the state is newer). Returns how many were imported
  const old = legacyRows(); if (!old.length) return 0;
  const last = {}, order = []; old.forEach(r => { const k = String(r[0]) + '|' + String(r[1]); if (!(k in last)) order.push(k); last[k] = [String(r[0]), String(r[1]), String(r[2] || ''), String(r[3] || '')]; });   // the last row of a pair is that device's current reaction
  const st = tab('MsgState'), slr = st.getLastRow(), have = {}, ok = validIds();
  if (slr > 1) st.getRange(2, 1, slr - 1, 2).getValues().forEach(r => have[String(r[0]) + '|' + String(r[1])] = 1);
  const bl = blockedSet(true), add = order.filter(k => !have[k]).map(k => last[k]).filter(r => MSG_EMO.indexOf(r[2]) >= 0 && DEV_RE.test(r[1]) && ok[r[0]] && !bl[String(r[1]).toLowerCase()]);
  if (add.length) { const to = slr + add.length, mx = st.getMaxRows(); if (to > mx) st.insertRowsAfter(mx, Math.max(500, to - mx)); txt(st.getRange(slr + 1, 1, add.length, 4)).setValues(add); }
  return add.length;
}
function migrateOnce() {                                // once per backend generation: bring old reactions back without ever replacing newer state
  const c = cache(); if (c.get('mr6ok')) return;
  const f = find('Settings', 'key', 'mr6'); if (f && String(f.o.value) === '1') { c.put('mr6ok', '1', 21600); return; }
  /* Do not trust the old mr5 flag here. Earlier deployments could set it while MsgState was empty, leaving perfectly valid rows in MsgReactions invisible
     after a refresh. importLegacy is additive: an existing (message, device) state row always wins, so it is safe for live installations. */
  importLegacy(); recount();
  if (f) setRow('Settings', f.row, { value: '1' }); else put('Settings', { key: 'mr6', value: '1' });
  c.put('mr6ok', '1', 21600);
}
/* ---------- reaction blocks: a device code pasted in the ReactBlocks tab (column A) can no longer react ----------
   Nothing about this is shown on the site (not to visitors, not to admin / founder). The blocked device sees a normal site: when it taps a reaction the tap just does not stick. */
function blockRows() {                                  // every row of ReactBlocks that holds a device code: {code, dev (lower case), end (ms, 0 = for ever), note, by, row, live}
  const t = tab('ReactBlocks'), lr = t.getLastRow(), list = [], now = Date.now(); if (lr < 1) return list;
  t.getRange(1, 1, lr, Math.min(4, Math.max(3, t.getMaxColumns()))).getValues().forEach((r, i) => {
    const code = String(r[0] == null ? '' : r[0]).replace(/\s+/g, ''); if (!DEV_RE.test(code)) return;
    let end = 0, x = r[1];                              // column B (optional): the block lasts UNTIL this date (the whole day). Empty / not a date = blocked for ever
    if (x instanceof Date) end = x.getTime() + (x.getHours() === 0 && x.getMinutes() === 0 ? 864e5 : 0);
    else if (String(x || '').trim()) { const q = Date.parse(String(x).trim()); if (!isNaN(q)) end = q + (/\d:\d/.test(String(x)) ? 0 : 864e5); }
    list.push({ code: code, dev: code.toLowerCase(), end: end, note: String(r[2] == null ? '' : r[2]), by: String(r[3] == null ? '' : r[3]), row: i + 1, live: !end || end > now });
  });
  return list;
}
function blockedList(fresh) {                           // the LIVE blocked device codes, lower case (a short cache keeps the tap path fast)
  const c = cache(); if (!fresh) { const g = c.get('rbl'); if (g != null) { try { return JSON.parse(g); } catch (e) {} } }
  const list = []; blockRows().forEach(r => { if (r.live && list.indexOf(r.dev) < 0) list.push(r.dev); });
  try { c.put('rbl', JSON.stringify(list), 20); } catch (e) {}
  return list;
}
function blockedSet(fresh) { const s = {}; blockedList(fresh).forEach(v => { s[v] = 1; }); return s; }
function syncBlocks(force) {                            // CALLER HOLDS THE LOCK. Deletes every stored reaction of the blocked devices and rebuilds the totals (only when the list changed, or when forced)
  const list = blockedList(true), sig = 's:' + list.join(','), c = cache();
  if (!force && c.get('rbsig') === sig) return 0;
  let n = 0;
  if (list.length) { const set = {}; list.forEach(v => { set[v] = 1; }); n = dropRows('MsgState', x => !!set[String(x.dev).toLowerCase()]).length; }
  if (n || force) recount(); else bump();
  try { c.put('rbsig', sig, 21600); } catch (e) {}
  return n;
}
function sweepBlocks() {                               // CALLER HOLDS THE LOCK. Deletes any reaction row of a blocked device, however it got there (e.g. an old deployment that does not know the list)
  const set = blockedSet(true); if (!Object.keys(set).length) return 0;
  const n = dropRows('MsgState', x => !!set[String(x.dev).toLowerCase()]).length; if (n) recount(); return n;
}
function maybeBlocks() {                                // a reader notices a change of the list (every 15 s at most) and sweeps stray rows (every 5 min): never waits for a busy lock
  const c = cache(); if (c.get('rbchk')) return; c.put('rbchk', '1', 15);
  const sig = 's:' + blockedList(true).join(','), changed = c.get('rbsig') !== sig, due = !c.get('rbswp');
  if (!changed && !due) return;
  if (!changed && sig === 's:') { c.put('rbswp', '1', 300); return; }
  const lock = LockService.getScriptLock(); let got = false;
  try { got = lock.tryLock(500); } catch (x) {}
  if (!got) return;
  try { if (changed) syncBlocks(false); sweepBlocks(); c.put('rbswp', '1', 300); } catch (err) { noteErr('syncBlocks', err); } finally { lock.releaseLock(); }
}
function diagnoseBlocks() {                             // run from the editor: shows what was read from ReactBlocks and how many reaction rows each blocked device has in MsgState
  const list = blockedList(true); Logger.log('ReactBlocks: ' + list.length + ' device code(s) read: ' + (list.join(', ') || 'none'));
  const t = tab('ReactBlocks'), lr = t.getLastRow(); if (lr >= 1) t.getRange(1, 1, lr, 1).getValues().forEach((r, i) => { const v = String(r[0] == null ? '' : r[0]); if (v.trim() && !DEV_RE.test(v.replace(/\s+/g, ''))) Logger.log('Row ' + (i + 1) + ' is NOT a valid device code: "' + v + '"'); });
  const st = tab('MsgState'), n = st.getLastRow(), v = n > 1 ? st.getRange(2, 1, n - 1, 4).getValues() : [];
  list.forEach(d => { const mine = v.filter(r => String(r[1]).toLowerCase() === d); Logger.log(d + ' -> ' + mine.length + ' row(s) in MsgState' + (mine.length ? ', last at ' + mine[mine.length - 1][3] : '')); });
  Logger.log('If a blocked code still has rows that come back after a sweep, a second deployment (old version) is writing them: Deploy > Manage deployments, and use ONE deployment on the newest version.');
}
function blockedReply(id) {                             // the answer a blocked device gets: "ok" with the REAL totals (its own tap is not in them) + a flag the page uses to take its tap back
  let cn = {}; try { const b = blobGet('mr'); cn = (b ? JSON.parse(b.str) : readCounts())[id] || {}; } catch (e) {}
  return out({ ok: 1, counts: cn, blocked: 1 });
}
function applyReactBlocks() {                           // run from the editor (or by the optional edit trigger): applies the ReactBlocks list right now
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try { const n = syncBlocks(true); Logger.log('ReactBlocks applied: ' + blockedList(true).length + ' device(s) blocked, ' + n + ' stored reaction(s) deleted.'); } finally { lock.releaseLock(); }
}
function onReactBlockEdit(e) { try { if (e && e.range && e.range.getSheet().getName() === 'ReactBlocks') applyReactBlocks(); } catch (x) { noteErr('onReactBlockEdit', x); } }
function installReactBlockTrigger() {                   // OPTIONAL: run once from the editor. Makes a new row in ReactBlocks take effect the moment you type it (without it, it takes effect within seconds of the next visit / tap)
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'onReactBlockEdit') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('onReactBlockEdit').forSpreadsheet(SHEET_ID).onEdit().create();
  Logger.log('OK: edits of the ReactBlocks tab now apply at once.');
}
function msgOrder() {                                   // ids of every message in sheet order + the pinned one ('' if none)
  const t = tab('Messages'), lr = t.getLastRow(); if (lr < 2) return { ids: [], pin: '' };
  const h = heads(t), ic = h.indexOf('id'), pc = h.indexOf('pin');
  const ids = t.getRange(2, ic + 1, lr - 1, 1).getValues().map(r => String(r[0]));
  let pin = ''; if (pc >= 0) { const p = t.getRange(2, pc + 1, lr - 1, 1).getValues(); for (let i = p.length - 1; i >= 0; i--) if (String(p[i][0]) === '1') { pin = ids[i]; break; } }
  return { ids: ids, pin: pin };
}
function photoOrder() {                                 // ids of every photo post in sheet order
  const t = tab('Photos'), lr = t.getLastRow(); if (lr < 2) return [];
  const c = heads(t).indexOf('id'); if (c < 0) return [];
  return t.getRange(2, c + 1, lr - 1, 1).getValues().map(r => String(r[0]));
}
function validIds(mo, po) {                             // EVERY id that can hold reactions: wall messages AND photo posts. (Anything not in here is treated as "deleted" and its reactions are dropped, so a photo id MUST be listed.)
  const v = {}; (mo || msgOrder()).ids.forEach(i => v[i] = 1); (po || photoOrder()).forEach(i => v[i] = 1); return v;
}
function windowIds(o, po) { const s = {}; o.ids.slice(-MSG_WINDOW).forEach(i => s[i] = 1); if (o.pin) s[o.pin] = 1; (po || []).slice(-PHOTO_WINDOW).forEach(i => s[i] = 1); return s; }
function tallies(state, valid) {                        // state rows [msg, dev, emoji] -> {msg: {emoji: n}}
  const cnt = {};
  state.forEach(r => { const m = r[0], e = r[2]; if (!e || !valid[m]) return; const c = cnt[m] = cnt[m] || {}; c[e] = (c[e] || 0) + 1; });
  return cnt;
}
function writeCounts(cnt) {                             // MsgCounts = the totals, rewritten in one go (it only has one row per message that has reactions)
  const t = tab('MsgCounts'), lr = t.getLastRow();
  const list = Object.keys(cnt).map(m => [m].concat(MSG_EMO.map(e => String(cnt[m][e] || 0))));
  if (list.length) { const to = 1 + list.length, mx = t.getMaxRows(); if (to > mx) t.insertRowsAfter(mx, Math.max(500, to - mx)); txt(t.getRange(2, 1, list.length, MSG_COUNT_COLS)).setValues(list); }
  const used = 1 + list.length;                          // write first, then clear only the leftover rows: a reader never finds the totals empty
  if (lr > used) t.getRange(used + 1, 1, lr - used, MSG_COUNT_COLS).clearContent();
}
function recount() {                                    // rebuild MsgCounts from the state rows (safe to run any time from the editor: it repairs any drift)
  const t = tab('MsgState'), lr = t.getLastRow(), valid = validIds();
  const st = lr > 1 ? t.getRange(2, 1, lr - 1, 3).getValues().map(r => [String(r[0]), String(r[1]), String(r[2] || '')]) : [];
  writeCounts(tallies(st, valid)); bump();
}
function readCounts() {                                 // MsgCounts -> {msg: {emoji: n}} (only non-zero)
  const t = tab('MsgCounts'), lr = t.getLastRow(), cnt = {}; if (lr < 2) return cnt;
  t.getRange(2, 1, lr - 1, MSG_COUNT_COLS).getValues().forEach(r => { const o = {}; MSG_EMO.forEach((e, i) => { const n = Number(r[i + 1]) || 0; if (n > 0) o[e] = n; }); if (Object.keys(o).length) cnt[String(r[0])] = o; });
  return cnt;
}
function mrStr(cnt, win) {                              // the small public blob: counts of the messages the page shows
  return JSON.stringify(cnt);                            // ALL totals: a window by sheet rows (hidden notes + replies included) left visible notes without their reactions
}
function mrPut(cnt, win) { return blobPut('mr', mrStr(cnt, win)); }
function fold() {                                       // CALLER HOLDS THE LOCK. Applies every tap waiting in the inbox in one pass. -> {cnt, valid} | null (nothing was waiting)
  migrateOnce();
  syncBlocks(false); const bl = blockedSet(true);       // blocked devices: their stored reactions are already deleted, and their taps below are thrown away
  const inb = tab('MsgInbox'), ilr = inb.getLastRow(); if (ilr < 2) return null;
  const t0 = Date.now();
  const lines = inb.getRange(2, 1, ilr - 1, 1).getValues().map(r => String(r[0]));
  const mo = msgOrder(), po = photoOrder(), valid = validIds(mo, po);
  const st = tab('MsgState'), slr = st.getLastRow();
  const sv = slr > 1 ? st.getRange(2, 1, slr - 1, 3).getValues().map(r => [String(r[0]), String(r[1]), String(r[2] || '')]) : [];
  const idx = new Map(); sv.forEach((r, i) => idx.set(r[0] + '|' + r[1], i));
  const add = []; let lo = -1, hi = -1;
  lines.forEach(L => {                                  // in the order the taps arrived: the last tap of a device on a message wins
    const p = L.split('|'); if (p.length < 4) return;
    const em = p[0] === 'none' ? '' : p[0], msg = p[1], dev = p[2];
    if ((em && MSG_EMO.indexOf(em) < 0) || !valid[msg] || !DEV_RE.test(dev) || bl[dev.toLowerCase()]) return;     // unknown / deleted message or a bad line: dropped
    const k = msg + '|' + dev, i = idx.get(k);
    if (i === undefined) { if (em) { idx.set(k, sv.length + add.length); add.push([msg, dev, em, p[3] || '']); } return; }
    if (i >= sv.length) { add[i - sv.length][2] = em; return; }
    if (sv[i][2] !== em) { sv[i][2] = em; lo = lo < 0 ? i : Math.min(lo, i); hi = Math.max(hi, i); }
  });
  if (hi >= 0) txt(st.getRange(lo + 2, 3, hi - lo + 1, 1)).setValues(sv.slice(lo, hi + 1).map(r => [r[2]]));     // only the emoji column of the rows that changed
  if (add.length) { const from = slr + 1, to = slr + add.length, mx = st.getMaxRows(); if (to > mx) st.insertRowsAfter(mx, Math.max(500, to - mx)); txt(st.getRange(from, 1, add.length, 4)).setValues(add); }
  const cnt = tallies(sv.concat(add), valid);
  if (hi >= 0 || add.length) writeCounts(cnt);
  inb.getRange(2, 1, ilr - 1, 1).clearContent();        // only now: if anything above failed the taps stay in the inbox and the next fold applies them again (applying twice changes nothing)
  SpreadsheetApp.flush();
  mrPut(cnt, windowIds(mo, po));
  const c = cache(), dur = Date.now() - t0; c.put('fold_at', String(Date.now() + Math.max(FOLD_GAP, 2 * dur)), 60);     // next fold allowed from here
  return { cnt: cnt, valid: valid, blocked: bl };
}
function foldDue() { const t = Number(cache().get('fold_at') || 0); return Date.now() >= t; }
function msgReact(d) {                                  // a tap on a wall message. Its own fast path: it never reads the sheets except through a fold
  const id = clean(d.id, 40), dev = clean(d.dev, 24), em = String(d.emoji || '');
  if (!id || !DEV_RE.test(dev)) return out({ ok: 0, error: 'noauth' });
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return out({ ok: 0, error: 'nomsg' });
  if (em && MSG_EMO.indexOf(em) < 0) return out({ ok: 0, error: 'emoji' });
  if (blockedSet(false)[dev.toLowerCase()]) return blockedReply(id);   // blocked from reacting: nothing is stored, the page takes its tap back
  const lock = LockService.getScriptLock(), w0 = Date.now();
  try { lock.waitLock(REACT_WAIT); } catch (x) { return out({ ok: 0, error: 'busy' }); }
  const queued = Date.now() - w0 > 150;                 // had to wait for the lock = other taps are lining up behind this one
  try {
    inboxAdd((em || 'none') + '|' + id + '|' + dev + '|' + new Date().toISOString());
    let r = null;
    if (!queued || foldDue()) { try { r = fold(); } catch (err) { noteErr('fold(tap)', err); } }   // quiet site: fold at once (the tap shows for everybody immediately). Busy site: one fold per FOLD_GAP handles the whole queue. A failed fold is harmless: the tap is safe in the inbox and the next fold applies it
    if (r && r.blocked[dev.toLowerCase()]) return blockedReply(id);                  // blocked since the cached list was read: nothing was stored (fold dropped the tap)
    if (r && !r.valid[id]) return out({ ok: 0, error: 'nomsg' });                    // the message was deleted meanwhile
    return out(r ? { ok: 1, counts: r.cnt[id] || {} } : { ok: 1, pending: 1 });
  } catch (err) { console.error(err); return out({ ok: 0, error: 'server', detail: String(err).slice(0, 160) }); }
  finally { lock.releaseLock(); }
}
function inboxAdd(line) {                               // append without appendRow's implicit formatting work; the caller already owns the lock
  const t = tab('MsgInbox'), row = t.getLastRow() + 1;
  if (row > t.getMaxRows()) t.insertRowsAfter(t.getMaxRows(), Math.max(500, row - t.getMaxRows()));
  txt(t.getRange(row, 1)).setValue(line);
}
function maybeFold() {                                  // a reader helps: if taps are waiting and nobody folded lately, fold them now (never waits for a busy lock)
  const c = cache(); if (c.get('chk')) return; c.put('chk', '1', 2);
  if (!foldDue() || tab('MsgInbox').getLastRow() < 2) return;
  const lock = LockService.getScriptLock(); let got = false;
  try { got = lock.tryLock(500); } catch (x) {}
  if (!got) return;
  try { fold(); } catch (err) { noteErr('fold(reader)', err); } finally { lock.releaseLock(); }
}

/* ---------- public data: built once, kept in a few cache entries, patched in place by writes ---------- */
function buildPub() {
  const M = pubModel(), win = M.vis.slice(-MSG_WINDOW), pinId = msgOrder().pin;                 // visitors only ever get the VISIBLE notes (hidden ones are not in the data at all), each with its visible replies inside
  const msgs = win.slice().reverse().map(M.pub);
  const pin = pinId && M.visSet[pinId] && !win.some(m => String(m.id) === pinId) ? M.vis.find(m => String(m.id) === pinId) : null;     // a pinned note that is older than the window is still shown
  if (pin) msgs.unshift(M.pub(pin));
  const P = tailRows('Photos', PHOTO_WINDOW);
  const votes = {}; rows('Votes').forEach(r => { const k = r.poll + '_' + r.option; votes[k] = (votes[k] || 0) + 1; });
  return { at: Date.now(), locked: lockOn() ? 1 : 0, hidden: hideOn() ? 1 : 0, photos: P.list.slice().reverse().map(r => ({ id: String(r.id), name: r.name, category: r.category, caption: r.caption, date: r.date, fileId: r.fileId, uid: String(r.uid || ''), bn: devId(r.dev) ? 1 : 0, more: String(r.more || ''), badge: String(r.badge || ''), video: String(r.video || ''), vdur: Number(r.vdur) || 0 })),
    fr: frameCfg(), messages: msgs, votes: votes, oldest: win.length ? String(win[0].id) : '', more: M.vis.length > win.length ? 1 : 0, total: M.vis.length };      // total = how many VISIBLE main notes exist (older ones load as the reader scrolls)
}
function buildAll() { return { d: buildPub(), cnt: readCounts(), win: windowIds(msgOrder(), photoOrder()) }; }
function loadAll(wantV) {                               // the cached public data, rebuilt if missing / too old. Normal page loads never touch a sheet. -> {v, pub, mr} (pub / mr are strings, or null when wantV already matches)
  const c = cache(), got = c.getAll(['b_pub', 'b_mr']), mp = metaOf(got.b_pub), mm = metaOf(got.b_mr);
  const fresh = mp && mm && Date.now() - mp.at <= REBUILD_MS;
  if (fresh && wantV && wantV === mp.v + mm.v) return { v: wantV, pub: null, mr: null };      // the page already has exactly this: not even the chunks are read
  const pub = mp && blobGet('pub', mp), mr = mm && blobGet('mr', mm);
  if (pub && mr && fresh) return { v: pub.v + mr.v, pub: pub.str, mr: mr.str };
  const lock = LockService.getScriptLock(); let own = false;
  try { own = lock.tryLock(pub && mr ? 0 : 4000); } catch (x) {}      // an old copy is served at once while one request refreshes it; a missing copy is worth waiting for
  if (!own) {
    if (pub && mr) return { v: pub.v + mr.v, pub: pub.str, mr: mr.str };
    const b = buildAll(); return { v: stampNew() + stampNew(), pub: JSON.stringify(b.d), mr: mrStr(b.cnt, b.win) };     // built without the lock: answered, not stored
  }
  try {
    const p2 = blobGet('pub'), m2 = blobGet('mr');                              // somebody may have rebuilt while we waited
    if (p2 && m2 && Date.now() - p2.at <= REBUILD_MS) return { v: p2.v + m2.v, pub: p2.str, mr: m2.str };
    migrateOnce();
    const b = buildAll(), ps = JSON.stringify(b.d), ms = mrStr(b.cnt, b.win), sp = blobPut('pub', ps, b.d.at), sm = blobPut('mr', ms);
    return { v: (sp ? sp.v : stampNew()) + (sm ? sm.v : stampNew()), pub: ps, mr: ms };
  } finally { lock.releaseLock(); }
}
let PATCHED = false;                                                          // did this write already refresh the cached public data?
function patch(fn) {                                                          // apply a small change to the cached public data (called by writes, inside the write lock)
  PATCHED = true;
  const b = blobGet('pub'); if (!b || Date.now() - b.at > REBUILD_MS) { bump(); return; }
  let d; try { d = JSON.parse(b.str); fn(d); } catch (e) { bump(); return; }
  if (!blobPut('pub', JSON.stringify(d), b.at)) bump();
}
function frameImage() {                                  // the staff-chosen frame picture as a data URL: the page falls back to it if the browser refuses the Drive link on its canvas
  const id = setGet('frameFile'); if (!id) return out({ ok: 0 });
  try { const b = DriveApp.getFileById(id).getBlob(); return out({ ok: 1, data: 'data:image/png;base64,' + Utilities.base64Encode(b.getBytes()) }); } catch (x) { return out({ ok: 0 }); }
}
function msgPage(p) {                                                         // older notes, one page: ?scope=msgs&before=<id of the oldest note you have>. Hidden notes are skipped on the server; every note comes with its visible replies
  const before = clean(p.before, 40), M = pubModel(), idx = M.vis.findIndex(m => String(m.id) === before);
  if (idx < 0) return out({ ok: 1, messages: [], mr: {}, oldest: '', more: 0, gone: 1, total: M.vis.length });
  const per = Math.min(500, Math.max(1, Math.floor(Number(p.n)) || MSG_PAGE)), lo = Math.max(0, idx - per), list = M.vis.slice(lo, idx);
  const cnt = readCounts(), mr = {}; list.forEach(m => { const k = String(m.id); if (cnt[k]) mr[k] = cnt[k]; });
  return out({ ok: 1, messages: list.slice().reverse().map(M.pub), mr: mr, oldest: list.length ? String(list[0].id) : '', more: lo > 0 ? 1 : 0, total: M.vis.length });
}
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.scope === 'msgs') return msgPage(p);
  if (p.scope === 'frame') return frameImage();
  try { maybeFold(); } catch (err) { console.error(err); }
  try { maybeBlocks(); } catch (err) { console.error(err); }
  const a = loadAll(p.v ? String(p.v) : '');
  if (!a.pub) return out({ ok: 1, same: 1, v: a.v });                          // the caller already has this exact version: send nothing else
  return raw('{"ok":1,"v":"' + a.v + '",' + a.pub.slice(1, -1) + ',"mr":' + a.mr + '}');
}

/* ---------- write ---------- */
function doPost(e) {
  let d, A;
  try { d = JSON.parse(e.postData.contents); } catch (x) { return out({ ok: 0, error: 'badjson' }); }
  if (d.action === 'msgreact') return msgReact(d);
  if (d.action === 'vidstart') return vidStart(d);        // video upload pieces never take the global lock (they do not touch the sheets' data)
  if (d.action === 'vidchunk') return vidChunk(d);
  if (d.action === 'vidget') return vidGet(d);            // read-only: sends a video file back in pieces (fallback when Drive refuses to stream it to the page)
  A = ACT[d.action]; if (!A) return out({ ok: 0, error: 'action' });
  const rid = /^[a-z0-9]{8,16}$/.test(String(d.rid || '')) ? String(d.rid) : '', c = cache();     // request id: the same write sent twice (a retry) is done only once
  const again = () => { const p = rid ? c.get('rid_' + rid) : null; return p ? raw(p) : null; };
  let hit = again(); if (hit) return hit;
  const lock = LockService.getScriptLock();
  try { lock.waitLock(LOCK_WAIT); } catch (x) { return out({ ok: 0, error: 'busy' }); }
  try {
    hit = again(); if (hit) return hit;                                        // an earlier try of this same request finished while we waited
    PATCHED = false;
    const res = A(d, new Date().toISOString(), rid || Utilities.getUuid().slice(0, 8)), body = res.getContent(), ok = body.indexOf('"ok":1') > -1;
    if (ok && !PATCHED && ['auth', 'bancheck', 'listbans', 'rblist', 'ban', 'unban', 'hiddenmsgs'].indexOf(d.action) < 0) bump();     // writes that did not patch the public data throw it away
    if (ok && rid && d.action !== 'hiddenmsgs') { try { c.put('rid_' + rid, body, RID_TTL); } catch (x) { } }      // the request-id copy must never turn a finished action into an error (the cache refuses values over 100 KB)
    return res;
  } catch (err) { console.error(err); return out({ ok: 0, error: 'server', detail: String(err).slice(0, 160) }); }
  finally { lock.releaseLock(); }
}
/* ---------- video upload: browser -> (this script) -> Google Drive resumable upload, 1 MB at a time ---------- */
function vidWho(d) {                                    // who may upload: staff (right key) or a visitor device that is not blocked. -> '' (ok) or an error response
  const r = d.key ? role(d.key) : '';
  if (d.key && !r) return out({ ok: 0, error: adminState(d.key) });
  if (!r) { const dev = devId(d.dev); if (!dev) return out({ ok: 0, error: 'refresh' }); const bn = banOf(dev, 'photo'); if (bn) return banErr(bn, 'photo'); }
  return null;
}
function vidStart(d) {                                  // -> { ok, session }  (a Drive upload address for ONE file in our folder)
  const bad = vidWho(d); if (bad) return bad;
  const size = Math.floor(Number(d.size) || 0), mime = String(d.mime || '').split(';')[0].toLowerCase();
  if (size < 1 || size > MAX_VID || VID_MIME.indexOf(mime) < 0) return out({ ok: 0, error: 'videofile' });
  if (!d.key && limited('vs_' + devId(d.dev), 20)) return out({ ok: 0, error: 'wait' });
  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'post', contentType: 'application/json; charset=UTF-8', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
    payload: JSON.stringify({ name: 'v_' + Utilities.getUuid().slice(0, 8) + (mime === 'video/webm' ? '.webm' : '.mp4'), mimeType: mime, parents: [folder().getId()] })
  });
  const h = res.getAllHeaders(), loc = String(h.Location || h.location || '');
  if (res.getResponseCode() !== 200 || loc.indexOf(VID_UP) !== 0) { noteErr('vidStart', res.getContentText().slice(0, 200)); return out({ ok: 0, error: 'server' }); }
  return out({ ok: 1, session: loc });
}
function vidNext(res) {                                 // bytes Drive has kept so far, from a 308 answer
  const h = res.getAllHeaders(), rg = String(h.Range || h.range || ''), m = /bytes=0-(\d+)/.exec(rg);
  return m ? Number(m[1]) + 1 : 0;
}
function vidChunk(d) {                                  // one piece: { session, start, total, data (base64) } -> { ok, done:0, next } | { ok, done:1, fileId }
  const bad = vidWho(d); if (bad) return bad;
  const session = String(d.session || ''), start = Math.floor(Number(d.start)), total = Math.floor(Number(d.total));
  if (session.indexOf(VID_UP) !== 0 || !(start >= 0) || !(total > 0) || total > MAX_VID) return out({ ok: 0, error: 'videofile' });
  const bytes = Utilities.base64Decode(String(d.data || '')), end = start + bytes.length - 1;
  if (!bytes.length || end >= total) return out({ ok: 0, error: 'videofile' });
  const res = UrlFetchApp.fetch(session, { method: 'put', contentType: 'application/octet-stream', muteHttpExceptions: true, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + total }, payload: Utilities.newBlob(bytes, 'application/octet-stream') });
  const code = res.getResponseCode();
  if (code === 200 || code === 201) { let id = ''; try { id = JSON.parse(res.getContentText()).id; } catch (x) {} return id ? out({ ok: 1, done: 1, fileId: id }) : out({ ok: 0, error: 'server' }); }
  if (code === 308) return out({ ok: 1, done: 0, next: vidNext(res) });
  const q = UrlFetchApp.fetch(session, { method: 'put', muteHttpExceptions: true, headers: { 'Content-Range': 'bytes */' + total }, payload: '' });       // a repeated / out-of-order piece: ask Drive where it is, the page continues from there
  if (q.getResponseCode() === 308) return out({ ok: 1, done: 0, next: vidNext(q) });
  noteErr('vidChunk', code + ' ' + res.getContentText().slice(0, 160)); return out({ ok: 0, error: 'server' });
}
/* one piece of a video file, as base64: { id, start } -> { ok, size, next, data }. Only files inside the site's own folder that are videos can be read. */
function vidGet(d) {
  const id = String(d.id || ''), start = Math.floor(Number(d.start)), PIECE = 1572864;     // 1.5 MB (a multiple of 3, so every piece is clean base64)
  if (!/^[\w-]{10,}$/.test(id) || !(start >= 0)) return out({ ok: 0, error: 'video' });
  const c = cache(), mk = 'vg_' + id;
  let meta = c.get(mk);
  if (!meta) {
    let f; try { f = DriveApp.getFileById(id); } catch (x) { return out({ ok: 0, error: 'video' }); }
    let inside = false; const ps = f.getParents(); while (ps.hasNext()) { if (ps.next().getId() === folder().getId()) inside = true; }
    if (!inside || String(f.getMimeType()).indexOf('video/') !== 0) return out({ ok: 0, error: 'video' });
    meta = f.getSize() + '|' + f.getMimeType(); c.put(mk, meta, 3600);
  }
  const size = Number(meta.split('|')[0]);
  if (start >= size) return out({ ok: 0, error: 'video' });
  const end = Math.min(size, start + PIECE) - 1;
  const res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media', { muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + start + '-' + end } });
  const code = res.getResponseCode();
  if (code !== 200 && code !== 206) { noteErr('vidGet', code + ' ' + res.getContentText().slice(0, 120)); return out({ ok: 0, error: 'server' }); }
  const bytes = res.getBlob().getBytes();
  if (code === 200 && bytes.length > PIECE) return out({ ok: 0, error: 'server' });     // Range ignored: do not send the whole file in one answer
  return out({ ok: 1, size: size, mime: meta.split('|')[1], next: start + bytes.length, data: Utilities.base64Encode(bytes) });
}
const ACT = {
  message(d, now, id) {                                   // a visitor, or staff posting from the founder / admin link (their message gets a badge)
    const r = d.key ? role(d.key) : '';
    if (d.key && !r) return out({ ok: 0, error: adminState(d.key) });                 // a wrong staff key never falls back to an unmarked visitor post
    const it = { id: id, name: clean(d.name, 30), message: clean(d.message, 240), date: now, badge: r === 'founder' ? 'founder' : r === 'admin' ? 'team' : '', reply: '', rname: '', rtext: '', hide: '0' };      // hide '0' = visible: only messages that existed before the hide column are hidden
    if (!it.name || !it.message) return out({ ok: 0, error: 'empty' });
    let dev = '';
    if (!r) {                                                                         // visitors only (staff are never blocked):
      dev = devId(d.dev); if (!dev) return out({ ok: 0, error: 'refresh' });          //   an old cached page that does not send its device id must reload
      const bn = banOf(dev, 'msg'); if (bn) return banErr(bn, 'msg');                 //   blocked by staff
      if (lockOn()) return out({ ok: 0, error: 'locked' });                           //   closed while the founder has paused messages
      const u = usedOf(dev);                                                          //   ONE main message + REPLY_MAX replies per device, for ever
      if (d.reply ? u.r >= REPLY_MAX : u.m > 0) return out({ ok: 0, error: d.reply ? 'rlimit' : 'once' });
    }
    it.dev = dev;
    if (d.reply) {                                                                    // a reply hangs under its MAIN note (one level). What it answers is read from the real data, never from what the browser sends
      const f = find('Messages', 'id', String(d.reply).slice(0, 60));
      if (!f) return out({ ok: 0, error: 'gone' });                                   // the original was deleted meanwhile
      let root = f.o, hops = 0;
      while (root.reply && hops++ < 20) { const q = find('Messages', 'id', String(root.reply)); if (!q) return out({ ok: 0, error: 'gone' }); root = q.o; }
      if (!r && (isHid(f.o) || isHid(root))) return out({ ok: 0, error: 'gone' });    // a visitor can not answer a hidden note
      it.reply = String(root.id); it.rname = f.o.reply ? clean(f.o.name, 30) : '';    // answering a reply: its author's name is kept, to show "@name"
    }
    if (!r && limited(d.cid, COOLDOWN)) return out({ ok: 0, error: 'wait' });
    put('Messages', it);
    if (dev) put('MsgDevs', { dev: dev, date: now, kind: it.reply ? 'r' : 'm' });      // this device has now used part of its allowance
    patch(x => {
      if (it.reply) { const root = x.messages.find(m => String(m.id) === it.reply); if (root && !(root.replies || []).some(m => String(m.id) === it.id)) (root.replies = root.replies || []).push(pubMsg(it)); return; }       // (a reply of a hidden note is not in the public data at all)
      if (x.messages.some(m => String(m.id) === it.id)) return; x.messages.unshift(pubMsg(it)); if (x.total != null) x.total++; if (x.messages.length > MSG_WINDOW + 1) { x.messages = x.messages.slice(0, MSG_WINDOW + 1); x.more = 1; x.oldest = String(x.messages[x.messages.length - 1].id); } });
    return out({ ok: 1, item: pubMsg(it) });
  },
  photo(d, now, id) {                                      // visitor photo, or staff posting from the founder / admin link (their post gets the class-logo avatar)
    const img = String(d.image || ''); if (img.indexOf('data:image/') !== 0 || img.length > MAX_B64) return out({ ok: 0, error: 'image' });
    const r = d.key ? role(d.key) : '';
    if (d.key && !r) return out({ ok: 0, error: adminState(d.key) });                 // a wrong staff key never falls back to an unmarked visitor post
    const name = clean(d.name, 30) || 'Anonymous';
    let dev = '';
    if (!r) {                                                                         // visitors only (staff are never blocked or rate-limited):
      dev = devId(d.dev); if (!dev) return out({ ok: 0, error: 'refresh' });
      const bn = banOf(dev, 'photo'); if (bn) return banErr(bn, 'photo');             // blocked by staff: refused before anything is stored
      if (limited(d.cid, COOLDOWN)) return out({ ok: 0, error: 'wait' });
    }
    const badge = r === 'founder' ? 'founder' : r === 'admin' ? 'team' : '';
    const bytes = Utilities.base64Decode(img.split(',')[1]);
    const f = folder().createFile(Utilities.newBlob(bytes, 'image/jpeg', id + '.jpg'));
    f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    const it = { id: id, name: name, category: clean(d.category, 40), caption: clean(d.caption, 140), date: now, fileId: f.getId(), uid: '', dev: dev, more: '', badge: badge };
    put('Photos', it);
    patch(x => { if (x.photos.some(m => m.id === it.id)) return; x.photos.unshift({ id: it.id, name: it.name, category: it.category, caption: it.caption, date: it.date, fileId: it.fileId, uid: '', bn: dev ? 1 : 0, more: '', badge: badge }); x.photos = x.photos.slice(0, PHOTO_WINDOW); });
    return out({ ok: 1, item: noDev(it) });
  },
  video(d, now, id) {                                      // the video file is already in Drive (vidstart + vidchunk): this creates the post. image = the poster picture (one frame of the clip)
    const img = String(d.image || ''); if (img.indexOf('data:image/') !== 0 || img.length > MAX_B64) return out({ ok: 0, error: 'image' });
    const r = d.key ? role(d.key) : '';
    if (d.key && !r) return out({ ok: 0, error: adminState(d.key) });
    const name = clean(d.name, 30) || 'Anonymous', vid = clean(d.videoId, 80), dur = Math.max(1, Math.min(MAX_VID_SEC, Math.round(Number(d.dur) || 0)));
    if (!/^[\w-]{10,}$/.test(vid)) return out({ ok: 0, error: 'video' });
    let dev = '';
    if (!r) {
      dev = devId(d.dev); if (!dev) return out({ ok: 0, error: 'refresh' });
      const bn = banOf(dev, 'photo'); if (bn) return banErr(bn, 'photo');
      if (limited(d.cid, COOLDOWN)) return out({ ok: 0, error: 'wait' });
    }
    let vf; try { vf = DriveApp.getFileById(vid); } catch (x) { return out({ ok: 0, error: 'video' }); }
    const inside = (() => { const ps = vf.getParents(), fid = folder().getId(); while (ps.hasNext()) if (ps.next().getId() === fid) return true; return false; })();
    if (!inside || vf.getSize() > MAX_VID || String(vf.getMimeType()).indexOf('video/') !== 0) { trashFile(vid); return out({ ok: 0, error: 'video' }); }      // only files this backend created in its own folder
    if (rows('Photos').some(x => String(x.video) === vid)) return out({ ok: 0, error: 'video' });                                                            // one video file = one post
    vf.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    const badge = r === 'founder' ? 'founder' : r === 'admin' ? 'team' : '';
    const pf = folder().createFile(Utilities.newBlob(Utilities.base64Decode(img.split(',')[1]), 'image/jpeg', id + '.jpg'));
    pf.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    const it = { id: id, name: name, category: clean(d.category, 40), caption: clean(d.caption, 140), date: now, fileId: pf.getId(), uid: '', dev: dev, more: '', badge: badge, video: vid, vdur: dur };
    put('Photos', it);
    patch(x => { if (x.photos.some(m => m.id === it.id)) return; x.photos.unshift({ id: it.id, name: it.name, category: it.category, caption: it.caption, date: it.date, fileId: it.fileId, uid: '', bn: dev ? 1 : 0, more: '', badge: badge, video: vid, vdur: dur }); x.photos = x.photos.slice(0, PHOTO_WINDOW); });
    return out({ ok: 1, item: noDev(it) });
  },
  photoadd(d, now) {                                       // the SAME visitor adds one more picture to the post they just made (a carousel). One picture per request, so the global lock is never held for long
    const img = String(d.image || ''); if (img.indexOf('data:image/') !== 0 || img.length > MAX_B64) return out({ ok: 0, error: 'image' });
    const r = d.key ? role(d.key) : '';
    if (d.key && !r) return out({ ok: 0, error: adminState(d.key) });
    let dev = '';
    if (!r) { dev = devId(d.dev); if (!dev) return out({ ok: 0, error: 'refresh' }); const bn = banOf(dev, 'photo'); if (bn) return banErr(bn, 'photo'); }
    const pid = clean(d.id, 40), f = pid ? find('Photos', 'id', pid) : null; if (!f) return out({ ok: 0, error: 'gone' });
    if (r ? !String(f.o.badge || '') : devId(f.o.dev) !== dev) return out({ ok: 0, error: 'noauth' });                  // only the device that made the post can add to it (staff: only to staff posts)
    if (Date.now() - Date.parse(String(f.o.date)) > ADD_WINDOW) return out({ ok: 0, error: 'late' });
    const more = String(f.o.more || '').split(',').map(x => x.trim()).filter(Boolean);
    if (more.length >= MAX_MORE) return out({ ok: 0, error: 'many' });
    const file = folder().createFile(Utilities.newBlob(Utilities.base64Decode(img.split(',')[1]), 'image/jpeg', pid + '_' + (more.length + 2) + '.jpg'));
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    more.push(file.getId()); const joined = more.join(',');
    setRow('Photos', f.row, { more: joined });
    patch(x => { const p = x.photos.find(q => String(q.id) === pid); if (p) p.more = joined; });
    return out({ ok: 1, fileId: file.getId(), n: more.length + 1 });
  },
  vote(d, now) {
    const poll = Number(d.poll) || 0, option = Number(d.option) || 0; put('Votes', { poll: poll, option: option, date: now });
    patch(x => { const k = poll + '_' + option; x.votes[k] = (x.votes[k] || 0) + 1; });
    return out({ ok: 1 });
  },
  adminvisit(d, now) {                                  // anonymous audit entry: one request is sent whenever #admin / #founder opens. No browser permission is requested.
    const link = d.link === 'founder' ? 'founder' : d.link === 'admin' ? 'admin' : '';
    if (!link) return out({ ok: 0, error: 'link' });
    const ua = clean(d.ua, 500), type = clean(d.deviceType, 24), platform = clean(d.platform, 80), browser = clean(d.browser, 80);
    put('AdminVisits', { date: now, deviceId: devId(d.dev), link: link, deviceType: type, platform: platform, browser: browser, userAgent: ua });
    return out({ ok: 1 });
  },
  auth(d) { const s = adminState(d.key); return out(s === 'ok' ? { ok: 1, role: role(d.key), locked: lockOn() ? 1 : 0, hidden: hideOn() ? 1 : 0, ahide: admHideOn() ? 1 : 0 } : { ok: 0, error: s }); },
  bancheck(d) {                                            // anyone: "is THIS device blocked right now?" (the page asks before it uploads a heavy photo)
    const dv = devId(d.dev), m = banOf(dv, 'msg'), p = banOf(dv, 'photo');
    return out({ ok: 1, now: Date.now(), msg: m ? banInfo(m, 'msg') : null, photo: p ? banInfo(p, 'photo') : null, posted: usedOf(dv).m > 0 ? 1 : 0, rused: usedOf(dv).r });      // posted = its main message is used · rused = replies used (of REPLY_MAX)
  },
  ban(d) {                                                 // admin or founder: block the device behind one message / photo from posting messages, photos or both, for any span
    const st = adminState(d.key); if (st !== 'ok') return out({ ok: 0, error: st });   // admin OR founder
    const yes = v => v === true || v === 1 || v === '1', msg = yes(d.msg), photo = yes(d.photo);
    if (!msg && !photo) return out({ ok: 0, error: 'what' });
    const n = k => { const x = Number(d[k] || 0); return Math.floor(x) === x && x >= 0 && x <= 9999 ? x : NaN; };
    const Y = n('y'), Mo = n('mo'), D = n('d'), H = n('h');
    if ([Y, Mo, D, H].some(isNaN) || Y + Mo + D + H === 0) return out({ ok: 0, error: 'span' });
    let f, label = '';
    const one = (v, n) => clean(String(v || '').replace(/\s+/g, ' '), n);                      // the label keeps the WHOLE name and the WHOLE text / caption: "name \n text"
    if (d.type === 'photo') { f = find('Photos', 'id', String(d.id)); if (f) label = one(f.o.name, 30) + '\n📷 ' + (one(f.o.caption, 140) || 'Photo'); }
    else { f = find('Messages', 'id', String(d.id)); if (f) label = one(f.o.name, 30) + '\n' + one(f.o.message, 240); }
    if (!f) return out({ ok: 0, error: 'gone' });
    const dev = devId(f.o.dev); if (!dev) return out({ ok: 0, error: 'nodev' });      // posted before devices were recorded (or by staff)
    const now = Date.now(), until = Math.min(addSpan(now, Y, Mo, D, H), Date.UTC(9999, 11, 31));
    const by = role(d.key) === 'founder' ? 'founder' : 'admin', b = find('Bans', 'dev', dev);
    if (b && by !== 'founder' && String(b.o.by) === 'founder' && Number(b.o.until) > now && (String(b.o.msg) === '1' || String(b.o.photo) === '1')) return out({ ok: 0, error: 'founderlock' });   // the admin can not replace (shorten / change) a block the founder set
    const row = { dev: dev, msg: msg ? '1' : '', photo: photo ? '1' : '', from: now, until: until, label: label, by: by };
    if (b) setRow('Bans', b.row, row); else put('Bans', row);                          // blocking the same device again replaces its earlier block
    return out({ ok: 1, from: now, until: until, now: now, label: label });
  },
  unban(d) {                                               // admin or founder: lift a block before it ends
    const st = adminState(d.key); if (st !== 'ok') return out({ ok: 0, error: st });   // admin OR founder
    const b = find('Bans', 'dev', devId(d.dev));
    if (b && role(d.key) !== 'founder' && String(b.o.by) === 'founder' && Number(b.o.until) > Date.now()) return out({ ok: 0, error: 'founderlock' });   // a block set by the founder can only be lifted by the founder
    if (b) setRow('Bans', b.row, { msg: '', photo: '', until: '0' });
    return out({ ok: 1 });
  },
  listbans(d) {                                            // admin or founder: the blocks that are still running
    const st = adminState(d.key); if (st !== 'ok') return out({ ok: 0, error: st });   // admin OR founder
    const now = Date.now(), me = role(d.key), list = rows('Bans').filter(r => Number(r.until) > now && (String(r.msg) === '1' || String(r.photo) === '1'))
      .map(r => ({ dev: String(r.dev), msg: String(r.msg) === '1', photo: String(r.photo) === '1', from: Number(r.from) || 0, until: Number(r.until), label: String(r.label || ''), locked: me !== 'founder' && String(r.by) === 'founder' ? 1 : 0 }))   // locked = set by the founder, so this staff member can not lift it
      .sort((a, b) => a.until - b.until);
    return out({ ok: 1, now: now, bans: list });
  },
  rblist(d) {                                              // FOUNDER only: the devices blocked from reacting (live blocks only)
    if (role(d.key) !== 'founder') return out({ ok: 0, error: 'action' });      // FOUNDER only: an admin key gets the same answer as for an action that does not exist
    const me = role(d.key), seen = {}, list = [];
    blockRows().forEach(r => { if (!r.live || seen[r.dev]) return; seen[r.dev] = 1; list.push({ dev: r.code, until: r.end, note: r.note, locked: me !== 'founder' && r.by === 'founder' ? 1 : 0 }); });
    return out({ ok: 1, now: Date.now(), blocks: list });
  },
  rbadd(d) {                                               // FOUNDER only: block a device code from reacting (optionally until the end of a day). Its stored reactions are deleted at once
    if (role(d.key) !== 'founder') return out({ ok: 0, error: 'action' });      // FOUNDER only: an admin key gets the same answer as for an action that does not exist
    const code = String(d.dev || '').replace(/\s+/g, ''); if (!DEV_RE.test(code)) return out({ ok: 0, error: 'devcode' });
    let until = ''; if (d.until) { until = String(d.until); if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || isNaN(Date.parse(until))) return out({ ok: 0, error: 'span' }); if (Date.parse(until) + 864e5 <= Date.now()) return out({ ok: 0, error: 'past' }); }
    const by = role(d.key) === 'founder' ? 'founder' : 'admin', low = code.toLowerCase(), mine = blockRows().filter(r => r.dev === low);
    if (by !== 'founder' && mine.some(r => r.live && r.by === 'founder')) return out({ ok: 0, error: 'founderlock' });
    if (mine.length) dropRows('ReactBlocks', x => String(x.dev).replace(/\s+/g, '').toLowerCase() === low);      // blocking the same device again replaces its earlier row
    put('ReactBlocks', { dev: code, date: until, note: clean(d.note, 80), by: by });
    cache().remove('rbl'); const n = syncBlocks(false);
    return out({ ok: 1, removed: n });
  },
  rbdel(d) {                                               // FOUNDER only: lift a reaction block
    if (role(d.key) !== 'founder') return out({ ok: 0, error: 'action' });      // FOUNDER only: an admin key gets the same answer as for an action that does not exist
    const low = String(d.dev || '').replace(/\s+/g, '').toLowerCase(), mine = blockRows().filter(r => r.dev === low);
    if (role(d.key) !== 'founder' && mine.some(r => r.live && r.by === 'founder')) return out({ ok: 0, error: 'founderlock' });
    if (mine.length) {
      dropRows('ReactBlocks', x => String(x.dev).replace(/\s+/g, '').toLowerCase() === low);
      if (mine.some(r => r.row === 1)) { try { tab('ReactBlocks').getRange(1, 1).setValue('dev'); } catch (e) {} }      // a code pasted over the header cell
    }
    cache().remove('rbl'); bump();
    return out({ ok: 1 });
  },
  msghide(d) {                                             // FOUNDER, or an ADMIN while the founder allows it (admhideperm): hide / show the whole MESSAGES section on the site (all messages stay stored)
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    if (role(d.key) !== 'founder' && !admHideOn()) return out({ ok: 0, error: 'perm', ahide: 0 });
    const on = d.on === true || d.on === 1 || d.on === '1';
    setHide(on);
    return out({ ok: 1, hidden: on ? 1 : 0 });
  },
  admhideperm(d) {                                         // FOUNDER ONLY: let admins hide / show the messages section (on) or take that power back (off)
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    if (role(d.key) !== 'founder') return out({ ok: 0, error: 'key' });
    const on = d.on === true || d.on === 1 || d.on === '1';
    setAdmHide(on);
    return out({ ok: 1, ahide: on ? 1 : 0 });
  },
  msglock(d) {                                             // admin or founder: pause / resume messages from visitors (staff can still post)
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    const on = d.on === true || d.on === 1 || d.on === '1';
    setLock(on);
    return out({ ok: 1, locked: on ? 1 : 0 });             // not a patch, so the cached public data is rebuilt on the next read
  },
  pinmsg(d) {                                              // admin: pin a message to the top of the wall / unpin it (pinning one un-pins the others). Cannot change anyone's name or text
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    const m = find('Messages', 'id', clean(d.id, 40)); if (!m) return out({ ok: 0, error: 'nomsg' });
    if (d.pin && (isHid(m.o) || m.o.reply)) return out({ ok: 0, error: 'hiddenmsg' });      // only visible MAIN notes can be pinned               // a hidden note can not be pinned (show it first)
    if (d.pin) {                                           // only one pinned message: clear the pin column first
      const t = tab('Messages'), c = heads(t).indexOf('pin'), lr = t.getLastRow();
      if (c >= 0 && lr > 1) txt(t.getRange(2, c + 1, lr - 1, 1)).setValues(new Array(lr - 1).fill(['']));
    }
    setRow('Messages', m.row, { pin: d.pin ? '1' : '' });
    return out({ ok: 1 });                                 // the cached public data is rebuilt automatically after a write that does not patch it
  },
  frameset(d) {                                            // admin or founder: change the caption and / or the picture of "Frame Your Photo" for everyone. reset = back to what config.js says
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    if (d.reset === true || d.reset === 1) { trashFile(setGet('frameFile')); setDel('frameCap'); setDel('frameFile'); setDel('frameOpens'); return out({ ok: 1, fr: null }); }
    let cap = null, img = String(d.image || '');
    if (d.cap !== undefined && d.cap !== null) cap = String(d.cap).replace(/\r\n?/g, '\n').replace(/[<>]/g, '').split('\n').map(x => x.trim()).filter(Boolean).slice(0, 4).join('\n').slice(0, 400);
    if (img && (img.indexOf('data:image/png;base64,') !== 0 || img.length > MAX_FRAME_B64)) return out({ ok: 0, error: 'image' });      // checked BEFORE anything is saved
    let opens = null;
    if (d.opens !== undefined && d.opens !== null) { opens = String(d.opens).trim(); if (opens && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(opens)) return out({ ok: 0, error: 'opens' }); }      // local date-time like 2026-12-06T18:00 ('' = unlocked now)
    if (cap !== null) setPut('frameCap', cap);
    if (opens !== null) setPut('frameOpens', opens);
    if (img) {
      const f = folder().createFile(Utilities.newBlob(Utilities.base64Decode(img.split(',')[1]), 'image/png', 'frame-' + Date.now() + '.png'));
      f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      trashFile(setGet('frameFile')); setPut('frameFile', f.getId());
    }
    return out({ ok: 1, fr: frameCfg() });
  },
  hidemsg(d) {                                             // admin or founder: hide ONE message from visitors / show it again (nothing is deleted; staff always see it). Not the same as msghide, which hides the whole section
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    const m = find('Messages', 'id', clean(d.id, 40)); if (!m) return out({ ok: 0, error: 'nomsg' });
    const on = d.hide === true || d.hide === 1 || d.hide === '1';
    setRow('Messages', m.row, on ? { hide: '1', pin: '' } : { hide: '0' });            // a hidden note loses its pin
    return out({ ok: 1, hide: on ? 1 : 0 });               // not a patch, so the cached public data is rebuilt on the next read
  },
  hiddenmsgs(d) {                                          // admin or founder: everything visitors can not see: hidden notes, hidden replies, and the visible replies that hang under a hidden note (the public data never contains any of them)
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    const M = pubModel(), cnt = readCounts(), mr = {}, list = [];
    M.all.forEach(m => {
      const k = String(m.id), root = M.repRoot[k];
      if (m.reply && !root) return;                                                   // its original is gone
      const hid = isHid(m), under = root && isHid(M.byId[root]);
      if (!hid && !under) return;
      const x = noDev(m); x.hide = hid ? '1' : '0'; if (!m.reply) x.pin = ''; if (root) x.reply = root; list.push(x);
      if (cnt[k]) mr[k] = cnt[k];
    });
    return out({ ok: 1, messages: list.reverse(), mr: mr });
  },
  delete(d) {                                              // admin: delete a photo or a message
    const s = adminState(d.key); if (s !== 'ok') return out({ ok: 0, error: s });
    const photo = d.type === 'photo', id = String(d.id);
    let kill = {}; kill[id] = 1;
    if (!photo) { let ch = true; const all = rows('Messages'); while (ch) { ch = false; all.forEach(x => { if (x.reply && kill[String(x.reply)] && !kill[String(x.id)]) { kill[String(x.id)] = 1; ch = true; } }); } }      // deleting a note deletes its replies too
    const gone = dropRows(photo ? 'Photos' : 'Messages', x => photo ? String(x.id) === id : !!kill[String(x.id)]);
    if (photo) {
      gone.forEach(x => { trashFile(x.fileId); trashFile(String(x.video || '')); String(x.more || '').split(',').forEach(f => trashFile(f.trim())); });      // every picture of a carousel post (and the video file of a video post)
      if (gone.length) { dropRows('MsgState', x => String(x.msg) === id); recount(); }                                      // its likes go with it
    } else if (gone.length) {
      dropRows('MsgState', x => !!kill[String(x.msg)]);   // its reactions go with it ...
      recount();                                             // ... and the totals are rebuilt (taps still waiting for it in the inbox are dropped by the next fold)
    }
    return out({ ok: 1 });
  }
};

/* ---------- maintenance: run these from the Apps Script editor (select the function, press Run, then View > Logs) ---------- */
function diagnose() {                                   // read-only: shows what the reactions look like inside the sheet, and the last server error
  const L = []; const say = s => { L.push(s); Logger.log(s); };
  const ids = msgOrder().ids, pids = photoOrder(), idSet = validIds();
  say('Messages: ' + ids.length + ' rows · Photo posts: ' + pids.length + ' rows (both can hold reactions / likes)');
  const sh = n => book().getSheetByName(n), rowsOf = t => t ? Math.max(0, t.getLastRow() - 1) : 'MISSING';
  const mrT = sh('MsgState'), cT = sh('MsgCounts'), iT = sh('MsgInbox'), sT = sh('Settings');
  say('Tabs: MsgState=' + rowsOf(mrT) + ' rows, MsgCounts=' + rowsOf(cT) + ' rows, MsgInbox=' + rowsOf(iT) + ' waiting. Old tabs (read only): MsgReactions=' + (sh('MsgReactions') ? rowsOf(sh('MsgReactions')) : 'none') + ', MsgReactionsOld=' + (sh('MsgReactionsOld') ? rowsOf(sh('MsgReactionsOld')) : 'none'));
  const f = sT ? find('Settings', 'key', 'mr6') : null; say('Old reaction recovery imported (Settings mr6): ' + (f ? f.o.value : 'NOT YET'));
  const warn = []; ['MsgState', 'MsgCounts', 'MsgInbox'].forEach(n => { const t = sh(n); if (!t) return; try { const dv = t.getRange(2, 1, Math.max(1, Math.min(t.getMaxRows() - 1, 200)), Math.max(1, t.getLastColumn())).getDataValidations(); if (dv.some(r => r.some(x => x))) warn.push(n); } catch (e) {} });
  if (warn.length) say('WARNING: these tabs have dropdown / validation rules: ' + warn.join(', ') + '. Select the tab, Data > Data validation > Remove all. (A Google Sheets "Table" on them can also block writes: right-click it > Convert to range.)');
  let st = [];
  if (mrT && mrT.getLastRow() > 1) {
    st = mrT.getRange(2, 1, mrT.getLastRow() - 1, 4).getValues();
    let good = 0, known = 0, odd = 0; const msgs = {};
    st.forEach(r => { if (MSG_EMO.indexOf(String(r[2])) >= 0) good++; if (idSet[String(r[0])]) { known++; msgs[String(r[0])] = 1; } if (typeof r[0] !== 'string' || typeof r[1] !== 'string') odd++; });
    say('MsgState: ' + good + ' live reactions, ' + known + ' rows point to a message that exists (' + Object.keys(msgs).length + ' different messages), ' + (st.length - known) + ' rows point to a message that does NOT exist, ' + odd + ' rows have a non-text id (should be 0)');
    say('First 3 rows: ' + JSON.stringify(st.slice(0, 3)));
  }
  const want = tallies(st.map(r => [String(r[0]), String(r[1]), String(r[2] || '')]), idSet), have = readCounts();
  let diff = 0; Object.keys(want).concat(Object.keys(have)).filter((k, i, a) => a.indexOf(k) === i).forEach(k => { const n = o => MSG_EMO.map(e => (o && o[e]) || 0).join(','); if (n(want[k]) !== n(have[k])) diff++; });
  say('MsgCounts matches the reactions? ' + (diff ? 'NO: ' + diff + ' messages differ (run repair())' : 'yes'));
  if (iT && iT.getLastRow() > 1) say('Inbox waiting: ' + (iT.getLastRow() - 1) + ' tap(s). First: ' + iT.getRange(2, 1).getValue());
  const c = cache(), mp = metaOf(c.get('b_pub')), mm = metaOf(c.get('b_mr')); say('Cache: public data ' + (mp ? Math.round((Date.now() - mp.at) / 1000) + ' s old' : 'empty') + ', reaction totals ' + (mm ? 'present' : 'empty'));
  let le = ''; try { le = PropertiesService.getScriptProperties().getProperty('lastErr') || ''; } catch (e) {}
  say('Last server error: ' + (le || 'none recorded'));
  return L.join('\n');
}
function compactState() {                              // MsgState back to ONE row per (message, device): the last row of a pair wins, removed / unknown reactions go. Fixes a tab restored from an old copy (version history)
  const t = tab('MsgState'), lr = t.getLastRow(); if (lr < 2) return 0;
  const v = t.getRange(2, 1, lr - 1, 4).getValues(), last = {}, order = [];
  v.forEach(r => { const k = String(r[0]) + '|' + String(r[1]); if (!(k in last)) order.push(k); last[k] = [String(r[0]), String(r[1]), String(r[2] || ''), String(r[3] || '')]; });
  const ok = validIds();
  const bl = blockedSet(true), keep = order.map(k => last[k]).filter(r => MSG_EMO.indexOf(r[2]) >= 0 && DEV_RE.test(r[1]) && ok[r[0]] && !bl[String(r[1]).toLowerCase()]);
  t.getRange(2, 1, lr - 1, 4).clearContent();
  if (keep.length) txt(t.getRange(2, 1, keep.length, 4)).setValues(keep);
  return keep.length;
}
function repair() {                                     // rebuilds the totals from the reactions in the sheet and applies anything waiting. Safe to run any time.
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try { cache().remove('mr6ok'); migrateOnce(); const imp = importLegacy(), n = compactState(); fold(); recount(); bump(); Logger.log('Repaired: ' + imp + ' old reactions imported, ' + n + ' reactions kept. Run diagnose() to check.'); } finally { lock.releaseLock(); }
}
