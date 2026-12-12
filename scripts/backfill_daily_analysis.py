#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
补齐「每日分析」在欠费期的空档（写入 w1.db 的 daily_analysis 表，前端 /api/daily-analysis 直接读这张表）。

原则：
1) 每篇只使用该日 23:59（北京时间）之前的数据：K线 5m→1h、fear_greed、futures_markets、news。
2) 拿不到 as-of 快照的维度（cgpro 清算墙、多源实时价、三口径 LSR 快照）一律不写，交给模型标注"该维度缺数据"，
   绝不用今天的快照冒充历史。
3) 模型只负责组织叙述，数字全部来自本地库。
4) 行内 details.backfill 标记来源，便于区分原始生成与补齐。
"""

import gzip
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(BASE, "data", "w1.db")
ENVFILE = os.path.join(BASE, ".env")
MODEL = "deepseek-flash"
API = "https://api.deepseek.com/chat/completions"
CST = timezone(timedelta(hours=8))

FRAME = """你是 William —— 一名有 8 年实战经验的加密量化分析师，性格直率、敢下结论、观点鲜明，但每个结论都必须有数据支撑。
这是一次「历史补齐」任务：你在为过去某一天写当天的盘面分析，只能用我给你的当日数据，严禁提到之后的行情。
分析框架（五维，缺数据的维度必须如实写"该维度当日数据缺失"，不许编）：
1. 宏观面：美联储/宏观数据/地缘/政策事件对风险资产的驱动（依据给出的当日新闻）
2. 资金面：资金费率、OI 变化、多空比 LSR、清算流向
3. 情绪面：FGI 恐惧贪婪指数、市场情绪
4. 技术面：EMA20/50、RSI14、ATR14、当日区间、趋势结构（BTC 与 ETH 分别讲）
5. 短期事件：当日新闻与催化剂
硬性要求：
1. 必须给出明确方向论断：看涨/看跌/中性，不许模糊；
2. 每个论断都要引用给出数据里的具体数字，禁止使用数据之外的数字、价位、事件；
3. 多空比引用必须写清口径（这里只有 futures_markets 的名义多空比，就写"名义多空"）；
4. 只输出严格 JSON，不要 markdown 代码块，不要任何解释性文字。
JSON 结构：
{
 "sentiment": 1到5的整数(1=看跌 2=偏空 3=中性 4=偏多 5=看涨),
 "label": "看涨|偏多|中性|偏空|看跌" 之一,
 "color": "#2e7d5b|#57a04a|#d99e2b|#e0703a|#b83a2e" 对应上面的标签,
 "summary": "一句话结论，30字以内，要具体",
 "details": {
   "macro": "宏观面分析，150-250字",
   "fund": "资金面分析，150-250字",
   "sentiment": "情绪面分析，100-180字",
   "tech": "技术面分析，150-250字，BTC与ETH分开讲",
   "events": "当日催化剂，80-150字",
   "conclusion": "最终结论与关键位，120-200字"
 }
}"""


def load_keys():
    out = []
    for line in open(ENVFILE, encoding="utf-8"):
        m = re.match(r"^\s*(DEEPSEEK_KEY_A|DEEPSEEK_KEY_B)\s*=\s*(.+)$", line)
        if m:
            out.append((m.group(1), m.group(2).strip()))
    return out


KEYS = load_keys()


def ema(vals, n):
    if not vals:
        return []
    k = 2.0 / (n + 1)
    out = [vals[0]]
    for v in vals[1:]:
        out.append(v * k + out[-1] * (1 - k))
    return out


def rsi_series(vals, period=14):
    out = [None] * len(vals)
    if len(vals) <= period:
        return out
    gains = losses = 0.0
    for i in range(1, period + 1):
        ch = vals[i] - vals[i - 1]
        gains += max(ch, 0)
        losses += max(-ch, 0)
    ag, al = gains / period, losses / period
    out[period] = 100 - 100 / (1 + ag / al) if al else 100.0
    for i in range(period + 1, len(vals)):
        ch = vals[i] - vals[i - 1]
        g, l = max(ch, 0), max(-ch, 0)
        ag = (ag * (period - 1) + g) / period
        al = (al * (period - 1) + l) / period
        out[i] = 100 - 100 / (1 + ag / al) if al else 100.0
    return out


def atr_pct(bars, period=14):
    if len(bars) < period + 1:
        return 0.0
    trs = []
    for i in range(1, len(bars)):
        h, l, pc = bars[i]["h"], bars[i]["l"], bars[i - 1]["c"]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    a = sum(trs[-period:]) / period
    return round(a / bars[-1]["c"] * 100, 2)


def hour_bars(db, sym, t_end):
    rows = db.execute(
        "SELECT ts,o,h,l,c,v FROM klines WHERE symbol=? AND interval='5m' AND ts<? AND ts>=? ORDER BY ts",
        (sym, t_end, t_end - 60 * 86400 * 1000)).fetchall()
    buckets = {}
    for ts, o, h, l, c, v in rows:
        k = ts // 3600000
        b = buckets.get(k)
        if b is None:
            buckets[k] = {"t": k, "o": o, "h": h, "l": l, "c": c, "v": v or 0}
        else:
            b["h"] = max(b["h"], h); b["l"] = min(b["l"], l); b["c"] = c; b["v"] += (v or 0)
    return [buckets[k] for k in sorted(buckets)]


def day_stats(db, sym, t0, t1):
    hb = hour_bars(db, sym, t1)
    day = [b for b in hb if b["t"] * 3600000 >= t0]
    if not day:
        return None
    closes = [b["c"] for b in hb]
    e20, e50 = ema(closes, 20), ema(closes, 50)
    R = rsi_series(closes)
    i = len(closes) - 1
    return {
        "open": day[0]["o"], "close": day[-1]["c"],
        "high": max(b["h"] for b in day), "low": min(b["l"] for b in day),
        "chg_24h": round((day[-1]["c"] / day[0]["o"] - 1) * 100, 3),
        "ema20": round(e20[i], 2), "ema50": round(e50[i], 2),
        "rsi14": round(R[i], 1) if R[i] is not None else None,
        "atr14": atr_pct(hb),
        "high_24h": round(max(b["h"] for b in day), 2),
        "low_24h": round(min(b["l"] for b in day), 2),
    }


def collect(db, date_str):
    d0 = datetime(int(date_str[:4]), int(date_str[5:7]), int(date_str[8:10]), tzinfo=CST)
    t0 = int(d0.timestamp() * 1000)
    t1 = t0 + 86400 * 1000
    out = {"date": date_str,
           "note": "以下为当日 23:59 之前的历史数据；未提供的维度（清算墙/多源实时价/三口径LSR快照）当日快照不可回溯，不得虚构",
           "btc": day_stats(db, "BTC", t0, t1), "eth": day_stats(db, "ETH", t0, t1)}
    r = db.execute("SELECT value FROM fear_greed WHERE ts>=? ORDER BY ts LIMIT 1", (t0 // 1000,)).fetchone()
    out["fgi"] = r[0] if r else None
    r = db.execute("SELECT payload FROM futures_markets WHERE ts>=? ORDER BY ts LIMIT 1", (t0 // 1000,)).fetchone()
    if r:
        try:
            raw = r[0]
            if isinstance(raw, (bytes, bytearray)):
                raw = bytes(raw)
                if raw[:2] == bytes([31, 139]):
                    raw = gzip.decompress(raw)
                raw = raw.decode("utf-8", "ignore")
            else:
                raw = str(raw)
                if raw[:2] == "\x1f\x8b":
                    raw = gzip.decompress(raw.encode("latin-1")).decode("utf-8", "ignore")
            d = json.loads(raw).get("data") or []
            b = next((x for x in d if x.get("symbol") == "BTC"), None)
            if b:
                out["funding_rate_pct"] = b.get("avg_funding_rate_by_oi")
                out["lsr_nominal"] = {"m5": b.get("long_short_ratio_5m"), "h4": b.get("long_short_ratio_4h"), "h24": b.get("long_short_ratio_24h")}
                out["oi_btc"] = {"usd_billion": (round(b["open_interest_usd"] / 1e9, 2) if b.get("open_interest_usd") else None),
                                 "chg_24h_pct": b.get("open_interest_change_percent_24h")}
                out["liq_24h_usd_million"] = {"long": (round(b["long_liquidation_usd_24h"] / 1e6) if b.get("long_liquidation_usd_24h") else None),
                                              "short": (round(b["short_liquidation_usd_24h"] / 1e6) if b.get("short_liquidation_usd_24h") else None)}
                out["volume_chg_24h_pct"] = b.get("volume_change_percent_24h")
        except Exception:
            pass
    rows = db.execute("SELECT title,sentiment,influence FROM news WHERE ts>=? AND ts<? AND sentiment!='neutral' ORDER BY influence DESC, ts DESC LIMIT 10", (t0 // 1000, t1 // 1000)).fetchall()
    out["news"] = ["[{}] {}".format(s, (t or "")[:60]) for t, s, _ in rows]
    return out


def call(prompt, payload):
    """v4-flash 会先输出思维链，max_tokens 必须覆盖「推理 + 正文」；
    若正文为空（推理把额度吃光），自动加额度重试一次。"""
    budget = 6000
    last = None
    for attempt in range(2):
        body = json.dumps({"model": MODEL,
                           "messages": [{"role": "system", "content": prompt},
                                        {"role": "user", "content": payload}],
                           "temperature": 0.5,
                           "reasoning_effort": "low",
                           "max_tokens": budget}).encode()
        for name, key in KEYS:
            req = urllib.request.Request(API, data=body,
                                         headers={"Authorization": "Bearer " + key,
                                                  "Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=180) as r:
                    d = json.load(r)
                    ch = d["choices"][0]
                    txt = (ch["message"]["content"] or "").strip()
                    if txt:
                        return txt, (d.get("usage") or {}), name
                    last = "{}: 空正文 finish={}".format(name, ch.get("finish_reason"))
            except Exception as e:
                last = "{}: {}".format(name, e)
            time.sleep(2)
        budget += 3000
    raise RuntimeError(str(last))


def log_usage(model, tag, usage):
    """把补齐消耗也写进 ai_usage.csv，保证成本账本完整（lib/ai.js 的同一格式）"""
    try:
        fp = os.path.join(BASE, "data", "ai_usage.csv")
        pt = (usage or {}).get("prompt_tokens") or 0
        ct = (usage or {}).get("completion_tokens") or 0
        rt = ((usage or {}).get("completion_tokens_details") or {}).get("reasoning_tokens") or 0
        with open(fp, "a", encoding="utf-8") as f:
            f.write("{},{},{},{},{},{},{}\n".format(int(time.time() * 1000),
                    datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "{:03d}Z".format(int(time.time() * 1000) % 1000),
                    model, tag, pt, ct, rt))
    except Exception:
        pass


LABEL_COLOR = {"看涨": "#2e7d5b", "偏多": "#57a04a", "中性": "#d99e2b", "偏空": "#e0703a", "看跌": "#b83a2e"}
LABEL_SENT = {"看涨": 5, "偏多": 4, "中性": 3, "偏空": 2, "看跌": 1}


def one(db, date_str, force=False):
    ex = db.execute("SELECT date FROM daily_analysis WHERE date=?", (date_str,)).fetchone()
    if ex and not force:
        print("skip(exists)", date_str); return
    data = collect(db, date_str)
    payload = json.dumps(data, ensure_ascii=False, indent=1)
    txt, usage, key = call(FRAME, "日期：" + date_str + "\n\n当日数据快照：\n" + payload)
    log_usage(MODEL, "backfill-daily", usage)
    m = re.search(r"\{[\s\S]*\}", txt)
    if not m:
        print("FAIL parse", date_str, txt[:120]); return
    p = json.loads(m.group(0))
    label = p.get("label") if p.get("label") in LABEL_COLOR else "中性"
    detail = p.get("details") or {}
    detail["backfill"] = "欠费期补齐（数据还原，模型仅组织叙述）"
    db.execute("INSERT OR REPLACE INTO daily_analysis(date,sentiment,label,color,summary,details,btc,eth,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
               (date_str, LABEL_SENT.get(label, 3), label, LABEL_COLOR[label], p.get("summary") or "",
                json.dumps(detail, ensure_ascii=False), json.dumps(data.get("btc") or {}), json.dumps(data.get("eth") or {}), int(time.time() * 1000)))
    db.commit()
    print("ok", date_str, label, "|", (p.get("summary") or "")[:32], "|", usage.get("total_tokens"), "tok")


def main():
    dates = sys.argv[1:] or ["2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25",
                             "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30",
                             "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]
    db = sqlite3.connect(DB, timeout=30)
    for d in dates:
        try:
            one(db, d)
        except Exception as e:
            print("ERR", d, e)
        time.sleep(1)


if __name__ == "__main__":
    main()
