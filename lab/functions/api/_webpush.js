// 웹푸시 보내기 (RFC 8291 aes128gcm 암호화 + RFC 8292 VAPID) — 외부 라이브러리 없이 WebCrypto 만 사용
// 쓰는 곳: lab/functions/api/push.js (Pages Function), scheduler/index.js (Worker 크론) — 둘이 같은 KV(EVENTS)를 본다
const enc = new TextEncoder();
export const b64u = (u8) => {
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export const unb64u = (s) => {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
};
const cat = (...a) => {
  const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let p = 0;
  for (const x of a) { o.set(x, p); p += x.length; }
  return o;
};
const SUBJECT = "https://mini-bblab.pages.dev"; // VAPID 연락처(주소) — 개인 정보 아님

// VAPID 키: 처음 한 번 만들어 KV 에 저장(비공개 키는 이 KV 안에만 있고 밖으로 내보내지 않음)
export async function loadVapid(kv) {
  try {
    const v = JSON.parse((await kv.get("push-vapid")) || "null");
    if (v && v.priv && v.pub) return v;
  } catch {}
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const priv = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
  const v = { priv, pub };
  await kv.put("push-vapid", JSON.stringify(v));
  return v;
}

const hkdf = async (ikm, salt, info, len) => {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
};

// 반환: { status } (201/200 이면 성공, 404·410 이면 구독이 끝난 것)
export async function sendPush(sub, payload, vapid) {
  const uaPub = unb64u(sub.keys.p256dh);
  const auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikm = await hkdf(secret, auth, cat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(enc.encode(JSON.stringify(payload)), new Uint8Array([2]))));
  const hdr = new Uint8Array(21);
  hdr.set(salt, 0);
  new DataView(hdr.buffer).setUint32(16, 4096);
  hdr[20] = asPub.length;
  const body = cat(hdr, asPub, ct);

  const aud = new URL(sub.endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const sk = await crypto.subtle.importKey("jwk", vapid.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, sk, enc.encode(head + "." + claims)));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
      Urgency: "high",
      Authorization: `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.pub}`,
    },
    body,
  });
  return { status: r.status };
}

// 알림 조건 하나가 맞는지 (화면 monitor.html 의 checkAlerts 와 같은 규칙)
export const ATY = { pu: "현재가 ≥", pd: "현재가 ≤", cu: "24h 등락률 ≥ (%)", cd: "24h 등락률 ≤ (%)" };
export function ruleHit(rule, c) {
  const p = +c.markPx, pv = +c.prevDayPx;
  const ch = pv > 0 ? (p / pv - 1) * 100 : null;
  const ok = rule.t === "pu" ? p >= rule.v : rule.t === "pd" ? p <= rule.v : rule.t === "cu" ? ch != null && ch >= rule.v : ch != null && ch <= rule.v;
  return { ok, val: rule.t[0] === "p" ? p : ch };
}
export const fmtVal = (rule, v) => (rule.t[0] === "p" ? String(+v.toPrecision(6)) : (v > 0 ? "+" : "") + v.toFixed(2) + "%");
