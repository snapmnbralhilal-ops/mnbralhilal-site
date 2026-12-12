/* منبر الهلال — خادم Cloudflare
   1) التحديث المباشر وقت مباريات الهلال            /live  /health
   2) ألعاب الجمهور: توقّع، رجل المباراة، تشكيلة الجمهور   /game
   3) دوري التوقعات (نقاط + ترتيب)                  /league
   4) تنبيهات الجوال (Web Push)                       /push
   5) لوحة تحكم منبر (ترفع لـ GitHub)                 /admin
   الحفظ: KV للحالة المباشرة، وDurable Objects للألعاب والدوري والتنبيهات (ما عليها حد الكتابة اليومي حق KV). */

const HILAL = 2932;
const TZ = "Asia/Riyadh";
const PRE = 5 * 60e3;          // يبدأ السحب قبل المباراة بـ5 دقائق
const POST = 150 * 60e3;       // ويستمر لين 150 دقيقة بعد البداية
const VOTE_OPEN = 105 * 60e3;  // التصويت يفتح بعد 105 دقيقة (أو أول ما تنتهي)
const GAME_DAY = 24 * 3600e3;  // المباراة تبقى "الحالية" 24 ساعة
const DONE = ["FT", "AET", "PEN", "AWD", "WO", "CANC", "ABD", "PST"];
const LIVE = ["1H", "HT", "2H", "ET", "BT", "P", "LIVE", "INT", "SUSP"];
const REPO = "snapmnbralhilal-ops/mnbralhilal-site";

const FORMS = {
  "4-3-3": "GDDDDMMMFFF", "4-2-3-1": "GDDDDMMMMMF", "4-4-2": "GDDDDMMMMFF", "3-5-2": "GDDDMMMMMFF", "3-4-3": "GDDDMMMMFFF"
};

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-admin" };
const json = (obj, maxAge = 10, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json; charset=utf-8", ...CORS, "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store" }
});
const noStore = (obj, status = 200) => json(obj, 0, status);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    try {
      if (url.pathname === "/live") return json((await store(env).get("live", "json")) || { status: "idle" }, 10);
      // Roshn source-of-truth: bypass the delayed KV snapshot, cache only 15s.
      if (url.pathname === "/today-now") {
        const day = today();
        const key = new Request("https://today-refresh.internal/" + day);
        try {
          const cached = await caches.default.match(key);
          if (cached) return cached;
        } catch (e) { console.error("today cache read", String(e)); }
        try {
          const fixtures = await api(env, { date: day, timezone: TZ });
          const matches = {};
          for (const f of fixtures) {
            const m = slim(f);
            matches[m.id] = m;
          }
          const result = new Response(JSON.stringify({ at: Date.now(), matches, source: "api-football" }), {
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=15", "access-control-allow-origin": "*" }
          });
          try { await caches.default.put(key, result.clone()); } catch (e) { console.error("today cache write", String(e)); }
          return result;
        } catch (e) {
          console.error("today-now", String(e));
          return noStore({ error: "upstream-unavailable", detail: String(e && e.message || e).slice(0, 300) }, 503);
        }
      }
      if (url.pathname === "/roshn-now") {
        const day = today();
        const key = new Request("https://roshn-cache.internal/" + day);
        const cached = await caches.default.match(key);
        if (cached) return cached;
        try {
          const fixtures = await api(env, { league: 307, season: seasonNow(), date: day, timezone: TZ });
          const matches = {};
          for (const f of fixtures) {
            const m = slim(f);
            matches[m.id] = m;
          }
          const result = new Response(JSON.stringify({ at: Date.now(), matches, source: "api-football" }), {
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=15", "access-control-allow-origin": "*" }
          });
          await caches.default.put(key, result.clone());
          return result;
        } catch (e) {
          console.error("roshn-now", String(e));
          return noStore({ error: "upstream-unavailable", at: Date.now() }, 503);
        }
      }
      if (url.pathname === "/live-today") {
        if (url.searchParams.get("reset") === "1" && (await isAdmin(req, env))) {
          await store(env).delete("live-today");
          return noStore({ ok: true, reset: true });
        }
        return json((await store(env).get("live-today", "json")) || { at: 0, matches: {} }, 5);
      }
      // تفاصيل مباراة واحدة.
      // كل مباراة = نتيجة حية (من /live للهلال أو /live-today لغيرها) + تشكيلات/إحصائيات من الملف
      if (url.pathname.startsWith("/match/")) {
        const id = url.pathname.slice(7);
        if (!/^\d+$/.test(id)) return noStore({ error: "bad-id" }, 400);

        // One authoritative source for match details. Never fall back to an old KV
        // snapshot after an upstream failure: it can rewind 82' to 12'.
        try {
          const rows = await api(env, { id });
          if (!rows[0]) return noStore({ error: "not-found" }, 404);
          if (!(rows[0].lineups || []).length) {
            try {
              const separate = await apiGet(env, "fixtures/lineups", { fixture: id });
              if (separate?.length) rows[0].lineups = separate;
            } catch (e) { console.error("lineups", id, String(e)); }
          }
          return noStore({ at: Date.now(), m: slimFull(rows[0]), source: "api-football" });
        } catch (e) {
          console.error("fixture authoritative", id, String(e));
          return noStore({ error: "upstream-unavailable", at: Date.now() }, 503);
        }

        // (أ) الملف المحلي (التشكيلات والإحصائيات الكاملة)
        let fileData = null;
        try { fileData = await site(env, `data/fixtures/${id}.json`); } catch (e) {}

        // (ب) /live للهلال، أو /live-today لباقي المباريات
        const liveKV = await store(env).get("live", "json");
        const liveMatch = liveKV?.match;
        let overlay = null, overlayAt = 0;
        if (liveMatch && liveMatch.id === +id) {
          overlay = liveMatch;
          overlayAt = liveKV.fetchedAt || Date.now();
        } else {
          const lt = await store(env).get("live-today", "json");
          if (lt?.matches?.[id]) { overlay = lt.matches[id]; overlayAt = lt.at || Date.now(); }
        }

        // A fixture page must use a single authoritative snapshot for clock, score and events.
        // The cached /live-today KV may lag behind, so query the fixture itself every 15s.
        if (overlay && LIVE.includes(overlay.status)) {
          const key = new Request("https://match-refresh.internal/" + id);
          let response = await caches.default.match(key);
          if (!response) {
            try {
              const latest = await api(env, { id });
              if (latest[0]) {
                const fresh = slimFull(latest[0]);
                response = new Response(JSON.stringify({ match: fresh, at: Date.now() }), {
                  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=15" }
                });
                await caches.default.put(key, response.clone());
              }
            } catch (e) { console.error("fixture refresh", id, String(e)); }
          }
          if (response) {
            const verified = await response.json();
            if (verified.match?.id === +id) {
              overlay = verified.match;
              overlayAt = verified.at;
            }
          }
        }

        // لو عندنا overlay (نتيجة حية) + ملف محلي → ندمج
        if (overlay) {
          const base = fileData?.m || {
            id: +id, date: overlay.date, league: overlay.league,
            home: overlay.home, away: overlay.away, venue: null, referee: null,
            lineups: [], statistics: [], events: []
          };
          // دمج الأحداث: ملف محلي عنده الكروت الصفراء/التبديلات، overlay عنده الأهداف الطازجة
          const seen = new Set();
          const combined = [];
          for (const e of [...(overlay.events || []), ...((LIVE.includes(overlay.status) && overlay.events?.length) ? [] : (base.events || []))]) {
            const key = `${e.min}:${e.extra || 0}:${e.type}:${e.detail}:${e.team}:${e.player}`;
            if (seen.has(key)) continue;
            seen.add(key); combined.push(e);
          }
          combined.sort((a, b) => (a.min || 0) - (b.min || 0) || (a.extra || 0) - (b.extra || 0));
          return noStore({ at: overlayAt, stale: LIVE.includes(overlay.status) && Date.now() - overlayAt > 45000, m: {
            ...base, status: overlay.status, elapsed: overlay.elapsed, extra: overlay.extra ?? null,
            goals: overlay.goals, events: combined
          }, source: "overlay" });
        }

        // ما فيه overlay — نرجع للملف أو API
        if (fileData && fileData.m) return json({ ...fileData, source: "file" }, 15);

        const cacheKey = "m:" + id;
        const cached = await store(env).get(cacheKey, "json");
        if (cached && Date.now() - cached.at < 15000) return json(cached, 15);
        try {
          const r = await api(env, { id });
          const fx = r && r[0];
          if (fx) {
            const data = { at: Date.now(), m: slimFull(fx) };
            await store(env).put(cacheKey, JSON.stringify(data), { expirationTtl: 2 * 3600 });
            return json(data, 15);
          }
        } catch (e) {}
        if (cached) return json({ ...cached, source: "stale" }, 15);
        return json({ error: "not-found", at: Date.now() }, 60, 404);
      }
      if (url.pathname === "/cup-standings") {
        const key = new Request("https://cup-standings.internal/2026");
        try {
          const cached = await caches.default.match(key);
          if (cached) return cached;
        } catch (e) {}
        const leagues = {};
        const season = seasonNow();
        for (const [name, league] of [["ucl", 2], ["acle", 17]]) {
          try {
            const response = await apiGet(env, "standings", { league, season });
            const groups = response?.[0]?.league?.standings || [];
            const selectedGroups = name === "acle" ? groups.filter(group => /\bwest\b|غرب/i.test(String(group?.[0]?.group || ""))) : groups;
            const rows = selectedGroups.flatMap((group, index) => group.map((r) => ({
              rank: r.rank, group: r.group || (groups.length > 1 ? "مجموعة " + (index + 1) : ""),
              team: { id: r.team.id, name: r.team.name, logo: r.team.logo },
              played: r.all.played, win: r.all.win, draw: r.all.draw, lose: r.all.lose,
              gd: r.goalsDiff, points: r.points, description: r.description || ""
            })));
            if (rows.length) leagues[name] = { rows, season, at: Date.now() };
          } catch (e) { console.error("cup standings", name, String(e)); }
        }
        if (!Object.keys(leagues).length) return noStore({ error: "cup-standings-unavailable" }, 503);
        const result = new Response(JSON.stringify({ at: Date.now(), leagues }), {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" }
        });
        try { await caches.default.put(key, result.clone()); } catch (e) {}
        return result;
      }
      if (url.pathname === "/standings") {
        const T = (await store(env).get("tables", "json")) || { leagues: {} };
        const out = {};
        for (const [k] of TABLES) if (T.leagues[k]?.rows) out[k] = { season: T.leagues[k].season, rows: T.leagues[k].rows, at: T.leagues[k].fetchedAt };
        return json({ at: Date.now(), leagues: out }, 30);
      }
      if (url.pathname === "/health") {
        if (url.searchParams.has("refresh")) await schedule(env, true);
        const [sched, usage] = await Promise.all([store(env).get("sched", "json"), store(env).get("usage:" + today(), "json")]);
        return noStore({ ok: true, interval: +env.LIVE_INTERVAL, scheduleAt: sched?.at ? new Date(sched.at).toISOString() : null,
          schedule: sched?.matches || [], scheduleErrors: sched?.errors || [], requestsToday: usage?.n || 0, admin: !!env.GH_TOKEN });
      }
      if (url.pathname === "/fixture") {
        const id = Number(url.searchParams.get("id"));
        if (!Number.isSafeInteger(id) || id <= 0) return noStore({ error: "invalid-id" }, 400);
        const headers = { "x-apisports-key": env.API_FOOTBALL_KEY };
        const base = "https://v3.football.api-sports.io/";
        const get = async (path) => {
          const r = await fetch(base + path + "?fixture=" + id, { headers });
          if (!r.ok) throw new Error("API HTTP " + r.status);
          const j = await r.json();
          if (j.errors && (Array.isArray(j.errors) ? j.errors.length : Object.keys(j.errors).length)) throw new Error("API-Football: " + JSON.stringify(j.errors));
          if (!Array.isArray(j.response)) throw new Error("Invalid API response for " + path);
          return j.response;
        };
        const [events, lineups] = await Promise.all([get("fixtures/events"), get("fixtures/lineups")]);
        return noStore({ id, events, lineups, fetchedAt: Date.now() });
      }
      if (url.pathname.startsWith("/game")) return await game(req, env, url);
      if (url.pathname.startsWith("/league")) return await league(req, env, url);
      if (url.pathname.startsWith("/push")) return await pushRoute(req, env, url);
      if (url.pathname.startsWith("/admin")) return await admin(req, env, url);
      return json({ name: "mnbr-live", endpoints: ["/live", "/health", "/game", "/league", "/push", "/admin"] }, 60);
    } catch (e) {
      return noStore({ error: "server", detail: String(e && e.message || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  }
};

function today() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
async function site(env, path) {
  const r = await fetch(`${env.SITE}/${path}?t=${Date.now()}`, { headers: { "user-agent": "mnbr-live/1.0" }, cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

/* ============ جدول مباريات الهلال (من ملفات الموقع) ============ */
async function schedule(env, force = false) {
  const cached = await store(env).get("sched", "json");
  const ttl = cached && cached.matches?.length && !cached.errors?.length ? 20 * 60e3 : 3 * 60e3;
  if (!force && cached && Date.now() - cached.at < ttl) return cached.matches;
  const matches = [], errors = [];
  try {
    const d = await site(env, "data/designs.json");
    for (const x of d?.designs || []) if (x.match?.date && (x.match.home === "الهلال" || x.match.away === "الهلال"))
      matches.push({ date: x.match.date, home: x.match.home, away: x.match.away });
  } catch (e) { errors.push(String(e.message || e)); }
  try {
    const s = await site(env, "data/site.json");
    for (const m of s?.hilal?.upcoming || []) matches.push({ id: m.id, date: m.date, home: m.home?.id === HILAL ? "الهلال" : (m.home?.ar || m.home?.name || null), away: m.away?.id === HILAL ? "الهلال" : (m.away?.ar || m.away?.name || null) });
  } catch (e) { errors.push(String(e.message || e)); }
  // لو تعذّر جلب ملفات الموقع نحتفظ بالجدول السابق بدل ما يفضى
  if (errors.length && cached?.matches?.length) matches.push(...cached.matches);
  const seen = new Set(), uniq = [];
  for (const m of matches) {
    const k = new Date(m.date).getTime();
    if (!seen.has(k)) { seen.add(k); uniq.push({ ...m, home: m.home || "الهلال", away: m.away || "الخصم" }); }
    else if (m.id) { const u = uniq.find((x) => new Date(x.date).getTime() === k); if (u && !u.id) u.id = m.id; }
  }
  const prev = JSON.stringify(cached?.matches || []) + JSON.stringify(cached?.errors || []);
  // نكتب في KV بس لو تغيّر شي أو مرّت 6 ساعات (حد KV المجاني 1000 كتابة باليوم)
  if (!cached || prev !== JSON.stringify(uniq) + JSON.stringify(errors) || Date.now() - cached.at > 6 * 3600e3)
    await store(env).put("sched", JSON.stringify({ at: Date.now(), matches: uniq, errors }));
  const games = (await store(env).get("games", "json")) || [];
  const merged = [...new Set([...games, ...uniq.map((m) => new Date(m.date).getTime())])].sort((a, b) => a - b).slice(-12);
  if (merged.join() !== games.join()) await store(env).put("games", JSON.stringify(merged));
  return uniq;
}

/* ============ التحديث المباشر ============ */
async function api(env, params) {
  const res = await fetch("https://v3.football.api-sports.io/fixtures?" + new URLSearchParams(params), { headers: { "x-apisports-key": env.API_FOOTBALL_KEY } });
  env._calls = (env._calls || 0) + 1;
  if (!res.ok) throw new Error("API-Football HTTP " + res.status);
  const body = await res.json();
  const errors = body?.errors;
  if (errors && (Array.isArray(errors) ? errors.length : Object.keys(errors).length)) throw new Error("API-Football " + JSON.stringify(errors));
  if (!Array.isArray(body?.response)) throw new Error("Invalid fixtures response");
  return body.response;
}

const isHilal = (f) => f.teams.home.id === HILAL || f.teams.away.id === HILAL;
function slim(f) {
  return {
    id: f.fixture.id, date: f.fixture.date, status: f.fixture.status.short, elapsed: f.fixture.status.elapsed, extra: f.fixture.status.extra ?? null,
    league: { id: f.league.id, name: f.league.name, round: f.league.round },
    home: { id: f.teams.home.id, name: f.teams.home.name, logo: f.teams.home.logo },
    away: { id: f.teams.away.id, name: f.teams.away.name, logo: f.teams.away.logo },
    goals: [f.goals.home ?? 0, f.goals.away ?? 0],
    events: (f.events || []).filter((e) => e.type === "Goal" || (e.type === "Card" && /Red/.test(e.detail)))
      .map((e) => ({ min: e.time?.elapsed, extra: e.time?.extra, type: e.type, detail: e.detail, team: e.team?.id, player: e.player?.name, assist: e.assist?.name }))
  };
}
// تفاصيل كاملة لصفحة المباراة: كل الأحداث (أهداف، كل الكروت، تبديلات، ركلات جزاء ضائعة)، التشكيلات، الإحصائيات
function slimFull(f) {
  const base = slim(f);
  base.venue = f.fixture.venue?.name || null;
  base.referee = f.fixture.referee || null;
  base.events = (f.events || []).map((e) => ({
    min: e.time?.elapsed, extra: e.time?.extra, type: e.type, detail: e.detail,
    team: e.team?.id, player: e.player?.name, assist: e.assist?.name, comments: e.comments || null
  }));
  base.lineups = (f.lineups || []).map((l) => ({
    teamId: l.team?.id, teamName: l.team?.name, coach: l.coach?.name, formation: l.formation,
    startXI: (l.startXI || []).map((p) => ({ id: p.player?.id, name: p.player?.name, number: p.player?.number, pos: p.player?.pos })),
    subs: (l.substitutes || []).map((p) => ({ id: p.player?.id, name: p.player?.name, number: p.player?.number, pos: p.player?.pos }))
  }));
  base.statistics = (f.statistics || []).map((s) => ({ teamId: s.team?.id, stats: (s.statistics || []).map((x) => ({ k: x.type, v: x.value })) }));
  return base;
}
const hilalGoals = (m) => (m ? (m.home.id === HILAL ? m.goals[0] : m.goals[1]) : 0);
const oppGoals = (m) => (m ? (m.home.id === HILAL ? m.goals[1] : m.goals[0]) : 0);

async function pollOnce(env, win) {
  const now = Date.now();
  const last = env._live || (await store(env).get("live", "json")) || {};
  const interval = Math.max(10, +env.LIVE_INTERVAL || 180) * 1000;
  if (last.kickoff === win.kickoff && DONE.includes(last.match?.status)) return;
  if (last.kickoff === win.kickoff && last.fetchedAt && now - last.fetchedAt < interval - 2000) return;

  // لو نعرف رقم المباراة نسحبها مباشرة (فيها الأحداث وتشتغل حتى بعد النهاية)
  let fx = win.id ? (await api(env, { id: win.id }))[0] : null;
  if (!fx) fx = (await api(env, { live: "all" })).find(isHilal);
  if (!fx && now - win.kickoff > 100 * 60e3) fx = (await api(env, { date: today(), timezone: TZ })).find(isHilal);
  const out = { kickoff: win.kickoff, fetchedAt: now, updated: new Date(now).toISOString() };
  const prev = last.kickoff === win.kickoff ? last.match : null;
  if (fx) {
    out.match = slim(fx);
    if (!out.match.events.length && prev?.events?.length) out.match.events = prev.events;
    out.status = DONE.includes(fx.fixture.status.short) ? "done" : "live";
    if (out.status === "done") out.finishedAt = last.kickoff === win.kickoff && last.finishedAt ? last.finishedAt : now;
    if (out.status === "done") await recordFinished(env, out.match).catch(() => {});
  } else { out.status = now < win.kickoff + 10 * 60e3 ? "starting" : (prev ? last.status : "waiting"); if (prev) out.match = prev; }
  // نكتب بس لو تغيّر شي (نتيجة/دقيقة/حالة/أحداث) أو مرّت دقيقة — عشان حد الكتابة اليومي في KV
  const sig = (o) => JSON.stringify([o.status, o.match?.status, o.match?.elapsed, o.match?.goals, o.match?.events?.length]);
  if (last.kickoff !== win.kickoff || sig(out) !== sig(last) || now - (last.savedAt || 0) > 55e3) {
    out.savedAt = now; env._live = out;
    await store(env).put("live", JSON.stringify(out));
  } else { out.savedAt = last.savedAt; env._live = out; }

  // تنبيهات: هدف للهلال، ونهاية المباراة (لمشتركي الهلال فقط)
  const opp = win.home === "الهلال" ? win.away : win.home;
  if (out.match) {
    const hg = hilalGoals(out.match), og = oppGoals(out.match), was = prev ? hilalGoals(prev) : 0;
    if (hg > was) {
      const g = out.match.events.filter((e) => e.type === "Goal" && e.team === HILAL && e.detail !== "Missed Penalty").pop();
      const who = g?.player ? await arName(env, g.player) : "";
      await notify(env, `goal:${win.kickoff}:${hg}`, "⚽ هدف للهلال!", `${who ? who + (g.min ? " " + g.min + "'" : "") + " — " : ""}الهلال ${hg}-${og} ${opp}`, "matchday.html", "hilal");
    }
    if (out.status === "done" && !(prev && DONE.includes(prev.status)))
      await notify(env, `ft:${win.kickoff}`, hg > og ? "💙 فاز الهلال!" : "انتهت المباراة", `الهلال ${hg}-${og} ${opp} — صوّت لرجل المباراة الحين ⭐`, "play.html#vote", "hilal");
  }
}

/* ============ متابعة مباريات روشن المشترك فيها ============ */
async function activeFx(env) {
  const p = env.PUSH.get(env.PUSH.idFromName("push"));
  return await (await p.fetch("https://p/active-fx")).json();
}
async function pollRoshn(env, activeList) {
  // مكالمة واحدة تجيب كل المباريات المباشرة مرة وحدة — رخيصة
  const all = await api(env, { live: "all" }).catch(() => []);
  const now = Date.now();
  const map = {};
  for (const f of all) { const s = slim(f); map[s.id] = s; }
  // ندمج دائماً مع الـprev لمعالجة المباريات اللي انتهت نافذتها (حتى لو API رجّع فاضي)
  const prev = (await store(env).get("live-today", "json"))?.matches || {};
  const todayKey = today();
  let changed = all.length > 0;
  let confirms = 0;   // حد أقصى لطلبات التأكيد بالنبضة
  for (const [idS, last] of Object.entries(prev)) {
    if (map[idS]) continue;
    const d = last.date ? last.date.slice(0, 10) : null;
    if (!d || d !== todayKey) continue;
    const kickMs = last.date ? new Date(last.date).getTime() : 0;
    if (DONE.includes(last.status)) { map[idS] = last; continue; }
    if (LIVE.includes(last.status)) {
      // اختفت من قائمة المباشر = غالباً خلصت. نسأل API عنها بالـid ونأخذ الحالة والنتيجة النهائية الرسمية.
      if (confirms < 4) {
        confirms++;
        const one = (await api(env, { id: idS }).catch(() => []))[0];
        if (one) {
          const s = slim(one);
          if (!s.events.length && last.events?.length) s.events = last.events;
          map[idS] = s; changed = true;
          if (DONE.includes(s.status)) await recordFinished(env, s);
          continue;
        }
      }
      // تعذّر التأكيد: احتياط زمني
      // Never manufacture FT: only the provider can confirm a final result.
      map[idS] = last;
      continue;
    }
  }
  // مباريات رجعت من API بحالة نهائية مباشرة
  for (const s of Object.values(map)) if (DONE.includes(s.status) && !(prev[s.id] && DONE.includes(prev[s.id].status))) await recordFinished(env, s);
  if (changed) await store(env).put("live-today", JSON.stringify({ at: now, matches: map }), { expirationTtl: 36 * 3600 });
  if (!activeList || !activeList.length) return;
  const byId = new Map(all.map((f) => [f.fixture.id, f]));
  const last = (await store(env).get("roshn", "json")) || {};
  const out = { ...last };
  let touched = false;
  for (const [idS, meta] of activeList) {
    const id = +idS;
    const fx = byId.get(id);
    if (!fx) {
      // ممكن تكون قبل البداية أو خلصت. لو ما شفناها بعد الكيك أوف بـ100 دقيقة، نحاول نسحبها بالـid
      if (now - meta.kickoff > 100 * 60e3 && (!last[id] || !DONE.includes(last[id].s))) {
        const one = (await api(env, { id }))[0];
        if (one) await processRoshn(env, id, meta, slim(one), out[id] || null, out);
      }
      continue;
    }
    await processRoshn(env, id, meta, slim(fx), out[id] || null, out);
    touched = true;
  }
  // تنضيف السجل: المباريات اللي خلصت وعدا عليها 24 ساعة
  for (const k of Object.keys(out)) {
    const t = out[k].t || 0;
    if (now - t > 24 * 3600e3 && DONE.includes(out[k].s)) { delete out[k]; touched = true; }
  }
  if (touched) await store(env).put("roshn", JSON.stringify(out), { expirationTtl: 7 * 86400 });
}
/* ============ الترتيب الحي ============
   جدول API-Football يتأخر عن النتائج (أحياناً ساعات). الحل بدون حالة محفوظة:
   نجيب الجدول الرسمي + قائمة المباريات المنتهية للدوري. لو فريق لعب مباريات منتهية
   أكثر من "لعب" في الجدول، نضيف نتائج آخر مبارياته الناقصة على الجدول ونعيد الترتيب. */
const TABLES = [["spl", 307], ["epl", 39], ["laliga", 140], ["seriea", 135], ["bundesliga", 78], ["ligue1", 61]];
const TABLE_KEY = Object.fromEntries(TABLES.map(([k, id]) => [id, k]));
const seasonNow = () => { const d = new Date(); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };

async function apiGet(env, path, params) {
  const res = await fetch(`https://v3.football.api-sports.io/${path}?` + new URLSearchParams(params), { headers: { "x-apisports-key": env.API_FOOTBALL_KEY } });
  env._calls = (env._calls || 0) + 1;
  const body = await res.json().catch(() => null);
  return Array.isArray(body?.response) && body.response.length ? body.response : null;
}
function applyMissing(rows, finished) {
  const out = rows.map((r) => ({ ...r }));
  const byTeam = {};
  for (const f of finished) for (const side of ["home", "away"]) (byTeam[f.teams[side].id] ||= []).push(f);
  let applied = 0;
  for (const t of out) {
    const list = (byTeam[t.team.id] || []).sort((a, b) => b.fixture.timestamp - a.fixture.timestamp);
    const missing = list.length - t.played;
    if (missing <= 0 || missing > 3) continue;   // أكثر من 3 = بيانات غريبة، نتجاهل
    for (const f of list.slice(0, missing)) {
      const home = f.teams.home.id === t.team.id;
      const gf = home ? f.goals.home : f.goals.away, ga = home ? f.goals.away : f.goals.home;
      if (gf == null || ga == null) continue;
      t.played++; t.gd += gf - ga;
      if (gf > ga) { t.win++; t.points += 3; } else if (gf === ga) { t.draw++; t.points++; } else t.lose++;
      t.live = true; applied++;
    }
  }
  if (!applied) return out;
  const desc = out.map((r) => r.description);   // المناطق (أبطال/هبوط) مرتبطة بالمركز مو بالفريق
  out.sort((x, y) => y.points - x.points || y.gd - x.gd || x.rank - y.rank);
  out.forEach((r, i) => { r.rank = i + 1; r.description = desc[i] || ""; });
  return out;
}
async function refreshTable(env, key) {
  const id = TABLES.find(([k]) => k === key)?.[1];
  const season = seasonNow();
  const T = (await store(env).get("tables", "json")) || { leagues: {} };
  T.leagues[key] = { ...(T.leagues[key] || {}), tried: Date.now() };
  delete (T.dirty || {})[key];
  const [st, fin] = await Promise.all([
    apiGet(env, "standings", { league: id, season }),
    apiGet(env, "fixtures", { league: id, season, status: "FT-AET-PEN" })
  ]);
  const table = st?.[0]?.league?.standings?.[0];
  if (table?.length) {
    const rows = table.map((r) => ({ rank: r.rank, team: { id: r.team.id, name: r.team.name, logo: r.team.logo }, points: r.points,
      gd: r.goalsDiff, played: r.all.played, win: r.all.win, draw: r.all.draw, lose: r.all.lose, description: r.description || "" }));
    T.leagues[key] = { rows: fin ? applyMissing(rows, fin) : rows, season, fetchedAt: Date.now(), tried: Date.now() };
  }
  await store(env).put("tables", JSON.stringify(T));
}
// مباراة خلصت → دوريها يتحدث بالنبضة الجاية
async function recordFinished(env, s) {
  const key = TABLE_KEY[s?.league?.id];
  if (!key) return;
  const T = (await store(env).get("tables", "json")) || { leagues: {} };
  if (T.dirty?.[key]) return;
  T.dirty = { ...(T.dirty || {}), [key]: Date.now() };
  await store(env).put("tables", JSON.stringify(T));
}
// نبضة واحدة بالدقيقة: دوري فيه نتيجة جديدة أولاً، وإلا الأقدم تحديثاً
async function tableTick(env, activeHours) {
  const T = (await store(env).get("tables", "json")) || { leagues: {} };
  const dirty = Object.entries(T.dirty || {}).sort((a, b) => a[1] - b[1])[0]?.[0];
  if (dirty) return refreshTable(env, dirty);
  const maxAge = activeHours ? 6 * 60e3 : 60 * 60e3;
  const stale = TABLES.map(([k]) => [k, T.leagues[k]?.tried || 0]).sort((a, b) => a[1] - b[1])[0];
  if (Date.now() - stale[1] > maxAge) await refreshTable(env, stale[0]);
}

async function processRoshn(env, id, meta, sm, prev, outMap) {
  const [hg, ag] = sm.goals;
  const [phg, pag] = prev ? prev.g : [0, 0];
  const home = meta.home || "البيت", away = meta.away || "الضيف";
  const events = sm.events || [];
  const RMAX = 3;   // أقصى عدد نبضات ننتظر فيها اسم المسجّل قبل ما نرسل الإشعار بدونه

  // بناء جملة الهدف من حدث واحد
  const line = async (g, extraPen) => {
    const who = g?.player ? await arName(env, g.player) : "";
    const min = g?.min != null ? g.min + "'" : "";
    const pen = g?.detail === "Penalty" ? " (ركلة جزاء)" : (g?.detail === "Own Goal" ? " (عكسية)" : "");
    return who ? `${who}${min ? " " + min : ""}${pen} — ` : "";
  };

  let newH = hg, newA = ag, newRh = 0, newRa = 0;

  if (hg > phg) {
    const homeGoals = events.filter((e) => e.type === "Goal" && e.team === sm.home?.id && e.detail !== "Missed Penalty");
    const retries = prev?.rh || 0;
    if (homeGoals.length >= hg || retries >= RMAX) {
      const g = homeGoals[hg - 1] || homeGoals[homeGoals.length - 1];
      await notify(env, `fx:${id}:gh:${hg}:${ag}`, `⚽ هدف لـ${home}`, `${await line(g)}${home} ${hg}-${ag} ${away}`, "matches.html", `fx:${id}`);
    } else {
      newH = phg; newRh = retries + 1;   // أجّل الإشعار، نبضة ثانية
    }
  }
  if (ag > pag) {
    const awayGoals = events.filter((e) => e.type === "Goal" && e.team === sm.away?.id && e.detail !== "Missed Penalty");
    const retries = prev?.ra || 0;
    if (awayGoals.length >= ag || retries >= RMAX) {
      const g = awayGoals[ag - 1] || awayGoals[awayGoals.length - 1];
      await notify(env, `fx:${id}:ga:${hg}:${ag}`, `⚽ هدف لـ${away}`, `${await line(g)}${home} ${hg}-${ag} ${away}`, "matches.html", `fx:${id}`);
    } else {
      newA = pag; newRa = retries + 1;
    }
  }
  if (DONE.includes(sm.status) && !(prev && DONE.includes(prev.s))) {
    await notify(env, `fx:${id}:ft`, "🏁 انتهت المباراة", `${home} ${hg}-${ag} ${away}`, "matches.html", `fx:${id}`);
  }
  outMap[id] = { s: sm.status, g: [newH, newA], t: Date.now(), rh: newRh, ra: newRa };
}

async function tick(env) {
  env._live = null; env._calls = 0;
  const now = Date.now();
  const matches = (await schedule(env)).map((x) => ({ ...x, kickoff: new Date(x.date).getTime() }));
  // تنبيه قبل مباراة الهلال بساعة
  for (const m of matches) if (now >= m.kickoff - 62 * 60e3 && now < m.kickoff - 50 * 60e3) {
    const opp = m.home === "الهلال" ? m.away : m.home;
    await notify(env, `pre:${m.kickoff}`, "⏰ باقي ساعة على المباراة", `الهلال × ${opp} — توقّع النتيجة قبل لا يقفل 🎯`, "play.html#predict", "hilal");
  }

  // تنبيهات مباريات روشن (قبل بساعة + أثناء المباراة)
  const act = await activeFx(env);
  const roshnPre = [], roshnLive = [];
  for (const [idS, meta] of Object.entries(act)) {
    if (!meta || !meta.kickoff || !(meta.n > 0)) continue;
    const dt = now - meta.kickoff;
    if (dt >= -62 * 60e3 && dt < -50 * 60e3) roshnPre.push([idS, meta]);
    else if (dt >= -PRE && dt <= POST) roshnLive.push([idS, meta]);
  }
  for (const [idS, meta] of roshnPre) {
    await notify(env, `fx:${idS}:pre`, "⏰ باقي ساعة", `${meta.home || ""} × ${meta.away || ""} يبدأ بعد ساعة`, "matches.html", `fx:${idS}`);
  }

  const m = matches.find((x) => now >= x.kickoff - PRE && now <= x.kickoff + POST);

  const hourRi = (new Date(now + 3 * 3600e3)).getUTCHours();
  const activeHours = hourRi >= 10 || hourRi <= 2;    // 10 صباحاً — 2 ليلاً بتوقيت الرياض

  // الترتيب الحي (طلب واحد بالدقيقة كحد أقصى)
  try { await tableTick(env, activeHours); } catch (e) {}

  // لا الهلال ولا روشن ولا مباريات في العالم بوقتها — خلّص
  if (!m && !roshnLive.length && !activeHours) { await flushUsage(env); return; }

  // لو مباراة الهلال قبل البداية، ثبّت الحالة في live
  if (m && now < m.kickoff) {
    const cur = await store(env).get("live", "json");
    if (!(cur && cur.kickoff === m.kickoff)) await store(env).put("live", JSON.stringify({ status: "pre", kickoff: m.kickoff, updated: new Date().toISOString() }));
  }

  const interval = Math.max(10, +env.LIVE_INTERVAL || 180);
  // اللوبات السريعة: فقط وقت مباراة الهلال (توفيراً لحد الطلبات بالدقيقة)
  const hilalLive = m && now >= m.kickoff;
  // سحب المباريات العالمية أيضًا كل 15 ثانية أثناء ساعات النشاط.
  // يستلزم رصيد API كافيًا: نحو 4 طلبات بالدقيقة خلال ساعات النشاط.
  const fastLoop = interval < 60 && (hilalLive || activeHours || roshnLive.length > 0);
  const loops = fastLoop ? Math.floor(55 / interval) + 1 : 1;
  try {
    for (let i = 0; i < loops; i++) {
      if (i) await new Promise((r) => setTimeout(r, interval * 1000));
      if (hilalLive) await pollOnce(env, m);
      // تحديث المباريات العالمية مع كل لفة، لا مرة واحدة بالدقيقة.
      if (activeHours || roshnLive.length) await pollRoshn(env, roshnLive);
    }
  } finally { await flushUsage(env); }
  if (m && hilalLive) await settle(env, m.kickoff);
}
async function flushUsage(env) {
  if (!env._calls) return;
  const key = "usage:" + today();
  const u = (await store(env).get(key, "json")) || { n: 0 };
  u.n += env._calls; env._calls = 0;
  await store(env).put(key, JSON.stringify(u), { expirationTtl: 3 * 86400 });
}

/* ============ احتساب نقاط دوري التوقعات ============ */
async function settle(env, k) {
  const live = await store(env).get("live", "json");
  if (!(live && live.kickoff === k && live.status === "done" && live.match)) return;
  const lg = env.LEAGUE.get(env.LEAGUE.idFromName("league"));
  if ((await (await lg.fetch(`https://l/settled?k=${k}`)).json()).settled) return;
  const hg = hilalGoals(live.match), og = oppGoals(live.match);
  let first = hg === 0 ? -1 : null;
  if (hg > 0) {
    try {
      const sq = (await site(env, "data/squad.json"))?.players || [];
      const g = live.match.events.find((e) => e.type === "Goal" && e.team === HILAL && !/Own Goal|Missed/.test(e.detail || ""));
      if (g?.player) {
        const p = matchPlayer(sq, g.player);
        first = p ? p.id : 0;
      }
    } catch (e) {}
  }
  const gm = env.GAME.get(env.GAME.idFromName(String(k)));
  const preds = await (await gm.fetch("https://g/all")).json();
  await lg.fetch("https://l/settle", { method: "POST", body: JSON.stringify({ k, hilal: hg, opp: og, first, preds }) });
}

/* يطابق اسم اللاعب الإنجليزي من API-Football مع قائمة الفريق (بالاسم الأخير) */
const fold = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/-/g, " ").replace(/\s+/g, " ").trim();
function matchPlayer(sq, name) {
  const nm = fold(name);
  if (!nm) return null;
  const w = nm.split(" ").filter((x) => x !== "al"), first = w[0].replace(/\.$/, "");
    return sq.find((x) => {
      if (!x.en) return false;
      const t = fold(x.en).split(" ").filter((y) => y !== "al");
      if (!w.includes(t[t.length - 1])) return false;
      // لو فيه اسم أول (أو حرفه الأول) لازم يطابق — عشان سالم وناصر الدوسري
      return t.length < 2 || w.length < 2 || (first.length === 1 ? t[0][0] === first : t[0] === first);
    }) || null;
}
async function arName(env, name) {
  try { const p = matchPlayer((await site(env, "data/squad.json"))?.players || [], name); return (p && (p.short || p.name)) || name; } catch (e) { return name; }
}

/* ============ الألعاب ============ */
async function currentGame(env) {
  const now = Date.now();
  // Refresh schedule if the next game is missing, rather than keeping a stale games KV.
  let games = (await store(env).get("games", "json")) || [];
  let ordered = [...new Set(games.map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  if (!ordered.some(k => k > now)) {
    await schedule(env, true);
    games = (await store(env).get("games", "json")) || [];
    ordered = [...new Set(games.map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  }
  const next = ordered.find(k => k > now) ?? null;
  const recent = ordered.filter(k => k <= now).pop();
  if (recent == null) return next;
  const live = await store(env).get("live", "json");
  if (live?.kickoff === recent && live.status === "done") {
    // If the match was confirmed finished long ago, don't restart the voting clock
    // when a new deployment first introduces finishedAt.
    const finishedAt = Number(live.finishedAt) > 0 ? Number(live.finishedAt)
      : Number(live.match?.date ? Date.parse(live.match.date) : recent) + 3 * 3600e3;
    if (now >= finishedAt + 60 * 60e3) return next;
    return recent;
  }
  // Fail closed: a past match cannot accept new predictions, even if the feed is stale.
  if (now >= recent + 4 * 3600e3) return next;
  return recent;
}
async function phaseOf(env, k) {
  const now = Date.now();
  const live = await store(env).get("live", "json");
  let final = null;
  if (live && live.kickoff === k && live.match) final = { hilal: hilalGoals(live.match), opp: oppGoals(live.match), done: live.status === "done" };
  let phase;
  if (now < k) phase = "predict";
  else if (final?.done || now >= k + VOTE_OPEN) phase = now < k + GAME_DAY ? "vote" : "closed";
  else phase = "live";
  return { phase, final };
}
async function ipHash(req) {
  const ip = req.headers.get("cf-connecting-ip") || "";
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + "mnbr")))).slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function game(req, env, url) {
  const k = await currentGame(env);
  if (!k) return noStore({ status: "none" });
  const { phase, final } = await phaseOf(env, k);
  const stub = env.GAME.get(env.GAME.idFromName(String(k)));
  const d = (url.searchParams.get("d") || "").slice(0, 40);
  if (req.method === "GET") {
    const st = await (await stub.fetch(`https://g/state?d=${encodeURIComponent(d)}`)).json();
    const out = { kickoff: k, phase, final, ...st };
    if (final?.done) {
      out.exactCount = st.exact?.[`${final.hilal}-${final.opp}`] || 0;
      out.outcomeCount = final.hilal > final.opp ? st.agg.w : final.hilal < final.opp ? st.agg.l : st.agg.d;
    }
    delete out.exact;
    return noStore(out);
  }
  if (req.method !== "POST") return noStore({ error: "method" }, 405);
  let body = {};
  try { body = JSON.parse(await req.text()); } catch (e) { return noStore({ error: "bad-json" }, 400); }
  if (body.k && +body.k !== k) return noStore({ error: "match-changed" }, 409);
  const path = url.pathname.replace("/game", "");
  if (!["/predict", "/vote", "/lineup"].includes(path)) return noStore({ error: "not-found" }, 404);
  if ((path === "/predict" || path === "/lineup") && phase !== "predict") return noStore({ error: "closed", phase }, 403);
  if (path === "/vote" && phase !== "vote") return noStore({ error: phase === "closed" ? "closed" : "not-open", phase }, 403);
  const r = await stub.fetch(`https://g${path}`, { method: "POST", body: JSON.stringify({ ...body, ip: await ipHash(req) }) });
  return noStore(await r.json(), r.status);
}

const emptyAgg = () => ({ n: 0, w: 0, d: 0, l: 0, sc: {}, st: {} });
const outcomeKey = (h, o) => (h > o ? "w" : h < o ? "l" : "d");
const inc = (obj, key, by) => { obj[key] = (obj[key] || 0) + by; if (obj[key] <= 0) delete obj[key]; };
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const top = (obj, n) => Object.entries(obj || {}).sort((x, y) => y[1] - x[1]).slice(0, n);

/* ============ التخزين ============
   كل الحالة المتغيّرة (النتائج المباشرة، مباريات اليوم، الترتيب، العدّاد) تنحفظ في Durable Object
   بدل KV: حد KV المجاني 1000 كتابة باليوم كان يخلص العصر ويوقف كل التحديث المباشر لين الساعة 3 الفجر.
   SQLite Durable Object حدّه المجاني 100,000 كتابة باليوم. */
function store(env) {
  // stub جديد لكل طلب: Cloudflare ما يسمح نعيد استخدام كائن I/O بين طلبات مختلفة
  const call = (method, key, q = "", body) => env.STORE.get(env.STORE.idFromName("main")).fetch(`https://store/?k=${encodeURIComponent(key)}${q}`, { method, body });
  return {
    async get(key) { const r = await call("GET", key); if (r.status === 404) return null; return r.json(); },
    async put(key, value, opts) {
      const r = await call("PUT", key, opts?.expirationTtl ? `&ttl=${opts.expirationTtl}` : "", typeof value === "string" ? value : JSON.stringify(value));
      if (!r.ok) throw new Error("store put " + key + ": HTTP " + r.status);
    },
    async delete(key) { await call("DELETE", key); }
  };
}
export class Store {
  constructor(ctx) { this.s = ctx.storage; }
  async fetch(req) {
    const url = new URL(req.url), key = url.searchParams.get("k");
    if (!key) return new Response("missing key", { status: 400 });
    if (req.method === "GET") {
      const v = await this.s.get(key);
      if (!v || (v.exp && v.exp < Date.now())) return new Response("null", { status: 404 });
      return new Response(v.v, { headers: { "content-type": "application/json" } });
    }
    if (req.method === "PUT") {
      const ttl = +url.searchParams.get("ttl") || 0;
      await this.s.put(key, { v: await req.text(), exp: ttl ? Date.now() + ttl * 1000 : 0 });
      return new Response("ok");
    }
    if (req.method === "DELETE") { await this.s.delete(key); return new Response("ok"); }
    return new Response("method", { status: 405 });
  }
}

export class Game {
  constructor(ctx) { this.s = ctx.storage; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/state") {
      const d = url.searchParams.get("d");
      const [agg, vagg, lagg, mp, mv, ml] = await Promise.all([this.s.get("agg"), this.s.get("vagg"), this.s.get("lagg"),
        d ? this.s.get("p:" + d) : null, d ? this.s.get("v:" + d) : null, d ? this.s.get("l:" + d) : null]);
      const a = agg || emptyAgg(), v = vagg || { n: 0, p: {} };
      return Response.json({ agg: { n: a.n, w: a.w, d: a.d, l: a.l }, topScores: top(a.sc, 5), topScorers: top(a.st, 6), exact: a.sc,
        votes: { n: v.n, top: top(v.p, 8) }, crowd: crowdXI(lagg), mine: { pred: mp || null, vote: mv ?? null, lineup: ml || null } });
    }
    if (url.pathname === "/all") {
      const all = await this.s.list({ prefix: "p:" });
      return Response.json([...all].map(([key, p]) => ({ d: key.slice(2), h: p.h, o: p.o, s: p.s })));
    }
    const b = await req.json();
    const d = String(b.d || "").slice(0, 40);
    if (d.length < 8) return Response.json({ error: "device" }, { status: 400 });
    const ipk = "ip:" + b.ip, ipn = (await this.s.get(ipk)) || 0;
    if (ipn >= 60) return Response.json({ error: "limit" }, { status: 429 });

    if (url.pathname === "/predict") {
      const h = +b.h, o = +b.o, st = +b.s || 0;
      if (!int(h, 0, 15) || !int(o, 0, 15) || !int(st, -1, 99)) return Response.json({ error: "values" }, { status: 400 });
      const agg = (await this.s.get("agg")) || emptyAgg();
      const old = await this.s.get("p:" + d);
      if (old) { agg.n--; agg[outcomeKey(old.h, old.o)]--; inc(agg.sc, `${old.h}-${old.o}`, -1); if (old.s > 0) inc(agg.st, old.s, -1); }
      const p = { h, o, s: st, t: Date.now() };
      agg.n++; agg[outcomeKey(h, o)]++; inc(agg.sc, `${h}-${o}`, 1); if (st > 0) inc(agg.st, st, 1);
      await this.s.put({ agg, ["p:" + d]: p, [ipk]: ipn + 1 });
      return Response.json({ ok: true, pred: p });
    }
    if (url.pathname === "/vote") {
      const pl = +b.p;
      if (!int(pl, 1, 99)) return Response.json({ error: "values" }, { status: 400 });
      const v = (await this.s.get("vagg")) || { n: 0, p: {} };
      const old = await this.s.get("v:" + d);
      if (old) { v.n--; inc(v.p, old, -1); }
      v.n++; inc(v.p, pl, 1);
      await this.s.put({ vagg: v, ["v:" + d]: pl, [ipk]: ipn + 1 });
      return Response.json({ ok: true, vote: pl });
    }
    if (url.pathname === "/lineup") {
      const f = String(b.form || ""), xi = Array.isArray(b.xi) ? b.xi.map(Number) : [];
      if (!FORMS[f] || xi.length !== 11 || new Set(xi).size !== 11 || !xi.every((x) => int(x, 1, 99))) return Response.json({ error: "values" }, { status: 400 });
      const L = (await this.s.get("lagg")) || { n: 0, forms: {}, pick: {} };
      const old = await this.s.get("l:" + d);
      const apply = (lu, by) => { inc(L.forms, lu.form, by); lu.xi.forEach((id, i) => inc(L.pick, `${lu.form}|${i}|${id}`, by)); };
      if (old) { L.n--; apply(old, -1); }
      const lu = { form: f, xi, t: Date.now() };
      L.n++; apply(lu, 1);
      await this.s.put({ lagg: L, ["l:" + d]: lu, [ipk]: ipn + 1 });
      return Response.json({ ok: true, lineup: lu });
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }
}
/* التشكيلة الأكثر اختياراً: الخطة الأشهر، وكل مركز فيها ياخذ أكثر لاعب انحط فيه (بدون تكرار لاعب) */
function crowdXI(L) {
  if (!L || !L.n) return { n: 0 };
  const [form, fn] = top(L.forms, 1)[0] || [];
  if (!form || !FORMS[form]) return { n: 0 };
  const cand = Object.entries(L.pick).filter(([k]) => k.startsWith(form + "|")).map(([k, n]) => { const [, i, id] = k.split("|"); return [+i, +id, n]; })
    .sort((a, b) => b[2] - a[2]);
  const xi = [...FORMS[form]].map((g) => ({ id: 0, g, pct: 0 })), used = new Set();
  for (const [i, id, n] of cand) if (!xi[i].id && !used.has(id)) { xi[i] = { id, g: FORMS[form][i], pct: Math.round((n / fn) * 100) }; used.add(id); }
  return { n: L.n, form, formN: fn, formPct: Math.round((fn / L.n) * 100), xi, forms: top(L.forms, 5).map(([f, n]) => [f, Math.round((n / L.n) * 100)]) };
}

/* ============ دوري التوقعات ============ */
async function league(req, env, url) {
  const lg = env.LEAGUE.get(env.LEAGUE.idFromName("league"));
  if (req.method === "GET") return noStore(await (await lg.fetch(`https://l/board?d=${encodeURIComponent(url.searchParams.get("d") || "")}`)).json());
  if (url.pathname === "/league/nick" && req.method === "POST") {
    let body = {}; try { body = JSON.parse(await req.text()); } catch (e) {}
    const r = await lg.fetch("https://l/nick", { method: "POST", body: JSON.stringify({ d: body.d, nick: body.nick }) });
    return noStore(await r.json(), r.status);
  }
  return noStore({ error: "not-found" }, 404);
}
const BAD = /(كس|زب|شرموط|قحب|منيوك|نيك|fuck|shit|sex)/i;
const newUser = () => ({ pts: 0, played: 0, exact: 0, out: 0, sc: 0 });

export class League {
  constructor(ctx) { this.s = ctx.storage; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/settled") return Response.json({ settled: !!(await this.s.get("settled:" + url.searchParams.get("k"))) });
    if (url.pathname === "/board") {
      const d = url.searchParams.get("d");
      const board = (await this.s.get("board")) || [];
      const me = d ? await this.s.get("u:" + d) : null;
      const rank = me?.nick ? (board.findIndex((x) => x.nick === me.nick) + 1 || null) : null;
      return Response.json({ top: board.slice(0, 50), players: board.length, matches: (await this.s.get("matches")) || 0, me: me ? { ...me, rank } : null });
    }
    const b = await req.json();
    if (url.pathname === "/nick") {
      const d = String(b.d || "").slice(0, 40);
      const nick = String(b.nick || "").trim().replace(/\s+/g, " ");
      if (d.length < 8) return Response.json({ error: "device" }, { status: 400 });
      if (nick.length < 2 || nick.length > 18 || !/^[\p{L}\p{N} _.\-]+$/u.test(nick) || BAD.test(nick)) return Response.json({ error: "nick-invalid" }, { status: 400 });
      const key = "nick:" + nick.toLowerCase();
      const owner = await this.s.get(key);
      if (owner && owner !== d) return Response.json({ error: "nick-taken" }, { status: 409 });
      const u = (await this.s.get("u:" + d)) || newUser();
      if (u.nick && u.nick.toLowerCase() !== nick.toLowerCase()) await this.s.delete("nick:" + u.nick.toLowerCase());
      u.nick = nick;
      await this.s.put({ ["u:" + d]: u, [key]: d });
      await this.rebuild();
      return Response.json({ ok: true, me: u });
    }
    if (url.pathname === "/settle") {
      if (await this.s.get("settled:" + b.k)) return Response.json({ ok: true, already: true });
      const out = Math.sign(b.hilal - b.opp);
      let writes = {};
      for (const p of b.preds || []) {
        const u = (await this.s.get("u:" + p.d)) || newUser();
        let pts = 0;
        if (p.h === b.hilal && p.o === b.opp) { pts += 3; u.exact++; }
        else if (Math.sign(p.h - p.o) === out) { pts += 1; u.out++; }
        if ((p.s > 0 && p.s === b.first) || (p.s === -1 && b.hilal === 0)) { pts += 1; u.sc++; }
        u.pts += pts; u.played++; u.last = { k: b.k, pts };
        writes["u:" + p.d] = u;
        if (Object.keys(writes).length >= 100) { await this.s.put(writes); writes = {}; }
      }
      writes["settled:" + b.k] = { at: Date.now(), hilal: b.hilal, opp: b.opp, first: b.first, n: (b.preds || []).length };
      writes.matches = ((await this.s.get("matches")) || 0) + 1;
      await this.s.put(writes);
      await this.rebuild();
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  async rebuild() {
    const all = await this.s.list({ prefix: "u:" });
    const board = [...all.values()].filter((u) => u.nick && u.played > 0)
      .sort((a, b) => b.pts - a.pts || b.exact - a.exact || b.played - a.played)
      .map((u) => ({ nick: u.nick, pts: u.pts, played: u.played, exact: u.exact }));
    await this.s.put("board", board);
  }
}

/* ============ تنبيهات الجوال (Web Push) ============ */
// notify: الوضع الافتراضي "all" للتوافق مع الاختبار؛ "hilal" لمشتركي الهلال؛ "fx:<id>" لمشتركي مباراة روشن معيّنة
async function notify(env, key, title, body, path, target = "hilal") {
  const p = env.PUSH.get(env.PUSH.idFromName("push"));
  await p.fetch("https://p/notify", { method: "POST", body: JSON.stringify({ key, title, body, url: `${env.SITE}/${path || ""}`, target }) });
}
async function pushRoute(req, env, url) {
  const p = env.PUSH.get(env.PUSH.idFromName("push"));
  if (url.pathname === "/push/key") return json(await (await p.fetch("https://p/key")).json(), 3600);
  if (req.method !== "POST") return noStore({ error: "method" }, 405);
  if (["/push/sub", "/push/unsub", "/push/match", "/push/prefs", "/push/mine", "/push/off"].includes(url.pathname)) {
    const r = await p.fetch("https://p" + url.pathname.replace("/push", ""), { method: "POST", body: await req.text() });
    return noStore(await r.json(), r.status);
  }
  if (url.pathname === "/push/test") {
    if (!(await isAdmin(req, env))) return noStore({ error: "auth" }, 401);
    const b = JSON.parse((await req.text()) || "{}");
    await notify(env, "test:" + Date.now(), b.title || "منبر الهلال 💙", b.body || "التنبيهات شغالة ✅", b.path || "", "all");
    return noStore({ ok: true });
  }
  return noStore({ error: "not-found" }, 404);
}
const te = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const concat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

export class Push {
  constructor(ctx) { this.s = ctx.storage; }
  async vapid() {
    let v = await this.s.get("vapid");
    if (!v) {
      const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      v = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
      await this.s.put("vapid", v);
    }
    return v;
  }
  // تحويل subscription إلى id ثابت (hash للـendpoint)
  async subId(sub) { return b64u(await crypto.subtle.digest("SHA-256", te.encode(sub.endpoint))).slice(0, 22); }
  async getRec(id) { return (await this.s.get("s:" + id)) || null; }
  // ملف المباريات اللي عليها مشتركين — ينضف تلقائياً من المباريات اللي عدا عليها 24 ساعة
  async getActive(gc = false) {
    const a = (await this.s.get("fx-active")) || {};
    if (!gc) return a;
    const cutoff = Date.now() - 24 * 3600e3;
    let changed = false;
    for (const [id, m] of Object.entries(a)) if (!m || !m.kickoff || m.kickoff < cutoff || (m.n || 0) <= 0) { delete a[id]; changed = true; }
    if (changed) await this.s.put("fx-active", a);
    return a;
  }
  async bumpActive(id, meta, delta) {
    const a = (await this.s.get("fx-active")) || {};
    const cur = a[id] || { kickoff: meta?.kickoff, home: meta?.home, away: meta?.away, league: meta?.league, n: 0 };
    cur.n = Math.max(0, (cur.n || 0) + delta);
    if (meta?.kickoff) cur.kickoff = meta.kickoff;
    if (meta?.home) cur.home = meta.home;
    if (meta?.away) cur.away = meta.away;
    if (meta?.league) cur.league = meta.league;
    if (cur.n <= 0 && (!cur.kickoff || cur.kickoff < Date.now() - 24 * 3600e3)) delete a[id]; else a[id] = cur;
    await this.s.put("fx-active", a);
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/key") return Response.json({ key: (await this.vapid()).pub });
    if (url.pathname === "/active-fx") return Response.json(await this.getActive(true));
    const b = await req.json();
    const sub = b.sub || b;
    const needSub = !["/notify"].includes(url.pathname);
    if (needSub) {
      if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint)) return Response.json({ error: "bad-sub" }, { status: 400 });
    }
    const id = needSub ? await this.subId(sub) : null;

    if (url.pathname === "/sub") {
      if (!sub.keys?.p256dh || !sub.keys?.auth) return Response.json({ error: "bad-sub" }, { status: 400 });
      const prev = await this.getRec(id);
      const rec = {
        endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, t: Date.now(),
        hilal: typeof b.hilal === "boolean" ? b.hilal : (prev?.hilal !== false),
        fx: Array.isArray(prev?.fx) ? prev.fx : []
      };
      await this.s.put("s:" + id, rec);
      return Response.json({ ok: true, hilal: rec.hilal, fx: rec.fx });
    }
    if (url.pathname === "/unsub") {
      const rec = await this.getRec(id);
      if (rec?.fx?.length) for (const fid of rec.fx) await this.bumpActive(String(fid), null, -1);
      await this.s.delete("s:" + id);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/prefs") {
      const rec = await this.getRec(id);
      if (!rec) return Response.json({ error: "not-subscribed" }, { status: 404 });
      if (typeof b.hilal === "boolean") rec.hilal = b.hilal;
      rec.t = Date.now();
      await this.s.put("s:" + id, rec);
      return Response.json({ ok: true, hilal: rec.hilal, fx: rec.fx });
    }
    if (url.pathname === "/mine") {
      const rec = await this.getRec(id);
      if (!rec) return Response.json({ hilal: false, fx: [], details: [], subscribed: false });
      // صفّي المباريات المنتهية من قائمة المستخدم
      const active = await this.getActive();
      const fx = (rec.fx || []).filter((fid) => active[String(fid)]);
      if (fx.length !== (rec.fx || []).length) { rec.fx = fx; await this.s.put("s:" + id, rec); }
      const details = fx.map((fid) => ({ id: fid, ...(active[String(fid)] || {}) }));
      return Response.json({ hilal: rec.hilal !== false, fx, details, subscribed: true });
    }
    if (url.pathname === "/match") {
      const rec = await this.getRec(id);
      if (!rec) return Response.json({ error: "not-subscribed" }, { status: 404 });
      const fx = b.fx || {};
      const fid = String(fx.id || "");
      if (!fid) return Response.json({ error: "fx-id" }, { status: 400 });
      const list = Array.isArray(rec.fx) ? rec.fx.map(String) : [];
      const was = list.includes(fid);
      if (b.on && !was) {
        list.push(fid);
        await this.bumpActive(fid, { kickoff: fx.kickoff, home: fx.home, away: fx.away, league: fx.league }, +1);
      } else if (!b.on && was) {
        list.splice(list.indexOf(fid), 1);
        await this.bumpActive(fid, null, -1);
      }
      rec.fx = list;
      rec.t = Date.now();
      await this.s.put("s:" + id, rec);
      return Response.json({ ok: true, fx: list, on: !!b.on });
    }
    if (url.pathname === "/off") {
      const rec = await this.getRec(id);
      if (!rec) return Response.json({ ok: true });
      if (rec.fx?.length) for (const fid of rec.fx) await this.bumpActive(String(fid), null, -1);
      rec.hilal = false; rec.fx = []; rec.t = Date.now();
      await this.s.put("s:" + id, rec);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/notify") {
      if (await this.s.get("sent:" + b.key)) return Response.json({ ok: true, dup: true });
      const target = b.target || "all";
      const all = [...(await this.s.list({ prefix: "s:" }))];   // [[key, rec], ...]
      let subs = [];
      if (target === "all") subs = all.map(([k]) => k);
      else if (target === "hilal") subs = all.filter(([, r]) => r?.hilal !== false).map(([k]) => k);
      else if (target.startsWith("fx:")) {
        const fid = target.slice(3);
        subs = all.filter(([, r]) => Array.isArray(r?.fx) && r.fx.map(String).includes(fid)).map(([k]) => k);
      }
      const jobs = (await this.s.get("jobs")) || [];
      if (subs.length) jobs.push({ payload: { title: b.title, body: b.body, url: b.url }, queue: subs });
      await this.s.put({ ["sent:" + b.key]: Date.now(), jobs });
      if (subs.length) await this.s.setAlarm(Date.now() + 100);
      return Response.json({ ok: true, queued: subs.length });
    }
    return Response.json({ error: "not-found" }, { status: 404 });
  }
  async alarm() {
    const jobs = (await this.s.get("jobs")) || [];
    const job = jobs[0];
    if (!job) return;
    const batch = job.queue.splice(0, 40);   // حد الطلبات لكل تشغيلة بالخطة المجانية
    const v = await this.vapid();
    const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const body = te.encode(JSON.stringify(job.payload));
    await Promise.all(batch.map(async (sk) => {
      const sub = await this.s.get(sk); if (!sub) return;
      try {
        const res = await sendPush(sub, body, key, v.pub);
        if (res.status === 404 || res.status === 410) await this.s.delete(sk);
      } catch (e) {}
    }));
    if (!job.queue.length) jobs.shift();
    await this.s.put("jobs", jobs);
    if (jobs.length) await this.s.setAlarm(Date.now() + 1000);
  }
}
async function sendPush(sub, payload, signKey, pubB64) {
  // تشفير RFC 8291 (aes128gcm)
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(payload, new Uint8Array([2]))));
  const header = concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub);
  // توقيع VAPID
  const aud = new URL(sub.endpoint).origin;
  const h = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const c = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://mnbralhilal.net" })));
  const sig = b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signKey, te.encode(`${h}.${c}`)));
  return fetch(sub.endpoint, { method: "POST", body: concat(header, ct), headers: {
    authorization: `vapid t=${h}.${c}.${sig}, k=${pubB64}`, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high" } });
}

/* ============ لوحة التحكم (ترفع الملفات لـ GitHub بكومت واحد) ============ */
async function isAdmin(req, env) {
  const pw = req.headers.get("x-admin") || "";
  if (!pw || !env.ADMIN_HASH) return false;
  const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(pw)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  return h === env.ADMIN_HASH;
}
const ALLOWED = /^(data\/(designs|youth|ads|manual-news|league|squad|videos|social|founding|occasions)\.json|assets\/(designs|ads)\/[a-z0-9._-]+\.(jpg|jpeg|png|webp))$/;
async function gh(env, path, init = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, { ...init, headers: {
    authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "mnbr-admin", "content-type": "application/json" } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${body.message || ""}`);
  return body;
}
async function admin(req, env, url) {
  if (!(await isAdmin(req, env))) return noStore({ error: "auth" }, 401);
  if (url.pathname === "/admin/check") return noStore({ ok: true, github: !!env.GH_TOKEN });
  if (!env.GH_TOKEN) return noStore({ error: "no-github-token" }, 503);
  if (url.pathname === "/admin/file") {
    const path = url.searchParams.get("path") || "";
    if (!ALLOWED.test(path) || !path.endsWith(".json")) return noStore({ error: "path" }, 400);
    const f = await gh(env, `/contents/${path}?ref=main`);
    const bytes = Uint8Array.from(atob(f.content.replace(/\n/g, "")), (c) => c.charCodeAt(0));
    return noStore({ path, sha: f.sha, content: JSON.parse(new TextDecoder().decode(bytes)) });
  }
  if (url.pathname === "/admin/commit" && req.method === "POST") {
    const b = JSON.parse(await req.text());
    const files = b.files || [];
    if (!files.length || files.length > 10) return noStore({ error: "files" }, 400);
    for (const f of files) if (!ALLOWED.test(f.path)) return noStore({ error: "path", path: f.path }, 400);
    const ref = await gh(env, "/git/ref/heads/main");
    const base = await gh(env, `/git/commits/${ref.object.sha}`);
    const tree = [];
    for (const f of files) {
      const blob = await gh(env, "/git/blobs", { method: "POST", body: JSON.stringify(f.json !== undefined
        ? { content: JSON.stringify(f.json, null, 2) + "\n", encoding: "utf-8" } : { content: f.base64, encoding: "base64" }) });
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const t = await gh(env, "/git/trees", { method: "POST", body: JSON.stringify({ base_tree: base.tree.sha, tree }) });
    const c = await gh(env, "/git/commits", { method: "POST", body: JSON.stringify({
      message: String(b.message || "تحديث من لوحة التحكم").slice(0, 200), tree: t.sha, parents: [ref.object.sha],
      author: { name: "لوحة تحكم منبر", email: "admin@mnbralhilal.local" } }) });
    await gh(env, "/git/refs/heads/main", { method: "PATCH", body: JSON.stringify({ sha: c.sha }) });
    return noStore({ ok: true, commit: c.sha.slice(0, 7) });
  }
  return noStore({ error: "not-found" }, 404);
}
