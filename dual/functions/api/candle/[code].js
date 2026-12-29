// 종목 일봉: GET /api/candle/005930?count=250 → { code, rows: [[yyyymmdd, 시가, 고가, 저가, 종가, 거래량], …] } (오래된 순)
//  · 네이버 증권 차트(fchart) 일봉을 엣지에서 10분 캐시 — 방문자가 많아도 네이버에는 캐시 시간당 한 번만 요청
const HDR = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
  Referer: "https://finance.naver.com/",
};

export async function onRequestGet({ params, request }) {
  const code = String(params.code || "").toUpperCase();
  const url = new URL(request.url);
  const count = Math.min(500, Math.max(30, parseInt(url.searchParams.get("count") || "250", 10) || 250));
  if (!/^[0-9A-Z]{6}$/.test(code)) return json({ error: "종목 코드가 올바르지 않아요" }, 400, 60);

  const cache = caches.default;
  const key = new Request(`${url.origin}/api/candle/${code}?count=${count}`, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;

  try {
    const r = await fetch(`https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=day&count=${count}&requestType=0`,
      { headers: HDR, cf: { cacheTtl: 0 } });
    if (!r.ok) throw new Error(`naver ${r.status}`);
    const xml = await r.text();
    const rows = [...xml.matchAll(/data="([^"]+)"/g)].map((m) => m[1].split("|"))
      .filter((a) => a.length >= 6 && /^\d{8}$/.test(a[0]))
      .map((a) => [a[0], +a[1], +a[2], +a[3], +a[4], +a[5]])
      .filter((a) => a[4] > 0);
    if (!rows.length) throw new Error("일봉 데이터가 없어요");
    const res = json({ code, rows }, 200, 600);
    await cache.put(key, res.clone());
    return res;
  } catch (e) {
    return json({ error: String(e.message || e) }, 502, 30);
  }
}

function json(obj, status, ttl) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${ttl}` },
  });
}
