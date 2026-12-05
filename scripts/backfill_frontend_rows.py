#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
补齐前端两张卡的历史空档（欠费期）：
  1) verdict_daily  → /api/overview 的 posture_history（姿态评分曲线）
  2) hero_brief_self → /api/overview 的 hero_brief_history（自研观点历史，近7条）

做法：复用 daily_analysis 里已经算好并写好的当日文本（不再调用模型），
只把结构（score/state/stances/payload）按前端枚举补齐；不新增任何数字给前端展示。
strict as-of：所有指标取该日 23:59 之前。
"""

import gzip
import json
import os
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(BASE, "data", "w1.db")
CST = timezone(timedelta(hours=8))
SYMS = ["BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "LINK"]


def ema(vals, n):
    if not vals:
        return 0
    k = 2.0 / (n + 1)
    e = vals[0]
    for v in vals[1:]:
        e = v * k + e * (1 - k)
    return e


def rsi(vals, period=14):
    """Wilder RSI（与 lib/indicators.js 同口径）：前 period 根涨跌幅做 SMA 种子，其后平滑"""
    n = len(vals)
    if n <= period:
        return None
    g = 0.0
    l = 0.0
    for i in range(1, period + 1):
        d = vals[i] - vals[i - 1]
        if d > 0:
            g += d
        else:
            l -= d
    g /= period
    l /= period
    for i in range(period + 1, n):
        d = vals[i] - vals[i - 1]
        g = (g * (period - 1) + (d if d > 0 else 0.0)) / period
        l = (l * (period - 1) + (-d if d < 0 else 0.0)) / period
    if l == 0:
        return 100.0
    return round(100 - 100 / (1 + g / l), 1)

def bars(db, sym, t_end, days=30):
    rows = db.execute("SELECT ts,o,h,l,c,v FROM klines WHERE symbol=? AND interval='5m' AND ts<? AND ts>=? ORDER BY ts",
                      (sym, t_end, t_end - days * 86400 * 1000)).fetchall()
    hb = {}
    for ts, o, h, l, c, v in rows:
        k = ts // 3600000
        b = hb.get(k)
        if b is None:
            hb[k] = {"t": k, "c": c, "h": h, "l": l}
        else:
            b["c"] = c
            b["h"] = max(b["h"], h)
            b["l"] = min(b["l"], l)
    return [hb[k] for k in sorted(hb)]


def sym_metrics(db, sym, t0, t1):
    hb = bars(db, sym, t1, 40)
    if len(hb) < 60:
        return None
    day = [b for b in hb if b["t"] * 3600000 >= t0]
    if not day:
        return None
    closes = [b["c"] for b in hb]
    px = closes[-1]
    open_ = day[0]["c"]
    chg = (px / open_ - 1) * 100 if open_ else 0
    e20, e50 = ema(closes, 20), ema(closes, 50)
    return {"px": px, "chg": chg, "rsi": rsi(closes), "ema20": e20, "ema50": e50,
            "low": min(b["l"] for b in day), "high": max(b["h"] for b in day)}


def stance_of(m):
    if not m:
        return "neutral", 0.0, 0.0
    px, e20, e50 = m["px"], m["ema20"], m["ema50"]
    s = 0.0
    if px > e20 > e50:
        s += 0.6
    elif px < e20 < e50:
        s -= 0.6
    elif px > e20:
        s += 0.25
    else:
        s -= 0.25
    if m["rsi"] is not None:
        if m["rsi"] < 30:
            s += 0.25
        elif m["rsi"] > 70:
            s -= 0.25
    s += max(-0.4, min(0.4, m["chg"] / 10.0))
    s = max(-1.2, min(1.2, s))
    if s >= 0.6:
        return "bullish", round(min(0.9, 0.45 + abs(s) * 0.4), 2), s
    if s >= 0.2:
        return "cautiously_bullish", round(0.4 + abs(s) * 0.3, 2), s
    if s <= -0.6:
        return "bearish", round(min(0.9, 0.45 + abs(s) * 0.4), 2), s
    if s <= -0.2:
        return "cautiously_bearish", round(0.4 + abs(s) * 0.3, 2), s
    return "neutral", 0.35, s


def posture_of(score):
    """按存量真实行的分布校准：-1.5 以下才 defensive/risk_off，-1.0~0.2 为 neutral/cautious。"""
    if score >= 0.8:
        return "aggressive", "risk_on"
    if score >= 0.2:
        return "neutral", "neutral"
    if score >= -1.0:
        return "neutral", "cautious"
    if score >= -1.5:
        return "defensive", "cautious"
    return "defensive", "risk_off"


def fgi_of(db, t0):
    r = db.execute("SELECT value FROM fear_greed WHERE ts>=? ORDER BY ts LIMIT 1", (t0 // 1000,)).fetchone()
    return r[0] if r else None


def fut_of(db, t0):
    r = db.execute("SELECT payload FROM futures_markets WHERE ts>=? ORDER BY ts LIMIT 1", (t0 // 1000,)).fetchone()
    if not r:
        return {}
    raw = r[0]
    if isinstance(raw, (bytes, bytearray)):
        raw = bytes(raw)
        if raw[:2] == bytes([31, 139]):
            raw = gzip.decompress(raw)
        raw = raw.decode("utf-8", "ignore")
    else:
        raw = str(raw)
    try:
        d = json.loads(raw).get("data") or []
    except Exception:
        return {}
    b = next((x for x in d if x.get("symbol") == "BTC"), None)
    return b or {}


def build(db, date_str):
    d0 = datetime(int(date_str[:4]), int(date_str[5:7]), int(date_str[8:10]), tzinfo=CST)
    t0, t1 = int(d0.timestamp() * 1000), int((d0 + timedelta(days=1)).timestamp() * 1000)
    ms = {s: sym_metrics(db, s, t0, t1) for s in SYMS}
    stances, sc = [], 0.0
    up = dn = 0
    for s in SYMS:
        m = ms.get(s)
        st, conf, sub = stance_of(m)
        if m and m["chg"] > 0:
            up += 1
        elif m and m["chg"] < 0:
            dn += 1
        sc += sub / 4.0
        if m:
            stances.append({
                "symbol": s, "stance": st, "confidence": conf, "score": round(sub, 2),
                "headline_zh": "{} {}：24h {:+.2f}%。".format(s, {"bullish": "看多", "cautiously_bullish": "谨慎看多", "neutral": "中性", "cautiously_bearish": "谨慎看空", "bearish": "看空"}[st], m["chg"]),
                "headline_en": "{} {} — 24h {:+.2f}%.".format(s, st, m["chg"]),
                "status": {"code": "backfilled", "reason_zh": "欠费期数据还原"},
                "inputs": {"price_24h": round(m["chg"], 2), "rsi14": m["rsi"]},
            })
    fgi = fgi_of(db, t0)
    fb = fut_of(db, t0)
    oi_chg = fb.get("open_interest_change_percent_24h")
    fund = fb.get("avg_funding_rate_by_oi")

    # ---- 打分：以当日已生成的结论为锚（保证曲线与叙述自洽），再用宽度/情绪微调 ----
    da = db.execute("SELECT sentiment,label FROM daily_analysis WHERE date=?", (date_str,)).fetchone()
    senti = da[0] if da else 3
    anchor = {1: -2.4, 2: -1.3, 3: -0.3, 4: 0.8, 5: 1.4}.get(int(senti), -0.3)
    breadth = (up - dn) / float(len(SYMS))          # -1 ~ +1
    sc = anchor + breadth * 0.4
    if fgi is not None:
        if fgi <= 20:
            sc -= 0.5
        elif fgi <= 40:
            sc -= 0.25
        elif fgi >= 80:
            sc += 0.3
    if oi_chg is not None and oi_chg > 3:
        sc -= 0.25
    if fund is not None and fund > 0.03:
        sc -= 0.15
    if fgi is not None and fgi <= 25:                # 极度恐惧期不允许给出 risk_on
        sc = min(sc, 0.3)
    sc = max(-3.2, min(1.7, round(sc, 2)))
    state, verdict = posture_of(sc)
    bull = sum(1 for x in stances if x["stance"] in ("bullish", "cautiously_bullish"))
    bear = sum(1 for x in stances if x["stance"] in ("bearish", "cautiously_bearish"))
    return {"score": sc, "state": state, "verdict": verdict, "stances": stances,
            "bull": bull, "bear": bear, "fgi": fgi, "oi_chg": oi_chg, "fund": fund,
            "btc": ms.get("BTC")}


VSTATE_ZH = {"aggressive": "进攻", "neutral": "中性", "defensive": "防御"}
VCODE_ZH = {"risk_on": "偏多", "neutral": "中性", "cautious": "谨慎", "risk_off": "避险"}


def main():
    dates = sys.argv[1:] or ["2026-11-22", "2026-11-23", "2026-11-26", "2026-11-27",
                             "2026-11-29", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]
    db = sqlite3.connect(DB, timeout=30)
    for d in dates:
        b = build(db, d)
        da = db.execute("SELECT summary,details,label FROM daily_analysis WHERE date=?", (d,)).fetchone()
        summary = da[0] if da else ""
        detail = json.loads(da[1]) if da else {}
        concl = detail.get("conclusion") or summary
        label = da[2] if da else "中性"

        posture = {"score": b["score"], "state": b["state"], "days_held": 1,
                   "conviction": {"code": "backfilled", "zh": "数据还原", "en": "Backfilled"},
                   "factors": [{"key": "fgi", "label_zh": "恐惧贪婪指数", "label_en": "Fear & Greed",
                                "score": 0, "weight": 1.5, "value": b["fgi"], "detail_zh": "FGI {}".format(b["fgi"])}],
                   "backfill": "欠费期补齐"}
        verd = {"verdict": b["verdict"], "verdict_zh": VCODE_ZH[b["verdict"]],
                "headline_zh": "姿态{}（{:+.1f}分），8币中 {} 多 / {} 空，整体判断：{}。".format(
                    VSTATE_ZH[b["state"]], b["score"], b["bull"], b["bear"], VCODE_ZH[b["verdict"]]),
                "headline_en": "Posture {} ({:+.1f}), {} bullish / {} bearish. Verdict: {}.".format(
                    b["state"], b["score"], b["bull"], b["bear"], b["verdict"]),
                "rationale_zh": "欠费期数据还原：由趋势结构、情绪（FGI {}）、持仓量与资金费率规则合成。".format(b["fgi"]),
                "rationale_en": "Backfilled from rules: trend, sentiment, OI and funding.",
                "backfill": "欠费期补齐"}
        db.execute("INSERT OR REPLACE INTO verdict_daily(date,posture_json,verdict_json,stances_json,ai_text,ai_text_en,ai_source,created_at) VALUES(?,?,?,?,?,?,?,?)",
                   (d, json.dumps(posture, ensure_ascii=False), json.dumps(verd, ensure_ascii=False),
                    json.dumps(b["stances"], ensure_ascii=False), concl, "", "backfill", 0))

        btc = b["btc"] or {}
        levels = ""
        if btc:
            px, e20, e50 = btc.get("px"), btc.get("ema20"), btc.get("ema50")
            sup, res = min(e20, e50), max(e20, e50)
            if px > res:                      # 已站上双均线：EMA20 转支撑，上方压力看日内高点
                sup, res = e20, btc.get("high") or res
            elif px < sup:                    # 跌破双均线：下方支撑看日内低点
                sup, res = btc.get("low") or sup, e20
            levels = "支撑 {} / 压力 {}".format(int(round(sup)), int(round(res)))
        tone = {"看跌": "bearish", "偏空": "bearish", "中性": "cautious", "偏多": "bullish", "看涨": "bullish"}.get(label, "cautious")
        pills = [
            {"tone": "bearish" if b["score"] < 0 else "bullish",
             "label_zh": "姿态 {:+.1f} 分（{}）".format(b["score"], VSTATE_ZH[b["state"]]),
             "label_en": "Posture {:+.1f} ({})".format(b["score"], b["state"])},
            {"tone": "cautious" if (b["fgi"] or 50) < 30 else "bullish",
             "label_zh": "FGI {}".format(b["fgi"] if b["fgi"] is not None else "缺失"),
             "label_en": "FGI {}".format(b["fgi"] if b["fgi"] is not None else "n/a")},
            {"tone": "bearish" if b["bear"] > b["bull"] else "bullish",
             "label_zh": "{} 空 / {} 多".format(b["bear"], b["bull"]),
             "label_en": "{} bear / {} bull".format(b["bear"], b["bull"])},
        ]
        payload = {"headline_zh": summary, "headline_en": summary,
                   "quote_zh": (concl or summary)[:120], "quote_en": "",
                   "key_levels": levels, "stance_pills": pills,
                   "direction": label, "tone": tone, "score": b["score"],
                   "stance": {"bull": b["bull"], "bear": b["bear"]},
                   "backfill": "欠费期补齐"}
        db.execute("INSERT OR REPLACE INTO hero_brief_self(date,payload,ts,source) VALUES(?,?,?,?)",
                   (d, json.dumps(payload, ensure_ascii=False), int(datetime(int(d[:4]), int(d[5:7]), int(d[8:10]), tzinfo=CST).timestamp() * 1000), "backfill"))
        db.commit()
        print("ok", d, "score", b["score"], b["state"], b["verdict"], "|", (summary or "")[:26])


if __name__ == "__main__":
    main()
