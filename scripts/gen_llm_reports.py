#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 backfill/ 下的「规则还原版」交给 deepseek-v4-flash 重写成原始风格的报告。
输入数据仍严格来自当日数据摘要（规则版里已带完整数字），不引入任何外部事实。
输出：data/backfill_llm/<type>/<date>.md
"""

import json
import os
import re
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(BASE, "data", "backfill")
DST = os.path.join(BASE, "data", "backfill_llm")
ENVFILE = os.path.join(BASE, ".env")

MODEL = "deepseek-v4-flash"
API = "https://api.deepseek.com/chat/completions"


def load_key():
    keys = []
    for line in open(ENVFILE, encoding="utf-8"):
        m = re.match(r"^\s*(DEEPSEEK_KEY_A|DEEPSEEK_KEY_B)\s*=\s*(.+)$", line)
        if m:
            keys.append(m.group(1) + ":" + m.group(2).strip())
    return keys


KEYS = load_key()

HEADERS = {
    "daily": (
        "你是加密市场量化分析师，为「William 量化看板 W1」补写 2026 年 11 月下旬至 12 月初缺失的每日市场日报。\n"
        "下面给你的是当日 07:30 之前系统采集到的真实数据摘要（规则引擎已算出，数字全部可信）。\n"
        "要求：\n"
        "1. 只用摘要里出现过的数字，严禁编造任何新数字、新价格、新事件。\n"
        "2. 中文，400 字以内，结构：市场概况 / BTC 行情要点 / ETH·SOL 要点 / 资金面 / 消息面 / 今日操作建议 / 风险提示。\n"
        "3. 判断要有依据，措辞克制，用「观察/等待/防守」，不要说「建议投资」。\n"
        "4. 直接输出正文，不要解释你在做什么，不要用 markdown 标题符号。"
    ),
    "fed": (
        "你是宏观研究员，为「William 量化看板 W1」补写缺失的每日美联储动向简报。\n"
        "下面给你的是当日 00:30 之前的宏观指标快照与本地新闻库里命中的美联储相关快讯。\n"
        "要求：\n"
        "1. 只用摘要里的数字和快讯，严禁编造讲话内容、会议日期或市场定价。\n"
        "2. 中文，350 字以内，结构：【动向】要点罗列 /【解读】2-3 条传导逻辑 /【提示】观察重点。\n"
        "3. 若快讯稀少，就据实说明「本地新闻源该时段命中有限」，不要凑字数。\n"
        "4. 直接输出正文，不要解释过程。"
    ),
    "usopen": (
        "你是美股交易员助理，为「William 量化看板 W1」补写缺失的美股开盘播报。\n"
        "注意：下面是前一交易日的真实收盘数据（原报告用的是盘前实时价，历史不可回溯，所以只能用收盘还原）。\n"
        "要求：\n"
        "1. 只用摘要里的数字，严禁编造盘前异动、财报内容、消息面事件。\n"
        "2. 中文，350 字以内，结构：指数收盘 / 权重与存储链个股 / 结构判读 / 操作提示 / 风险提示。\n"
        "3. 明确写出「基于前一交易日收盘」，不要假装是盘前快照。\n"
        "4. 直接输出正文，不要解释过程。"
    ),
    "weekly": (
        "你是宏观研究员，为「William 量化看板 W1」补写缺失的每周美联储事件预警。\n"
        "下面给你的是本周与上周的宏观指标对比，以及本地新闻库的本周相关快讯。\n"
        "要求：\n"
        "1. 只用摘要里的数字和快讯；本机没有经济日历数据源，严禁编造 FOMC/CPI 的具体日期。\n"
        "2. 中文，350 字以内，结构：本周宏观变化 / 关键快讯 / 下周需要盯的变量（只写变量类型，不写具体日期）。\n"
        "3. 直接输出正文，不要解释过程。"
    ),
}


def call(prompt, payload):
    body = json.dumps({
        "model": MODEL,
        "messages": [
            {"role": "system", "content": prompt},
            {"role": "user", "content": payload},
        ],
        "temperature": 0.4,
        "max_tokens": 1600,
    }).encode("utf-8")

    last = None
    for item in KEYS:
        name, key = item.split(":", 1)
        req = urllib.request.Request(API, data=body, headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
        })
        for attempt in range(2):
            try:
                with urllib.request.urlopen(req, timeout=90) as r:
                    d = json.load(r)
                    txt = d["choices"][0]["message"]["content"].strip()
                    usage = d.get("usage") or {}
                    return txt, usage, name
            except Exception as e:
                last = "{}: {}".format(name, e)
                time.sleep(2)
    raise RuntimeError("all keys failed: " + str(last))


def clean(md):
    """从规则版 markdown 提取数据部分（去掉标题与免责声明，保留全部数字）"""
    lines = []
    for ln in md.split("\n"):
        if ln.startswith("# "):
            continue
        if "数据还原版" in ln and ln.startswith(">"):
            continue
        if ln.strip().startswith("⚠️"):
            continue
        if ln.strip() == "---":
            continue
        lines.append(ln)
    return "\n".join(lines).strip()


def main():
    total_tok = 0
    made = 0
    for typ, prompt in HEADERS.items():
        sdir = os.path.join(SRC, typ)
        ddir = os.path.join(DST, typ)
        if not os.path.isdir(sdir):
            continue
        os.makedirs(ddir, exist_ok=True)
        for fn in sorted(os.listdir(sdir)):
            if not fn.endswith(".md"):
                continue
            date = fn[:-3]
            out = os.path.join(ddir, fn)
            if os.path.exists(out) and os.path.getsize(out) > 200:
                print("skip", typ, date)
                continue
            md = open(os.path.join(sdir, fn), encoding="utf-8").read()
            payload = "日期：{}\n\n当日数据摘要：\n{}".format(date, clean(md)[:6000])
            try:
                txt, usage, key = call(prompt, payload)
            except Exception as e:
                print("FAIL", typ, date, e)
                continue
            t = usage.get("total_tokens") or 0
            total_tok += t
            head = "<!-- 生成：deepseek-v4-flash / {} / {} tokens / 数据源：w1 本地库当日摘要 -->\n".format(key, t)
            title = {"daily": "加密市场日报", "fed": "每日美联储动向",
                     "usopen": "美股开盘播报", "weekly": "每周美联储事件预警"}[typ]
            body = "{}\n\n# {} · {}\n\n{}\n\n---\n> 本报告由 AI 基于当日本地数据摘要生成（补齐历史欠账），数字未改动，叙述为模型撰写。\n".format(head, title, date, txt)
            open(out, "w", encoding="utf-8").write(body)
            made += 1
            print("ok", typ, date, t)
            time.sleep(1.0)
    print("完成 {} 篇，累计 {} tokens".format(made, total_tok))


if __name__ == "__main__":
    main()
