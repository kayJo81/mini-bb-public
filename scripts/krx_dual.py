#!/usr/bin/env python3
"""외국인·기관 쌍끌이 순매수 스크린 (KRX 정보데이터시스템)

1주(5거래일)·4주(20거래일)·12주(60거래일) 동안 외국인과 기관합계가 둘 다 순매수(금액)한
코스피·코스닥 종목을 골라 feeds/krx_dual.json 에 쓰고, '세 구간 모두' 목록을 날짜별로
feeds/krx_dual_hist.json 에 쌓아 신규 진입·이탈·연속 일수를 계산한다.

  python3 -I scripts/krx_dual.py --out feeds            # 가장 최근 거래일
  python3 -I scripts/krx_dual.py --out feeds --date 20261228
  python3 -I scripts/krx_dual.py --out feeds --backfill 10   # 지난 10거래일 이력만 채움

기관 = 기관합계(금융투자·투신·사모·연기금·보험·은행·기타금융 포함). 금융투자에는 ETF 설정·환매와
프로그램 매매가 섞여 있어 '기관이 샀다'로 그대로 읽기 어려운 날이 있다.
"""
import argparse, datetime, json, os, sys, time
import requests

URL = "https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd"
HDR = {"User-Agent": "Mozilla/5.0", "Referer": "https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd"}
KST = datetime.timezone(datetime.timedelta(hours=9))
PERIODS = [("1w", "1주", 5), ("4w", "4주", 20), ("12w", "12주", 60)]
MKTS = [("STK", "코스피"), ("KSQ", "코스닥")]
INV = {"frn": "9000", "inst": "7050"}  # 외국인, 기관합계
TOP = 60      # 구간별로 저장할 상위 종목 수
HIST_DAYS = 90


def post(data, key="output"):
    last = None
    for k in range(6):
        try:
            r = requests.post(URL, headers=HDR, data={"locale": "ko_KR", "csvxls_isNo": "false", **data}, timeout=40)
            j = r.json()
            out = j.get(key) or j.get("OutBlock_1")
            if out:
                return out
            last = "빈 응답"
        except Exception as e:  # KRX 가 가끔 HTML(빈 응답)을 돌려줌 → 잠깐 쉬고 재시도
            last = e
        time.sleep(3 + 3 * k)
    raise RuntimeError(f"KRX 응답 실패 {data.get('bld')}: {last}")


def num(s):
    s = (s or "").replace(",", "").strip()
    try:
        return float(s) if "." in s else int(s)
    except ValueError:
        return None


def trading_days(end):
    """코스피 지수 일별 시세로 거래일 목록(오래된 순)."""
    start = (datetime.datetime.strptime(end, "%Y%m%d") - datetime.timedelta(days=150)).strftime("%Y%m%d")
    rows = post({"bld": "dbms/MDC/STAT/standard/MDCSTAT00301", "indIdx": "1", "indIdx2": "001",
                 "strtDd": start, "endDd": end, "share": "2", "money": "3"})
    return sorted(r["TRD_DD"].replace("/", "") for r in rows)


def net(start, end, mkt, inv):
    rows = post({"bld": "dbms/MDC/STAT/standard/MDCSTAT02401", "mktId": mkt, "invstTpCd": inv,
                 "strtDd": start, "endDd": end, "share": "1", "money": "1"})
    time.sleep(0.7)
    return {r["ISU_SRT_CD"]: (r["ISU_NM"], num(r["NETBID_TRDVAL"]) or 0) for r in rows}


def quotes(day):
    q = {}
    for mkt, _ in MKTS:
        for r in post({"bld": "dbms/MDC/STAT/standard/MDCSTAT01501", "mktId": mkt, "trdDd": day,
                       "share": "1", "money": "1"}):
            q[r["ISU_SRT_CD"]] = {"close": num(r["TDD_CLSPRC"]), "chg": num(r["FLUC_RT"]), "cap": num(r["MKTCAP"])}
        time.sleep(0.7)
    return q


def screen(days, end_idx):
    """end_idx 거래일 기준 세 구간 쌍끌이 결과 {pk: {code: row}}."""
    end = days[end_idx]
    res = {}
    for pk, _, n in PERIODS:
        start = days[end_idx - n + 1]
        rows = {}
        for mkt, lab in MKTS:
            f, g = net(start, end, mkt, INV["frn"]), net(start, end, mkt, INV["inst"])
            for code, (name, fv) in f.items():
                if code in g and fv > 0 and g[code][1] > 0:
                    rows[code] = {"code": code, "name": name, "mkt": lab, "frn": fv, "inst": g[code][1]}
        res[pk] = {"start": start, "end": end, "rows": rows}
    return res


def eok(v):
    return round(v / 1e8, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="feeds")
    ap.add_argument("--date", help="기준일 YYYYMMDD (기본: 오늘 KST 이전의 마지막 거래일)")
    ap.add_argument("--backfill", type=int, default=0, help="이력 파일에 지난 N거래일 '세 구간 모두' 목록 채우기")
    a = ap.parse_args()

    today = datetime.datetime.now(KST)
    end = a.date or today.strftime("%Y%m%d")
    days = trading_days(end)
    # 장 마감(오후 6시 확정치) 전이면 오늘은 빼고 전 거래일 기준
    if not a.date and days and days[-1] == today.strftime("%Y%m%d") and today.hour < 18:
        days = days[:-1]
    if len(days) < 61:
        sys.exit("거래일 데이터가 부족해요")

    hist_path = os.path.join(a.out, "krx_dual_hist.json")
    hist = json.load(open(hist_path)) if os.path.exists(hist_path) else {}

    if a.backfill:
        for i in range(len(days) - a.backfill, len(days)):
            d = days[i]
            if d in hist:
                continue
            r = screen(days, i)
            hist[d] = sorted(set(r["1w"]["rows"]) & set(r["4w"]["rows"]) & set(r["12w"]["rows"]))
            print(d, len(hist[d]), flush=True)
        json.dump(dict(sorted(hist.items())[-HIST_DAYS:]), open(hist_path, "w"), ensure_ascii=False, separators=(",", ":"))
        return

    asof = days[-1]
    res = screen(days, len(days) - 1)
    q = quotes(asof)
    all3 = sorted(set(res["1w"]["rows"]) & set(res["4w"]["rows"]) & set(res["12w"]["rows"]))
    hist[asof] = all3
    hist = dict(sorted(hist.items())[-HIST_DAYS:])
    hd = sorted(d for d in hist if d < asof)
    prev = set(hist[hd[-1]]) if hd else None

    def streak(code):
        n = 0
        for d in sorted(hist, reverse=True):
            if code in hist[d]:
                n += 1
            else:
                break
        return n

    def row(r, extra=None):
        x = {"code": r["code"], "name": r["name"], "mkt": r["mkt"], "frn": eok(r["frn"]), "inst": eok(r["inst"]),
             "sum": eok(r["frn"] + r["inst"])}
        qq = q.get(r["code"])
        if qq:
            x["close"], x["chg"] = qq["close"], qq["chg"]
            if qq["cap"]:
                x["capb"] = round((r["frn"] + r["inst"]) / qq["cap"] * 1e4, 1)  # 시총 대비 bp
        if extra:
            x.update(extra)
        return x

    periods = {}
    for pk, label, n in PERIODS:
        rs = sorted(res[pk]["rows"].values(), key=lambda r: -(r["frn"] + r["inst"]))
        periods[pk] = {"label": label, "days": n, "start": res[pk]["start"], "end": asof, "count": len(rs),
                       "rows": [row(r) for r in rs[:TOP]]}

    both = []
    for c in all3:
        r12 = res["12w"]["rows"][c]
        both.append(row(r12, {
            "w1": eok(res["1w"]["rows"][c]["frn"] + res["1w"]["rows"][c]["inst"]),
            "w4": eok(res["4w"]["rows"][c]["frn"] + res["4w"]["rows"][c]["inst"]),
            "w12": eok(r12["frn"] + r12["inst"]),
            "streak": streak(c),
            "new": prev is not None and c not in prev,
        }))
    both.sort(key=lambda x: -x["w12"])
    dropped = []
    if prev:
        for c in sorted(prev - set(all3)):
            nm = next((res[p]["rows"][c]["name"] for p in ("12w", "4w", "1w") if c in res[p]["rows"]), None)
            dropped.append({"code": c, "name": nm or c})

    out = {
        "asof": asof,
        "prev": hd[-1] if hd else None,
        "generated": today.strftime("%Y-%m-%d %H:%M KST"),
        "source": "KRX 정보데이터시스템 · 투자자별 순매수(거래대금) · 기관=기관합계",
        "periods": periods,
        "all3": both,
        "dropped": dropped,
        "hist_days": len(hist),
    }
    os.makedirs(a.out, exist_ok=True)
    json.dump(out, open(os.path.join(a.out, "krx_dual.json"), "w"), ensure_ascii=False, separators=(",", ":"))
    json.dump(hist, open(hist_path, "w"), ensure_ascii=False, separators=(",", ":"))
    print(f"{asof}: 1주 {periods['1w']['count']} · 4주 {periods['4w']['count']} · 12주 {periods['12w']['count']} · 세 구간 모두 {len(both)} (신규 {sum(x['new'] for x in both)}, 이탈 {len(dropped)})")


if __name__ == "__main__":
    main()
