/* ذاكرة الزعيم — ترتيب المواسم. عامل مستقل عن mnbr-live عشان ما يأثر على النتائج المباشرة.
   ما نحفظ إلا: اسم العرض، النقاط، الجيل. اللاعب ينعرف برقم سري عشوائي في جهازه، ونحفظ بصمته بس. */
const ORIGINS = ["https://mnbralhilal.net", "https://www.mnbralhilal.net"];
const MAX_GAME = 300;      // أعلى نقاط ممكنة لأي لعبة
const DAY_MAX = 5000;      // أعلى نقاط للاعب في اليوم
const BURST = DAY_MAX, RATE = 4; // رصيد يغطي نقاط تجمعت والسيرفر واقف، ويزيد 4 بالثانية
const TOP = 50;
const GENS = 4;            // عدد الأجيال، نفس ترتيب GENS في الصفحة
const BAD = /(^|\s)(ال)?(كس|كسك|كسمك|زب|زبي|طيز|زق)(\s|$)|كس\s*ام|شرموط|قحب|منيوك|منيك|نيك\s*ام|عرص|fuck|shit|bitch|dick|porn|\bsex/i;

const riyadh = (t = Date.now()) => new Date(t + 3 * 3600e3).toISOString();
const prevSeason = (s) => { const [y, m] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7); };
const cleanNick = (v) => String(v || "").normalize("NFC").replace(/[\u0640\u064B-\u0652\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "").trim().replace(/\s+/g, " ");
const nickKey = (n) => n.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/[\s_.\-]/g, "");

export const playerId = async (k) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("zaeem:" + k)))].slice(0, 16).map((x) => x.toString(16).padStart(2, "0")).join("");

export default {
  async fetch(req, env) {
    const o = req.headers.get("origin"), ok = ORIGINS.includes(o) || env.DEV === "1";
    const h = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", vary: "origin", ...(ok && o ? { "access-control-allow-origin": o } : {}) };
    const out = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: h });
    const url = new URL(req.url), db = env.BOARD.get(env.BOARD.idFromName("board"));
    try {
      if (req.method === "GET" && url.pathname === "/health") return out(await db.health());
      if (url.pathname === "/ws") {
        if (!ok) return out({ error: "origin" }, 403);
        if (req.headers.get("upgrade") !== "websocket") return out({ error: "upgrade" }, 426);
        return env.ARENA.get(env.ARENA.idFromName("arena")).fetch(req);
      }
      if (req.method !== "POST") return out({ error: "not-found" }, 404);
      if (!ok) return out({ error: "origin" }, 403);
      const raw = await req.text();
      if (raw.length > 6000) return out({ error: "too-big" }, 413);
      let b; try { b = JSON.parse(raw); } catch { return out({ error: "bad-json" }, 400); }
      if (!/^[0-9a-f]{32}$/.test(b?.k || "")) return out({ error: "bad-key" }, 400);
      const id = await playerId(b.k);
      if (url.pathname === "/sync") return out(await db.sync(id, Array.isArray(b.ev) ? b.ev.slice(0, 20) : []));
      if (url.pathname === "/nick") { const r = await db.nick(id, b.nick); return out(r, r.error ? 409 : 200); }
      if (url.pathname === "/forget") return out(await db.forget(id));
      return out({ error: "not-found" }, 404);
    } catch (e) { console.error(e); const lim = /exceeded allowed|free tier/i.test(String(e)); return out({ error: lim ? "limit" : "server" }, lim ? 503 : 500); }
  }
};

import { DurableObject } from "cloudflare:workers";
export { Arena } from "./arena.js";
/* الخطة المجانية فيها 5 مليون صف قراءة باليوم لكل الحساب (مع mnbr-live)، فما نقرأ جدول اللاعبين كامل مع كل طلب:
   الترتيب في الذاكرة، ومعه لقطة محفوظة في صف واحد، ولما يصحى العامل يقرأ اللقطة واللي تغيّر بعدها بس. */
const SNAP_MS = 120e3, SORT_MS = 4000, SNAP_MAX = 15000;
export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.rr = 0; this.rw = 0; this.woke = Date.now(); this.mem = null; this.champs = {};
    this.q = (s, ...a) => { const c = ctx.storage.sql.exec(s, ...a), r = c.toArray(); this.rr += c.rowsRead; this.rw += c.rowsWritten; return r; };
    this.q(`CREATE TABLE IF NOT EXISTS player(id TEXT PRIMARY KEY, nick TEXT, nk TEXT UNIQUE, tok REAL, tokAt INTEGER, day TEXT, dayPts INTEGER)`);
    this.q(`CREATE TABLE IF NOT EXISTS score(season TEXT, id TEXT, pts INTEGER, at INTEGER, PRIMARY KEY(season,id)) WITHOUT ROWID`);
    this.q(`CREATE TABLE IF NOT EXISTS gen(season TEXT, g INTEGER, pts INTEGER, PRIMARY KEY(season,g)) WITHOUT ROWID`);
    this.q(`CREATE TABLE IF NOT EXISTS ev(id TEXT PRIMARY KEY, at INTEGER) WITHOUT ROWID`);
    this.q(`CREATE TABLE IF NOT EXISTS snap(season TEXT PRIMARY KEY, at INTEGER, json TEXT) WITHOUT ROWID`);
    this.q(`CREATE INDEX IF NOT EXISTS score_at ON score(season,at)`);
    if (!this.q(`SELECT 1 FROM pragma_table_info('player') WHERE name='recent'`).length) this.q(`ALTER TABLE player ADD COLUMN recent TEXT`);
  }
  season() { return riyadh().slice(0, 7); }
  gensOf(s) { const g = Array(GENS).fill(0); this.q(`SELECT g,pts FROM gen WHERE season=?`, s).forEach((r) => (g[r.g] = r.pts)); return g; }
  /* حالة الموسم في الذاكرة */
  load() {
    const s = this.season(); if (this.mem && this.mem.s === s) return this.mem;
    const m = { s, named: new Map(), gens: this.gensOf(s), all: [], pos: new Map(), dirty: true, sortAt: 0, snapAt: 0, changed: false };
    const sn = this.q(`SELECT at,json FROM snap WHERE season=?`, s)[0];
    if (sn) { JSON.parse(sn.json).forEach(([id, nick, pts, at]) => m.named.set(id, { id, nick, pts, at })); m.snapAt = sn.at; }
    this.q(`SELECT s.id id,p.nick nick,s.pts pts,s.at at FROM score s JOIN player p ON p.id=s.id WHERE s.season=? AND s.at>=?`, s, sn ? sn.at : 0).forEach((r) => { if (r.nick) m.named.set(r.id, r); else m.named.delete(r.id); });
    this.mem = m; if (!sn && m.named.size > 20) this.snap(); return m;
  }
  snap() { const m = this.mem; if (!m || m.named.size > SNAP_MAX) return; m.snapAt = Date.now(); m.changed = false; this.q(`INSERT INTO snap(season,at,json) VALUES(?,?,?) ON CONFLICT(season) DO UPDATE SET at=excluded.at,json=excluded.json`, m.s, m.snapAt, JSON.stringify([...m.named.values()].map((r) => [r.id, r.nick, r.pts, r.at]))); }
  board() {
    const m = this.load();
    if (m.dirty && Date.now() - m.sortAt > SORT_MS) { m.all = [...m.named.values()].filter((r) => r.pts > 0).sort((a, b) => b.pts - a.pts || a.at - b.at); m.pos = new Map(m.all.map((r, i) => [r.id, i + 1])); m.dirty = false; m.sortAt = Date.now(); }
    return m;
  }
  /* أبطال الموسم الماضي: ينحسبون مرة وحدة وينحفظون */
  champ(s) {
    if (s in this.champs) return this.champs[s];
    const k = "champ:" + s, c = this.q(`SELECT json FROM snap WHERE season=?`, k)[0]; if (c) return (this.champs[s] = JSON.parse(c.json));
    const gens = this.gensOf(s); if (!gens.some(Boolean)) return (this.champs[s] = null);
    const top = this.q(`SELECT p.nick n,s.pts p FROM score s JOIN player p ON p.id=s.id WHERE s.season=? AND p.nick IS NOT NULL ORDER BY s.pts DESC,s.at ASC LIMIT 3`, s).map((r) => ({ n: r.n, p: r.p })), v = { season: s, gens, top };
    this.q(`INSERT OR REPLACE INTO snap(season,at,json) VALUES(?,?,?)`, k, Date.now(), JSON.stringify(v)); return (this.champs[s] = v);
  }
  state(id, me) {
    const b = this.board(), p = me || this.q(`SELECT nick FROM player WHERE id=?`, id)[0], pts = b.named.get(id)?.pts ?? (p ? this.q(`SELECT pts FROM score WHERE season=? AND id=?`, b.s, id)[0]?.pts : 0) ?? 0;
    return { season: b.s, gens: b.gens, players: b.all.length, top: b.all.slice(0, TOP).map((r) => ({ n: r.nick, p: r.pts, ...(r.id === id ? { me: 1 } : {}) })), me: { nick: p?.nick || null, pts, rank: b.pos.get(id) || null }, last: this.champ(prevSeason(b.s)) };
  }
  /* أي خطأ (مثل وصول الحد اليومي) يلغي العملية كلها، والنقاط تبقى عند اللاعب وتنرسل بعدين */
  safe(f) { try { return this.ctx.storage.transactionSync(f); } catch (e) { this.mem = null; throw e; } }
  sync(id, evs) {
    if (!evs.length) return { ...this.state(id), done: [] };
    return this.safe(() => {
      const now = Date.now(), day = riyadh().slice(0, 10), m = this.load(), done = [], byGen = {};
      let p = this.q(`SELECT nick,tok,tokAt,day,dayPts,recent FROM player WHERE id=?`, id)[0]; const isNew = !p; if (!p) p = { nick: null, tok: BURST, tokAt: now, day, dayPts: 0, recent: null };
      const recent = p.recent ? p.recent.split(",") : []; let tok = Math.min(BURST, p.tok + ((now - p.tokAt) / 1000) * RATE), used = p.day === day ? p.dayPts : 0, sum = 0, fresh = 0;
      for (const e of evs) {
        if (!e || !/^[0-9a-f]{16}$/.test(e.id || "")) continue;
        done.push(e.id);
        const want = Math.floor(Number(e.xp)), g = Number.isInteger(e.g) && e.g >= 0 && e.g < GENS ? e.g : null;
        if (!(want > 0) || want > MAX_GAME || recent.includes(e.id)) continue;
        if (!isNew && this.q(`SELECT 1 FROM ev WHERE id=?`, e.id).length) continue;
        const add = Math.max(0, Math.min(want, Math.floor(tok), DAY_MAX - used)); recent.push(e.id); fresh++; tok -= add; used += add; sum += add; if (g !== null) byGen[g] = (byGen[g] || 0) + add;
      }
      if (fresh) {
        const rec = recent.slice(-80).join(",");
        this.q(`INSERT INTO player(id,tok,tokAt,day,dayPts,recent) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET tok=excluded.tok,tokAt=excluded.tokAt,day=excluded.day,dayPts=excluded.dayPts,recent=excluded.recent`, id, tok, now, day, used, rec);
        if (sum) {
          const pts = this.q(`INSERT INTO score(season,id,pts,at) VALUES(?,?,?,?) ON CONFLICT(season,id) DO UPDATE SET pts=pts+excluded.pts,at=excluded.at RETURNING pts`, m.s, id, sum, now)[0].pts;
          for (const g in byGen) if (byGen[g]) { this.q(`INSERT INTO gen(season,g,pts) VALUES(?,?,?) ON CONFLICT(season,g) DO UPDATE SET pts=pts+excluded.pts`, m.s, +g, byGen[g]); m.gens[g] += byGen[g]; }
          if (p.nick) { const first = !m.named.has(id); m.named.set(id, { id, nick: p.nick, pts, at: now }); m.dirty = m.changed = true; if (first) m.sortAt = 0; }
        }
      }
      if (m.changed && now - m.snapAt > SNAP_MS) this.snap();
      return { ...this.state(id, p), done };
    });
  }
  nick(id, v) {
    const n = cleanNick(v), k = nickKey(n);
    if ([...n].length < 2 || [...n].length > 14 || !/^[\p{L}\p{N} _.\-]+$/u.test(n) || k.length < 2 || BAD.test(n) || BAD.test(k)) return { error: "nick-invalid" };
    return this.safe(() => {
      const own = this.q(`SELECT id FROM player WHERE nk=?`, k)[0]; if (own && own.id !== id) return { error: "nick-taken" };
      this.q(`INSERT INTO player(id,nick,nk,tok,tokAt,day,dayPts) VALUES(?,?,?,?,?,'',0) ON CONFLICT(id) DO UPDATE SET nick=excluded.nick,nk=excluded.nk`, id, n, k, BURST, Date.now());
      const m = this.load(), sc = this.q(`SELECT pts,at FROM score WHERE season=? AND id=?`, m.s, id)[0];
      if (sc) { m.named.set(id, { id, nick: n, pts: sc.pts, at: sc.at }); m.dirty = true; m.sortAt = 0; this.snap(); }
      return this.state(id);
    });
  }
  /* يمسح اللاعب واسمه. نقاطه اللي راحت لجيله تبقى للجيل */
  forget(id) { return this.safe(() => { const m = this.load(); this.q(`DELETE FROM score WHERE season=? AND id=?`, m.s, id); this.q(`DELETE FROM score WHERE season=? AND id=?`, prevSeason(m.s), id); this.q(`DELETE FROM player WHERE id=?`, id); if (m.named.delete(id)) { m.dirty = true; m.sortAt = 0; this.snap(); } return { ok: true }; }); }
  nickOf(id) { const r = this.mem?.named.get(id); return r ? r.nick : this.q(`SELECT nick FROM player WHERE id=?`, id)[0]?.nick || null; }
  health() { const b = this.board(); return { ok: true, season: b.s, gens: b.gens, players: b.all.length, use: { read: this.rr, write: this.rw, min: Math.round((Date.now() - this.woke) / 6e4) } }; }
}
