const { debug, warn, info, error } = require('./log');
// API 路由：全部 JSON，含 data_ts 与 stale 标记；前端只读本地库，永不穿透打上游
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');
const { store, staleOf, ageSec } = require('./store');
const { GLOSSARY, CAT_NAMES } = require('./glossary');
const quizLib = require('./quiz');
const { getCached, collectNews } = require("./news");
const { buildEngineSnapshot, JOBS } = require('./collectors');
const { kvGet } = require('./db');
const { vipOf, findSession, ADMIN_COOKIE, USER_COOKIE } = require('./auth');

const PKG = require('../package.json');
const STARTED = Date.now();

// ===== 权威 BTC 市值占比口径（2026-12-07 v6.2.3 统一）=====
// 全系统「btc_dominance / BTC 占比」只表示市值占比（CoinGecko 口径，约 54%），
// 唯一数据源 = market_global 实时库；无该库时回退 William 归档；再无则返回 null。
// 绝不再用 BTC OI/总 OI（那是 OI 份额，约 45%，语义完全不同）兜底——此前混淆即源于此。
function btcMarketDominance(db, ocd) {
  try {
    const mg = require('./market_global').getCurrent(db);
    if (mg && typeof mg.btc_dom_pct === 'number' && isFinite(mg.btc_dom_pct)) return mg.btc_dom_pct;
  } catch (e) { /* 库未就绪则回退归档 */ }
  if (ocd && typeof ocd.btc_dominance === 'number' && isFinite(ocd.btc_dominance)) return ocd.btc_dominance;
  return null;
}

// 通用 TTL 内存缓存：同一 key 在窗口内只执行一次真实计算/外部请求
const ttlCache = new Map();
function withCache(key, ttlMs, fn) {
  const hit = ttlCache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return Promise.resolve(hit.value);
  return Promise.resolve(fn()).then(v => {
    ttlCache.set(key, { ts: Date.now(), value: v });
    return v;
  });
}

// 指纹只随部署变化，缓存 60s 避免每次 /api/version 都读文件+sha256
let fpCache = null;
function dashboardFingerprint() {
  const now = Date.now();
  if (fpCache && now - fpCache.ts < 60000) return fpCache.value;
  const dir = path.join(__dirname, '..', 'public');
  const read = (name) => {
    try {
      const buf = fs.readFileSync(path.join(dir, name));
      return { bytes: buf.length, sha256_16: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) };
    } catch (e) { return null; }
  };
  const index = read('index.html') || { bytes: 0, sha256_16: null };
  const js = read('app.js');
  const css = read('app.css');
  // 2026-10-31：旧判定只看 index.html >=50KB，但前端是「薄壳 index + 外部 app.js」，
  // 薄壳永远 4KB → is_full_terminal 恒为 false，部署验收与监控都在误报。
  // 改为按「壳 + 主资源」总字节与 app.js 体积判定。
  const total = index.bytes + (js ? js.bytes : 0) + (css ? css.bytes : 0);
  const value = {
    exists: index.bytes > 0,
    bytes: index.bytes,
    sha256_16: index.sha256_16,
    app_js: js ? { bytes: js.bytes, sha256_16: js.sha256_16 } : null,
    app_css: css ? { bytes: css.bytes, sha256_16: css.sha256_16 } : null,
    total_bytes: total,
    is_full_terminal: index.bytes >= 4000 && !!js && js.bytes >= 100000
  };
  fpCache = { ts: now, value };
  return value;
}

function registerRoutes(app, ctx, auth) {
  const { db, env } = ctx;
  // 幂等加列：orig_stop 保存原始止损（T1保本/移动止损覆盖 stop 前备份），供历史标注
  try { db.prepare("ALTER TABLE signal_track ADD COLUMN orig_stop REAL").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE signal_track ADD COLUMN reasoning_json TEXT").run(); } catch (e) {}
  try { db.prepare("ALTER TABLE signal_track ADD COLUMN self_review TEXT").run(); } catch (e) {}
  const { requireAuth, requireVip, requireAdmin, requireCardOwner } = auth;
  // 2026-10-21: 实盘策略层已移除；保留研究/回测/监测。
  app.use(['/api/unified', '/api/strategy', '/api/okx', '/api/signal', '/api/positions', '/api/equity', '/api/track', '/api/live'], (req, res) => {
    res.status(410).json({ ok: false, error: 'strategy_layer_removed', hint: '实盘策略层已移除；研究与回测框架保留' });
  });
  const wrap = (fn) => (req, res, next) => { try { const r = fn(req, res, next); if (r && typeof r.then === 'function') r.catch(e => { error('[api]', req.path, e.message); res.status(500).json({ ok: false, error: 'internal', message: e.message }); }); } catch (e) { error('[api]', req.path, e.message); res.status(500).json({ ok: false, error: 'internal', message: e.message }); } };

  /* ---------------- 公开 ---------------- */
  // 2026-10-31 精度层公开接口：价格多源加权 / 多空比三口径（可复算、可审计）
  app.get('/api/precision/price', wrap((req, res) => {
    const P = require('./precision');
    const symbols = String(req.query.symbols || 'BTC,ETH').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
    res.json(Object.assign({ ok: true }, P.priceSnapshot(db, symbols)));
  }));
  app.get('/api/precision/lsr', wrap((req, res) => {
    const P = require('./precision');
    const symbol = String(req.query.symbol || 'BTC').toUpperCase().replace(/USDT$/, '');
    const all = req.query.all === '1';
    if (all) {
      const syms = String(req.query.symbols || 'BTC,ETH,SOL,BNB').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
      return res.json({ ok: true, as_of: Math.floor(Date.now() / 1000), symbols: P.lsrSnapshotAll(db, syms) });
    }
    res.json(Object.assign({ ok: true }, P.lsrSnapshot(db, symbol)));
  }));

  // 山寨异动/热门榜（2026-10-31）
  app.get('/api/alt-radar', wrap((req, res) => {
    res.json(require('./alt_radar').status(db));
  }));

  // 两个 Coinglass 源的职责与选源状态（2026-10-31）
  app.get('/api/sources', (req, res) => {
    res.json(require('./source_router').status(db));
  });

  // 进程/资源/DB 轻量性能快照（2026-10-31 新增；此前 /api/perf 404）
  app.get('/api/perf', (req, res) => {
    const os = require('os');
    const m = process.memoryUsage();
    const dbFile = path.join(__dirname, '..', 'data', env.SMOKE === '1' ? 'w1-smoke.db' : 'w1.db');
    let dbBytes = 0, walBytes = 0;
    try { dbBytes = fs.statSync(dbFile).size; } catch (e) {}
    try { walBytes = fs.statSync(dbFile + '-wal').size; } catch (e) {}
    const cpu = process.cpuUsage();
    res.json({
      ok: true,
      name: 'william-quant-board-w1',
      version: PKG.version,
      pid: process.pid,
      node: process.version,
      uptime_sec: Math.round(process.uptime()),
      rss_mb: Math.round(m.rss / 1048576),
      heap_used_mb: Math.round(m.heapUsed / 1048576),
      heap_total_mb: Math.round(m.heapTotal / 1048576),
      external_mb: Math.round(m.external / 1048576),
      cpu_user_ms: Math.round(cpu.user / 1000),
      cpu_system_ms: Math.round(cpu.system / 1000),
      loadavg: os.loadavg().map(x => +x.toFixed(2)),
      free_mem_mb: Math.round(os.freemem() / 1048576),
      db_mb: +(dbBytes / 1048576).toFixed(1),
      wal_mb: +(walBytes / 1048576).toFixed(1),
      cg_rpm: kvGet(db, 'cg:rpm', null),
      cg_key_cooling: ctx.cg.isKeyCoolingDown(),
      db_timeout_ms: db.pragma('busy_timeout', { simple: true }),
      as_of: Math.floor(Date.now() / 1000)
    });
  });

  app.get('/api/version', (req, res) => {
    res.json({
      ok: true,
      name: 'william-quant-board-w1',
      version: PKG.version,
      dashboard_html: dashboardFingerprint(),
      uptime_sec: Math.round((Date.now() - STARTED) / 1000)
    });
  });

  /* ---------------- 统一信号引擎（指标战绩=实盘，v1.0） ---------------- */
  // 状态查询：当前统一引擎判断 + 最新实盘单（未登录仅返回 locked 标记，判断详情会员可见）
  app.get('/api/unified/status', wrap((req, res) => {
    const eng = require('./experience_engine');
    const symbol = String(req.query.symbol || 'BTC').toUpperCase();
    const sess = findSession(db, req.cookies[USER_COOKIE], 'user');
    const authed = !!sess;
    const st = eng.liveStatus(db, symbol);
    // 实时价（w1.db prices 表）
    try { const lp = db.prepare("SELECT price FROM prices WHERE symbol=? ORDER BY ts DESC LIMIT 1").get(symbol); st.live_price = lp ? lp.price : null; } catch (e) { debug('[routes] live_price err:', e.message); }
    if (!authed) { st.locked = true; st.judge = null; st.order = null; st.open = null; }
    else { st.locked = false; }
    res.json(st);
  }));
  // 开单（会员专属）：统一引擎当前判断 → 限价挂单写入 signal_track
  app.post('/api/unified/place', requireVip, wrap((req, res) => {
    const eng = require('./experience_engine');
    const r = eng.placeLiveOrder(db, { symbol: String((req.body || {}).symbol || 'BTC').toUpperCase() });
    res.json(r);
  }));
  // 当前持仓（会员专属）：统一引擎开的 OPEN 单
  app.get('/api/unified/positions', requireVip, wrap((req, res) => {
    const rows = db.prepare("SELECT * FROM signal_track WHERE status='OPEN' ORDER BY id DESC LIMIT 20").all();
    res.json({ ok: true, rows });
  }));

  /* ---------------- OKX 实盘（交易信号选项卡） ---------------- */
  // 账户状态：余额 + 实际持仓（未配置 key 时返回 connected:false 占位）
  // 策略实盘状态：三策略引擎都在运行，但实盘接入唯一（互斥）
  app.get('/api/strategy/status', requireVip, wrap((req, res) => {
    const live = (() => { try { const r = db.prepare("SELECT value FROM kv WHERE key='live_strategy'").get(); return r ? r.value : 'alpha1'; } catch (e) { return 'alpha1'; } })();
    const hasCron = (() => { try { const out = require('child_process').execSync('crontab -l | grep alpha1_live', { shell: '/bin/bash' }); return out.toString().length > 0; } catch (e) { return false; } })();
    const betaAuto = (() => { try { const r = db.prepare("SELECT value FROM kv WHERE key='beta:auto'").get(); return r ? r.value === '1' : false; } catch (e) { return false; } })();
    const strategies = {
      beta1:  { running: betaAuto, live: live === 'beta1',  desc: '方向引擎 · 中低频趋势' },
      alpha1: { running: hasCron,  live: live === 'alpha1', desc: '布林双模 · 中高频' },
      alpha2: { running: false,    live: live === 'alpha2', desc: '激进提现 · 回测研究' }
    };
    res.json({ ok: true, live, strategies });
  }));
  // 切换实盘策略（互斥：切换前自动停旧）
  app.post('/api/strategy/switch', requireAdmin, wrap(async (req, res) => {
    const target = String((req.body || {}).strategy || '');
    if (!['beta1', 'alpha1', 'alpha2'].includes(target)) return res.json({ ok: false, error: '未知策略' });
    if (target === 'alpha2') return res.json({ ok: false, error: 'α2 聚沙暂无实盘模块（回测研究）' });
    const execSync = require('child_process').execSync;
    try {
      try { execSync("crontab -l | grep -v alpha1_live | crontab -", { shell: '/bin/bash', timeout: 10000 }); } catch (e) {}
      db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES('beta:auto','0')").run();
      if (target === 'alpha1') {
        execSync("(crontab -l; echo '*/30 * * * * cd /home/ubuntu/w1-board && node scripts/alpha1_live.js >> /tmp/alpha1_live.log 2>&1') | crontab -", { shell: '/bin/bash', timeout: 10000 });
      } else if (target === 'beta1') {
        db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES('beta:auto','1')").run();
      }
      db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES('live_strategy',?)").run(target);
      info(`[strategy] 实盘策略切换 → ${target}`);
      res.json({ ok: true, live: target, note: target === 'beta1' ? 'β1 已启用（自动开单恢复）' : 'α1 cron 已启用' });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  app.get('/api/okx/status', requireCardOwner, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    try { const st = await okx.accountStatus(db); res.json(Object.assign({ ok: true }, st)); }
    catch (e) { res.json({ ok: false, error: e.message, connected: false }); }
  }));
  // 实际持仓（快捷）
  app.get('/api/okx/positions', requireCardOwner, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    const st = await okx.accountStatus();
    res.json({ ok: true, connected: st.connected, positions: st.positions || [] });
  }));
  // 历史仓位：OKX 真实平仓成交记录（reduceOnly 平仓单，含 pnl/fee）
  app.get('/api/okx/history', requireCardOwner, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    try {
      const r = await okx.getHistory(100, db);
      res.json(r);
    } catch (e) { res.json({ ok: false, error: e.message }); }
  }));
  // 仓位倍数（默认 1.0 = 1:1 跟随策略）
  app.get('/api/okx/mult', requireCardOwner, wrap((req, res) => {
    const okx = require('./okx_executor');
    res.json({ ok: true, mult: okx.getPosMult(db) });
  }));
  app.post('/api/okx/mult', requireCardOwner, wrap((req, res) => {
    const okx = require('./okx_executor');
    const r = okx.setPosMult(db, Number((req.body || {}).mult));
    res.json(r);
  }));
  // 实盘控制全套设置（读）
  app.get('/api/okx/settings', requireCardOwner, wrap((req, res) => {
    const okx = require('./okx_executor');
    res.json({
      ok: true,
      mult: okx.getPosMult(db),
      risk_pct: okx.getRiskPct(db),
      fix_amount: okx.getFixAmount(db),
      hard_stop_pct: okx.getHardStop(db),
      leverage: okx.getLevSetting(db),
      follow_ratio: okx.getFollowRatio(db),
      max_total_lev: okx.getMaxLev(db),
      auto: okx.getAutoOn(db),
      manual_protect: okx.getManualProtect(db)
    });
  }));
  // 实盘控制全套设置（保存）
  app.post('/api/okx/settings', requireVip, wrap((req, res) => {
    const okx = require('./okx_executor');
    const b = req.body || {};
    let err = null;
    if (b.mult != null) { const r = okx.setPosMult(db, Number(b.mult)); if (!r.ok) err = r.error; }
    if (b.risk_pct != null) { const r = okx.setRiskPct(db, Number(b.risk_pct)); if (!r.ok) err = r.error; }
    if (b.fix_amount != null) { const r = okx.setFixAmount(db, Number(b.fix_amount)); if (!r.ok) err = r.error; }
    if (b.hard_stop_pct != null) { const r = okx.setHardStop(db, Number(b.hard_stop_pct)); if (!r.ok) err = r.error; }
    if (b.leverage != null) { const r = okx.setLevSetting(db, Number(b.leverage)); if (!r.ok) err = r.error; }
    if (b.follow_ratio != null) { const r = okx.setFollowRatio(db, Number(b.follow_ratio)); if (!r.ok) err = r.error; }
    if (b.max_total_lev != null) { const r = okx.setMaxLev(db, Number(b.max_total_lev)); if (!r.ok) err = r.error; }
    if (b.manual_protect != null) { okx.setManualProtect(db, !!b.manual_protect); }
    if (err) return res.json({ ok: false, error: err });
    info('[okx] 实盘控制设置已保存: ' + JSON.stringify(b));
    res.json({
      ok: true,
      mult: okx.getPosMult(db), risk_pct: okx.getRiskPct(db),
      fix_amount: okx.getFixAmount(db), hard_stop_pct: okx.getHardStop(db),
      leverage: okx.getLevSetting(db), follow_ratio: okx.getFollowRatio(db), max_total_lev: okx.getMaxLev(db),
      manual_protect: okx.getManualProtect(db)
    });
  }));
  // 智能跟单预览：最新未跟单的 SmartSignal（TIANJI）持仓信号（只读，供界面展示）
  app.get('/api/okx/follow-preview', requireVip, wrap((req, res) => {
    const okx = require('./okx_executor');
    // 最新一条未跟单的 SmartSignal（TIANJI）持仓信号（只读，供界面预览）
    const row = db.prepare("SELECT id, symbol, direction, entry, stop, target1, pos_pct, leverage, notional_usd, pushed_at FROM signal_track WHERE strategy='TIANJI' AND status='OPEN' AND (okx_meta IS NULL OR okx_meta='') ORDER BY id DESC LIMIT 1").get();
    // 方案一（2026-09-01）：所有 OPEN 的 TIANJI 信号单完整列表（含 T2/盈亏比/建议仓位/五维明细），不依赖 OKX 实盘，界面展示
    const signals = db.prepare("SELECT id, symbol, direction, entry, stop, target1, target2, rr, pos_pct, leverage, notional_usd, risk_usd, reasoning_json, msg, status, pushed_at FROM signal_track WHERE strategy='TIANJI' AND status='OPEN' ORDER BY id DESC LIMIT 20").all().map(r => {
      let rz = null; try { rz = JSON.parse(r.reasoning_json || 'null'); } catch (e) {}
      return {
        id: r.id, symbol: r.symbol, direction: r.direction,
        entry: r.entry, stop: r.stop, target1: r.target1, target2: r.target2, rr: r.rr,
        pos_pct: r.pos_pct, leverage: r.leverage, notional_usd: r.notional_usd, risk_usd: r.risk_usd,
        status: r.status, pushed_at: r.pushed_at, msg: r.msg,
        score: rz ? (rz.score != null ? rz.score : null) : null,
        dims: rz ? (rz.dims || null) : null,
        aiVerdict: rz ? (rz.aiVerdict || null) : null,
        aiReason: rz ? (rz.aiReason || null) : null,
        regime: rz && rz.regime ? (rz.regime.regime || null) : null
      };
    });
    res.json({ ok: true, signal: row || null, signals, follow_ratio: okx.getFollowRatio(db), auto: okx.getAutoOn(db) });
  }));

  // 一键平仓（全部持仓）
  app.post('/api/okx/close-all', requireVip, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    const r = await okx.closeAllPositions(db);
    res.json(r);
  }));
  // 单仓平仓
  app.post('/api/okx/close', requireVip, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    const r = await okx.closePosition(String((req.body || {}).instId || 'BTC-USDT-SWAP'));
    res.json(r);
  }));
  // 强制止损（市价平仓离场）
  app.post('/api/okx/force-stop', requireVip, wrap(async (req, res) => {
    const okx = require('./okx_executor');
    const r = await okx.forceStop(db, String((req.body || {}).instId || 'BTC-USDT-SWAP'));
    res.json(r);
  }));
  // 实盘全自动开关（kv: okx:auto）——管理员才能切换，任何人可读状态
  app.get('/api/okx/auto', requireVip, wrap((req, res) => {
    const okx = require('./okx_executor');
    res.json({ ok: true, auto: okx.getAutoOn(db) });
  }));
  app.post('/api/okx/auto', requireVip, wrap((req, res) => {
    const okx = require('./okx_executor');
    const on = !!(req.body || {}).auto;
    okx.setAutoOn(db, on);
    info('[okx] 实盘全自动开关 → ' + (on ? 'ON（信号即下单）' : 'OFF（仅虚拟盘）'));
    res.json({ ok: true, auto: on });
  }));

  /* ---------------- Tab 权限（用户级 bt_open，后台按用户手动开放） ---------------- */
  // 会员查询：当前用户是否有某 tab 权限（登录后调用，key 仅支持 test2020）
  app.get('/api/tab/open', requireAuth, wrap((req, res) => {
    const key = String(req.query.key || 'test2020');
    const open = key === 'test2020' ? (req.user.bt_open ? true : false) : false;
    res.json({ ok: true, key, open });
  }));

  /* ---------------- 方向引擎云端回测（交易信号界面固定） ----------------
   * 参数: { principal: 本金U, mult: 仓位倍数(默认1), stop_pct: 强制止损率% (可选, 覆盖 stop_atr) }
   * 与 dir_prod 锁定参数同口径，跑 2024-01 ~ 现在 */
  app.post('/api/dir/backtest', requireVip, wrap(async (req, res) => {
    const body = req.body || {};
    const principal = Math.min(1000000, Math.max(100, Number(body.principal) || 10000));
    const mult = Math.min(10, Math.max(0.1, Number(body.mult) || 1));
    const stopPct = body.stop_pct != null ? Math.min(6, Math.max(0.5, Number(body.stop_pct))) : null;
    // 策略选择：beta1（β1 御风 稳健）/ alpha1（α1 破浪 v2 布林双模中高频 + 提现）/ alpha2（α2 聚沙 激进提现版）
    const strat = String(body.strategy || 'beta1');
    const btv = strat === 'alpha1' ? require('../scripts/bt_dual.exp') : strat === 'unnamed' ? require('../scripts/bt_unnamed') : require('../scripts/backtest_v4');
    const cfg = strat === 'alpha1' ? {
      risk_pct: 1.0, range_touch_atr: 0.15, range_rsi_lo: 45, range_rsi_hi: 55, range_stop_atr: 1.5,
      range_timeout: 24, range_trail_atr: 1.0, trend_stop_atr: 1.8, trend_t1_rr: 1.5, trend_trail_atr: 1.8,
      trend_timeout: 48, cooldown: 2, dd_fuse: 10, lev_cap: 50, min_r: 0.3, t1_pct: 60,
      withdrawPct: 0.15, withdrawMult: 2, use15mEntry: 1, return_trades: true
    } : strat === 'alpha2' ? {
      entry_th: 2.5, risk_pct: 7, stop_atr: 2.6, t1_rr: 0.8, t1_pct: 60,
      trail_atr: 2.0, time_bars: 10, min_r: 0.5, lev_cap: 50,
      cooldown: 2, cons_only: 1, compound: 1, dd_fuse: 10, use15m: 1,
      withdrawPct: 1, withdrawMult: 1.5, riskBoostScore: 1.3, riskFloor: 4,
      wdMode: 'excess', wdThresh: 0.02, wdExPct: 0.95, return_trades: true
    } : strat === 'unnamed' ? {
      entry_n: 48, exit_n: 18, atr_add: 0.5, max_add: 3, lev: 1.5, hard_stop: 15, adx_min: 18, return_trades: true
    } : {
      entry_th: 3.0, risk_pct: 4.25, stop_atr: 2.8, t1_rr: 0.8, t1_pct: 60,
      trail_atr: 2.5, time_bars: 10, min_r: 0.5, lev_cap: 50,
      cooldown: 3, cons_only: 1, compound: 1, dd_fuse: 6, use15m: 1, return_trades: true
    };
    const eqCurve = [];
    cfg.curve = eqCurve;
    if (stopPct != null) { // 粗略映射：止损率% → stop_atr（按 ATR 平均 1% 估）
      if (strat === 'alpha1') { cfg.range_stop_atr = stopPct / 2.8; cfg.trend_stop_atr = stopPct / 2.8; }
      else cfg.stop_atr = stopPct / 2.8;
    }
    // 时间段：支持 start/end（YYYY-MM-DD），默认全段 2024-01-01 ~ 今天
    const parseDay = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s||'')); return m ? Date.UTC(+m[1], +m[2]-1, +m[3]) : null; };
    const reqStart = parseDay(body.start), reqEnd = parseDay(body.end);
    const avgYCache = avgYCacheGlobal;
    const S = reqStart || Date.UTC(2024, 0, 1);
    const td = new Date(); const E = reqEnd ? reqEnd + 86399999 : Date.UTC(td.getUTCFullYear(), td.getUTCMonth(), td.getUTCDate(), 23, 59);
    try {
      const r = strat === 'alpha1' || strat === 'unnamed' ? btv.run(Object.assign({}, cfg, { startTs: S, endTs: E })) : btv.runBacktest(cfg, S, E);
      // 平均年收益：每年重置 1 万固定本金（不滚仓、含当年提现落袋），各年收益率算术平均
      const avgYKey = strat + '|' + S + '|' + E;
      let avgYearly = avgYCache.get(avgYKey);
      if (avgYearly == null) {
        const y0 = new Date(S).getUTCFullYear(), y1 = new Date(E).getUTCFullYear();
        const rets = [];
        for (let y = y0; y <= y1; y++) {
          const yS = y === y0 ? S : Date.UTC(y, 0, 1);
          const yE = y === y1 ? E : Date.UTC(y + 1, 0, 1) - 1;
          const c2 = Object.assign({}, cfg); delete c2.curve; c2.compound = 0;
          const rr = strat === 'alpha1' || strat === 'unnamed' ? btv.run(Object.assign({}, c2, { startTs: yS, endTs: yE })) : btv.runBacktest(c2, yS, yE);
          const wd = rr.withdrawn_total || 0;
          rets.push(((rr.equity - 10000) + wd) / 10000 * 100);
        }
        avgYearly = +(rets.reduce((a, b) => a + b, 0) / rets.length).toFixed(1);
        avgYCache.set(avgYKey, avgYearly);
        if (avgYCache.size > 200) avgYCache.clear();
      }
      const tl = (r.trade_list || []);
      // 按金额与倍数缩放展示（回测以 10000u 为基准 → 名义等比例）
      const scale = principal / 10000 * mult;
      const summary = {
        trades: r.trades, win_rate: r.win_rate, sharpe: r.sharpe,
        total_ret_pct: r.total_ret_pct, cagr_pct: r.cagr_pct, max_dd_pct: r.max_dd_pct,
        profit_factor: r.profit_factor,
        avg_yearly_return_pct: avgYearly,
        equity: Math.round(r.equity * scale),
        pnl_usd: Math.round((r.equity - 10000) * scale),
        principal, mult, stop_pct: stopPct, scale, strategy: strat,
        withdrawn_total: Math.round(r.withdrawn_total * scale), withdrawn_count: r.withdrawn_count,
        start: new Date(S).toISOString().slice(0,10), end: new Date(E).toISOString().slice(0,10),
        equity_curve: eqCurve.map(p => ({ day: p.day, eq: Math.round(p.eq * scale) }))
      };
      // 每月盈亏
      const byMonth = {};
      for (const t of tl) {
        const mk = (t.day || '').slice(0, 7);
        byMonth[mk] = byMonth[mk] || { n: 0, win: 0, pnl_r: 0 };
        byMonth[mk].n++;
        if (t.status === 'WIN') byMonth[mk].win++;
      }
      // 交易明细：按 scale 缩放盈亏/权益，附收益率
      const scaledTrades = tl.slice(0, 100).map((t, idx) => {
        const eqBefore = idx === 0 ? 10000 : (tl[idx - 1].equity_after || 10000);
        const pnlUsd = Math.round((t.pnl_usd || 0) * scale);
        const eqAfter = Math.round((t.equity_after != null ? t.equity_after : 10000) * scale);
        return {
          day: t.day, dir: t.dir, reason: t.reason, r: t.r, status: t.status,
          entryTs: t.entryTs != null ? t.entryTs : null, exitTs: t.exitTs != null ? t.exitTs : null,
          entry: t.entry, exit: t.exit, stop: t.stop,
          leverage: t.leverage, notional: Math.round((t.notional || 0) * scale),
          margin: Math.round((t.margin || 0) * scale), risk_usd: Math.round((t.risk_usd || 0) * scale),
          share: t.share, mode: t.mode || null, regime: t.regime || null,
          pnl_usd: pnlUsd, equity_after: eqAfter,
          ret_pct: eqBefore > 0 ? +((pnlUsd / (eqBefore * scale)) * 100).toFixed(2) : 0
        };
      });
      res.json({ ok: true, summary, months: Object.keys(byMonth).sort().map(mk => ({ month: mk, ...byMonth[mk] })), trades: scaledTrades });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  // 数据源新鲜度（公开）：让「数据是否显旧」对用户可见 —— 2026-10-12 阶段2
  app.get('/api/health/sources', wrap((req, res) => {
    const { WATCH } = require('./health_guard');
    const now = Math.floor(Date.now() / 1000);
    const sources = WATCH.map(w => {
      let ageSec = null, empty = false;
      try {
        const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(w.table);
        if (!exists) { empty = true; }
        else {
          const row = db.prepare("SELECT MAX(" + (w.col || 'ts') + ") m FROM " + w.table).get();
          const m = row && row.m != null ? Number(row.m) : null;
          if (m == null) { empty = true; }
          else { const sec = String(Math.floor(m)).length > 10 ? Math.floor(m / 1000) : m; ageSec = now - sec; }
        }
      } catch (e) { empty = true; }
      return { key: w.table, zh: w.zh, ageSec: ageSec, threshold: w.secs, status: empty ? 'empty' : (ageSec != null && ageSec > w.secs ? 'stale' : 'ok') };
    });
    res.json({ ok: true, as_of: now, sources: sources });
  }));
  app.get('/api/data-quality', wrap((req, res) => {
    // 数据质量评分：新鲜度覆盖 + 载荷压缩率 + DB 可回收空间（缓存 60s）
    res.json(require('./data_quality').collect(db, { ttlMs: 60000, allowStale: true }));
  }));

  /* ---------------- 告警中心 / SLO / 一致性（2026-10-21 v7） ---------------- */
  app.get('/api/alerts', requireAuth, wrap((req, res) => {
    const a = require('./alerts');
    res.json({ ok: true, as_of: Math.floor(Date.now()/1000), stats: a.stats(db), alerts: a.list(db, { state: req.query.state || 'active', limit: req.query.limit }) });
  }));
  app.get('/api/alerts/scorecard', requireAuth, wrap((req, res) => {
    const s = require('./scorecard');
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 90));
    const evaluated = s.evaluate(db, { days, limit: Number(req.query.limit) || 500 });
    res.json({ ok: true, as_of: Math.floor(Date.now()/1000), days, evaluated, rows: s.summary(db, { days }) });
  }));
  app.post('/api/alerts/:id/ack', requireAdmin, wrap((req, res) => {
    const n = require('./alerts').ack(db, Number(req.params.id), (req.body && req.body.by) || 'owner');
    res.json({ ok: n > 0, changed: n });
  }));
  app.post('/api/alerts/:id/silence', requireAdmin, wrap((req, res) => {
    const minutes = (req.body && req.body.minutes) || 60;
    const n = require('./alerts').silence(db, Number(req.params.id), minutes, (req.body && req.body.by) || 'owner');
    res.json({ ok: n > 0, changed: n, minutes: Number(minutes) });
  }));
  app.get('/api/slo', requireAuth, wrap((req, res) => {
    const slo = require('./slo');
    const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours) || 24));
    res.json({ ok: true, as_of: Math.floor(Date.now()/1000), hours, sources: slo.summarize(db, { hours }) });
  }));
  app.get('/api/consistency', requireAuth, wrap((req, res) => {
    res.json({ ok: true, as_of: Math.floor(Date.now()/1000), checks: require('./consistency').summary(db) });
  }));
  app.get('/metrics', wrap((req, res) => {
    res.type('text/plain; version=0.0.4').send(require('./metrics').render(db));
  }));

  /* ---------------- 通知工程（管理员） ---------------- */
  app.get('/api/notify/channels', requireAdmin, wrap((req, res) => {
    res.json({ ok: true, channels: require('./notify').channels(), live: process.env.NOTIFY_LIVE === '1' });
  }));
  app.post('/api/notify/send', requireAdmin, wrap(async (req, res) => {
    const body = req.body || {};
    if (!body.channel || !body.text) return res.status(400).json({ ok: false, error: 'channel_and_text_required' });
    const out = await require('./notify').send({
      channel: body.channel, text: String(body.text).slice(0, 4000), meta: body.meta || {},
      dryRun: body.dryRun !== false
    });
    res.json(out);
  }));

  /* ---------------- 研究 / 交易支持（会员） ---------------- */
  app.get('/api/today', wrap((req, res) => {
    res.json(require('./research/today').compute(db, { deep: false }));
  }));
  app.get('/api/today/review', requireVip, wrap((req, res) => {
    res.json(require('./research/today').review(db, req.query.date || new Date().toISOString().slice(0,10)));
  }));
  app.get('/api/today/ai', requireVip, wrap(async (req, res) => {
    const brief = require('./research/today').compute(db, { deep: true });
    const out = await withCache('today-ai:' + brief.as_of, 10 * 60 * 1000, async () => {
      try {
        const ai = require('./ai');
        const payload = {
          bias: brief.bias, headline: brief.headline, price: brief.price,
          key_levels: brief.key_levels, checklist: brief.checklist,
          risk_flags: brief.risk_flags, events: (brief.events || []).slice(0, 5),
          components: brief.components, data_trust: brief.data_trust
        };
        const msg = '你是交易研究助手。只根据给出的数据写今日简报，不要编造数字，不要给买卖建议。用中文输出 5 段：1) 一句话结论；2) 为什么（引用评分构成/关键位）；3) 今日需要盯的事件与时间；4) 失效条件；5) 风险提示。每段不超过 2 句。数据：' + JSON.stringify(payload);
        const r = await ai.chat(ctx.env, [{ role: 'user', content: msg }], 'deepseek-v4-flash');
        return { ok: true, text: r.text, source: r.source, model: 'deepseek-v4-flash' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    });
    res.json(out);
  }));

  app.get('/api/coin/analysis', wrap((req, res) => {
    res.json(require('./research/coin_analysis').compute(db, req.query.symbol || 'BTC'));
  }));
  app.get('/api/evolution', requireVip, wrap((req, res) => {
    res.json(require('./research/evolution').compute(db));
  }));

  app.get('/api/today/ask', requireVip, wrap((req, res) => {
    res.json(require('./research/today').answer(db, req.query.q || ''));
  }));

  app.get('/api/today/deep', requireVip, wrap((req, res) => {
    res.json(require('./research/today').compute(db, { deep: true }));
  }));

  app.get('/api/research/overview', requireVip, wrap((req, res) => {
    res.json(require('./research').overview(db));
  }));
  app.get('/api/research/regime', requireVip, wrap((req, res) => {
    res.json(require('./research/regime_lab').compute());
  }));
  app.get('/api/research/positioning', requireVip, wrap((req, res) => {
    res.json(require('./research/positioning').compute(db));
  }));
  app.get('/api/research/news-impact', requireVip, wrap((req, res) => {
    res.json(require('./research/news_impact').compute(db));
  }));
  app.get('/api/research/cross-asset', requireVip, wrap((req, res) => {
    res.json(require('./research/cross_asset').compute(db));
  }));
  app.get('/api/research/replay', requireVip, wrap((req, res) => {
    res.json(require('./research/replay').compute(db, req.query.date, req.query.symbol || 'BTC'));
  }));
  app.get('/api/research/risk', requireVip, wrap((req, res) => {
    res.json(require('./research/risk').compute(db));
  }));

  app.get('/api/overview', wrap((req, res) => {
    const snap = buildEngineSnapshot(ctx);
    const daily = store.verdictDaily(db, snap.today) || store.verdictHistory(db, 1)[0] || null;
    const ts = Math.max(snap.ts.futures || 0, snap.ts.prices || 0, snap.ts.fear_greed || 0);
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const totalOi = futArr.reduce((s, c) => s + (c.open_interest_usd || 0), 0);
    const avgOiChg = futArr.length ? futArr.reduce((s, c) => s + (c.open_interest_change_percent_24h || 0), 0) / futArr.length : 0;
    const oc = store.latestOpenclue(db);
    const ocd = oc && oc.data;
    const btc = futArr.find(c => c.symbol === 'BTC');
    res.json({
      ok: true, data_ts: ts || null, stale: staleOf(ts, 600), age_sec: ageSec(ts),
      verdict: snap.verdict, posture: snap.posture,
      posture_history: store.verdictHistory(db, 30).map(function(h) {
        let p = null;
        try { p = typeof h.posture_json === 'string' ? JSON.parse(h.posture_json) : h.posture_json; } catch (e) {}
        return { date: h.date, score: p && p.score, state: p && p.state };
      }).filter(function(h) { return h.score != null; }),
      hero_brief: snap.hero_brief,
      hero_brief_source: snap.hero_brief_source || 'openclue',
      hero_brief_history: (function() {
        // 仅自研历史（hero_brief_self 每天一条，不含今天）；彻底摆脱 openclue
        try {
          const rows = db.prepare("SELECT date, payload FROM hero_brief_self WHERE date < date('now','+8 hours') ORDER BY date DESC LIMIT 7").all();
          return rows.map(function(r) {
            const p = JSON.parse(r.payload);
            return { report_date: r.date, headline_zh: p.headline_zh, headline_en: p.headline_en || p.headline_zh, quote_zh: p.quote_zh || '', quote_en: p.quote_en || '', key_levels: p.key_levels || '', stance_pills: p.stance_pills || [], direction: p.direction || '', tone: p.tone || '', us_link_zh: p.us_link_zh || '', news_count: p.news_count || 0 };
          });
        } catch (e) { warn('[routes] self hero history err:', e.message); return []; }
      })(),
      ai_daily: daily ? { date: daily.date, ai_text: daily.ai_text, ai_text_en: daily.ai_text_en, ai_source: daily.ai_source } : null,
      official: snap.official ? { verdict: snap.official.verdict, posture: snap.official.posture, market_stance: snap.official.market_stance, exported_at: snap.official.exported_at } : null,
      ts_detail: snap.ts,
      proxies: {
        total_oi_usd: totalOi || null,
        avg_oi_change_24h_pct: Math.round(avgOiChg * 100) / 100,
        // 统一口径：市值占比（唯一来源 market_global），不再用 OI 份额兜底
        btc_dominance: btcMarketDominance(db, ocd),
        dominance_30d: ocd && ocd.btc_dominance_30d_series ? ocd.btc_dominance_30d_series : [],
        note_zh: 'OI 上升 + 市值扩张 ≈ 资金净流入；OI 下降 ≈ 去杠杆/资金离场'
      }
    });
  }));

  app.get('/api/coins', wrap((req, res) => {
    const snap = buildEngineSnapshot(ctx);
    // 口径彻底统一（2026-12-07 v6.2.3）：8币立场是合约驱动的分析（涨跌/费率/OI/多空比全部来自
    // Coinglass 合约快照），因此本页价格与涨跌统一取同一份合约快照，与 headline 完全同源。
    // 不再混用现货（Gate）价格——此前 headline 说合约 4.4%、卡片显示现货 4.1% 的双口径已消除。
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const coins = snap.stances.map(s => {
      const fc = futArr.find(c => c.symbol === s.symbol);
      const off = snap.officialStances[s.symbol] || null;
      // s.inputs.price_24h 即 computeStance 使用的合约涨跌，headline 数字由它生成——同源保证一致
      const chg = s.inputs && s.inputs.price_24h != null ? s.inputs.price_24h : (fc ? fc.price_change_percent_24h : null);
      return {
        symbol: s.symbol, stance: s.stance, confidence: s.confidence,
        headline_zh: s.headline_zh, headline_en: s.headline_en,
        status: s.status,
        price: fc && fc.current_price != null ? fc.current_price : null,  // 合约价（与立场同源）
        price_basis: 'futures',                                            // 全页统一合约口径
        change_24h: chg,                                                   // 合约涨跌（与 headline 同源）
        funding: s.inputs ? s.inputs.funding : null,
        official: off ? { stance: off.stance, confidence: off.confidence } : null,
        diverged: off ? off.stance !== s.stance : null
      };
    });
    const ts = snap.ts.futures || 0;
    res.json({ ok: true, data_ts: ts || null, stale: staleOf(ts, 600), age_sec: ageSec(ts), price_basis: 'futures', coins });
  }));

  app.get('/api/fear-greed', wrap((req, res) => {
    const series = store.fgSeries(db, 90);
    const cur = store.fgCurrent(db);
    res.json({
      ok: true, data_ts: cur ? cur.ts : null, stale: staleOf(cur && cur.ts, 86400 * 2), age_sec: ageSec(cur && cur.ts),
      current: cur, series: series.map(r => ({ ts: r.ts, value: r.value, classification: r.classification }))
    });
  }));

  app.get('/api/markets', wrap((req, res) => {
    const { ts, rows } = store.latestPrices(db);
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const { isNonCrypto } = require('./non_crypto');
    const top = futArr.filter(c => !isNonCrypto(c.symbol)).slice(0, 50).map(c => ({
      symbol: c.symbol, price: c.current_price,
      change_24h: c.price_change_percent_24h,
      funding: typeof c.avg_funding_rate_by_oi === 'number' ? c.avg_funding_rate_by_oi / 100 : null, // % → 小数
      oi_usd: c.open_interest_usd,
      oi_change_24h: c.open_interest_change_percent_24h,
      mcap_usd: c.market_cap_usd
    }));
    const tsAll = Math.max(ts || 0, fut ? fut.ts : 0);
    res.json({
      ok: true, data_ts: tsAll || null, stale: staleOf(tsAll, 600), age_sec: ageSec(tsAll),
      spot: rows.map(r => ({ symbol: r.symbol, price: r.price, change_24h: r.change_24h, high_24h: r.high_24h, low_24h: r.low_24h, volume: r.volume })),
      futures_top: top
    });
  }));

  const williamHandler = wrap((req, res) => {
    const snap = buildEngineSnapshot(ctx);
    res.json({
      ok: true, data_ts: snap.ts.openclue, stale: staleOf(snap.ts.openclue, 7200), age_sec: ageSec(snap.ts.openclue),
      official: snap.official,
      comparison: {
        local_verdict: snap.verdict.verdict, local_posture: snap.posture.state,
        divergence: snap.verdict.divergence,
        official_stances: snap.officialStances
      }
    });
  });
  app.get('/api/william', williamHandler); // William 运算核心
  app.get('/api/openclue', williamHandler); // 兼容旧端

  app.get('/api/glossary', (req, res) => {
    res.json({ ok: true, data_ts: null, stale: false, count: GLOSSARY.length, cats: CAT_NAMES, terms: GLOSSARY });
  });

  /* ============ 每日闯关（每日一题，连续答对3天送3天会员） ============ */
  function quizEnsureTable() {
    db.prepare(`CREATE TABLE IF NOT EXISTS quiz_state (
      user_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      answer TEXT,
      correct INTEGER DEFAULT 0,
      streak INTEGER DEFAULT 0,
      rewarded INTEGER DEFAULT 0,
      ts INTEGER,
      PRIMARY KEY (user_id, date)
    )`).run();
  }
  function quizStreakOf(userId) {
    const row = db.prepare("SELECT correct, streak FROM quiz_state WHERE user_id=? ORDER BY date DESC LIMIT 1").get(userId);
    return row && row.correct ? row.streak : 0;
  }

  app.get('/api/quiz/today', requireAuth, wrap((req, res) => {
    quizEnsureTable();
    const t = quizLib.todayQuestion();
    const st = db.prepare("SELECT * FROM quiz_state WHERE user_id=? AND date=?").get(req.user.id, t.date);
    const vip = vipOf(req.user);
    res.json({
      ok: true, date: t.date, qid: t.qid, question: t.question, options: t.options,
      answered: !!st, correct: st ? !!st.correct : null,
      streak: st ? st.streak : quizStreakOf(req.user.id),
      rewarded: st ? !!st.rewarded : false,
      vip: { level: vip.level, label: vip.label, days: vip.days, desc: vip.desc, expired: !!vip.expired, permanent: !!vip.permanent }
    });
  }));

  app.post('/api/quiz/answer', requireAuth, wrap((req, res) => {
    quizEnsureTable();
    const ans = String((req.body || {}).answer || '').toUpperCase();
    if (!['A', 'B', 'C'].includes(ans)) return res.json({ ok: false, error: '无效选项' });
    const t = quizLib.todayQuestion();
    const existed = db.prepare("SELECT * FROM quiz_state WHERE user_id=? AND date=?").get(req.user.id, t.date);
    if (existed) return res.json({ ok: false, error: '今日已作答，明天再来' });
    const correct = ans === t.answer ? 1 : 0;
    const yDate = quizLib.beijingDateOffset(Date.now(), 1);
    const y = db.prepare("SELECT correct, streak FROM quiz_state WHERE user_id=? AND date=?").get(req.user.id, yDate);
    const streak = correct ? ((y && y.correct) ? y.streak + 1 : 1) : 0;
    let rewarded = 0;
    if (correct && streak > 0 && streak % 3 === 0) {
      const base = Math.max(Date.now(), Number(req.user.expires_at) || 0);
      const next = base + 3 * quizLib.DAY_MS;
      db.prepare("UPDATE users SET expires_at=? WHERE id=?").run(next, req.user.id);
      rewarded = 1;
      info(`[quiz] 用户#${req.user.id} 连续答对 ${streak} 天，发放 3 天会员，到期 ${new Date(next).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
    }
    db.prepare("INSERT OR REPLACE INTO quiz_state(user_id,date,answer,correct,streak,rewarded,ts) VALUES(?,?,?,?,?,?,?)")
      .run(req.user.id, t.date, ans, correct, streak, rewarded, Date.now());
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    const vip = vipOf(u);
    res.json({
      ok: true, correct: !!correct, right_answer: t.answer, explain: t.explain,
      streak, rewarded: !!rewarded,
      vip: { level: vip.level, label: vip.label, days: vip.days, desc: vip.desc, expired: !!vip.expired, permanent: !!vip.permanent }
    });
  }));

  app.get('/api/market-global', wrap((req, res) => {
    const mg = require('./market_global');
    const cur = mg.getCurrent(db);
    res.json({ ok: true, current: cur, series: mg.getSeries(db, 90), data_ts: cur ? cur.ts : null });
  }));

  /* 全球资产 10 大指标：只读缓存（定时任务 collectMacroIndicators 每 30min 算好存库，前端直接渲染） */
  app.get('/api/macro/indicators', wrap((req, res) => {
    try {
      const row = db.prepare('SELECT payload, ts FROM macro_indicators_cache ORDER BY ts DESC LIMIT 1').get();
      if (!row) return res.json({ ok: true, computing: true, ts: null, composite: null, compositeState: '—', indicators: [] });
      const d = JSON.parse(row.payload);
      d.ok = true;
      d.cache_ts = row.ts;
      d.age_sec = Math.floor(Date.now() / 1000) - row.ts;
      res.json(d);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  /* 全球宏观决策台（v5.3）：体制 + 评分卡 + 引擎 + 历史复验 */
  app.get('/api/macro/dashboard', wrap((req, res) => {
    try { res.json(require('./macro_dashboard').build(db)); }
    catch (e) { res.json({ ok: false, error: e.message }); }
  }));

  /* 收益率曲线（FRED DGS 官方：2Y/10Y/30Y + FFR 锚） */
  app.get('/api/macro/curve', wrap((req, res) => {
    try {
      const row = db.prepare('SELECT payload FROM macro_snapshot ORDER BY ts DESC LIMIT 1').get();
      const out = { ok: true, points: [], ts: null };
      if (row) {
        const p = JSON.parse(row.payload);
        out.ts = p.ts || null;
        const map = { DGS2: '2Y', DGS10: '10Y', DGS30: '30Y' };
        for (const [id, label] of Object.entries(map)) {
          const s = (p.series || {})[id];
          if (s && s.observations && s.observations[0]) out.points.push({ label, value: Number(s.observations[0].value) });
        }
        const dff = (p.series || {}).DFF;
        if (dff && dff.observations && dff.observations[0]) out.points.push({ label: 'FFR', value: Number(dff.observations[0].value), ref: true });
      }
      res.json(out);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  app.get('/api/altseason', wrap((req, res) => {
    const as = require('./altseason');
    res.json({ ok: true, current: as.getToday(db), history: as.getHistory(db, 180) });
  }));

  app.get('/api/eco-calendar', wrap((req, res) => {
    const ec = require('./eco_calendar');
    const data = ec.getEvents(db);
    if (!data) return res.json({ ok: false });
    const unavailable = !data.future || !data.future.length;
    res.json({
      ok: true, updated_at: data.updated_at, future: data.future, past: data.past,
      future_status: unavailable ? 'unavailable' : 'ok',
      future_note: unavailable ? '未来事件数据源已停供（TradingEconomics guest API 410）；历史数据保留' : ''
    });
  }));

  app.get('/api/etf-flows', wrap((req, res) => {
    // 2026-09-01 主动更新：优先读 Coinglass 实时 ETF 流（etf_archive），openclue 滞后源作兜底
    const etf = store.latestEtf(db);
    const etfd = etf && etf.data;
    const cgSeries = Array.isArray(etfd && etfd.series) ? etfd.series : [];
    const oc = store.latestOpenclue(db);
    const ocd = oc && oc.data;
    const ocSeries = ocd && Array.isArray(ocd.etf_btc_flow_14d_series) ? ocd.etf_btc_flow_14d_series : [];
    // Coinglass 优先；若无则回退 openclue；最近14条
    const series = (cgSeries.length ? cgSeries : ocSeries).slice(-14);
    const src = cgSeries.length ? 'Coinglass 实时 ETF 流' : (ocSeries.length ? 'William 归档（openclue）' : 'Coinglass OI/市值近似');
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const totalOi = futArr.reduce((s, c) => s + (c.open_interest_usd || 0), 0);
    const avgOiChg = futArr.length ? futArr.reduce((s, c) => s + (c.open_interest_change_percent_24h || 0), 0) / futArr.length : 0;
    res.json({
      ok: true, data_ts: (etf && etf.ts) || (oc && oc.ts), stale: staleOf((etf && etf.ts) || (oc && oc.ts), 7200), age_sec: ageSec((etf && etf.ts) || (oc && oc.ts)),
      based_on: series.length
        ? 'ETF 14日流来自 '+src+'；稳定币/OI 变化来自 Coinglass 本地库'
        : 'ETF 直接数据源不可得，返回基于 Coinglass OI 变化与总市值边际变化的近似值',
      etf_btc_flow_14d: series,
      etf_recent3_musd: series.slice(-3).reduce((s, x) => s + (x.value || 0), 0),
      proxies: {
        total_oi_usd: totalOi || null,
        avg_oi_change_24h_pct: Math.round(avgOiChg * 100) / 100,
        // 统一口径：市值占比（唯一来源 market_global）
        btc_dominance: btcMarketDominance(db, ocd),
        dominance_30d: ocd && ocd.btc_dominance_30d_series ? ocd.btc_dominance_30d_series : [],
        note_zh: 'OI 上升 + 市值扩张 ≈ 资金净流入；OI 下降 ≈ 去杠杆/资金离场（稳定币流的替代观察）'
      }
    });
  }));

  
  /* OI 摘要（纯文本，不依赖 OpenClue） */
  app.get('/api/oi-summary', wrap((req, res) => {
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const totalOi = futArr.reduce((s, c) => s + (c.open_interest_usd || 0), 0);
    const cnt = futArr.length;
    const avgOiChg = cnt ? futArr.reduce((s, c) => s + (c.open_interest_change_percent_24h || 0), 0) / cnt : 0;
    const btc = futArr.find(c => c.symbol === 'BTC');
    const ts = fut ? fut.ts : null;
    res.json({
      ok: true, data_ts: ts,
      total_oi_usd: totalOi || null,
      avg_oi_change_24h_pct: Math.round(avgOiChg * 100) / 100,
      btc_oi_usd: btc ? btc.open_interest_usd : null,
      btc_oi_change_24h: btc ? btc.open_interest_change_percent_24h : null,
      // 口径统一（2026-12-07 v6.2.3）：本端点是 OI 端点，此处是「OI 份额」（约 45%），
      // 字段名用 btc_oi_share_pct 明确语义；已移除歧义的 btc_dominance（那在别处代表市值占比 ~54%）。
      // 市值占比统一由 /api/market-global 的 btc_dom_pct 提供，二者不再同名。
      btc_oi_share_pct: totalOi && btc ? Math.round(btc.open_interest_usd / totalOi * 1000) / 10 : null,
      coin_count: cnt
    });
  }));

  /* 链上数据与洞察 */
  const { fetchMempoolTxs } = require('./whale_collector');
  const whaleLabels = require('./whale_labels');
  const fetchOnchainData = () => {
    const lsrW = store.latestLsr(db, 'whale');
    const whaleData = lsrW && lsrW.data && lsrW.data.data ? lsrW.data.data : [];
    const fut = store.latestFutures(db);
    const futArr = fut && fut.data && fut.data.data ? fut.data.data : [];
    const bigMoves = futArr.map(c => ({
      symbol: c.symbol, price: c.current_price,
      oi_usd: c.open_interest_usd,
      oi_chg_24h: c.open_interest_change_percent_24h,
      oi_chg_usd_24h: c.open_interest_change_usd_24h,
      vol_chg_24h: c.volume_change_percent_24h,
      liq_usd_24h: c.liquidation_usd_24h
    })).sort((a, b) => Math.abs(b.oi_chg_24h||0) - Math.abs(a.oi_chg_24h||0)).slice(0, 20);
    const whales = whaleData
      .filter(w => {
        const s = String(w.symbol || '');
        return /^[A-Z0-9]{2,20}USDT$/.test(s.toUpperCase()) && !/^(CSOPS|CSOPSKHYNIX)/.test(s.toUpperCase());
      })
      .slice(0, 20)
      .map(w => ({
        exchange: w.exchange || w.name || w.symbol || '?',
        symbol: w.symbol || '?',
        whale_ratio: (typeof w.whale_ratio === 'number' && isFinite(w.whale_ratio)) ? w.whale_ratio : ((typeof w.ratio === 'number' && isFinite(w.ratio)) ? w.ratio : null),
        trader_ratio: (typeof w.trader_ratio === 'number' && isFinite(w.trader_ratio)) ? w.trader_ratio : null,
        whale_delta_4h: (typeof w.whale_delta_4h === 'number' && isFinite(w.whale_delta_4h)) ? w.whale_delta_4h : null,
        delta_4h: (typeof w.delta_4h === 'number' && isFinite(w.delta_4h)) ? w.delta_4h : null,
        delta_2m: (typeof w.delta_2m === 'number' && isFinite(w.delta_2m)) ? w.delta_2m : null,
        long_qty: (typeof w.whale_long_qty === 'number' && isFinite(w.whale_long_qty)) ? w.whale_long_qty : null,
        short_qty: (typeof w.whale_short_qty === 'number' && isFinite(w.whale_short_qty)) ? w.whale_short_qty : null,
        oi_mcap_ratio: (typeof w.oi_mcap_ratio === 'number' && isFinite(w.oi_mcap_ratio)) ? w.oi_mcap_ratio : null
      }));
    // BTC 链上大额交易（外部 API，60s 缓存减少限流）
    const btcWhaleTxsPromise = fetchMempoolTxs(0.5).then(txs => {
      const btcPrice = futArr.find(c => c.symbol === 'BTC');
      const addrLabel = (a) => {
        const lb = whaleLabels.labelOf(a);
        return lb ? { addr: a, entity: lb.entity, label: lb.label } : { addr: a, entity: null, label: null };
      };
      return txs.map(tx => {
        const out = { ...tx };
        if (btcPrice) out.value_usd = ((Number.isFinite(Number(tx.value_btc)) ? Number(tx.value_btc) : 0) * (btcPrice.current_price || 0)).toFixed(0);
        // 标注发送方与接收方地址
        out.from_addrs = (tx.from_addrs || []).map(a => addrLabel(a));
        out.to_addrs = (tx.to_addrs || []).map(o => {
          const lb = whaleLabels.labelOf(o.addr);
          return { addr: o.addr, value_btc: o.value_btc, entity: lb ? lb.entity : null, label: lb ? lb.label : null };
        });
        out.has_known_entity = out.from_addrs.some(a => a.entity) || out.to_addrs.some(a => a.entity);
        return out;
      });
    }).catch(e => { error('[whale] fetch error:', e.message); return []; });
    return btcWhaleTxsPromise.then(btcWhaleTxs => {
      const ts = Math.max(lsrW ? lsrW.ts : 0, fut ? fut.ts : 0);
      return {
        ok: true, data_ts: ts, whales, big_moves: bigMoves, btc_whale_txs: btcWhaleTxs,
        known_entities: whaleLabels.loadLabels(),
        whale_transfers: whaleLabels.recentWhaleTransfers(20),
        entity_activity: whaleLabels.entityActivity(12)
      };
    });
  };

  const __vx = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;
  app.get('/api/onchain', wrap(async (req, res) => {
    const data = await withCache('onchain', 60000, fetchOnchainData);
    let extra = {};
    try {
      const oe = require('./onchain_extra');
      oe.recordStablecoinHistory(db);
      oe.recordFlows(db, data.btc_whale_txs || [], 'BTC');
      extra = {
        market_ls: oe.marketLs(db, store),
        stablecoin: oe.stablecoin(db),
        exchange_flow: oe.flowSummary(db, 24),
        exchange_flow_7d: oe.flowSummary(db, 24 * 7),
        large_transfers: oe.largeTransfers(data.btc_whale_txs || [])
      };
    } catch (e) { debug('[onchain] extra:', e.message); }
    res.json({ ...data, ...extra });
  }));

  /* [batch-A] 三层情绪：散户 / 大户 / 巨鲸 多空比 + 背离（复用 lsr_rankings，无新依赖） */
  app.get('/api/sentiment-tiers', wrap((req, res) => {
    const trader = store.latestLsr(db, 'trader');
    const whale = store.latestLsr(db, 'whale');
    // whale mode 的 payload 里已同时含 trader_ratio / whale_ratio，二者取最新即可
    const src = (whale && whale.data && whale.data.data) ? whale.data.data
              : (trader && trader.data && trader.data.data) ? trader.data.data : [];
    const pick = (arr) => {
      const rc = arr.find(x => /BTC/.test((x.symbol||''))) || arr[0] || null;
      return rc;
    };
    const c = pick(src);
    const norm = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;
    const tr = norm(c ? c.trader_ratio : null);
    const wr = norm(c ? c.whale_ratio : null);
    // 多空比 → % long（比例 r 表示 long/short 数量比，%long = r/(1+r)）
    const toPct = (r) => r == null ? null : +(r/(1+r)*100).toFixed(1);
    const retailPct = toPct(tr);
    const whalePct = toPct(wr);
    const divergence = (retailPct != null && whalePct != null) ? +(whalePct - retailPct).toFixed(1) : null;
    const ts = Math.max(trader ? trader.ts : 0, whale ? whale.ts : 0);
    res.json({
      ok: true, data_ts: ts, stale: staleOf(ts, 7200), age_sec: ageSec(ts),
      symbol: c ? (c.symbol||'') : '',
      retail: { ratio: tr, pct_long: retailPct, long_count: c?__vx(c.ov_long_traders):null, short_count: c?__vx(c.ov_short_traders):null },
      whale:  { ratio: wr, pct_long: whalePct, long_qty: c?__vx(c.whale_long_qty):null, short_qty: c?__vx(c.whale_short_qty):null, long_count: c?__vx(c.whale_long_count):null, short_count: c?__vx(c.whale_short_count):null },
      divergence_pct: divergence,
      trader_delta_4h: c?__vx(c.trader_delta_4h):null,
      whale_delta_4h: c?__vx(c.whale_delta_4h):null
    });
  }));

  /* [batch-A] 巨鲸动向聚合（π1）：LSR 巨鲸榜 + 信号 + BTC 链上转账 + 机构标签 */
  const whaleTracker = require('./whale-tracker');
  app.get('/api/whale-tracker', wrap(async (req, res) => {
    try {
      const data = await withCache('whale-tracker', 60000, () => whaleTracker.aggregate(db));
      res.json({ ...data, stale: staleOf(data.data_ts, 7200), age_sec: ageSec(data.data_ts) });
    } catch (e) {
      error('[whale-tracker] aggregate error:', e.message);
      res.json({ ok: false, error: 'aggregate_failed' });
    }
  }));

  /* BTC 链上指标（120s 缓存） */
  const { fetchBtcOnchain } = require('./btc_chain');
  app.get('/api/btc-onchain', wrap(async (req, res) => {
    const chain = await withCache('btc-onchain', 120000, fetchBtcOnchain).catch(() => null);
    if (!chain) {
      res.json({ ok: false, error: 'fetch_failed' });
      return;
    }
    res.json({ ok: true, data: chain });
  }));

  /* 清算数据（Coinglass coin-list，24h 维度，多所动态） */
  app.get('/api/liquidation', wrap((req, res) => {
    const pick = (l) => {
      if (!l || !l.data || !Array.isArray(l.data.data)) return { ts: l ? l.ts : null, rows: [] };
      const rows = l.data.data
        .map(c => ({
          symbol: c.symbol,
          liq_24h: c.liquidation_usd_24h || 0,
          long_24h: c.long_liquidation_usd_24h || 0,
          short_24h: c.short_liquidation_usd_24h || 0
        }))
        .filter(c => c.liq_24h > 0)
        .sort((a, b) => b.liq_24h - a.liq_24h)
        .slice(0, 50);
      return { ts: l.ts, rows };
    };
    const exRows = db.prepare('SELECT DISTINCT exchange FROM liquidation').all();
    const exchanges = {};
    let ts = 0;
    const bySym = {}; // 全平台聚合：symbol -> {liq,long,short,exch}
    let covered = 0;
    for (const { exchange } of exRows) {
      const e = pick(store.latestLiquidation(db, exchange));
      if (!e.rows.length) continue;
      exchanges[exchange] = e;
      covered++;
      if (e.ts > ts) ts = e.ts;
      for (const r of e.rows) {
        const a = bySym[r.symbol] || (bySym[r.symbol] = { symbol: r.symbol, liq_24h: 0, long_24h: 0, short_24h: 0, exch_count: 0 });
        if (r.liq_24h > 0) a.exch_count++;
        a.liq_24h += r.liq_24h;
        a.long_24h += r.long_24h;
        a.short_24h += r.short_24h;
      }
    }
    const allRows = Object.values(bySym)
      .filter(a => a.liq_24h > 0)
      .sort((a, b) => b.liq_24h - a.liq_24h)
      .slice(0, 50);
    exchanges.ALL = { ts, rows: allRows, covered };

    // ── 清算地图（复刻 Coinglass Liquidation Map：多空流动性总额+方向+分价位墙）──
    let liqmap = null;
    try {
      const readSnap2 = (ep) => {
        const r = db.prepare('SELECT params, ts, payload FROM cgpro_snapshots WHERE endpoint=? ORDER BY ts DESC LIMIT 1').get(ep);
        if (!r) return null;
        try { return { ts: r.ts, params: r.params, payload: JSON.parse(r.payload) }; } catch (e) { return null; }
      };
      const snap = readSnap2('liq_agg_map') || readSnap2('liq_map');
      if (snap) {
        const p2 = snap.payload;
        const raw = p2 && p2.data ? p2.data.data : null;
        const last = p2 && p2.data ? Number(p2.data.last_price) : 0;
        if (raw) {
          const buckets = {};
          const push = (priceStr, arr) => {
            const px = Number(priceStr);
            if (!isFinite(px) || !Array.isArray(arr)) return;
            for (const it of arr) {
              if (!Array.isArray(it)) continue;
              const amt = Number(it[1] || 0);
              if (amt > 0) buckets[px] = (buckets[px] || 0) + amt;
            }
          };
          if (Array.isArray(raw)) {
            for (const ins of raw) if (ins && ins.liqMapV2) for (const [k, v] of Object.entries(ins.liqMapV2)) push(k, v);
          } else if (typeof raw === 'object') {
            for (const [k, v] of Object.entries(raw)) push(k, v);
          }
          const arr = Object.entries(buckets).map(([price, amount]) => ({ price: Number(price), amount }))
            .sort((a, b) => a.price - b.price);
          let longUsd = 0, shortUsd = 0;
          for (const b of arr) { if (b.price <= last) longUsd += b.amount; else shortUsd += b.amount; }
          const total = longUsd + shortUsd;
          // 方向：与 >5 分钟前的快照对比（无历史则 null=待积累）
          let longDir = null, shortDir = null;
          const prev2 = db.prepare("SELECT payload FROM cgpro_snapshots WHERE endpoint IN ('liq_agg_map','liq_map') AND ts < ? ORDER BY ts DESC LIMIT 1")
            .get(snap.ts - 300000);
          if (prev2) {
            try {
              const pp = JSON.parse(prev2.payload);
              const praw = pp && pp.data ? pp.data.data : null;
              const plast = pp && pp.data ? Number(pp.data.last_price) : last;
              if (praw) {
                const pb = {};
                const ppush = (priceStr, arr2) => {
                  const px = Number(priceStr);
                  if (!isFinite(px) || !Array.isArray(arr2)) return;
                  for (const it of arr2) { if (Array.isArray(it)) { const amt = Number(it[1] || 0); if (amt > 0) pb[px] = (pb[px] || 0) + amt; } }
                };
                if (Array.isArray(praw)) { for (const ins of praw) if (ins && ins.liqMapV2) for (const [k, v] of Object.entries(ins.liqMapV2)) ppush(k, v); }
                else if (typeof praw === 'object') { for (const [k, v] of Object.entries(praw)) ppush(k, v); }
                let pl = 0, ps = 0;
                for (const [px, amt] of Object.entries(pb)) { if (Number(px) <= plast) pl += amt; else ps += amt; }
                longDir = Math.abs(pl - longUsd) / Math.max(1, pl) > 0.005 ? (longUsd > pl ? 'up' : 'down') : 'flat';
                shortDir = Math.abs(ps - shortUsd) / Math.max(1, ps) > 0.005 ? (shortUsd > ps ? 'up' : 'down') : 'flat';
              }
            } catch (e) {}
          }
          liqmap = {
            last_price: last, ts: snap.ts,
            long_usd: longUsd, short_usd: shortUsd,
            long_pct: total > 0 ? +(longUsd / total * 100).toFixed(2) : 0,
            short_pct: total > 0 ? +(shortUsd / total * 100).toFixed(2) : 0,
            long_dir: longDir, short_dir: shortDir,
            buckets: arr.filter(b => b.amount > 0)
          };
        }
      }
    } catch (e) { liqmap = null; }

    res.json({
      ok: true, data_ts: ts || null, stale: staleOf(ts, 7200), age_sec: ageSec(ts),
      exchanges, liqmap
    });
  }));

  /* 情绪扩展指标：资金费率情绪 + 爆仓失衡（数据源：BTC 永续费率 + 全平台 24h 清算） */
  /* 筹码分布（Coinglass Pro：大户持仓 + 清算热力图 + 清算墙 + 足迹 + 爆仓流水，会员可见） */
  app.get('/api/position-distribution', requireVip, wrap((req, res) => {
    const readSnap = (endpoint) => {
      const r = db.prepare('SELECT params, ts, payload FROM cgpro_snapshots WHERE endpoint=? ORDER BY ts DESC LIMIT 1').get(endpoint);
      if (!r) return null;
      try {
        let payload = JSON.parse(r.payload);
        return { ts: r.ts, params: r.params, data: payload.data !== undefined ? payload.data : payload };
      } catch (e) { return null; }
    };

    // 1) 大户持仓分布（多空持仓 + 偏置 + 盈亏地址）
    const posdist = readSnap('hl_posdist_bytag');
    let groups = [];
    let whaleTimeline = [];
    if (posdist && Array.isArray(posdist.data)) {
      const byGroup = {};
      for (const row of posdist.data) byGroup[row.group_name] = row;
      groups = Object.values(byGroup).map(g => ({
        group_name: g.group_name,
        all_address_count: g.all_address_count,
        position_address_count: g.position_address_count,
        long_position_usd: g.long_position_usd,
        short_position_usd: g.short_position_usd,
        position_usd: g.position_usd,
        bias_score: g.bias_score,
        bias_remark: g.bias_remark,
        profit_address_count: g.profit_address_count,
        loss_address_count: g.loss_address_count,
        minimum_amount: g.minimum_amount,
        maximum_amount: g.maximum_amount
      }));
      // 最近 72 个点位的大户外多空持仓走势
      whaleTimeline = posdist.data.slice(-72).map(x => ({
        t: x.time, long: x.long_position_usd, short: x.short_position_usd
      }));
    }

    // 2) BTC 清算墙（跨所聚合）
    const liqmap = readSnap('liq_agg_map');
    let liqwall = null;
    if (liqmap && liqmap.data && Array.isArray(liqmap.data.data)) {
      const instruments = liqmap.data.data.map(it => ({
        ex: it.instrument.exName,
        buckets: Object.entries(it.liqMapV2 || {}).map(([price, arr]) => ({
          price: Number(price), amount: Array.isArray(arr) && arr.length ? Number(arr[0][1] || 0) : 0
        })).filter(b => b.amount > 0).sort((a, b) => a.price - b.price)
      }));
      const allBuckets = {};
      for (const ins of instruments) for (const b of ins.buckets) {
        allBuckets[b.price] = (allBuckets[b.price] || 0) + b.amount;
      }
      const buckets = Object.entries(allBuckets).map(([price, amount]) => ({ price: Number(price), amount })).sort((a, b) => a.price - b.price);
      const lastPrice = Number(liqmap.data.last_price) || (buckets.length ? buckets[Math.floor(buckets.length / 2)].price : 0);
      liqwall = { last_price: lastPrice, buckets, instruments };
    }

    // 3) 清算热力图模型1（价格×时间二维 + K线）
    const heatmap = readSnap('liq_agg_heatmap_model1');
    let heat = null;
    if (heatmap && heatmap.data && heatmap.data.y_axis && heatmap.data.liquidation_leverage_data) {
      const yAxis = heatmap.data.y_axis.map(Number);
      // 数据格式：[时间桶(0~143), 价格行(0~128), 金额] —— yi=价格行索引, xi=时间桶索引
      const grid = heatmap.data.liquidation_leverage_data.map(d => ({
        xi: Number(d[0]), yi: Number(d[1]), amount: Number(d[2])
      }));
      const candlesticks = (heatmap.data.price_candlesticks || []).map(c => ({
        t: Number(c[0]), o: Number(c[1]), h: Number(c[2]), l: Number(c[3]), c: Number(c[4]), v: Number(c[5])
      }));
      heat = { y_axis: yAxis, grid, candlesticks, update_time: heatmap.data.update_time, ts: heatmap.ts };
    }

    // 4) 订单足迹（fut_footprint，Binance BTCUSDT 1h）
    const footprint = readSnap('fut_footprint');
    let footprintData = null;
    if (footprint && footprint.data && Array.isArray(footprint.data)) {
      const last = footprint.data[footprint.data.length - 1];
      const rows = (last[1] || []).map(r => ({
        pl: Number(r[0]), ph: Number(r[1]), vol: Number(r[2]),
        buy_vol: Number(r[3]), buy_usd: Number(r[4]), sell_usd: Number(r[5]),
        buy_cnt: Number(r[8] || 0), sell_cnt: Number(r[9] || 0)
      }));
      // 时序 CVD（累计主动买卖差额）
      const cvd = footprint.data.map(tp => {
        const rs = tp[1] || [];
        let buy = 0, sell = 0;
        for (const r of rs) { buy += Number(r[4] || 0); sell += Number(r[5] || 0); }
        return { t: tp[0], buy, sell, delta: buy - sell };
      });
      footprintData = { ts: last[0], rows, cvd, interval: footprint.params };
    }

    // 5) 实时大额爆仓流水（liq_order）
    const orders = readSnap('liq_order');
    let liqOrders = [];
    if (orders && Array.isArray(orders.data)) {
      liqOrders = orders.data
        .filter(o => o.price && o.usd_value)
        .map(o => ({ ex: o.exchange_name, symbol: o.symbol, price: Number(o.price), usd: Number(o.usd_value), side: Number(o.side), time: Number(o.time) }))
        .sort((a, b) => b.usd - a.usd)
        .slice(0, 60);
    }

    // 6) 多标的最大痛点
    const pain = readSnap('liq_max_pain');
    let maxPain = [];
    if (pain && Array.isArray(pain.data)) {
      maxPain = pain.data.map(x => ({
        symbol: x.symbol, price: x.price,
        long_price: x.long_max_pain_liq_price, long_level: x.long_max_pain_liq_level,
        short_price: x.short_max_pain_liq_price, short_level: x.short_max_pain_liq_level
      }));
    }

    const ts = Math.max(
      posdist ? posdist.ts : 0, liqmap ? liqmap.ts : 0, heat ? heat.ts : 0,
      footprint ? footprint.ts : 0, orders ? orders.ts : 0, pain ? pain.ts : 0
    );
    res.json({
      ok: true, data_ts: ts || null, stale: staleOf(ts, 7200), age_sec: ageSec(ts),
      posdist: groups, whaleTimeline, liqwall, heat, footprint: footprintData,
      liqOrders, maxPain
    });
  }));

  app.get('/api/kline', wrap(async (req, res) => {
    // 多尺度 K线：tf=1d|3d|1w|10d|1M（3d/1w/10d/1M 由 1d 合并），symbol 默认 BTC
    const symbol = String(req.query.symbol || 'BTC').toUpperCase();
    const tf = String(req.query.tf || '1d');
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit) || 80));
    const mergeN = tf === '3d' ? 3 : tf === '1w' ? 7 : tf === '10d' ? 10 : tf === '1M' ? 30 : 1;
    try {
      const engine = require('./engine');
      const k = await engine.getKL(symbol, '1d', 400); // [{t,o,h,l,c,v}] 时间正序
      if (!k || !k.length) return res.json({ ok: false, error: 'no kline' });
      const merged = [];
      for (let i = 0; i < k.length; i += mergeN) {
        const seg = k.slice(i, i + mergeN);
        merged.push({ t: seg[0].t, o: seg[0].o, h: Math.max(...seg.map(x => x.h)), l: Math.min(...seg.map(x => x.l)), c: seg[seg.length - 1].c, v: seg.reduce((a, x) => a + x.v, 0) });
      }
      return res.json({ ok: true, symbol, tf, rows: merged.slice(-limit) });
    } catch (e) { return res.json({ ok: false, error: String(e.message || e) }); }
  }));

  app.get('/api/sentiment-extra', wrap((req, res) => {
    const fut = store.latestFutures(db);
    const futArr = (fut && fut.data && fut.data.data) || [];
    const btc = futArr.find(c => c.symbol === 'BTC') || null;
    const funding = btc && typeof btc.avg_funding_rate_by_oi === 'number' ? btc.avg_funding_rate_by_oi / 100 : null; // % → 小数
    const fSent = funding == null ? null : (() => {
      const f = funding * 100;
      if (f >= 0.05) return { emoji: '😍', label: '极度贪婪', tip: '多头拥挤付费、杠杆过热，费率接近熔断区，警惕回调踩踏' };
      if (f >= 0.01) return { emoji: '🙂', label: '偏多', tip: '多头略占优，市场情绪温和偏热' };
      if (f > -0.01) return { emoji: '😐', label: '中性', tip: '多空付费均衡，情绪平淡' };
      if (f > -0.05) return { emoji: '😟', label: '偏空', tip: '空头付费增加，情绪转弱' };
      return { emoji: '😱', label: '极度恐慌', tip: '空头踩踏式付费，超卖区域，常对应反弹窗口' };
    })();
    const exRows = db.prepare('SELECT DISTINCT exchange FROM liquidation').all();
    let long24 = 0, short24 = 0, liqTs = 0, covered = 0;
    for (const { exchange } of exRows) {
      const l = store.latestLiquidation(db, exchange);
      if (!l || !l.data || !Array.isArray(l.data.data)) continue;
      if (l.ts > liqTs) liqTs = l.ts;
      covered++;
      for (const c of l.data.data) {
        long24 += c.long_liquidation_usd_24h || 0;
        short24 += c.short_liquidation_usd_24h || 0;
      }
    }
    const total24 = long24 + short24;
    const imb = total24 > 0 ? (short24 - long24) / total24 : null;
    const lSent = imb == null ? null : (() => {
      if (imb > 0.30) return { emoji: '🚀', label: '逼空', tip: '空头被大幅清算踩踏助推上行，追多需防短期过热' };
      if (imb > 0.05) return { emoji: '🙂', label: '偏多', tip: '空头清算略多，情绪偏多' };
      if (imb > -0.05) return { emoji: '😐', label: '均衡', tip: '多空清算均衡，无显著踩踏' };
      if (imb > -0.30) return { emoji: '😟', label: '偏空', tip: '多头清算略多，情绪承压' };
      return { emoji: '💥', label: '多头踩踏', tip: '多头被大规模清算、恐慌抛售，留意超跌反弹' };
    })();
    const ts = Math.max(fut ? fut.ts : 0, liqTs);
    res.json({
      ok: true, data_ts: ts || null, stale: staleOf(ts, 7200), age_sec: ageSec(ts), covered_exchanges: covered,
      funding: funding == null ? null : { value: funding, pct: +(funding * 100).toFixed(4), sent: fSent },
      liquidation: { total_24h: total24, long_24h: long24, short_24h: short24, imbalance: imb == null ? null : +imb.toFixed(3), sent: lSent }
    });
  }));

  /* BTC 预言机（代理到独立引擎 127.0.0.1:3400，30s 缓存；引擎挂不影响其他功能） */
  app.get('/api/oracle', wrap(async (req, res) => {
    const data = await withCache('oracle', 30000, async () => {
      const r = await fetch('http://127.0.0.1:3400/predict', { signal: AbortSignal.timeout(8000) });
      return r.json();
    }).catch(() => null);
    if (!data || data.ok === false) return res.json({ ok: false, error: 'oracle_unavailable' });
    res.json(data);
  }));

  /* BTC 预言机精度统计（多窗口 acc + 每日趋势 + 因子排行，30s 缓存） */
  app.get('/api/oracle/stats', wrap(async (req, res) => {
    const data = await withCache('oracle-stats', 30000, async () => {
      const r = await fetch('http://127.0.0.1:3400/stats', { signal: AbortSignal.timeout(8000) });
      return r.json();
    }).catch(() => null);
    if (!data || data.ok === false) return res.json({ ok: false, error: 'oracle_unavailable' });
    res.json(data);
  }));

  /* 市场状态分析（120s 缓存） */
  const { fetchMarketAnalysis } = require('./market_analyzer');
  app.get('/api/market-analysis', wrap(async (req, res) => {
    try {
      const data = await withCache('market-analysis', 120000, () => fetchMarketAnalysis(db));
      res.json({ ok: true, data: data });
    } catch(e) {
      res.json({ ok: false, error: e.message });
    }
  }));
/* ---------------- 登录专享 ---------------- */

  // ---------- 卡密体系（2026-12-05）----------
  const _ck = require('./cardkey');
  _ck.ensureSchema(db);

  app.post('/api/member/redeem', requireAuth, wrap((req, res) => {
    const result = _ck.redeem(db, req.user, (req.body || {}).code);
    res.status(result.ok ? 200 : 400).json(result);
  }));

  app.get('/api/member/membership', requireAuth, wrap((req, res) => {
    const u = db.prepare('SELECT id, username, nickname, expires_at, permanent, is_owner, member_source, status FROM users WHERE id=?').get(req.user.id);
    const vip = require('./auth').vipOf(u);
    res.json({ ok: true, vip, expires_at: u.expires_at, permanent: !!u.permanent, member_source: u.member_source || 'legacy' });
  }));

  app.post('/api/admin/cardkeys/generate', requireCardOwner, wrap((req, res) => {
    const b = req.body || {};
    const result = _ck.genBatch(db, {
      count: Number(b.count) || 10,
      days: Number(b.days) || 30,
      note: b.note ? String(b.note) : null,
      actor: req.user.username
    });
    res.json({ ok: true, batch: result.batch, days: result.days, codes: result.codes });
  }));

  app.get('/api/admin/cardkeys', requireCardOwner, wrap((req, res) => {
    const q = req.query || {};
    const opts = {
      status: (q.status || 'all').toString(),
      batch: q.batch ? String(q.batch) : null,
      q: q.q ? String(q.q) : null,
      sort: q.sort ? String(q.sort) : 'id',
      order: q.order === 'asc' ? 'asc' : 'desc',
      limit: Math.min(Number(q.limit) || 50, 1000),
      offset: Math.max(0, Number(q.offset) || 0)
    };
    res.json({ ok: true, stats: _ck.stats(db), total: _ck.listCount(db, opts),
      page: { limit: opts.limit, offset: opts.offset }, rows: _ck.list(db, opts) });
  }));

  app.get('/api/admin/cardkeys/audit', requireCardOwner, wrap((req, res) => {
    const q = req.query || {};
    res.json({ ok: true, ..._ck.auditList(db, {
      action: q.action ? String(q.action) : 'all',
      actor: q.actor ? String(q.actor) : null,
      q: q.q ? String(q.q) : null,
      limit: Math.min(Number(q.limit) || 100, 500),
      offset: Math.max(0, Number(q.offset) || 0)
    }) });
  }));

  app.post('/api/admin/cardkeys/revoke-batch', requireCardOwner, wrap((req, res) => {
    const b = req.body || {};
    const codes = Array.isArray(b.codes) ? b.codes : [];
    if (!codes.length) return res.status(400).json({ ok: false, error: 'codes_required' });
    res.json(_ck.revokeBatch(db, codes, req.user.username));
  }));

  app.post('/api/admin/cardkeys/revoke', requireCardOwner, wrap((req, res) => {
    const result = _ck.revoke(db, (req.body || {}).code, req.user.username);
    res.status(result.ok ? 200 : 400).json(result);
  }));

  app.get('/api/admin/cardkeys/export', requireCardOwner, wrap((req, res) => {
    const q = req.query || {};
    let rows;
    let meta;
    if (q.batch) {
      rows = _ck.list(db, { status: q.status || 'unused', batch: String(q.batch), limit: 1000 });
      meta = { batch: String(q.batch) };
    } else {
      rows = _ck.list(db, { status: 'unused', limit: 1000 });
      meta = { batch: null };
    }
    const txt = _ck.exportText(rows, meta);
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="w1-cardkeys-' + Date.now() + '.txt"');
    res.send(txt);
  }));

  app.get('/api/member/lsr', requireVip, wrap((req, res) => {
    const t = store.latestLsr(db, 'trader');
    const w = store.latestLsr(db, 'whale');
    const pick = (p) => p && p.data && Array.isArray(p.data.data) ? p.data.data.slice(0, 20) : [];
    const ts = Math.max(t ? t.ts : 0, w ? w.ts : 0);
    res.json({
      ok: true, data_ts: ts || null, stale: staleOf(ts, 600), age_sec: ageSec(ts),
      trader: pick(t), whale: pick(w),
      updated_at: { trader: t && t.data ? t.data.updated_at : null, whale: w && w.data ? w.data.updated_at : null }
    });
  }));

  app.get('/api/member/funding-arb', requireVip, wrap((req, res) => {
    const arb = store.latestFundingArb(db);
    const rows = arb && arb.data && arb.data.data ? arb.data.data : [];
    res.json({
      ok: true, data_ts: arb ? arb.ts : null, stale: staleOf(arb && arb.ts, 600), age_sec: ageSec(arb && arb.ts),
      rows: rows.slice(0, 50), updated_at: arb && arb.data ? arb.data.updated_at : null
    });
  }));

  app.get('/api/member/consensus', wrap((req, res) => {
    const cons = store.latestConsensus(db);
    const arr = Array.isArray(cons && cons.data) ? cons.data : [];
    res.json({
      ok: true, data_ts: cons ? cons.ts : null, stale: staleOf(cons && cons.ts, 1200), age_sec: ageSec(cons && cons.ts),
      coins: arr.map(c => ({
        symbol: c.display_symbol || c.symbol, decision: c.decision, decision_label: c.decision_label,
        color: c.color, confidence: c.confidence, trust_adjusted_bias: c.trust_adjusted_bias,
        price: c.price, snapshot_date: c.snapshot_date, snapshot_age_hours: c.snapshot_age_hours,
        firing_factors_count: c.firing_factors_count,
        equal_weight: c.equal_weight || null,
        firing_factors: (c.firing_factors || []).slice(0, 20),
        top_factors: (c.top_factors || []).slice(0, 20),
        top_aligned_traders: (c.top_aligned_traders || []).slice(0, 10),
        warning: c.warning || null
      }))
    });
  }));

  app.get('/api/member/countdown', requireVip, wrap((req, res) => {
    const snap = buildEngineSnapshot(ctx);
    res.json({
      ok: true, data_ts: Math.max(snap.ts.futures || 0, snap.ts.fear_greed || 0) || null,
      stale: staleOf(snap.ts.futures, 600),
      posture: { state: snap.posture.state, score: snap.posture.score, days_held: snap.posture.days_held, flip_trigger_zh: snap.posture.flip_trigger_zh },
      countdown: snap.countdown
    });
  }));

  /* ---------------- 交易信号系统（给单引擎 v4.0） ---------------- */
  app.get('/api/signal/overview', requireVip, wrap((req, res) => {
    const signal = require('./signal');
    const settings = signal.loadSettings(db);
    // 引擎状态
    const lastHealth = db.prepare("SELECT detail, ts FROM source_health WHERE source='qq_push' ORDER BY ts DESC LIMIT 1").get();
    // 战绩统计
    // 2026-08-11: 战绩统计聚焦方向引擎（DIR/UNIFIED），旧 ST/FR 引擎已退役
    // 2026-08-31: 战绩统计覆盖实盘全部策略（TIANJI 现役 + 历史 DIR/UNIFIED/LIVE/ALPHA1）
    const stats = db.prepare(`
      SELECT COUNT(*) total,
        SUM(CASE WHEN status='WIN' THEN 1 ELSE 0 END) wins,
        SUM(CASE WHEN status='LOSS' THEN 1 ELSE 0 END) losses,
        SUM(CASE WHEN status='FLAT' THEN 1 ELSE 0 END) flats,
        SUM(CASE WHEN status='OPEN' THEN 1 ELSE 0 END) opens,
        ROUND(AVG(CASE WHEN pnl_pct IS NOT NULL THEN pnl_pct END),2) avg_pnl
      FROM signal_track WHERE strategy IN ('TIANJI','LIVE','UNIFIED','DIR','ALPHA1')`).get();
    const byStrategy = db.prepare(`
      SELECT strategy, COUNT(*) cnt,
        SUM(CASE WHEN status='WIN' THEN 1 ELSE 0 END) wins,
        SUM(CASE WHEN status='LOSS' THEN 1 ELSE 0 END) losses
      FROM signal_track WHERE strategy IN ('TIANJI','LIVE','UNIFIED','DIR','ALPHA1') GROUP BY strategy ORDER BY cnt DESC`).all();
    // 今日推送数
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    const todayCount = Number(db.prepare("SELECT value FROM kv WHERE key=?").get(`signal:daily:${today}`)?.value || 0);
    const fgi = db.prepare('SELECT value, classification FROM fear_greed ORDER BY ts DESC LIMIT 1').get();
    // 主流品种单（BTC/ETH）独立战绩
    const majorStats = db.prepare(`
      SELECT COUNT(*) total,
        SUM(CASE WHEN status='WIN' THEN 1 ELSE 0 END) wins,
        SUM(CASE WHEN status='LOSS' THEN 1 ELSE 0 END) losses,
        SUM(CASE WHEN status='FLAT' THEN 1 ELSE 0 END) flats,
        SUM(CASE WHEN status='OPEN' THEN 1 ELSE 0 END) opens,
        ROUND(AVG(CASE WHEN pnl_pct IS NOT NULL THEN pnl_pct END),2) avg_pnl
      FROM signal_track WHERE symbol IN ('BTC','ETH')`).get() || {};
    // 回测战绩（dir_prod 中低频引擎：训练段+样本外验证，防过拟合双段口径）
    const btStats = (() => {
      try {
        const bt = require('./dir_bt_stats');
        return bt.stats();
      } catch (e) { return null; }
    })();
    res.json({
      ok: true,
      settings,
      enabled: !!settings.enabled,
      stats,
      major_stats: majorStats,
      byStrategy,
      bt_stats: btStats,
      today_count: todayCount,
      fgi: fgi ? { value: fgi.value, classification: fgi.classification } : null,
      last_push: lastHealth ? { detail: lastHealth.detail, ts: lastHealth.ts } : null,
      ts: Math.floor(Date.now() / 1000)
    });
  }));

  app.get('/api/signal/settings', requireAdmin, wrap((req, res) => {
    const signal = require('./signal');
    res.json({ ok: true, settings: signal.loadSettings(db) });
  }));

  app.post('/api/signal/settings', requireAdmin, wrap((req, res) => {
    const signal = require('./signal');
    const patch = req.body || {};
    const saved = signal.saveSettings(db, patch);
    res.json({ ok: true, settings: saved });
  }));

  app.get('/api/signal/history', requireVip, wrap((req, res) => {


    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const major = req.query.major === '1';
    const symFilter = major ? " AND symbol IN ('BTC','ETH')" : '';
    const rows = db.prepare(`
      SELECT id, symbol, direction, entry, stop, target1, target2, rr, pos_pct, status,
             pnl_pct, reason, strategy, pushed_at, resolved_at, leverage, notional_usd, margin_usd
      FROM signal_track WHERE 1=1${symFilter} ORDER BY id DESC LIMIT ?`).all(limit);
    // 实时浮盈：按指标战绩真实本金 10000U 计算（10000u × 仓位% × 涨跌幅，与回测口径一致）
    const signal = require('./signal');
    let curMap = null;
    try {
      const snaps = signal.futuresSnapshots(db, 1);
      if (snaps.length) curMap = snaps[snaps.length - 1].m;
    } catch (e) { debug('[routes] snapshot err:', e.message); }
    const BASE = 10000;               // 指标战绩真实本金
    for (const r of rows) {
      const posPct = Number(r.pos_pct) || 0;
      const lev = Number(r.leverage) || 100;   // 每行实际杠杆（默认 100 兼容旧数据）
      r.pos_usd_1000 = +(BASE * posPct / 100).toFixed(2);       // 保证金（pos%×本金）
      // 2026-08-26 修复：盈亏 = 实际名义 × 涨跌幅%（旧口径 10000×pos%×lev 与实盘名义脱节，DOGE 虚高一倍）
      const notional = Number(r.notional_usd || 0) || (BASE * posPct / 100 * lev);
      if (r.pnl_pct != null) {
        let fu = (r.direction === 'long' ? 1 : -1) * notional * Number(r.pnl_pct) / 100;
        if (fu < 0) fu = Math.max(fu, -(BASE * posPct / 100));   // 亏损截断到保证金
        r.final_pnl_usd = +fu.toFixed(2);
      } else r.final_pnl_usd = null;
      if (r.status === 'OPEN' && curMap && curMap.has(r.symbol)) {
        const px = Number(curMap.get(r.symbol).current_price);
        const entry = Number(r.entry);
        if (isFinite(px) && px > 0 && isFinite(entry) && entry > 0) {
          const pnl = r.direction === 'long' ? (px - entry) / entry * 100 : (entry - px) / entry * 100;
          let fu = (r.direction === 'long' ? 1 : -1) * notional * pnl / 100;
          if (fu < 0) fu = Math.max(fu, -(BASE * posPct / 100));
          r.live = { price: px, pnl_pct: +pnl.toFixed(2), pnl_usd: +fu.toFixed(2) };
        }
      }
    }
    res.json({ ok: true, rows });
  }));
  // 会员仓位后台：统一引擎 OPEN 单 + 10000u 实际开仓标注 + 实时浮盈 + 引擎判断
  app.get('/api/signal/positions', requireVip, wrap((req, res) => {
    const rows = db.prepare("SELECT * FROM signal_track WHERE status='OPEN' ORDER BY id DESC LIMIT 20").all();
    const signal = require('./signal');
    let curMap = null;
    try { const snaps = signal.futuresSnapshots(db, 1); if (snaps.length) curMap = snaps[snaps.length-1].m; } catch (e) { debug('[routes] curMap err:', e.message); }
    const BASE = 10000;               // 指标战绩真实本金（会员跟单基准）
    const LEVER_DEFAULT = 100;         // 旧单默认杠杆
    for (const r of rows) {
      const posPct = Number(r.pos_pct) || 0;
      // 实际开仓（10000u 当 N 倍用）：优先读建单时存的真实字段，旧单按 pos% 推算
      const lev = Number(r.leverage) || LEVER_DEFAULT;
      const marginUsd = Number(r.margin_usd) || +(BASE * posPct / 100).toFixed(2);
      const notionalUsd = Number(r.notional_usd) || +(marginUsd * lev).toFixed(2);
      const liqPx = Number(r.liq_price) || null;
      r.margin_usd = +marginUsd.toFixed(2);          // 实际保证金（u）
      r.notional_usd = +notionalUsd.toFixed(2);      // 名义仓位（u）
      r.leverage = lev;                               // 实际杠杆
      r.liq_price = liqPx;                            // 爆仓价
      r.notional_multiple = +(notionalUsd / BASE).toFixed(1); // 10000u 当几倍用
      // 实时浮盈（按 10000u 本金 × 仓位% × 涨跌幅 × 杠杆口径，与回测一致）
      if (r.pnl_pct != null) {
        let fu = (r.direction === 'long' ? 1 : -1) * notionalUsd * Number(r.pnl_pct) / 100;
        if (fu < 0) fu = Math.max(fu, -(marginUsd));   // 亏损截断到保证金
        r.final_pnl_usd = +fu.toFixed(2);
      } else r.final_pnl_usd = null;
      if (curMap && curMap.has(r.symbol)) {
        const px = Number(curMap.get(r.symbol).current_price);
        const entry = Number(r.entry);
        if (isFinite(px) && px>0 && isFinite(entry) && entry>0) {
          const pnl = r.direction==='long' ? (px-entry)/entry*100 : (entry-px)/entry*100;
          let fu = (r.direction === 'long' ? 1 : -1) * notionalUsd * pnl / 100;
          if (fu < 0) fu = Math.max(fu, -(marginUsd));
          r.live = { price: px, pnl_pct: +pnl.toFixed(2), pnl_usd: +fu.toFixed(2) };
        }
      }
    }
    // 统一引擎当前判断 + 新方向引擎（公开状态）
    let unified = null, dirEng = null;
    try {
      const eng = require('./experience_engine');
      const st = eng.liveStatus(db, 'BTC');
      unified = { judge: st.judge, order: st.order, ts: st.ts };
    } catch (e) { debug('[routes] unified err:', e.message); }
    try {
      const de = require('./dir_prod');
      const an = de.analyze('BTC', Date.now());
      dirEng = { regime: an.regime, score: an.score, tradeable: an.tradeable, plan: an.plan, levels: an.levels, price: an.price };
    } catch (e) { debug('[routes] dir_prod err:', e.message); }
    res.json({ ok: true, rows, unified, dir_engine: dirEng });
  }));

  /* ---------------- 在线进化状态（/api/tianji/evo） ---------------- */
  app.get('/api/tianji/evo', requireVip, wrap((req, res) => {
    try {
      const tianji = require('./tianji');
      const st = tianji.evoStatus(db);
      return res.json({ ok: true, ...st });
    } catch (e) {
      return res.json({ ok: false, error: e.message });
    }
  }));

  /* ---------------- 开单逻辑可视化（/api/live/reasoning） ---------------- */
  app.get('/api/live/reasoning', requireVip, wrap((req, res) => {
    // 2026-09-07 老板最终口径：开单逻辑可视化 = 真实数据库虚拟运行单的每单研判(reasoning_json/self_review)。
    // 默认展示实盘记录；回测文件仅 ?bt=1 研发对照，不混排进实盘界面。
    const BT_LATEST = path.join(__dirname, '..', 'data', 'tianji_bt_latest.json');
    if (req.query.bt === '1' && fs.existsSync(BT_LATEST)) {
      try {
        const rep = JSON.parse(fs.readFileSync(BT_LATEST, 'utf8'));
        if (rep && Array.isArray(rep.trades) && rep.trades.length) {
          const { buildBtReasoning } = require('./bt_live_view');
          const v = buildBtReasoning(rep);
          return res.json({ ok: true, source: 'backtest', builtAt: rep.builtAt, window: rep.window, count: v.count, list: v.list });
        }
      } catch (e) { debug('[live/reasoning] bt view err:', e.message); }
    }
    const rows = db.prepare("SELECT id, symbol, direction, entry, stop, target1, target2, pos_pct, status, pnl_pct, reason, pushed_at, resolved_at, reasoning_json, self_review FROM signal_track WHERE strategy IN ('TIANJI','LIVE','UNIFIED','DIR','ALPHA1') ORDER BY pushed_at DESC LIMIT 30").all();
    const list = rows.map(r => {
      let rz = null; try { rz = JSON.parse(r.reasoning_json || 'null'); } catch (e) {}
      return {
        id: r.id, symbol: r.symbol, direction: r.direction,
        entry: r.entry, stop: r.stop, target1: r.target1, target2: r.target2,
        pos_pct: r.pos_pct, status: r.status,
        pnl_pct: r.pnl_pct != null ? Number(r.pnl_pct) : null,
        reason: r.reason || null,
        pushed_at: r.pushed_at || null, resolved_at: r.resolved_at || null,
        reasoning: rz, self_review: r.self_review || null
      };
    });
    res.json({ ok: true, count: list.length, list });
  }));

  /* ---------------- 实盘战绩面板（/api/live/stats） ----------------
   * 前端 PANELS.live 数据源：kpi 13项指标 + trades 明细 + equityCurve 净值曲线
   * 数据口径：signal_track 实盘单（TIANJI/LIVE/UNIFIED/DIR/ALPHA1 全策略）
   * 净值：1000u 复利 + 持仓浮盈（equity.js calcEquity）
   */
  app.get('/api/live/stats', requireVip, wrap(async (req, res) => {
    // 2026-09-07 老板最终口径：实盘信号界面 = 策略「虚拟运行」真实给单记录（signal_track 全量，08-14 起连续）。
    // 面板一律展示数据库真实运行单，杜绝与离线回测历史混排导致的"断档/编号错位/分布不符"。
    // 既不做真实交易所接入；回测文件仅作研发对照保留，不充当实盘历史。
    const { buildBtLiveView } = require('./bt_live_view');
    const BT_LATEST = path.join(__dirname, '..', 'data', 'tianji_bt_latest.json');
    if (req.query.bt === '1' && fs.existsSync(BT_LATEST)) {
      try {
        const rep = JSON.parse(fs.readFileSync(BT_LATEST, 'utf8'));
        if (rep && rep.summary && Array.isArray(rep.trades) && rep.trades.length) {
          const v = buildBtLiveView(rep);
          return res.json({ ok: true, source: 'backtest', builtAt: rep.builtAt, window: rep.window, kpi: v.kpi, trades: v.trades, equityCurve: v.equityCurve, ts: Math.floor(Date.now() / 1000) });
        }
      } catch (e) { debug('[live/stats] bt view err:', e.message); }
    } else if (req.query.bt === '1' && !fs.existsSync(BT_LATEST)) {
      debug('[live/stats] bt=1 but no bt latest');
    }
    const equity = require('./equity');
    const signal = require('./signal');
    // 全量实盘单
    const rows = db.prepare("SELECT * FROM signal_track WHERE strategy IN ('TIANJI','LIVE','UNIFIED','DIR','ALPHA1') ORDER BY id DESC LIMIT 500").all();
    // 当前价映射（用于 OPEN 单浮盈）
    let curMap = null;
    try { const snaps = signal.futuresSnapshots(db, 1); if (snaps.length) curMap = snaps[snaps.length - 1].m; } catch (e) { debug('[live/stats] curMap err:', e.message); }
    const pxOf = (sym) => { if (curMap && curMap.has(sym)) return Number(curMap.get(sym).current_price); return null; };

    // 当前净值（提前供仓位权益计算）
    const cur = (() => { try { const c = equity.calcEquity(db); return c; } catch (e) { return { equity: 1000, pnl: 0, openCount: 0 }; } })();

    // 复利贡献映射：按时间序累计净值，每单贡献 = 当时净值 × 价格% × 杠杆 × 仓位%
    // （与净值 1000u 复利口径一致：Σ贡献 = 总盈亏；OPEN 单用最新净值×浮盈）
    const contribMap = new Map();
    let eqWalk = 1000;
    {
      const srt = rows.filter(r => r.status === 'WIN' || r.status === 'LOSS')
        .sort((a, b) => (Number(a.pushed_at) || 0) - (Number(b.pushed_at) || 0));
      for (const r of srt) {
        const pp = Number(r.pnl_pct || 0);
        const notional = Number(r.notional_usd || 0);
        // 2026-08-26 修复：单笔盈亏 = 实际名义 × 价格涨跌%（旧口径 净值×杠杆×pos_pct 把风险预算%误当名义占比，DOGE -50u 虚高一倍）
        // 名义缺失的旧单才回退到 净值×杠杆×pos_pct 估算
        const cf = notional > 0 ? notional * pp / 100 : eqWalk * pp / 100 * (Number(r.leverage || 50)) * (Number(r.pos_pct || 0)) / 100;
        contribMap.set(r.id, cf);
        eqWalk += cf;
      }
    }

    // 单子序号：按开单时间升序（初始单=1）
    const seqById = {};
    rows.slice().sort((a, b) => (a.pushed_at || a.id) - (b.pushed_at || b.id)).forEach((r, i) => { seqById[r.id] = i + 1; });

    // 组装 trades（对齐前端字段：id/symbol/direction/entry/stop/target1/target2/rr/strategy/status/pnl_pct/live_pnl/risk_pct/leverage/t1_hit/opened）
    const trades = rows.map(r => {
      const lev = Number(r.leverage || 50);
      const posPct = Number(r.pos_pct || 0);
      // 仓位实际权益：优先 margin_usd，其次 名义价值/杠杆，最后 当前净值×占比
      let posEquity = null;
      if (r.margin_usd != null) posEquity = Number(r.margin_usd);
      else if (r.notional_usd != null && lev) posEquity = Number(r.notional_usd) / lev;
      else if (posPct > 0) posEquity = (cur.equity || 1000) * posPct / 100;
      const t = {
        id: r.id, seq: seqById[r.id] || r.id, symbol: r.symbol, direction: r.direction,
        entry: r.entry, stop: r.stop, target1: r.target1, target2: r.target2, rr: r.rr,
        strategy: r.strategy || '—', status: r.status,
        pnl_pct: r.pnl_pct != null ? Number(r.pnl_pct) : null,
        risk_pct: r.risk_usd != null && cur && cur.equity ? +(Number(r.risk_usd) / cur.equity * 100).toFixed(2) : +(posPct).toFixed(2),
        risk_usd: r.risk_usd != null ? Number(r.risk_usd) : null,
        leverage: lev, t1_hit: !!r.t1_hit,
        notional_usd: r.notional_usd != null ? Number(r.notional_usd) : null,
        orig_stop: r.orig_stop != null ? Number(r.orig_stop) : null,
        stop_moved: !!(r.t1_hit || (r.orig_stop != null && Math.abs(Number(r.orig_stop) - Number(r.stop || 0)) > 0.0001)),
        pnl_usd: contribMap.has(r.id) ? +contribMap.get(r.id).toFixed(2) : null,
        pos_equity: posEquity != null ? +posEquity.toFixed(2) : null,
        pos_pct: posPct,
        opened: r.pushed_at || r.resolved_at || null,
        resolved: r.resolved_at != null ? Number(r.resolved_at) : null
      };
      // OPEN 单实时浮盈（裸价格%，前端乘杠杆）
      if (r.status === 'OPEN') {
        const px = pxOf(r.symbol), entry = Number(r.entry);
        if (px && entry) {
          const floatPct = r.direction === 'long' ? (px - entry) / entry * 100 : (entry - px) / entry * 100;
          t.live_pnl = +floatPct.toFixed(4);
          const oNotional = Number(r.notional_usd || 0);
          t.pnl_usd = +((oNotional > 0 ? oNotional : eqWalk * (Number(r.leverage || 50)) * (Number(r.pos_pct || 0)) / 100) * floatPct / 100).toFixed(2);
        }
      }
      return t;
    });

    // 净值曲线（equity.js 已有 15min 快照）
    let equityCurve = [];
    try { equityCurve = equity.curve(db, 100000); } catch (e) { debug('[live/stats] curve err:', e.message); }

    // KPI 统计（基于已结算单 WIN/LOSS，加 OPEN 浮盈）
    const settled = rows.filter(r => r.status === 'WIN' || r.status === 'LOSS');
    const wins = settled.filter(r => r.status === 'WIN');
    const losses = settled.filter(r => r.status === 'LOSS');
    const openRows = rows.filter(r => r.status === 'OPEN');
    const total = settled.length;
    const winRate = total > 0 ? (wins.length / total * 100) : null;

    // 每笔已实现收益（pnl_pct = 价格涨跌幅%）；R 倍数 = pnl% / 初始风险%（入场→原始止损距离）
    // 初始风险优先 orig_stop；LOSS 单 stop=出场位（=原始止损）；WIN 单已移保本，用 target1 与 rr 反推：dist=|target1-entry|/rr
    const rVals = settled.map(r => (Number(r.pnl_pct || 0)));
    const riskPctOf = (r) => {
      const en = Number(r.entry || 0);
      if (!en) return null;
      if (r.orig_stop != null && Number(r.orig_stop) !== en) return Math.abs(en - Number(r.orig_stop)) / en * 100;
      const st = Number(r.stop || 0);
      if (st && st !== en && r.status === 'LOSS') return Math.abs(en - st) / en * 100;
      const t1 = Number(r.target1 || 0), rr = Number(r.rr || 0);
      if (t1 && rr > 0) return Math.abs(t1 - en) / rr / en * 100;
      return null;
    };
    const rMultiples = settled.map(r => {
      const pp = Number(r.pnl_pct || 0), riskPct = riskPctOf(r);
      if (!riskPct) return null;
      return pp / riskPct;
    }).filter(v => v != null && isFinite(v));
    const grossWin = rVals.filter(v => v > 0).reduce((a, b) => a + b, 0);
    const grossLoss = Math.abs(rVals.filter(v => v < 0).reduce((a, b) => a + b, 0));
    const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? null : null);
    const avgR = rMultiples.length ? (rMultiples.reduce((a, b) => a + b, 0) / rMultiples.length) : null;
    const best = rVals.length ? Math.max(...rVals) : null;
    const worst = rVals.length ? Math.min(...rVals) : null;
    // 期望值（USD/笔）= (盈利总额-亏损总额)/笔数，按实际名义口径
    const gWinUsdE = settled.filter(r => Number(r.pnl_pct || 0) > 0).reduce((s, r) => s + Number(r.pnl_pct || 0) / 100 * Number(r.notional_usd || 0), 0);
    const gLossUsdE = Math.abs(settled.filter(r => Number(r.pnl_pct || 0) < 0).reduce((s, r) => s + Number(r.pnl_pct || 0) / 100 * Number(r.notional_usd || 0), 0));
    const expUsd = settled.length ? (gWinUsdE - gLossUsdE) / settled.length : null;
    const expVal = expUsd;
    // 风险回报比（平均盈利单 R / 平均亏损单 R）
    const winVals = rVals.filter(v => v > 0), lossVals = rVals.filter(v => v < 0);
    const avgWin = winVals.length ? winVals.reduce((a, b) => a + b, 0) / winVals.length : null;
    const avgLoss = lossVals.length ? Math.abs(lossVals.reduce((a, b) => a + b, 0) / lossVals.length) : null;
    const payoffRatio = (avgWin != null && avgLoss) ? avgWin / avgLoss : null;
    // 总盈亏比（按金额口径：名义×pnl%）
    const gWinUsd = settled.filter(r => Number(r.pnl_pct || 0) > 0).reduce((s, r) => s + Number(r.pnl_pct || 0) / 100 * Number(r.notional_usd || 0), 0);
    const gLossUsd = Math.abs(settled.filter(r => Number(r.pnl_pct || 0) < 0).reduce((s, r) => s + Number(r.pnl_pct || 0) / 100 * Number(r.notional_usd || 0), 0));
    const grossRatioUsd = gLossUsd > 0 ? gWinUsd / gLossUsd : null;
    // 平均持仓时间（小时）
    const holds = settled.map(r => (Number(r.resolved_at || 0) - Number(r.pushed_at || 0)) / 3600000).filter(h => isFinite(h) && h >= 0 && h < 720); // <30天，过滤缺失时间戳污染
    const avgHoldHours = holds.length ? holds.reduce((a, b) => a + b, 0) / holds.length : null;

    // 简化波动/回撤/夏普（基于净值曲线，全量窗口；收益率=Δ净值/前值，百分口径）
    let sharpe = null, sortino = null, calmar = null, maxDrawdownPct = null, maxDDDurDays = null, annVol = null, annRet = null, cvar95 = null;
    const eqSeries = equityCurve.map(p => p.y).filter(v => v != null && v > 0);
    if (eqSeries.length >= 3) {
      const rets = []; // 百分比收益率序列
      for (let i = 1; i < eqSeries.length; i++) rets.push((eqSeries[i] - eqSeries[i - 1]) / eqSeries[i - 1] * 100);
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
      const N = rets.length; // 15min 点数
      annVol = sd ? +(sd * Math.sqrt(96 * 365)).toFixed(2) : null; // 年化波动率（%）
      annRet = mean ? +(mean * 96 * 365).toFixed(2) : null;          // 年化收益（%）
      sharpe = sd ? +(mean / sd * Math.sqrt(96 * 365)).toFixed(2) : null;
      // 下行偏差
      const downs = rets.filter(r => r < 0);
      const downSd = downs.length ? Math.sqrt(downs.reduce((a, b) => a + b * b, 0) / rets.length) : 0;
      sortino = downSd ? +(mean / downSd * Math.sqrt(96 * 365)).toFixed(2) : null;
      // CVaR 95%：最差5%收益均值（%）
      const sorted = [...rets].sort((a, b) => a - b);
      const tail = sorted.slice(0, Math.max(1, Math.floor(sorted.length * 0.05)));
      cvar95 = tail.length ? +(tail.reduce((a, b) => a + b, 0) / tail.length).toFixed(4) : null;
      // 最大回撤（基于净值，按运行峰值百分比）
      let peak = -Infinity, mddPct = 0, ddStart = 0, ddEnd = 0;
      let curDDStart = 0;
      for (let i = 0; i < eqSeries.length; i++) {
        if (eqSeries[i] > peak) { peak = eqSeries[i]; curDDStart = i; }
        const ddPct = peak > 0 ? (peak - eqSeries[i]) / peak * 100 : 0;
        if (ddPct > mddPct) { mddPct = ddPct; ddStart = curDDStart; ddEnd = i; }
      }
      maxDrawdownPct = +mddPct.toFixed(2);
      maxDDDurDays = mddPct > 0 ? +((ddEnd - ddStart) / 96).toFixed(1) : null; // 回撤起点→谷底天数
      calmar = (annRet && maxDrawdownPct) ? +(annRet / maxDrawdownPct).toFixed(2) : null;
    }

    // 策略分布
    const strategyBreakdown = {};
    for (const r of rows) {
      const name = r.strategy || 'OTHER';
      if (!strategyBreakdown[name]) strategyBreakdown[name] = { total: 0, wins: 0, losses: 0, open: 0, pnlLev: 0 };
      strategyBreakdown[name].total++;
      if (r.status === 'OPEN') strategyBreakdown[name].open++;
      if (r.status === 'WIN') strategyBreakdown[name].wins++;
      if (r.status === 'LOSS') strategyBreakdown[name].losses++;
      if (r.status !== 'OPEN' && r.pnl_pct != null) strategyBreakdown[name].pnlLev += Number(r.pnl_pct);
    }

    // 净值头卡（策略模拟净值 + 实盘真实权益双轨）
    const totalPnlUsd = cur.pnl;
    const initEquity = 1000;
    const curEquity = cur.equity;

    const totalPnlPct = +(totalPnlUsd / initEquity * 100).toFixed(2);
    const partialCount = rows.filter(r => r.t1_hit).length;
    // 推算收益率：年化=15min序列年化（annRet）；月化=年化复利折算 (1+annRet)^(1/12)-1
    const projAnnRet = annRet;
    const projMonthRet = (annRet != null && annRet > -100) ? +(((1 + annRet / 100) ** (1 / 12) - 1) * 100).toFixed(2) : null;

    const kpi = {
      curEquity, totalPnlUsd: +totalPnlUsd.toFixed(2), totalPnlPct, initEquity,
      open: cur.openCount, total: settled.length, partialCount,
      winRate: winRate != null ? +winRate.toFixed(1) : null,
      profitFactor: profitFactor != null ? +profitFactor.toFixed(2) : null,
      avgR: avgR != null ? +avgR.toFixed(2) : null,
      annRet, annVol, sharpe, sortino, calmar,
      maxDrawdownPct, maxDDDurDays, projAnnRet, projMonthRet,
      expVal: expVal != null ? +expVal.toFixed(2) : null,
      payoffRatio: payoffRatio != null ? +payoffRatio.toFixed(2) : null,
      grossRatio: grossRatioUsd != null ? +grossRatioUsd.toFixed(2) : null,

      avgHoldHours: avgHoldHours != null ? +avgHoldHours.toFixed(1) : null,
      cvar95, best: best != null ? +best.toFixed(2) : null, worst: worst != null ? +worst.toFixed(2) : null,
      strategyBreakdown
    };

    // v3: 追加最新实时净值点（消除 15min 快照 vs 实时浮盈的曲线错位）
    // 仅在最后一个持久化快照点与当前时间差 >60s 时追加，且值有差异，避免重复堆积
    if (equityCurve.length) {
      const lastPt = equityCurve[equityCurve.length - 1];
      const nowSec = Math.floor(Date.now() / 1000);
      const gapSec = nowSec - (lastPt.ts || 0);
      if (gapSec > 60 && Math.abs(lastPt.y - cur.equity) >= 0.01) {
        equityCurve.push({ ts: nowSec, label: equity.fmtTs(nowSec), y: +cur.equity.toFixed(2), pnl: +cur.pnl.toFixed(2), open: cur.openCount, live: true });
      }
    }

    res.json({ ok: true, kpi, trades, equityCurve, ts: Math.floor(Date.now() / 1000) });
  }));



  app.get('/api/signal/ai', requireVip, wrap(async (req, res) => {
    const adv = require('./ai_advisor');
    const force = req.query.force === '1';
    const r = await adv.getAdvisory(ctx, force);
    res.json(r);
  }));



  app.post('/api/signal/backtest', requireAdmin, wrap(async (req, res) => {
    const bt = require('./backtest');
    if (!ctx.env.db) ctx.env.db = ctx.db; // backtest 引擎需要从 env 访问 db（kv 缓存）
    const opts = Object.assign({ mode: 'okx', days: 30, bar: '1H', symbols: [] }, req.body || {});
    opts.days = Math.min(Math.max(Number(opts.days) || 30, 1), 30);
    if (Array.isArray(opts.symbols)) opts.symbols = opts.symbols.slice(0, 10);
    const r = await bt.runBacktest(ctx, opts);
    res.json(r);
  }));

  app.get('/api/signal/scan', requireAdmin, wrap((req, res) => {
    const signal = require('./signal');
    const dbRead = db;
    const snaps = signal.futuresSnapshots(dbRead, 30);
    const cur = snaps[snaps.length - 1];
    if (!cur) return res.json({ ok: false, error: 'no_futures_data' });
    const settings = signal.loadSettings(dbRead);
    const traderMap = (() => { const m = new Map(); const r = dbRead.prepare("SELECT payload FROM lsr_rankings WHERE mode='trader' ORDER BY ts DESC LIMIT 1").get(); if (r) { try { for (const c of JSON.parse(r.payload).data || []) m.set(c.symbol, c); } catch (e) { debug('[routes] traderMap err:', e.message); } } return m; })();
    const whaleMap = (() => { const m = new Map(); const r = dbRead.prepare("SELECT payload FROM lsr_rankings WHERE mode='whale' ORDER BY ts DESC LIMIT 1").get(); if (r) { try { for (const c of JSON.parse(r.payload).data || []) m.set(c.symbol, c); } catch (e) { debug('[routes] whaleMap err:', e.message); } } return m; })();
    const prev = snaps.length >= 2 ? snaps[snaps.length - 2] : null;
    const coins = [];
    for (const coin of cur.m.values()) {
      try {
        const r = signal.scanCoin({ db: dbRead }, coin, coin.symbol, snaps, prev ? prev.m : null, settings, traderMap, whaleMap);
        coins.push({
          symbol: coin.symbol, price: Number(coin.current_price),
          trend: r.trend, pct: r.pct !== null ? Number(r.pct.toFixed(2)) : null,
          strategy: r.hit ? r.hit.strategy : null,
          direction: r.hit ? r.hit.direction : null,
          factors: r.hit ? r.hit.factors : (r.near ? ['未共振'] : null),
          rr: r.hit ? r.hit.plan.rr : null,
          score: r.hit ? (r.hit.cloud ? r.hit.cloud.score.toFixed(2) : r.hit.score) : null,
          near: r.near || null, skipNote: r.skipNote || null
        });
      } catch (e) { coins.push({ symbol: coin.symbol, error: e.message }); }
    }
    res.json({ ok: true, ts: cur.ts, coins, settings });
  }));

  app.post('/api/signal/trigger', requireAdmin, wrap(async (req, res) => {
    const signal = require('./signal');
    const { symbol, direction, strategy } = req.body || {};
    // 新引擎已接管推送；scan 仅作实时视图（dry-run 不推送、不记冷却）
    const result = await signal.checkAll({ ...ctx, pushFn: async () => false }, { force: true });
    res.json({ ok: true, ...result });
  }));

  /* ---------------- 后台健康 + 手动触发 ---------------- */
  /* ---------- 消息面 API ---------- */
  app.get("/api/news", wrap((req, res) => {
    const cached = getCached();
    let items = cached.items || [];
    if (!items.length) {
      try {
        items = db.prepare('SELECT id,title,content,source,source_label,url,ts,sentiment,influence,bull_w,bear_w,bull_share,score,points,category,scored_by,region,source_tier,geo_mult,relevance,ignored FROM news ORDER BY ts DESC LIMIT 200').all().map(function(r){ return { id: r.id, title: r.title, content: r.content, source: r.source, sourceLabel: r.source_label, url: r.url, ts: r.ts, sentiment: r.sentiment, influence: r.influence, bull_w: r.bull_w, bear_w: r.bear_w, bull_share: r.bull_share, score: r.score, points: r.points, category: r.category, scored_by: r.scored_by, region: r.region, source_tier: r.source_tier, geo_mult: r.geo_mult, relevance: r.relevance, ignored: r.ignored ? 1 : 0, time: r.ts ? new Date(r.ts * 1000).toISOString() : '' }; });
      } catch (e) {}
    }
    const now = Math.floor(Date.now() / 1000);
    const newest = items.length ? Number(items[0].ts || 0) : 0;
    const ageSec = newest ? Math.max(0, now - newest) : null;
    let sources = [];
    try {
      const newsSources = require('./news_sources');
      sources = db.prepare("SELECT source, MAX(ts) m, COUNT(*) n FROM news WHERE ts>=? GROUP BY source ORDER BY n DESC").all(now - 7 * 86400).map(function(s){
        const m = newsSources.metaOf(s.source);
        return { source: s.source, count: s.n, age_sec: s.m ? Math.max(0, now - Number(s.m)) : null, region: m.region, label: m.label, tier: m.tier, geo: m.geo };
      });
    } catch (e) {}
    let bias24 = null;
    try {
      // 2026-11-06：改按 24h 全量 DB 行聚合，不再只看缓存里的最近 100 条（避免「24h 占比」实际只统计几小时）
      const np = require('./news_points');
      const rows24 = db.prepare('SELECT title,ts,source,influence,bull_w,bear_w,points,category,ignored,relevance,region FROM news WHERE ts>=? ORDER BY ts DESC LIMIT 6000').all(now - 86400);
      bias24 = np.aggregate(rows24, 24);
    } catch (e) { bias24 = null; }
    // 载荷瘦身：前端只展示摘要，内容截断到 280 字，降低传输体积
    items = items.map(function(it){ return Object.assign({}, it, { content: it && it.content ? String(it.content).slice(0, 280) : (it ? it.content : null) }); });
    res.json({ ok: true, as_of: now, ts: cached.ts || now, age_sec: ageSec, stale: ageSec == null ? true : ageSec > 4 * 3600, sources, bias_24h: bias24, items, count: items.length });
  }));

  /* ---------- 情报历史校准：查看 + 触发重算 ---------- */
  app.get('/api/news/calibration', wrap((req, res) => {
    const cal = require('./news_calibration');
    const stored = cal.load();
    res.json({ ok: true, calibrated: !!stored, calibration: stored || null });
  }));
  app.post('/api/news/calibration/run', requireAdmin, wrap((req, res) => {
    const cal = require('./news_calibration');
    const days = Math.max(7, Math.min(90, Number((req.body || {}).days) || 30));
    const report = cal.run(db, { days });
    res.json({ ok: true, calibration: report });
  }));
  app.post("/api/news/refresh", auth.requireAdmin, wrap(async (req, res) => {
    const items = await collectNews();
    res.json({ ok: true, items: items.length });
  }));
  app.get('/api/admin/health', requireAdmin, wrap((req, res) => {
    const health = db.prepare(`
      SELECT h.* FROM source_health h
      JOIN (SELECT source, MAX(ts) mts FROM source_health GROUP BY source) q
        ON h.source=q.source AND h.ts=q.mts
      ORDER BY h.ts DESC LIMIT 40`).all();
    const recent = db.prepare('SELECT * FROM source_health ORDER BY id DESC LIMIT 30').all();
    const dbFile = path.join(__dirname, '..', 'data', env.SMOKE === '1' ? 'w1-smoke.db' : 'w1.db');
    let dbBytes = 0;
    try { dbBytes = fs.statSync(dbFile).size; } catch (e) { debug('[routes] dbBytes err:', e.message); }
    const counts = {};
    for (const t of ['prices', 'futures_markets', 'lsr_rankings', 'funding_arb', 'consensus', 'fear_greed', 'openclue_archive', 'verdict_daily', 'users', 'source_health']) {
      counts[t] = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
    }
    res.json({
      ok: true,
      uptime_sec: Math.round((Date.now() - STARTED) / 1000),
      memory_mb: Math.round(process.memoryUsage().rss / 1048576),
      db_bytes: dbBytes,
      table_counts: counts,
      cg_key: { masked: ctx.cg.maskedKey(), cooldown_until: kvGet(db, 'cg_key_invalid_until', 0) || 0, cooling: ctx.cg.isKeyCoolingDown() },
      ai_keys: { a: !!env.DEEPSEEK_KEY_A, b: !!env.DEEPSEEK_KEY_B, model: env.DEEPSEEK_MODEL },
      qq: { appid: env.QQ_APPID, group_openid_set: !!(env.QQ_GROUP_OPENID || '').trim() },
      latest_by_source: health.map(h => ({ source: h.source, ok: !!h.ok, ms: h.ms, ts: h.ts, detail: h.detail })),
      recent
    });
  }));

  app.post('/api/admin/trigger/:job', requireAdmin, wrap(async (req, res) => {
    const job = JOBS[req.params.job];
    if (!job) return res.status(404).json({ ok: false, error: 'unknown_job', jobs: Object.keys(JOBS) });
    const t0 = Date.now();
    const ok = await job(ctx);
    res.json({ ok: true, job: req.params.job, success: ok, ms: Date.now() - t0 });
  }));

  // 系统监控（服务器 CPU / 内存 / 磁盘 / 进程）
  app.get('/api/signal/regime', requireAdmin, wrap((req, res) => {
    // 当前市场体制（总开关状态）
    const rv = kvGet(db, 'signal:regime', null) || {}; const r = typeof rv === 'string' ? (() => { try { return JSON.parse(rv); } catch (e) { return {}; } })() : rv;
    res.json({ ok: true, regime: r });
  }));

  app.get('/api/signal/strategies', requireAdmin, wrap((req, res) => {
    // 策略档案：状态(paper/live/paused) + 战绩摘要 + 出场方式分布
    const engine = require('./engine');
    const strats = engine.loadStrategies(db);
    const list = strats.map(s => {
      const rows = db.prepare("SELECT status, pnl_pct, exit_reason FROM signal_track WHERE strategy=? ORDER BY id DESC LIMIT 30").all(s.meta.id);
      const settled = rows.filter(r => r.status === 'WIN' || r.status === 'LOSS');
      const wins = settled.filter(r => r.status === 'WIN').length;
      const sumPnl = settled.reduce((a, r) => a + Number(r.pnl_pct || 0), 0);
      const reasons = {};
      for (const r of rows) if (r.exit_reason) reasons[r.exit_reason] = (reasons[r.exit_reason] || 0) + 1;
      return {
        id: s.meta.id, name: s.meta.name, regime: s.meta.regime, tf: s.meta.signal_tf,
        status: s.state.status, paper_since: s.state.paper_since,
        trades: settled.length, win_rate: settled.length ? Math.round(wins / settled.length * 100) : 0,
        pnl_sum: +sumPnl.toFixed(2), exits: reasons
      };
    });
    res.json({ ok: true, strategies: list });
  }));

  app.get('/api/signal/exits-stats', requireAdmin, wrap((req, res) => {
    // 出场方式分布（time_stop 占比应 < 30%）
    const rows = db.prepare("SELECT exit_reason, COUNT(*) n FROM signal_track WHERE status IN ('WIN','LOSS','FLAT') AND exit_reason != '' GROUP BY exit_reason ORDER BY n DESC").all();
    const total = rows.reduce((a, r) => a + r.n, 0);
    const timeStop = rows.find(r => r.exit_reason === '超时');
    res.json({ ok: true, total, rows, time_stop_pct: total ? Math.round((timeStop ? timeStop.n : 0) / total * 100) : 0 });
  }));

  app.get('/api/daily-analysis', wrap((req, res) => {
    // William 每日分析（最近 30 天）
    const da = require('./daily_analysis');
    da.ensureTable(db);
    const rows = da.list(db, 30).map(r => ({ date: r.date, sentiment: r.sentiment, label: r.label, color: r.color, summary: r.summary, conclusion: r.conclusion || '', details: r.details, btc: r.btc, eth: r.eth }));
    res.json({ ok: true, rows });
  }));

  app.post('/api/daily-analysis/generate', requireAdmin, wrap(async (req, res) => {
    // 预生成历史（默认 7 天）或生成指定日期
    const da = require('./daily_analysis');
    da.ensureTable(db);
    const { days, date } = req.body || {};
    let result;
    if (date) result = await da.generateOne(db, ctx.env, date, true);
    else result = await da.generateRange(db, ctx.env, Math.min(Math.max(Number(days) || 7, 1), 30));
    res.json({ ok: true, result });
  }));

  app.get('/api/admin/access', requireAdmin, wrap((req, res) => {
    // 访问统计：总览 + 14天趋势 + 24h 时段分布 + 最近访问
    const now = Date.now();
    const d0 = new Date(Date.now() + 8 * 3600 * 1000);
    const today = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate())).getTime() - 8 * 3600 * 1000;
    const todayCount = db.prepare('SELECT COUNT(*) n FROM access_log WHERE ts >= ?').get(today);
    const todayIps = db.prepare('SELECT COUNT(DISTINCT ip) n FROM access_log WHERE ts >= ?').get(today);
    const total = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT ip) ips FROM access_log').get();
    // 14 天每日趋势（含今日）
    const days = [];
    for (let d = 13; d >= 0; d--) {
      const s = new Date(today - d * 86400 * 1000);
      const e = s.getTime() + 86400 * 1000;
      const r = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT ip) ips FROM access_log WHERE ts >= ? AND ts < ?').get(s.getTime(), e);
      days.push({ date: s.toISOString().slice(5, 10), count: r.n, ips: r.ips });
    }
    // 近 24h 时段分布（按小时）
    const hours = [];
    for (let h = 23; h >= 0; h--) {
      const s = now - h * 3600 * 1000;
      const e = s + 3600 * 1000;
      const r = db.prepare('SELECT COUNT(*) n FROM access_log WHERE ts >= ? AND ts < ?').get(s, e);
      const hh = new Date(s).getHours();
      hours.push({ hour: String(hh).padStart(2, '0') + ':00', count: r.n });
    }
    const recent = db.prepare('SELECT ts, ip, ua, path FROM access_log ORDER BY id DESC LIMIT 20').all();
    res.json({ ok: true, today_count: todayCount.n, today_ips: todayIps.n, total_count: total.n, total_ips: total.ips, days, hours, recent });
  }));

  app.get('/api/admin/system-stats', requireAdmin, wrap((req, res) => {
    const run = (cmd) => { try { return execSync(cmd, { timeout: 5000, shell: '/bin/bash' }).toString().trim(); } catch (e) { debug('[routes] exec:', e.message); return ''; } };
    const load = run("cat /proc/loadavg").split(/\s+/).slice(0,3).map(Number);
    const mem = run("free -b | grep ^Mem").split(/\s+/);
    const disk = run("df -B1 / | tail -1").split(/\s+/);
    const pm2 = run("pm2 jlist 2>/dev/null || echo '[]'");
    const top = run("ps -eo user,pid,%cpu,%mem,args --sort=-%cpu | head -7 | tail -6");
    const uptime = run("cat /proc/uptime | cut -d. -f1");
    const os = run("uname -sr");

    let pm2Processes = [];
    try { pm2Processes = JSON.parse(pm2).map(p => {
      // pm2 jlist 的 status/restart_time/pm_uptime 都在 pm2_env 里（顶层没有），
      // 早期映射读 p.status 恒为 undefined，导致后台所有进程都显示红点。
      const e = p.pm2_env || {};
      const rawStatus = e.status || 'unknown';
      const status = rawStatus === 'online' ? 'running' : rawStatus;
      return {
        name: p.name, pid: p.pid, status,
        status_raw: rawStatus,
        version: e.version || '',
        script: (e.pm_exec_path || e.pm_cwd || '').split('/').pop() || '',
        cpu: (p.monit && p.monit.cpu) || 0,
        mem_bytes: (p.monit && p.monit.memory) || 0,
        uptime_ms: e.pm_uptime ? Math.max(0, Date.now() - e.pm_uptime) : 0,
        restarts: e.restart_time || 0,
        unstable_restarts: e.unstable_restarts || 0,
        max_memory_restart: e.max_memory_restart || 0
      };
    }); } catch (e) { debug('[routes] pm2 list:', e.message); pm2Processes = []; }

    const topLines = top.split('\n').filter(Boolean).map(l => {
      const m = l.match(/^(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
      if (!m) return null;
      const args = (m[5] || '').trim();
      const comm = args.split(/\s+/)[0].split('/').pop() || m[1];
      return { user: m[1], pid: m[2], comm: comm.slice(0, 20), cpu_pct: m[3], mem_pct: m[4], cmd: args.slice(0, 80) };
    }).filter(Boolean);

    const cpus = require('os').cpus().length;
    res.json({
      ok: true, ts: Math.floor(Date.now() / 1000),
      host: run("hostname"),
      os: os || 'unknown',
      uptime_sec: Number(uptime) || 0,
      cpu: { cores: cpus, load_1m: load[0], load_5m: load[1], load_15m: load[2] },
      memory: {
        total_bytes: Number(mem[1]) || 0,
        used_bytes: Number(mem[2]) || 0,
        free_bytes: Number(mem[3]) || 0,
        used_pct: mem[1] ? Math.round(Number(mem[2]) / Number(mem[1]) * 1000) / 10 : 0
      },
      disk: {
        total_bytes: Number(disk[1]) || 0,
        used_bytes: Number(disk[2]) || 0,
        free_bytes: Number(disk[3]) || 0,
        used_pct: disk[1] ? Math.round(Number(disk[2]) / Number(disk[1]) * 1000) / 10 : 0
      },
      pm2: pm2Processes,
      top_cpu: topLines
    });
  }));

  /* ========== 系统蓝图（动态）========== */
  app.get('/api/blueprint', requireAdmin, wrap((req, res) => {
    const tianji = require('./tianji');
    // 1) 进程
    let pm2Processes = [];
    try {
      const execSync = require('child_process').execSync;
      const pm2 = execSync("pm2 jlist 2>/dev/null || echo '[]'", { timeout: 5000 }).toString().trim();
      pm2Processes = JSON.parse(pm2).map(p => {
        const e = p.pm2_env || {};
        const rawStatus = e.status || 'unknown';
        return {
          name: p.name, pid: p.pid,
          status: rawStatus === 'online' ? 'running' : rawStatus,
          status_raw: rawStatus,
          version: e.version || '',
          cpu: (p.monit && p.monit.cpu) || 0,
          mem_mb: p.monit ? Math.round(p.monit.memory / 1048576) : 0,
          restarts: e.restart_time || 0,
          unstable_restarts: e.unstable_restarts || 0,
          uptime_sec: e.pm_uptime ? Math.round(Math.max(0, Date.now() - e.pm_uptime) / 1000) : 0
        };
      });
    } catch (e) { debug('[blueprint] pm2:', e.message); }

    // 2) 数据源健康（最新每源）
    const health = db.prepare("SELECT h.* FROM source_health h JOIN (SELECT source, MAX(ts) mts FROM source_health GROUP BY source) q ON h.source=q.source AND h.ts=q.mts ORDER BY h.ts DESC LIMIT 60").all();

    // 3) 核心表新鲜度
    const freshness = [];
    const freshTables = [
      ['prices', '价格', 'ts'], ['futures_markets', '合约', 'ts'],
      ['fear_greed', '恐慌贪婪', 'ts'], ['consensus', 'KOL共识', 'ts'],
      ['liquidation', '清算', 'ts'], ['news', '新闻', 'created_at'],
      ['macro_snapshot', '宏观', 'ts'], ['lsr_rankings', '多空比', 'ts']
    ];
    for (const row of freshTables) {
      const table = row[0], label = row[1], col = row[2];
      try {
        const r = db.prepare("SELECT MAX(" + col + ") m FROM " + table).get();
        const last = r && r.m ? Number(r.m) : 0;
        const tsMs = last > 1e12 ? last : last * 1000;
        freshness.push({ table: table, label: label, minutes: tsMs ? Math.round((Date.now() - tsMs) / 60000) : null });
      } catch (e) { freshness.push({ table: table, label: label, minutes: null }); }
    }

    // 4) tianji 状态
    let tianjiState = { watch: tianji.WATCH.length, weekend_blocked: tianji.weekendBlocked(Date.now()) };
    try { tianjiState.stats = tianji.tianjiStatus(db); } catch (e) { tianjiState.stats = null; }

    // 5) OKX 状态
    let okxState = null;
    try {
      const okx = require('./okx_executor');
      okxState = {
        auto: okx.getAutoOn ? okx.getAutoOn(db) : null,
        follow_ratio: okx.getFollowRatio ? okx.getFollowRatio(db) : null,
        leverage: okx.getLevSetting ? okx.getLevSetting(db) : null,
        risk_pct: okx.getRiskPct ? okx.getRiskPct(db) : null
      };
    } catch (e) { debug('[blueprint] okx:', e.message); }

    // 6) 引擎模块清单
    let engineModules = [];
    try { engineModules = fs.readdirSync(path.join(__dirname)).filter(f => f.endsWith('.js')); } catch (e) {}

    // 7) 核心表计数
    const tableCounts = {};
    for (const t of ['prices', 'futures_markets', 'news', 'signal_track', 'fear_greed', 'funding_history', 'lsr_history']) {
      try { tableCounts[t] = db.prepare("SELECT COUNT(*) c FROM " + t).get().c; } catch (e) { tableCounts[t] = null; }
    }

    // 8) 拓扑图：分层节点 + 连通度 + 详情
    const NOW = Math.floor(Date.now() / 1000);
    const srcHealthRows = db.prepare("SELECT source, ok, ms, detail, ts FROM source_health").all();
    // 最新每源状态
    const latestBySrc = {};
    for (const r of srcHealthRows) {
      if (!latestBySrc[r.source] || r.ts > latestBySrc[r.source].ts) latestBySrc[r.source] = r;
    }
    // 每源最近 N 次健康历史（趋势）
    const srcGroups = {};
    for (const r of srcHealthRows) { (srcGroups[r.source] = srcGroups[r.source] || []).push(r); }
    for (const k in srcGroups) srcGroups[k].sort((a,b)=>b.ts-a.ts);

    // 数据源分组归类
    const srcClassify = [
      { group: '行情/合约', prefix: ['gate_spot','cg_futures','okx_global','cgpro_fut','yahoo'] },
      { group: '多空/清算', prefix: ['lsr','cg_liquidation','cgpro_liq','cgpro_hl','cgpro_posdist'] },
      { group: '情绪/共识', prefix: ['cg_fear_greed','lsr_consensus','kol_watch'] },
      { group: '宏观/经济', prefix: ['fred','macro_indicators','yahoo_earnings'] },
      { group: '新闻', prefix: ['news_'] },
      { group: '其他', prefix: ['qq_push','openclue','ai_daily'] }
    ];
    // 各源真实采集节奏（分钟）：滞后判定按自身 SLA，日更源不再被 1h 阈值误报
    const srcSla = (src) => {
      if (src === 'fred' || src === 'etf_archive' || src === 'ai_daily_verdict' || src === 'yahoo_earnings') return 1560;
      if (src === 'qq_push') return 1440;
      if (src === 'openclue_archive') return 240;
      if (src === 'kol_watch') return 180;
      if (src === 'macro_indicators') return 120;
      if (src.startsWith('cgpro_')) return 90;
      if (src.startsWith('news_')) return 60;
      if (src.startsWith('cg_liquidation_')) return 60;
      return 30;
    };
    const slaLabel = (m) => m >= 1440 ? '日更' : m >= 180 ? '3h' : m >= 90 ? '90m' : m >= 60 ? '1h' : m + 'm';
    // v5.1.2 起清算改为 AGG 单次聚合（覆盖 8 所）。AGG 新鲜时，各所旧行只是历史回退数据，
    // 不应在蓝图里算作 8 个独立「滞后源」。
    const aggRow = latestBySrc['cg_liquidation_agg'];
    const aggFresh = !!(aggRow && aggRow.ts && (NOW - aggRow.ts) <= 7200);
    const isLegacyLiq = (src) => src.startsWith('cg_liquidation_') && src !== 'cg_liquidation_agg' && aggFresh;

    const srcNodes = Object.keys(latestBySrc).filter(src => !isLegacyLiq(src)).map(src => {
      const st = latestBySrc[src];
      const mins = st.ts ? Math.round((NOW - st.ts) / 60) : null;
      let group = '其他';
      for (const c of srcClassify) {
        if (c.prefix.some(p => src.startsWith(p))) { group = c.group; break; }
      }
      const hist = (srcGroups[src] || []).slice(0, 20).map(r => ({ ok: !!r.ok, ms: r.ms, ts: r.ts }));
      const okCount = hist.filter(h => h.ok).length;
      const sla = srcSla(src);
      return {
        source: src, group, ok: !!st.ok, minutes: mins, ms: st.ms, detail: st.detail || '',
        sla_min: sla, cadence: slaLabel(sla),
        stale: mins != null && mins > sla,
        health_ok: hist.length ? okCount : 0, health_total: hist.length,
        up_rate: hist.length ? Math.round(okCount / hist.length * 100) : 100,
        history: hist
      };
    });

    // 数据连通度：按组汇总健康率
    const groupAgg = {};
    for (const n of srcNodes) {
      groupAgg[n.group] = groupAgg[n.group] || { total: 0, ok: 0, stale: 0 };
      groupAgg[n.group].total++;
      if (n.ok) groupAgg[n.group].ok++;
      if (n.stale) groupAgg[n.group].stale++;
    }
    const connectivity = Object.keys(groupAgg).map(g => ({
      group: g, total: groupAgg[g].total, ok: groupAgg[g].ok, stale: groupAgg[g].stale,
      rate: Math.round(groupAgg[g].ok / groupAgg[g].total * 100)
    }));

    // 引擎节点：只列真实存在的模块（重置掉历史虚构项），在位状态由文件系统实测
    const engineDef = [
      { id:'γ1', name:'天机 SmartSignal', mod:'tianji' },
      { id:'δ1', name:'方向引擎', mod:'direction_engine' },
      { id:'ε1', name:'判官引擎', mod:'daily_analysis' },
      { id:'ζ1', name:'BTC 预言机', mod:'btc_chain' },
      { id:'ι1', name:'威廉分析', mod:'market_analyzer' },
      { id:'η1', name:'观点引擎', mod:'hero_brief' },
      { id:'θ1', name:'季节引擎', mod:'altseason' },
      { id:'κ1', name:'宏观仪表盘', mod:'market_global' },
      { id:'λ1', name:'KOL 抓取', mod:'kol_watch' },
      { id:'μ1', name:'清算技术', mod:'qibao7' },
      { id:'ν1', name:'LSR 多空', mod:'whale_collector' },
      { id:'ξ1', name:'筹码分布', mod:'coinglass' },
      { id:'π1', name:'巨鲸动向', mod:'whale-tracker' },
      { id:'ρ1', name:'大户地址', mod:'whale_labels' },
      { id:'σ1', name:'策略执行', mod:'engine' },
      { id:'τ1', name:'市场体制', mod:'regime' },
      { id:'υ1', name:'风控', mod:'risk' },
      { id:'φ1', name:'信号评分', mod:'scorecard' },
      { id:'χ1', name:'山寨雷达', mod:'alt_radar' },
      { id:'ψ1', name:'价格精度层', mod:'precision' }
    ].map(e => ({ ...e, present: fs.existsSync(path.join(__dirname, e.mod + '.js')), live: fs.existsSync(path.join(__dirname, e.mod + '.js')) }));

    res.json({
      ok: true, ts: NOW, version: require('../package.json').version,
      host: require('os').hostname(),
      processes: pm2Processes,
      data_health: health.map(h => ({ source: h.source, ok: !!h.ok, minutes: h.ts ? Math.round((NOW - h.ts) / 60) : null })),
      freshness: freshness,
      tianji: tianjiState,
      okx: okxState,
      engines: engineModules,
      table_counts: tableCounts,
      graph: {
        sources: srcNodes,
        connectivity: connectivity,
        engine_nodes: engineDef,
        processes: pm2Processes
      }
    });

  }));


  /* ========== User Profile ========== */
  app.get('/api/user/profile', auth.requireAuth, (req, res) => {
    const row = db.prepare('SELECT * FROM user_profiles WHERE user_id=?').get(req.user.id);
    res.json({ ok: true, profile: row ? { nickname: row.nickname, title: row.title, avatar_url: row.avatar_url, bio: row.bio } : {} });
  });
  app.post('/api/user/profile', auth.requireAuth, (req, res) => {
    const { nickname, title, avatar_url, bio } = req.body || {};
    db.prepare('INSERT OR REPLACE INTO user_profiles(user_id,nickname,title,avatar_url,bio,updated_at) VALUES(?,?,?,?,?,?)')
      .run(req.user.id, nickname||'', title||'', avatar_url||'', bio||'', Date.now());
    // 同步更新 users.nickname（留言显示名用）
    if (typeof nickname === 'string') {
      const nick = nickname.trim();
      if (!nick || /^[A-Za-z0-9_\-一-龥]{2,24}$/.test(nick)) {
        db.prepare('UPDATE users SET nickname=? WHERE id=?').run(nick || null, req.user.id);
      }
    }
    res.json({ ok: true });
  });

  /* ========== Messages 留言板 ========== */
  // 留言列表（公开可看，登录才能发）
  app.get('/api/messages', (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
    const rows = db.prepare(`
      SELECT m.id, m.user_id, m.username, m.nickname AS msg_nickname, m.content, m.created_at, m.parent_id,
             u.is_owner AS is_owner, u.permanent AS permanent, u.expires_at AS expires_at,
             u.nickname AS user_nickname
      FROM messages m LEFT JOIN users u ON u.id = m.user_id
      ORDER BY m.created_at DESC LIMIT ?`).all(limit);
    // 用 vipOf 动态计算会员等级；昵称：留言快照优先，空则回退当前用户昵称（老留言也能显示新昵称）
    const messages = rows.map(m => ({
      id: m.id, user_id: m.user_id, username: m.username, nickname: m.msg_nickname || m.user_nickname || null, content: m.content, created_at: m.created_at, parent_id: m.parent_id || null,
      vip: vipOf({ is_owner: m.is_owner, permanent: m.permanent, expires_at: m.expires_at })
    }));
    res.json({ ok: true, count: messages.length, messages });
  });

  // 发言/回复（需登录，每人每天最多 5 条；parent_id 为可选回复目标）
  app.post('/api/messages', auth.requireAuth, (req, res) => {
    const content = String((req.body && req.body.content) || '').trim();
    let parentId = parseInt((req.body && req.body.parent_id)) || null;
    if (!content) return res.status(400).json({ ok: false, error: 'empty', message: '内容不能为空' });
    if (content.length > 500) return res.status(400).json({ ok: false, error: 'too_long', message: '单条留言最多 500 字' });
    // 回复目标校验：父留言必须存在
    if (parentId != null) {
      const parent = db.prepare('SELECT id FROM messages WHERE id=?').get(parentId);
      if (!parent) return res.status(400).json({ ok: false, error: 'parent_not_found', message: '回复的留言不存在' });
    }
    // 每日 5 条限制（Asia/Shanghai 自然日：用东八区当天 00:00 的时间戳）
    const tzOffsetMs = 8 * 3600 * 1000; // UTC+8
    const nowUtc = Date.now();
    const dayStartUtc8 = Math.floor((nowUtc + tzOffsetMs) / 86400000) * 86400000 - tzOffsetMs;
    const todayCount = db.prepare('SELECT COUNT(*) c FROM messages WHERE user_id=? AND created_at >= ?').get(req.user.id, dayStartUtc8).c;
    if (todayCount >= 5) {
      return res.status(429).json({ ok: false, error: 'daily_limit', message: '今日留言已达 5 条上限，明天再来吧' });
    }
    const info = db.prepare('INSERT INTO messages(user_id,username,nickname,content,created_at,parent_id) VALUES(?,?,?,?,?,?)')
      .run(req.user.id, req.user.username, req.user.nickname || null, content, Date.now(), parentId);
    res.json({ ok: true, id: info.lastInsertRowid, today_count: todayCount + 1, is_reply: parentId != null });
  });

  // 删除自己的留言
  app.delete('/api/messages/:id', auth.requireAuth, (req, res) => {
    const id = parseInt(req.params.id) || 0;
    // 管理员（admin cookie）或留言本人可删；老板(is_owner)始终可删
    const adminSess = findSession(db, req.cookies[ADMIN_COOKIE], 'admin');
    const isAdmin = !!adminSess || !!req.user.is_owner;
    const info = isAdmin
      ? db.prepare('DELETE FROM messages WHERE id=?').run(id)
      : db.prepare('DELETE FROM messages WHERE id=? AND user_id=?').run(id, req.user.id);
    res.json({ ok: info.changes > 0, error: info.changes ? null : 'not_found' });
  });

  // ============ 清算技术因子（7宝BTC 教学体系量化评分 · 2026-08-10） ============
  // 7 因子：洗盘/出货 · 清算墙 · 爆仓动能 · MM Gamma · 吸筹/派发 · 多空拥挤 · 趋势体制
  // 数据全部来自本地库（futures_markets），无外部依赖；qibao7.js 教学来源见文件头注释
  app.get('/api/qibao', wrap(async (req, res) => {
    try {
      const qibao = require('./qibao7');
      const symbol = String(req.query.symbol || req.query.s || 'BTC').toUpperCase().replace(/USDT$/, '');
      const r = await qibao.qibaoReportAsync(db, symbol);   // 双通道：加密走 W1，非加密走 Yahoo
      res.json(r);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));
  app.get('/api/qibao/list', wrap((req, res) => {
    try {
      const qibao = require('./qibao7');
      const snaps = qibao.listReport(db);
      res.json(snaps);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  }));

  // ============ Coinglass Pro 摘要（2026-08-22：前几个选项卡增强） ============
  // 数据源：cglass-pro 采集器每 5min 写入 cgpro_snapshots（alphanode 中转 Coinglass Pro）
  app.get('/api/cgpro/summary', requireVip, wrap((req, res) => {
    const out = { ok: true, ts: Date.now() };
    try {
      const get = (ep) => { const r = db.prepare('SELECT payload FROM cgpro_snapshots WHERE endpoint=? ORDER BY ts DESC LIMIT 1').get(ep); return r ? JSON.parse(r.payload) : null; };
      // ① 清算热力图（BTC）：按价格聚合清算额 → 当前价上下清算强度
      const hm = get('liq_heatmap_model1');
      if (hm && hm.data && Array.isArray(hm.data.y_axis)) {
        const y = hm.data.y_axis, rows = hm.data.liquidation_leverage_data || [];
        const byPx = new Map();
        for (const r of rows) { const px = y[r[0]]; if (px) byPx.set(px, (byPx.get(px) || 0) + (r[2] || 0)); }
        const pxArr = [...byPx.keys()].sort((a, b) => a - b);
        // 当前价：用 y_axis 中间段最后价格近似（或用 liq_order 最新价）
        const cur = (() => { try { const lo = get('liq_order'); return lo && lo.data && lo.data[0] ? lo.data[0].price : y[Math.floor(y.length / 2)]; } catch (e) { return y[Math.floor(y.length / 2)]; } })();
        const up = pxArr.filter(p => p > cur * 1.001 && p <= cur * 1.05).reduce((s, p) => s + byPx.get(p), 0);
        const down = pxArr.filter(p => p < cur * 0.999 && p >= cur * 0.95).reduce((s, p) => s + byPx.get(p), 0);
        out.heatmap = { cur: Math.round(cur), upUsd: Math.round(up / 1e6), downUsd: Math.round(down / 1e6), bias: up > down ? 'up' : 'down' };
      }
      // ② 大额清算单（最近 6 条 ≥50 万美元）
      const lo = get('liq_order');
      if (lo && Array.isArray(lo.data)) {
        out.orders = lo.data.filter(o => o.usd_value >= 5e5).slice(0, 6).map(o => ({
          ex: o.exchange_name, sym: o.base_asset, px: o.price, usd: Math.round(o.usd_value), side: o.side === 1 ? 'long' : 'short', t: o.time
        }));
      }
      // ③ 最大痛点（BTC 多空）
      const mp = get('liq_max_pain');
      if (mp && Array.isArray(mp.data)) {
        const b = mp.data.find(x => x.symbol === 'BTC');
        if (b) out.maxPain = { long: Math.round(b.long_max_pain_liq_price), short: Math.round(b.short_max_pain_liq_price) };
      }
      // ④ 鲸鱼多空（hl_ls_bytag 最新）
      const wl = get('hl_ls_bytag');
      if (wl && Array.isArray(wl.data) && wl.data.length) {
        const w = wl.data[0];
        out.whale = { longUsd: Math.round(w.long_position_usd), shortUsd: Math.round(w.short_position_usd),
          ratio: w.short_position_usd > 0 ? +(w.long_position_usd / w.short_position_usd).toFixed(2) : null };
      }
    } catch (e) { out.error = e.message; }
    res.json(out);
  }));

  // ============ TIANJI 回测系统 UI（2026-08-21 v3 自定义回测） ============
  // 独立子进程跑回测（--ui --llm --cfg），只读写 data/ 下的状态与结果文件，不碰实盘进程
  const { DEFAULTS: BT_DEFAULTS, PRESETS: BT_PRESETS } = require('./tianji_bt_cfg');
  const BT_STATE = path.join(__dirname, '..', 'data', 'tianji_bt_state.json');
  const BT_LATEST = path.join(__dirname, '..', 'data', 'tianji_bt_latest.json');
  function btAlive(st) {
    if (!st || !st.pid) return false;
    try { process.kill(st.pid, 0); return true; } catch (e) { return false; }
  }
  // 参数默认值 + 预设（前端表单用，与引擎同源 lib/tianji_bt_cfg.js）
  app.get('/api/tianji/bt/defaults', requireVip, wrap((req, res) => {
    res.json({ ok: true, defaults: BT_DEFAULTS, presets: BT_PRESETS, window: { start: BT_DEFAULTS.min_window_start, end: null }, dataStart: BT_DEFAULTS.min_window_start });
  }));
  // 状态：运行中 → 阶段/进度/消息；完成 → done + 时间；异常 → error
  app.get('/api/tianji/bt/status', requireVip, wrap((req, res) => {
    let st = null;
    try { st = JSON.parse(fs.readFileSync(BT_STATE, 'utf8')); } catch (e) {}
    const running = !!(st && st.status === 'running' && btAlive(st));
    if (st && st.status === 'running' && !running) {
      st = { status: 'error', phase: 'dead', progress: st.progress || 0, message: '回测进程中断（可能随主进程重启退出），可重新开始', startedAt: st.startedAt, updatedAt: Date.now() };
    }
    res.json({ ok: true, running, state: st });
  }));
  // 启动回测：body = { params: {...覆盖字段}, from, to, llm }
  app.post('/api/tianji/bt/run', requireVip, wrap((req, res) => {
    try {
      let st = null;
      try { st = JSON.parse(fs.readFileSync(BT_STATE, 'utf8')); } catch (e) {}
      if (st && st.status === 'running' && btAlive(st)) return res.json({ ok: false, error: '已有回测运行中，请等待完成' });
      const body = req.body || {};
      const params = Object.assign({}, BT_DEFAULTS, (body.params && typeof body.params === 'object') ? body.params : {});
      // 数据全量覆盖日硬边界：更早窗口数据不全（news/con 缺失），不可回测
      const dataStart = BT_DEFAULTS.min_window_start || '2026-08-11';
      if (body.from && String(body.from) < dataStart) return res.json({ ok: false, error: '起始日期最早 ' + dataStart + '（数据全量覆盖日 · 更早数据不全不可回测）' });
      if (body.llm === true) params.llm = true;
      else if (body.llm === false) params.llm = false;
      const args = [path.join(__dirname, '..', 'scripts', 'tianji_backtest.js'), '--ui', '--cfg', JSON.stringify(params)];
      if (body.from) { args.push('--from', String(body.from)); }
      if (body.to) { args.push('--to', String(body.to)); }
      const child = spawn(process.execPath, args, { cwd: path.join(__dirname, '..'), detached: true, stdio: 'ignore', env: process.env });
      child.unref();
      fs.writeFileSync(BT_STATE, JSON.stringify({ status: 'running', phase: 'init', progress: 1, message: '启动中…', startedAt: Date.now(), pid: child.pid, updatedAt: Date.now() }));
      info('[tianji-bt] 回测启动 pid=' + child.pid + ' params=' + JSON.stringify(params).slice(0, 300));
      res.json({ ok: true, pid: child.pid });
    } catch (e) {
      error('[tianji-bt] 启动失败:', e.message);
      res.json({ ok: false, error: '启动失败: ' + e.message });
    }
  }));
  // 最近一次回测完整结果
  app.get('/api/tianji/bt/latest', requireVip, wrap((req, res) => {
    try {
      const d = JSON.parse(fs.readFileSync(BT_LATEST, 'utf8'));
      res.json({ ok: true, report: d });
    } catch (e) {
      res.json({ ok: false, error: '暂无回测结果，请先点击「开始回测」' });
    }
  }));
  // 回测历史记录（每次回测存档，最新在前，最多30条）
  app.get('/api/tianji/bt/history', requireVip, wrap((req, res) => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'tianji_bt_history.json'), 'utf8'));
      res.json({ ok: true, history: Array.isArray(d) ? d : [] });
    } catch (e) {
      res.json({ ok: true, history: [] });
    }
  }));

}

const avgYCacheGlobal = new Map();
module.exports = { registerRoutes, dashboardFingerprint };
