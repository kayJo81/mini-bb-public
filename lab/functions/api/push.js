// 미니 블벅 랩 · 폰 푸시 알림 등록 (Cloudflare Pages Function + KV)
//   GET    /api/push            → { key }                  (웹푸시 공개 키)
//   GET    /api/push?h=<해시>   → { on, key, rules }        (이 기기 구독과 알림 조건)
//   POST   /api/push  {sub, rules}                          (구독 등록 + 알림 조건 통째로 저장)
//   POST   /api/push?action=test  {h}                       (테스트 푸시 1건, 1분에 한 번)
//   DELETE /api/push?h=<해시>                               (구독 삭제)
// 해시 = 구독 주소(endpoint)의 SHA-256. 구독 주소를 아는 기기만 자기 항목을 읽고 고칠 수 있다.
// 조건 확인·발송은 scheduler/index.js(Worker, 1분마다)가 같은 KV 를 보고 한다.
import { loadVapid, sendPush } from "./_webpush.js";

const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
const HOST = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const TYPES = ["pu", "pd", "cu", "cd"];
const MAX_SUBS = 100;
const MAX_RULES = 20;

async function sha(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function cleanSub(s) {
  try {
    const u = new URL(s.endpoint);
    if (u.protocol !== "https:" || !HOST.test(u.hostname)) return null;
    const p = String(s.keys.p256dh), a = String(s.keys.auth);
    if (p.length < 80 || p.length > 100 || a.length < 16 || a.length > 32) return null;
    return { endpoint: s.endpoint, keys: { p256dh: p, auth: a } };
  } catch {
    return null;
  }
}
function cleanRules(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const r of arr.slice(0, MAX_RULES)) {
    const v = Number(r && r.v);
    const n = String((r && r.n) || "").toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(n) || !TYPES.includes(r.t) || !Number.isFinite(v)) continue;
    out.push({ id: String(r.id || "").slice(0, 12) || crypto.randomUUID().slice(0, 8), n, t: r.t, v, done: Number(r.done) > 0 ? Number(r.done) : 0, at: Number.isFinite(Number(r.at)) ? Number(r.at) : null });
  }
  return out;
}
async function setActive(kv, h, active) {
  let a = [];
  try { a = JSON.parse((await kv.get("push-active")) || "[]"); } catch {}
  const has = a.includes(h);
  if (active && !has) a.push(h);
  if (!active && has) a = a.filter((x) => x !== h);
  if (active !== has) await kv.put("push-active", JSON.stringify(a));
}

export async function onRequestGet({ request, env }) {
  if (!env.EVENTS) return json({ error: "저장소(KV)가 연결되지 않았어요" }, 503);
  const vapid = await loadVapid(env.EVENTS);
  const q = new URL(request.url).searchParams;
  if (q.get("diag")) {
    let d = null, a = [];
    try { d = JSON.parse((await env.EVENTS.get("push-diag")) || "null"); a = JSON.parse((await env.EVENTS.get("push-active")) || "[]"); } catch {}
    return json({ diag: d, activeCount: a.length });
  }
  const h = q.get("h");
  if (!h) return json({ key: vapid.pub });
  if (!/^[0-9a-f]{64}$/.test(h)) return json({ error: "잘못된 요청" }, 400);
  let rec = null;
  try { rec = JSON.parse((await env.EVENTS.get("push:" + h)) || "null"); } catch {}
  return json(rec ? { on: true, key: vapid.pub, rules: rec.rules || [] } : { on: false, key: vapid.pub, rules: [] });
}

export async function onRequestPost({ request, env }) {
  if (!env.EVENTS) return json({ error: "저장소(KV)가 연결되지 않았어요" }, 503);
  const url = new URL(request.url);
  let b;
  try { b = await request.json(); } catch { return json({ error: "잘못된 요청" }, 400); }
  if (url.searchParams.get("action") === "test") {
    const h = String(b.h || "");
    if (!/^[0-9a-f]{64}$/.test(h)) return json({ error: "잘못된 요청" }, 400);
    let rec = null;
    try { rec = JSON.parse((await env.EVENTS.get("push:" + h)) || "null"); } catch {}
    if (!rec) return json({ error: "등록된 기기가 아니에요" }, 404);
    if (Date.now() - (rec.lastTest || 0) < 60000) return json({ error: "테스트는 1분에 한 번만 보낼 수 있어요" }, 429);
    rec.lastTest = Date.now();
    await env.EVENTS.put("push:" + h, JSON.stringify(rec));
    const r = await sendPush(rec.sub, { title: "📱 미니 블벅 시장 모니터", body: "폰 푸시가 켜졌어요. 알림 조건에 닿으면 이렇게 알려드려요.", url: "/monitor", tag: "test" }, await loadVapid(env.EVENTS));
    return json({ ok: r.status >= 200 && r.status < 300, status: r.status });
  }
  const sub = cleanSub(b.sub || {});
  if (!sub) return json({ error: "구독 정보가 올바르지 않아요" }, 400);
  const h = await sha(sub.endpoint);
  const key = "push:" + h;
  const old = await env.EVENTS.get(key);
  if (!old) {
    const l = await env.EVENTS.list({ prefix: "push:", limit: MAX_SUBS + 1 });
    if (l.keys.length >= MAX_SUBS) return json({ error: "등록 가능한 기기 수가 가득 찼어요" }, 429);
  }
  let prev = {};
  try { prev = JSON.parse(old || "{}"); } catch {}
  const rules = cleanRules(b.rules);
  await env.EVENTS.put(key, JSON.stringify({ sub, rules, created: prev.created || Date.now(), lastTest: prev.lastTest || 0 }));
  await setActive(env.EVENTS, h, rules.some((r) => !r.done));
  return json({ ok: true, h, rules });
}

export async function onRequestDelete({ request, env }) {
  if (!env.EVENTS) return json({ error: "저장소(KV)가 연결되지 않았어요" }, 503);
  const h = new URL(request.url).searchParams.get("h") || "";
  if (!/^[0-9a-f]{64}$/.test(h)) return json({ error: "잘못된 요청" }, 400);
  await env.EVENTS.delete("push:" + h);
  await setActive(env.EVENTS, h, false);
  return json({ ok: true });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,DELETE,OPTIONS", "access-control-allow-headers": "content-type" } });
}
