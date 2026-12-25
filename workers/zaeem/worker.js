/* ذاكرة الزعيم — ترتيب المواسم. عامل مستقل عن mnbr-live عشان ما يأثر على النتائج المباشرة.
   ما نحفظ إلا: اسم العرض، النقاط، الجيل. اللاعب ينعرف برقم سري عشوائي في جهازه، ونحفظ بصمته بس. */
const ORIGINS = ["https://mnbralhilal.net", "https://www.mnbralhilal.net"];
const MAX_GAME = 300;      // أعلى نقاط ممكنة لأي لعبة
const BURST = 600, RATE = 4; // حد السرعة: رصيد 600 ويزيد 4 نقاط بالثانية
const DAY_MAX = 5000;      // أعلى نقاط للاعب في اليوم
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
    } catch (e) { console.error(e); return out({ error: "server" }, 500); }
  }
};

import { DurableObject } from "cloudflare:workers";
export { Arena } from "./arena.js";
export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.q = (s, ...a) => ctx.storage.sql.exec(s, ...a).toArray(); this.tops = {};
    this.q(`CREATE TABLE IF NOT EXISTS player(id TEXT PRIMARY KEY, nick TEXT, nk TEXT UNIQUE, tok REAL, tokAt INTEGER, day TEXT, dayPts INTEGER)`);
    this.q(`CREATE TABLE IF NOT EXISTS score(season TEXT, id TEXT, pts INTEGER, at INTEGER, PRIMARY KEY(season,id)) WITHOUT ROWID`);
    this.q(`CREATE TABLE IF NOT EXISTS gen(season TEXT, g INTEGER, pts INTEGER, PRIMARY KEY(season,g)) WITHOUT ROWID`);
    this.q(`CREATE TABLE IF NOT EXISTS ev(id TEXT PRIMARY KEY, at INTEGER) WITHOUT ROWID`);
  }
  season() { return riyadh().slice(0, 7); }
  gens(s) { const g = Array(GENS).fill(0); this.q(`SELECT g,pts FROM gen WHERE season=?`, s).forEach((r) => (g[r.g] = r.pts)); return g; }
  /* الترتيب محفوظ في الذاكرة ويتحدث كل 10 ثواني أو لما تتغير نقاط أحد */
  board(s) {
    const c = this.tops[s];
    if (c && (!c.dirty || Date.now() - c.at < 10e3)) return c;
    const all = this.q(`SELECT s.id id,p.nick nick,s.pts pts FROM score s JOIN player p ON p.id=s.id WHERE s.season=? AND s.pts>0 AND p.nick IS NOT NULL ORDER BY s.pts DESC,s.at ASC`, s);
    return (this.tops[s] = { at: Date.now(), dirty: false, all, pos: new Map(all.map((r, i) => [r.id, i + 1])) });
  }
  dirty(force) { const c = this.tops[this.season()]; if (c) { c.dirty = true; if (force) c.at = 0; } }
  state(id) {
    const s = this.season(), b = this.board(s), p = this.q(`SELECT nick FROM player WHERE id=?`, id)[0], sc = this.q(`SELECT pts FROM score WHERE season=? AND id=?`, s, id)[0];
    const ls = prevSeason(s), lg = this.gens(ls), last = lg.some(Boolean) ? { season: ls, gens: lg, top: this.board(ls).all.slice(0, 3).map((r) => ({ n: r.nick, p: r.pts })) } : null;
    return { season: s, gens: this.gens(s), players: b.all.length, top: b.all.slice(0, TOP).map((r) => ({ n: r.nick, p: r.pts, ...(r.id === id ? { me: 1 } : {}) })), me: { nick: p?.nick || null, pts: sc?.pts || 0, rank: b.pos.get(id) || null }, last };
  }
  sync(id, evs) {
    const now = Date.now(), s = this.season(), day = riyadh().slice(0, 10), done = [];
    for (const e of evs) {
      if (!e || !/^[0-9a-f]{16}$/.test(e.id || "")) continue;
      done.push(e.id);
      const want = Math.floor(Number(e.xp)), g = Number.isInteger(e.g) && e.g >= 0 && e.g < GENS ? e.g : null;
      if (!(want > 0) || want > MAX_GAME) continue;
      if (this.q(`SELECT 1 FROM ev WHERE id=?`, e.id).length) continue;
      let p = this.q(`SELECT tok,tokAt,day,dayPts FROM player WHERE id=?`, id)[0];
      if (!p) { this.q(`INSERT INTO player(id,tok,tokAt,day,dayPts) VALUES(?,?,?,?,0)`, id, BURST, now, day); p = { tok: BURST, tokAt: now, day, dayPts: 0 }; }
      const tok = Math.min(BURST, p.tok + ((now - p.tokAt) / 1000) * RATE), used = p.day === day ? p.dayPts : 0;
      const add = Math.max(0, Math.min(want, Math.floor(tok), DAY_MAX - used));
      this.q(`INSERT INTO ev(id,at) VALUES(?,?)`, e.id, now);
      this.q(`UPDATE player SET tok=?,tokAt=?,day=?,dayPts=? WHERE id=?`, tok - add, now, day, used + add, id);
      if (!add) continue;
      this.q(`INSERT INTO score(season,id,pts,at) VALUES(?,?,?,?) ON CONFLICT(season,id) DO UPDATE SET pts=pts+excluded.pts,at=excluded.at`, s, id, add, now);
      if (g !== null) this.q(`INSERT INTO gen(season,g,pts) VALUES(?,?,?) ON CONFLICT(season,g) DO UPDATE SET pts=pts+excluded.pts`, s, g, add);
      this.dirty(!this.tops[s]?.pos.has(id)); // لاعب جديد يظهر فورًا
    }
    if (done.length && this.pruned !== day) { this.pruned = day; this.q(`DELETE FROM ev WHERE at<?`, now - 14 * 864e5); }
    return { ...this.state(id), done };
  }
  nick(id, v) {
    const n = cleanNick(v), k = nickKey(n);
    if ([...n].length < 2 || [...n].length > 14 || !/^[\p{L}\p{N} _.\-]+$/u.test(n) || k.length < 2 || BAD.test(n) || BAD.test(k)) return { error: "nick-invalid" };
    const own = this.q(`SELECT id FROM player WHERE nk=?`, k)[0];
    if (own && own.id !== id) return { error: "nick-taken" };
    this.q(`INSERT INTO player(id,nick,nk,tok,tokAt,day,dayPts) VALUES(?,?,?,?,?,'',0) ON CONFLICT(id) DO UPDATE SET nick=excluded.nick,nk=excluded.nk`, id, n, k, BURST, Date.now());
    this.dirty(true); return this.state(id);
  }
  /* يمسح اللاعب واسمه. نقاطه اللي راحت لجيله تبقى للجيل */
  forget(id) { this.q(`DELETE FROM score WHERE id=?`, id); this.q(`DELETE FROM player WHERE id=?`, id); this.tops = {}; return { ok: true }; }
  nickOf(id) { return this.q(`SELECT nick FROM player WHERE id=?`, id)[0]?.nick || null; }
  health() { const s = this.season(); return { ok: true, season: s, gens: this.gens(s), players: this.q(`SELECT COUNT(*) n FROM score WHERE season=?`, s)[0].n }; }
}
