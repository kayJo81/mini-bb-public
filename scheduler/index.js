// 미니 블벅터 스케줄러 (Cloudflare Worker Cron)
// GitHub 예약 실행이 불안정해서, Cloudflare 가 15분마다 briefing 워크플로를 직접 실행시킨다.
// 필요한 Worker 비밀값: GH_TOKEN (Actions: Read and write 권한의 GitHub 토큰)
const REPO = "kayJo81/mini-bb-public";
const WORKFLOW = "briefing.yml";

// 일일 PDF 메일: 미국 장 마감 30분 뒤 — 서머타임(EDT) 20:30 UTC = 05:30 KST, 겨울(EST) 21:30 UTC = 06:30 KST
// (종가 PDF가 들어가서 장 마감 뒤여야 함). 두 시각 중 맞지 않는 쪽은 평소 수집으로 실행
const REPORT_CRON = "30 20,21 * * *";   // 20:30 UTC(서머타임) / 21:30 UTC(겨울) — 맞는 쪽만 메일, 다른 쪽은 평소 수집
// 크론의 요일 이름(MON-FRI·SUN)은 실행되지 않는 일이 있어(10/13~16 랩 미실행) 매일 실행시키고 요일은 코드에서 확인
const LAB_CRON = "0 22 * * *";          // UTC 일~금 22:00 = KST 월~토 07:00: 미니 블벅 랩 갱신 (화~토는 미국 장 마감 뒤, 월은 주말 뉴스·새 주 일정 반영한 아침 프리필)
const WEEKLY_CRON = "0 11 * * *";
const PUSH_CRON = "* * * * *";         // 매분: 시장 모니터 폰 푸시 알림 조건 확인 (아래 pushCheck) — 등록된 알림이 없으면 KV 한 번 읽고 끝       // UTC 일요일 11:00 = KST 일요일 20:00: 주간 전략

import { loadVapid, sendPush, ruleHit, fmtVal, ATY } from "../lab/functions/api/_webpush.js";

// 시장 모니터 폰 푸시: KV(EVENTS) 의 push-active 에 감시할 기기가 있을 때만 하이퍼리퀴드 시세를 한 번 읽어 조건을 확인한다
// 점검용 기록(push-diag): 오류·발송 때와 10분에 한 번만 써서 KV 쓰기 한도를 아낀다 — GET /api/push?diag=1 로 읽음
async function diag(kv, o, force) {
  if (!force && new Date().getUTCMinutes() % 10 !== 0) return;
  try { await kv.put("push-diag", JSON.stringify({ t: new Date().toISOString(), ...o })); } catch {}
}

async function pushCheck(env) {
  const kv = env.EVENTS;
  if (!kv) return;
  let act = [];
  try { act = JSON.parse((await kv.get("push-active")) || "[]"); } catch {}
  if (!act.length) { await diag(kv, { active: 0 }, false); return; }
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }) });
  if (!r.ok) { console.log("hl failed " + r.status); await diag(kv, { active: act.length, hl: r.status }, true); return; }
  const [meta, ctx] = await r.json();
  const by = {};
  meta.universe.forEach((u, i) => { by[u.name.replace("xyz:", "")] = ctx[i]; });
  const vapid = await loadVapid(kv);
  const still = [];
  for (const h of act) {
    let rec = null;
    try { rec = JSON.parse((await kv.get("push:" + h)) || "null"); } catch {}
    if (!rec) continue;
    let changed = false, gone = false;
    for (const rule of rec.rules) {
      if (rule.done) continue;
      const c = by[rule.n];
      if (!c || !(+c.markPx > 0)) continue;
      const { ok, val } = ruleHit(rule, c);
      if (!ok) continue;
      let st = 0;
      try {
        st = (await sendPush(rec.sub, { title: `🔔 ${rule.n} 알림`, body: `${ATY[rule.t]} ${rule.v} 조건에 닿았어요 (지금 ${fmtVal(rule, val)}) · 선물 가격, 공식 시세 아님`, url: "/monitor", tag: "r" + rule.id }, vapid)).status;
      } catch (e) { console.log("push error " + e); }
      await diag(kv, { active: act.length, push: st, rule: rule.n + " " + rule.t }, true);
      if (st >= 200 && st < 300) { rule.done = Date.now(); rule.at = val; changed = true; }
      else if (st === 404 || st === 410) { gone = true; break; }
      else console.log("push status " + st);
    }
    if (gone) { await kv.delete("push:" + h); continue; }
    if (changed) await kv.put("push:" + h, JSON.stringify(rec));
    if (rec.rules.some((x) => !x.done)) still.push(h);
  }
  if (still.length !== act.length) await kv.put("push-active", JSON.stringify(still));
  else await diag(kv, { active: act.length, hl: 200 }, false);
}

async function dispatch(env, report, workflow = WORKFLOW, inputs = null) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "mini-bbterminal-scheduler",
    },
    body: JSON.stringify(inputs ? { ref: "main", inputs } : report ? { ref: "main", inputs: { report: "true" } } : { ref: "main" }),
  });
  if (!r.ok) console.log(`dispatch failed: ${r.status} ${await r.text()}`);
  return r.status;
}

export default {
  async scheduled(event, env, ctx) {
    const now = new Date(event.scheduledTime || Date.now());
    if (event.cron === PUSH_CRON) { ctx.waitUntil(pushCheck(env)); return; }
    const dow = now.getUTCDay();             // 0=일 … 6=토 (UTC)
    if (event.cron === WEEKLY_CRON) {
      if (dow === 0) ctx.waitUntil(dispatch(env, false, "weekly.yml", {}));
      return;
    }
    if (event.cron === LAB_CRON) {
      if (dow <= 5) ctx.waitUntil(dispatch(env, false, "lab.yml", { days: "4" }));
      return;
    }
    const edt = /EDT/.test(now.toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" }));
    const h = now.getUTCHours();
    const report = event.cron === REPORT_CRON && ((h === 20 && edt) || (h === 21 && !edt));
    ctx.waitUntil(dispatch(env, report));
    // TrendForce 보도자료·메모리 가격(trendforce.yml): 30분마다 — 15분 틱 중 :07·:37 에만 (REPORT_CRON 한 줄 실행은 제외)
    if (event.cron !== REPORT_CRON && now.getUTCMinutes() % 30 === 7) ctx.waitUntil(dispatch(env, false, "trendforce.yml", {}));
    // 미국 개장전 이슈체크(premarket.yml): 메일(21:30 KST 이후 도착)을 21:52·22:37·23:07 KST 에 확인해 올림 — 같은 날짜가 올라가 있으면 아무것도 안 바꿈
    const mm = now.getUTCMinutes();
    // 쌍끌이 수급(krx-dual.yml): 월~금 18:07 KST(= 09:07 UTC) — KRX 투자자별 확정치 이후
    if (event.cron !== REPORT_CRON && h === 9 && mm === 7 && dow >= 1 && dow <= 5) ctx.waitUntil(dispatch(env, false, "krx-dual.yml", {}));
    if (event.cron !== REPORT_CRON && ((h === 12 && mm === 52) || (h === 13 && mm === 37) || (h === 14 && mm === 7))) ctx.waitUntil(dispatch(env, false, "premarket.yml", {}));
  },
};
