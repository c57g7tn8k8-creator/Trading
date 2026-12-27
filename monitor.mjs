#!/usr/bin/env node
/**
 * 擒龙手 · 黄大侠拐点战法 云端监控引擎（零依赖，Node >= 18）
 *
 * 用法：
 *   node monitor.mjs scan <noon|evening|night>   采集日线→判信号→持仓到位检查→写pending/ledger/nav
 *   node monitor.mjs remind <noon|evening|morning>  推送到期入场信号到飞书
 *   node monitor.mjs feedback                     解析GitHub Issue评论反馈（读环境变量）
 *   node monitor.mjs nav                          重建 docs/index.html 净值面板
 *   node monitor.mjs refresh                      手动刷新看板实时估值（按市价给持仓估值，任意时刻可跑）
 *   node monitor.mjs contracts                    合约换月维护（到期切换主力）
 *   node monitor.mjs pool                         月度品种池筛选（每月1日，口径见 settings.pool_screen）
 *
 * 环境变量：
 *   FEISHU_WEBHOOK   飞书群机器人 Webhook（缺失时仅打印不发送，便于本地测试）
 *   FEISHU_SECRET    飞书机器人签名校验密钥（可选）
 *   TODAY_OVERRIDE   强制指定"今天"（YYYY-MM-DD，本地回测用）
 *   FORCE_TRADING_DAY=1  跳过交易日判定（本地调试用）
 *   COMMENT_AUTHOR / COMMENT_BODY  feedback 模式读取
 *   REPO_OWNER       仓库 owner 登录名（仅其评论生效）
 *   NO_WAIT_SCAN=1   remind 跳过"等待扫描完成"的防竞态轮询（本地调试用）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const J = (...p) => path.join(ROOT, ...p);
const readJson = (p, dft) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dft; } };
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); };

const POOL = readJson(J('config/pool.json'), []);
const CANDIDATES = readJson(J('config/candidates.json'), POOL); // 全市场候选品种全集（月度筛池用）
const BLACKOUT = readJson(J('config/blackout.json'), { dates: {} });
const SETTINGS = readJson(J('config/settings.json'), { risk_pct: 0.03, margin_cap: 0.8, max_zone_signals: 3, min_history: 60 });
/* ---------------- 策略版本：三合一组合（2026-12-27 定案） ----------------
 * 生效方式：按信号日期门控 + 版本标记双保险。
 *  - v2On(date) 只对 effective_from 当日及之后「生成」的信号启用新条件；历史重放完全不变。
 *  - 新信号打 strat='combo'，成交登记继承到 trade；checkPositions 按 t.strat 决定 3R 推损系数。
 *  - 此前 pending 信号 / open 持仓无 strat 标记 → 一律沿用旧规则（现有持仓和信号均不动）。
 * 回测引擎 _bt_opt_scan.mjs 的 struct_combo = { noLowerHigh:true, stopBuf:8, pushR:3 } + gate 'penatr:1'。
 */
const STRAT = SETTINGS.strategy_combo || { enabled: false };
const V2_TAG = 'combo';
const v2On = d => !!(STRAT.enabled && typeof d === 'string' && d >= (STRAT.effective_from || '9999-12-31'));
const v2Buf = v2 => v2 ? (STRAT.stop_tick_buf ?? 8) : 3;
const v2PushR = t => t && t.strat === V2_TAG ? (STRAT.push_r ?? 3) : 2;
/** 日线 ATR14（TR 简单均值，与回测引擎 gate 特征逐字一致；只用 i 及之前的 bar，无未来函数） */
function atr14Daily(bars, i) {
  const trs = [];
  for (let j = Math.max(1, i - 13); j <= i; j++) {
    const x = bars[j], p = bars[j - 1];
    if (!x || !p) continue;
    trs.push(Math.max(x.h - x.l, Math.abs(x.h - p.c), Math.abs(x.l - p.c)));
  }
  return trs.length ? trs.reduce((a, v) => a + v, 0) / trs.length : 0;
}
/** 逆色激活附加放行：pen = |trigPx - seg|（破触发线幅度）≥ k × ATR14 */
function oppGatePass(pen, atr14) {
  return atr14 > 0 && pen >= (STRAT.opp_gate_pen_atr ?? 1) * atr14;
}
let CONTRACTS = readJson(J('config/contracts.json'), {});
// 2026-12-07（方案B）：自选单允许登记「池外品种」——只记账、不推 K3 信号。
// 持仓跟踪/估值/手续费按 code 查 SPEC，故 SPEC 必须覆盖 生产池 ∪ 候选全集；
// 信号扫描、换月、筛池仍只遍历 POOL，池外品种不会进入推送链路。
// 顺序 [CANDIDATES, POOL] 保证同 code 时 POOL 的完整条目（含 contract/av/dep）优先。
const MANUAL_UNIVERSE = [...new Map(
  [...CANDIDATES, ...POOL].filter(Boolean).map(s => [s.code, s])
).values()];
const SPEC = Object.fromEntries(MANUAL_UNIVERSE.map(s => [s.code, s]));

const WEBHOOK = process.env.FEISHU_WEBHOOK || '';
const FSECRET = process.env.FEISHU_SECRET || '';
const TODAY_OVERRIDE = process.env.TODAY_OVERRIDE || '';
const FORCE_TD = process.env.FORCE_TRADING_DAY === '1';
// 手动 Run workflow（workflow_dispatch）视为用户显式强制执行，绕过所有幂等守卫（2026-10-29）。
// 外部定时踢腿器（cron-job.org 等）走的也是 workflow_dispatch，但它需要参与幂等去重，
// 故仅在 DISPATCH_FORCE=1 时才绕过；外部触发传 force=0（或省略）即走正常守卫（2026-10-29）。
// 2026-11-06：手动补跑(IS_MANUAL)不再占用整点幂等标记（scan 的 runs / remind 的 last_remind），
// 只记 state.manualRuns 备查——避免提前手动跑一次拦掉后续正点触发（11-06 10:07 手动扫描
// 占用 noon 标记致 11:30 正点跳过）。重复推送由 seen/pending 状态去重兜底。daily 仍写标记
// （日报重复推送无去重手段，且属补报性质）。
// 2026-11-07：日线主源由新浪切换为东方财富 push2his（方案A）——新浪当日K晚间才入库，
// 致15:00收盘日报/作废/持仓触发按昨日数据算（CJ701作废卡延迟8小时）；东财盘中实时更新当日bar。
// 新浪降级为兜底（含主连取数），月度筛池因需持仓量/结算价字段固定走新浪。详见部署运维总存档 3.6 节。
const IS_MANUAL = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.DISPATCH_FORCE === '1';

/* ---------------- 时间（全部按北京时间 CST 处理） ---------------- */
const CST = 8 * 3600 * 1000;
const nowCST = () => new Date(Date.now() + CST);
const todayStr = () => TODAY_OVERRIDE || nowCST().toISOString().slice(0, 10);
const nowStr = () => nowCST().toISOString().slice(0, 16).replace('T', ' ');
const d2s = d => d.toISOString().slice(0, 10);
const addDays = (ds, n) => { const d = new Date(ds + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d2s(d); };
const dayDiff = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const weekday = ds => new Date(ds + 'T00:00:00Z').getUTCDay(); // 0周日 6周六
const pad2 = n => String(n).padStart(2, '0');

/* ---------------- 网络 ---------------- */
async function httpGet(url, timeout = 30000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://finance.sina.com.cn' },
      signal: ac.signal
    });
    return await r.text();
  } finally { clearTimeout(t); }
}

/** 新浪期货日线（兜底源）：具体合约/主连(FG0)均可取；但当日K要到晚间才入库，
 *  收盘后15:00-20:00读不到当天bar（CJ701事件根源）。东财主源失败时回退本函数。
 *  另：东财无持仓量(p)/结算价(s)字段，月度筛池（modePool 沉淀保证金口径）必须走本函数。 */
async function fetchDailySina(sym) {
  const url = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20d=/InnerFuturesNewService.getDailyKLine?symbol=' + sym;
  const t = await httpGet(url);
  const i = t.indexOf('['), j = t.lastIndexOf(']');
  if (i < 0 || j < 0) return [];
  return JSON.parse(t.slice(i, j + 1)).map(x => ({
    d: x.d, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +(x.v || 0),
    p: +(x.p || 0),            // 持仓量（月度筛池算沉淀保证金用）
    s: +(x.s || 0)             // 结算价（缺失时回退收盘价）
  })).filter(b => b.d && isFinite(b.c));
}

/* ---------------- 东财日线（主源，2026-11-07 方案A） ----------------
 * push2his 接口盘中逐笔更新当日bar，15:00收盘即可读到当天完整日K，无需等晚间入库；
 * 夜盘归属与交易所口径一致（周五夜盘并入次一交易日bar，无夜盘品种末根停在当日）。
 * 注意① klines 字段顺序：日期,开,收,高,低,量 —— 收/高与惯用顺序相反，解析勿改序（已实测核对）。
 * 注意② 21:00后末尾会出现"次一交易日"的未完结bar（周末亦可见下周一bar），按 d>今天 丢弃。 */
const EM_MARKET = { shfe: 113, dce: 114, czce: 115, gfex: 225 };
const PREFIX_EXCH = {};
for (const s of [...POOL, ...CANDIDATES]) {
  if (s && s.prefix && s.exch && !PREFIX_EXCH[s.prefix]) PREFIX_EXCH[s.prefix] = s.exch;
}
/** 具体合约取数码（如 FG2701/I2701）→ 东财 secid；郑商所转3位展示码（FG701，东财与新浪展示口径一致）。
 *  主连（FG0）等非4位合约码返回 null → 调用方回退新浪。 */
function emSecid(sym) {
  const m = /^([A-Za-z]+)(\d{4})$/.exec(sym || '');
  if (!m) return null;
  const exch = PREFIX_EXCH[m[1].toUpperCase()];
  const mkt = exch && EM_MARKET[exch];
  if (!mkt) return null;
  const code = exch === 'czce' ? m[1].toUpperCase() + m[2].slice(1) : m[1].toUpperCase() + m[2];
  return mkt + '.' + code;
}
async function fetchDailyEM(sym, includeNext = false) {
  const secid = emSecid(sym);
  if (!secid) return null;
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + secid +
    '&klt=101&fqt=0&lmt=300&end=20500101&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56';
  const j = JSON.parse(await httpGet(url));
  const kl = j && j.data && j.data.klines;
  if (!kl || !kl.length) return null;
  const today = todayStr();
  const arr = kl.map(line => {
    const a = line.split(',');
    return { d: a[0], o: +a[1], c: +a[2], h: +a[3], l: +a[4], v: +(a[5] || 0) };   // 东财序：开,收,高,低
  }).filter(b => b.d && isFinite(b.c) && (includeNext || b.d <= today));   // 默认丢弃次一交易日未完结bar
  // 郑商所 3 位码陷阱（2026-11-16 修）：东财把"历年同后缀合约"拼成一条序列——
  // 请求 115.TA701 返回的是 2016 的 TA701、2017 的 TA701 … 2026 的 TA701 首尾相接，
  // 相邻根间隔 > 60 天即合约断层。旧代码整段喂给状态机，EMA 从 2016 起算、跨年跳空
  // 还会伪造趋势翻转/创新高，污染段基准与"段内额度"。只保留最近一段合约。
  let cut = 0;
  for (let i = 1; i < arr.length; i++) {
    if ((new Date(arr[i].d) - new Date(arr[i - 1].d)) / 864e5 > 60) cut = i;
  }
  return cut ? arr.slice(cut) : arr;
}

/** 次一交易日雏形（2026-11-09）：东财把 21:00 后的夜盘归入次一交易日，故 23:00 扫描时
 *  该 bar 已含整段夜盘行情。取 d > today 的那根，用于"出生即作废"判定；无则 null。 */
async function fetchNextDayBar(sym) {
  try {
    const all = await fetchDailyEM(sym, true);
    if (!all || !all.length) return null;
    const t = todayStr();
    return all.find(b => b.d > t) || null;
  } catch { return null; }
}

/** 夜盘 bar（2026-11-09）：21:00 之后的行情归属**次一交易日**，当日日线（15:00 已收线）完全不含这段。
 *  持仓止损/3R/5R、待入场信号作废只比日线的话，周五夜盘打到的止损要拖到周一 11:31 才发现——
 *  与"烧碱出生即废"同一根因。两个源对夜盘的日期归属不同，合并取极值：
 *    东财日线：夜盘记在 d>today 的次一交易日 bar 上；
 *    新浪3分钟：按日历日记（d=today 且 hh>=21 即今晚夜盘）。
 *  nextTd=次一交易日（业务日），用于退出日期/日志。两源都取不到返回 null。 */
async function nightBarOf(cc, today, nextTd) {
  const parts = [];
  try { const nb = await fetchNextDayBar(cc); if (nb && nb.d > today) parts.push(nb); } catch { }
  try {
    const m3 = await fetch3min(cc);
    const sel = m3.filter(b => b.d.slice(0, 10) === today && +b.d.slice(11, 13) >= 21);
    if (sel.length) {
      parts.push({
        d: nextTd, o: sel[0].o, h: Math.max(...sel.map(b => b.h)),
        l: Math.min(...sel.map(b => b.l)), c: sel[sel.length - 1].c
      });
    }
  } catch { }
  if (!parts.length) return null;
  return {
    d: nextTd, o: parts[0].o,
    h: Math.max(...parts.map(b => b.h)), l: Math.min(...parts.map(b => b.l)),
    c: parts[parts.length - 1].c
  };
}

/** 信号判定用的"当日K"（2026-11-09，补尾盘破线漏判）：日线当日 bar 可能尚未发布（新浪要傍晚）
 *  或只更新到几分钟前，15:00 扫描就看不到尾盘异动。烧碱 SH701 实例：11-06 14:42 H=1545 已破触发线
 *  1543，15:00 扫描没判出，直到 23:00 日线落地才生成信号，提醒槽位变成 night、拖到次一交易日 08:00
 *  推送——那时夜盘（最高 1549）早已把止损 1547 打穿。
 *  做法：把 3 分钟聚合的当日雏形并入日线序列——同日期取极值合并（收盘仍以日线为准，避免 14:57 收盘覆盖
 *  15:00 收盘），日线缺当日则直接追加。21:00 后夜盘归次一交易日，不并入。 */
async function dayBarsForScan(spec, bars, today, prevTd, hmNow, m3cache) {
  if (hmNow >= 21 * 60 || !bars || !bars.length) return bars;
  const last = bars[bars.length - 1];
  if (last.d > today) return bars;
  let m3 = [];
  try {
    if (m3cache && m3cache.has(spec.code)) m3 = m3cache.get(spec.code);
    else {
      try { m3 = await fetch3min(contractSinaCode(spec)); } catch { }
      if (!m3.length) { try { m3 = await fetch3min(spec.code); } catch { } }
      if (m3cache) m3cache.set(spec.code, m3);
    }
  } catch { }
  if (!m3.length) { console.log(`  ${spec.name} 当日K补强失败：3分钟数据不可用，按日线口径判定`); return bars; }
  const pb = partialDayBar(m3, today, prevTd);
  if (!pb) return bars;
  const out = bars.map(b => ({ ...b }));
  const l2 = out[out.length - 1];
  if (l2 && l2.d === today) {
    out[out.length - 1] = { ...l2, h: Math.max(l2.h, pb.h), l: Math.min(l2.l, pb.l) };
  } else {
    out.push(pb);
  }
  return out;
}

/** 日线统一入口：东财为主（盘中实时当日bar），不支持（主连）或失败时回退新浪 */
async function fetchDaily(sym) {
  try { const b = await fetchDailyEM(sym); if (b && b.length) return b; } catch { }
  return fetchDailySina(sym);
}

/** 新浪期货主力连续3分钟K线（约最近1023根，用于ATR止损宽度） */
async function fetch3min(sym) {
  const url = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getFewMinLine?symbol=' + sym + '&type=3';
  const t = await httpGet(url);
  const i = t.indexOf('['), j = t.lastIndexOf(']');
  if (i < 0 || j < 0) return [];
  return JSON.parse(t.slice(i, j + 1)).map(x => ({ d: x.d, o: +x.o, h: +x.h, l: +x.l, c: +x.c }))
    .filter(b => b.d && isFinite(b.c));
}

/** 末尾ATR(n)：用于信号止损宽度（V2优化：区极值±0.5×ATR14，回测PF 1.29→1.46） */
function atrLast(bars, n = 14) {
  if (!bars || bars.length < 2) return 0;
  let s = 0, cnt = 0;
  for (let k = Math.max(1, bars.length - n); k < bars.length; k++) {
    s += Math.max(bars[k].h - bars[k].l,
      Math.abs(bars[k].h - bars[k - 1].c), Math.abs(bars[k].l - bars[k - 1].c));
    cnt++;
  }
  return cnt ? s / cnt : 0;
}

/** 当日交易K线雏形（3分钟聚合）：昨夜夜盘(归属今日) + 今日白天。
 *  夜盘归属规则：交易日T的夜盘开在上一交易日prevTd的日历日晚21:00后（周五夜盘归属周一）；
 *  凌晨0-3点的bar（部分品种深夜盘）归属其日历日当天。 */
function partialDayBar(m3, today, prevTd) {
  if (!m3 || !m3.length) return null;
  const sel = m3.filter(b => {
    const ds = b.d.slice(0, 10), hh = +b.d.slice(11, 13);
    return (ds === today && hh >= 9) || (ds === today && hh < 3) || (ds === prevTd && hh >= 21);
  });
  if (!sel.length) return null;
  return { d: today, o: sel[0].o, h: Math.max(...sel.map(b => b.h)), l: Math.min(...sel.map(b => b.l)), c: sel[sel.length - 1].c };
}

/** 夜盘出生即作废判定（2026-11-09）：夜盘时段(23:00)生成的信号，操作区极值/止损来自当日日线，
 *  而 21:00 后的夜盘已归入次一交易日、根本没参与计算——于是可能出现"一出生止损就已被打穿"的废单。
 *  SH701 实例：11-06 日线 H=1545 → 止损 1547；当夜 21:00-23:00 最高 1549 已破，08:00 仍推了提醒。
 *  返回 null=未破 / 'stop'=破止损 / 'base'=破基准。 */
async function birthVoidCheck(p) {
  const spec = specOf(p.sym);
  const cc = spec ? (contractSinaCode(spec) || p.sym) : p.sym;
  const today = todayStr();
  const nb = await nightBarOf(cc, today, await nextTradingDay(today));
  if (!nb) return null;
  if (p.void_px != null && (p.dir === 'long' ? nb.h > p.void_px : nb.l < p.void_px)) return 'base';
  if (p.stop != null && (p.dir === 'long' ? nb.l <= p.stop : nb.h >= p.stop)) return 'stop';
  return null;
}

/** 信号有效性复核（2026-11-16）：把日线用**当前状态机**重放到信号出生日，
 *  若该日不再产出同向信号，说明原信号是计数口径/数据修正后的伪激活，应从待入场清单撤下。
 *  TA701 11-13 实录：盘中 H=6152 时因"新低当根被误计为 K1"激活（K2=11-12 trig 6074），
 *  收盘 H=6178 后 K2 应为 11-13（trig 6178）、当日不破自身，信号本不该存在，但它已入队并进了日报。
 *  返回 null=仍成立 / 'ghost'=重放后不成立。 */
async function signalGhostCheck(p) {
  const spec = specOf(p.sym);
  if (!spec) return null;
  try {
    const bars = await fetchDaily(contractSinaCode(spec) || p.sym);
    if (!bars.length || !bars.some(b => b.d === p.date)) return null;   // 出生日 bar 尚不可得，不判
    const upto = bars.filter(b => b.d <= p.date).map(b => ({ ...b }));
    const { signals } = replayDaily(upto, spec);
    return signals.some(s => s.date === p.date && s.dir === p.dir) ? null : 'ghost';
  } catch { return null; }
}

/** 提醒推送前作废复检（2026-11-09）：扫描生成与提醒推送之间可能隔着完整一段行情
 *  （夜盘信号 23:00 生成、次日 08:00 提醒，周五夜盘要隔整个周末），期间若已破止损/基准，
 *  推出去的提醒卡就是废单。口径与 scan 生命周期判定一致：日线为主，当日缺根时用 3 分钟补雏形。
 *  返回 null=仍有效 / 'stop' / 'base'。 */
async function pendingVoidCheck(p) {
  // 先复核信号本身是否还成立（计数口径修正后的幽灵信号优先撤下，不依赖价格）
  if (await signalGhostCheck(p)) return 'ghost';
  const spec = specOf(p.sym);
  const cc = spec ? (contractSinaCode(spec) || p.sym) : p.sym;
  let bars = [];
  try { bars = await fetchDaily(cc); } catch { }
  const today = todayStr();
  const hm = +nowStr().slice(11, 13) * 60 + +nowStr().slice(14, 16);
  if (bars.length && bars[bars.length - 1].d < today && hm < 21 * 60) {
    try {
      const m3 = await fetch3min(cc);
      const pb = partialDayBar(m3, today, await prevTradingDay(today));
      if (pb) bars = bars.concat([pb]);
    } catch { }
  }
  // 21:00 后：夜盘归次一交易日，日线当日 bar 不含，需单独并入（否则夜盘已破止损的信号照推提醒卡）
  if (hm >= 21 * 60) {
    const nb = await nightBarOf(cc, today, await nextTradingDay(today));
    if (nb) bars = bars.concat([nb]);
  }
  if (!bars.length) return null;
  const since = bars.filter(b => b.d >= p.date);
  if (p.void_px != null && since.some(b => p.dir === 'long' ? b.h > p.void_px : b.l < p.void_px)) return 'base';
  if (p.stop != null && since.some(b => p.dir === 'long' ? b.l <= p.stop : b.h >= p.stop)) return 'stop';
  return null;
}

/** 持仓估值价：优先3分钟K线最新收盘（新浪日线盘中不更新，会直接沿用昨结导致浮盈浮亏失真），失败回退日线收盘。
 *  传 contract（持仓单自己的合约）时，换月后旧合约持仓只按自己的合约序列估值，不串新主力价格 */
async function liveLastPx(sym, fallback, contract) {
  const spec = specOf(sym);
  const own = contract && contractOf(sym) !== contract;
  const cc = own ? tradeSinaCode(sym, contract) : (contractSinaCode(spec) || sym);
  try { const m3 = await fetch3min(cc); if (m3.length) return m3[m3.length - 1].c; } catch { }
  if (!own) { try { const m3 = await fetch3min(sym); if (m3.length) return m3[m3.length - 1].c; } catch { } }
  try { const b = await fetchDaily(cc); if (b.length) return b[b.length - 1].c; } catch { }
  if (!own && fallback) return fallback;
  return null;
}

/* ---------------- 指标：EMA 三色K ---------------- */
function ema(vals, n) {
  const a = 2 / (n + 1); const out = []; let e = vals[0];
  for (const v of vals) { e = a * v + (1 - a) * e; out.push(e); }
  return out;
}
function addColor(bars) {
  const c = bars.map(b => b.c);
  const e5 = ema(c, 5), e10 = ema(c, 10), e20 = ema(c, 20);
  bars.forEach((b, i) => {
    b.color = (e5[i] > e10[i] && e5[i] > e20[i]) ? 'R'
      : (e5[i] < e10[i] && e5[i] < e20[i]) ? 'G' : 'W';
  });
  return bars;
}

/* ---------------- 日线信号状态机（移植自回测引擎，日线适配版） ----------------
 * 三色K定趋势 → 首K锚定/收盘破锚确认 → 回调创新低计数 → K2触发线
 * → 日线破触发线 = 操作区激活 = K3信号（每区一次，激活即提醒）
 * 提醒后由用户在下时段用3分钟K线新鲜转色入场；创新高/低作废
 * 含：创新高作废补丁、只做第一次回调(zoneUsed)、每区最多3次信号(外层限制)
 */
function replayDaily(daily, spec) {
  addColor(daily);
  const tick = spec.tick;
  let trend = 'none', anchorR = null, anchorG = null, flip = null;
  let base = null, baseJust = false;
  let pull = { n: 0, run: null, k2: null };
  let zoneUsed = false, trig = null, zone = null;
  // 结构过滤用：上一个同向趋势段结束时的段基准（与回测引擎 setTrend 一致，全程记录、仅 v2 生效后判定）
  let lastLongBase = null, lastShortBase = null;
  const signals = [];
  /** 趋势段确立/翻转的统一动作（与回测引擎逐字一致；额外记录上一段 base 供结构过滤） */
  const setTrend = (nt, B, i) => {
    if (base) { if (trend === 'long') lastLongBase = base.px; else if (trend === 'short') lastShortBase = base.px; }
    trend = nt; flip = null;
    base = { px: nt === 'long' ? B.h : B.l, idx: i }; baseJust = true;
    pull = { n: 0, run: null, k2: null };
    zoneUsed = false; trig = null; zone = null;
  };

  for (let i = 1; i < daily.length; i++) {
    const B = daily[i];
    baseJust = false;

    // 1) 趋势状态机
    if (trend === 'none') {
      if (B.color === 'R') {
        if (!anchorR) anchorR = B;
        else if (B.c > anchorR.h) setTrend('long', B, i);
      }
      if (trend === 'none' && B.color === 'G') {
        if (!anchorG) anchorG = B;
        else if (B.c < anchorG.l) setTrend('short', B, i);
      }
    } else if (trend === 'long') {
      if (B.color === 'G') {
        if (!flip) flip = B;
        else if (B.c < flip.l) setTrend('short', B, i);
      } else if (B.color === 'R') flip = null;
    } else {
      if (B.color === 'R') {
        if (!flip) flip = B;
        else if (B.c > flip.h) setTrend('long', B, i);
      } else if (B.color === 'G') flip = null;
    }

    // 2) 创新高作废补丁：触发线未激活时创新高/低，重置基准与回调计数
    // 2026-11-16 修：作废补丁命中 = 本根是新的 T0（创新极值），必须整根排除在回调计数之外。
    // 旧代码更新 base 后，步骤 3 的 B.l < base.px 恒为假（相等），于是同一根被计为 K1 →
    // K2 提前一根、触发位偏低，产生文华公式没有的伪激活。TA701 实例：11-11 新低 5864 被计为 K1，
    // 11-12 成 K2（trig=6074），11-13 H=6178 破 6074 → 云端口径激活；文华 T0=11-11、K1=11-12、
    // K2=11-13（trig=6178），当日不破自身，无信号。故此处置 baseJust 跳过本根计数。
    if (trig && !zoneUsed && base &&
      ((trend === 'long' && B.h > base.px) || (trend === 'short' && B.l < base.px))) {
      trig = null;
      base = { px: trend === 'long' ? B.h : B.l, idx: i };
      pull = { n: 0, run: null, k2: null };
      baseJust = true;
    }

    // 3) 回调计数与K2形成（平底合并：不创新低/高的bar跳过）
    if ((trend === 'long' || trend === 'short') && !zoneUsed && !trig && !baseJust && base) {
      if (trend === 'long') {
        if (B.h > base.px) { base = { px: B.h, idx: i }; pull = { n: 0, run: null, k2: null }; }
        else if (pull.run === null || B.l < pull.run) {
          pull.run = B.l; pull.n++;
          if (pull.n === 2) pull.k2 = B;
        }
      } else {
        if (B.l < base.px) { base = { px: B.l, idx: i }; pull = { n: 0, run: null, k2: null }; }
        else if (pull.run === null || B.h > pull.run) {
          pull.run = B.h; pull.n++;
          if (pull.n === 2) pull.k2 = B;
        }
      }
      if (pull.k2 && !trig) trig = trend === 'long' ? pull.k2.l : pull.k2.h;
    }

    // 4) 触发：本bar破K2极值 → 激活操作区（K2形成当日不可能自破，天然滞后一根）
    if (trig && !zone && !zoneUsed && (trend === 'long' || trend === 'short')) {
      if (trend === 'long' && B.l < trig) {
        zone = { dir: 'long', seg: B.l, born: B.d, trigPx: trig, justBorn: true };
        zoneUsed = true; trig = null;
      } else if (trend === 'short' && B.h > trig) {
        zone = { dir: 'short', seg: B.h, born: B.d, trigPx: trig, justBorn: true };
        zoneUsed = true; trig = null;
      }
    }

    // 5) 操作区内：作废判定 + 激活即信号（每区一次）+ 跟踪极值
    if (zone) {
      if (trend !== zone.dir) zone = null;
      else if (zone.dir === 'long' && base && B.h > base.px) zone = null;   // 创新高作废
      else if (zone.dir === 'short' && base && B.l < base.px) zone = null;
      else {
        zone.seg = zone.dir === 'long' ? Math.min(zone.seg, B.l) : Math.max(zone.seg, B.h);
        if (zone.justBorn) {
          // 操作区激活 = K3信号：提醒用户"下一时段起盯3分钟K线新鲜转色入场"
          // （先通过作废判定再发信号，保证信号发出时操作区仍有效）
          zone.justBorn = false;
          const v2 = v2On(B.d);
          const ref = B.c;
          const buf = v2Buf(v2) * tick;
          const stop = zone.dir === 'long' ? zone.seg - buf : zone.seg + buf;
          const R = zone.dir === 'long' ? ref - stop : stop - ref;
          // 逆色激活：旧口径一刀切禁止（2026-10-21，settings.filter_opp_color）；
          // v2 口径改为附加放行——破触发线幅度 pen ≥ opp_gate_pen_atr × 日线ATR14 才发信号。
          // 8年全品种回测：pen/ATR≥1 放行 96 笔 PF 1.70 / +38,872（顺色信号不受影响）。
          const oppColor = (zone.dir === 'long' && B.color === 'G') || (zone.dir === 'short' && B.color === 'R');
          const pen = zone.dir === 'long' ? (zone.trigPx - zone.seg) : (zone.seg - zone.trigPx);
          const atr14 = v2 ? atr14Daily(daily, i) : 0;
          const blocked = !!SETTINGS.filter_opp_color && oppColor && !(v2 && oppGatePass(pen, atr14));
          // 结构过滤（v2）：当前段基准不高于上一个多头段基准 / 不低于上一个空头段基准 → 逐级下移(上移)
          // 的震荡结构里禁止激活。回测：信号 3025→1115、PF 1.01→1.10、回撤 75105→34774。
          const badStruct = v2 && !!STRAT.no_lower_high && (
            (zone.dir === 'long' && lastLongBase != null && base && base.px <= lastLongBase) ||
            (zone.dir === 'short' && lastShortBase != null && base && base.px >= lastShortBase));
          // 记录本区是否真的产出了信号：被过滤时 zone 仍存活、zoneUsed 仍被消耗，
          // 但 signals 里没有这一笔 → 日报不能把它当"已激活·待入场"列出（2026-11-04 修）。
          zone.hasSignal = R > 0 && !blocked && !badStruct;
          zone.blockedReason = zone.hasSignal ? null : (badStruct ? 'struct' : blocked ? 'opp' : 'r');
          if (zone.hasSignal) {
            signals.push({
              date: B.d, dir: zone.dir, kind: 'activate',
              zoneId: `${zone.born}|${zone.dir}|${zone.trigPx}`,
              ref, stop, R,
              t3: zone.dir === 'long' ? ref + 3 * R : ref - 3 * R,
              t5: zone.dir === 'long' ? ref + 5 * R : ref - 5 * R,
              seg: zone.seg,
              voidPx: base ? base.px : null,  // 作废基准：多头创新高/空头创新低即失效
              strat: v2 ? V2_TAG : null      // 策略版本标记：仅新信号走三合一规则
            });
          }
        }
      }
    }
  }
  return {
    signals, bars: daily,
    // 供"未来三日展望"使用：pullN/pullRun=回调进度，zone=当前存活操作区
    term: {
      trend, base, trig, zoneUsed,
      pullN: pull.n, pullRun: pull.run,
      lastLongBase, lastShortBase,   // 供盘中激活分支做结构过滤（与日线口径一致）
      zone: zone ? {
        dir: zone.dir, seg: zone.seg, born: zone.born, trigPx: zone.trigPx,
        hasSignal: zone.hasSignal !== false, blockedReason: zone.blockedReason || null
      } : null
    }
  };
}

/* ---------------- 未来 N 个交易日信号展望（收盘日报用） ----------------
 * 依据 K3 段内进度推算每个品种"最快还要几步才能出信号"及对应点位：
 *   已激活(zone)      → 等 3 分钟转色入场，T+0（单独列示）
 *   注意：zone 只有 hasSignal=true 才列示。逆色过滤（激活当根收反向色）时 zone 仍存活、
 *   额度已消耗，但从未发出信号，属"本段无资格"，计入额度已用（2026-11-04 修）。
 *   已有触发线(trig)  → 破位即激活，T+1（唯一纳入提醒的类型）
 *   回调 n≥1 无 trig  → 先创新极值形成触发线，再破位，T+2（2026-11-03 起不再提醒）
 *   回调 n=0          → 需三步，T+3（2026-11-03 起不再提醒）
 * 段内额度已用(zoneUsed)的品种在趋势翻转前无资格，单独计数不列示。
 * 当日 bar 补齐（2026-11-04）：新浪日线当日 K 要到晚间才生成，15:20 日报直接用日线
 *   会使最后一根停留在昨日 → 幅度按昨收算、当日已破位也看不到。改用 3 分钟聚合的
 *   当日 K 雏形补 last，与 scan 的盘中激活检测同一口径（partialDayBar）。
 */
async function tradingDaysAfter(d, n) {
  const out = [];
  let x = d;
  for (let i = 0; i < n; i++) { x = await nextTradingDay(x); out.push(x); }
  return out;
}
async function forecastWindow(today, horizon = 3) {
  const dates = await tradingDaysAfter(today, horizon);
  const rows = [], active = [];
  // 资金可负担性（2026-11-05 引入；2026-11-06 口径更新）：与 scan 的 afford 标注同口径。
  // scan 现已改为"资金不足照常推送、卡片内标注"，日报同步只做标注提示（不再说"不会推送"），
  // 避免「日报说待入场、晚间提醒说无信号」的矛盾（I2701 11-05 曾因旧拦截逻辑出现）。
  const _led = readJson(J('data/ledger.json'), { capital: 5000, trades: [], nav: [] });
  const _navLast = (_led.nav || []).slice(-1)[0];
  const _equity = _navLast ? _navLast.equity : _led.capital;   // modeDaily 已先落当日净值点
  const _usedMargin = (_led.trades || []).filter(t => t.status === 'open')
    .reduce((a, t) => a + (t.margin1 || 0) * (t.lots || 1), 0);
  const _avail = Math.max(0, _equity - _usedMargin);   // 下限归零：自选仓占用可超本金，负数无意义
  const prevTd = await prevTradingDay(today);   // 当日夜盘开在 prevTd 日历日晚间
  let usedCnt = 0, failCnt = 0, patched = 0, oppCnt = 0;
  for (const spec of POOL) {
    let bars;
    try { bars = await fetchDailySmart(spec); } catch (e) { failCnt++; continue; }
    if (!bars || bars.length < SETTINGS.min_history) { failCnt++; continue; }
    // 补齐当日 bar：日线接口当日 K 生成晚（实测 15:20/15:41 仍为昨日），
    // 用 3 分钟聚合"昨夜盘 + 今白盘"补 last。取不到时保持日线口径，不会更差。
    if (bars[bars.length - 1].d !== today) {
      try {
        let m3 = [];
        try { m3 = await fetch3min(contractSinaCode(spec)); } catch { }
        if (!m3.length) m3 = await fetch3min(spec.code);
        const pb = partialDayBar(m3, today, prevTd);
        if (pb && pb.d === today) { bars.push(pb); patched++; }
      } catch { /* 3分钟数据不可用：保持日线口径 */ }
    }
    let term;
    try { ({ term } = replayDaily(bars.map(b => ({ ...b })), spec)); } catch (e) { failCnt++; continue; }
    if (!term || (term.trend !== 'long' && term.trend !== 'short')) continue;
    const last = bars[bars.length - 1];
    const dir = term.trend === 'long' ? 'long' : 'short';   // 多头段回调做多／空头段反弹做空

    if (term.zone && term.zone.hasSignal !== false) {
      // 超期作废：有效期 = 激活日次一交易日收盘，超过即失去入场资格
      // 2026-11-16 修：日报在 15:20（已收盘）生成，"有效期至今日收盘"的信号此刻已失效，
      // 旧判定 today > zExpiry 会把它继续列进"已激活·待入场"，误导次日入场。收盘后同判过期。
      const zExpiry = await nextTradingDay(term.zone.born);
      const hmFc = +nowStr().slice(11, 13) * 60 + +nowStr().slice(14, 16);
      if (today > zExpiry || (today === zExpiry && hmFc >= 15 * 60)) { usedCnt++; continue; }
      active.push({
        name: spec.name, contract: spec.contract, dir: term.zone.dir,
        seg: term.zone.seg, born: term.zone.born, expiry: zExpiry,
        margin1: Math.round(last.c * spec.mult * marginRate(spec)),
        avail: Math.round(_avail),
        afford: last.c * spec.mult * marginRate(spec) <= _avail
      });
      continue;
    }
    // 激活当根收反向色被逆色过滤：zone 存活但从未发信号，不能当作"已激活·待入场"。
    // 该段额度同样已被消耗（zoneUsed=true），下面统一计入额度已用。
    if (term.zone && term.zone.hasSignal === false) oppCnt++;
    if (term.zoneUsed) { usedCnt++; continue; }

    let eta, gate, stage;
    if (term.trig) { eta = 1; gate = term.trig; stage = '破位即激活'; }
    else if ((term.pullN || 0) >= 1) { eta = 2; gate = term.pullRun; stage = '先形成触发线'; }
    else { eta = 3; gate = null; stage = '需攒两段回调'; }
    if (eta > horizon) continue;
    if (eta !== 1) continue;   // 2026-11-03 起：只提醒"破位即激活"，未形成触发线的品种不入提醒

    // 门槛方向：空头段需向上突破（正幅度），多头段需向下破位（负幅度）
    const need = gate == null ? null : (dir === 'short' ? gate - last.c : last.c - gate);
    if (need != null && need < 0) continue;   // 已越过门槛（等下一根确认），保险跳过
    const pct = need == null ? null : (dir === 'short' ? 100 * need / last.c : -100 * need / last.c);
    rows.push({
      name: spec.name, contract: spec.contract, dir, eta, gate, stage,
      close: last.c, pct, etaDate: dates[eta - 1]
    });
  }
  // 先按最快出信号日，再按距门槛的绝对幅度（方向无关）
  const absPct = r => r.pct == null ? 9e9 : Math.abs(r.pct);
  rows.sort((a, b) => (a.eta - b.eta) || (absPct(a) - absPct(b)));
  console.log(`  展望：补齐当日bar ${patched} 个，数据失败 ${failCnt} 个，额度已用 ${usedCnt} 个（其中被过滤未发信号 ${oppCnt} 个），已激活 ${active.length} 个（资金不足 ${active.filter(a => a.afford === false).length} 个，可用 ${Math.round(_avail)} 元）`);
  return { rows, active, usedCnt, failCnt, patched, oppCnt, dates };
}
function fmtForecast(fc, today) {
  if (!fc) return '';
  const L = [];
  L.push(`**未来${fc.dates.length}个交易日信号展望**（截至 ${today} 收盘，破位即激活品种，按距门槛幅度排序）`);
  if (fc.active.length) {
    L.push('', `**已激活·待入场（${fc.active.length}）**：` + fc.active.map(a =>
      `${a.name} ${a.contract} ${a.dir === 'long' ? '多' : '空'}（${a.born} 激活，损基 ${a.seg}，有效期至 ${a.expiry} 收盘${a.afford === false ? `｜⚠单手保证金约 ${a.margin1} 元 > 可用 ${a.avail} 元，资金不足` : ''}）`).join('；') +
      '　→ 切 3 分钟图等新鲜转色入场');
    if (fc.active.some(a => a.afford === false)) {
      L.push('', '⚠ 标「资金不足」的品种一手保证金超过可用资金：信号仍会**照常推送**（卡片内有标注），是否入场请您自行判断。');
    }
  }
  if (fc.rows.length) {
    L.push('');
    fc.rows.slice(0, 8).forEach((r, i) => {
      const mark = r.gate == null ? '' : (r.dir === 'short' ? `H>${r.gate}` : `L<${r.gate}`);
      const dist = r.pct == null ? '—' : `${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(2)}%`;
      L.push(`${i + 1}. ${r.name} ${r.contract}｜${r.dir === 'long' ? '回调做多' : '反弹做空'}｜${r.stage} ${mark}（${dist}）→ 最快 ${r.etaDate}`);
    });
  } else {
    L.push('', '全池无品种在窗口内具备"破位即激活"条件（额度已用或触发线尚未形成）');
  }
  L.push('', `段内额度已用 ${fc.usedCnt} 个：翻段前无资格。破位当日收反向色原则上不发信号（三合一组合下破位≥1×ATR14 可放行），结构过滤禁止逐级下移/上移段激活；创新低/高会重置段并清零回调计数。`);
  return L.join('\n');
}

/* ---------------- 交易日历（静态日历优先 → timor.tech + 本地缓存 → 兜底周一至周五） ----------------
 * 2026-10 教训：GitHub Actions（海外节点）访问 timor.tech（国内接口）不稳定，
 * API 失败后兜底逻辑会把"工作日遇法定节假日"（如10月1日周四/2日周五）误判为交易日并发出心跳。
 * 故引入 config/holidays_static.json 静态年度日历作为最高优先级，覆盖期内完全不依赖网络。 */
let HOLIDAYS = readJson(J('data/holidays.json'), {});
const STATIC_CAL = readJson(J('config/holidays_static.json'), null);
async function holidayType(ds) {
  // ① 静态日历（覆盖期内的权威来源）
  if (STATIC_CAL && ds >= STATIC_CAL.from && ds <= STATIC_CAL.to) {
    const wd0 = weekday(ds);
    const staticVerdict = (STATIC_CAL.holidays && STATIC_CAL.holidays[ds]) ? 2
      : ((wd0 === 0 || wd0 === 6) ? 1 : 0);
    const predicted = STATIC_CAL.predicted_from && ds >= STATIC_CAL.predicted_from;
    if (!predicted) return staticVerdict;                    // 官方数据区：直接采用
    // 预测区（2027年，正式安排发布前）：在线API单向佐证——仅当API明确返回节假日时采信，
    // 否则以静态预测为准（API未收录次年安排前会对节假日误报工作日，不可信）
    try {
      const t = await httpGet('https://timor.tech/api/holiday/info/' + ds, 10000);
      const j = JSON.parse(t);
      if (j && j.type && j.type.type === 2) return 2;
    } catch { /* 网络失败，用静态预测 */ }
    return staticVerdict;
  }
  // ② 本地缓存（仅保存 API 权威结果）
  if (HOLIDAYS[ds] !== undefined) return HOLIDAYS[ds];
  // ③ 在线 API
  let type = null;
  try {
    const t = await httpGet('https://timor.tech/api/holiday/info/' + ds, 10000);
    const j = JSON.parse(t);
    if (j && j.type && typeof j.type.type === 'number') type = j.type.type; // 0工作日 1周末 2节假日 3调休
  } catch { /* 网络失败 */ }
  if (type === null) {
    // ④ 兜底：周一至周五视为工作日。【不写缓存】——兜底不是权威结果，持久化会污染后续运行
    return (weekday(ds) >= 1 && weekday(ds) <= 5) ? 0 : 1;
  }
  HOLIDAYS[ds] = type;
  return type;
}
/** 期货交易日：周一至周五 且 非法定节假日（周六调休工作日也不开盘） */
async function isTradingDay(ds) {
  if (FORCE_TD) return true;
  const wd = weekday(ds);
  if (wd === 0 || wd === 6) return false;
  const t = await holidayType(ds);
  return t !== 2;
}
async function nextTradingDay(ds) {
  let d = addDays(ds, 1);
  for (let k = 0; k < 20; k++) {
    if (await isTradingDay(d)) return d;
    d = addDays(d, 1);
  }
  return d;
}
/** 上一交易日（ morning 提醒时段等待前一夜盘扫描时使用） */
async function prevTradingDay(ds) {
  let d = addDays(ds, -1);
  for (let k = 0; k < 20; k++) {
    if (await isTradingDay(d)) return d;
    d = addDays(d, -1);
  }
  return d;
}
/** 禁提醒日：手工黑名单 或 重大假日前一交易日（距下一交易日≥4天且间隔内含法定节假日） */
async function isBlackout(ds) {
  if (BLACKOUT.dates && BLACKOUT.dates[ds]) return BLACKOUT.dates[ds];
  const nxt = await nextTradingDay(ds);
  if (dayDiff(ds, nxt) >= 4) {
    for (let d = addDays(ds, 1); d < nxt; d = addDays(d, 1)) {
      if (await holidayType(d) === 2) return `重大假日前一交易日（下一交易日${nxt}）`;
    }
  }
  return null;
}

/* ---------------- 合约换月（2026-12-13 定案：交割月当月1日切换） ----------------
 * 旧口径为「交割月前一月1日」（≈交割日前45天），实测换月过早：12-01 切 05 时
 * 05 合约成交量仅占 01 的 12.8%，主力资金仍集中在 01，导致月度筛池把 22 品种误删到 4。
 * 新口径：main 合约一直用到其交割月当月1日再切 next，与市场移仓节奏同步。
 * 与 pickContract 的 min_days=15 严格对齐（交割月1日距名义交割15日=14天 < 15 → 顺延下一档）。
 */
function parseContract(spec, code) {
  const digits = code.slice(spec.prefix.length);
  if (spec.exch === 'czce') return { y: 2020 + +digits[0], m: +digits.slice(1) };
  return { y: 2000 + +digits.slice(0, 2), m: +digits.slice(2) };
}
function fmtContract(spec, y, m) {
  return spec.exch === 'czce'
    ? spec.prefix + (y % 10) + pad2(m)
    : spec.prefix + pad2(y % 100) + pad2(m);
}
/** 新浪具体合约代码：一律4位年（郑商所官方3位码 FG701 仅用于展示，新浪接口只认 FG2701） */
const fetchCode = (spec, y, m) => spec.prefix + pad2(y % 100) + pad2(m);
function nextInCycle(spec, y, m) {
  const ms = spec.months;
  const i = ms.indexOf(m);
  return i >= 0 && i < ms.length - 1 ? { y, m: ms[i + 1] } : { y: y + 1, m: ms[0] };
}
/** 换月日 = 该主力合约交割月的当月1日（2026-12-13 由「交割月前一月1日」调整） */
const rolloverDate = (y, m) => `${y}-${pad2(m)}-01`;

/** 名义交割日 = 交割月15日（各所最后交易日近似，用于筛池口径） */
const deliveryDate = (y, m) => `${y}-${pad2(m)}-15`;
/**
 * 挑选代表合约：months 周期中"距名义交割日 ≥ minDays 天"的最近一档；
 * 若最近一档不足 minDays 天（含主力进入交割月的情形），自动顺延下一档。
 * 2026-12-13：minDays 由 60 改为 15，使代表合约恰在交割月当月1日切换，与 rolloverDate 对齐。
 * 返回 { y, m, code, days }
 */
function pickContract(spec, today, minDays) {
  const ms = (spec.months || [1, 5, 9]).slice().sort((a, b) => a - b);
  let y = +today.slice(0, 4), m0 = +today.slice(5, 7);
  for (let round = 0; round < 3; round++) {          // 最多向后找3年
    for (const m of ms) {
      if (round === 0 && m < m0) continue;           // 今年只找当月及以后
      const days = dayDiff(today, deliveryDate(y, m));
      if (days >= minDays) return { y, m, code: fmtContract(spec, y, m), days };
    }
    y++; m0 = 1;
  }
  const m = ms[0];                                    // 兜底（不应到达）
  return { y, m, code: fmtContract(spec, y, m), days: dayDiff(today, deliveryDate(y, m)) };
}
/** 新品种入池时的合约条目初始化（与 pickContract 同一口径） */
function initContract(spec, today, minDays = 15) {
  const c = pickContract(spec, today, minDays);
  const nxt = nextInCycle(spec, c.y, c.m);
  return { main: c.code, next: fmtContract(spec, nxt.y, nxt.m), rollover: rolloverDate(c.y, c.m) };
}

/** 返回本次换月明细 [{code,name,old,neu}]，供 modeContracts 推送持仓切换提醒 */
function advanceContracts(today) {
  const changes = [];
  for (const spec of POOL) {
    let c = CONTRACTS[spec.code];
    if (!c) continue;
    let guard = 0;
    while (today >= c.rollover && guard++ < 12) {
      const old = c.main;
      const cur = parseContract(spec, c.next);
      const nxt = nextInCycle(spec, cur.y, cur.m);
      c = CONTRACTS[spec.code] = {
        main: c.next,
        next: fmtContract(spec, nxt.y, nxt.m),
        rollover: rolloverDate(cur.y, cur.m)
      };
      changes.push({ code: spec.code, name: spec.name, old, neu: c.main });
      console.log(`  换月 ${spec.name}: main=${c.main} next=${c.next} rollover=${c.rollover}`);
    }
  }
  if (changes.length) writeJson(J('config/contracts.json'), CONTRACTS);
  return changes;
}
const contractOf = code => (CONTRACTS[code] && CONTRACTS[code].main) || code;

/* ---------------- 具体合约取数（2026-10-14 修复） ----------------
 * 背景：主连C0是未复权拼接序列，换月后与具体合约价格系统性偏离（玉米同日差30点），
 * 导致状态机信号与用户实际交易/看图的C2701口径不一致。统一改为具体合约优先、主连兜底。 */
const specOf = sym => POOL.find(s => s.code === sym) || SPEC[sym];
/** 品种当前主力合约的新浪取数码（如 C0→C2701、CF0→CF2701），无映射时返回原码 */
function contractSinaCode(spec) {
  if (!spec) return null;
  const c = contractOf(spec.code);
  if (!c || c === spec.code) return spec.code;
  try { const { y, m } = parseContract(spec, c); return fetchCode(spec, y, m); } catch { return spec.code; }
}
/** 日线：先取具体合约，数据不足20根（新合约历史短）回退主连 */
async function fetchDailySmart(spec) {
  const cc = contractSinaCode(spec);
  if (cc && cc !== spec.code) {
    try { const b = await fetchDaily(cc); if (b.length >= 20) return b; } catch { }
  }
  return fetchDaily(spec.code);
}
/** 持仓单自己的合约（展示码如 UR701）→ 新浪取数码（UR2701）：换月后旧合约持仓仍按自己的合约跟踪 */
function tradeSinaCode(sym, contract) {
  const spec = specOf(sym);
  if (!spec || !contract) return contractSinaCode(spec);
  try { const { y, m } = parseContract(spec, contract); return fetchCode(spec, y, m); } catch { return contractSinaCode(spec); }
}
/** 报价网格取整：按品种最小变动价位（玉米1点/铁矿0.5/PTA 2点/棉花5点…）。
 *  止损用保守方向（空头向上取整、多头向下取整——离入场更远，R只增不减）；入场价与R均为网格倍数时3R/5R自动落网格 */
function gridRound(px, tick, dir) {
  if (!tick || !isFinite(px)) return px;
  const eps = 1e-9;
  const v = dir === 'short' ? Math.ceil(px / tick - eps) : Math.floor(px / tick + eps);
  return Math.round(v * tick * 100) / 100;
}

/** 单手单边手续费（元）= 固定值 或 成交金额×比例，再乘券商系数 fee_mult */
function feePerLot(spec, price) {
  const fix = spec.fee_fix || 0;
  const rate = spec.fee_rate ? price * spec.mult * spec.fee_rate : 0;
  return (fix + rate) * (SETTINGS.fee_mult || 1);
}

/* ---------------- 飞书 ---------------- */
function feishuSign() {
  if (!FSECRET) return {};
  const timestamp = String(Math.floor(Date.now() / 1000));
  const s = timestamp + '\n' + FSECRET;
  const sign = crypto.createHmac('sha256', s).update('').digest('base64');
  return { timestamp, sign };
}
async function feishuSend(card) {
  const body = JSON.stringify({ msg_type: 'interactive', card, ...feishuSign() });
  if (!WEBHOOK) {
    console.log('  [DRY-RUN 飞书]', body.slice(0, 400));
    // 云端运行必须有 FEISHU_WEBHOOK secret；为空说明 secret 丢失/改名，按失败处理（2026-10-30）
    if (process.env.GITHUB_ACTIONS) { console.log('  !! 云端运行但 FEISHU_WEBHOOK 为空：请检查仓库 Settings → Secrets → Actions'); process.exitCode = 1; return false; }
    return true;
  }
  try {
    const r = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const j = await r.json();
    // 2026-10-30：推送失败置 exitCode=1（任务变红）。飞书拒绝时旧逻辑仅打日志仍绿勾，
    // 导致 10-30 全天日报/提醒"运行成功"但飞书零送达且无任何告警。
    if (j.code !== 0 && j.StatusCode !== 0) { console.log('  飞书发送失败:', body.slice(0, 120), JSON.stringify(j)); process.exitCode = 1; return false; }
    return true;
  } catch (e) { console.log('  飞书发送异常:', e.message); process.exitCode = 1; return false; }
}
const ftext = (content) => ({ tag: 'div', text: { tag: 'lark_md', content } });
function cardSignal(p, expiry, prio) {
  const dirTxt = p.dir === 'long' ? "<font color='red'>做多 ↑</font>" : "<font color='green'>做空 ↓</font>";
  const colorTxt = p.dir === 'long' ? '转红(R)' : '转绿(G)';
  const els = [
    ftext(`**品种合约**：${p.name} ${p.contract}\n**开仓方向**：${dirTxt}\n**建议手数**：${p.lots} 手`),
    ftext(`**参考价**：${p.ref}（${p.date} 触发时价）\n**止损点位**：${p.stop}（操作区极值±${p.strat === V2_TAG ? `max(0.5×ATR14, ${v2Buf(true)}跳)` : '0.5×ATR14'}，1R=${p.R}点≈${Math.round(p.R * p.mult)}元/手）\n**3R点位**：${p.t3}\n**5R点位**：${p.t5}`),
    ftext(`**操作**：从下一交易时段起盯3分钟K线——出现新鲜${colorTxt}即可入场；一直未转色、或收到"设置作废"通知，则放弃\n信号编号 **#${p.id}**｜反馈有效期至 **${expiry || '?'} 15:00**\n入场后到 GitHub 置顶 Issue 回复：\n**成交 #${p.id}** [实际价] [手数]　或　**未入场 #${p.id}**`)
  ];
  if (prio) {
    const tag = prio.rank === 1 ? '★ 建议优先' : `第 ${prio.rank} 顺位`;
    els.splice(1, 0, ftext(`**⚠ 本时段共 ${prio.total} 个信号并存**：${p.name}、${p.peers}\n**优先级**：${tag}${prio.conflicts ? '（与并存信号/持仓同板块，降级）' : ''}｜单手止损风险 ≈ ${prio.risk1} 元\n资金有限时可只做优先信号，其余回复"未入场"即可，不算违规`));
  }
  if (p.afford === false) {
    // 2026-11-06：资金不足不再拦截，改为卡片内显著标注，是否入场由用户自行判断
    els.splice(1, 0, ftext(`**⚠ 资金不足提示**：单手保证金约 ${p.margin1} 元 > 当前可用 ${p.avail} 元（权益 ${p.equity} − 持仓占用）\n本信号**照常推送**，是否入场请您自行判断；不做的话回复 **未入场 #${p.id}** 即可`));
  }
  if (p.strat === V2_TAG) {
    // 2026-12-27：三合一组合从下一个信号起生效，卡片显式标注版本，便于与旧规则信号区分
    els.splice(1, 0, ftext(`**策略版本｜三合一组合（新）**：结构过滤｜止损缓冲 ≥ 8 跳｜3R 后单手锁 +${STRAT.push_r ?? 3}R｜逆色激活需破位 ≥ 1×ATR14`));
  }
  return {
    config: { wide_screen_mode: true },
    header: { template: 'indigo', title: { tag: 'plain_text', content: `【擒龙手】K3操作区激活 ${p.name} ${p.contract}` } },
    elements: [...els,
      { tag: 'note', elements: [{ tag: 'lark_md', content: `纪律：ATR止损｜3R平半推保本余仓追5R/反向变色｜单手版3R锁+${v2PushR(p)}R｜多个信号并存时回复务必带 #编号` }] }
    ]
  };
}
/** 跟进提醒卡（2026-10-15）：已提醒但未收到成交/未入场反馈的信号，在提醒日之后的交易日重发一次 */
function cardFollowup(p, px, expiry) {
  const dirTxt = p.dir === 'long' ? "<font color='red'>做多 ↑</font>" : "<font color='green'>做空 ↓</font>";
  const colorTxt = p.dir === 'long' ? '转红(R)' : '转绿(G)';
  return {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: `【擒龙手】信号跟进提醒 ${p.name} ${p.contract}` } },
    elements: [
      ftext(`**信号 #${p.id}** 已于 ${p.reminded_at || p.created || '—'} 推送，**尚未收到您的反馈**。\\n若错过首张卡片，以下为完整信息：`),
      ftext(`**品种合约**：${p.name} ${p.contract}\\n**开仓方向**：${dirTxt}\\n**建议手数**：${p.lots} 手`),
      ftext(`**原参考价**：${p.ref}｜**止损**：${p.stop}（1R=${p.R}点≈${Math.round((p.R || 0) * p.mult)}元/手）\\n**3R**：${p.t3}｜**5R**：${p.t5}\\n**当前价**：${px ?? '—'}｜**作废基准**：${p.void_px ?? '—'}`),
      ftext(`**操作**：信号仍有效时，盯3分钟K线出现新鲜${colorTxt}即可入场\\n**反馈有效期至**：${expiry || '?'} 15:00（价格${p.dir === 'long' ? '创新高' : '创新低'}破 ${p.void_px ?? '—'} 将自动作废）\\n请在 GitHub 置顶 Issue 回复：\\n**成交 #${p.id}** [实际价] [手数]　或　**未入场 #${p.id}**`),
      { tag: 'note', elements: [{ tag: 'lark_md', content: `纪律：ATR止损｜3R平半推保本余仓追5R/反向变色｜单手版3R锁+${v2PushR(p)}R${p.strat === V2_TAG ? '（三合一组合）' : ''}｜回复务必带 #编号` }] }
    ]
  };
}
function cardVoid(p, reason) {
  const isStop = reason === 'stop';
  const isGhost = reason === 'ghost';
  return {
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: `【擒龙手】${isStop ? '止损破位作废' : isGhost ? '信号复核作废' : '设置作废'} ${p.name} ${p.contract}` } },
    elements: [
      ftext(isStop
        ? `信号 **#${p.id}**（${p.name} ${p.contract} ${p.dir === 'long' ? '多' : '空'}）**尚未入场**，但价格已破止损位 **${p.stop}**（${p.dir === 'long' ? '跌破' : '涨破'}）。未入场即破止损，继续等待入场将致 R<0，信号失效。\n**请勿再按此信号入场**。`
        : isGhost
        ? `信号 **#${p.id}**（${p.name} ${p.contract} ${p.dir === 'long' ? '多' : '空'}）复核后不成立：按完整日线重算，${p.date} 当日并未真正突破触发线（盘中快照触发的伪激活）。\n**请勿再按此信号入场**；以收盘日报/文华图上的信号为准。`
        : `信号 **#${p.id}**（${p.name} ${p.contract} ${p.dir === 'long' ? '多' : '空'}）操作区已失效：价格${p.dir === 'long' ? '创新高' : '创新低'}突破基准 **${p.void_px}**。\n**请勿再按此信号入场**；若已入场，按原止损纪律执行不受影响。`),
      { tag: 'note', elements: [{ tag: 'lark_md', content: '该信号已关闭，之后的成交/未入场回复不再受理' }] }
    ]
  };
}
function cardFbAck(title, lines, template) {
  return {
    config: { wide_screen_mode: true },
    header: { template: template || 'green', title: { tag: 'plain_text', content: title } },
    elements: [ftext(lines.join('\n'))]
  };
}
function cardTouch(t, label, px, extra) {
  const tk = (SPEC[t.sym] && SPEC[t.sym].tick) || 1;   // 价格按品种tick格式化，去浮点长尾
  return {
    config: { wide_screen_mode: true },
    header: { template: 'indigo', title: { tag: 'plain_text', content: `【擒龙手】到位提醒 ${t.name} ${t.contract}` } },
    elements: [
      ftext(`**${t.name} ${t.contract} 目前已达到${label}点位 ${fmtPx(px, tk)}**\n方向：${t.dir === 'long' ? '多' : '空'}｜入场 ${fmtPx(t.entry, tk)}｜${t.lots} 手${extra ? '\n' + extra : ''}`),
      { tag: 'note', elements: [{ tag: 'lark_md', content: `单号 ${t.id}｜按信号价自动记账，实际不同请到置顶 Issue 回复：平仓 ${t.id} 实际价` }] }
    ]
  };
}
const SLOT_NAME = { noon: '午间', evening: '晚间', night: '早盘' };
function cardHeartbeat(slot, info) {
  const lines = [`**${info.today} ${SLOT_NAME[slot] || slot}时段无入场信号**，系统运行正常。`];
  lines.push(`账户权益 ≈ **${info.equity}** 元｜当前持仓 **${info.opens}** 笔`);
  if (info.lastScan) lines.push(`最近扫描：${info.lastScan}`);
  if (info.blackout) lines.push(`⚠ 今日为禁提醒日：${info.blackout}（持仓止损/3R/5R 提醒不受影响）`);
  return {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: `【擒龙手】心跳 · ${SLOT_NAME[slot] || slot}时段无信号` } },
    elements: [
      ftext(lines.join('\n')),
      { tag: 'note', elements: [{ tag: 'lark_md', content: '低频策略属正常现象，年均信号仅几十笔。不想收心跳可在 config/settings.json 设 "heartbeat": false' }] }
    ]
  };
}

/* ---------------- 账本 / 净值 ---------------- */
function equityNow(ledger, lastPx = {}) {
  let eq = ledger.capital;
  for (const t of ledger.trades) {
    if (t.status === 'closed') eq += t.pnl;
    else {
      eq += (t.realized || 0) - (t.fees || 0);
      const lp = lastPx[t.sym];
      if (lp) eq += (t.dir === 'long' ? lp - t.entry : t.entry - lp) * t.mult * t.lots;
    }
  }
  return Math.round(eq * 100) / 100;
}
/** 保证金率 = 交易所标准(spec.rate) + 期货公司加点（固定值，不考虑交易所临时调整）
 *  2026-10-14 用户定口径：统一按交易所标准+1.5个百分点统计保证金（settings.margin_broker_add） */
function marginRate(spec) { return spec.rate + (SETTINGS.margin_broker_add || 0); }
/** 价格按品种最小变动价位格式化显示（去掉浮点长尾，如玉米2148.4199…→2148）。tick>=1取整，0.5留1位，其余留2位。仅用于展示，不改账本原值 */
function fmtPx(v, tick) {
  if (v == null || !isFinite(+v)) return '-';
  const dec = tick >= 1 ? 0 : (tick >= 0.5 ? 1 : 2);
  return (+v).toFixed(dec);
}
/** 手数=以损定量：max(1, floor(权益×risk_pct/单手风险))，且多手时总保证金+已持仓保证金 ≤ 权益×margin_cap
 *  2026-10-16 增补 usedMargin：第二仓起扣除已持仓占用的保证金，避免双仓保证金超缴 */
function computeLots(equity, R, mult, margin1, usedMargin = 0) {
  const budget = SETTINGS.risk_pct * equity;
  let lots = Math.max(1, Math.floor(budget / (R * mult)));
  while (lots > 1 && margin1 * lots + usedMargin > SETTINGS.margin_cap * equity) lots--;
  return lots;
}

/* ---------------- 同时段多信号优先级（2026-10-16） ----------------
 * 数据结论（21品种一年3分钟回测）：碰撞仅约15%的提醒时段；任何规则与随机的差距在噪声范围内，
 * 但结构性原则有效：同板块品种≈同命运（只取一）、小止损/小保证金略优且不劣于随机、避免"先到先得"。
 * 评分（低者优先）：同板块冲突×10 + 单手止损风险排名 + 单手保证金排名 */
const SECTOR = {
  I: '黑色', HC: '黑色', RB: '黑色',
  L: '塑化', PP: '塑化', V: '塑化', EG: '塑化', TA: '塑化',
  SA: '化工', FG: '化工', MA: '化工', UR: '化工',
  M: '油脂', Y: '油脂', P: '油脂', RM: '油脂', OI: '油脂',
  SR: '软商品', CF: '软商品', CJ: '软商品', C: '谷物'
};
const sectorOf = code => SECTOR[String(code).slice(0, -1)] || '其他';
/** items: 同一提醒时段待推送的信号；openTrades: 当前持仓。返回 Map(id → {rank,total,peers,reason}) */
function slotPriority(items, openTrades) {
  const out = new Map();
  const n = items.length;
  if (n < 2) return out;
  const risk = p => Math.round((p.R || 0) * (p.mult || 1));      // 单手止损风险(元)
  const mgn = p => p.margin1 || 0;
  const rankMap = (key) => {
    const s = [...items].sort((a, b) => key(a) - key(b));
    return new Map(s.map((x, i) => [x.id, i]));
  };
  const rkRisk = rankMap(risk), rkMgn = rankMap(mgn);
  const openSectors = (openTrades || []).map(t => sectorOf(t.sym));
  const score = new Map();
  for (const p of items) {
    const sec = sectorOf(p.sym);
    const conflicts = items.filter(x => x !== p && sectorOf(x.sym) === sec).length
      + openSectors.filter(s => s === sec).length;
    score.set(p.id, conflicts * 10 + (rkRisk.get(p.id) || 0) + (rkMgn.get(p.id) || 0));
  }
  const order = [...items].sort((a, b) => score.get(a.id) - score.get(b.id));
  order.forEach((p, i) => {
    const conflicts = Math.floor(score.get(p.id) / 10);
    out.set(p.id, {
      rank: i + 1, total: n,
      peers: items.filter(x => x.id !== p.id).map(x => x.name).join('、'),
      risk1: risk(p), conflicts
    });
  });
  return out;
}
function closeTrade(t, px, date, reason) {
  const spec = SPEC[t.sym];
  const sgn = t.dir === 'long' ? 1 : -1;
  // 平仓侧手续费入账后，按净额结算本单盈亏
  t.fees = Math.round(((t.fees || 0) + feePerLot(spec, px) * t.lots) * 100) / 100;
  t.pnl = Math.round(((t.realized || 0) + (px - t.entry) * sgn * t.mult * t.lots - t.fees) * 100) / 100;
  t.status = 'closed';
  t.exit_date = date;
  t.exit_px = px;
  t.reason = reason;
  // 实际 R 倍数（2026-11-09）：分母用真实风险 R_risk，不用信号 R——
  // 手动放宽止损的单，用信号 R 换算会虚增倍数，复盘会误判"手改更好"。
  t.R_realized = t.R_risk > 0
    ? Math.round((t.pnl / (t.R_risk * spec.mult * t.lots0)) * 100) / 100
    : null;
}

/** 持仓到位检查：止损/3R/5R/反向变色（3R后启用变色离场） */
async function checkPositions(ledger, barCache, today) {
  const notes = [];
  // 2026-11-07：价格触发（止损/3R/5R）用"当日雏形"判定。新浪当日日线要傍晚才生成，15:00 扫描
  // 读到的末根仍是昨日，持仓当天下午打到的止损要拖到 23:00 夜盘扫描才报警（与作废卡同一根因）。
  // 仅补价格触发；颜色翻转（反向变色离场）仍按定案日线——盘中未收线的颜色会反复，不能作离场依据。
  // 21:00 后夜盘归次一交易日，日线当日 bar 只到 15:00 —— 必须单独取夜盘 bar 比对（2026-11-09 补）。
  const hmNow = Number(nowStr().slice(11, 13)) * 60 + Number(nowStr().slice(14, 16));
  const prevTd = await prevTradingDay(today);
  const isNight = hmNow >= 21 * 60;
  const nextTd = isNight ? await nextTradingDay(today) : '';
  const _pbCache = new Map();
  const ccOf = (t) => {
    const own = t.contract && contractOf(t.sym) !== t.contract;
    return own ? tradeSinaCode(t.sym, t.contract) : (contractSinaCode(specOf(t.sym)) || t.sym);
  };
  const pxBarOf = async (t) => {
    // 返回「日线尚未包含、但已发生」的那段行情：
    //   21:00 前 → 当日雏形（新浪日线晚间才入库，东财盘中会更新当日 bar）
    //   21:00 后 → 夜盘 bar（归属次一交易日）
    const own = t.contract && contractOf(t.sym) !== t.contract;
    const cc = ccOf(t);
    if (_pbCache.has(cc)) return _pbCache.get(cc);
    let out = null;
    try {
      if (isNight) {
        out = await nightBarOf(cc, today, nextTd);
      } else {
        let m3 = [];
        try { m3 = await fetch3min(cc); } catch { }
        if (!m3.length && !own) { try { m3 = await fetch3min(t.sym); } catch { } }
        const p = partialDayBar(m3, today, prevTd);
        if (p && p.d === today) out = p;
      }
    } catch { /* 取不到则退回日线口径 */ }
    _pbCache.set(cc, out);
    return out;
  };
  // 入场当日的价格触发只看"入场之后"（2026-11-09）：日线当日 bar 的极值包含入场前的行情，
  // 会把入场前的高/低当成入场后的触发。T0008 烧碱 11-09 空 1535／止损 1547，当日 H=1549 出自
  // 前一晚夜盘（早于入场），按日线极值会被误判为止损（凭空记 -360 元）。做法：用 3 分钟序列
  // 定位"价格首次触及入场价"的位置，只取该位置之后的极值；3 分钟不可用时退回原口径。
  const _entryCache = new Map();
  const entryBarOf = async (t) => {
    const key = ccOf(t) + '|' + (t.id || t.entry);
    if (_entryCache.has(key)) return _entryCache.get(key);
    let out = null;
    try {
      const m3 = (await fetch3min(ccOf(t))).filter(b => b.d.slice(0, 10) === today);
      const i = m3.findIndex(b => b.l <= t.entry && b.h >= t.entry);
      const sub = i >= 0 ? m3.slice(i) : m3;
      if (sub.length) {
        out = {
          d: today, o: sub[0].o, h: Math.max(...sub.map(b => b.h)),
          l: Math.min(...sub.map(b => b.l)), c: sub[sub.length - 1].c
        };
      }
    } catch { }
    _entryCache.set(key, out);
    return out;
  };
  for (const t of ledger.trades) {
    if (t.status !== 'open') continue;
    let bars = barCache.get(t.sym);
    if (t.contract && contractOf(t.sym) !== t.contract) {
      // 换月后旧合约持仓：按持仓单自己的合约取日线，止损/3R/5R/变色判定不串新主力价格
      try { const own = await fetchDaily(tradeSinaCode(t.sym, t.contract)); if (own.length) { addColor(own); bars = own; } } catch { }
    }
    if (!bars || !bars.length) continue;
    const B = bars[bars.length - 1];
    // 价格触发用的bar：日线已含当日则用日线，否则用当日雏形；21:00 后还要并入夜盘段
    let Bpx = B;
    if (B.d < today || isNight) {
      const pb = await pxBarOf(t);
      if (pb) {
        // 与日线末根合并取极值：日盘段（B）+ 夜盘段（pb）都要覆盖，避免漏判/日期错位
        Bpx = { d: pb.d, o: pb.o, h: Math.max(B.h, pb.h), l: Math.min(B.l, pb.l), c: pb.c };
        console.log(`  ${t.name} 持仓检查补${isNight ? '夜盘' : '当日'}bar(${pb.d})：H=${pb.h} L=${pb.l} C=${pb.c}`);
      }
    }
    // 入场当日：只认入场之后的行情（避免把入场前的极值当成入场后的触发）
    if (t.entry_date === today) {
      const eb = await entryBarOf(t);
      if (eb) {
        Bpx = eb;
        console.log(`  ${t.name} 入场当日按"入场后"行情判定：${eb.d} H=${eb.h} L=${eb.l} C=${eb.c}（入场 ${t.entry}）`);
      }
    }
    const spec = SPEC[t.sym];
    const sgn = t.dir === 'long' ? 1 : -1;
    const hitStop = t.dir === 'long' ? Bpx.l <= t.stop : Bpx.h >= t.stop;
    const hitT3 = t.dir === 'long' ? Bpx.h >= t.t3 : Bpx.l <= t.t3;
    const hitT5 = t.dir === 'long' ? Bpx.h >= t.t5 : Bpx.l <= t.t5;
    const flipColor = t.dir === 'long' ? B.color === 'G' : B.color === 'R';

    if (!t.half_done) {
      if (hitStop) {  // 保守：同bar同时触及止损与3R按止损计
        closeTrade(t, t.stop, Bpx.d, '止损');
        await feishuSend(cardTouch(t, '止损', t.stop, `本单亏损 ${t.pnl} 元`));
        notes.push(`${t.name} 止损 ${t.pnl}`);
      } else if (hitT3) {
        if (t.lots0 === 1) {  // 单手追踪版：3R后止损上移至锁盈位（旧 +2R；v2 三合一 +3R），余仓追5R/变色
          const pushR = v2PushR(t);
          const _from = t.stop;
          t.half_done = true; t.stop = t.entry + pushR * sgn * t.R;
          t.stop_hist = Array.isArray(t.stop_hist) ? t.stop_hist : [];
          t.stop_hist.push({ at: nowStr(), from: _from, to: t.stop, src: 'rule', kind: 'tighten', reason: `3R 单手锁盈 +${pushR}R` });
          // 注意：R_risk 是「入场时的初始风险」，移动止损不改它，否则事后 R 倍数会虚增
          await feishuSend(cardTouch(t, '3R', t.t3, `单手追踪：止损已上移至锁盈 +${pushR}R（${t.stop}），余仓追5R或反向变色`));
          notes.push(`${t.name} 3R（单手锁盈）`);
        } else {              // 师姐方案：3R平一半，余仓止损推保本
          const h = Math.max(1, Math.floor(t.lots / 2));
          t.realized = Math.round(((t.realized || 0) + 3 * t.R * spec.mult * h) * 100) / 100;
          t.fees = Math.round(((t.fees || 0) + feePerLot(spec, t.t3) * h) * 100) / 100;
          t.lots -= h; t.half_done = true;
          const _from2 = t.stop;
          t.stop = t.entry;
          t.stop_hist = Array.isArray(t.stop_hist) ? t.stop_hist : [];
          t.stop_hist.push({ at: nowStr(), from: _from2, to: t.stop, src: 'rule', kind: 'tighten', reason: '3R 平半后推保本' });
          await feishuSend(cardTouch(t, '3R', t.t3, `已按纪律平 ${h} 手锁定 +${3 * t.R * spec.mult * h} 元，余 ${t.lots} 手止损推保本，追5R/变色`));
          notes.push(`${t.name} 3R 平半`);
        }
      }
    } else {
      if (hitStop) {
        closeTrade(t, t.stop, Bpx.d, t.stop === t.entry ? '保本出' : '锁盈出');
        await feishuSend(cardTouch(t, t.reason === '保本出' ? '保本(移动止损)' : '锁盈止损', t.stop, `本单合计 ${t.pnl} 元`));
        notes.push(`${t.name} ${t.reason} ${t.pnl}`);
      } else if (hitT5) {
        closeTrade(t, t.t5, Bpx.d, '5R止盈');
        await feishuSend(cardTouch(t, '5R', t.t5, `本单合计 ${t.pnl} 元`));
        notes.push(`${t.name} 5R止盈 ${t.pnl}`);
      } else if (flipColor) {
        closeTrade(t, B.c, B.d, '反向变色');
        await feishuSend(cardTouch(t, '反向变色离场', B.c, `本单合计 ${t.pnl} 元`));
        notes.push(`${t.name} 变色离场 ${t.pnl}`);
      }
    }
  }
  return notes;
}

/* ---------------- 净值面板 docs/（多页静态存档） ----------------
 * index.html=全部，year-YYYY.html=单年存档，顶部 tab 互链，纯静态无需前端JS（GitHub Pages 直接支持）。
 * 年度口径（2026-10-21 需求）：每年收益率相对"该年1月1日起始资金"（=上一年最后一个净值点，最早一年=初始本金）。
 */
function yearOf(d) { return String(d).slice(0, 4); }
function yearBase(nav, capital, year) {
  const before = nav.filter(p => p.d < year + '-01-01');
  return before.length ? before[before.length - 1].equity : capital;
}
/** 净值曲线SVG：纵轴网格状百分比刻度（相对该页起始资金），横轴具体日期刻度 */
function renderChartSVG(navData, base) {
  const W = 940, H = 300, LP = 52, RP = 16, TP = 18, BP = 34;
  if (!navData.length) return '<div style="color:#999;padding:24px;text-align:center">该区间暂无净值数据</div>';
  const pw = W - LP - RP, ph = H - TP - BP;
  const pcts = navData.map(p => 100 * (p.equity - base) / base);
  let pMin = Math.min(...pcts, 0), pMax = Math.max(...pcts, 0);
  if (pMax - pMin < 0.5) { pMax += 0.25; pMin -= 0.25; }
  const niceStep = (range, n) => { const raw = range / n; const mag = Math.pow(10, Math.floor(Math.log10(raw))); const nm = raw / mag; return (nm >= 5 ? 10 : nm >= 2 ? 5 : nm >= 1 ? 2 : 1) * mag; };
  const step = niceStep(pMax - pMin, 5);
  const x = i => LP + pw * (navData.length === 1 ? 0.5 : i / (navData.length - 1));
  const y = pc => TP + ph * (1 - (pc - pMin) / (pMax - pMin));
  let g = '';
  for (let pc = Math.ceil(pMin / step - 1e-9) * step; pc <= pMax + 1e-9; pc += step) {   // 网格线+纵轴百分比
    const yy = y(pc), is0 = Math.abs(pc) < step / 100;
    g += `<line x1="${LP}" y1="${yy.toFixed(1)}" x2="${W - RP}" y2="${yy.toFixed(1)}" stroke="${is0 ? '#bbb' : '#eee'}" stroke-width="${is0 ? 1.4 : 1}"${is0 ? '' : ' stroke-dasharray="3 3"'}/>`;
    g += `<text x="${LP - 6}" y="${(yy + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="${is0 ? '#888' : '#aaa'}">${pc > 0 ? '+' : ''}${(+pc.toFixed(2))}%</text>`;
  }
  const nL = Math.min(6, navData.length);   // 横轴日期刻度（最多6个均布）
  for (let k = 0; k < nL; k++) {
    const i = Math.round(k * (navData.length - 1) / ((nL - 1) || 1));
    g += `<text x="${x(i).toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#999">${navData[i].d.slice(5)}</text>`;
  }
  const path = navData.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(pcts[i]).toFixed(1)}`).join(' ');
  g += `<path d="${path}" fill="none" stroke="#c23531" stroke-width="2"/>`;
  g += navData.map((p, i) => { const rp = pcts[i].toFixed(1); return `<circle cx="${x(i).toFixed(1)}" cy="${y(pcts[i]).toFixed(1)}" r="2.2" fill="#c23531"><title>${p.d}  净值 ¥${p.equity}  收益 ${rp >= 0 ? '+' : ''}${rp}%</title></circle>`; }).join('');
  return `<svg width="100%" viewBox="0 0 ${W} ${H}" style="margin-top:8px">${g}</svg>`;
}
function renderPage(ledger, state, year) {
  const isAll = year === 'all';
  const allNav = ledger.nav || [];
  const base = isAll ? ledger.capital : yearBase(allNav, ledger.capital, year);
  const navData = isAll ? allNav : allNav.filter(p => yearOf(p.d) === year);
  const trades = isAll ? ledger.trades : ledger.trades.filter(t => yearOf(t.entry_date) === year);
  const lastEq = navData.length ? navData[navData.length - 1].equity : base;

  // 总体统计（不随页面切换）
  const gLastEq = allNav.length ? allNav[allNav.length - 1].equity : ledger.capital;
  const gPnl = Math.round((gLastEq - ledger.capital) * 100) / 100;
  const gRet = (100 * (gLastEq - ledger.capital) / ledger.capital).toFixed(1);
  let peak = ledger.capital, dd = 0;
  for (const p of allNav) { peak = Math.max(peak, p.equity); dd = Math.max(dd, peak - p.equity); }
  const allClosed = ledger.trades.filter(t => t.status === 'closed');
  const gWinRate = allClosed.length ? (100 * allClosed.filter(t => t.pnl > 0).length / allClosed.length).toFixed(0) : '-';
  const opens = ledger.trades.filter(t => t.status === 'open');
  const feeSum = Math.round(ledger.trades.reduce((a, t) => a + (t.fees || 0), 0) * 100) / 100;

  // 本页范围统计（年度重置口径）
  const rPnl = Math.round((lastEq - base) * 100) / 100;
  const rRet = base > 0 ? (100 * (lastEq - base) / base).toFixed(1) : '0';
  const rClosed = trades.filter(t => t.status === 'closed');
  const rWinRate = rClosed.length ? (100 * rClosed.filter(t => t.pnl > 0).length / rClosed.length).toFixed(0) : '-';
  const rangeLabel = isAll ? '全部（自建仓以来）' : `${year} 年（年初资金 ¥${Math.round(base).toLocaleString()}）`;

  // 年份导航（全部 + 有数据的年份）
  const years = [...new Set(allNav.map(p => yearOf(p.d)).concat(ledger.trades.map(t => yearOf(t.entry_date))))].sort();
  const tabs = ['all'].concat(years).map(y => {
    const label = y === 'all' ? '全部' : y + ' 年';
    const href = y === 'all' ? 'index.html' : 'year-' + y + '.html';
    return y === year ? `<span class="tab cur">${label}</span>` : `<a class="tab" href="${href}">${label}</a>`;
  }).join('');

  const row = (t) => {
    const stat = t.status === 'open' ? (t.half_done ? '余仓追踪' : '持仓中') : t.reason;
    const pc = t.status === 'closed' ? (t.pnl > 0 ? '#c23531' : t.pnl < 0 ? '#1a9e4b' : '#888') : '#888';
    const retryTag = t.retry ? `<span style="color:#b8860b;font-size:10px">[试错] </span>` : '';
    const manualTag = t.manual ? `<span style="color:#7030a0;font-size:10px">[自选] </span>` : '';
    const tk = (SPEC[t.sym] && SPEC[t.sym].tick) || 1;
    // 现价/浮盈（2026-10-31）：仅持仓单，取 state.live.px（refresh 模式或收盘日报写入的市价估值）
    const lp = (t.status === 'open' && state.live && state.live.px) ? state.live.px[t.sym] : null;
    const fp = lp != null ? Math.round((t.dir === 'long' ? lp - t.entry : t.entry - lp) * t.mult * t.lots * 100) / 100 : null;
    const lpCell = lp != null ? fmtPx(lp, tk) : '-';
    const fpCell = fp != null ? `<span style="color:${fp >= 0 ? '#c23531' : '#1a9e4b'};font-weight:600">${fp >= 0 ? '+' : ''}${fp}</span>` : '-';
    // 止损列：持仓显示当前有效止损（可能已上移/手改），已平仓显示初始止损 stop0，避免用锁盈位误读计划风险
    const stopShow = t.status === 'open' ? t.stop : t.stop0;
    const deviated = t.stop !== t.stop0 || (t.stop_signal != null && Math.abs(t.stop_signal - t.stop0) > 1e-9);
    const stopTitle = `当前 ${fmtPx(t.stop, tk)}｜建仓 ${fmtPx(t.stop0, tk)}${t.stop_signal != null ? `｜信号 ${fmtPx(t.stop_signal, tk)}` : ''}`;
    return `<tr><td>${t.entry_date}</td><td>${t.id}</td><td>${retryTag}${manualTag}${t.name} ${t.contract}</td><td style="color:${t.dir === 'long' ? '#c23531' : '#1a9e4b'}">${t.dir === 'long' ? '多' : '空'}</td><td>${t.lots0}</td><td>${fmtPx(t.entry, tk)}</td><td>${fmtPx(stopShow, tk)}${deviated ? `<span style="color:#b8860b;font-size:10px" title="${stopTitle}">改</span>` : ''}</td><td>${fmtPx(t.t3, tk)}</td><td>${fmtPx(t.t5, tk)}</td><td>${stat}</td><td>${t.signal || '-'}</td><td>${lpCell}</td><td>${fpCell}</td><td style="color:${pc};font-weight:600">${t.status === 'closed' ? t.pnl : '-'}</td></tr>`;
  };

  // 实时估值块（2026-10-31 新增）：state.live 存在且有持仓估值价时渲染。
  // 数据来源：refresh 模式（手动，按市价）或 daily 模式（15:20 收盘口径）。净值曲线仍为结算口径不动。
  const liveBlock = (state.live && state.live.px && opens.some(t => state.live.px[t.sym])) ? (() => {
    const lv = state.live;
    const rows = opens.filter(t => lv.px[t.sym]).map(t => {
      const lp2 = lv.px[t.sym];
      const fp2 = Math.round((t.dir === 'long' ? lp2 - t.entry : t.entry - lp2) * t.mult * t.lots * 100) / 100;
      const tk2 = (SPEC[t.sym] && SPEC[t.sym].tick) || 1;
      return `<tr><td style="text-align:left">${t.name} ${t.contract}</td><td style="color:${t.dir === 'long' ? '#c23531' : '#1a9e4b'}">${t.dir === 'long' ? '多' : '空'}</td><td>${t.lots}</td><td>${fmtPx(t.entry, tk2)}</td><td>${fmtPx(lp2, tk2)}</td><td style="color:${fp2 >= 0 ? '#c23531' : '#1a9e4b'};font-weight:600">${fp2 >= 0 ? '+' : ''}${fp2}</td></tr>`;
    }).join('');
    const fpSum = Math.round((lv.equity - gLastEq) * 100) / 100;
    return `<div class="sec">■ 实时估值（市价，更新于 ${lv.t}）</div>
<div class="cards">
<div class="card"><span>实时权益</span><b>¥${Math.round(lv.equity).toLocaleString()}</b></div>
<div class="card"><span>较结算浮动</span><b class="${fpSum >= 0 ? 'up' : 'dn'}">${fpSum >= 0 ? '+' : ''}${fpSum.toLocaleString()}</b></div>
</div>
<div class="panel"><b>持仓实时估值</b>（按市价计，浮动盈亏未含平仓手续费）<br>
<table><thead><tr><th>品种合约</th><th>方向</th><th>手数</th><th>入场</th><th>现价</th><th>浮动盈亏</th></tr></thead>
<tbody>${rows}</tbody></table></div>`;
  })() : '';

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>擒龙手 · 云端监控净值面板 ${isAll ? '' : year}</title>
<style>
body{font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f5f6f8;color:#222;margin:0;padding:24px}
h1{font-size:20px;margin:0 0 4px}.sub{color:#888;font-size:12px;margin-bottom:16px}
.tabs{margin-bottom:16px}
.tab{display:inline-block;padding:6px 14px;margin:0 6px 6px 0;border-radius:8px;background:#fff;border:1px solid #e5e7eb;color:#333;text-decoration:none;font-size:13px}
.tab.cur{background:#c23531;color:#fff;border-color:#c23531;font-weight:600}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px;min-width:140px}
.card b{display:block;font-size:22px;margin-top:4px}.card span{color:#888;font-size:12px}
.sec{color:#888;font-size:12px;margin:4px 0 6px;font-weight:600}
.panel{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:16px;margin-bottom:18px}
table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{border-bottom:1px solid #eee;padding:6px 8px;text-align:right;white-space:nowrap}
th:first-child,td:first-child,th:nth-child(2),td:nth-child(2),th:nth-child(3),td:nth-child(3){text-align:left}
th{background:#fafafa;color:#666;font-weight:600}
.up{color:#c23531}.dn{color:#1a9e4b}
</style></head><body>
<h1>擒龙手 · 黄大侠拐点战法 云端监控</h1>
<div class="sub">最近更新 ${state.last_scan || '-'}${state.live && state.live.t ? `｜实时估值 ${state.live.t}（市价）` : ''}｜信号=日线全自动扫描，交易=人工执行后反馈记账｜年度收益率按"该年1月1日净值"为起始资金重算</div>
<div class="tabs">${tabs}</div>
<div class="sec">■ ${rangeLabel}</div>
<div class="cards">
<div class="card"><span>区间收益率</span><b class="${rPnl >= 0 ? 'up' : 'dn'}">${rPnl >= 0 ? '+' : ''}${rRet}%</b></div>
<div class="card"><span>区间盈亏</span><b class="${rPnl >= 0 ? 'up' : 'dn'}">${rPnl >= 0 ? '+' : ''}${rPnl.toLocaleString()}</b></div>
<div class="card"><span>期末权益</span><b>¥${Math.round(lastEq).toLocaleString()}</b></div>
<div class="card"><span>已平仓/胜率</span><b>${rClosed.length} 笔 / ${rWinRate}%</b></div>
<div class="card"><span>交易笔数</span><b>${trades.length} 笔</b></div>
</div>
<div class="sec">■ 总体（自建仓以来，本金 ¥${ledger.capital.toLocaleString()}）</div>
<div class="cards">
<div class="card"><span>当前权益</span><b>¥${Math.round(gLastEq).toLocaleString()}</b></div>
<div class="card"><span>累计盈亏</span><b class="${gPnl >= 0 ? 'up' : 'dn'}">${gPnl >= 0 ? '+' : ''}${gPnl.toLocaleString()}</b></div>
<div class="card"><span>总收益率</span><b class="${gPnl >= 0 ? 'up' : 'dn'}">${gRet}%</b></div>
<div class="card"><span>最大回撤</span><b>¥${Math.round(dd).toLocaleString()}</b></div>
<div class="card"><span>总已平仓/胜率</span><b>${allClosed.length} 笔 / ${gWinRate}%</b></div>
<div class="card"><span>当前持仓</span><b>${opens.length} 笔</b></div>
<div class="card"><span>累计手续费</span><b>¥${feeSum.toLocaleString()}</b></div>
</div>
${liveBlock}
<div class="panel"><b>净值曲线</b>（纵轴=相对${isAll ? '本金' : '年初资金'}的收益率%，横轴=日期；hover看单日明细）<br>
${renderChartSVG(navData, base)}</div>
<div class="panel"><b>交易记录 · ${rangeLabel}</b>（红涨绿跌；盈亏=已扣双边手续费净额，单位：元；平仓请按"单号"列回复）<br>
<table><thead><tr><th>日期</th><th>单号</th><th>品种合约</th><th>方向</th><th>手数</th><th>入场</th><th>止损</th><th>3R</th><th>5R</th><th>状态</th><th>信号编号</th><th>现价</th><th>浮盈</th><th>盈亏</th></tr></thead>
<tbody>${trades.slice().reverse().map(row).join('') || '<tr><td colspan="14" style="text-align:center;color:#999">该区间暂无成交记录</td></tr>'}</tbody></table></div>
</body></html>`;
}
function rebuildDashboard(ledger, state) {
  fs.mkdirSync(J('docs'), { recursive: true });
  fs.writeFileSync(J('docs/index.html'), renderPage(ledger, state, 'all'));
  const years = [...new Set((ledger.nav || []).map(p => yearOf(p.d)).concat(ledger.trades.map(t => yearOf(t.entry_date))))].sort();
  for (const y of years) fs.writeFileSync(J('docs/year-' + y + '.html'), renderPage(ledger, state, y));
}

/* ---------------- 模式：daily（收盘日报 15:15 推飞书，按当日收盘价更新） ---------------- */
/** 净值字符走势图：净值序列映射到 ▁▂▃▄▅▆▇█（飞书自定义机器人发不了图片，用文字走势替代） */
function sparkline(vals) {
  if (!vals.length) return '（暂无净值数据）';
  const blocks = '▁▂▃▄▅▆▇█';
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const span = hi - lo || 1;
  return vals.map(v => blocks[Math.max(0, Math.min(blocks.length - 1, Math.round((v - lo) / span * (blocks.length - 1))))]).join('');
}
function cardDaily(ledger, today, lastPx, forecastText) {
  const nav = ledger.nav || [];
  const eq = nav.length ? nav[nav.length - 1].equity : ledger.capital;
  const prevEq = nav.length > 1 ? nav[nav.length - 2].equity : ledger.capital;
  const dayPnl = Math.round((eq - prevEq) * 100) / 100;
  const pnl = Math.round((eq - ledger.capital) * 100) / 100;
  const ret = (100 * (eq - ledger.capital) / ledger.capital).toFixed(1);
  let peak = ledger.capital, dd = 0;
  for (const p of nav) { peak = Math.max(peak, p.equity); dd = Math.max(dd, peak - p.equity); }
  const ddPct = peak > 0 ? (100 * dd / peak).toFixed(1) : '0';
  const closed = ledger.trades.filter(t => t.status === 'closed');
  const wins = closed.filter(t => t.pnl > 0).length;
  const winRate = closed.length ? (100 * wins / closed.length).toFixed(0) : '-';
  const opens = ledger.trades.filter(t => t.status === 'open');
  const todayClosed = closed.filter(t => t.exit_date === today);
  const feeSum = Math.round(ledger.trades.reduce((a, t) => a + (t.fees || 0), 0) * 100) / 100;
  const recent = nav.slice(-30).map(p => p.equity);
  const lo = recent.length ? Math.min(...recent) : eq, hi = recent.length ? Math.max(...recent) : eq;
  const pct = v => (100 * (v - ledger.capital) / ledger.capital).toFixed(1);

  const openLines = opens.length ? opens.map((t, i) => {
    const lp = lastPx[t.sym];
    const f = lp ? Math.round((t.dir === 'long' ? lp - t.entry : t.entry - lp) * t.mult * t.lots) : null;
    return `${i + 1}. ${t.name} ${t.contract} ${t.dir === 'long' ? '多' : '空'} ${t.lots}手 @${t.entry}｜止损${t.stop}｜浮盈 ${f == null ? '—' : (f >= 0 ? '+' : '') + f} 元`;
  }).join('\n') : '无持仓';
  const closedLines = todayClosed.length ? todayClosed.map((t, i) =>
    `${i + 1}. ${t.name} ${t.contract} ${t.dir === 'long' ? '多' : '空'} ${t.lots0}手｜${t.reason}｜盈亏 ${t.pnl >= 0 ? '+' : ''}${t.pnl} 元`).join('\n') : '今日无平仓';

  const els = [
    ftext(`**当前权益 ¥${Math.round(eq).toLocaleString()}**（累计 ${pnl >= 0 ? '+' : ''}${pnl.toLocaleString()} 元，${ret}%）\n**当日盈亏 ${dayPnl >= 0 ? '+' : ''}${dayPnl} 元**｜最大回撤 ¥${Math.round(dd)}（-${ddPct}%）\n已平仓 ${closed.length} 笔 / 胜率 ${winRate}%｜当前持仓 ${opens.length} 笔｜累计手续费 ¥${feeSum}`),
    ftext(`**净值走势（近${recent.length}日·收盘）**\n${sparkline(recent)}\n最高 ¥${Math.round(hi)}（+${pct(hi)}%）　最低 ¥${Math.round(lo)}（${pct(lo)}%）`),
    ftext(`**当前持仓（${opens.length}）**\n${openLines}`),
    ftext(`**当日平仓（${todayClosed.length}）**\n${closedLines}`)
  ];
  if (forecastText) els.push(ftext(forecastText));
  els.push({ tag: 'note', elements: [{ tag: 'lark_md', content: '收盘口径｜展望点位为当日收盘快照，次日极值变化后门槛同步更新｜完整净值曲线见 GitHub 面板' }] });

  return {
    config: { wide_screen_mode: true },
    header: { template: pnl >= 0 ? 'green' : 'red', title: { tag: 'plain_text', content: `【擒龙手】收盘日报 ${today}` } },
    elements: els
  };
}
async function modeDaily() {
  const today = todayStr();
  if (!(await isTradingDay(today))) { console.log('非交易日，跳过收盘日报'); return; }
  const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
  const state = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (!IS_MANUAL && !process.env.FORCE_DAILY && state.last_daily === today) {
    console.log(`今日（${today}）收盘日报已推送过，冗余触发跳过；如需强制重推设 FORCE_DAILY=1`);
    return;
  }
  // 持仓品种取最新收盘价估值（15:05日线已发布；换月旧合约按自己合约取）
  const lastPx = {};
  for (const t of ledger.trades) if (t.status === 'open') {
    try { const lp = await liveLastPx(t.sym, null, t.contract); if (lp) lastPx[t.sym] = lp; } catch { }
  }
  const eq = equityNow(ledger, lastPx);
  ledger.nav = (ledger.nav || []).filter(p => p.d !== today);
  ledger.nav.push({ d: today, equity: eq });   // 落当日收盘净值点
  // 未来三个交易日信号展望（2026-10-28 新增）：失败不影响日报主体推送
  let fcText = '';
  try {
    const fc = await forecastWindow(today, 3);
    fcText = fmtForecast(fc, today);
    console.log(`展望：候选 ${fc.rows.length} 个，已激活 ${fc.active.length} 个，额度已用 ${fc.usedCnt} 个，取数失败 ${fc.failCnt} 个`);
  } catch (e) {
    console.log('展望生成失败（不影响日报）：' + (e.message || e));
  }
  // 推送失败时：不写幂等标记、任务置红（2026-10-30 修复静默失败：飞书拒绝/secret 丢失时
  // 旧逻辑照样写 last_daily 并绿勾，导致当日后续补跑全被守卫跳过且无任何告警）
  const pushed = await feishuSend(cardDaily(ledger, today, lastPx, fcText));
  if (!pushed) {
    console.log('收盘日报推送失败：飞书未确认送达。幂等标记未写入，可立即用 force=1 补跑。');
    process.exitCode = 1;
    return;
  }
  state.last_daily = today;        // 幂等标记：冗余 cron 触发时据此跳过，避免重复推日报
  state.live = { t: nowStr(), equity: eq, px: lastPx };   // 看板"实时估值"块同步为收盘口径（2026-10-31）
  writeJson(J('data/state.json'), state);
  writeJson(J('data/ledger.json'), ledger);
  rebuildDashboard(ledger, state);
  console.log(`收盘日报已推送：权益 ${eq}，持仓 ${ledger.trades.filter(t => t.status === 'open').length} 笔`);
}

/* ---------------- 扫描时段 → 实际推送时段（2026-11-06） ----------------
 * 手动补跑的时点可能已过该时段自己的提醒时间（例：12:30 手动跑 noon 扫描，noon 提醒 11:45 已过），
 * 若仍按 noon 入队，20:00 evening 提醒会因 p.slot !== expectScan 把它判 expired，信号永远发不出。
 * 提醒时点：noon=11:45、evening=20:00；超过即顺延到"尚未提醒的最近时段"，20:00 之后顺延到
 * night（由次一交易日 morning 提醒推送）。night 扫描本就由次日早间推送，永不错位。
 * 补跑历史日（TODAY_OVERRIDE）时不做顺延，按输入时段原样入队。 */
function effectiveRemindSlot(scanSlot) {
  if (TODAY_OVERRIDE) return scanSlot;
  const t = nowStr();
  const hm = Number(t.slice(11, 13)) * 60 + Number(t.slice(14, 16));
  if (scanSlot === 'noon' && hm >= 11 * 60 + 45) return hm >= 20 * 60 ? 'night' : 'evening';
  if (scanSlot === 'evening' && hm >= 20 * 60) return 'night';
  return scanSlot;
}

/* ---------------- 模式：scan ---------------- */
async function modeScan(slot) {
  const today = todayStr();
  const hmNow = Number(nowStr().slice(11, 13)) * 60 + Number(nowStr().slice(14, 16));
  console.log(`== scan ${slot} @ ${nowStr()} (today=${today}) ==`);
  if (!(await isTradingDay(today))) { console.log('非交易日，跳过'); return; }

  // 幂等守卫（2026-10-28）：多档 cron 冗余触发时，同一交易日同一时段只实跑一次。
  // 被守卫拦下时 state.last_scan_slot 仍保留主档写入的值，remind 的防竞态等待不受影响。
  // 2026-10-30：删除"标记超3小时自愈重跑"——cron→业务日精确映射后，延迟数小时倾倒的
  // 积压任务也能落到正确的业务日键上，自愈机制反而造成同一时段当天重复实跑（10-30 18:21
  // noon 时段被 6 小时前的延迟 cron 重跑了一次）。确需重跑用 force=1。
  const _st = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  const runKey = `${today}:${slot}`;
  const _mark = _st.runs && _st.runs[runKey];
  if (!IS_MANUAL && !process.env.FORCE_SCAN && _mark) {
    console.log(`  本时段已扫描过（${_mark}），冗余触发跳过；如需强制重跑设 FORCE_SCAN=1 或手动 force=1`);
    return;
  }

  advanceContracts(today);
  const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
  const state = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  const pending = readJson(J('data/pending.json'), { seq: 0, items: [] });

  const blackout = await isBlackout(today);
  if (blackout) console.log(`⚠ 今日禁提醒：${blackout}`);

  // 权益估算（含浮动，用最新收盘）
  const barCache = new Map();
  const min3Cache = new Map();   // 3分钟K线缓存（仅新信号触发时按需拉取，算ATR止损）
  // 2026-12-07（方案B）：池外自选单入账后也要跟踪止损/3R/5R/变色与浮动估值，
  // 故为「有 open 持仓但不在 POOL」的品种补取日线。仅补 barCache，
  // 下方信号扫描仍只遍历 POOL → 池外品种不会产生 K3 信号。
  const trackSpecs = [...POOL];
  for (const t of ledger.trades) {
    if (t.status !== 'open' || trackSpecs.some(s => s.code === t.sym)) continue;
    const sp = SPEC[t.sym];
    if (sp) { trackSpecs.push(sp); console.log(`  池外持仓 ${t.name}(${t.sym}) 补入跟踪（不推信号）`); }
  }
  for (const spec of trackSpecs) {
    try {
      const bars = await fetchDailySmart(spec);
      addColor(bars);                 // 持仓"反向变色离场"检查依赖颜色字段
      barCache.set(spec.code, bars);
      const cc = contractSinaCode(spec);
      if (cc !== spec.code) console.log(`  ${spec.name} 取数合约 ${cc}`);
    } catch (e) { console.log(`  ${spec.name} 数据失败: ${e.message}`); }
  }
  const lastPx = {};
  for (const [code, bars] of barCache) if (bars.length) lastPx[code] = bars[bars.length - 1].c;
  // 持仓品种改用3分钟实时价估值（日线盘中不更新，否则浮动盈亏显示失真）
  for (const t of ledger.trades) if (t.status === 'open') {
    const lp = await liveLastPx(t.sym, lastPx[t.sym], t.contract);
    if (lp) lastPx[t.sym] = lp;
  }
  const equity = equityNow(ledger, lastPx);
  // 已持仓占用的保证金（2026-10-16）：新信号保证金检查从"权益"改为"可用保证金=权益-已用"
  // 2026-11-06：下限归零 max(0,…)——自选仓名义保证金可超过纸面本金（11-06：两笔自选仓占用
  // 13083 > 权益 5032），负数可用资金会让全池信号一律被拦。归零后仅作显示与标注基准。
  const usedMargin = ledger.trades.filter(t => t.status === 'open')
    .reduce((a, t) => a + (t.margin1 || 0) * (t.lots || 1), 0);
  const availMargin = Math.max(0, equity - usedMargin);

  // 信号扫描
  let newCnt = 0, voidBirth = 0, skipCnt = { seen: 0, zone3: 0, affordMark: 0, dup: 0, hold: 0 };
  const prevTd = await prevTradingDay(today);   // 今日夜盘开在prevTd日历日晚间
  for (const spec of POOL) {
    const bars0 = barCache.get(spec.code);
    if (!bars0 || bars0.length < SETTINGS.min_history) { console.log(`  ${spec.name} 数据不足，跳过`); continue; }
    // 2026-11-09：信号判定前把 3 分钟聚合的当日雏形并入日线（尾盘破线不再依赖日线是否已发布/已刷新）
    const bars = await dayBarsForScan(spec, bars0, today, prevTd, hmNow, min3Cache);
    if (bars !== bars0) addColor(bars);
    const { signals, term } = replayDaily(bars.map(b => ({ ...b })), spec);
    const lastDate = bars[bars.length - 1].d;
    const zoneCount = {};
    for (const s of signals) zoneCount[s.zoneId] = (zoneCount[s.zoneId] || 0) + 1;

    // 盘中激活检测（2026-10-14升级）：新浪日线当日bar要到15:00后才发布，夜盘/早盘破K2触发线
    // 云端原要等15:01/次日才确认，错过当日入场窗口。现用3分钟聚合"昨夜+今昼"当日K雏形，
    // 已破触发线且未创新高/低（否则走作废补丁口径）→ 立即生成信号，提醒提前到8:00/11:45。
    if (term && term.trig && !term.zoneUsed && term.base && (term.trend === 'long' || term.trend === 'short') && today !== lastDate && hmNow < 21 * 60) {
      try {
        if (!min3Cache.has(spec.code)) {
          let m3 = [];
          try { m3 = await fetch3min(contractSinaCode(spec)); } catch { }
          if (!m3.length) m3 = await fetch3min(spec.code);
          min3Cache.set(spec.code, m3);
        }
        const pb = partialDayBar(min3Cache.get(spec.code), today, prevTd);
        if (pb) {
          const dir = term.trend;
          const v2 = v2On(today);
          const breakTrig = dir === 'long' ? pb.l < term.trig : pb.h > term.trig;
          const newExtreme = dir === 'long' ? pb.h > term.base.px : pb.l < term.base.px;
          // 逆色激活（同日线口径）：当日K雏形收反向色时，v2 需 pen≥k×ATR14 才放行
          let oppColor = false, pbColor = '', blocked = false;
          if (SETTINGS.filter_opp_color) {
            const seq = bars.map(b => b.c).concat([pb.c]);
            const e5 = ema(seq, 5), e10 = ema(seq, 10), e20 = ema(seq, 20);
            const li = seq.length - 1;
            pbColor = (e5[li] > e10[li] && e5[li] > e20[li]) ? 'R' : (e5[li] < e10[li] && e5[li] < e20[li]) ? 'G' : 'W';
            oppColor = (dir === 'long' && pbColor === 'G') || (dir === 'short' && pbColor === 'R');
            const segForPen = dir === 'long' ? pb.l : pb.h;
            const pen = dir === 'long' ? (term.trig - segForPen) : (segForPen - term.trig);
            const atr14 = v2 ? atr14Daily(bars.concat([pb]), bars.length) : 0;
            blocked = oppColor && !(v2 && oppGatePass(pen, atr14));
          }
          // 结构过滤（同日线口径）
          const badStruct = v2 && !!STRAT.no_lower_high && (
            (dir === 'long' && term.lastLongBase != null && term.base.px <= term.lastLongBase) ||
            (dir === 'short' && term.lastShortBase != null && term.base.px >= term.lastShortBase));
          if (breakTrig && !newExtreme && blocked) {
            console.log(`  ${spec.name} 盘中破触发线${term.trig}，但当日K雏形收${pbColor}色（与${dir === 'long' ? '多' : '空'}反向）且破位力度不足，逆色激活不生成信号`);
          }
          if (breakTrig && !newExtreme && badStruct) {
            console.log(`  ${spec.name} 盘中破触发线${term.trig}，但段基准未高于/低于上一同向段（结构过滤），不生成信号`);
          }
          if (breakTrig && !newExtreme && !blocked && !badStruct) {
            const seg = dir === 'long' ? pb.l : pb.h;
            const buf = v2Buf(v2) * spec.tick;
            const stop0 = dir === 'long' ? seg - buf : seg + buf;
            const R0 = dir === 'long' ? pb.c - stop0 : stop0 - pb.c;
            if (R0 > 0) {
              signals.push({
                date: today, dir, kind: 'activate',
                zoneId: `${today}|${dir}|${term.trig}`,
                ref: pb.c, stop: stop0, R: R0,
                t3: dir === 'long' ? pb.c + 3 * R0 : pb.c - 3 * R0,
                t5: dir === 'long' ? pb.c + 5 * R0 : pb.c - 5 * R0,
                seg, voidPx: term.base.px, intraday: true,
                strat: v2 ? V2_TAG : null
              });
              console.log(`  ◆ 盘中激活: ${spec.name} 当日K(昨夜+今昼 高${pb.h}低${pb.l}) 已破触发线${term.trig}`);
            }
          }
        }
      } catch { /* 3分钟数据不可用时保持日线口径 */ }
    }

    for (const s of signals) {
      const key = `${spec.code}|${s.date}|${s.dir}|${s.zoneId}`;
      // 2026-11-06：seen 只对"已推送过(alerted)"的信号生效。alerted=false 的（曾被资金门槛
      // 拦下、或历史播种）允许重新评估——旧逻辑无条件 continue 会把被拦信号永久卡死
      // （CJ701 11-06 上午被 afford 拦下后即使修复代码也永远发不出）。重复推送由下方
      // zone3/dup/hold 各道去重及 pending 状态自然挡住，不会重发。
      const _seen = state.seen[key];
      if (_seen && _seen.alerted !== false) continue;
      if (!_seen) state.seen[key] = { date: s.date, alerted: false };
      if (s.date !== lastDate && s.date !== today) continue;   // 历史信号仅播种（当日=盘中激活信号）
      if (zoneCount[s.zoneId] > SETTINGS.max_zone_signals) { skipCnt.zone3++; continue; }
      if (pending.items.some(p => p.sym === spec.code && p.date === s.date && p.dir === s.dir && ['pending', 'reminded'].includes(p.status))) { skipCnt.dup++; continue; }
      if (ledger.trades.some(t => t.status === 'open' && t.sym === spec.code && t.dir === s.dir)) { skipCnt.hold++; console.log(`  ${spec.name} 已有同向持仓，同向不加仓（2026-10-16回测：同段二次信号55笔仅+679元/PF1.06，不启用）`); continue; }
      const margin1 = s.ref * spec.mult * marginRate(spec);
      // 2026-11-06：资金不足不再拦截推送（旧逻辑 continue 曾致 I2701 11-05、CJ701 11-06
      // "该发的信号没发"）。改为入队并标注 afford=false，是否入场由用户自行判断。
      const afford = margin1 <= availMargin;
      if (!afford) { skipCnt.affordMark++; console.log(`  ${spec.name} 保证金${Math.round(margin1)}>可用${Math.round(availMargin)}（权益${Math.round(equity)}-已用${Math.round(usedMargin)}）→ 照常推送，标注资金不足，由用户自行判断`); }
      if (blackout) continue;                                  // 禁提醒日仅记录
      // V2优化：止损宽度 = 区极值 ± 0.5×ATR14(3分钟)，随品种波动率自适应（原固定±3跳，回测PF 1.29→1.46）
      // 失败回退：拉不到3分钟数据则沿用日线状态机的±3跳止损
      const atrMult = SETTINGS.stop_atr_mult ?? 0.5;
      const isV2 = !!s.strat && s.strat === V2_TAG;
      const minBuf = v2Buf(isV2) * (spec.tick || 0);   // v2：止损缓冲下限抬到 8 跳（生产 ATR 覆盖取二者较大）
      let stop = s.stop, R = s.R, t3 = s.t3, t5 = s.t5, stopNote = `${v2Buf(isV2)}跳`;
      if (atrMult > 0) {
        try {
          if (!min3Cache.has(spec.code)) {
            let m3 = [];
            try { m3 = await fetch3min(contractSinaCode(spec)); } catch { }
            if (!m3.length) m3 = await fetch3min(spec.code);
            min3Cache.set(spec.code, m3);
          }
          const a = atrLast(min3Cache.get(spec.code));
          if (a > 0) {
            const pad = Math.max(atrMult * a, minBuf);
            const st = s.dir === 'long' ? s.seg - pad : s.seg + pad;
            const r2 = s.dir === 'long' ? s.ref - st : st - s.ref;
            if (r2 > 0) {
              stop = Math.round(st * 100) / 100; R = r2;
              t3 = Math.round((s.dir === 'long' ? s.ref + 3 * r2 : s.ref - 3 * r2) * 100) / 100;
              t5 = Math.round((s.dir === 'long' ? s.ref + 5 * r2 : s.ref - 5 * r2) * 100) / 100;
              stopNote = `0.5×ATR14=${(Math.round(pad * 100) / 100)}`;
            }
          }
        } catch { /* 网络异常时回退3跳 */ }
      }
      // 报价网格对齐（2026-10-14）：止损按品种一跳取整（保守方向），R/3R/5R按新止损重算，消除小数点位
      if (spec.tick) {
        const g = gridRound(stop, spec.tick, s.dir);
        if (g !== stop) {
          stop = g;
          R = s.dir === 'long' ? s.ref - stop : stop - s.ref;
          t3 = Math.round((s.dir === 'long' ? s.ref + 3 * R : s.ref - 3 * R) * 100) / 100;
          t5 = Math.round((s.dir === 'long' ? s.ref + 5 * R : s.ref - 5 * R) * 100) / 100;
          stopNote += `→网格${g}`;
        }
      }
      const lots = computeLots(equity, R, spec.mult, margin1, usedMargin);
      // 2026-11-06：手动补跑时点可能已过该时段的提醒时间（12:30 跑 noon 扫描即此），
      // 按实际可推送时段入队，否则 20:00 evening 提醒会因时段不符把它判 expired。
      const effSlot = effectiveRemindSlot(slot);
      const p = {
        id: 'S' + s.date.replaceAll('-', '') + '-' + String(++pending.seq).padStart(3, '0'),
        sym: spec.code, name: spec.name, contract: contractOf(spec.code),
        dir: s.dir, date: s.date, slot: effSlot,
        ref: s.ref, stop, R: Math.round(R * 100) / 100, t3, t5,
        void_px: s.voidPx ?? null,                    // 作废基准：多头创新高/空头创新低即失效
        mult: spec.mult, lots, margin1: Math.round(margin1),
        afford, avail: Math.round(availMargin),          // 2026-11-06：资金不足照常推送，仅标注
        equity: Math.round(equity),
        remind_date: effSlot === 'night' ? await nextTradingDay(today) : today,
        status: 'pending', created: nowStr(),
        strat: s.strat || null   // 策略版本：'combo' = 三合一组合；null = 旧规则（现有信号不动）
      };
      // 2026-11-09 出生即作废（夜盘缺口）：23:00 扫描生成的信号，夜盘行情已归入次一交易日，
      // 没有参与上面的极值/止损计算；若夜盘已把止损打穿，这信号一出生就是废单，不能推提醒。
      const bv = await birthVoidCheck(p);
      pending.items.push(p);
      state.seen[key].alerted = true;
      if (bv) {
        p.status = 'invalidated'; p.invalidated_at = nowStr(); p.void_reason = bv; p.birth_void = true;
        voidBirth++;
        console.log(`  ✗ 出生即作废 ${p.id} ${p.name} ${p.contract}：夜盘已破${bv === 'stop' ? `止损 ${p.stop}` : `基准 ${p.void_px}`}，不推提醒`);
        if (!blackout) await feishuSend(cardVoid(p, bv));
        continue;
      }
      newCnt++;
      console.log(`  ★ K3激活 ${p.name} ${p.contract} ${p.dir === 'long' ? '多' : '空'} ref=${p.ref} 止损=${p.stop}(${stopNote}) 作废基准=${p.void_px} lots=${lots} → ${effSlot} 时段提醒(${p.remind_date})${effSlot !== slot ? `（原输入 ${slot}，提醒时点已过，顺延）` : ''}`);
    }
  }

  // 持仓到位检查（止损/3R/5R/变色，即时提醒，不受禁提醒限制）
  const touchNotes = await checkPositions(ledger, barCache, today);
  for (const n of touchNotes) console.log('  ● ' + n);

  // 已提醒信号的生命周期管理：①设置作废（价格破基准）②破止损作废（未入场破止损）③反馈超期自动关闭
  // 2026-11-07：作废判定补当日雏形（与"信号生成"同口径）。新浪当日日线要到傍晚才生成，15:00 扫描
  // 读到的末根仍是昨日，导致"当天下午已破止损"要拖到 23:00 夜盘扫描才被发现——CJ701 11-06 14:24
  // H=6595 破止损 6580，作废卡推迟 8 小时才发。现在：日线末根 < today 且当前在 09:00~20:59 之间时，
  // 用 partialDayBar 聚合当日白盘（含前夜盘）补一根。21:00 后夜盘归次一交易日，不能并入当日，
  // 改为追加一根次一交易日（夜盘）bar——否则夜盘破止损/破基准的信号要等下一交易日 11:31 才作废。
  const isNight = hmNow >= 21 * 60;
  const nextTdScan = isNight ? await nextTradingDay(today) : '';
  const _lifeCache = new Map();
  const lifeBarsOf = async (spec) => {
    if (_lifeCache.has(spec.code)) return _lifeCache.get(spec.code);
    const bs = barCache.get(spec.code);
    let out = bs;
    if (bs && bs.length && bs[bs.length - 1].d < today && !isNight) {
      try {
        if (!min3Cache.has(spec.code)) {
          let m3 = [];
          try { m3 = await fetch3min(contractSinaCode(spec)); } catch { }
          if (!m3.length) m3 = await fetch3min(spec.code);
          min3Cache.set(spec.code, m3);
        }
        const pb = partialDayBar(min3Cache.get(spec.code), today, prevTd);
        if (pb && pb.d === today) {
          out = [...bs.map(b => ({ ...b })), pb];
          console.log(`  ${spec.name} 作废判定补当日雏形：H=${pb.h} L=${pb.l} C=${pb.c}`);
        }
      } catch { /* 3分钟不可用则保持日线口径 */ }
    }
    // 21:00 后：夜盘归次一交易日，日线当日 bar 不含 → 补夜盘段，否则周五夜盘破止损的信号要拖到周一
    if (bs && bs.length && isNight) {
      try {
        const nb = await nightBarOf(contractSinaCode(spec) || spec.code, today, nextTdScan);
        if (nb) {
          out = [...bs.map(b => ({ ...b })), nb];
          console.log(`  ${spec.name} 作废判定补夜盘bar(${nb.d})：H=${nb.h} L=${nb.l} C=${nb.c}`);
        }
      } catch { /* 夜盘不可用则保持日线口径 */ }
    }
    _lifeCache.set(spec.code, out);
    return out;
  };
  for (const p of pending.items) {
    if (p.status !== 'reminded') continue;
    const _spec = specOf(p.sym);
    const bars = _spec ? await lifeBarsOf(_spec) : barCache.get(p.sym);
    if (bars && bars.length) {
      const since = bars.filter(b => b.d >= p.date);
      // ①破基准作废：多头创新高/空头创新低，操作区失效
      if (p.void_px != null) {
        const voidHit = since.some(b => p.dir === 'long' ? b.h > p.void_px : b.l < p.void_px);
        if (voidHit) {
          p.status = 'invalidated'; p.invalidated_at = nowStr(); p.void_reason = 'base';
          if (!blackout) await feishuSend(cardVoid(p, 'base'));
          console.log(`  ✗ 设置作废 ${p.id} ${p.name}：价格已破基准 ${p.void_px}，操作区失效`);
          continue;
        }
      }
      // ②破止损作废（2026-10-21）：未入场价格已越过止损位（多:最低价≤止损/空:最高价≥止损），
      //   继续等3分钟转红入场将使入场价劣于止损、R<0，信号失效。菜粕RM701 10-20当天2261破止损2269仍发跟进即此缺口。
      //   仅对未入场(reminded)判定；已入场持仓改走持仓止损跟踪，不受此影响。
      if (p.stop != null) {
        const stopHit = since.some(b => p.dir === 'long' ? b.l <= p.stop : b.h >= p.stop);
        if (stopHit) {
          p.status = 'invalidated'; p.invalidated_at = nowStr(); p.void_reason = 'stop';
          if (!blackout) await feishuSend(cardVoid(p, 'stop'));
          console.log(`  ✗ 止损破位作废 ${p.id} ${p.name}：未入场价格已破止损 ${p.stop}，信号失效`);
          continue;
        }
      }
    }
    const expiry = await nextTradingDay(p.remind_date);
    if (today > expiry) {
      p.status = 'expired'; p.expired_at = nowStr();
      console.log(`  ⏳ 反馈超期 ${p.id} ${p.name}（提醒日 ${p.remind_date}，有效期至 ${expiry} 收盘）`);
    }
  }

  // 净值
  const eq2 = equityNow(ledger, lastPx);
  ledger.nav = (ledger.nav || []).filter(p => p.d !== today);
  ledger.nav.push({ d: today, equity: eq2 });
  if (ledger.nav.length > 750) ledger.nav = ledger.nav.slice(-750);
  state.last_scan = nowStr();
  state.last_scan_slot = slot;   // 供 remind 防竞态等待识别本时段扫描是否已完成
  // 幂等标记：仅在整轮扫描成功走完后才写入，故主档中途失败时备份档仍会补跑（不会被误判为已完成）
  const _cut = addDays(today, -7);
  state.runs = Object.fromEntries(Object.entries(state.runs || {}).filter(([k]) => String(k).slice(0, 10) >= _cut));
  if (IS_MANUAL) {
    // 2026-11-06：手动补跑(force=1)不占用整点标记——10:07 手动扫描曾写入 noon 标记导致
    // 11:30 正点触发被守卫跳过（11-06 实录）。手动只记 manualRuns 备查，正点照常实跑；
    // 重复推送由 seen/pending 状态去重兜底，重复扫描本身幂等（只重算不重推）。
    state.manualRuns = Object.fromEntries(Object.entries(state.manualRuns || {}).filter(([k]) => String(k).slice(0, 10) >= _cut));
    state.manualRuns[runKey] = nowStr();
  } else {
    state.runs[runKey] = nowStr();
  }

  writeJson(J('data/ledger.json'), ledger);
  writeJson(J('data/state.json'), state);
  writeJson(J('data/pending.json'), pending);
  writeJson(J('data/holidays.json'), HOLIDAYS);
  rebuildDashboard(ledger, state);
  console.log(`完成：新信号 ${newCnt}，出生作废 ${voidBirth}，跳过 ${JSON.stringify(skipCnt)}，权益 ${eq2}`);
}

/* ---------------- 模式：remind ---------------- */
/**
 * 防竞态等待：GitHub 定时任务有 5~20 分钟延迟，提醒任务可能先于扫描任务运行。
 * 这里通过 raw.githubusercontent.com 轮询远端 state.json（绕过本地 checkout 的旧快照），
 * 确认本时段对应的扫描已完成后再处理提醒；确认后同步拉取最新数据文件，避免漏推信号。
 * 仅在 Actions 环境（有 GITHUB_REPOSITORY）生效；本地运行或设 NO_WAIT_SCAN=1 跳过。
 */
const REMIND_EXPECT_SCAN = { noon: 'noon', evening: 'evening', morning: 'night' };
async function waitScanDone(slot, today) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || process.env.NO_WAIT_SCAN) return;
  const expectSlot = REMIND_EXPECT_SCAN[slot];
  if (!expectSlot) return;
  const expectDate = slot === 'morning' ? await prevTradingDay(today) : today;
  const rawBase = `https://raw.githubusercontent.com/${repo}/main`;
  const deadline = Date.now() + 12 * 60 * 1000;   // 最多等 12 分钟
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    try {
      const r = await fetch(`${rawBase}/data/state.json?_=${Date.now()}`, { headers: { 'User-Agent': 'qls-monitor' } });
      if (r.ok) {
        const st = await r.json();
        const scanDay = String(st.last_scan || '').slice(0, 10);
        // 2026-10-30 修复：判据改查 runs[日期:时段]（每时段独立键，永不互相覆盖），
        // last_scan_slot 仅作旧数据兜底——它会被后续其他时段的扫描覆盖（10-30 延迟倾倒的
        // noon 重跑把 evening 覆盖掉，导致 21:08 晚间提醒误以为扫描未完成，空等 12 分钟）
        const runMark = st.runs && st.runs[`${expectDate}:${expectSlot}`];
        if (runMark || (st.last_scan_slot === expectSlot && scanDay === expectDate)) {
          if (attempt > 1) console.log(`  扫描已完成（第 ${attempt} 次探测）`);
          // 拉取扫描刚提交的最新数据，覆盖 checkout 时的旧快照
          for (const f of ['data/pending.json', 'data/state.json', 'data/ledger.json']) {
            try {
              const rf = await fetch(`${rawBase}/${f}?_=${Date.now()}`, { headers: { 'User-Agent': 'qls-monitor' } });
              if (rf.ok) writeJson(J(f), await rf.json());
            } catch { /* 单文件同步失败不致命 */ }
          }
          return;
        }
      }
    } catch { /* 网络抖动，继续等 */ }
    if (attempt === 1) console.log(`  等待 ${expectDate} ${expectSlot} 扫描完成（GitHub 延迟容忍，最长12分钟）...`);
    await new Promise(rs => setTimeout(rs, 45 * 1000));
  }
  console.log('  ⚠ 等待扫描超时，按现有数据继续——若本应有机信号未推送，请检查"盘中扫描"工作流是否失败');
}

async function modeRemind(slot) {
  const today = todayStr();
  console.log(`== remind ${slot} @ ${nowStr()} (today=${today}) ==`);
  if (!(await isTradingDay(today))) { console.log('非交易日，跳过'); return; }
  await waitScanDone(slot, today);
  // 幂等守卫（2026-10-28）：冗余 cron 触发时，同一交易日同一时段只推一次提醒。
  // 判据取自 waitScanDone 已同步的远端 state.json（remind 工作流每次都会回写推送状态）。
  const _rm = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (!IS_MANUAL && !process.env.FORCE_REMIND && _rm.last_remind === `${today}:${slot}`) {
    console.log(`  本时段（${slot}）提醒已推送过，冗余触发跳过；如需强制重推设 FORCE_REMIND=1`);
    return;
  }
  const pending = readJson(J('data/pending.json'), { seq: 0, items: [] });
  const blackout = await isBlackout(today);
  let sent = 0, expired = 0, voided = 0;

  // 同时段多信号优先级（2026-10-16）：≥2个信号同槽推送时，卡内标注建议优先级（板块分散+小止损+小保证金）
  const expectScan = REMIND_EXPECT_SCAN[slot] || slot;
  const eligible = pending.items.filter(p => p.status === 'pending' && p.remind_date === today && p.slot === expectScan);
  let prio = new Map();
  if (eligible.length >= 2 && !blackout) {
    let openTrades = [];
    try { const lg = readJson(J('data/ledger.json'), { trades: [] }); openTrades = lg.trades.filter(t => t.status === 'open'); } catch { }
    prio = slotPriority(eligible, openTrades);
    console.log(`  同时段 ${eligible.length} 个信号并存，优先级：${[...prio.entries()].sort((a, b) => a[1].rank - b[1].rank).map(([id, v]) => `${v.rank}.${id}`).join(' ')}`);
  }

  for (const p of pending.items) {
    if (p.status !== 'pending') continue;
    if (p.remind_date > today) continue;
    // 时段判据须经 REMIND_EXPECT_SCAN 映射：夜盘(night)扫描的信号由次日 morning 提醒推送。
    // 原直接比较 p.slot !== slot 会把 'night' ≠ 'morning' 误判为过期——夜盘扫描发现的信号永远不会被推送（2026-10-13棉花K3空头漏报根因）
    if (p.remind_date < today || p.slot !== expectScan) { p.status = 'expired'; expired++; continue; }
    if (blackout) { p.status = 'expired'; expired++; console.log(`  禁提醒日，信号 ${p.id} 作废：${blackout}`); continue; }
    // 2026-11-09 推送前作废复检：扫生成→提醒之间可能隔着整段行情（夜盘 23:00 生成、次日 08:00 提醒），
    // 期间已破止损/基准的一律改发作废卡，不再推"可入场"卡（SH701 11-06 实录：夜盘 H1549 破止损 1547 仍推送）。
    const vchk = await pendingVoidCheck(p);
    if (vchk) {
      p.status = 'invalidated'; p.invalidated_at = nowStr(); p.void_reason = vchk;
      voided++;
      console.log(`  ✗ 推送前复检作废 ${p.id} ${p.name}：${vchk === 'stop' ? `已破止损 ${p.stop}` : vchk === 'ghost' ? '按完整日线重算后信号不成立（伪激活）' : `已破基准 ${p.void_px}`}，改发作废卡`);
      await feishuSend(cardVoid(p, vchk));
      continue;
    }
    const expiry = await nextTradingDay(p.remind_date);
    const ok = await feishuSend(cardSignal(p, expiry, prio.get(p.id)));
    if (ok) { p.status = 'reminded'; p.reminded_at = nowStr(); sent++; console.log(`  → 已提醒 ${p.id} ${p.name} ${p.contract}`); }
  }
  // 跟进提醒（2026-10-15）：已提醒但一直未收到成交/未入场反馈的信号，
  // 在提醒日之后的交易日重发一次简化卡（每信号仅一次；已作废/过期/已反馈的条目状态非 reminded，自动跳过）
  let follow = 0;
  for (const p of pending.items) {
    if (p.status !== 'reminded' || p.followup) continue;
    if (p.remind_date >= today) continue;                 // 仅在提醒日之后的交易日跟进
    if (blackout) continue;
    let px = null;
    try { px = await liveLastPx(p.sym, null, p.contract); } catch { }
    const expiryF = await nextTradingDay(p.remind_date);
    const ok = await feishuSend(cardFollowup(p, px, expiryF));
    if (ok) { p.followup = true; p.followup_at = nowStr(); follow++; console.log(`  → 跟进提醒 ${p.id} ${p.name} ${p.contract}（未反馈，当前价${px ?? '—'}）`); }
  }
  // 心跳：本时段无信号提醒/跟进时发一条存活确认（可在 settings.json 关闭）
  if (sent === 0 && follow === 0 && SETTINGS.heartbeat !== false) {
    const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
    const st = readJson(J('data/state.json'), { seen: {}, last_scan: null });
    const navLast = (ledger.nav || []).slice(-1)[0];
    const equity = navLast ? navLast.equity : ledger.capital;
    const opens = ledger.trades.filter(t => t.status === 'open').length;
    const ok = await feishuSend(cardHeartbeat(slot, {
      today, equity, opens, lastScan: st.last_scan, blackout
    }));
    if (ok) console.log('  ♥ 心跳已发送（本时段无信号）');
  }
  // 清理30天前已终结的pending
  const cutoff = addDays(today, -30);
  pending.items = pending.items.filter(p => ['pending', 'reminded'].includes(p.status) || (p.date >= cutoff));
  writeJson(J('data/pending.json'), pending);
  writeJson(J('data/holidays.json'), HOLIDAYS);
  const _rs = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (IS_MANUAL) {
    // 2026-11-06：手动补跑不写 last_remind，确保正点提醒照常执行（信号由 pending 状态
    // 去重不会重复推送；最坏情况正点多发一条心跳，可接受）
    _rs.manualRuns = _rs.manualRuns || {};
    _rs.manualRuns[`remind-${today}:${slot}`] = nowStr();
  } else {
    _rs.last_remind = `${today}:${slot}`;   // 冗余触发去重标记
  }
  writeJson(J('data/state.json'), _rs);
  console.log(`完成：发送 ${sent}，跟进 ${follow}，过期 ${expired}，复检作废 ${voided}`);
}

/* ---------------- 模式：feedback（GitHub Issue 评论） ---------------- */
async function modeFeedback() {
  const author = process.env.COMMENT_AUTHOR || '';
  const body = (process.env.COMMENT_BODY || '').trim();
  const owner = process.env.REPO_OWNER || '';
  console.log(`== feedback from ${author}: ${body.slice(0, 80)} ==`);
  if (!owner || author !== owner) { console.log('非仓库所有者评论，忽略'); return; }

  const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
  const pending = readJson(J('data/pending.json'), { seq: 0, items: [] });
  const state = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  const today = todayStr();
  let processed = false;

  // 成交（2026-11-09）：尾参可带「止损=实际价」——入场后没用信号止损时，一次登记到位，
  // 避免先按信号止损入账、下一轮扫描被旧止损误判平仓。格式：成交 #S... 入场价 [手数] 止损=1551
  const mCJ = body.match(/(?:成交|入场)\s*#?(S\d{8}-\d+)?\s*(\d+(?:\.\d+)?)?\s*(\d+)?(?:\s*[,，]?\s*止损\s*[=:：]?\s*(\d+(?:\.\d+)?))?/);
  const mWCJ = body.match(/未\s*(?:成交|入场)\s*#?(S\d{8}-\d+)?/);
  const mPC = body.match(/平仓\s*#?(T\d+)?\s*(\d+(?:\.\d+)?)?/);
  // 调整止损（2026-11-09）：持仓中途改止损（结构位/推保本/手动偏移）。
  // 格式：改止损 #T0008 1551 [原因]　也接受「止损 #T0008 1551」
  const mSTOP = body.match(/(?:改止损|调整止损|移动止损|止损)\s*#?(T\d+)\s*(\d+(?:\.\d+)?)(?:\s+(\S.{0,40}))?/);
  // 试错/再入场（2026-10-21）：同一信号止损后再进场，可自定义止损。格式：试错 #信号号 入场价 止损价 [手数]
  const mSR = body.match(/(?:试错|重进|再入场)\s*#?(S\d{8}-\d+)?\s*(\d+(?:\.\d+)?)\s*(\d+(?:\.\d+)?)?\s*(\d+)?/);
  // 自选单（2026-10-30）：不依赖任何信号的手动记账。格式：自选 合约(或品种名) 多|空 入场价 止损价 [手数]
  const mZX = body.match(/自选\s+(\S{1,10})\s*(多|空)\s*(\d+(?:\.\d+)?)\s*(\d+(?:\.\d+)?)\s*(\d+)?/);

  if (mWCJ) {
    const p = mWCJ[1]
      ? pending.items.find(x => x.id === mWCJ[1])
      : pending.items.filter(x => ['pending', 'reminded'].includes(x.status)).pop();
    if (p && ['pending', 'reminded'].includes(p.status)) {
      p.status = 'missed'; p.fb = body.slice(0, 100); processed = true;
      console.log(`  ${p.id} 标记未入场`);
      await feishuSend(cardFbAck('【擒龙手】反馈已记录', [
        `信号 **#${p.id}**（${p.name} ${p.contract} ${p.dir === 'long' ? '多' : '空'}）已标记为 **未入场**，信号关闭。`,
        mWCJ[1] ? '' : '⚠ 本次回复未带 #编号，系统按"最新一条有效信号"匹配——多个信号并存时务必带编号，避免匹配错误'
      ].filter(Boolean), 'wathet'));
    } else {
      console.log('  未找到对应信号');
      await feishuSend(cardFbAck('【擒龙手】反馈未受理', [
        `未找到可匹配的有效信号${mWCJ[1] ? '（编号 ' + mWCJ[1] + '）' : ''}。`,
        '可能原因：信号已作废/超期关闭，或编号有误。有效信号的编号见飞书提醒卡片。'
      ], 'red'));
    }
  } else if (mSR) {
    // 试错/再入场：关联原信号 zoneId、retry=true，独立于 pending 状态，云端按你给的止损照常跟踪
    const p = mSR[1] ? pending.items.find(x => x.id === mSR[1]) : null;
    if (!mSR[1]) {
      await feishuSend(cardFbAck('【擒龙手】试错未受理', ['试错单必须带信号编号，格式：**试错 #信号号 入场价 止损价 [手数]**', '例：试错 #S20261019-002 5383 5370 1'], 'red'));
    } else if (!p) {
      await feishuSend(cardFbAck('【擒龙手】试错未受理', [`未找到信号 **#${mSR[1]}**。`, '试错单需关联一条已推送过的信号（无论其是否已止损/关闭），编号见历史提醒卡片。'], 'red'));
    } else if (!mSR[2] || !mSR[3]) {
      await feishuSend(cardFbAck('【擒龙手】试错未受理', ['试错单需同时给 **入场价** 和 **止损价**。', '格式：**试错 #信号号 入场价 止损价 [手数]**（例：试错 #S20261019-002 5383 5370 1）'], 'red'));
    } else {
      const spec = SPEC[p.sym];
      const entry = +mSR[2], stop = +mSR[3], lots = mSR[4] ? +mSR[4] : 1;
      const sgn = p.dir === 'long' ? 1 : -1;
      const badDir = (p.dir === 'long' && stop >= entry) || (p.dir === 'short' && stop <= entry);
      if (badDir) {
        await feishuSend(cardFbAck('【擒龙手】试错未受理', [`止损价方向有误：${p.dir === 'long' ? '做多止损应低于入场价' : '做空止损应高于入场价'}（入场 ${entry} / 止损 ${stop}）。`], 'red'));
      } else {
        const R = Math.abs(entry - stop);
        // 2026-11-09：试错单必记「信号止损」与偏差。原信号止损若已被破（stop_signal），
        // 本单的风险基准是用户给的结构止损 stop，二者差别留档，供日后统计"放宽/收紧止损"的实际效果。
        const stopSignal = p.stop;
        const t = {
          id: 'T' + String(++ledger.seq).padStart(4, '0'),
          signal: p.id, sym: p.sym, name: p.name, contract: p.contract,
          dir: p.dir, entry_date: today, entry, lots, lots0: lots,
          stop, stop0: stop, stop_signal: stopSignal, R, R_risk: R,
          stop_hist: stopSignal !== stop
            ? [{ at: nowStr(), from: stopSignal, to: stop, src: 'retry', reason: '试错自定义止损' }]
            : [],
          t3: entry + 3 * sgn * R, t5: entry + 5 * sgn * R,
          mult: spec.mult, half_done: false, realized: 0, status: 'open',
          margin1: Math.round(entry * spec.mult * marginRate(spec)),
          fees: Math.round(feePerLot(spec, entry) * lots * 100) / 100,
          retry: true, fb: body.slice(0, 100),
          strat: p.strat || null   // 继承信号版本：试错单同样按信号规则跟踪
        };
        ledger.trades.push(t);
        // 原信号关闭：改记试错单后，原 pending 不该再被"跟进提醒/超期"追着发卡
        if (['pending', 'reminded'].includes(p.status)) {
          p.status = 'retried'; p.retried_at = nowStr(); p.trade = t.id;
          if (stopSignal !== stop) { p.void_reason = 'stop_before_entry'; p.stop_signal = stopSignal; }
          console.log(`  原信号 ${p.id} 关闭（已转试错单 ${t.id}）`);
        }
        processed = true;
        console.log(`  ★ 试错登记 ${t.id}：${t.name} ${t.contract} ${p.dir === 'long' ? '多' : '空'} ${lots}手 @${entry} 止损${stop}（信号 #${p.id} 试错）`);
        const eq0 = ((ledger.nav || []).slice(-1)[0] || {}).equity || ledger.capital;
        const risk = Math.round(R * spec.mult * lots);
        const widen = sgn * (stop - stopSignal) < 0;
        await feishuSend(cardFbAck('【擒龙手】试错单已入账 ' + t.id, [
          `**${t.name} ${t.contract}** ${p.dir === 'long' ? '多' : '空'} **${lots} 手 @ ${entry}**（信号 #${p.id} 试错）`,
          `止损 ${stop}｜1R=${Math.round(R * 100) / 100}点｜3R=${Math.round(t.t3 * 100) / 100}｜5R=${Math.round(t.t5 * 100) / 100}`,
          `信号原止损 ${stopSignal}（已破/不采用）→ 本单 ${widen ? '放宽' : '收紧'} ${Math.abs(Math.round((stop - stopSignal) * 100) / 100)} 点；单笔风险 ${risk} 元，占权益 ${(100 * risk / eq0).toFixed(1)}%`,
          `云端将按你给的止损 ${stop} 跟踪止损/3R/5R/变色并提醒；原信号 ${p.id} 已关闭，不再重复推送。`
        ], 'green'));
      }
    }
  } else if (mZX) {
    // 自选单（2026-10-30）：合约归一（郑商所3/4位年份互认）→ 匹配品种；方向、入场、止损由用户给定
    // 2026-12-07（方案B）：白名单由 POOL 扩为 MANUAL_UNIVERSE（生产池 ∪ 候选全集）。
    // 池外品种只登记账本并由 scan 跟踪止损/3R/5R，不进入 POOL 信号扫描，故不会推 K3 信号。
    const tok = mZX[1].toUpperCase();
    const norm = tok.replace(/^([A-Z]+)(\d{3})$/, (s0, a, d) => a + '2' + d);   // HC701 → HC2701
    const flat = tok.replace(/^([A-Z]+)2(\d{3})$/, (s0, a, d) => a + d);         // HC2701 → HC701
    const hit = MANUAL_UNIVERSE.find(s => {
      const c = CONTRACTS[s.code] || {};
      const list = [s.contract, c.main, c.next].filter(Boolean).map(x => String(x).toUpperCase());
      return list.some(x => [tok, norm, flat].includes(x)) || s.name === mZX[1];
    });
    const dir = mZX[2] === '多' ? 'long' : 'short';
    const entry = +mZX[3], stop = +mZX[4], lots = mZX[5] ? +mZX[5] : 1;
    if (!hit) {
      // 示例按当前 POOL 动态生成，避免 10-30 写死的 01 合约示例在换月后继续误导
      const p0 = POOL[0] || { code: 'M0', name: '豆粕', contract: 'M2705' };
      const p1 = POOL[1] || p0;
      const c0 = (CONTRACTS[p0.code] && CONTRACTS[p0.code].main) || p0.contract;
      const c1 = (CONTRACTS[p1.code] && CONTRACTS[p1.code].main) || p1.contract;
      await feishuSend(cardFbAck('【擒龙手】自选单未受理', [
        `未识别品种/合约「${mZX[1]}」。`,
        `可用：当前池内合约（如 ${c0}、${c1}）、候选池内品种的主力/次月合约，或直接写品种名（如 ${p0.name}、${p1.name}）。`,
        `格式：**自选 合约 多|空 入场价 止损价 [手数]**（例：自选 ${c0} 多 2900 2884 1）`
      ], 'red'));
    } else if ((dir === 'long' && stop >= entry) || (dir === 'short' && stop <= entry)) {
      await feishuSend(cardFbAck('【擒龙手】自选单未受理', [
        `止损价方向有误：${dir === 'long' ? '做多止损应低于入场价' : '做空止损应高于入场价'}（入场 ${entry} / 止损 ${stop}）。`
      ], 'red'));
    } else {
      const spec = hit;
      const sgn = dir === 'long' ? 1 : -1;
      const R = Math.abs(entry - stop);
      const dispContract = (CONTRACTS[hit.code] && CONTRACTS[hit.code].main) || hit.contract;
      const t = {
        id: 'T' + String(++ledger.seq).padStart(4, '0'),
        signal: '自选', sym: hit.code, name: hit.name, contract: dispContract,
        dir, entry_date: today, entry, lots, lots0: lots,
        stop, stop0: stop, R, R_risk: R, stop_hist: [],
        t3: entry + 3 * sgn * R, t5: entry + 5 * sgn * R,
        mult: spec.mult, half_done: false, realized: 0, status: 'open',
        margin1: Math.round(entry * spec.mult * marginRate(spec)),
        fees: Math.round(feePerLot(spec, entry) * lots * 100) / 100,
        manual: true, fb: body.slice(0, 100),
        // 2026-12-27：自选单也纳入三合一组合的离场规则（3R 后单手锁 +3R），与信号持仓全局一致。
        // 自选单是手动新登记、无历史包袱，不受 effective_from 门控；回退时把 strategy_combo.enabled 设 false 即可全局复原。
        strat: STRAT.enabled ? V2_TAG : null
      };
      ledger.trades.push(t);
      processed = true;
      console.log(`  ★ 自选登记 ${t.id}：${t.name} ${t.contract} ${dir === 'long' ? '多' : '空'} ${lots}手 @${entry} 止损${stop}${t.strat ? '（三合一组合离场）' : ''}`);
      const inPool = POOL.some(s => s.code === hit.code);
      await feishuSend(cardFbAck('【擒龙手】自选单已入账 ' + t.id, [
        `**${t.name} ${t.contract}** ${dir === 'long' ? '多' : '空'} **${lots} 手 @ ${entry}**（非信号自选单）`,
        `止损 ${stop}｜1R=${Math.round(R * 100) / 100}点｜3R=${Math.round(t.t3 * 100) / 100}｜5R=${Math.round(t.t5 * 100) / 100}`,
        `云端将按你给的止损跟踪止损/3R/5R/变色并提醒（三合一组合：3R 后单手锁盈 +${v2PushR(t)}R）；提前离场回复：**平仓 #${t.id} 实际价**`,
        inPool ? '' : '⚠ 该品种不在当前生产池：仅记账并跟踪止损/3R/5R，不会推送 K3 信号。'
      ].filter(Boolean), 'green'));
    }
  } else if (mCJ) {
    const p = mCJ[1]
      ? pending.items.find(x => x.id === mCJ[1])
      : pending.items.filter(x => ['pending', 'reminded'].includes(x.status)).pop();
    if (!p || !['pending', 'reminded'].includes(p.status)) {
      console.log('  未找到对应信号');
      await feishuSend(cardFbAck('【擒龙手】反馈未受理', [
        `未找到可匹配的有效信号${mCJ[1] ? '（编号 ' + mCJ[1] + '）' : ''}。`,
        '可能原因：信号已作废/超期关闭，或编号有误。若实际已入场，请自行严格按止损纪律执行。'
      ], 'red'));
    }
    else if (p.status === 'filled') console.log(`  ${p.id} 已登记过成交，忽略`);
    else {
      const spec = SPEC[p.sym];
      const entry = mCJ[2] ? +mCJ[2] : p.ref;
      const lots = mCJ[3] ? +mCJ[3] : p.lots;
      const sgn = p.dir === 'long' ? 1 : -1;
      // 实盘止损（2026-11-09）：尾参「止损=1551」直接采用；缺省沿用信号止损。
      // R（3R/5R 目标基准）仍按信号止损算，保证策略目标位不被实盘偏移带跑；
      // 真实风险另存 R_risk，事后复盘用 R_risk 换算，不被"放宽止损"美化胜率。
      const stopSig = p.stop;
      let stop = stopSig, adj = null;
      if (mCJ[4]) {
        const s = +mCJ[4];
        const bad = (p.dir === 'long' && s >= entry) || (p.dir === 'short' && s <= entry);
        if (bad) {
          await feishuSend(cardFbAck('【擒龙手】成交未受理', [
            `止损价方向有误：${p.dir === 'long' ? '做多止损应低于入场价' : '做空止损应高于入场价'}（入场 ${entry} / 止损 ${s}）。`,
            '若只想改止损、不重新登记成交，用：**改止损 #单号 新止损价**'
          ], 'red'));
          return;
        }
        stop = s;
        if (s !== stopSig) adj = { at: nowStr(), from: stopSig, to: s, src: 'entry', reason: body.slice(0, 60) };
      }
      const R = Math.abs(entry - stopSig);
      const Rrisk = Math.abs(entry - stop);
      const t = {
        id: 'T' + String(++ledger.seq).padStart(4, '0'),
        signal: p.id, sym: p.sym, name: p.name, contract: p.contract,
        dir: p.dir, entry_date: today, entry, lots, lots0: lots,
        stop, stop0: stop, stop_signal: stopSig, R, R_risk: Rrisk,
        stop_hist: adj ? [adj] : [],
        t3: entry + 3 * sgn * R, t5: entry + 5 * sgn * R,
        mult: spec.mult, half_done: false, realized: 0, status: 'open',
        fees: Math.round(feePerLot(spec, entry) * lots * 100) / 100,
        fb: body.slice(0, 100),
        strat: p.strat || null   // 继承信号版本：仅 combo 信号成交的持仓按 +3R 推损
      };
      ledger.trades.push(t);
      p.status = 'filled'; p.trade = t.id;
      processed = true;
      console.log(`  ★ 成交登记 ${t.id}：${t.name} ${t.contract} ${t.dir === 'long' ? '多' : '空'} ${lots}手 @${entry} 止损${t.stop} 3R=${t.t3} 5R=${t.t5}${adj ? `（信号止损${stopSig}，偏差${Math.round((stop - stopSig) * 100) / 100}）` : ''}`);
      const eq1 = ((ledger.nav || []).slice(-1)[0] || {}).equity || ledger.capital;
      const risk1 = Math.round(Rrisk * spec.mult * lots);
      const dl = Math.round((stop - stopSig) * 100) / 100;
      await feishuSend(cardFbAck('【擒龙手】成交已入账 ' + t.id, [
        `**${t.name} ${t.contract}** ${t.dir === 'long' ? '多' : '空'} **${lots} 手 @ ${entry}**`,
        `止损 ${t.stop}｜1R=${Math.round(R * 100) / 100}点｜3R=${Math.round(t.t3 * 100) / 100}｜5R=${Math.round(t.t5 * 100) / 100}`,
        adj
          ? `⚠ 实际止损 ${stop} ≠ 信号止损 ${stopSig}（${dl > 0 ? '+' : ''}${dl} 点，${sgn * (stop - stopSig) < 0 ? '放宽' : '收紧'}）｜单笔风险 ${risk1} 元，占权益 ${(100 * risk1 / eq1).toFixed(1)}%（已按实际止损跟踪，R 仍用信号口径算目标）`
          : `单笔风险 ${risk1} 元，占权益 ${(100 * risk1 / eq1).toFixed(1)}%`,
        adj && Rrisk > 0
          ? `按实际风险折算：3R 目标 ${Math.round(t.t3 * 100) / 100} 实为 **${(3 * R / Rrisk).toFixed(2)}R**、5R 目标 ${Math.round(t.t5 * 100) / 100} 实为 **${(5 * R / Rrisk).toFixed(2)}R**（盈亏比随放宽止损等比下降）`
          : '',
        `信号 #${p.id} 已关闭，云端将按纪律自动跟踪止损/3R/5R/变色并提醒。`,
        mCJ[1] ? '' : '⚠ 本次回复未带 #编号，系统按"最新一条有效信号"匹配——多个信号并存时务必带编号'
      ].filter(Boolean), 'green'));
    }
  } else if (mPC) {
    const t = mPC[1]
      ? ledger.trades.find(x => x.id === mPC[1])
      : ledger.trades.filter(x => x.status === 'open').pop();
    if (!t || t.status !== 'open') {
      console.log('  未找到持仓中的该单');
      await feishuSend(cardFbAck('【擒龙手】反馈未受理', [
        `未找到持仓中的该单${mPC[1] ? '（单号 ' + mPC[1] + '）' : ''}。`, '持仓单号见净值面板或到位提醒卡片。'
      ], 'red'));
    }
    else {
      let px = mPC[2] ? +mPC[2] : null;
      if (!px) { try { px = await liveLastPx(t.sym, null, t.contract) || t.entry; } catch { px = t.entry; } }
      closeTrade(t, px, today, '手动平仓');
      processed = true;
      console.log(`  平仓登记 ${t.id} @${px} 盈亏 ${t.pnl}`);
      await feishuSend(cardFbAck('【擒龙手】平仓已入账 ' + t.id, [
        `**${t.name} ${t.contract}** ${t.dir === 'long' ? '多' : '空'} ${t.lots0} 手 @ ${px}`,
        `本单净盈亏（已扣双边手续费）：**${t.pnl} 元**`
      ], t.pnl > 0 ? 'green' : 'wathet'));
    }
  } else if (mSTOP) {
    // 持仓中途调整止损（2026-11-09）：结构位止损、手动偏移、提前推保本都走这里。
    // 关键点：只改 t.stop，不改 t.t3/t.t5/t.R（策略目标按信号 R 计），
    // 实际风险另存 t.R_risk，并写 stop_hist 留档——"今天把止损放宽了几点"是可统计事件。
    const t = ledger.trades.find(x => x.id === mSTOP[1]);
    const newStop = +mSTOP[2];
    const reason = (mSTOP[3] || '').trim();
    if (!t || t.status !== 'open') {
      await feishuSend(cardFbAck('【擒龙手】改止损未受理', [
        `未找到持仓中的单 **#${mSTOP[1]}**${t ? `（当前状态：${t.reason || t.status}）` : ''}。`,
        '只有持仓中的单能改止损；格式：**改止损 #T0008 1551 结构高点**'
      ], 'red'));
    } else if ((t.dir === 'long' && newStop >= t.entry) || (t.dir === 'short' && newStop <= t.entry)) {
      await feishuSend(cardFbAck('【擒龙手】改止损未受理', [
        `止损方向有误：${t.dir === 'long' ? '多单止损必须低于入场价' : '空单止损必须高于入场价'}（入场 ${t.entry} / 新止损 ${newStop}）。`,
        '要平仓请用：**平仓 #' + t.id + ' 实际价**'
      ], 'red'));
    } else {
      let px = null;
      try { px = await liveLastPx(t.sym, null, t.contract); } catch { }
      const crossed = px != null && (t.dir === 'long' ? newStop >= px : newStop <= px);
      if (crossed) {
        await feishuSend(cardFbAck('【擒龙手】改止损未受理', [
          `新止损 ${newStop} 已在当前价 ${px} 的${t.dir === 'long' ? '上方' : '下方'}，改完会立刻触发平仓。`,
          '若确实要按这个价离场，请直接发：**平仓 #' + t.id + ' ' + newStop + '**'
        ], 'red'));
      } else {
        const sgn = t.dir === 'long' ? 1 : -1;
        const spec = SPEC[t.sym];
        const oldStop = t.stop;
        const tighten = sgn * (newStop - oldStop) > 0;
        const delta = Math.round((newStop - oldStop) * 100) / 100;
        const fromSignal = t.stop_signal != null ? Math.round((newStop - t.stop_signal) * 100) / 100 : null;
        t.stop_hist = Array.isArray(t.stop_hist) ? t.stop_hist : [];
        t.stop_hist.push({
          at: nowStr(), from: oldStop, to: newStop, src: 'manual',
          kind: tighten ? 'tighten' : 'loosen', reason: reason || ''
        });
        t.stop = newStop;
        // R_risk 保持入场时的初始风险不变（用于事后 R 换算）；当前风险由 stop 与 entry 的间距体现
        processed = true;
        const eqm = ((ledger.nav || []).slice(-1)[0] || {}).equity || ledger.capital;
        // 正数=最大亏损，负数=已锁盈（空单止损在入场下方时才会出现）
        const risk = Math.round((t.entry - newStop) * sgn * spec.mult * t.lots);
        console.log(`  ✎ 改止损 ${t.id}：${oldStop} → ${newStop}（${tighten ? '收紧' : '放宽'}${delta >= 0 ? '+' : ''}${delta}）${reason ? '｜' + reason : ''}`);
        await feishuSend(cardFbAck('【擒龙手】止损已调整 ' + t.id, [
          `**${t.name} ${t.contract}** ${t.dir === 'long' ? '多' : '空'} ${t.lots} 手｜入场 ${t.entry}`,
          `止损 ${oldStop} → **${newStop}**（${tighten ? '收紧' : '放宽'} ${Math.abs(delta)} 点${reason ? '｜' + reason : ''}）`,
          fromSignal != null && t.stop_signal !== newStop
            ? `相对信号止损 ${t.stop_signal}：${fromSignal > 0 ? '+' : ''}${fromSignal} 点（${sgn * (newStop - t.stop_signal) < 0 ? '放宽' : '收紧'}）；3R/5R 目标不变（仍按信号 R=${Math.round(t.R * 100) / 100}）`
            : `3R/5R 目标不变（仍按信号 R=${Math.round(t.R * 100) / 100}）`,
          risk >= 0
            ? `按新止损，本单最大亏损 ${risk} 元（占权益 ${(100 * risk / eqm).toFixed(1)}%）；3R 目标实为 ${((3 * t.R) / Math.abs(t.entry - newStop)).toFixed(2)}R、5R 实为 ${((5 * t.R) / Math.abs(t.entry - newStop)).toFixed(2)}R`
            : `按新止损，本单已锁定盈利 ${-risk} 元`,
          '下一轮扫描即按新止损判定；历史调整已留档（用于复盘手动干预的实际效果）。'
        ].filter(Boolean), tighten ? 'green' : 'orange'));
      }
    }
  } else {
    console.log('  未识别指令（支持：成交 #信号号 [价] [手数] [止损=价] / 未入场 #信号号 / 平仓 #单号 [价] / 改止损 #单号 新止损 [原因] / 试错 #信号号 入场价 止损价 [手数] / 自选 合约 多|空 入场价 止损价 [手数]）');
    await feishuSend(cardFbAck('【擒龙手】未能识别回复', [
      `您的回复："${body.slice(0, 60)}" 未匹配任何指令。`,
      '支持格式：\n**成交 #信号号 [实际价] [手数] [止损=价]**（如：成交 #S20261008-001 935 2 止损=958）\n**未入场 #信号号**\n**平仓 #单号 [实际价]**（如：平仓 #T0007 921）\n**改止损 #单号 新止损价 [原因]**（如：改止损 #T0008 1551 夜盘高点+2）\n**试错 #信号号 入场价 止损价 [手数]**（同一信号止损后再进场，如：试错 #S20261019-002 5383 5370 1）\n**自选 合约 多|空 入场价 止损价 [手数]**（非信号手动记账，如：自选 HC2701 多 3210 3195 1）',
      '多个信号并存时务必带 #编号；不带编号将匹配"最新一条有效信号/持仓"，存在错配风险。'
    ], 'red'));
  }

  if (processed) {
    const lastPx = {};
    for (const t of ledger.trades) if (t.status === 'open') {
      const lp = await liveLastPx(t.sym, null, t.contract);
      if (lp) lastPx[t.sym] = lp;
    }
    const eq = equityNow(ledger, lastPx);
    ledger.nav = (ledger.nav || []).filter(p => p.d !== today);
    ledger.nav.push({ d: today, equity: eq });
    // 2026-11-09 修复：原此处写 state.last_scan，导致"交易反馈处理"被当成一次扫描——
    // 11-09 08:28 反馈job把 last_scan 写成 08:28，而当日第一次扫描其实要到 11:31 才跑，
    // 既污染面板"最近更新"，又会骗过 remind 的防竞态等待（st.last_scan 判断）。
    state.last_feedback = nowStr();
    writeJson(J('data/ledger.json'), ledger);
    writeJson(J('data/pending.json'), pending);
    writeJson(J('data/state.json'), state);
    rebuildDashboard(ledger, state);
    console.log('PROCESSED');
  }
}

/** 换月持仓切换提醒（2026-12-13）：换月时仍持有旧主力合约 → 提醒直接切到新主力合约进场 */
function cardRolloverHold(rows, today, pendRows) {
  const lines = [
    `**${today} 已完成主力合约换月**，检测到以下持仓仍在旧主力合约：`, '',
    ...rows.map(r => `• **${r.name} ${r.id}**（${r.dir} ${r.lots}手 @${r.entry}）：${r.old} → **${r.neu}**`), '',
    '**操作**：平掉旧合约仓位，**直接在新的主力合约上按原方向重新进场**，不要继续在旧合约上加仓或按旧合约信号卡入场。',
    '反馈格式：先回复 **平仓 #单号 实际价**，再回复 **自选 新合约 多|空 入场价 止损价 [手数]**（例：自选 M2709 多 2950 2938 1）。',
    '**注意**：旧持仓的止损/3R/5R 跟踪仍按旧合约价格判定，旧合约进入交割月后流动性衰减、价格易失真；切换后云端才按新合约跟踪。'
  ];
  if (pendRows && pendRows.length) {
    lines.push('', `⚠ 另有 ${pendRows.length} 个待入场信号挂在旧合约（${pendRows.join('、')}），换月后请勿按旧合约信号卡入场。`);
  }
  return {
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: `【擒龙手】换月持仓切换提醒 ${today}` } },
    elements: [ftext(lines.join('\n')),
      { tag: 'note', elements: [{ tag: 'lark_md', content: '换月口径：交割月当月1日切换 main→next｜旧主力持仓不自动迁移，需您手动平旧开新' }] }]
  };
}

/* ---------------- 模式：contracts ---------------- */
async function modeContracts() {
  const today = todayStr();
  console.log(`== contracts 维护 @ ${today} ==`);
  // 幂等守卫（2026-10-28）：月度维护工作流设多档冗余 cron，同月只实跑一次；
  // 标记写入放在维护流程最后一步（contracts），故 pool 中途失败时备份档仍会补跑。
  const _mm = today.slice(0, 7);
  const _cs = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (!IS_MANUAL && !process.env.FORCE_MAINT && _cs.last_maintenance === _mm) {
    console.log(`本月（${_mm}）维护已执行过，冗余触发跳过；如需强制重跑设 FORCE_MAINT=1`);
    return;
  }
  const changes = advanceContracts(today);
  console.log(changes.length ? `已更新合约（${changes.length} 次换月）` : '无需换月');
  for (const spec of POOL) {
    const c = CONTRACTS[spec.code];
    if (c) console.log(`  ${spec.name.padEnd(4, '　')} main=${c.main} next=${c.next} rollover=${c.rollover}`);
  }
  // 2026-12-13：换月时若仍有旧主力合约持仓/待入场信号，推送切换提醒
  if (changes.length) {
    const ledger = readJson(J('data/ledger.json'), { trades: [] });
    const pending = readJson(J('data/pending.json'), { items: [] });
    const rows = [];
    for (const t of ledger.trades) {
      if (t.status !== 'open') continue;
      const ch = changes.find(c => c.code === t.sym);
      if (!ch || t.contract === ch.neu) continue;   // 已在新主力合约则无需提醒
      rows.push({ id: t.id, name: t.name || ch.name, dir: t.dir === 'long' ? '多' : '空',
        lots: t.lots, entry: t.entry, old: t.contract || ch.old, neu: ch.neu });
    }
    const pendRows = [];
    for (const p of pending.items) {
      if (!['pending', 'reminded'].includes(p.status)) continue;
      const ch = changes.find(c => c.code === p.sym);
      if (ch && p.contract && p.contract !== ch.neu) pendRows.push(`${p.name || ch.name} ${p.contract}`);
    }
    if (rows.length || pendRows.length) {
      console.log(`  换月提醒：旧合约持仓 ${rows.length} 笔，旧合约待入场信号 ${pendRows.length} 个`);
      await feishuSend(cardRolloverHold(rows, today, pendRows));
    }
  }
  const _cs2 = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  _cs2.last_maintenance = _mm;   // 月度维护幂等标记（供冗余 cron 去重）
  writeJson(J('data/state.json'), _cs2);
}

/* ---------------- 模式：pool（每月1日品种池自动筛选） ----------------
 * 口径（settings.pool_screen 可调）：
 *   ① 代表合约 = 距名义交割日(交割月15日) ≥ min_days 天的最近主力档，不足自动顺延下一档
 *   ② 一手保证金(最新结算价×乘数×保证金率) < margin_max 元
 *   ③ 20日日均成交量 ≥ vol_min 手
 *   ④ 20日日均沉淀保证金(持仓×结算×乘数×保证金率) > depo_min_yi 亿
 * 安全规则：有未平仓持仓或待反馈信号的品种强制留池；数据抓取失败的老成员留池。
 */
function cardPool(info) {
  const c = info.crit;
  const lines = [
    `**口径**：距交割≥${c.min_days}天｜保证金<${c.margin_max}元｜20日均量≥${Math.round(c.vol_min / 10000)}万手｜沉淀>${c.depo_min_yi}亿`,
    ''
  ];
  if (info.added.length) lines.push(`🟢 **新增（${info.added.length}）**：${info.added.join('、')}`);
  if (info.removed.length) lines.push(`🔴 **移除（${info.removed.length}）**：${info.removed.join('、')}`);
  if (info.retained.length) lines.push(`🟡 **持仓/数据原因保留**：${info.retained.join('、')}`);
  if (!info.added.length && !info.removed.length) lines.push('本期池子无变动');
  lines.push('', `**当月品种池（${info.total}个）**：${info.names}`);
  return {
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: `【擒龙手】品种池月度筛选 ${info.today}` } },
    elements: [
      ftext(lines.join('\n')),
      { tag: 'note', elements: [{ tag: 'lark_md', content: '每月1日自动执行｜口径在 config/settings.json 的 pool_screen 调整' }] }
    ]
  };
}
async function modePool() {
  const today = todayStr();
  console.log(`== pool 月度筛选 @ ${nowStr()} (today=${today}) ==`);
  // 幂等守卫（2026-10-28）：与 modeContracts 同一标记，保证多档冗余 cron 下每月只筛一次
  const _pm = today.slice(0, 7);
  const _ps = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (!IS_MANUAL && !process.env.FORCE_MAINT && _ps.last_maintenance === _pm) {
    console.log(`本月（${_pm}）维护已执行过，冗余触发跳过；如需强制重跑设 FORCE_MAINT=1`);
    return;
  }
  const c = Object.assign(
    { depo_min_yi: 7, vol_min: 150000, margin_max: 10000, min_days: 15 },
    SETTINGS.pool_screen || {}
  );
  const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
  const pending = readJson(J('data/pending.json'), { seq: 0, items: [] });
  const keepForHold = new Set();
  for (const t of ledger.trades) if (t.status === 'open') keepForHold.add(t.sym);
  for (const p of pending.items) if (['pending', 'reminded'].includes(p.status)) keepForHold.add(p.sym);

  const oldCodes = new Set(POOL.map(s => s.code));
  const newPool = [], added = [], removed = [], retained = [];
  let contractsChanged = false;

  // 2026-11-09 加固：候选池外的在池品种若有持仓/待反馈，强制并入本轮筛选
  // （否则从 candidates 移除品种时会静默丢失其持仓的止损/3R/5R 跟踪）
  const candAll = [...CANDIDATES];
  for (const s of POOL) {
    if (keepForHold.has(s.code) && !candAll.some(c => c.code === s.code)) {
      candAll.push(s);
      console.log(`  ${s.name} 不在候选池但有持仓/待反馈，强制并入本轮筛选`);
    }
  }

  for (const spec of candAll) {
    let row = null;
    try {
      const pick = pickContract(spec, today, c.min_days);
      const bars = await fetchDailySina(fetchCode(spec, pick.y, pick.m));   // 需持仓量/结算价字段，固定走新浪
      const last20 = bars.slice(-20);
      if (last20.length < 20) throw new Error('历史不足20根');
      const av = last20.reduce((a, b) => a + b.v, 0) / last20.length;
      const dep = last20.reduce((a, b) => a + (b.p || 0) * ((b.s || b.c)) * spec.mult * marginRate(spec), 0) / last20.length / 1e8;
      const lastC = bars[bars.length - 1].s || bars[bars.length - 1].c;
      const margin1 = lastC * spec.mult * marginRate(spec);
      row = { spec, pick, av, dep, margin1, pass: av >= c.vol_min && dep > c.depo_min_yi && margin1 < c.margin_max };
      console.log(`  ${spec.name.padEnd(4, '　')} ${pick.code} 交割${pick.days}天 量${(av / 10000).toFixed(1)}万手 沉淀${dep.toFixed(2)}亿 保证金${Math.round(margin1)} → ${row.pass ? '✓' : '✗'}`);
    } catch (e) {
      console.log(`  ${spec.name} 数据失败: ${e.message}`);
    }
    const inOld = oldCodes.has(spec.code);
    const held = keepForHold.has(spec.code);
    if (row && (row.pass || held)) {
      const entry = { ...spec, av: Math.round(row.av), dep: +row.dep.toFixed(2), margin1: Math.round(row.margin1), contract: row.pick.code };
      if (held && !row.pass) { entry.retained = true; retained.push(spec.name); }
      newPool.push(entry);
      // 合约条目与筛选口径保持一致（新成员初始化 / 老成员刷新，顺便完成换月校准）
      const cur = CONTRACTS[spec.code];
      if (!cur || cur.main !== row.pick.code) {
        CONTRACTS[spec.code] = initContract(spec, today, c.min_days);
        contractsChanged = true;
        if (!inOld) added.push(spec.name);
      }
    } else if (!row && inOld) {
      newPool.push({ ...spec });                       // 数据失败的老成员保留（防网络抖动误删）
      retained.push(spec.name + '(数据失败)');
    } else if (row && !row.pass && inOld) {
      removed.push(`${spec.name}(沉淀${row.dep.toFixed(1)}亿/量${(row.av / 10000).toFixed(1)}万手)`);
    }
  }

  writeJson(J('config/pool.json'), newPool);
  if (contractsChanged) writeJson(J('config/contracts.json'), CONTRACTS);
  console.log(`完成：池 ${POOL.length}→${newPool.length}，新增[${added}] 移除[${removed}] 保留[${retained}]`);

  await feishuSend(cardPool({
    today, crit: c, added, removed, retained,
    total: newPool.length, names: newPool.map(s => s.name).join('、')
  }));
}

/* ---------------- 模式：calendar（每年12月30日自动刷新次年交易日历） ----------------
 * 抓取次年官方法定节假日数据，整文件覆盖 config/holidays_static.json（仅保留次年，
 * 前一年数据随之删除，保持仓库轻便）。安全规则：
 *  ① 仅 12 月执行（国务院次年安排通常 11~12 月已发布）；FORCE_CALENDAR=1 可强制（调试）
 *  ② 抓取失败或次年官方数据未发布（条目过少）→ 保留现有文件，不做任何改动
 *  ③ 覆盖后顺手清理 data/holidays.json 缓存中次年之前的旧条目
 */
async function modeCalendar() {
  const today = todayStr();
  const [y, m] = today.split('-').map(Number);
  console.log(`== calendar 年度日历刷新 @ ${today} ==`);
  if (m !== 12 && process.env.FORCE_CALENDAR !== '1') {
    console.log('非12月，跳过（正式刷新由每年12月30日的工作流触发）');
    return;
  }
  const nextY = y + 1;
  // 幂等守卫（2026-10-28）：年度日历工作流设冗余备份档，同一年度只实跑一次
  const _cs = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  if (!IS_MANUAL && !process.env.FORCE_CALENDAR_RERUN && _cs.last_calendar === String(nextY)) {
    console.log(`${nextY} 年日历已刷新过，冗余触发跳过；如需强制重跑设 FORCE_CALENDAR_RERUN=1`);
    return;
  }
  let j = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const t = await httpGet(`https://timor.tech/api/holiday/year/${nextY}`, 20000);
      j = JSON.parse(t);
      break;
    } catch (e) {
      console.log(`第${attempt}次抓取失败：${e.message || e}`);
      if (attempt < 3) await new Promise(rs => setTimeout(rs, 5000));
    }
  }
  if (!j || !j.holiday) {
    console.log(`无法获取${nextY}年节假日数据，保留现有日历文件（可稍后手动重跑本工作流）`);
    return;
  }
  const holidays = {};
  for (const [md, v] of Object.entries(j.holiday)) {
    if (v && v.holiday === true) holidays[`${nextY}-${md}`] = v.name;
  }
  const count = Object.keys(holidays).length;
  if (count < 10) {
    console.log(`${nextY}年官方数据尚未发布（仅${count}条），保留现有日历文件（可稍后手动重跑本工作流）`);
    return;
  }
  const out = {
    note: `静态法定节假日日历（${nextY}年官方数据，每年12月30日由 calendar 工作流自动抓取覆盖；仅保留当年+次年滚动窗口）。期货规则：周六日一律休市(含调休补班日)，法定节假日休市。`,
    from: `${nextY}-01-01`,
    to: `${nextY}-12-31`,
    generated: today,
    holidays
  };
  writeJson(J('config/holidays_static.json'), out);
  console.log(`已覆盖为${nextY}年官方日历：${count}天节假日（前一年数据已删除）`);
  // 清理缓存中次年之前的旧条目
  const cachePath = J('data/holidays.json');
  const cache = readJson(cachePath, {});
  const kept = Object.fromEntries(Object.entries(cache).filter(([d]) => d >= `${nextY}-01-01`));
  if (Object.keys(kept).length !== Object.keys(cache).length) {
    writeJson(cachePath, kept);
    console.log(`缓存已清理：${Object.keys(cache).length} → ${Object.keys(kept).length} 条`);
  }
  const _cs2 = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  _cs2.last_calendar = String(nextY);   // 年度日历幂等标记（供冗余 cron 去重）
  writeJson(J('data/state.json'), _cs2);
}

/* ---------------- 模式：refresh（手动刷新看板实时估值，2026-10-31 新增） ----------------
 * 任意时刻可跑（含周末/非交易日，不做交易日校验）：按市价（3分钟K线最新收盘；周末=周五夜盘收盘）
 * 给当前持仓估值，只写 state.live 并重建 docs 面板——不动 nav 净值序列、不动信号状态、不推飞书。
 * 净值曲线/区间统计保持结算口径，"实时估值"块与交易表的 现价/浮盈 列按市价口径展示，两者并存不混。 */
async function modeRefresh() {
  const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
  const state = readJson(J('data/state.json'), { seen: {}, last_scan: null });
  const opens = ledger.trades.filter(t => t.status === 'open');
  if (!opens.length) {
    delete state.live;
    writeJson(J('data/state.json'), state);
    rebuildDashboard(ledger, state);
    console.log('当前无持仓，已按最新结算净值重建看板（无实时估值块）');
    return;
  }
  const px = {};
  for (const t of opens) {
    try { const lp = await liveLastPx(t.sym, null, t.contract); if (lp) px[t.sym] = lp; } catch { }
  }
  if (!Object.keys(px).length) {
    console.log('实时取价全部失败，看板保持原样（可稍后重试）');
    process.exitCode = 1;
    return;
  }
  state.live = { t: nowStr(), equity: equityNow(ledger, px), px };
  writeJson(J('data/state.json'), state);
  rebuildDashboard(ledger, state);
  console.log(`看板实时估值已更新 @ ${state.live.t}：权益 ${state.live.equity}，估值品种 ${Object.keys(px).join(' / ')}`);
}

/* ---------------- 入口 ---------------- */
const [mode, arg] = process.argv.slice(2);
try {
  if (mode === 'scan') await modeScan(arg || 'noon');
  else if (mode === 'remind') await modeRemind(arg || 'noon');
  else if (mode === 'feedback') await modeFeedback();
  else if (mode === 'daily') await modeDaily();
  else if (mode === 'nav') {
    const ledger = readJson(J('data/ledger.json'), { capital: 5000, seq: 0, trades: [], nav: [] });
    const state = readJson(J('data/state.json'), { seen: {}, last_scan: null });
    rebuildDashboard(ledger, state);
    console.log('docs/index.html 已重建');
  }
  else if (mode === 'refresh') await modeRefresh();
  else if (mode === 'contracts') await modeContracts();
  else if (mode === 'pool') await modePool();
  else if (mode === 'calendar') await modeCalendar();
  else console.log('用法: node monitor.mjs scan|remind|feedback|daily|nav|refresh|contracts|pool|calendar [noon|evening|night|morning]');
} catch (e) {
  console.error('运行出错:', e);
  process.exit(1);
}
