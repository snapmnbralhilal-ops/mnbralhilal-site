/* التحدي المباشر: لاعبين اثنين، نفس الـ5 أسئلة بنفس اللحظة. السيرفر هو اللي يصحح ويحسب الوقت.
   نوعين: qz خمس أسئلة والأسرع أكثر نقاط (للصفحات القديمة)، pk ركلات ترجيح: سؤال تسدد وسؤال تصد (السريع ورابط الصديق)
   حالات المتصل (st): idle داخل الموقع، wait ينتظر أي خصم، room ينتظر صديقه برابط، play يلعب */
import { DurableObject } from "cloudflare:workers";
import { playerId } from "./worker.js";
import { LEVELS } from "./levels.js";
const PLAN = [1, 1, 2, 2, 3], Q_MS = 15000, GRACE = 800, INTRO = 3600, REVEAL = 3300, AWAY = 10000, AIM_MS = 8000, PK_REVEAL = 2100, PK_KICK = 3900, ROUNDS = 5, MAX_ROUNDS = 10, GHOST = 75000, MAX = 2000;
const shuffle = (a) => { a = [...a]; for (let i = a.length; i-- > 1;) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");
const seenBit = (h, i) => (parseInt(h[i >> 2] || "0", 16) >> (i & 3)) & 1;

export class Arena extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.m = new Map(); this.rate = new WeakMap(); this.countAt = 0;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("p", "o"));
  }
  async fetch() {
    if (this.ctx.getWebSockets().length >= MAX) return new Response("full", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server); server.serializeAttachment({ st: "new", at: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }
  at(ws) { return ws.deserializeAttachment() || {}; }
  set(ws, o) { const a = { ...this.at(ws), ...o }; ws.serializeAttachment(a); return a; }
  send(ws, o) { try { ws && ws.send(JSON.stringify(o)); } catch {} }
  alive(ws) { if (ws.readyState !== 1) return false; const t = this.ctx.getWebSocketAutoResponseTimestamp(ws), l = Math.max(t ? +t : 0, this.at(ws).at || 0, this.rate.get(ws)?.last || 0); return Date.now() - l < GHOST; }
  peers() { return this.ctx.getWebSockets().filter((w) => this.at(w).id && this.alive(w)); }
  count(all) { return new Set(all.map((w) => this.at(w).id)).size; }
  online(ws) {
    const all = this.peers(), n = this.count(all);
    this.send(ws, { t: "n", n });
    this.tell();
  }
  /* يبلغ الباقين بعدد الموجودين، مرة كل 4 ثواني بالكثير */
  tell() {
    if (this.telling) return;
    this.telling = setTimeout(() => { this.telling = null; const all = this.peers(), n = this.count(all); for (const w of all) if (this.at(w).st !== "play") this.send(w, { t: "n", n }); }, Math.max(300, 4000 - (Date.now() - this.countAt))); this.countAt = Date.now();
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 500) return ws.close(1009, "size");
    const now = Date.now(), r = this.rate.get(ws) || { t: now, n: 0 }; if (now - r.t > 10000) { r.t = now; r.n = 0; } r.n++; r.last = now; this.rate.set(ws, r); if (r.n > 40) return ws.close(1008, "rate");
    let b; try { b = JSON.parse(raw); } catch { return; }
    if (!b || typeof b !== "object") return;
    if (b.t === "hello") return this.hello(ws, b);
    const a = this.at(ws); if (!a.id) return;
    if (typeof b.seen === "string" && /^[0-9a-f]{0,256}$/.test(b.seen)) this.set(ws, { seen: b.seen });
    if ([0, 1, 2, 3].includes(b.g)) this.set(ws, { g: b.g });
    if (b.t === "who") return this.online(ws);
    if (b.t === "a") return this.answer(ws, a, b);
    if (b.t === "z") return this.aimed(ws, a, b);
    if (b.t === "leave") return this.leave(ws, a);
    if (a.st === "play" && this.m.has(a.mid)) return;
    const md = b.md === "pk" ? "pk" : "qz";
    if (b.t === "find" || b.t === "accept") this.set(ws, { md });
    if (b.t === "find") return this.find(ws);
    if (b.t === "accept") return this.accept(ws, b.w);
    if (b.t === "room" && /^[0-9a-z]{6,16}$/.test(b.c || "")) return this.room(ws, b.c, md);

  }
  async hello(ws, b) {
    if (!/^[0-9a-f]{32}$/.test(b.k || "")) return ws.close(1008, "key");
    const id = await playerId(b.k), n = Math.min(LEVELS.length, Math.max(0, b.n | 0));
    for (const w of this.ctx.getWebSockets()) if (w !== ws && this.at(w).id === id) { const o = this.at(w); this.set(w, { id: null, st: "old" }); if (o.st === "wait") this.callEnd(o.w); try { w.close(4001, "other-tab"); } catch {} }
    this.set(ws, { id, n, st: "idle", at: Date.now(), g: [0, 1, 2, 3].includes(b.g) ? b.g : null, seen: /^[0-9a-f]{0,256}$/.test(b.seen || "") ? b.seen || "" : "" });
    for (const [mid, m] of this.m) { const i = m.p.findIndex((p) => p.id === id); if (i >= 0) { m.p[i].ws = ws; m.p[i].gone = 0; clearTimeout(m.p[i].tm); this.set(ws, { st: "play", mid }); this.send(ws, { t: "resume", mid, s: this.view(m, i).s }); this.send(m.p[1 - i].ws, { t: "back" }); if (m.q) this.sendQ(m, i); if (m.aim) this.sendAim(m, i); return; } }
    this.online(ws);
    // فيه أحد ينتظر خصم من قبل ما أدخل؟
    const w = this.peers().find((x) => x !== ws && this.at(x).st === "wait"); if (w) this.send(ws, { t: "call", w: this.at(w).w, n: this.at(w).nick || null });
  }
  async name(ws) { const a = this.at(ws); try { this.set(ws, { nick: await this.env.BOARD.get(this.env.BOARD.idFromName("board")).nickOf(a.id) }); } catch {} }
  /* صفحة قديمة مفتوحة عند أحدهم ما تعرف الترجيح، فيلعبون 5 أسئلة */
  mode(x, y) { return this.at(x).md === "pk" && this.at(y).md === "pk" ? "pk" : "qz"; }
  async find(ws) {
    await this.name(ws);
    const me = this.at(ws); if (!me.id || me.st === "play") return;
    const o = this.peers().find((w) => w !== ws && this.at(w).st === "wait" && this.at(w).id !== me.id);
    if (o) return this.start(ws, o, this.mode(ws, o));
    if (me.st === "wait") return this.send(ws, { t: "wait" });
    const w = hex(4); this.set(ws, { st: "wait", w, code: null }); this.send(ws, { t: "wait" });
    shuffle(this.peers().filter((x) => x !== ws && this.at(x).st === "idle")).slice(0, 60).forEach((x) => this.send(x, { t: "call", w, n: this.at(ws).nick || null }));
  }
  async accept(ws, w) {
    await this.name(ws); const me = this.at(ws); if (!me.id || me.st === "play") return;
    const o = this.peers().find((x) => x !== ws && this.at(x).st === "wait" && this.at(x).w === w && this.at(x).id !== me.id);
    if (o) return this.start(ws, o, this.mode(ws, o));
    this.send(ws, { t: "late" }); return this.find(ws);
  }
  async room(ws, code, md) {
    await this.name(ws); const me = this.at(ws); if (!me.id || me.st === "play") return;
    if (me.st === "wait") this.callEnd(me.w);
    const o = this.peers().find((x) => x !== ws && this.at(x).st === "room" && this.at(x).code === code && this.at(x).id !== me.id);
    if (o) return this.start(ws, o, md === "pk" && this.at(o).md === "pk" ? "pk" : "qz");
    this.set(ws, { st: "room", code, md }); this.send(ws, { t: "wait", c: code });
    this.peers().forEach((x) => { if (x !== ws && this.at(x).st === "idle" && this.at(x).last === code) this.send(x, { t: "again", c: code, md, n: me.nick || null }); });
  }
  callEnd(w) { if (w) this.peers().forEach((x) => { if (this.at(x).st === "idle") this.send(x, { t: "callend", w }); }); }
  pick(a, b, plan = PLAN, had = []) {
    const n = Math.min(a.n, b.n), all = Array.from({ length: n }, (_, i) => i).filter((i) => !had.includes(i)), out = [];
    // اللي ما شافه ولا واحد منهم أول. الأسئلة 0-29 محجوزة لطريق الكأس فنأخرها
    for (const d of plan) out.push(shuffle(all.filter((i) => !out.includes(i))).map((i) => [i, (seenBit(a.seen, i) + seenBit(b.seen, i)) * 100 + (i < 30 ? 10 : 0) + Math.abs(LEVELS[i] - d)]).sort((x, y) => x[1] - y[1])[0][0]);
    return out;
  }
  start(x, y, md = "qz") {
    const A = this.at(x), B = this.at(y); if (B.st === "wait") this.callEnd(B.w); if (A.st === "wait") this.callEnd(A.w);
    if (Math.min(A.n, B.n) < 5) return;
    const mid = hex(6), first = Math.random() < 0.5 ? 0 : 1, m = { mid, md, first, k: -1, q: null, A, B, qs: this.pick(A, B, md === "pk" ? [1, 1, 1, 1, 2, 2, 2, 2, 3, 3] : PLAN), p: [[x, A], [y, B]].map(([ws, a]) => ({ ws, id: a.id, nick: a.nick || null, g: a.g, kk: [], s: 0, ok: 0, ms: 0, gone: 0 })) };
    this.m.set(mid, m);
    m.p.forEach((p, i) => { const o = m.p[1 - i]; this.set(p.ws, { st: "play", mid, w: null, code: null, last: mid }); this.send(p.ws, { t: "match", mid, md, opp: { n: o.nick, g: o.g } }); });
    m.tm = setTimeout(() => this.ask(m), INTRO);
  }
  view(m, i) { return { s: [m.p[i].s, m.p[1 - i].s], ...(m.md === "pk" ? { kk: [m.p[i].kk, m.p[1 - i].kk] } : {}) }; }
  /* مين يسدد في هالدور */
  kicker(m) { return (m.first + m.k) % 2; }
  sendQ(m, i) { const q = m.q; if (!q || q.shown) return; this.send(m.p[i].ws, { t: "q", k: m.k, i: m.qs[m.k], o: q.o, ms: Math.max(1000, Q_MS - (Date.now() - q.t0)), mine: q.a[i]?.c ?? null, his: !!q.a[1 - i], ...(m.md === "pk" ? { kick: this.kicker(m) === i } : {}) }); }
  ask(m) {
    if (!this.m.has(m.mid)) return; m.k++; m.aim = null;
    if (m.k >= m.qs.length) m.qs.push(...this.pick(m.A, m.B, [2, 2], m.qs));
    m.q = { o: shuffle([0, 1, 2, 3]), t0: Date.now(), a: [null, null], shown: false }; [0, 1].forEach((i) => this.sendQ(m, i));
    m.tm = setTimeout(() => this.reveal(m), Q_MS + GRACE);
  }
  answer(ws, a, b) {
    const m = this.m.get(a.mid); if (!m || !m.q || m.q.shown || b.k !== m.k || ![0, 1, 2, 3].includes(b.c)) return;
    const i = m.p.findIndex((p) => p.id === a.id); if (i < 0 || m.q.a[i]) return;
    const ms = Date.now() - m.q.t0, ok = m.q.o[b.c] === 0;
    m.q.a[i] = { c: b.c, ok, p: ok ? 100 + Math.round(50 * Math.max(0, 1 - ms / Q_MS)) : 0 }; m.p[i].ms += ms;
    this.send(m.p[1 - i].ws, { t: "oa", k: m.k });
    if (m.q.a[0] && m.q.a[1]) { clearTimeout(m.tm); this.reveal(m); }
  }
  reveal(m) {
    if (!this.m.has(m.mid) || m.q.shown) return; m.q.shown = true;
    m.p.forEach((p, i) => { const x = m.q.a[i]; if (x?.ok) { if (m.md !== "pk") p.s += x.p; p.ok++; } });
    const none = { c: null, ok: false, p: 0 }, c = m.q.o.indexOf(0);
    m.p.forEach((p, i) => this.send(p.ws, { t: "r", k: m.k, c, me: m.q.a[i] || none, op: m.q.a[1 - i] || none, ...this.view(m, i) }));
    if (m.md === "pk") { m.tm = setTimeout(() => this.aim(m), PK_REVEAL); return; }
    m.tm = setTimeout(() => (m.k >= PLAN.length - 1 ? this.end(m) : this.ask(m)), REVEAL);
  }
  /* بعد السؤال: المسدد اللي جاوب صح يختار زاويته، والحارس اللي جاوب صح يختار وين يطير */
  aim(m) {
    if (!this.m.has(m.mid)) return; const K = this.kicker(m), ok = (i) => !!m.q.a[i]?.ok;
    m.aim = { t0: Date.now(), z: null, d: null, k: ok(K), g: ok(1 - K) };
    if (!m.aim.k) return this.kick(m);
    [0, 1].forEach((i) => this.sendAim(m, i));
    m.tm = setTimeout(() => this.kick(m), AIM_MS + GRACE);
  }
  sendAim(m, i) { const a = m.aim, me = this.kicker(m) === i; if (!a || a.done) return; this.send(m.p[i].ws, { t: "aim", k: m.k, kick: me, can: me || a.g, opp: me ? a.g : true, set: me ? a.z !== null : a.d !== null, ms: Math.max(800, AIM_MS - (Date.now() - a.t0)) }); }
  aimed(ws, at, b) {
    const m = this.m.get(at.mid), a = m?.aim; if (!a || a.done || !a.k || b.k !== m.k || !Number.isInteger(b.v)) return;
    const i = m.p.findIndex((p) => p.id === at.id), K = this.kicker(m);
    if (i === K && a.z === null && b.v >= 0 && b.v < 6) a.z = b.v; else if (i === 1 - K && a.g && a.d === null && b.v >= 0 && b.v < 3) a.d = b.v; else return;
    if (a.z !== null && (!a.g || a.d !== null)) { clearTimeout(m.tm); this.kick(m); }
  }
  kick(m) {
    if (!this.m.has(m.mid) || !m.aim || m.aim.done) return; const a = m.aim, K = this.kicker(m), r = (n) => Math.floor(Math.random() * n); a.done = true;
    const z = a.z ?? r(6), c = z % 3, d = !a.k ? c : a.g ? a.d ?? r(3) : (c + 1 + r(2)) % 3, goal = a.k && d !== c;
    m.p[K].kk.push(goal ? 1 : 0); if (goal) m.p[K].s++;
    m.p.forEach((p, i) => this.send(p.ws, { t: "kick", k: m.k, kick: i === K, z, d, goal, kok: a.k, gok: a.g, ...this.view(m, i) }));
    m.tm = setTimeout(() => (this.over(m) ? this.end(m) : this.ask(m)), PK_KICK);
  }
  over(m) {
    const [x, y] = m.p, a = x.kk.length, b = y.kk.length;
    if (a <= ROUNDS && b <= ROUNDS && (x.s > y.s + ROUNDS - b || y.s > x.s + ROUNDS - a)) return true;
    return a === b && a >= ROUNDS && (x.s !== y.s || a >= MAX_ROUNDS);
  }
  end(m, quit = -1) {
    if (!this.m.delete(m.mid)) return; clearTimeout(m.tm); m.p.forEach((p) => clearTimeout(p.tm));
    m.p.forEach((p, i) => { const o = m.p[1 - i], win = quit >= 0 ? (quit === i ? -1 : 1) : Math.sign(p.s - o.s); if (p.ws && this.at(p.ws).mid === m.mid) this.set(p.ws, { st: "idle", mid: null, last: m.mid }); if (quit !== i) this.send(p.ws, { t: "end", mid: m.mid, md: m.md, win, left: quit >= 0, s: [p.s, o.s], ok: [p.ok, o.ok], k: m.k + 1, ...(m.md === "pk" ? { kk: [p.kk, o.kk] } : {}) }); });
  }
  leave(ws, a) {
    const m = a.st === "play" && this.m.get(a.mid);
    if (m) this.end(m, m.p.findIndex((p) => p.id === a.id)); else if (a.st === "wait") this.callEnd(a.w);
    if (this.at(ws).id) this.set(ws, { st: "idle", w: null, code: null, mid: null, last: null });
  }
  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = this.at(ws); if (!a.id) return; this.set(ws, { id: null, st: "old" }); this.tell();
    if (a.st === "wait") return this.callEnd(a.w);
    const m = a.st === "play" && this.m.get(a.mid); if (!m) return;
    const i = m.p.findIndex((p) => p.ws === ws); if (i < 0) return;
    const p = m.p[i]; p.ws = null; p.gone = Date.now(); this.send(m.p[1 - i].ws, { t: "away" });
    p.tm = setTimeout(() => { if (p.gone) this.end(m, i); }, AWAY);
  }
}
