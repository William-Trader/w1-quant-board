#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
拖欠分析补全器 —— 数据还原版
================================================================
原则：
1) 严格只用「该报告生成时刻及之前」的数据，不使用未来函数。
2) 不调用任何 LLM。所有数字来自本地 SQLite（tianji_full.sqlite / w1.db）
   与 Yahoo Finance 日线（仅美股那条链路）。
3) 输出显式标注「数据还原版」，不冒充当时 LLM 原文。
4) 每一项结论都附带规则明细，便于人工复核。

产出目录：/home/ubuntu/w1-board/data/backfill/
  daily/YYYY-MM-DD.md   每日加密日报
  fed/YYYY-MM-DD.md     每日美联储动向
  usopen/YYYY-MM-DD.md  美股开盘播报
  weekly/YYYY-MM-DD.md  每周美联储事件预警
  INDEX.md
"""

import json
import os
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TIANJI = os.path.join(BASE, "data", "tianji_full.sqlite")
W1DB = os.path.join(BASE, "data", "w1.db")
OUT = os.path.join(BASE, "data", "backfill")
CACHE = os.path.join(BASE, "data", "backfill", ".yahoo_cache")

CST = timezone(timedelta(hours=8))
SYMS = ["BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "ADA", "LINK", "XAU"]

# ---------------------------------------------------------------- 工具函数


def cst(dt):
    return dt.astimezone(CST)


def ms(dt):
    return int(dt.timestamp() * 1000)


def q(conn, sql, args=()):
    return conn.execute(sql, args).fetchall()


def q1(conn, sql, args=()):
    r = conn.execute(sql, args).fetchall()
    return r[0][0] if r else None


def asof(date_str, hh, mm):
    """date_str: YYYY-MM-DD，返回该日 CST hh:mm 的 datetime"""
    y, m, d = [int(x) for x in date_str.split("-")]
    return datetime(y, m, d, hh, mm, tzinfo=CST)


# ---------------------------------------------------------------- 行情计算


def get_bars(conn, sym, interval, until_ms):
    rows = q(
        conn,
        "SELECT time, o, h, l, c, v FROM klines WHERE symbol=? AND interval=? AND time<=? ORDER BY time",
        (sym, interval, until_ms),
    )
    return [dict(t=int(r[0]), o=float(r[1]), h=float(r[2]), l=float(r[3]), c=float(r[4]), v=float(r[5] or 0)) for r in rows]


def rsi(closes, period=14):
    if len(closes) < period + 1:
        return None
    gains, losses = [], []
    for i in range(len(closes) - period, len(closes)):
        ch = closes[i] - closes[i - 1]
        gains.append(max(ch, 0.0))
        losses.append(max(-ch, 0.0))
    ag, al = sum(gains) / period, sum(losses) / period
    if al == 0:
        return 100.0
    rs = ag / al
    return 100 - 100 / (1 + rs)


def daily_bars(bars4h):
    """由 4h 合成日线（UTC+8 日界）"""
    buckets = {}
    for b in bars4h:
        d = cst(datetime.fromtimestamp(b["t"] / 1000, timezone.utc)).strftime("%Y-%m-%d")
        if d not in buckets:
            buckets[d] = {"o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"], "v": b["v"]}
        else:
            k = buckets[d]
            k["h"] = max(k["h"], b["h"])
            k["l"] = min(k["l"], b["l"])
            k["c"] = b["c"]
            k["v"] += b["v"]
    return [buckets[k] for k in sorted(buckets)]


def ma(vals, n):
    if len(vals) < n:
        return None
    return sum(vals[-n:]) / n


def pct(a, b):
    if not b:
        return None
    return (a / b - 1.0) * 100.0


def fmt_px(x):
    if x is None:
        return "-"
    if x >= 1000:
        return "{:,.0f}".format(x)
    if x >= 1:
        return "{:,.2f}".format(x)
    return "{:.4f}".format(x)


def fmt_pct(x, d=2):
    if x is None:
        return "-"
    return ("{:+.%df}%%" % d).format(x)


# ---------------------------------------------------------------- 各维度


def oi_block(conn, sym, until_ms):
    rows = q(
        conn,
        "SELECT time, close FROM oi_history WHERE symbol=? AND exchange='Binance' AND interval='4h' AND time<=? ORDER BY time DESC LIMIT 7",
        (sym, until_ms),
    )
    if not rows:
        return None
    cur = float(rows[0][1])
    old = float(rows[-1][1]) if len(rows) >= 2 else None
    return {"cur": cur, "chg": pct(cur, old) if old else None}


def funding_block(conn, sym, until_ms):
    row = q(
        conn,
        "SELECT time, c FROM funding_hist WHERE symbol=? AND exchange='Binance' AND interval='4h' AND time<=? ORDER BY time DESC LIMIT 1",
        (sym, until_ms),
    )
    if not row:
        return None
    return {"rate": float(row[0][1]) * 100.0}


def lsr_block(conn, sym, until_ms):
    row = q(
        conn,
        "SELECT long_pct, short_pct, ratio FROM lsr_account WHERE symbol=? AND exchange='Binance' AND interval='4h' AND time<=? ORDER BY time DESC LIMIT 1",
        (sym, until_ms),
    )
    if not row:
        return None
    return {"long": float(row[0][0]), "short": float(row[0][1]), "ratio": float(row[0][2])}


def liq_block(conn, until_ms):
    rows = q(
        conn,
        "SELECT symbol, SUM(long_usd), SUM(short_usd) FROM liquidation_hist WHERE interval='4h' AND time>? AND time<=? GROUP BY symbol",
        (until_ms - 24 * 3600 * 1000, until_ms),
    )
    if not rows:
        return []
    out = []
    for s, lg, sh in rows:
        out.append({"sym": s, "long": float(lg or 0), "short": float(sh or 0)})
    out.sort(key=lambda x: -(x["long"] + x["short"]))
    return out


def fgi_block(conn, until_ms):
    # fgi_hist.ts 为毫秒；若库里存在秒级旧数据，用双条件兜底
    row = q(conn, "SELECT ts, value, classification FROM fgi_hist WHERE ts<=? ORDER BY ts DESC LIMIT 1", (until_ms,))
    if not row:
        row = q(conn, "SELECT ts, value, classification FROM fgi_hist WHERE ts<=? ORDER BY ts DESC LIMIT 1", (until_ms // 1000,))
    if not row:
        return None
    return {"value": int(row[0][1]), "class": row[0][2]}


def news_block(conn, until_ms, hours=24, limit=4, keywords=None):
    sec = until_ms // 1000
    sql = "SELECT ts, title, sentiment, influence FROM news_hist WHERE ts>? AND ts<=?"
    args = [sec - hours * 3600, sec]
    if keywords:
        like = " OR ".join(["title LIKE ?"] * len(keywords))
        sql += " AND (" + like + ")"
        args += ["%" + k + "%" for k in keywords]
    sql += " ORDER BY influence DESC, ts DESC LIMIT ?"
    args.append(limit)
    rows = q(conn, sql, tuple(args))
    out, seen = [], set()
    for ts, title, sent, inf in rows:
        key = title[:14]
        if key in seen:
            continue
        seen.add(key)
        out.append({"ts": cst(datetime.fromtimestamp(ts, timezone.utc)), "title": title, "sent": sent, "inf": inf})
    return out


def macro_snapshot(w1, until_ms):
    # macro_indicators_cache.ts 为秒级时间戳；误用毫秒会取到最新快照（未来函数）
    sec = until_ms // 1000
    row = q(w1, "SELECT ts, payload FROM macro_indicators_cache WHERE ts<=? ORDER BY ts DESC LIMIT 1", (sec,))
    if not row:
        return None
    d = json.loads(row[0][1])
    ind = {i["id"]: i for i in d.get("indicators", [])}
    return {"ts": int(row[0][0]), "composite": d.get("composite"), "state": d.get("compositeState"), "ind": ind}


# ---------------------------------------------------------------- 规则引擎


def score_bundle(px, ma20, ma50, rsi_d, rsi_4h, fgi, oi_chg, funding, chg24):
    """透明规则打分，返回 (总分, 明细列表)"""
    detail = []
    s = 0.0

    # 1) 趋势结构（±1.0）
    if ma20 and ma50:
        if px > ma20 > ma50:
            s += 1.0
            detail.append(("趋势结构", "+1.0", "价 > MA20 > MA50，多头排列"))
        elif px < ma20 < ma50:
            s -= 1.0
            detail.append(("趋势结构", "-1.0", "价 < MA20 < MA50，空头排列"))
        elif px > ma20:
            s += 0.4
            detail.append(("趋势结构", "+0.4", "站上 MA20，但均线未成多头排列"))
        else:
            s -= 0.4
            detail.append(("趋势结构", "-0.4", "跌破 MA20，均线未成空头排列"))
    # 2) 日线 RSI（±0.5，均值回归）
    if rsi_d is not None:
        if rsi_d < 25:
            s += 0.5
            detail.append(("日线RSI", "+0.5", "RSI {:.1f} 极度超卖，均值回归概率上升".format(rsi_d)))
        elif rsi_d < 35:
            s += 0.2
            detail.append(("日线RSI", "+0.2", "RSI {:.1f} 超卖".format(rsi_d)))
        elif rsi_d > 75:
            s -= 0.5
            detail.append(("日线RSI", "-0.5", "RSI {:.1f} 超买".format(rsi_d)))
        else:
            detail.append(("日线RSI", "0", "RSI {:.1f} 中性区".format(rsi_d)))
    # 3) 情绪 FGI（±0.5，反向）
    if fgi is not None:
        v = fgi["value"]
        if v <= 20:
            s += 0.5
            detail.append(("恐慌贪婪", "+0.5", "FGI {} 极度恐惧，历史统计偏多".format(v)))
        elif v <= 40:
            s += 0.2
            detail.append(("恐慌贪婪", "+0.2", "FGI {} 恐惧".format(v)))
        elif v >= 80:
            s -= 0.5
            detail.append(("恐慌贪婪", "-0.5", "FGI {} 极度贪婪".format(v)))
        else:
            detail.append(("恐慌贪婪", "0", "FGI {} 中性".format(v)))
    # 4) 持仓量（±0.5）
    if oi_chg is not None:
        if oi_chg > 3 and chg24 is not None and chg24 < 0:
            s -= 0.5
            detail.append(("持仓量", "-0.5", "OI 24h {:+.1f}% 且价格下跌 = 增仓下行，空头主导".format(oi_chg)))
        elif oi_chg > 3 and chg24 is not None and chg24 > 0:
            s += 0.5
            detail.append(("持仓量", "+0.5", "OI 24h {:+.1f}% 且价格上涨 = 增仓上行".format(oi_chg)))
        elif oi_chg < -3:
            detail.append(("持仓量", "0", "OI 24h {:+.1f}% 减仓，趋势动能衰减".format(oi_chg)))
        else:
            detail.append(("持仓量", "0", "OI 24h {:+.1f}% 变化有限".format(oi_chg)))
    # 5) 资金费率（±0.3，反向）
    if funding is not None:
        r = funding["rate"]
        if r > 0.03:
            s -= 0.3
            detail.append(("资金费率", "-0.3", "费率 {:+.4f}% 多头拥挤".format(r)))
        elif r < -0.03:
            s += 0.3
            detail.append(("资金费率", "+0.3", "费率 {:+.4f}% 空头拥挤".format(r)))
        else:
            detail.append(("资金费率", "0", "费率 {:+.4f}% 中性".format(r)))
    return s, detail


def verdict(score):
    if score >= 1.0:
        return "偏多", "仓位可给 2~3 成，回踩不破 MA20 加仓"
    if score >= 0.5:
        return "弱偏多", "仓位 1 成试多，跌破 MA20 止损"
    if score <= -1.0:
        return "偏空 / 防御", "仓位 0，反抽到 MA20 附近减仓或做空"
    if score <= -0.5:
        return "弱偏空", "仓位 ≤1 成，不追空，等企稳"
    return "中性", "观望，等方向确认再动"


# ---------------------------------------------------------------- A. 每日加密日报


def report_daily(conn, date_str):
    t = asof(date_str, 7, 30)
    u = ms(t)
    lines = []
    lines.append("# 加密市场日报 · {}".format(t.strftime("%Y-%m-%d")))
    lines.append("")
    lines.append("> 数据还原版｜数据截止 {} CST｜来源：本地 tianji 库（K线/OI/费率/多空比/爆仓/新闻/FGI）｜非当时 LLM 原文".format(t.strftime("%m-%d %H:%M")))
    lines.append("")

    # 全市场涨跌
    chgs = []
    for s in SYMS:
        b = get_bars(conn, s, "4h", u)
        if len(b) < 7:
            continue
        cur = b[-1]["c"]
        prev = b[-7]["c"]
        chgs.append((s, cur, pct(cur, prev)))
    if not chgs:
        return None
    ups = [c for c in chgs if c[2] is not None and c[2] > 0]
    downs = [c for c in chgs if c[2] is not None and c[2] < 0]
    fgi = fgi_block(conn, u)
    avg = sum(c[2] for c in chgs) / len(chgs)

    lines.append("## 市场概况")
    lines.append("")
    lines.append("- 9 个主流标的 24h 平均 **{}**，上涨 {} 个 / 下跌 {} 个".format(fmt_pct(avg), len(ups), len(downs)))
    if fgi:
        lines.append("- 恐慌贪婪指数 **{}（{}）**".format(fgi["value"], fgi["class"]))
    lead = sorted([c for c in chgs if c[2] is not None], key=lambda x: -x[2])
    lines.append("- 最强：{} ｜ 最弱：{}".format(
        "、".join("{} {}".format(c[0], fmt_pct(c[2])) for c in lead[:3]),
        "、".join("{} {}".format(c[0], fmt_pct(c[2])) for c in lead[-3:]),
    ))
    lines.append("")

    # 逐币要点
    lines.append("## 主力标的要点")
    lines.append("")
    lines.append("| 标的 | 现价 | 24h | 日线RSI | MA20 | MA50 | 结构 |")
    lines.append("|---|---|---|---|---|---|---|")
    focus = {}
    for s in ["BTC", "ETH", "SOL"]:
        b = get_bars(conn, s, "4h", u)
        if len(b) < 40:
            continue
        db = daily_bars(b)
        closes = [x["c"] for x in db]
        rsi_d = rsi(closes)
        m20 = ma(closes, 20)
        m50 = ma(closes, 50)
        cur = b[-1]["c"]
        chg = pct(cur, b[-7]["c"]) if len(b) >= 7 else None
        rsi4 = rsi([x["c"] for x in b])
        oi = oi_block(conn, s, u)
        fd = funding_block(conn, s, u)
        lsr = lsr_block(conn, s, u)
        score, detail = score_bundle(cur, m20, m50, rsi_d, rsi4, fgi, oi["chg"] if oi else None, fd, chg)
        v, pos = verdict(score)
        focus[s] = dict(px=cur, chg=chg, rsi_d=rsi_d, rsi4=rsi4, m20=m20, m50=m50,
                        oi=oi, fd=fd, lsr=lsr, score=score, detail=detail, v=v, pos=pos)
        struct = "多头排列" if (m20 and m50 and cur > m20 > m50) else ("空头排列" if (m20 and m50 and cur < m20 < m50) else ("MA20上方" if m20 and cur > m20 else "MA20下方"))
        lines.append("| {} | ${} | {} | {} | {} | {} | {} |".format(
            s, fmt_px(cur), fmt_pct(chg),
            "-" if rsi_d is None else "{:.1f}".format(rsi_d),
            fmt_px(m20), fmt_px(m50), struct))
    lines.append("")

    for s in ["BTC", "ETH", "SOL"]:
        f = focus.get(s)
        if not f:
            continue
        lines.append("### {} 研判（评分 {:+.1f} → {}）".format(s, f["score"], f["v"]))
        lines.append("")
        for name, delta, why in f["detail"]:
            lines.append("- **{}** {}：{}".format(name, delta, why))
        lines.append("- 结论：{}，{}".format(f["v"], f["pos"]))
        lines.append("")

    # 资金面
    lines.append("## 资金面")
    lines.append("")
    for s in ["BTC", "ETH", "SOL"]:
        f = focus.get(s)
        if not f:
            continue
        oi = f["oi"]
        fd = f["fd"]
        lsr = f["lsr"]
        lines.append("- **{}**：OI {}｜24h {}｜费率 {}｜多空账户 {} / {}".format(
            s,
            "${:.2f}B".format(oi["cur"] / 1e9) if oi else "-",
            fmt_pct(oi["chg"]) if oi and oi["chg"] is not None else "-",
            "{:+.4f}%".format(fd["rate"]) if fd else "-",
            "{:.1f}%".format(lsr["long"]) if lsr else "-",
            "{:.1f}%".format(lsr["short"]) if lsr else "-",
        ))
    liq = liq_block(conn, u)
    if liq:
        tl = sum(x["long"] for x in liq) / 1e6
        ts_ = sum(x["short"] for x in liq) / 1e6
        top = liq[0]
        lines.append("- **24h 爆仓**：多单 ${:.0f}M / 空单 ${:.0f}M（多空比 {:.2f}），最痛标的 {}（${:.0f}M）".format(
            tl, ts_, (tl / ts_) if ts_ else 0, top["sym"], (top["long"] + top["short"]) / 1e6))
    lines.append("")

    # 消息面
    nb = news_block(conn, u, 24, 3)
    if nb:
        lines.append("## 消息面（影响力排序）")
        lines.append("")
        for n in nb:
            lines.append("- `{}` [{}] {}".format(n["ts"].strftime("%m-%d %H:%M"), n["sent"], n["title"]))
        lines.append("")

    # 操作建议
    btc = focus.get("BTC")
    if btc:
        lines.append("## 今日操作建议")
        lines.append("")
        lines.append("- BTC 评分 **{:+.1f}** → **{}**；{}".format(btc["score"], btc["v"], btc["pos"]))
        if fgi and fgi["value"] <= 20:
            lines.append("- 处于极度恐惧区间，任何多头仓位按 3 折执行，禁止满仓抄底")
        lines.append("- 纪律：单笔风险 ≤ 账户 1%，止损必须预设，不在超卖区追空、不在恐慌期梭哈")
        lines.append("")
    lines.append("---")
    lines.append("⚠️ 风险提示：本报告为历史数据还原，仅用于补齐记录与复盘，不构成投资建议。")
    return "\n".join(lines)


# ---------------------------------------------------------------- B. 每日美联储动向


FED_KW = ["Fed", "FOMC", "Powell", "美联储", "鲍威尔", "加息", "降息", "通胀", "CPI", "PCE", "非农", "国债", "美元指数", "美债"]


def report_fed(conn, w1, date_str):
    t = asof(date_str, 0, 30)
    u = ms(t)
    snap = macro_snapshot(w1, u)
    lines = []
    lines.append("# 每日美联储动向 · {}".format(t.strftime("%Y-%m-%d")))
    lines.append("")
    lines.append("> 数据还原版｜数据截止 {} CST｜来源：本地宏观缓存（FRED/CNN FGI/稳定币/宽度）+ 本地新闻库｜非当时 LLM 原文".format(t.strftime("%m-%d %H:%M")))
    lines.append("")
    if not snap:
        lines.append("（该时点无宏观缓存，无法还原）")
        return "\n".join(lines)

    ind = snap["ind"]

    def g(k):
        return ind.get(k)

    lines.append("## 宏观仪表盘")
    lines.append("")
    lines.append("| 指标 | 数值 | 指标日期 | 状态 |")
    lines.append("|---|---|---|---|")
    order = ["VIXCLS", "BAMLH0A0HYM2", "T10Y2Y", "DTWEXBGS", "WALCL", "M2_YOY", "cnn_fng", "STABLECOIN", "WIDTH50", "BTC_QQQ"]
    names = {"VIXCLS": "VIX 恐慌指数", "BAMLH0A0HYM2": "HY 信用利差", "T10Y2Y": "10Y-2Y 利差",
             "DTWEXBGS": "美元指数(广义)", "WALCL": "美联储资产负债表", "M2_YOY": "M2 同比",
             "cnn_fng": "CNN 恐惧贪婪", "STABLECOIN": "稳定币总供应", "WIDTH50": "50DMA 上方占比", "BTC_QQQ": "BTC⇄纳指相关性"}
    for k in order:
        i = g(k)
        if not i:
            continue
        lines.append("| {} | {} {} | {} | {} |".format(names.get(k, k), i.get("value"), i.get("unit") or "", i.get("date") or "-", i.get("state") or "-"))
    lines.append("")
    lines.append("- 流动性综合评分 **{}（{}）**，满分 100，越高越偏风险资产".format(snap["composite"], snap["state"]))
    lines.append("")

    # 规则解读
    lines.append("## 解读（规则推导）")
    lines.append("")
    vix = g("VIXCLS")
    hy = g("BAMLH0A0HYM2")
    dxy = g("DTWEXBGS")
    yc = g("T10Y2Y")
    walcl = g("WALCL")
    if vix:
        v, pv = vix.get("value"), vix.get("prev")
        if pv is not None and v is not None:
            if v > pv:
                lines.append("- VIX {} → 上升，避险情绪升温，压制高久期资产".format(v))
            elif v < pv:
                lines.append("- VIX {} → 回落，风险偏好边际修复".format(v))
    if hy:
        v, pv = hy.get("value"), hy.get("prev")
        if v is not None and pv is not None:
            lines.append("- HY 信用利差 {}{}，{}".format(v, "%", "走阔=信用风险抬头" if v > pv else "收窄=信用环境改善"))
    if yc:
        v = yc.get("value")
        if v is not None:
            lines.append("- 10Y-2Y {}{}，{}".format(v, "", "仍倒挂，衰退预警未解除" if v < 0 else "已转正，曲线正常化"))
    if dxy:
        v, pv = dxy.get("value"), dxy.get("prev")
        if v is not None and pv is not None:
            lines.append("- 美元指数 {}，{}".format(v, "走强，压制非美与贵金属" if v > pv else "走弱，利好风险资产"))
    if walcl:
        lines.append("- 美联储资产负债表 {}{}，{}".format(walcl.get("value"), "万亿美元", walcl.get("signal") or ""))
    lines.append("")

    nb = news_block(conn, u, 24, 5, FED_KW)
    lines.append("## 相关快讯（过去 24h，本地新闻库关键词命中）")
    lines.append("")
    if nb:
        for n in nb:
            lines.append("- `{}` {}".format(n["ts"].strftime("%m-%d %H:%M"), n["title"]))
    else:
        lines.append("- 过去 24h 本地新闻库无美联储关键词命中（该源以加密快讯为主，宏观快讯覆盖有限）")
    lines.append("")
    lines.append("---")
    lines.append("⚠️ 说明：本报告由历史缓存与本地新闻还原，宏观事件解读粒度弱于原始 LLM 版，仅作记录补齐。")
    return "\n".join(lines)


# ---------------------------------------------------------------- C. 美股开盘播报


YAHOO = "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=6mo&interval=1d"
US_SYMS = [("^NDX", "纳指100"), ("^GSPC", "标普500"), ("^DJI", "道指"), ("^RUT", "罗素2000"),
           ("^VIX", "VIX"), ("^TNX", "10Y美债收益率"),
           ("NVDA", "英伟达"), ("AMD", "AMD"), ("MU", "美光"), ("SNDK", "闪迪"),
           ("INTC", "英特尔"), ("TSM", "台积电"), ("AVGO", "博通")]


def yahoo_series(sym):
    os.makedirs(CACHE, exist_ok=True)
    safe = sym.replace("^", "_").replace("/", "_")
    fp = os.path.join(CACHE, safe + ".json")
    if os.path.exists(fp) and time.time() - os.path.getmtime(fp) < 86400:
        with open(fp) as f:
            return json.load(f)
    req = urllib.request.Request(YAHOO.format(urllib.parse.quote(sym)), headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            data = json.load(r)
    except Exception as e:
        return {"error": str(e)}
    with open(fp, "w") as f:
        json.dump(data, f)
    return data


def yahoo_daily(sym):
    d = yahoo_series(sym)
    if "error" in d:
        return None, d["error"]
    try:
        r = d["chart"]["result"][0]
        ts = r["timestamp"]
        cl = r["indicators"]["quote"][0]["close"]
        out = []
        for i, tt in enumerate(ts):
            if cl[i] is None:
                continue
            dt = datetime.fromtimestamp(tt, timezone.utc).astimezone(timezone(timedelta(hours=-5)))
            out.append((dt.strftime("%Y-%m-%d"), float(cl[i])))
        return out, None
    except Exception as e:
        return None, str(e)


def report_usopen(date_str, cache_only=False):
    """date_str 为播报日（CST）。用前一交易日收盘还原，明确标注。"""
    t = asof(date_str, 21, 30)
    prev_day = (t - timedelta(days=1)).strftime("%Y-%m-%d")
    lines = []
    lines.append("# 美股开盘播报 · {}".format(t.strftime("%Y-%m-%d")))
    lines.append("")
    lines.append("> 数据还原版｜该时点原报告依赖盘前实时报价（历史不可回溯），此处改用**前一交易日收盘**数据还原｜来源：Yahoo Finance 日线")
    lines.append("")
    rows, errs = [], []
    for sym, name in US_SYMS:
        ser, err = yahoo_daily(sym)
        if not ser:
            errs.append("{}: {}".format(sym, err))
            continue
        # 找 <= prev_day 的最后一根
        cand = [x for x in ser if x[0] <= prev_day]
        if len(cand) < 2:
            continue
        last_d, last_c = cand[-1]
        prev_c = cand[-2][1]
        rows.append(dict(sym=sym, name=name, d=last_d, c=last_c, chg=pct(last_c, prev_c),
                         ma5=ma([x[1] for x in cand], 5)))
    if not rows:
        lines.append("（无法获取行情：{}）".format("; ".join(errs) or "未知"))
        return "\n".join(lines)

    lines.append("## 一、指数（{} 收盘）".format(rows[0]["d"]))
    lines.append("")
    for r in rows:
        if r["sym"].startswith("^") and r["sym"] not in ("^VIX", "^TNX"):
            lines.append("- {} **{}** ｜ {}".format(r["name"], fmt_px(r["c"]), fmt_pct(r["chg"])))
    vix = [r for r in rows if r["sym"] == "^VIX"]
    tnx = [r for r in rows if r["sym"] == "^TNX"]
    if vix:
        lines.append("- VIX **{:.2f}** ｜ {}".format(vix[0]["c"], fmt_pct(vix[0]["chg"])))
    if tnx:
        lines.append("- 10Y 美债收益率 **{:.3f}%** ｜ {}".format(tnx[0]["c"], fmt_pct(tnx[0]["chg"])))
    lines.append("")
    lines.append("## 二、权重与存储链个股")
    lines.append("")
    lines.append("| 标的 | 收盘 | 日涨跌 | 5日均 |")
    lines.append("|---|---|---|---|")
    for r in rows:
        if r["sym"].startswith("^"):
            continue
        lines.append("| {} {} | {} | {} | {} |".format(r["name"], r["sym"], fmt_px(r["c"]), fmt_pct(r["chg"]), fmt_px(r["ma5"])))
    lines.append("")

    # 规则结论
    ndx = [r for r in rows if r["sym"] == "^NDX"]
    dji = [r for r in rows if r["sym"] == "^DJI"]
    lines.append("## 三、结构判读（规则）")
    lines.append("")
    if ndx and dji:
        if ndx[0]["chg"] is not None and dji[0]["chg"] is not None:
            if ndx[0]["chg"] < dji[0]["chg"] - 0.5:
                lines.append("- 纳指明显弱于道指（{} vs {}），科技/成长承压，资金偏防御".format(fmt_pct(ndx[0]["chg"]), fmt_pct(dji[0]["chg"])))
            elif ndx[0]["chg"] > dji[0]["chg"] + 0.5:
                lines.append("- 纳指强于道指（{} vs {}），风险偏好集中在科技权重".format(fmt_pct(ndx[0]["chg"]), fmt_pct(dji[0]["chg"])))
            else:
                lines.append("- 指数同步波动，无明显风格分化")
    semi = [r for r in rows if r["sym"] in ("NVDA", "AMD", "MU", "SNDK", "INTC", "TSM", "AVGO")]
    if semi:
        dn = [r for r in semi if r["chg"] is not None and r["chg"] < 0]
        lines.append("- 半导体/存储链 {}/{} 下跌，{}".format(
            len(dn), len(semi), "板块整体走弱，注意周期见顶风险" if len(dn) >= len(semi) * 0.7 else "板块分化"))
    if vix and vix[0]["c"] is not None:
        v = vix[0]["c"]
        lvl = "低位（自满）" if v < 15 else ("中性" if v < 20 else ("偏高" if v < 30 else "恐慌"))
        lines.append("- VIX {:.2f} → {}".format(v, lvl))
    lines.append("")
    lines.append("## 四、操作提示（规则）")
    lines.append("")
    lines.append("- 本还原版不含当时盘前异动与消息面（历史盘前数据不可回溯），仅可作**收盘结构参考**")
    lines.append("- 若前一交易日科技股放量下跌，次日盘前反弹多为超跌修复，不等于趋势反转")
    lines.append("- 仓位纪律：VIX > 20 时单笔不超过账户 3%，事件夜（财报/FOMC/CPI）不留重仓过夜")
    lines.append("")
    if errs:
        lines.append("- 取数失败：{}".format("; ".join(errs)))
        lines.append("")
    lines.append("---")
    lines.append("⚠️ 风险提示：本播报为历史收盘数据还原，缺失当时的盘前快照与实时消息面，不可当作当日实盘建议。")
    return "\n".join(lines)


# ---------------------------------------------------------------- D. 每周美联储事件预警


def report_weekly(conn, w1, date_str):
    t = asof(date_str, 23, 0)
    u = ms(t)
    snap = macro_snapshot(w1, u)
    week_ago = macro_snapshot(w1, u - 7 * 86400 * 1000)
    lines = []
    lines.append("# 每周美联储事件预警 · {}".format(t.strftime("%Y-%m-%d")))
    lines.append("")
    lines.append("> 数据还原版｜数据截止 {} CST｜来源：本地宏观缓存 + 本地新闻库｜原任务依赖经济日历（本地无此数据源）".format(t.strftime("%m-%d %H:%M")))
    lines.append("")
    if not snap:
        lines.append("（该时点无宏观缓存，无法还原）")
        return "\n".join(lines)
    lines.append("## 一、本周宏观变化")
    lines.append("")
    lines.append("| 指标 | 本周 | 上周 | 变化 |")
    lines.append("|---|---|---|---|")
    names = {"VIXCLS": "VIX", "BAMLH0A0HYM2": "HY 利差", "T10Y2Y": "10Y-2Y", "DTWEXBGS": "美元指数", "WALCL": "Fed 资产负债表", "cnn_fng": "CNN 恐慌贪婪", "STABLECOIN": "稳定币供应", "BTC_QQQ": "BTC-纳指相关性"}
    for k, nm in names.items():
        a = snap["ind"].get(k)
        b = week_ago["ind"].get(k) if week_ago else None
        if not a:
            continue
        av = a.get("value")
        bv = b.get("value") if b else None
        d = "{:+.2f}".format(av - bv) if (av is not None and bv is not None) else "-"
        lines.append("| {} | {} | {} | {} |".format(nm, av, bv if bv is not None else "-", d))
    lines.append("")
    lines.append("- 流动性综合评分：本周 **{}** ／ 上周 **{}**".format(snap["composite"], week_ago["composite"] if week_ago else "-"))
    lines.append("")
    lines.append("## 二、本周美联储相关快讯")
    lines.append("")
    nb = news_block(conn, u, 24 * 7, 6, FED_KW)
    if nb:
        for n in nb:
            lines.append("- `{}` {}".format(n["ts"].strftime("%m-%d %H:%M"), n["title"]))
    else:
        lines.append("- 本地新闻库无命中")
    lines.append("")
    lines.append("## 三、下周关注（缺少经济日历数据源，仅给规则清单）")
    lines.append("")
    lines.append("- FOMC 会议与点阵图（每年 8 次，需查官方日历确认具体日期）")
    lines.append("- CPI / PCE / 非农 发布窗口（月初与月中）")
    lines.append("- 美联储主席与票委公开讲话（关注措辞从『维持』转向『调整』的拐点）")
    lines.append("")
    lines.append("> 说明：原任务的『事件预警』依赖外部经济日历，本机无该数据源，故此处只做宏观状态与快讯汇总，不编造具体事件时间。")
    lines.append("")
    lines.append("⚠️ 风险提示：本报告为数据还原，不构成投资建议。")
    return "\n".join(lines)


# ---------------------------------------------------------------- 主流程


DAILY = ["2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25",
         "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30",
         "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]
FEDDATES = ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26",
            "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01",
            "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]
USOPEN = ["2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26",
          "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03",
          "2026-12-04", "2026-12-05"]
WEEKLY = ["2026-11-22", "2026-11-29"]


def write(sub, name, text):
    d = os.path.join(OUT, sub)
    os.makedirs(d, exist_ok=True)
    fp = os.path.join(d, name + ".md")
    with open(fp, "w", encoding="utf-8") as f:
        f.write(text)
    return fp


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else "all"
    conn = sqlite3.connect("file:{}?mode=ro".format(TIANJI), uri=True)
    w1 = sqlite3.connect("file:{}?mode=ro".format(W1DB), uri=True)
    made = []

    if only in ("all", "daily"):
        for d in DAILY:
            txt = report_daily(conn, d)
            if txt:
                made.append(write("daily", d, txt))
                print("[daily] " + d)
    if only in ("all", "fed"):
        for d in FEDDATES:
            txt = report_fed(conn, w1, d)
            if txt:
                made.append(write("fed", d, txt))
                print("[fed] " + d)
    if only in ("all", "usopen"):
        for d in USOPEN:
            txt = report_usopen(d)
            if txt:
                made.append(write("usopen", d, txt))
                print("[usopen] " + d)
    if only in ("all", "weekly"):
        for d in WEEKLY:
            txt = report_weekly(conn, w1, d)
            if txt:
                made.append(write("weekly", d, txt))
                print("[weekly] " + d)

    idx = ["# 拖欠分析补全台账", "", "生成时间：{} CST".format(datetime.now(CST).strftime("%Y-%m-%d %H:%M")), ""]
    idx.append("| 类型 | 期数 | 目录 |")
    idx.append("|---|---|---|")
    for sub, label in [("daily", "每日加密日报"), ("fed", "每日美联储动向"), ("usopen", "美股开盘播报"), ("weekly", "每周美联储事件预警")]:
        d = os.path.join(OUT, sub)
        n = len([x for x in os.listdir(d) if x.endswith(".md")]) if os.path.isdir(d) else 0
        idx.append("| {} | {} | `data/backfill/{}` |".format(label, n, sub))
    idx.append("")
    idx.append("口径说明：全部为本机数据还原，非当时 LLM 原文；每篇文首标注数据截止时刻与来源。")
    made.append(write("", "INDEX", "\n".join(idx)))
    print("完成，共 {} 个文件".format(len(made)))


if __name__ == "__main__":
    main()
