#!/usr/bin/env node
// NIGHTFALL online server: rooms (20 players), relay, accounts, friends, leaderboard. Node 18+, no packages, one port.
//   node nightfall_server.js            (PORT=24816 by default; DATA=folder for accounts.json)
// Everything runs over WebSocket, so it works on ordinary web hosts (they add https/wss in front of it).
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const E = process.env, PORT = +(E.PORT || 24816), DATA = E.DATA || __dirname, FILE = path.join(DATA, 'accounts.json');
const MAX = 20, VERSION = 3, XP_LEVEL = 300, MIN_MATCH = +(E.MIN_MATCH_MS || 45000);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let accounts = {}; try { accounts = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { }
const names = new Map(Object.values(accounts).map(a => [a.name.toLowerCase(), a.id]));
let dirty = false; const save = () => { if (!dirty) return; dirty = false; try { fs.writeFileSync(FILE + '.new', JSON.stringify(accounts)); fs.renameSync(FILE + '.new', FILE); } catch (e) { console.error('save failed', e.message); } };
setInterval(save, 3000).unref(); for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { save(); process.exit(0); });
const online = new Map(), clients = new Set(), rooms = new Map();
// ---------------------------------------------------------------- the owner: one secret code, only its scrambled form is here
const OWNER_KEY = E.OWNER_KEY || '4a0a1729e6622b49a1b6ab725b9b30786c00a6c48d713b6c233f49b95b7eaa20';
const isOwnerCode = s => { if (typeof s !== 'string' || !/^[A-Z0-9]{8}$/.test(s)) return false; let h = s; for (let i = 0; i < 4000; i++) h = sha('site9' + h); return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(OWNER_KEY)); };
// A ban follows the account's key, and the internet address for one day. Kept in bans.json and also on the owner's headset, which puts them back if a free host wiped the file.
const BANS = path.join(DATA, 'bans.json'), DAY = 864e5; let bans = {}; try { bans = JSON.parse(fs.readFileSync(BANS, 'utf8')); } catch { }
const saveBans = () => { try { fs.writeFileSync(BANS, JSON.stringify(bans)); } catch (e) { console.error('save failed', e.message); } };
// Who was let back in. A headset that still thinks it is banned hears it from here. If the host forgot everything, the headset itself says that it is banned, so nobody slips in.
const FREED = path.join(DATA, 'freed.json'); let freed = {}; try { freed = JSON.parse(fs.readFileSync(FREED, 'utf8')); } catch { }
const saveFreed = () => { try { fs.writeFileSync(FREED, JSON.stringify(freed)); } catch (e) { console.error('save failed', e.message); } };
const sendFreed = c => send(c, { t: 'freed', list: Object.keys(freed).slice(-500) });
const isBanned = (key, ip) => Object.hasOwn(bans, key) || Object.values(bans).some(b => b.ip === ip && b.at + DAY > Date.now());
const sendBans = c => send(c, { t: 'bans', list: Object.entries(bans).map(([key, b]) => ({ key, ...b })) });
// Reports wait here until the owner has seen them.
const REPORTS = path.join(DATA, 'reports.json'); let reports = []; try { reports = JSON.parse(fs.readFileSync(REPORTS, 'utf8')); if (!Array.isArray(reports)) reports = []; } catch { }
const saveReports = () => { try { fs.writeFileSync(REPORTS, JSON.stringify(reports)); } catch (e) { console.error('save failed', e.message); } };
// Moderators go by the account's key, like bans, and are kept on the owner's headset too. gone: told once that it is over.
const MODS = path.join(DATA, 'mods.json'); let mods = { on: {}, gone: {} }; try { const m = JSON.parse(fs.readFileSync(MODS, 'utf8')); if (m.on && m.gone) mods = m; } catch { }
const saveMods = () => { try { fs.writeFileSync(MODS, JSON.stringify(mods)); } catch (e) { console.error('save failed', e.message); } };
const isMod = c => !!c.acc && !c.owner && Object.hasOwn(mods.on, c.acc.key);
const sendMods = c => send(c, { t: 'mod_list', list: Object.entries(mods.on).map(([key, name]) => ({ key, name })) });
const keepers = r => { const peers = [...r.members].filter(([, m]) => isMod(m)).map(([p]) => p); for (const m of r.members.values()) send(m, { t: 'mods', peers }); };
const greetMod = c => { if (isMod(c)) send(c, { t: 'mod', on: true }); else if (Object.hasOwn(mods.gone, c.acc.key)) { send(c, { t: 'mod', on: false }); delete mods.gone[c.acc.key]; saveMods(); } };
const owners = r => { const peers = [...r.members].filter(([, m]) => m.owner).map(([p]) => p); for (const m of r.members.values()) send(m, { t: 'owners', peers }); };
function kick(c, mine = true) { send(c, { t: 'banned', mine }); leave(c); setTimeout(() => c.sock.end(), 200); drop(c); }
const level = a => Math.floor(a.xp / XP_LEVEL);
// Names nobody may have: cuss words, slurs, hate groups. The same list and the same rules as name_rule.gd in the game.
const [PARTS, WORDS] = Buffer.from('a2trIHNleGdvZCBzZXh5IGZ1Y2sgZnVrIGZ2Y2sgcGh1Y2sgc2hpdCBiaXRjaCBjdW50IG5pZ2cgbmlnYSBuZWdybyBmYWdnb3QgZmFnb3QgdHJhbm55IGtpa2UgY2hpbmsgd2V0YmFjayBiZWFuZXIgZ29vayBzcGljayBwb3JuIHBlbmlzIHZhZ2luYSBkaWxkbyB3aG9yZSBzbHV0IHJhcGlzdCByYXBpbmcgcmFwZXUgcHVzc3kgYmxvd2pvYiBoYW5kam9iIGppenogY3Vtc2hvdCBjdW1zbHV0IGhpdGxlciBuYXppIGhlaWxoIHNpZWdoZWlsIGFkb2xmaCBrdWtsdXhrbGFuIGtsYW5zbWFuIHdoaXRlcG93ZXIgd2hpdGVwcmlkZSAxNDg4IGhvbG9jYXVzdCBnYXNjaGFtYmVyIHBlZG8gcGFlZG8gbW9sZXN0IGNoaWxkcG9ybiBraWxseW91cnNlbGYga2lsbHVyc2VsZiBreXNub3cgbmFtYmxhIGFscWFlZGEgYWxkYWlkYSBiYXN0YXJkIGFzc2hvbGUgYXJzZWhvbGUgZHVtYmFzcyBqYWNrYXNzIG1vdGhlcmYgd2Fua2VyIHR3YXQgcmV0YXJkIHNleHkgaGVudGFpIG9ubHlmYW5zIGJvb2JzIHRpdHRpZXMgZGlja2hlYWQgY29ja3N1Y2sgc3Vja215IGJpZ2RpY2sgYmlnY29jayBteWRpY2sgaXNpc2lzIHRlcnJvcmlzdCBvc2FtYWJpbiBiaW5sYWRlbiBlcHN0ZWluIGx5bmNoIHNjaG9vbHNob290IHN0ZnUgZ3RmbyBib2xsb2NrcyBob29rZXIgc3RyaXBwZXIgbWFzdHVyYiBvcmdhc20gZXJlY3Rpb24gdGVzdGljbGUgYmFsbHNhY2sgbnV0c2FjayBzcGVybXxhc3MgYXJzZSBra2sga3lzIHNleCBjdW0gZmFnIGRpY2sgY29jayB0aXQgdGl0cyByYXBlIHNwaWMgY29vbiBpc2lzIGFuYWwgYW51cyBuaWcgaG9lIHRob3QgbWlsZiBiZHNtIG51ZGUgbnVkZXMgaGVpbCBoaDg4IGtra2sga2lsbF9hbGwgaG9tbyBkeWtlIHBha2kgamFwIHBpc3MgcHJpY2sgYmFsbHMgY29jYWluZSBtZXRoIGhlcm9pbiB3dGY=', 'base64').toString().split('|').map(s => s.split(' '));
const FINE = ['snigger', 'raccoon', 'therapist', 'scunthorpe', 'sussex', 'essex', 'middlesex', 'shiitake', 'shitake', 'torpedo', 'torpedoes', 'japanese', 'ashitaka'];
const LOOKS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g' };
const thin = s => s.replace(/(.)\1+/g, '$1'), letters = (s, how) => [...s].map(k => how && k === '1' ? 'l' : LOOKS[k] || k).join('');
const badName = name => {
  let cut = String(name).replace(/([^A-Z])(?=[A-Z])/g, '$1 '), tight = String(name).toLowerCase().replace(/[_ ]/g, '');
  for (const f of FINE) { tight = tight.replaceAll(f, '*'); cut = cut.replace(new RegExp(f, 'gi'), '*'); }
  const forms = [tight, letters(tight), letters(tight, 1)]; forms.push(...forms.map(thin));
  if (PARTS.some(p => forms.some(f => f.includes(p) || p.length > 5 && f.includes(thin(p))))) return true;
  cut = cut.toLowerCase();
  return [cut.replaceAll('_', ' '), letters(cut).replaceAll('_', ' '), tight, letters(tight), letters(tight, 1), cut.replace(/[^a-z]/g, ' ')]
    .some(l => l.split(' ').some(w => w && (WORDS.includes(w) || /^k{3,}$/.test(w) || w.length > 3 && WORDS.includes(w.replace(/s$/, '')))));
};
const view = a => ({ id: a.id, name: a.name, level: level(a), xp: a.xp, online: online.has(a.id), room: online.get(a.id)?.room?.code || '' });

// ---------------------------------------------------------------- websocket framing
function frame(op, data) {
  const n = data.length, h = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : null;
  if (!h) throw new Error('too big'); return Buffer.concat([h, data]);
}
const raw = (c, b) => { if (!c.sock.destroyed && c.sock.writableLength < 512 * 1024) c.sock.write(b); };
const send = (c, o) => raw(c, frame(1, Buffer.from(JSON.stringify(o))));
function onData(c, chunk) {
  c.buf = Buffer.concat([c.buf, chunk]);
  for (; ;) {
    const b = c.buf; if (b.length < 2) return; const op = b[0] & 15, fin = b[0] & 128, masked = b[1] & 128; let n = b[1] & 127, o = 2;
    if (!masked || !fin) return c.sock.destroy(); // clients always mask; messages here are never split
    if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); o = 4; } else if (n === 127) return c.sock.destroy();
    if (n > 8192) return c.sock.destroy(); if (b.length < o + 4 + n) return;
    const m = b.subarray(o, o + 4), d = Buffer.from(b.subarray(o + 4, o + 4 + n)); for (let i = 0; i < n; i++) d[i] ^= m[i & 3]; c.buf = b.subarray(o + 4 + n);
    c.seen = Date.now(); if (op === 8) return c.sock.end(); if (op === 9) raw(c, frame(10, d)); else if (op === 2) relay(c, d); else if (op === 1) control(c, d);
    if (c.sock.destroyed) return;
  }
}
// ---------------------------------------------------------------- game packets: [int32 target][rest] in, [int32 sender][rest] out
function relay(c, d) {
  const now = Date.now(); c.game = Math.min(900, c.game + (now - c.gameAt) * .6); c.gameAt = now; if (--c.game < 0) return;
  const r = c.room; if (!r || d.length < 6) return; const to = d.readInt32LE(0); d.writeInt32LE(c.peer, 0); const f = frame(2, d);
  if (to > 0) { const t = r.members.get(to); if (t && t !== c) raw(t, f); } else for (const t of r.members.values()) if (t !== c && t.peer !== -to) raw(t, f);
}
// ---------------------------------------------------------------- rooms
const code = () => { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let k; do k = Array.from({ length: 6 }, () => A[crypto.randomInt(A.length)]).join(''); while (rooms.has(k)); return k; };
let changed = false; const touch = () => { changed = true; };
const stats = () => ({ t: 'stats', own: true, online: online.size, rooms: [...rooms.values()].filter(r => r.public).slice(0, 12).map(r => ({ code: r.code, players: r.members.size, max: MAX, playing: !!r.match })) });
setInterval(() => { if (changed) { changed = false; const s = frame(1, Buffer.from(JSON.stringify(stats()))); for (const c of clients) if (c.acc) raw(c, s); } }, 400).unref();
function enter(c, r, peer) {
  leave(c); c.room = r; c.peer = peer; const others = [...r.members.keys()]; r.members.set(peer, c);
  send(c, { t: 'room', code: r.code, public: r.public, peer, peers: others }); for (const [p, m] of r.members) if (p !== peer) send(m, { t: 'peer_in', peer }); owners(r); keepers(r); touch();
}
function leave(c) {
  const r = c.room; if (!r) return; c.room = null; r.members.delete(c.peer);
  if (c.peer === 1) { for (const m of r.members.values()) { m.room = null; send(m, { t: 'closed' }); } r.members.clear(); rooms.delete(r.code); } else for (const m of r.members.values()) send(m, { t: 'peer_out', peer: c.peer });
  touch();
}
function join(c, r) {
  if (!r) return fail(c, 'No room with that code'); if (c.room === r) return; if (r.members.size >= MAX) return fail(c, 'That room is full (20 / 20)'); if (r.match) return fail(c, 'That room is in the middle of a round. Try again soon.');
  let p; do p = crypto.randomInt(2, 2 ** 31 - 2); while (r.members.has(p)); enter(c, r, p);
}
const open = (c, pub) => { leave(c); const r = { code: code(), public: pub, members: new Map(), match: null }; rooms.set(r.code, r); enter(c, r, 1); };
// ---------------------------------------------------------------- control messages
const fail = (c, why) => send(c, { t: 'error', why });
const byName = n => accounts[names.get(String(n || '').toLowerCase())];
const friends = c => send(c, { t: 'friends', friends: c.acc.friends.map(i => accounts[i]).filter(Boolean).map(view), requests: c.acc.requests.map(i => accounts[i]).filter(Boolean).map(view) });
const tell = id => { const o = online.get(id); if (o) friends(o); };
const footballList = () => Object.fromEntries(['td', 'tk', 'w'].map(k => [k, Object.values(accounts).filter(a => a.fb && a.fb[k] > 0).sort((a, b) => b.fb[k] - a.fb[k] || a.made - b.made).slice(0, 10).map(a => [a.name, a.fb[k]])]));
// The leaderboard in the main lobby: most wins and most coins. Sorted at most every five seconds, however many are looking.
let top = null, topAt = 0;
const topList = () => { if (!top || Date.now() - topAt > 5000) { topAt = Date.now(); top = Object.fromEntries(['w', 'c'].map(k => [k, Object.values(accounts).filter(a => a.top && a.top[k] > 0).sort((a, b) => b.top[k] - a.top[k] || a.made - b.made).slice(0, 10).map(a => ({ id: a.id, name: a.name, n: a.top[k], online: online.has(a.id) }))])); } return top; };
const ops = {
  hello(c, m) {
    if (c.acc) return; if (m.v !== VERSION) return fail(c, 'Update the game to play online');
    c.owner = isOwnerCode(m.owner); const known = typeof m.secret === 'string' && /^[0-9a-f]{48}$/.test(m.secret) && /^[0-9a-f]{12}$/.test(m.id);
    const mykey = known ? sha(m.secret) : '-';
    if (!c.owner && known && m.banned === true && !Object.hasOwn(bans, mykey) && !Object.hasOwn(freed, mykey)) { const n = String(m.name || ''); bans[mykey] = { name: /^[A-Za-z0-9_]{3,16}$/.test(n) ? n : '?', ip: '', at: Date.now() }; saveBans(); for (const o of clients) if (o.owner && o.acc) sendBans(o); }
    if (!c.owner && isBanned(mykey, c.ip)) return kick(c, Object.hasOwn(bans, mykey));
    let a = accounts[m.id]; if (!a || typeof m.secret !== 'string' || a.key !== sha(m.secret)) {
      // a free host may have forgotten everybody: the same headset gets the same account id back
      const back = known && !accounts[m.id]; if (c.made) return; c.made = true; const secret = back ? m.secret : crypto.randomBytes(24).toString('hex'); let name; do name = 'Duskling' + crypto.randomInt(1000, 99999); while (names.has(name.toLowerCase()));
      a = accounts[back ? m.id : crypto.randomBytes(6).toString('hex')] = { id: '', name, key: sha(secret), xp: 0, friends: [], requests: [], stats: { matches: 0, wins: 0, monster: 0 }, made: Date.now() };
      a.id = Object.keys(accounts).find(k => accounts[k] === a); names.set(name.toLowerCase(), a.id); dirty = true; if (!back) send(c, { t: 'secret', id: a.id, secret });
    }
    if (badName(a.name)) { names.delete(a.name.toLowerCase()); do a.name = 'Duskling' + crypto.randomInt(1000, 99999); while (names.has(a.name.toLowerCase())); names.set(a.name.toLowerCase(), a.id); dirty = true; }
    const old = online.get(a.id); if (old && old !== c) { fail(old, 'Signed in somewhere else'); old.sock.end(); drop(old); }
    c.acc = a; online.set(a.id, c); send(c, { t: 'account', ...view(a), stats: a.stats }); friends(c); send(c, stats()); greetMod(c); touch(); for (const f of a.friends) tell(f);
  },
  name(c, m) {
    const n = String(m.name || '').trim(); if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) return fail(c, 'Names are 3 to 16 letters, numbers or _'); if (badName(n) && !c.owner) return fail(c, 'That name is not allowed'); const o = names.get(n.toLowerCase()); if (o && o !== c.acc.id) return fail(c, 'That name is taken');
    names.delete(c.acc.name.toLowerCase()); c.acc.name = n; names.set(n.toLowerCase(), c.acc.id); dirty = true; send(c, { t: 'account', ...view(c.acc), stats: c.acc.stats }); for (const f of c.acc.friends) tell(f);
  },
  rooms(c) { send(c, stats()); }, create(c, m) { open(c, !!m.public); }, join(c, m) { join(c, rooms.get(String(m.code || '').toUpperCase().trim())); },
  // A code the players made up themselves. The first one in opens the room, everyone after that joins it.
  private(c, m) {
    const k = String(m.code || '').toUpperCase().trim(); if (!/^[A-Z0-9_]{3,12}$/.test(k) || isOwnerCode(k)) return fail(c, 'Codes have 3 to 12 letters and numbers');
    const r = rooms.get(k); if (r) return join(c, r); leave(c); const n = { code: k, public: false, members: new Map(), match: null }; rooms.set(k, n); enter(c, n, 1);
  },
  quick(c) { const r = [...rooms.values()].filter(r => r.public && r !== c.room && !r.match && r.members.size < MAX).sort((a, b) => b.members.size - a.members.size)[0]; r ? join(c, r) : open(c, true); },
  leave(c) { leave(c); }, kick() { },
  // Football numbers for the board in the main lobby. Only upwards, and never crazy numbers.
  football(c, m) { const f = c.acc.fb || (c.acc.fb = { td: 0, tk: 0, w: 0 }); for (const k of ['td', 'tk', 'w']) if (Number.isFinite(m[k])) f[k] = Math.max(f[k], Math.min(9999, Math.max(0, Math.floor(m[k])))); dirty = true; },
  // Wins only go up. Coins are what somebody has right now.
  score(c, m) { const t = c.acc.top || (c.acc.top = { w: 0, c: 0 }); if (Number.isFinite(m.w)) t.w = Math.max(t.w, Math.min(99999, Math.max(0, Math.floor(m.w)))); if (Number.isFinite(m.c)) t.c = Math.min(9999999, Math.max(0, Math.floor(m.c))); dirty = true; },
  board(c) { send(c, { t: 'board', fb: footballList(), top: topList(), rows: Object.values(accounts).sort((a, b) => b.xp - a.xp || a.made - b.made).slice(0, 10).map(view), rank: 1 + Object.values(accounts).filter(a => a.xp > c.acc.xp).length }); },
  friend_add(c, m) {
    const a = byName(m.name) || accounts[m.id], me = c.acc; if (!a || a === me) return fail(c, 'No player with that name'); if (me.friends.includes(a.id)) return fail(c, 'You are already friends');
    if (me.requests.includes(a.id)) return ops.friend_yes(c, { id: a.id }); if (!a.requests.includes(me.id)) { if (a.requests.length >= 50) return fail(c, 'They have too many requests'); a.requests.push(me.id); dirty = true; } tell(a.id); send(c, { t: 'note', text: 'Friend request sent to ' + a.name });
  },
  friend_yes(c, m) { const me = c.acc, a = accounts[m.id]; if (!a || !me.requests.includes(a.id)) return; me.requests = me.requests.filter(i => i !== a.id); if (!me.friends.includes(a.id)) me.friends.push(a.id); if (!a.friends.includes(me.id)) a.friends.push(me.id); a.requests = a.requests.filter(i => i !== me.id); dirty = true; friends(c); tell(a.id); },
  friend_no(c, m) { const me = c.acc, a = accounts[m.id]; me.requests = me.requests.filter(i => i !== m.id); if (me.friends.includes(m.id)) { me.friends = me.friends.filter(i => i !== m.id); if (a) a.friends = a.friends.filter(i => i !== me.id); } dirty = true; friends(c); tell(m.id); },
  friend_join(c, m) { const f = online.get(m.id); if (!c.acc.friends.includes(m.id) || !f?.room) return fail(c, 'They are not in a room'); join(c, f.room); },
  // The server, not the player, decides XP: once per round, only for people who were in it, only for rounds that really lasted.
  begin(c, m) { const r = c.room; if (!r || c.peer !== 1 || r.match || r.members.size < 2) return; r.match = { at: Date.now(), monster: +m.monster || 0, who: new Map([...r.members].map(([p, x]) => [p, x.acc.id])) }; touch(); },
  finish(c, m) {
    const r = c.room; if (!r || c.peer !== 1 || !r.match) return; const g = r.match; r.match = null; touch(); if (Date.now() - g.at < MIN_MATCH) return; const won = new Set(Array.isArray(m.winners) ? m.winners.map(Number) : []);
    for (const [p, id] of g.who) { const a = accounts[id], x = r.members.get(p); if (!a || x?.acc !== a) continue; const w = won.has(p), gain = w ? 150 : 60, was = level(a); a.xp += gain; a.stats.matches++; if (w) a.stats.wins++; if (p === g.monster) a.stats.monster++; dirty = true; send(x, { t: 'xp', gain, xp: a.xp, level: level(a), up: level(a) - was, won: w }); }
  },
  // Everything below only answers the owner. Anyone else is told no, whatever their copy of the game says.
  owner(c, m) {
    c.tries = (c.tries || 0) + 1; if (!c.owner && c.tries <= 5) c.owner = isOwnerCode(m.code); send(c, { t: 'owner', ok: c.owner }); if (!c.owner) return;
    if (Array.isArray(m.bans)) for (const b of m.bans.slice(0, 500)) if (b && /^[0-9a-f]{64}$/.test(b.key) && !Object.hasOwn(bans, b.key)) bans[b.key] = { name: String(b.name || '?').slice(0, 16), ip: String(b.ip || '').slice(0, 64), at: +b.at || 0 };
    if (Array.isArray(m.freed)) for (const k of m.freed.slice(-500)) if (typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)) { if (!(Array.isArray(m.bans) && m.bans.some(b => b && b.key === k))) { freed[k] = 1; delete bans[k]; } }
    for (const k of Object.keys(freed)) if (Object.hasOwn(bans, k)) delete bans[k]; saveFreed(); sendFreed(c);
    saveBans(); for (const o of [...clients]) if (o.acc && !o.owner && Object.hasOwn(bans, o.acc.key)) kick(o); sendBans(c);
    if (Array.isArray(m.mods)) for (const b of m.mods.slice(0, 200)) if (b && /^[0-9a-f]{64}$/.test(b.key) && !Object.hasOwn(mods.on, b.key) && !Object.hasOwn(bans, b.key)) { mods.on[b.key] = String(b.name || '?').slice(0, 16); const o = [...online.values()].find(o => o.acc.key === b.key); if (o) { greetMod(o); if (o.room) keepers(o.room); } }
    saveMods(); sendMods(c); if (reports.length) send(c, { t: 'reports', list: reports }); if (c.room) owners(c.room);
  },
  mod(c, m) {
    if (!c.owner) return fail(c, 'Only the owner can do that'); const t = m.peer ? c.room?.members.get(+m.peer) : null, a = t?.acc || byName(m.name); if (!a || a === c.acc || t?.owner) return fail(c, 'No player with that name');
    if (m.on) { mods.on[a.key] = a.name; delete mods.gone[a.key]; } else if (Object.hasOwn(mods.on, a.key)) { delete mods.on[a.key]; mods.gone[a.key] = 1; }
    saveMods(); sendMods(c); const o = online.get(a.id); if (o) { greetMod(o); if (o.room) keepers(o.room); }
  },
  ban(c, m) {
    if (!c.owner) return fail(c, 'Only the owner can do that'); const named = m.name ? byName(m.name) : null; if (m.name && !named) return fail(c, 'No player with that name');
    const t = named ? online.get(named.id) : m.peer ? c.room?.members.get(+m.peer) : online.get(m.id), a = named || t?.acc; if (!a || a === c.acc || t?.owner) return fail(c, 'That player cannot be banned');
    bans[a.key] = { name: a.name, ip: !t || t.ip === c.ip ? '' : t.ip, at: Date.now() }; saveBans(); delete freed[a.key]; saveFreed(); sendFreed(c); if (Object.hasOwn(mods.on, a.key)) { delete mods.on[a.key]; mods.gone[a.key] = 1; saveMods(); sendMods(c); } if (t) kick(t); send(c, { t: 'note', text: 'Banned ' + a.name }); sendBans(c); ops.who(c);
  },
  unban(c, m) { if (!c.owner) return fail(c, 'Only the owner can do that'); const key = m.name ? Object.keys(bans).find(k => bans[k].name.toLowerCase() === String(m.name).toLowerCase()) : m.key; if (!key || !Object.hasOwn(bans, key)) return fail(c, 'Nobody banned has that name'); const n = bans[key].name; delete bans[key]; saveBans(); freed[key] = 1; saveFreed(); sendFreed(c); send(c, { t: 'note', text: 'Unbanned ' + n }); sendBans(c); },
  who(c) { if (!c.owner) return fail(c, 'Only the owner can do that'); send(c, { t: 'who', list: [...online.values()].filter(o => o !== c).slice(0, 40).map(o => ({ id: o.acc.id, name: o.acc.name, level: level(o.acc) })) }); },
  report(c, m) {
    c.reported = (c.reported || []).filter(t => Date.now() - t < 600000); if (c.reported.length >= 10) return fail(c, 'Too many reports. Try again later.'); c.reported.push(Date.now());
    const one = { at: new Date().toISOString(), from: c.acc.name, mod: isMod(c), room: c.room?.code || '', target: String(m.target || '').slice(0, 40), reason: String(m.reason || '').slice(0, 80) };
    reports.push(one); reports = reports.slice(-60); saveReports(); for (const o of clients) if (o.owner && o.acc && o !== c) send(o, { t: 'reports', list: [one] }); send(c, { t: 'note', text: 'Report sent' });
  },
  report_done(c, m) { if (!c.owner) return; const at = String(m.at || ''), t = String(m.target || ''); if (!at) return; reports = reports.filter(r => !(r.at.startsWith(at) && r.target.split(' #')[0].slice(0, 20) === t)); saveReports(); },
};
function control(c, d) {
  const now = Date.now(); c.talk = Math.min(30, c.talk + (now - c.talkAt) / 200); c.talkAt = now; if (--c.talk < 0) return c.sock.destroy();
  let m; try { m = JSON.parse(d.toString('utf8')); } catch { return c.sock.destroy(); }
  if (m && typeof m === 'object' && Object.hasOwn(ops, m.op) && (c.acc || m.op === 'hello')) ops[m.op](c, m);
}
function drop(c) { if (!clients.delete(c)) return; leave(c); if (c.acc && online.get(c.acc.id) === c) { online.delete(c.acc.id); for (const f of c.acc.friends) tell(f); } touch(); }
const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end(`NIGHTFALL server is running. Players online: ${online.size}\n`); });
server.on('upgrade', (q, sock) => {
  const k = q.headers['sec-websocket-key']; if (!k || clients.size > 2000) return sock.destroy();
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n'); sock.setNoDelay(true);
  const ip = sha('ip' + (String(q.headers['x-forwarded-for'] || '').split(',')[0].trim() || sock.remoteAddress));
  const c = { ip, owner: false, sock, buf: Buffer.alloc(0), acc: null, room: null, peer: 0, talk: 30, talkAt: Date.now(), game: 900, gameAt: Date.now(), seen: Date.now() }; clients.add(c);
  sock.on('data', d => onData(c, d)); sock.on('error', () => { }); sock.on('close', () => drop(c));
});
setInterval(() => { for (const c of clients) if (Date.now() - c.seen > 45000) c.sock.destroy(); }, 5000).unref();
server.listen(PORT, () => console.log('NIGHTFALL server on port ' + PORT));
