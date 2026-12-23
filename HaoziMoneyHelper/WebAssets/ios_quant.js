/* ============================================================================
 * @MODULE: ios_quant.js — Haozi Money Helper v25.3.1 量化核心引擎 (Python/JS 0-Diff 对齐)
 * @RESPONSIBILITY:
 *   1. 实现三策略铁三角（s1_vol_tgt 双核驭波 / d14a 磐石稳趋 / v3_b 长风捕龙）与样本外选优。
 *   2. 实现 L1 大盘门控、L2 截面评分、20cm 创业/科创板规则（growth20）、动态止损线（stop_line）
 *      及严格因果无前视偏差（seenPosVol）指标计算。
 * @DO_NOT_DELETE:
 *   - 与桌面端 Python 引擎保持 0-diff 数值对齐（受 quant_golden_cases.json 黄金用例门禁保护），
 *     任何公式、浮点舍入或边界阈值修改必须双端同步回归。
 *   - seenPosVol 严格因果掩码绝对不可替换回全序列 hasVolume，否则引入前视偏差（Zero Lookahead 红线）。
 *   - is20cmCode（300/301/688/689/588/589）与 stop_line 曲线输出契约不可破坏。
 *   - Build Gate 红线：纯确定性计算模块，严禁依赖 DOM 或全局子树监听。
 * @TROUBLESHOOTING:
 *   - iOS 与桌面端回测收益/信号出现差异：优先跑 quant_golden_cases.json 校验 seenPosVol、ATR 与止损线。
 *   - 科创/创业板仓位或涨跌停保护异常：检查 is20cmCode 对东财 secid 前缀的解析逻辑。
 *   - 停牌日误出 BUY 信号：核查 vols[i] <= 0 时的 RSRS 过滤与停牌拦截分支。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS/Web v25.3.1 — 三策略铁三角终极精校引擎 (磐石稳趋D15 / 双核驭波MA50 / 长风捕龙·双指或门+翻倍利润锁)
 *
 * 本版本核心升级（100% 兼容 ios_app.js / ios_engine.js 接口契约，与 s1_resonance_v22_4.py 1:1 数值对齐）：
 *  - 策略定型为 3 大互补铁三角 + 样本外选优 (auto_best，默认 s1_vol_tgt)：
 *      1) d14a       : 磐石稳趋 D15（保持 v22.3 磐石稳趋（d14a）骨架不变：大盘补跌盾3日提前避险，浮盈>=15%豁免不误伤牛股）
 *      2) s1_vol_tgt : 双核驭波（v22.4 升级个股生命线 MA60 -> MA50 + 严格分板 L1 大盘门控 + 20 日下行半方差自适应控仓）
 *      3) v3_b       : 长风捕龙（半年线 MA120 趋势持仓 + 双指数或门 L1 + v22.4 新增 100%/30% 翻倍利润锁，防主升浪利润腰斩）
 *  - 平滑兼容旧存档模式名（combined / v2_gated / v5_adaptive / v6_master / rsrs_only / ma_cross）
 *  - 同步修复 Round 3 核查发现的 6 项量化边界问题：
 *      1) 严格因果 seenPosVol 取代全序列 hasVolume，彻底杜绝无量前段前视偏差；
 *      2) 停牌零量日不再污染 RSRS 回归杠杆，且停牌日禁止发出 BUY 队列；
 *      3) 原生解析东财 secid（如 1.688017 / 105.NVDA / 116.00700）以正确应用科创/美/港股规则；
 *      4) 索提诺比率 MAR 设为 0，消除空仓零收益日导致的负值失真；
 *      5) pre_levels.max_entry_price 与 limitPct 取交集；
 *      6) 期末未平仓强平记录 hold_days 与 exposure_pct 口径对齐。
 */
(function (root) {
  "use strict";

  const MODE_LABELS = {
    auto_best: "双核驭波",
    s1_vol_tgt: "双核驭波",
    d14a: "磐石稳趋",
    v3_b: "长风捕龙",
    // 向后兼容旧存档/可选模式（仍可显式调用）
    s1_pure: "双核驭波·满仓",
    dk_swing: "波段主升(旧)",
    v3_a: "攻守双轨(旧)",
  };

  function smoothRegimeHysteresis(regimeSeq, confirmDays = 2) {
    const valid = [];
    if (Array.isArray(regimeSeq)) {
      for (let i = 0; i < regimeSeq.length; i += 1) {
        const s = String(regimeSeq[i] || "").trim().toUpperCase();
        if (s === "TREND" || s === "BOX" || s === "WEAK") valid.push(s);
      }
    }
    if (!valid.length) {
      return { regime: "BOX", raw_regime: "BOX", confirmed: true, observing_days: 0, transition_note: "" };
    }
    const need = Math.max(1, Math.floor(Number(confirmDays) || 2));
    let confirmed = valid[0];
    let pending = null;
    let pendingDays = 0;
    for (let i = 1; i < valid.length; i += 1) {
      const r = valid[i];
      if (r === confirmed) {
        pending = null;
        pendingDays = 0;
      } else {
        if (r === pending) pendingDays += 1;
        else { pending = r; pendingDays = 1; }
        if (pendingDays >= need) {
          confirmed = pending;
          pending = null;
          pendingDays = 0;
        }
      }
    }
    const rawLast = valid[valid.length - 1];
    const isConf = rawLast === confirmed;
    let note = "";
    if (!isConf) {
      const dirLbl = rawLast === "TREND" ? "转强观察中" : (rawLast === "WEAK" ? "转弱观察中" : "震荡观察中");
      note = `${dirLbl} (${pendingDays}/${need}日)`;
    }
    return {
      regime: confirmed,
      raw_regime: rawLast,
      confirmed: isConf,
      observing_days: isConf ? 0 : pendingDays,
      transition_note: note,
    };
  }

  function computeMomentumLevel({ action, inPosition, distStop, inCooldown, mode, close, ma20, er20, cf, suspSellWarn }) {
    if (action === "BUY") return { momentum_level: 5, momentum_label: "已触发买点信号" };
    if (action === "SELL") return { momentum_level: 1, momentum_label: suspSellWarn ? "停牌离场预警" : "已触发卖点信号" };
    if (inPosition) {
      const lvl = (distStop !== null && distStop !== undefined && Number.isFinite(Number(distStop)) && Number(distStop) >= 3.0) ? 4 : 3;
      return { momentum_level: lvl, momentum_label: "持仓跟踪中" };
    }
    if (inCooldown) return { momentum_level: 2, momentum_label: "双顶冷却观察" };
    const closeN = Number(close);
    if (mode === "d14a") {
      const ma20N = (ma20 !== null && ma20 !== undefined && Number.isFinite(Number(ma20))) ? Number(ma20) : null;
      const er20N = (er20 !== null && er20 !== undefined && Number.isFinite(Number(er20))) ? Number(er20) : null;
      const lvl = ((ma20N !== null && ma20N > 0 && closeN >= ma20N) && (er20N !== null && er20N >= 0.15)) ? 3 : 2;
      return { momentum_level: lvl, momentum_label: lvl === 3 ? "蓄势观察" : "震荡等待" };
    }
    const cfN = (cf !== null && cf !== undefined && Number.isFinite(Number(cf))) ? Number(cf) : null;
    const lvl = (cfN !== null && cfN > 0 && closeN >= cfN) ? 3 : 2;
    return { momentum_level: lvl, momentum_label: lvl === 3 ? "蓄势观察" : "震荡等待" };
  }

  function computeStockWeather({ regime = "BOX", action = "WAIT", close = 0, ma20 = null, rsrs = null, er20 = null, bias20 = 0, stopPrice = null, isSuspended = false, regimeHistory = null } = {}) {
    const safeN = (v) => (v === null || v === undefined || v === "" || typeof v === "boolean") ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
    const rawReg = String(regime || "BOX").toUpperCase();
    const hyst = (Array.isArray(regimeHistory) && regimeHistory.length) ? smoothRegimeHysteresis(regimeHistory, 2) : null;
    const reg = hyst ? hyst.regime : rawReg;
    const wConfirmed = hyst ? Boolean(hyst.confirmed) : true;
    const wObsDays = hyst ? Number(hyst.observing_days || 0) : 0;
    const wTransNote = hyst ? String(hyst.transition_note || "") : "";
    const act = String(action || "WAIT").toUpperCase();
    const clsV = safeN(close);
    const cls = (clsV !== null && clsV > 0) ? clsV : 0;
    const ma20V = safeN(ma20);
    const rsrsV = safeN(rsrs);
    const er20V = safeN(er20);
    const b20V = safeN(bias20);
    const spV = safeN(stopPrice);
    let sTrend = reg === "TREND" ? 30 : (reg === "BOX" ? 16 : 4);
    const ma20Ok = ma20V !== null && ma20V > 0 && cls > 0;
    const aboveMa20 = ma20Ok && cls >= ma20V;
    const belowMa20 = ma20Ok && cls < ma20V;
    if (aboveMa20) sTrend += 5;
    else if (belowMa20) sTrend = Math.max(0, sTrend - 4);

    let sMom = 14;
    if (rsrsV !== null) {
      const rv = Math.max(-1.5, Math.min(1.5, rsrsV));
      sMom = 15 + (rv / 1.5) * 15;
    }
    const sSig = act === "BUY" ? 20 : (act === "HOLD" ? 15 : (act === "SELL" ? 0 : 9));
    const erV = er20V !== null ? Math.max(0, Math.min(1, er20V)) : 0.35;
    let sQual = erV * 8;
    const b20 = b20V !== null ? b20V : 0;
    if (b20 >= -0.05 && b20 <= 0.14) sQual += 5;
    else if (b20 > 0.22) sQual += 1;
    else sQual += 3;
    const hitStop = spV !== null && spV > 0 && cls > 0 && cls < spV;
    if (!hitStop) sQual += 2;

    let score = Math.floor(Math.max(0, Math.min(100, sTrend + sMom + sSig + sQual)) + 0.5);
    if (hitStop || act === "SELL") score = Math.min(score, hitStop ? 18 : 28);
    if (isSuspended) score = Math.min(score, 50);

    const tags = [reg === "TREND" ? "趋势主升" : (reg === "WEAK" ? "弱势防守" : "箱体震荡")];
    if (aboveMa20) tags.push("站稳20日线");
    else if (belowMa20) tags.push("位于20日线下");
    if (isSuspended) tags.push("当日停牌");
    else if (hitStop) tags.push("跌破止损位");
    else if (rsrsV !== null) {
      if (rsrsV >= 0.55) tags.push("买盘承接强");
      else if (rsrsV <= -0.35) tags.push("动能偏弱");
      else tags.push("动能中性");
    }

    let level, icon, short_label, label, summary, alignment;
    if (score >= 75) {
      level = "sunny"; icon = "☀️"; short_label = "晴朗";
    } else if (score >= 58) {
      level = "partly_cloudy"; icon = "🌤️"; short_label = "多云转晴";
    } else if (score >= 42) {
      level = "cloudy"; icon = "⛅"; short_label = "多云";
    } else if (score >= 25) {
      level = "rainy"; icon = "🌧️"; short_label = "小雨";
    } else {
      level = "storm"; icon = "⛈️"; short_label = "雷暴";
    }
    if (act === "BUY") {
      if (score >= 58) { alignment = "resonant_buy"; label = `${short_label} · 趋势共振`; summary = "策略买点与趋势动能形成共振，可按计划执行开仓"; }
      else { alignment = "caution_breakout"; label = `${short_label} · 谨防假突破`; summary = "策略触发买点但趋势结构偏弱（历史胜率偏低），建议轻仓试探或等待确认"; }
    } else if (act === "HOLD") {
      if (score >= 58) { alignment = "aligned_hold"; label = `${short_label} · 持仓稳健`; summary = "持仓趋势健康且承接有力，按策略继续持有即可"; }
      else if (score >= 42) { alignment = "watch_hold"; label = `${short_label} · 持仓震荡`; summary = "持仓进入震荡整固，不追高加仓，按止损线持有观察"; }
      else { alignment = "defend_hold"; label = `${short_label} · 持仓警戒`; summary = "持仓动能明显降温，严守策略止损位防范回撤"; }
    } else if (act === "SELL") {
      alignment = "aligned_sell"; label = `${short_label} · 风控离场`; summary = "策略已触发离场信号，执行卖出锁定安全垫";
    } else {
      if (score >= 58) { alignment = "warming_wait"; label = `${short_label} · 蓄势待突破`; summary = "走势偏暖但尚未触发策略开仓价，继续空仓等待突破确认"; }
      else if (score >= 42) { alignment = "aligned_wait"; label = `${short_label} · 空仓观望`; summary = "多空拉锯且未达策略开仓条件，耐心空仓等待"; }
      else { alignment = "aligned_wait"; label = `${short_label} · 弱势避险`; summary = "趋势偏弱且未触发开仓信号，保持空仓观望"; }
    }
    return { level, icon, short_label, label, score, summary, alignment, tags: tags.slice(0, 3), smoothed_regime: reg, raw_regime: rawReg, confirmed: wConfirmed, observing_days: wObsDays, transition_note: wTransNote };
  }

  function normalizeMode(mode) {
    mode = String(mode || "").trim();
    if (!mode || mode === "auto_best") return "auto_best";
    if (mode === "s1_vol_tgt" || mode === "s1_pure" || mode === "d14a" || mode === "v3_b") return mode;
    // v22.3 三策略铁三角：旧版本策略别名与存档模式无感平滑迁移
    if (mode === "v7_dk_pro" || mode === "dk_short") return "v3_b";
    if (mode === "s1" || mode === "dk_swing" || mode === "v3_a" || mode === "v6_adaptive" || mode === "v6_master" || mode === "v5_adaptive" || mode === "v2_gated" || mode === "v1" || mode === "combined" || mode === "rsrs_only" || mode === "ma_cross") return "s1_vol_tgt";
    return "s1_vol_tgt";
  }

  const RANGE_DAYS = {
    "1m": 31,
    "3m": 92,
    "6m": 183,
    "ytd": 365,
    "1y": 365,
    "2y": 730,
    "3y": 1095,
    "5y": 1825,
    "all": 36500,
  };

  const RANGE_LABELS = {
    "1m": "近1月",
    "3m": "近3月",
    "6m": "近6月",
    "ytd": "今年以来",
    "1y": "近1年",
    "2y": "近2年",
    "3y": "近3年",
    "5y": "近5年",
    "all": "全部",
    "custom": "自定义",
  };

  const HK_LOT_SIZE_MAP = {
    "00700": 100, // 腾讯控股
    "09988": 100, // 阿里巴巴-W
    "01810": 200, // 小米集团-W
    "03690": 100, // 美团-W
    "09618": 50,  // 京东集团-SW
    "09999": 100, // 网易-S
    "09888": 50,  // 百度集团-SW
    "01024": 100, // 快手-W
    "02015": 100, // 理想汽车-W
    "09868": 100, // 小鹏汽车-W
    "09866": 10,  // 蔚来-SW
    "01211": 500, // 比亚迪股份
    "00981": 500, // 中芯国际
    "00941": 500, // 中国移动
    "00883": 1000, // 中国海洋石油
    "00005": 400, // 汇丰控股
    "01299": 200, // 友邦保险
    "00388": 100, // 香港交易所
    "02318": 500, // 中国平安
    "03968": 500, // 招商银行
    "00939": 1000, // 建设银行
    "01398": 1000, // 工商银行
    "03988": 1000, // 中国银行
    "02800": 500, // 盈富基金
    "03033": 200, // 南方恒生科技
    // v20.5.0: 同步 Windows 端 _V530_HK_LOT_MAP 补齐其余 27 只港股每手股数（共 52 只）
    "00001": 500, // 长和
    "00016": 500, // 新鸿基地产
    "00027": 1000, // 银河娱乐
    "00175": 1000, // 吉利汽车
    "00291": 500, // 华润啤酒
    "00669": 500, // 创科实业
    "00762": 2000, // 中国联通
    "00857": 2000, // 中国石油股份
    "00960": 500, // 龙湖集团
    "01093": 2000, // 石药集团
    "01109": 500, // 华润置地
    "01177": 1000, // 中国生物制药
    "01876": 100, // 百威亚太
    "01928": 400, // 金沙中国
    "02020": 200, // 安踏体育
    "02269": 500, // 药明生物
    "02313": 100, // 申洲国际
    "02319": 1000, // 蒙牛乳业
    "02331": 500, // 李宁
    "02382": 100, // 舜宇光学科技
    "02628": 1000, // 中国人寿
    "03328": 1000, // 交通银行
    "06618": 50,  // 京东健康
    "06690": 200, // 海尔智家
    "09633": 200, // 农夫山泉
    "09961": 50,  // 携程集团-S
    "09992": 200, // 泡泡玛特
  };

  function getHkLotSize(code) {
    const rawStr = String(code || "").trim().toUpperCase().replace(/\.(HK|SH|SZ|BJ)$/, "");
    const rawTail = rawStr.includes(".") ? rawStr.split(".").pop() : rawStr;
    const digits = rawTail.replace(/\D/g, "");
    if (!digits) return 100;
    const padded = digits.padStart(5, "0");
    return HK_LOT_SIZE_MAP[padded] || 100;
  }

  function normDateStr(raw) {
    if (raw === null || raw === undefined) return "";
    const s = String(raw).trim().replace(/[/.]/g, "-");
    if (!s) return "";
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(s);
    if (!m) return "";
    const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    const dt = new Date(iso + "T00:00:00Z");
    if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso) return "";
    return iso;
  }

  const WF_TIE_PRIORITY = {
    d14a: 5,
    s1_vol_tgt: 4,
    v3_b: 3,
    s1_pure: 2,
    dk_swing: 1,
    v3_a: 0,
  };

  const DEFAULT_PARAMS = {
    // 公共基础与风控参数
    reg_window: 18,
    z_window: 250,
    buy_threshold: 0.7,
    weak_buy_threshold: 0.0,
    sell_threshold: -0.55,
    atr_mult: 2.2,
    max_gap_pct: 5.0,
    cost_bps: 15.0,
    initial_capital: 1000000,
    position_pct: 100.0,
    er_trend_threshold: 0.25,
    v2_rsrs_strong: 0.55,
    // v6 DNA 与趋势参数
    v5_llt_period: 20,
    v5_ma60_flat: 0.015,
    v5_pullback_q: 0.82,
    v5_k_atr_floor: 2.05,
    v5_k_atr_cap: 2.65,
    v5_rsrs_q: 0.72,
    v5_rsrs_floor: 0.45,
    v5_rsrs_cap: 1.15,
    v5_dna_window: 120,
    v6_double_top_cooldown: 22,
    v6_rsrs_strong: 0.75,
    // DK-波段密码（50强实测 OOS 最优默认参数 14 / 2.4 / 0.22）
    dk_atr_len: 14,
    dk_atr_mult: 2.4,
    dk_max_bias60: 0.22,
    dk_cmf_thresh: -0.02,
    // v7 DK-Pro 融合参数
    v7_atr_len: 12,
    v7_base_mult: 2.2,
    v7_mid_profit: 0.12,
    v7_mid_mult: 1.8,
    v7_high_profit: 0.25,
    v7_high_mult: 1.4,
    v7_climax_mult: 1.1,
    v7_climax_vr: 1.8,
    v7_shadow_damp: 0.25,
    // D14a 磐石稳趋（d14a）可调参数
    d14a_atr_mult: 2.4,
    d14a_er_min: 0.15,
    d14a_partial_tp_enabled: true,
    cash_yield_annual: 0.0,
  };

  function finiteOr(v, def) {
    if (v === null || v === undefined || typeof v === "boolean" || Array.isArray(v)) return def;
    if (typeof v === "string") {
      const t = v.trim();
      if (!t) return def;
      const n = Number(t);
      return Number.isFinite(n) ? n : def;
    }
    if (typeof v === "object") return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
  }

  // 与 Windows 1:1 对齐的 36 项参数边界表
  const PARAM_BOUNDS = {
    reg_window: { min: 8, max: 60, isInt: true },
    z_window: { min: 60, max: 1200, isInt: true },
    buy_threshold: { min: 0.1, max: 3.0 },
    weak_buy_threshold: { min: -1.0, max: 2.0 },
    sell_threshold: { min: -3.0, max: -0.05 },
    atr_mult: { min: 1.0, max: 6.0 },
    max_gap_pct: { min: 0.5, max: 30.0 },
    cost_bps: { min: 0.0, max: 200.0 },
    initial_capital: { min: 10000, max: 1e9 },
    position_pct: { min: 100.0, max: 100.0 },
    er_trend_threshold: { min: 0.05, max: 0.9 },
    v2_rsrs_strong: { min: 0.1, max: 2.5 },
    v5_llt_period: { min: 4, max: 120, isInt: true },
    v5_ma60_flat: { min: -0.1, max: 0.2 },
    v5_pullback_q: { min: 0.1, max: 0.99 },
    v5_k_atr_floor: { min: 0.5, max: 4.0 },
    v5_k_atr_cap: { min: 1.0, max: 6.0 },
    v5_rsrs_q: { min: 0.1, max: 0.99 },
    v5_rsrs_floor: { min: 0.1, max: 1.5 },
    v5_rsrs_cap: { min: 0.1, max: 2.0 },
    v5_dna_window: { min: 30, max: 360, isInt: true },
    v6_double_top_cooldown: { min: 0, max: 120, isInt: true },
    v6_rsrs_strong: { min: 0.1, max: 2.5 },
    dk_atr_len: { min: 5, max: 60, isInt: true },
    dk_atr_mult: { min: 1.0, max: 6.0 },
    dk_max_bias60: { min: 0.05, max: 2.0 },
    dk_cmf_thresh: { min: -0.5, max: 0.5 },
    v7_atr_len: { min: 5, max: 60, isInt: true },
    v7_base_mult: { min: 1.0, max: 6.0 },
    v7_mid_profit: { min: 0.03, max: 1.0 },
    v7_mid_mult: { min: 0.8, max: 6.0 },
    v7_high_profit: { min: 0.05, max: 2.0 },
    v7_high_mult: { min: 0.6, max: 6.0 },
    v7_climax_mult: { min: 0.5, max: 6.0 },
    v7_climax_vr: { min: 1.0, max: 5.0 },
    v7_shadow_damp: { min: 0.0, max: 1.0 },
    d14a_atr_mult: { min: 1.2, max: 4.0 },
    d14a_er_min: { min: 0.05, max: 0.50 },
    cash_yield_annual: { min: 0.0, max: 10.0 },
  };

  function clampBound(key, val, defVal, maxOverride) {
    const b = PARAM_BOUNDS[key];
    let n = finiteOr(val, defVal);
    if (!b) return n;
    const hi = maxOverride !== undefined ? maxOverride : b.max;
    if (b.isInt) n = Math.round(n);
    return Math.max(b.min, Math.min(hi, n));
  }

  function safeNum(x, defVal) {
    return Number.isFinite(x) ? x : (defVal === undefined ? 0 : defVal);
  }
  function r2(x) { return Number.isFinite(x) ? Math.round(x * 100) / 100 : 0; }
  function r3(x) { return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0; }
  function r4(x) { return Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0; }
  function rPrice(v) {
    if (!Number.isFinite(v)) return 0;
    const av = Math.abs(v);
    if (av > 0 && av < 1e-6) return Math.round(v * 1e10) / 1e10;
    if (av > 0 && av < 0.001) return Math.round(v * 1e8) / 1e8;
    if (av > 0 && av < 0.05) return Math.round(v * 1e6) / 1e6;
    return r4(v);
  }
  function fmtPrice(px) {
    if (!Number.isFinite(px)) return "--";
    const ap = Math.abs(px);
    if (ap > 0 && ap < 1e-6) return px.toFixed(10);
    if (ap > 0 && ap < 0.0001) return px.toFixed(8);
    if (ap > 0 && ap < 0.005) return px.toFixed(6);
    return ap < 1 ? px.toFixed(4) : px.toFixed(2);
  }
  function roundStopPrice(px, assetType, code) {
    if (!Number.isFinite(px) || px <= 0) return null;
    const ap = Math.abs(px);
    if (ap < 1e-6) return Math.round(px * 1e10) / 1e10;
    if (ap < 0.0001) return Math.round(px * 1e8) / 1e8;
    if (ap < 0.005) return Math.round(px * 1e6) / 1e6;
    if (ap < 1) return Math.round(px * 1e4) / 1e4;
    const at = String(assetType || "").toLowerCase();
    const clean = String(code || "").trim().replace(/^\d{1,3}\./, "").replace(/^(sh|sz|bj)[._-]?/i, "").replace(/\D/g, "");
    if (at === "etf" || at === "fund" || /^((51|56|58)\d{4}|159\d{3})$/.test(clean)) {
      return r3(px);
    }
    return r2(px);
  }

  function normalizeParams(raw) {
    const src = (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
    const p = Object.assign({}, DEFAULT_PARAMS);

    // 兼容历史别名
    const aliased = Object.assign({}, src);
    if (aliased.buy_threshold === undefined && src.buy_z !== undefined) aliased.buy_threshold = src.buy_z;
    if (aliased.weak_buy_threshold === undefined && src.weak_z !== undefined) aliased.weak_buy_threshold = src.weak_z;
    if (aliased.sell_threshold === undefined && src.sell_z !== undefined) aliased.sell_threshold = src.sell_z;
    if (aliased.max_gap_pct === undefined && src.gap_pct !== undefined) aliased.max_gap_pct = src.gap_pct;
    if (aliased.er_trend_threshold === undefined && src.er_trend !== undefined) aliased.er_trend_threshold = src.er_trend;
    if (aliased.v2_rsrs_strong === undefined && src.v2_rsrs !== undefined) aliased.v2_rsrs_strong = src.v2_rsrs;
    if (aliased.v6_double_top_cooldown === undefined && src.v6_cooldown !== undefined) aliased.v6_double_top_cooldown = src.v6_cooldown;

    if (src.initial_capital !== undefined && src.initial_capital !== null && typeof src.initial_capital !== "boolean" && !Array.isArray(src.initial_capital) && typeof src.initial_capital !== "object") {
      const rawCapStr = typeof src.initial_capital === "string" ? src.initial_capital.trim() : src.initial_capital;
      const rawCap = rawCapStr === "" ? NaN : Number(rawCapStr);
      if (Number.isFinite(rawCap)) {
        aliased.initial_capital = rawCap <= 0 ? PARAM_BOUNDS.initial_capital.min : rawCap;
      } else {
        aliased.initial_capital = DEFAULT_PARAMS.initial_capital;
      }
    } else {
      aliased.initial_capital = DEFAULT_PARAMS.initial_capital;
    }

    const rawMaxCost = Number(src._max_cost_bps);
    const maxCostBps = (Number.isFinite(rawMaxCost) && rawMaxCost > 0)
      ? Math.max(PARAM_BOUNDS.cost_bps.max, Math.min(500, rawMaxCost))
      : (src._allowHighCostBps ? 500 : PARAM_BOUNDS.cost_bps.max);
    for (const k of Object.keys(PARAM_BOUNDS)) {
      if (k === "cost_bps") {
        const rawC = aliased.cost_bps;
        if (rawC === undefined || rawC === null || typeof rawC === "boolean" || Array.isArray(rawC) || typeof rawC === "object" || (typeof rawC === "string" && rawC.trim() === "")) {
          p.cost_bps = null;
          continue;
        }
        const nc = Number(rawC);
        if (!Number.isFinite(nc)) {
          p.cost_bps = null;
          continue;
        }
      }
      p[k] = clampBound(k, aliased[k], DEFAULT_PARAMS[k], k === "cost_bps" ? maxCostBps : undefined);
    }
    p.position_pct = 100.0; // Strictly All-in Single Position
    if (src.d14a_partial_tp_enabled !== undefined) {
      p.d14a_partial_tp_enabled = (src.d14a_partial_tp_enabled !== false && src.d14a_partial_tp_enabled !== "false" && src.d14a_partial_tp_enabled !== 0 && src.d14a_partial_tp_enabled !== "0");
    }

    // 交叉约束校验
    p.v5_rsrs_cap = Math.max(p.v5_rsrs_floor, p.v5_rsrs_cap);
    p.v5_k_atr_cap = Math.max(p.v5_k_atr_floor, p.v5_k_atr_cap);
    p.v7_high_profit = Math.max(p.v7_mid_profit, p.v7_high_profit);

    // v7_climax_mult <= v7_high_mult <= v7_mid_mult <= v7_base_mult
    p.v7_mid_mult = Math.min(p.v7_mid_mult, p.v7_base_mult);
    p.v7_high_mult = Math.min(p.v7_high_mult, p.v7_mid_mult);
    p.v7_climax_mult = Math.min(p.v7_climax_mult, p.v7_high_mult);

    // sell_threshold < weak_buy_threshold <= buy_threshold (aligned with Windows core_store/core_strategy)
    if (p.weak_buy_threshold <= p.sell_threshold) {
      p.weak_buy_threshold = Math.min(PARAM_BOUNDS.weak_buy_threshold.max, r4(p.sell_threshold + 0.05));
    }
    if (p.weak_buy_threshold > p.buy_threshold) {
      p.buy_threshold = Math.min(PARAM_BOUNDS.buy_threshold.max, Math.max(PARAM_BOUNDS.buy_threshold.min, r4(p.weak_buy_threshold)));
    }
    return p;
  }



  const ETF_20CM_SET = new Set([
    "159915", "159949", "159952", "159967", "159977", "159607",
    "159681", "159781", "159782", "159783", "159786", "159787",
    "159788", "159789", "159790", "159792",
  ]);
  // [DO_NOT_DELETE] 20cm 创业板/科创板识别（growth20 规则底座），与 Python 端涨跌停及偏离度阈值 0-diff 对齐
  // [CONTRACT] 必须兼容东财带市场前缀 secid（如 1.688017 / 0.300750）及纯 6 位代码
  function is20cmCode(code) {
    const s = String(code || "").trim();
    if (!s || /^(105\.|106\.|107\.|116\.|100\.|124\.)/.test(s)) return false;
    let raw = s.includes(".") ? s.split(".").pop() : s;
    if (/^(sh|sz|bj)/i.test(raw)) raw = raw.slice(2);
    return /^(300|301|688|689|588|589)/.test(raw) || ETF_20CM_SET.has(raw);
  }

  function sanitizeSplitAnomalies(rawBars, code, assetType, allowRetroactive = false) {
    if (!Array.isArray(rawBars) || rawBars.length < 2 || !allowRetroactive) {
      return { bars: Array.isArray(rawBars) ? rawBars.map((b) => Object.assign({}, b)) : [], anomalies: [] };
    }
    const s = String(code || "").trim();
    const atL = String(assetType || "").toLowerCase();
    if (atL === "us" || atL === "hk" || atL === "index" || /^(105\.|106\.|107\.|116\.|100\.|124\.|2\.)/.test(s)) {
      return { bars: rawBars.map((b) => Object.assign({}, b)), anomalies: [] };
    }
    let raw = s.includes(".") ? s.split(".").pop() : s;
    if (raw && /[a-zA-Z]/.test(raw) && !/^(sh|sz|bj)\d{6}$/i.test(raw)) {
      return { bars: rawBars.map((b) => Object.assign({}, b)), anomalies: [] };
    }
    if (/^\d{5}$/.test(raw)) {
      return { bars: rawBars.map((b) => Object.assign({}, b)), anomalies: [] };
    }
    if (/^(sh|sz|bj)/i.test(raw)) raw = raw.slice(2);
    let boardLim = 0.10;
    if (/^(8|4|92)/.test(raw)) boardLim = 0.30;
    else if (/^(300|301|302|688|689|588|589)/.test(raw)) boardLim = 0.20;

    const out = rawBars.map((b) => Object.assign({}, b));
    const anomalies = [];
    for (let i = 1; i < out.length; i++) {
      const prevC = Number(out[i - 1].close || 0);
      const curO = Number(out[i].open || 0);
      if (!(prevC > 0) || !(curO > 0)) continue;
      const ratio = curO / prevC;
      const jump = Math.abs(ratio - 1.0);
      if (jump > (boardLim + 0.05) && (ratio <= 0.65 || ratio >= 1.55)) {
        for (let j = 0; j < i; j++) {
          for (const k of ["open", "high", "low", "close"]) {
            if (out[j][k] != null && Number.isFinite(Number(out[j][k]))) {
              out[j][k] = Math.round(Number(out[j][k]) * ratio * 10000) / 10000;
            }
          }
          if (out[j].volume != null && Number(out[j].volume) > 0) {
            out[j].volume = Math.round((Number(out[j].volume) / ratio) * 100) / 100;
          }
        }
        anomalies.push({
          date: String(out[i].date || ""),
          ratio: Math.round(ratio * 1e6) / 1e6,
          pct_jump: Math.round((ratio - 1.0) * 10000) / 100,
        });
      }
    }
    return { bars: out, anomalies };
  }

  function computeL1MarketRegime(hs300Bars, csi1000Bars) {
    const m300 = new Map();
    for (const b of (hs300Bars || [])) {
      if (!b || typeof b !== "object") continue;
      const d = String(b.date || "").slice(0, 10);
      const rc = b.close;
      const c = (rc === null || rc === undefined || typeof rc === "boolean" || (typeof rc === "string" && rc.trim() === "")) ? NaN : Number(rc);
      if (d && Number.isFinite(c) && c > 0) m300.set(d, c);
    }
    const m1000 = new Map();
    for (const b of (csi1000Bars || [])) {
      if (!b || typeof b !== "object") continue;
      const d = String(b.date || "").slice(0, 10);
      const rc = b.close;
      const c = (rc === null || rc === undefined || typeof rc === "boolean" || (typeof rc === "string" && rc.trim() === "")) ? NaN : Number(rc);
      if (d && Number.isFinite(c) && c > 0) m1000.set(d, c);
    }
    const dates = [];
    for (const d of m300.keys()) {
      if (m1000.has(d)) dates.push(d);
    }
    dates.sort();
    const c300 = dates.map((d) => m300.get(d));
    const c1000 = dates.map((d) => m1000.get(d));
    const tierMeta = {
      3: ["STRONG", "强市满仓", 5, 100, 0, "双宽基共振走强，允许满仓 5 槽运行"],
      2: ["CHOP", "震荡控仓", 3, 60, 40, "宽基分化震荡，控仓至 3 槽，40% 吃货基"],
      1: ["WEAK", "弱市轻仓", 1, 20, 80, "宽基偏弱，仅保留 1 槽最强龙头，80% 吃货基"],
      0: ["CASH", "极弱空仓吃货基", 0, 0, 100, "双宽基全面破位，0 槽空仓转入 1.5% 货基防守"],
    };
    const series = [];
    const by_date = {};
    let confirmedTier = null;
    let pendingTier = null;
    let pendingDays = 0;
    for (let i = 59; i < dates.length; i++) {
      let s20_3 = 0, s60_3 = 0, s20_1 = 0, s60_1 = 0;
      for (let k = i - 19; k <= i; k++) { s20_3 += c300[k]; s20_1 += c1000[k]; }
      for (let k = i - 59; k <= i; k++) { s60_3 += c300[k]; s60_1 += c1000[k]; }
      const h20 = c300[i] > (s20_3 / 20.0);
      const h60 = c300[i] > (s60_3 / 60.0);
      const z20 = c1000[i] > (s20_1 / 20.0);
      const z60 = c1000[i] > (s60_1 / 60.0);
      const rawScore = (h20 ? 1 : 0) + (h60 ? 1 : 0) + (z20 ? 1 : 0) + (z60 ? 1 : 0);
      const rawTier = rawScore >= 3 ? 3 : rawScore;
      if (confirmedTier === null) {
        confirmedTier = rawTier;
        pendingTier = null;
        pendingDays = 0;
      } else if (rawTier === confirmedTier) {
        pendingTier = null;
        pendingDays = 0;
      } else if (rawTier === pendingTier) {
        pendingDays++;
        if (pendingDays >= 2) {
          confirmedTier = rawTier;
          pendingTier = null;
          pendingDays = 0;
        }
      } else {
        pendingTier = rawTier;
        pendingDays = 1;
      }
      const [codeT, labelT, slotsT, pctT, mmfT, adviceT] = tierMeta[confirmedTier];
      const row = {
        date: dates[i],
        raw_score: rawScore,
        raw_tier: rawTier,
        tier: confirmedTier,
        code: codeT,
        label: labelT,
        target_slots: slotsT,
        target_pct: pctT,
        cash_mmf_pct: mmfT,
        hs300_above_ma20: h20,
        hs300_above_ma60: h60,
        csi1000_above_ma20: z20,
        csi1000_above_ma60: z60,
        plain_advice: adviceT,
      };
      series.push(row);
      by_date[dates[i]] = row;
    }
    const l1Degraded = series.length === 0;
    const latest = series.length ? Object.assign({}, series[series.length - 1], { l1_degraded: false }) : {
      date: "", raw_score: 2, raw_tier: 2, tier: 2,
      code: "CHOP", label: "震荡控仓（离线默认）", target_slots: 3, target_pct: 60, cash_mmf_pct: 40,
      hs300_above_ma20: true, hs300_above_ma60: true, csi1000_above_ma20: false, csi1000_above_ma60: false,
      plain_advice: "大盘指数数据缺失，当前为离线默认控仓估算，请联网刷新后再下单",
      l1_degraded: true,
    };
    return { latest, series, by_date, mmf_annual_yield_pct: 1.5, l1_degraded: l1Degraded };
  }

  function sanitizeBars(rawBars) {
    if (!Array.isArray(rawBars)) return [];
    const byDate = new Map();
    const nonPosDates = [];
    for (let i = 0; i < rawBars.length; i++) {
      const b = rawBars[i];
      if (!b || !b.date) continue;
      const d = normDateStr(b.date);
      if (!d) continue;
      const c = Number(b.close);
      const rawO = (b.open !== undefined && b.open !== null && b.open !== "") ? Number(b.open) : c;
      const o = (Number.isFinite(rawO) && rawO > 0 && rawO <= 1e12) ? rawO : c;
      let h = Number(b.high);
      let l = Number(b.low);
      if (!Number.isFinite(c) || c <= 0 || c > 1e12 || !Number.isFinite(o) || o <= 0 || o > 1e12) {
        if ((Number.isFinite(c) && c <= 0) || (Number.isFinite(rawO) && rawO <= 0)) nonPosDates.push(d);
        continue;
      }
      if (Number.isFinite(h) && h > 0 && Number.isFinite(l) && l > 0 && h < l) {
        const tmp = h; h = l; l = tmp;
      }
      const rawV = finiteOr(b.volume, 0);
      const v = Math.max(0, Math.min(1e18, rawV));
      const rawAmt = finiteOr(b.amount, 0);
      const amtMult = (b.volume_unit === "lot") ? 100 : 1;
      const amt = rawAmt > 0 ? Math.min(1e20, rawAmt) : (v > 0 ? Math.min(1e20, v * amtMult * c) : 0);
      const hi = (Number.isFinite(h) && h > 0 && h <= 1e12) ? Math.max(h, o, c) : Math.max(o, c);
      const lo = (Number.isFinite(l) && l > 0 && l <= 1e12) ? Math.min(l, o, c) : Math.min(o, c);
      const barRec = b.volume_unit ? { date: d, open: o, high: hi, low: lo, close: c, volume: v, amount: amt, volume_unit: b.volume_unit } : { date: d, open: o, high: hi, low: lo, close: c, volume: v, amount: amt };
      if (b.mkt_hs300_above_ma60 !== undefined) barRec.mkt_hs300_above_ma60 = b.mkt_hs300_above_ma60;
      if (b.mkt_cyb_above_ma60 !== undefined) barRec.mkt_cyb_above_ma60 = b.mkt_cyb_above_ma60;
      if (b.intraday !== undefined) barRec.intraday = Boolean(b.intraday);
      byDate.set(d, barRec);
    }
    const sorted = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const dataWarnings = [];
    const seenWarn = new Set();
    const pushWarn = (w) => {
      const ws = typeof w === "string" ? w.trim() : "";
      if (ws && !seenWarn.has(ws)) {
        seenWarn.add(ws);
        dataWarnings.push(ws);
      }
    };
    if (Array.isArray(rawBars.warnings)) {
      for (const w of rawBars.warnings) pushWarn(w);
    }
    const gapDates = [];
    const spikeDates = [];
    for (let i = 0; i < sorted.length; i++) {
      const b = sorted[i];
      if (i > 0) {
        const prevC = sorted[i - 1].close;
        if (prevC > 0) {
          const openJump = Math.abs(b.open / prevC - 1);
          const closeJump = Math.abs(b.close / prevC - 1);
          if (openJump > 0.35 || closeJump > 0.35) gapDates.push(b.date);
        }
      }
      const bodyMax = Math.max(b.open, b.close);
      const bodyMin = Math.min(b.open, b.close);
      if ((bodyMax > 0 && (b.high / bodyMax - 1) > 0.35) || (b.low > 0 && (bodyMin / b.low - 1) > 0.35)) {
        spikeDates.push(b.date);
      }
    }
    if (nonPosDates.length > 0) {
      pushWarn(`检测到 ${nonPosDates.length} 根K线存在 ≤0 异常价格（${nonPosDates.slice(0, 3).join(", ")}${nonPosDates.length > 3 ? " 等" : ""}），已自动剔除`);
    }
    if (gapDates.length > 0) {
      pushWarn(`检测到 ${gapDates.length} 处异常跳空/疑似未复权缺口 (${gapDates.slice(0, 3).join(", ")}${gapDates.length > 3 ? " 等" : ""})`);
    }
    if (spikeDates.length > 0) {
      pushWarn(`检测到 ${spikeDates.length} 根K线存在异常盘中毛刺 (${spikeDates.slice(0, 3).join(", ")}${spikeDates.length > 3 ? " 等" : ""})`);
    }
    sorted.warnings = dataWarnings;
    return sorted;
  }

  /* ---- Incremental Binary-Search Sorted Window ---- */
  function bisectLeft(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function rollingQuantileFast(src, win, q, minCnt) {
    const n = src.length;
    const out = new Float64Array(n);
    out.fill(NaN);
    const sorted = [];
    for (let i = 0; i < n; i++) {
      const v = src[i];
      if (Number.isFinite(v)) {
        const idx = bisectLeft(sorted, v);
        sorted.splice(idx, 0, v);
      }
      if (i >= win) {
        const old = src[i - win];
        if (Number.isFinite(old)) {
          const ridx = bisectLeft(sorted, old);
          if (ridx < sorted.length && sorted[ridx] === old) {
            sorted.splice(ridx, 1);
          }
        }
      }
      if (sorted.length >= minCnt) {
        const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
        const lo = Math.floor(pos);
        const hi = Math.min(sorted.length - 1, lo + 1);
        out[i] = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
      }
    }
    return out;
  }

  function rollingMeanF64(arr, win, minPeriods) {
    const n = arr.length;
    const out = new Float64Array(n);
    out.fill(NaN);
    let sum = 0;
    let cnt = 0;
    const minReq = Number.isFinite(minPeriods) && minPeriods > 0 ? minPeriods : Math.ceil(win * 0.7);
    const startIdx = Number.isFinite(minPeriods) && minPeriods > 0 ? (minPeriods - 1) : (win - 1);
    if (win <= 30) {
      for (let i = 0; i < n; i++) {
        if (i < startIdx) continue;
        let s = 0, c = 0;
        const j0 = Math.max(0, i - win + 1);
        for (let j = j0; j <= i; j++) {
          const v = arr[j];
          if (Number.isFinite(v)) { s += v; c++; }
        }
        if (c >= minReq) out[i] = s / c;
      }
      return out;
    }
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      if (Number.isFinite(v)) { sum += v; cnt++; }
      if (i >= win) {
        const old = arr[i - win];
        if (Number.isFinite(old)) { sum -= old; cnt--; }
      }
      if (i >= startIdx && cnt >= minReq) out[i] = sum / cnt;
    }
    return out;
  }

  function calcEMAF64(arr, period) {
    const n = arr.length;
    const out = new Float64Array(n);
    out.fill(NaN);
    const k = 2 / (period + 1);
    let prev = NaN;
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      if (!Number.isFinite(v)) continue;
      prev = Number.isFinite(prev) ? v * k + prev * (1 - k) : v;
      out[i] = prev;
    }
    return out;
  }

  // [DO_NOT_DELETE] 严格因果 ATR 计算：仅使用 seenPosVol[i] 判定停牌无量日，严禁回看未来序列（Zero Lookahead 红线）
  function calcEwmAtrF64(highs, lows, closes, seenPosVol, vols, period, opens) {
    const n = closes.length;
    const out = new Float64Array(n);
    out.fill(NaN);
    const pLen = Math.max(2, Math.round(finiteOr(period, 14)));
    const alpha = 1 / pLen;
    let prev = NaN;
    let trSum = 0;
    let validCnt = 0;
    let prevActiveClose = NaN;
    for (let i = 0; i < n; i++) {
      const _o = opens ? opens[i] : closes[i];
      if (seenPosVol[i] && vols[i] <= 0 && _o === highs[i] && highs[i] === lows[i] && lows[i] === closes[i]) {
        out[i] = prev;
        continue;
      }
      const hl = Math.max(0, highs[i] - lows[i]);
      let tr;
      if (!Number.isFinite(prevActiveClose)) {
        // 首根种子防次新股首日极端振幅毒化
        tr = closes[i] > 0 ? Math.min(hl, closes[i] * 0.15) : hl;
      } else {
        tr = Math.max(hl, Math.abs(highs[i] - prevActiveClose), Math.abs(lows[i] - prevActiveClose));
      }
      prevActiveClose = closes[i];
      validCnt++;
      if (validCnt <= pLen) {
        trSum += tr;
        prev = trSum / validCnt;
      } else {
        prev = tr * alpha + prev * (1 - alpha);
      }
      out[i] = prev;
    }
    return out;
  }

  function calcSuperTrendF64(highs, lows, closes, atrArr, multiplier) {
    const n = closes.length;
    const dir = new Int8Array(n);
    const line = new Float64Array(n);
    const finalUpper = new Float64Array(n);
    const finalLower = new Float64Array(n);
    if (!n) return { dir, line };

    const hl20 = (highs[0] + lows[0]) * 0.5;
    const atr0 = Number.isFinite(atrArr[0]) ? Math.max(0, atrArr[0]) : Math.max(0, highs[0] - lows[0]);
    const stFl0 = hl20 < 0.05 ? Math.max(1e-12, hl20 * 1e-4) : 0.01;
    finalUpper[0] = Math.max(stFl0, hl20 + multiplier * atr0);
    finalLower[0] = Math.max(stFl0, hl20 - multiplier * atr0);
    dir[0] = atr0 > 1e-12 ? 1 : 0;
    line[0] = dir[0] === 1 ? finalLower[0] : finalUpper[0];

    for (let i = 1; i < n; i++) {
      const hl2 = (highs[i] + lows[i]) * 0.5;
      const atr = Number.isFinite(atrArr[i]) ? Math.max(0, atrArr[i]) : Math.max(0, highs[i] - lows[i]);
      if (atr <= 1e-12) {
        finalUpper[i] = finalUpper[i - 1];
        finalLower[i] = finalLower[i - 1];
        dir[i] = dir[i - 1];
        line[i] = line[i - 1];
        continue;
      }
      const stFl = hl2 < 0.05 ? Math.max(1e-12, hl2 * 1e-4) : 0.01;
      const bu = Math.max(stFl, hl2 + multiplier * atr);
      const bl = Math.max(stFl, hl2 - multiplier * atr);
      finalUpper[i] = (bu < finalUpper[i - 1] || closes[i - 1] > finalUpper[i - 1]) ? bu : finalUpper[i - 1];
      finalLower[i] = (bl > finalLower[i - 1] || closes[i - 1] < finalLower[i - 1]) ? bl : finalLower[i - 1];
      if (dir[i - 1] === 1) {
        dir[i] = closes[i] < finalLower[i] ? 0 : 1;
      } else {
        dir[i] = (atr > 1e-12 && closes[i] > finalUpper[i]) ? 1 : 0;
      }
      line[i] = dir[i] === 1 ? finalLower[i] : finalUpper[i];
    }
    return { dir, line };
  }

  function calcLLTF64(closes, period) {
    const n = closes.length;
    const out = new Float64Array(n);
    if (!n) return out;
    const safeP = Math.max(4, Math.min(120, finiteOr(period, 20)));
    const a = 2 / (safeP + 1);
    const c1 = a - (a * a) / 4;
    const c2 = (a * a) / 2;
    const c3 = a - (3 * a * a) / 4;
    const d1 = 2 * (1 - a);
    const d2 = -(1 - a) * (1 - a);
    // 零速度稳态初值：虚拟前两日均等于 closes[0]，消除次新股初值速度注入过冲
    const p0 = closes[0];
    out[0] = p0;
    if (n > 1) {
      out[1] = c1 * closes[1] + c2 * p0 - c3 * p0 + d1 * p0 + d2 * p0;
    }
    for (let i = 2; i < n; i++) {
      out[i] = c1 * closes[i] + c2 * closes[i - 1] - c3 * closes[i - 2] + d1 * out[i - 1] + d2 * out[i - 2];
    }
    return out;
  }

  /* ---- Indicator LRU Cache ---- */
  const IND_CACHE = new Map();
  const IND_CACHE_MAX = 24;

  function normalizeRadarStMult(raw) {
    if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1.0 || n > 6.0) return null;
    return Math.round(n * 100) / 100;
  }

  const _v253F64Buf = new Float64Array(1);
  const _v253U32View = new Uint32Array(_v253F64Buf.buffer);

  function _v253FullBarsHash(bars) {
    if (!Array.isArray(bars) || !bars.length) return "0:0:0";
    let h1 = 2166136261 >>> 0;
    let h2 = 0x9e3779b9 >>> 0;
    const mixNum = (v, salt) => {
      _v253F64Buf[0] = Number(v) || 0;
      const lo = _v253U32View[0], hi = _v253U32View[1];
      h1 = Math.imul(h1 ^ (lo + salt), 16777619) >>> 0;
      h1 = Math.imul(h1 ^ (hi + (salt << 1)), 16777619) >>> 0;
      h2 = (Math.imul(h2 ^ hi, 2246822519) + Math.imul(lo ^ salt, 3266489917)) >>> 0;
    };
    for (let i = 0; i < bars.length; i++) {
      const x = bars[i] || {};
      const ds = String(x.date || "");
      let dHash = 0;
      for (let j = 0; j < ds.length; j++) dHash = (Math.imul(dHash, 31) + ds.charCodeAt(j)) | 0;
      h1 = Math.imul(h1 ^ dHash, 16777619) >>> 0;
      h2 = (Math.imul(h2, 31) + dHash + i) >>> 0;
      mixNum(x.open, 11);
      mixNum(x.high, 29);
      mixNum(x.low, 47);
      mixNum(x.close, 71);
      mixNum(x.volume, 101);
      mixNum(x.amount || 0, 137);
      const l1Code = (x.mkt_hs300_above_ma60 === false ? 1 : (x.mkt_hs300_above_ma60 === true ? 2 : 0))
        | ((x.mkt_cyb_above_ma60 === false ? 1 : (x.mkt_cyb_above_ma60 === true ? 2 : 0)) << 2);
      h1 = Math.imul(h1 ^ (l1Code + 17), 16777619) >>> 0;
      h2 = (Math.imul(h2, 17) + l1Code + 3) >>> 0;
    }
    return `${bars.length}:${h1}:${h2}`;
  }

  function indicatorCacheKey(bars, p, code, radarMult) {
    const n = bars.length;
    const b0 = bars[0], bm = bars[n >> 1], bn = bars[n - 1];
    const _bh = _v253FullBarsHash(bars).split(":");
    const h1 = _bh[1], h2 = _bh[2];
    const codeTag = code ? String(code).trim() : "";
    const warnCnt = Array.isArray(bars.warnings) ? bars.warnings.length : 0;
    const rTag = radarMult !== null && radarMult !== undefined ? `|r${radarMult}` : "";
    return `${codeTag}|${n}|w${warnCnt}|${h1}:${h2}|${b0?.date}:${b0?.close}|${bm?.date}:${bm?.close}|${bn?.date}:${bn?.close}:${bn?.volume}|${p.reg_window}|${p.z_window}|${p.v2_rsrs_strong}|${p.v5_llt_period}|${p.v5_dna_window}|${p.v5_rsrs_q}|${p.v5_rsrs_floor}|${p.v5_rsrs_cap}|${p.v5_pullback_q}|${p.v5_k_atr_floor}|${p.v5_k_atr_cap}|${p.atr_mult}|${p.er_trend_threshold}|${p.v5_ma60_flat}|${p.dk_atr_len}|${p.dk_atr_mult}|${p.v7_atr_len}|${p.v7_base_mult}${rTag}`;
  }

  function clearIndicatorCache() {
    IND_CACHE.clear();
  }

  function cloneIndCacheResult(cached) {
    if (!cached || typeof cached !== "object") return cached;
    const out = {};
    for (const k of Object.keys(cached)) {
      const v = cached[k];
      if (k === "bars") {
        out.bars = Array.isArray(v) ? v.map((b) => Object.assign({}, b)) : [];
      } else if (k === "warnings") {
        out.warnings = Array.isArray(v) ? v.slice() : [];
      } else if (ArrayBuffer.isView(v) && typeof v.slice === "function") {
        out[k] = v.slice();
      } else if (Array.isArray(v)) {
        out[k] = v.slice();
      } else {
        out[k] = v;
      }
    }
    if (Array.isArray(out.bars)) out.bars.warnings = out.warnings || [];
    return out;
  }

  function computeIndicators(rawBars, rawParams, codeOrOpts) {
    const code = (codeOrOpts && typeof codeOrOpts === "object") ? codeOrOpts.code : codeOrOpts;
    const rawSan = sanitizeBars(rawBars);
    const splitRes = sanitizeSplitAnomalies(rawSan, code || "");
    const bars = splitRes.bars;
    bars.warnings = rawSan.warnings || [];
    const p = normalizeParams(rawParams);
    const n = bars.length;
    if (!n) return { bars: [], n: 0, hasVolume: false, seenPosVol: new Uint8Array(0), warnings: bars.warnings || [] };
    const rawRadarMult = (codeOrOpts && typeof codeOrOpts === "object" && codeOrOpts.radar_st_mult !== undefined)
      ? codeOrOpts.radar_st_mult
      : (rawParams && typeof rawParams === "object" ? rawParams.radar_st_mult : undefined);
    const radarStMult = normalizeRadarStMult(rawRadarMult);
    const key = indicatorCacheKey(bars, p, code, radarStMult);
    if (IND_CACHE.has(key)) {
      const hit = IND_CACHE.get(key);
      IND_CACHE.delete(key);
      IND_CACHE.set(key, hit);
      return cloneIndCacheResult(hit);
    }

    const opens = new Float64Array(n);
    const closes = new Float64Array(n);
    const highs = new Float64Array(n);
    const lows = new Float64Array(n);
    const vols = new Float64Array(n);
    const seenPosVol = new Uint8Array(n);
    let seenAnyVol = false;
    for (let i = 0; i < n; i++) {
      opens[i] = bars[i].open;
      closes[i] = bars[i].close;
      highs[i] = bars[i].high;
      lows[i] = bars[i].low;
      vols[i] = bars[i].volume;
      if (vols[i] > 0) seenAnyVol = true;
      seenPosVol[i] = seenAnyVol ? 1 : 0;
    }

    const ma5 = rollingMeanF64(closes, 5);
    const ma10 = rollingMeanF64(closes, 10);
    const ma20 = rollingMeanF64(closes, 20);
    const ma60 = rollingMeanF64(closes, 60);
    const ma120 = rollingMeanF64(closes, 120);
    const ema12 = calcEMAF64(closes, 12);
    const ema26 = calcEMAF64(closes, 26);
    const llt = calcLLTF64(closes, p.v5_llt_period || 20);

    const dif = new Float64Array(n);
    dif.fill(NaN);
    for (let i = 0; i < n; i++) {
      if (Number.isFinite(ema12[i]) && Number.isFinite(ema26[i])) dif[i] = ema12[i] - ema26[i];
    }
    const dea = calcEMAF64(dif, 9);
    const macd = new Float64Array(n);
    macd.fill(NaN);
    for (let i = 0; i < n; i++) {
      if (Number.isFinite(dif[i]) && Number.isFinite(dea[i])) macd[i] = 2 * (dif[i] - dea[i]);
    }

    // 控盘生命线：黄线 13日 VWMA 成本线 + 紫线 34日 EMA + 20日 CMF 资金流代理
    const controlFast = new Float64Array(n);
    const controlSlow = calcEMAF64(closes, 34);
    const cmf20 = new Float64Array(n);
    const tpArr = new Float64Array(n);
    const tpvArr = new Float64Array(n);
    const mfvArr = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const tp = (highs[i] + lows[i] + closes[i]) / 3;
      const v = vols[i];
      tpArr[i] = tp;
      tpvArr[i] = tp * v;
      const hlSpan = highs[i] - lows[i];
      const mfm = hlSpan > 1e-12 ? (((closes[i] - lows[i]) - (highs[i] - closes[i])) / hlSpan) : 0;
      mfvArr[i] = mfm * v;

      let tpvSum = 0, v13Sum = 0;
      const s13 = Math.max(0, i - 12);
      for (let j = s13; j <= i; j++) {
        tpvSum += tpvArr[j];
        v13Sum += vols[j];
      }
      if (v13Sum > 0 && Number.isFinite(tpvSum)) {
        controlFast[i] = tpvSum / v13Sum;
      } else if (!seenPosVol[i]) {
        let tpSum = 0;
        for (let j = s13; j <= i; j++) tpSum += tpArr[j];
        controlFast[i] = tpSum / (i - s13 + 1);
      } else {
        controlFast[i] = i > 0 ? controlFast[i - 1] : tp;
      }

      let mfvSum = 0, v20Sum = 0;
      const s20 = Math.max(0, i - 19);
      for (let j = s20; j <= i; j++) {
        mfvSum += mfvArr[j];
        v20Sum += vols[j];
      }
      const rawCmf = (v20Sum > 0 && Number.isFinite(mfvSum)) ? (mfvSum / v20Sum) : 0;
      cmf20[i] = Math.max(-1, Math.min(1, rawCmf));
    }

    // DK-波段 & v7 DK-Pro 专用 EWM-ATR 与 SuperTrend 通道
    const dkAtr = calcEwmAtrF64(highs, lows, closes, seenPosVol, vols, p.dk_atr_len, opens);
    const dkST = calcSuperTrendF64(highs, lows, closes, dkAtr, p.dk_atr_mult);
    const v7Atr = calcEwmAtrF64(highs, lows, closes, seenPosVol, vols, p.v7_atr_len, opens);
    const v7ST = calcSuperTrendF64(highs, lows, closes, v7Atr, p.v7_base_mult);
    let radarAtr = null;
    let radarST = null;
    if (radarStMult !== null) {
      radarAtr = p.dk_atr_len === 14 ? dkAtr : calcEwmAtrF64(highs, lows, closes, seenPosVol, vols, 14, opens);
      radarST = calcSuperTrendF64(highs, lows, closes, radarAtr, radarStMult);
    }

    // 14日简单 ATR（严格因果排除停牌日）
    const tr = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (seenPosVol[i] && vols[i] <= 0 && opens[i] === highs[i] && highs[i] === lows[i] && lows[i] === closes[i]) {
        tr[i] = NaN;
      } else {
        const hl = highs[i] - lows[i];
        tr[i] = i === 0 ? hl : Math.max(hl, Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
      }
    }
    const atr14 = rollingMeanF64(tr, 14, 10);
    for (let i = 1; i < n; i++) {
      if (!Number.isFinite(atr14[i]) && Number.isFinite(atr14[i - 1])) atr14[i] = atr14[i - 1];
    }

    // RSI14（跳过停牌零量日，防止停牌衰减 avgGain/avgLoss）
    const rsi14 = new Float64Array(n);
    rsi14.fill(NaN);
    let avgGain = 0, avgLoss = 0, rsiValid = 0;
    let prevRsiClose = closes[0];
    for (let i = 1; i < n; i++) {
      if (seenPosVol[i] && vols[i] <= 0 && opens[i] === highs[i] && highs[i] === lows[i] && lows[i] === closes[i]) {
        rsi14[i] = rsi14[i - 1];
        continue;
      }
      const ch = closes[i] - prevRsiClose;
      prevRsiClose = closes[i];
      const g = ch > 0 ? ch : 0;
      const l = ch < 0 ? -ch : 0;
      rsiValid++;
      if (rsiValid <= 14) {
        avgGain += g / 14;
        avgLoss += l / 14;
        if (rsiValid === 14) {
          rsi14[i] = (avgGain === 0 && avgLoss === 0) ? 50 : (avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
        }
      } else {
        avgGain = (avgGain * 13 + g) / 14;
        avgLoss = (avgLoss * 13 + l) / 14;
        rsi14[i] = (avgGain === 0 && avgLoss === 0) ? 50 : (avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
      }
    }

    // 量比（因果排除停牌零量日）
    const activeVols = new Float64Array(n);
    for (let i = 0; i < n; i++) activeVols[i] = (seenPosVol[i] && vols[i] <= 0) ? NaN : vols[i];
    const volMa20 = rollingMeanF64(activeVols, 20, 14);
    for (let i = 1; i < n; i++) {
      if (!Number.isFinite(volMa20[i]) && Number.isFinite(volMa20[i - 1])) volMa20[i] = volMa20[i - 1];
    }
    const volRatio = new Float64Array(n);
    volRatio.fill(1.0);
    for (let i = 0; i < n; i++) {
      if (seenPosVol[i] && vols[i] <= 0) volRatio[i] = 0;
      else if (Number.isFinite(volMa20[i]) && volMa20[i] > 0) volRatio[i] = vols[i] / volMa20[i];
    }

    // Centered OLS RSRS（跳过停牌零量点防杠杆畸变）
    const rw = p.reg_window || 18;
    const minValidRw = Math.ceil(rw * 0.7);
    const rsrsSlope = new Float64Array(n);
    const rsrsR2 = new Float64Array(n);
    rsrsSlope.fill(NaN);
    rsrsR2.fill(NaN);
    // v18.4.11: Look back up to rw * 3 bars on suspended days to collect rw valid bars (1:1 Python parity)
    const maxLookback = rw * 3;
    for (let i = rw - 1; i < n; i++) {
      const xs = [], ys = [];
      const jStart = Math.max(0, i - maxLookback + 1);
      for (let j = i; j >= jStart; j--) {
        if (seenPosVol[j] && vols[j] <= 0 && opens[j] === highs[j] && highs[j] === lows[j] && lows[j] === closes[j]) continue;
        xs.push(lows[j]); ys.push(highs[j]);
        if (xs.length >= rw) break;
      }
      const cnt = xs.length;
      if (cnt < minValidRw) continue;
      let mx = 0, my = 0;
      for (let k = 0; k < cnt; k++) { mx += xs[k]; my += ys[k]; }
      mx /= cnt; my /= cnt;
      let sxx = 0, syy = 0, sxy = 0;
      for (let k = 0; k < cnt; k++) {
        const dx = xs[k] - mx;
        const dy = ys[k] - my;
        sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
      }
      const sxxTol = Math.max(1e-30, Math.min(1e-12, 1e-12 * mx * mx));
      const syyTol = Math.max(1e-30, Math.min(1e-12, 1e-12 * my * my));
      if (sxx > sxxTol) {
        const slope = Math.max(-5, Math.min(5, sxy / sxx));
        const r = syy > syyTol ? Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy))) : 0;
        rsrsSlope[i] = slope;
        rsrsR2[i] = r * r;
      }
    }

    // 滚动右偏标准分 RSRS
    const zw = p.z_window || 250;
    const rsrsZ = new Float64Array(n);
    const rsrsRight = new Float64Array(n);
    rsrsZ.fill(NaN);
    rsrsRight.fill(NaN);
    let rSum = 0, rSum2 = 0, rCnt = 0;
    for (let i = 0; i < n; i++) {
      const v = rsrsSlope[i];
      if (Number.isFinite(v)) { rSum += v; rSum2 += v * v; rCnt++; }
      if (i >= zw) {
        const old = rsrsSlope[i - zw];
        if (Number.isFinite(old)) { rSum -= old; rSum2 -= old * old; rCnt--; }
      }
      if ((i & 255) === 0 && i >= zw) {
        rSum = 0; rSum2 = 0; rCnt = 0;
        for (let j = i - zw + 1; j <= i; j++) {
          const x = rsrsSlope[j];
          if (Number.isFinite(x)) { rSum += x; rSum2 += x * x; rCnt++; }
        }
      }
      if (rCnt >= 20 && Number.isFinite(v)) {
        const mean = rSum / rCnt;
        const wStart = Math.max(0, i - zw + 1);
        let sqSum = 0;
        for (let j = wStart; j <= i; j++) {
          const x = rsrsSlope[j];
          if (Number.isFinite(x)) { const d0 = x - mean; sqSum += d0 * d0; }
        }
        const bstd = Math.sqrt(sqSum / rCnt);
        const z = bstd > 1e-6 ? Math.max(-5, Math.min(5, (v - mean) / bstd)) : 0;
        rsrsZ[i] = z;
        const r2Val = Number.isFinite(rsrsR2[i]) ? rsrsR2[i] : 0;
        const rr = z >= 0
          ? (v > 0 ? z * r2Val * v : 0)
          : z * r2Val * Math.hypot(v, 0.25);
        rsrsRight[i] = Math.max(-5, Math.min(5, rr));
      }
    }

    // ER20, bias20, bias60, priceZ20, 10日回撤 ATR, 体制三态
    const absDiff = new Float64Array(n);
    for (let i = 1; i < n; i++) absDiff[i] = Math.abs(closes[i] - closes[i - 1]);
    const er20 = new Float64Array(n);
    const ser20 = new Float64Array(n);
    const bias20 = new Float64Array(n);
    const bias60 = new Float64Array(n);
    const priceZ20 = new Float64Array(n);
    const pullbackAtr = new Float64Array(n);
    er20.fill(NaN); ser20.fill(NaN); bias20.fill(NaN); bias60.fill(NaN); priceZ20.fill(NaN); pullbackAtr.fill(NaN);
    const regime = new Array(n).fill("BOX");

    let pathSum = 0;
    for (let i = 1; i < n; i++) {
      pathSum += absDiff[i];
      if (i > 20) pathSum -= absDiff[i - 20];
      if (Number.isFinite(ma60[i]) && ma60[i] > 0) {
        bias60[i] = (closes[i] - ma60[i]) / ma60[i];
      }
      if (Number.isFinite(ma20[i]) && ma20[i] > 0) {
        bias20[i] = (closes[i] - ma20[i]) / ma20[i];
        if (i >= 19) {
          let sqSum = 0;
          for (let j = i - 19; j <= i; j++) {
            const dc = closes[j] - ma20[i];
            sqSum += dc * dc;
          }
          const std20 = Math.sqrt(sqSum / 20);
          const pxTol20 = Math.max(1e-30, 1e-9 * Math.abs(ma20[i]));
          priceZ20[i] = std20 > pxTol20 ? Math.max(-5, Math.min(5, (closes[i] - ma20[i]) / std20)) : 0;
        }
      }
      if (i >= 20) {
        const signedMove = closes[i] - closes[i - 20];
        const refMa20 = Number.isFinite(ma20[i]) ? ma20[i] : closes[i];
        const pathTol20 = Math.max(1e-30, 1e-9 * Math.abs(refMa20));
        er20[i] = pathSum > pathTol20 ? Math.min(1, Math.abs(signedMove) / pathSum) : 0;
        ser20[i] = pathSum > pathTol20 ? Math.max(-1, Math.min(1, signedMove / pathSum)) : 0;
        const slope60 = (Number.isFinite(ma60[i]) && Number.isFinite(ma60[Math.max(0, i - 10)]) && ma60[Math.max(0, i - 10)] > 0)
          ? (ma60[i] - ma60[Math.max(0, i - 10)]) / ma60[Math.max(0, i - 10)]
          : 0;
        if (er20[i] >= p.er_trend_threshold && Number.isFinite(ma20[i]) && closes[i] >= ma20[i] * 0.98 && slope60 >= -0.01) {
          regime[i] = "TREND";
        } else if (Number.isFinite(ma60[i]) && closes[i] < ma60[i] * 0.94 && slope60 < -p.v5_ma60_flat) {
          regime[i] = "WEAK";
        } else {
          regime[i] = "BOX";
        }
      }
      const atrRefPx = Number.isFinite(ma20[i]) ? ma20[i] : closes[i];
      if (i >= 13 && Number.isFinite(atr14[i]) && atr14[i] > Math.max(1e-30, 1e-9 * Math.abs(atrRefPx))) {
        let hi10 = highs[i];
        const s10 = Math.max(0, i - 9);
        for (let j = s10; j < i; j++) if (highs[j] > hi10) hi10 = highs[j];
        pullbackAtr[i] = Math.max(0, (hi10 - closes[i]) / atr14[i]);
      }
    }

    // DNA 滚动分位（供 v6 使用，与 Windows core_indicators.py 4位精度完全对齐）
    const dnaWin = p.v5_dna_window || 120;
    const rawRsrsQ = rollingQuantileFast(rsrsRight, dnaWin, p.v5_rsrs_q, 25);
    const rawPbQ = rollingQuantileFast(pullbackAtr, dnaWin, p.v5_pullback_q, 25);
    const dnaRsrsThr = new Float64Array(n);
    const dnaKAtr = new Float64Array(n);
    const atrScale = Math.abs(p.atr_mult - 2.2) > 1e-6 ? (p.atr_mult / 2.2) : 1.0;
    for (let i = 0; i < n; i++) {
      dnaRsrsThr[i] = Number.isFinite(rawRsrsQ[i])
        ? Math.max(p.v5_rsrs_floor, Math.min(p.v5_rsrs_cap, rawRsrsQ[i]))
        : Math.max(p.v5_rsrs_floor, Math.min(p.v5_rsrs_cap, p.v2_rsrs_strong));
      const rawK = Number.isFinite(rawPbQ[i]) ? (rawPbQ[i] * atrScale) : p.atr_mult;
      dnaKAtr[i] = Math.max(p.v5_k_atr_floor, Math.min(p.v5_k_atr_cap, rawK));
    }

    const result = {
      bars, n, opens, closes, highs, lows, vols, hasVolume: seenAnyVol, seenPosVol,
      ma5, ma10, ma20, ma60, ma120, ema12, ema26, llt,
      dif, dea, macd, atr14, rsi14, volRatio,
      rsrsSlope, rsrsR2, rsrsZ, rsrsRight,
      er20, ser20, bias20, bias60, priceZ20, regime, dnaRsrsThr, dnaKAtr, volMa20,
      controlFast, controlSlow, cmf20,
      dkAtr, dkStDir: dkST.dir, dkStLine: dkST.line,
      v7Atr, v7StDir: v7ST.dir, v7StLine: v7ST.line,
      radarStMult, radarAtr,
      radarStDir: radarST ? radarST.dir : null,
      radarStLine: radarST ? radarST.line : null,
      radar_stop_line: radarST ? radarST.line : null,
      warnings: bars.warnings || [],
    };

    if (IND_CACHE.size >= IND_CACHE_MAX) {
      const oldest = IND_CACHE.keys().next().value;
      IND_CACHE.delete(oldest);
    }
    IND_CACHE.set(key, result);
    return cloneIndCacheResult(result);
  }

  // [DO_NOT_DELETE] 三策略核心买卖评估器（含 d14a 磐石稳趋 / 20cm biasCap & dayCap 护栏），与 Python 端逐行数值对齐
  function evaluateEntryExit(ind, i, mode, p, state, buildChecks, stopMultScale) {
    mode = normalizeMode(mode);
    const c = ind.closes[i];
    const ma20 = ind.ma20[i], ma60 = ind.ma60[i];
    const llt = ind.llt[i], lltPrev = i > 0 ? ind.llt[i - 1] : llt;
    const rsrs = ind.rsrsRight[i];
    const er = Number.isFinite(ind.er20[i]) ? ind.er20[i] : 0;
    const bias = Number.isFinite(ind.bias20[i]) ? ind.bias20[i] : 0;
    const bias60 = ind.bias60[i];
    const atr = (Number.isFinite(ind.atr14[i]) && ind.atr14[i] > 0) ? Math.max(ind.atr14[i], c * 0.005) : c * 0.025;
    const macd = Number.isFinite(ind.macd[i]) ? ind.macd[i] : 0;
    const macdPrev = (i > 0 && Number.isFinite(ind.macd[i - 1])) ? ind.macd[i - 1] : macd;
    const rsi = Number.isFinite(ind.rsi14[i]) ? ind.rsi14[i] : 50;
    const vr = Number.isFinite(ind.volRatio[i]) ? ind.volRatio[i] : 1;
    const reg = ind.regime[i];
    const cf = ind.controlFast[i];
    const cs = ind.controlSlow[i];
    const cmf = Number.isFinite(ind.cmf20[i]) ? ind.cmf20[i] : 0;
    const scale = (Number.isFinite(stopMultScale) && stopMultScale > 0) ? stopMultScale : 1.0;

    let buy = false;
    let sell = false;
    let buyReason = "";
    let sellReason = "";
    let triggerCooldown = false;
    const buyChecks = buildChecks ? [] : null;
    const sellChecks = buildChecks ? [] : null;
    let stopPrice = state.stopPrice;

    // -------------------------------------------------------------------------
    // 策略 0：D14a 磐石稳趋（d14a）（ER20>=0.15 + 乖离<=20% + 2.4x初始/4.0x(10cm)或4.2x(20cm)ATR + -7%硬底，与 Windows 1:1）
    // -------------------------------------------------------------------------
    if (mode === "d14a") {
      if (i < 20 || !Number.isFinite(ma20) || ma20 <= 0) {
        return { buy: false, sell: false, buyReason: "历史数据预热中", sellReason: "", buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice: null, triggerCooldown: false };
      }
      const d14ErMin = Number.isFinite(p.d14a_er_min) ? p.d14a_er_min : 0.15;
      const d14BaseMult = Number.isFinite(p.d14a_atr_mult) ? p.d14a_atr_mult : 2.4;
      const d14AtrScale = (Number.isFinite(p.atr_mult) && p.atr_mult > 0) ? (p.atr_mult / 2.2) : 1.0;
      const c20Prev = ind.closes[i - 20];
      const prevCD14 = i > 0 ? ind.closes[i - 1] : 0;
      const dayRetD14 = (Number.isFinite(prevCD14) && prevCD14 > 0) ? ((c / prevCD14) - 1) : 0;
      const ret20Ok = Number.isFinite(c20Prev) && c > c20Prev && c >= ma20;
      const erOk = er >= d14ErMin;
      const is20cm = !!state.is20cm;
      const biasCap = is20cm ? 0.20 : 0.16;
      const dayCap = is20cm ? 0.09 : 0.06;
      const partTrig = is20cm ? 0.25 : 0.12;
      const remAtrM = is20cm ? 4.2 : 4.0;
      const biasOk = bias >= -0.02 && bias <= biasCap;
      const dayRetOk = dayRetD14 <= dayCap;
      const rawBarObj = ind.bars && ind.bars[i] ? ind.bars[i] : null;
      const hasL1Data = is20cm
        ? (rawBarObj && rawBarObj.mkt_cyb_above_ma60 != null)
        : (rawBarObj && rawBarObj.mkt_hs300_above_ma60 != null);
      const mktAllow = (is20cm && rawBarObj && rawBarObj.mkt_cyb_above_ma60 != null)
        ? (rawBarObj.mkt_cyb_above_ma60 !== false)
        : !(rawBarObj && rawBarObj.mkt_hs300_above_ma60 === false);
      const notBear = (reg !== "WEAK") && mktAllow;
      const l1ChkLabel = hasL1Data
        ? `${is20cm ? "创业板指" : "沪深300"}站上MA60且非弱势环境`
        : "大盘MA60校验：未取到大盘数据（暂不拦截）";
      if (buildChecks) {
        buyChecks.push(
          { label: `站稳 20 日均线且近 20 日走强 (${fmtPrice(ma20)})`, ok: ret20Ok },
          { label: `走势顺畅度达标 (现 ${er.toFixed(2)})`, ok: erOk },
          { label: `${is20cm ? "20cm双创" : "10cm主板"}防追高：乖离≤${Math.round(biasCap * 100)}% 且日涨≤${Math.round(dayCap * 100)}% (${(bias * 100).toFixed(1)}% / ${(dayRetD14 * 100).toFixed(1)}%)`, ok: biasOk && dayRetOk },
          { label: l1ChkLabel, ok: notBear }
        );
      }
      if (ret20Ok && erOk && biasOk && dayRetOk && notBear) {
        buy = true;
        buyReason = `磐石稳趋·${is20cm ? "双创20cm" : "稳健主升"}：大盘多头+防追高买点触发`;
      }
      let sellHalf = false;
      let sellHalfReason = "";
      if (state.inPos) {
        const entPx = Number(state.entryPrice || 0);
        const pkPx = Math.max(Number(state.peakPrice || c), c);
        const halved = !!state.halved;
        const closeGain = entPx > 0 ? ((c / entPx) - 1) : 0;
        const mult = (halved ? remAtrM : d14BaseMult) * d14AtrScale;
        const trail = pkPx - mult * atr;
        const hardFloor = entPx > 0 ? entPx * 0.93 : 0;
        const candStop = Math.max(c < 0.05 ? Math.max(1e-12, c * 1e-4) : 0.01, trail, hardFloor);
        stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, candStop) : candStop;
        // v22.2 D15 升级：大盘补跌盾（所属板块大盘连续 3 日低于 MA60 且当前浮盈 < 15% 时提前防守离场；浮盈 >= 15% 豁免）
        if (!mktAllow) state.mktWeakDays = (state.mktWeakDays || 0) + 1;
        else state.mktWeakDays = 0;
        const mktWeakEff = (!mktAllow) ? (state.mktWeakDays || 0) : 0;
        const hitPriceStop = Number.isFinite(stopPrice) && c < stopPrice;
        const hitMktShield = (mktWeakEff >= 3) && (closeGain < 0.15);
        const hitStop = hitPriceStop || hitMktShield;
        const hitHalf = (p.d14a_partial_tp_enabled !== false) && !halved && entPx > 0 && closeGain >= partTrig && !hitStop;
        if (buildChecks) {
          sellChecks.push({ label: `跌破追踪/硬止损线 -7% (${fmtPrice(stopPrice)})`, ok: hitPriceStop });
          sellChecks.push({ label: `大盘补跌盾：${is20cm ? "创业板指" : "沪深300"}连续3日破MA60且浮盈<15% (已连续${mktWeakEff}日)`, ok: hitMktShield });
          if (!halved && entPx > 0) {
            sellChecks.push({ label: `盈利达 +${Math.round(partTrig * 100)}% 触发${is20cm ? "1/3" : "半仓"}落袋 (${fmtPrice(entPx * (1 + partTrig))})`, ok: hitHalf });
          }
        }
        if (hitStop) {
          sell = true;
          sellReason = hitPriceStop
            ? `磐石稳趋风控：跌破${halved ? `${remAtrM}xATR宽轨` : "-7%硬底/追踪"}止损线 (${fmtPrice(stopPrice)})`
            : `磐石稳趋补跌盾：${is20cm ? "创业板指" : "沪深300"}连续${mktWeakEff}日破MA60且浮盈<15%，提前防守离场`;
        } else if (hitHalf) {
          sellHalf = true;
          sellHalfReason = `磐石稳趋分批锁利：盈利达+${Math.round(partTrig * 100)}%先落袋${is20cm ? "1/3" : "半仓"}，余仓锁定原止损不回退，创高后按${remAtrM}×ATR慢轨跟随`;
        }
      }
      return { buy, sell, sellHalf, sellHalfReason, buyReason, sellReason, buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice, triggerCooldown: false };
    }

    // -------------------------------------------------------------------------
    // 策略 1：DK-波段密码（50强实测最优参数 14 / 2.4 / 0.22）
    // -------------------------------------------------------------------------
    if (mode === "dk_swing") {
      if (i < 15 || !Number.isFinite(cf) || !Number.isFinite(cs)) {
        return { buy: false, sell: false, buyReason: "历史数据预热中", sellReason: "", buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice: null, triggerCooldown: false };
      }
      const dkAtrVal = ind.dkAtr[i];
      const hasVol = !(ind.seenPosVol && ind.seenPosVol[i] && ind.vols[i] <= 0);
      const hasRange = (ind.highs[i] - ind.lows[i]) > c * 1e-6 || (i > 0 && Math.abs(c - ind.closes[i - 1]) > c * 1e-6);
      const hasVolat = Number.isFinite(dkAtrVal) && dkAtrVal > c * 1e-6;
      const stUp = ind.dkStDir[i] === 1 && hasVol && hasRange && hasVolat;
      const aboveCost = c >= cf;
      const lifeOk = cf >= cs * 0.99;
      const momOk = cmf > p.dk_cmf_thresh || macd > macdPrev;
      const biasOk = !Number.isFinite(bias60) || bias60 < p.dk_max_bias60;

      if (buildChecks) {
        buyChecks.push(
          { label: "波段趋势转为向上", ok: stUp },
          { label: `站稳趋势成本线 (${fmtPrice(cf)})`, ok: aboveCost && lifeOk },
          { label: "资金与上涨动能同步走强", ok: momOk },
          { label: `中期涨幅未过热 (<${(p.dk_max_bias60 * 100).toFixed(0)}%)`, ok: biasOk }
        );
      }
      const rawBarDk = ind.bars && ind.bars[i] ? ind.bars[i] : null;
      const mktAllowDk = !(rawBarDk && rawBarDk.mkt_hs300_above_ma60 === false);
      if (stUp && aboveCost && lifeOk && momOk && biasOk && mktAllowDk) {
        buy = true;
        buyReason = "双核驭波：大盘多头+趋势触发买入";
      }

      const stFlip = ind.dkStDir[i] === 0;
      if (state.inPos) {
        const dkLine = ind.dkStLine[i];
        const entPxDk = Number(state.entryPrice || 0);
        const dkHardFloor = entPxDk > 0 ? entPxDk * 0.93 : 0;
        if (stUp && Number.isFinite(dkLine)) {
          const candDk = Math.max(dkLine, dkHardFloor);
          stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, candDk) : candDk;
        } else if (dkHardFloor > 0) {
          stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, dkHardFloor) : dkHardFloor;
        }
        const hitStop = Number.isFinite(stopPrice) && c < stopPrice;
        const dispDkStop = Number.isFinite(stopPrice) ? fmtPrice(Math.max(0, stopPrice)) : "--";
        if (buildChecks) {
          sellChecks.push(
            { label: "波段趋势转为向下", ok: stFlip },
            { label: `跌破波段防守止损线 (${dispDkStop})`, ok: hitStop }
          );
        }
        if (stFlip || hitStop) {
          sell = true;
          sellReason = stFlip ? "波段趋势转弱离场" : `跌破波段防守止损线 (${dispDkStop})`;
        }
      } else if (buildChecks) {
        sellChecks.push({ label: "波段趋势转为向下", ok: stFlip });
      }
      if (!state.inPos && sell) buy = false;
      return { buy, sell, buyReason, sellReason, buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice, triggerCooldown: false };
    }

    // -------------------------------------------------------------------------
    // 策略 2：v7 DK-Pro融合（DK进攻引擎 + WEAK熊市熔断 + 浮盈动态收紧止损轨）
    // -------------------------------------------------------------------------
    if (mode === "v7_dk_pro") {
      if (i < 20 || !Number.isFinite(cf) || !Number.isFinite(cs)) {
        return { buy: false, sell: false, buyReason: "历史数据预热中", sellReason: "", buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice: null, triggerCooldown: false };
      }
      const notBear = reg !== "WEAK";
      const v7AtrVal = ind.v7Atr[i];
      const hasVol = !(ind.seenPosVol && ind.seenPosVol[i] && ind.vols[i] <= 0);
      const hasRange = (ind.highs[i] - ind.lows[i]) > c * 1e-6 || (i > 0 && Math.abs(c - ind.closes[i - 1]) > c * 1e-6);
      const hasV7Volat = Number.isFinite(v7AtrVal) && v7AtrVal > c * 1e-6;
      const trendOk = ind.v7StDir[i] === 1 && hasVol && hasRange && hasV7Volat && c >= cf;
      const structOk = cf >= cs * 0.985 || reg === "TREND";
      const momOk = macd > macdPrev || cmf > 0;

      const regCn = ({ TREND: "上涨趋势", BOX: "震荡整理", WEAK: "弱势下跌" })[reg] || "震荡整理";
      if (buildChecks) {
        buyChecks.push(
          { label: `未处于弱势下跌行情（当前：${regCn}）`, ok: notBear },
          { label: `趋势向上且站稳趋势成本线 (${fmtPrice(cf)})`, ok: trendOk },
          { label: "趋势成本线结构完好", ok: structOk },
          { label: "上涨动能或资金净流入确认", ok: momOk }
        );
      }
      if (notBear && trendOk && structOk && momOk) {
        buy = true;
        buyReason = "稳步趋势趋势共振买入";
      }

      const v7AtrNow = (Number.isFinite(ind.v7Atr[i]) && ind.v7Atr[i] > 0) ? Math.max(ind.v7Atr[i], c * 0.005) : c * 0.025;
      const chFlip = ind.v7StDir[i] === 0;
      const bearBreak = reg === "WEAK" && macd < 0;

      if (state.inPos) {
        const peakRet = state.entryPrice > 0 ? (state.peakPrice / state.entryPrice - 1) : 0;
        let dynK = p.v7_base_mult;
        let tierLabel = "初始保护";
        if (peakRet >= p.v7_high_profit || bias >= 0.25) {
          if (vr >= p.v7_climax_vr && c < ind.bars[i].open) {
            dynK = p.v7_climax_mult;
            tierLabel = "高位放量收阴紧锁";
          } else {
            dynK = p.v7_high_mult;
            tierLabel = "高浮盈锁利";
          }
        } else if (peakRet >= p.v7_mid_profit) {
          dynK = p.v7_mid_mult;
          tierLabel = "趋势加速保护";
        }
        const candStop = Math.max(
          state.peakPrice - dynK * scale * v7AtrNow,
          ind.v7StDir[i] === 1 && Number.isFinite(ind.v7StLine[i]) ? ind.v7StLine[i] : 0
        );
        stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, candStop) : candStop;
        const hitTrail = c < stopPrice;
        if (buildChecks) {
          sellChecks.push(
            { label: `跌破动态锁利止损线[${tierLabel}] (${fmtPrice(stopPrice)})`, ok: hitTrail },
            { label: "主趋势转为向下", ok: chFlip },
            { label: "转入弱势下跌且动能转负", ok: bearBreak }
          );
        }
        if (hitTrail || chFlip || bearBreak) {
          sell = true;
          sellReason = hitTrail
            ? `稳步趋势触发${tierLabel}止损 (${fmtPrice(stopPrice)})`
            : (bearBreak ? "转入弱势下跌，稳步趋势离场" : "主趋势转弱，稳步趋势离场");
        }
      } else if (buildChecks) {
        sellChecks.push(
          { label: "主趋势转为向下", ok: chFlip },
          { label: "转入弱势下跌且动能转负", ok: bearBreak }
        );
      }
      if (!state.inPos && sell) buy = false;
      return { buy, sell, buyReason, sellReason, buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice, triggerCooldown: false };
    }

    // -------------------------------------------------------------------------
    // 策略 3：v6_adaptive（自适应V6 — 原有体系最强稳健防守策略）
    // -------------------------------------------------------------------------
    const kAtr = (Number.isFinite(ind.dnaKAtr[i]) ? ind.dnaKAtr[i] : p.atr_mult) * scale;
    if (!Number.isFinite(ma20) || !Number.isFinite(rsrs)) {
      let trigCd = false;
      if (state.inPos) {
        const newStop = state.peakPrice - kAtr * atr;
        stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, newStop) : newStop;
        const hitStop = c < stopPrice;
        const doubleTop = Number.isFinite(bias) && bias >= 0.25 && vr >= 1.8 && c < ind.bars[i].open;
        const trendBreak = Number.isFinite(ma20) && c < ma20 * 0.965;
        const dispStop = fmtPrice(Math.max(0, stopPrice));
        if (buildChecks) sellChecks.push({ label: `触发移动止损 (${dispStop})`, ok: hitStop });
        if (doubleTop) {
          sell = true;
          sellReason = hitStop ? `稳防守高位双顶止盈兼触及移动止损 (${dispStop})` : "稳防守高位双顶放量阴线止盈";
          trigCd = true;
        } else if (hitStop) {
          sell = true;
          sellReason = `触发移动止损 (${dispStop})`;
        } else if (trendBreak) {
          sell = true;
          sellReason = "跌破20日均线保护位";
        }
      }
      return { buy: false, sell, buyReason: "历史数据预热中", sellReason, buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice, triggerCooldown: trigCd };
    }
    const rsrsThr = Number.isFinite(ind.dnaRsrsThr[i]) ? ind.dnaRsrsThr[i] : p.v2_rsrs_strong;
    const trendUp = (!Number.isFinite(ma60) || ma20 >= ma60 * 0.978) && c >= ma20 * 0.985;
    const lltUp = Number.isFinite(llt) && Number.isFinite(lltPrev) && llt >= lltPrev * 0.999 && c >= llt * 0.985;
    const notChasing = bias < 0.16 && rsi < 78;
    const cooldownOk = !state.cooldownUntil || i >= state.cooldownUntil;

    const c1 = trendUp || lltUp;
    const c2 = rsrs >= Math.min(rsrsThr, p.v6_rsrs_strong) || (rsrs >= 0.35 && macd > 0 && er >= 0.28);
    const c3 = notChasing && reg !== "WEAK";
    const c4 = cooldownOk;
    if (buildChecks) {
      buyChecks.push(
        { label: "站稳 20 日均线与平滑趋势线", ok: c1 },
        { label: `买盘承接力达标 (${rsrs.toFixed(2)})`, ok: c2 },
        { label: `未过度追高 (偏离${(bias * 100).toFixed(1)}%)`, ok: c3 },
        { label: "高位防反复观察期已过", ok: c4 }
      );
    }
    if (c1 && c2 && c3 && c4) { buy = true; buyReason = "稳防守趋势共振买入"; }

    const doubleTop = state.inPos && bias >= 0.25 && vr >= 1.8 && c < ind.bars[i].open;
    const structBreak = c < ma20 * 0.965 && rsrs < -0.25;
    const hardRsrs = rsrs <= p.sell_threshold;
    if (buildChecks) {
      sellChecks.push(
        { label: "跌破趋势线且上涨动能转弱", ok: structBreak },
        { label: "买盘力量明显转弱", ok: hardRsrs },
        { label: "高位放量见顶预警", ok: doubleTop }
      );
    }
    if (doubleTop) {
      sell = true;
      sellReason = "稳防守高位双顶止盈";
      triggerCooldown = true;
    } else if (structBreak || hardRsrs) {
      sell = true;
      sellReason = hardRsrs ? "买盘明显走弱，建议离场" : "跌破趋势结构离场";
    }

    if (!state.inPos && sell) buy = false;

    if (state.inPos) {
      const newStop = state.peakPrice - kAtr * atr;
      stopPrice = Number.isFinite(stopPrice) ? Math.max(stopPrice, newStop) : newStop;
      const hitStop = c < stopPrice;
      if (buildChecks) sellChecks.push({ label: `触发移动止损 (${fmtPrice(stopPrice)})`, ok: hitStop });
      if (hitStop) {
        sell = true;
        sellReason = doubleTop
          ? `稳防守高位双顶止盈兼触及移动止损 (${fmtPrice(stopPrice)})`
          : `触发移动止损 (${fmtPrice(stopPrice)})`;
      }
    }

    return { buy, sell, buyReason, sellReason, buyChecks: buyChecks || [], sellChecks: sellChecks || [], stopPrice, triggerCooldown };
  }

  function sliceRangeIndices(bars, rangeKey, customStart, customEnd) {
    const n = bars.length;
    if (!n) return { startIdx: 0, endIdx: 0 };
    if (rangeKey === "custom" && (customStart || customEnd)) {
      const hasStart = customStart !== null && customStart !== undefined && String(customStart).trim() !== "";
      const hasEnd = customEnd !== null && customEnd !== undefined && String(customEnd).trim() !== "";
      const normStart = hasStart ? normDateStr(customStart) : "";
      const normEnd = hasEnd ? normDateStr(customEnd) : "";
      if ((hasStart && !normStart) || (hasEnd && !normEnd)) {
        return { startIdx: Math.max(0, n - 60), endIdx: n - 1, rangeWarning: "自定义日期格式无效，已自动展示近60个交易日" };
      }
      let cs = normStart || bars[0].date;
      let ce = normEnd || bars[n - 1].date;
      let swappedWarn = "";
      if (cs > ce) {
        const tmp = cs; cs = ce; ce = tmp;
        swappedWarn = `自定义起止日期倒置，已自动调整为 ${cs} ~ ${ce}`;
      }
      if (ce < bars[0].date || cs > bars[n - 1].date) {
        return { startIdx: Math.max(0, n - 60), endIdx: n - 1, rangeWarning: "自定义日期超出该标的数据范围，已自动展示近60个交易日" };
      }
      let s = -1, e = -1;
      for (let i = 0; i < n; i++) { if (bars[i].date >= cs) { s = i; break; } }
      for (let i = n - 1; i >= 0; i--) { if (bars[i].date <= ce) { e = i; break; } }
      if (s < 0 || e < 0 || s > e) {
        return { startIdx: Math.max(0, n - 60), endIdx: n - 1, rangeWarning: "自定义区间内无交易日，已自动展示近60个交易日" };
      }
      return {
        startIdx: s,
        endIdx: e,
        normStart: bars[s].date,
        normEnd: bars[e].date,
        rangeWarning: swappedWarn || undefined,
      };
    }
    if (rangeKey === "ytd") {
      const yr = bars[n - 1].date.slice(0, 4) + "-01-01";
      let s = 0;
      for (let i = 0; i < n; i++) { if (bars[i].date >= yr) { s = i; break; } }
      return { startIdx: s, endIdx: n - 1 };
    }
    if (rangeKey === "all") return { startIdx: 0, endIdx: n - 1 };
    const days = RANGE_DAYS[rangeKey] || 365;
    const endDate = new Date(bars[n - 1].date + "T00:00:00Z");
    const cutStr = new Date(endDate.getTime() - days * 86400 * 1000).toISOString().slice(0, 10);
    let s = 0;
    for (let i = 0; i < n; i++) { if (bars[i].date >= cutStr) { s = i; break; } }
    return { startIdx: s, endIdx: n - 1 };
  }

  function buildUnifiedPositionAdvice({ riskPct, regime, bias20Pct, aligned, conflictLevel, action }) {
    const riskBudgetPct = 3.0;
    const safeRisk = Number.isFinite(Number(riskPct)) ? Number(riskPct) : 2.0;
    const effRisk = Math.max(2.0, safeRisk);
    const basePct = 3.0 / (effRisk / 100);
    const regU = String(regime || "BOX").toUpperCase();
    const regimeCap = ({ TREND: 100, BOX: 65, WEAK: 30 })[regU] ?? 65;
    const bias20 = Number.isFinite(Number(bias20Pct)) ? Number(bias20Pct) : 0;
    const biasDisc = bias20 > 16 ? 0.7 : 1.0;
    const alignedNum = Number.isFinite(Number(aligned)) ? Number(aligned) : 0;
    const resMult = alignedNum >= 3 ? 1.15 : (conflictLevel === "high" ? 0.8 : 1.0);
    const plannedPct = Math.max(5, Math.min(regimeCap, Math.round((basePct * biasDisc * resMult) / 5) * 5));
    const suggestedPct = (action === "SELL" || action === "WAIT") ? 0 : plannedPct;
    const tier = suggestedPct === 0
      ? "空仓观望 (0%)"
      : (suggestedPct >= 60 ? `标准重仓 (${suggestedPct}%)` : (suggestedPct >= 35 ? `均衡仓位 (${suggestedPct}%)` : `轻仓试探 (${suggestedPct}%)`));
    const plainAdvice = action === "WAIT"
      ? `触发买点后建议 ${plannedPct}% 仓位（按 3% 风险预算 × 市场体制测算）`
      : `${tier}（按单笔 3% 风险预算 × 市场体制测算）`;
    return {
      risk_budget_pct: riskBudgetPct,
      stop_distance_pct: safeRisk,
      suggested_pct: suggestedPct,
      planned_pct: plannedPct,
      reference_buy_pct: plannedPct,
      tier,
      tier_label: tier,
      label: plainAdvice,
      plain_advice: plainAdvice,
    };
  }

  // [DO_NOT_DELETE] 统一回测分发入口：按策略模式路由至 s1_vol_tgt / d14a / v3_b 并输出 stop_line 动态止损曲线
  // [CONTRACT] 返回字段结构受 quant_golden_cases.json 与 ios_engine.js 双重契约锁定
  function runBacktest(ind, mode, rawParams, rangeKey, customStart, customEnd, opts) {
    mode = normalizeMode(mode);
    if (mode === "auto_best") mode = "s1_vol_tgt";
    const o = opts || {};
    const includeSeries = o.includeSeries !== false;
    const _optCap = (o.initialCapitalOverride !== undefined)
      ? o.initialCapitalOverride
      : (o.initialCapital !== undefined ? o.initialCapital : o.initial_capital);
    const _rawCapIn = (_optCap !== undefined) ? _optCap : (rawParams && typeof rawParams === "object" ? rawParams.initial_capital : undefined);
    if (_rawCapIn !== undefined && _rawCapIn !== null && _rawCapIn !== "") {
      const _rawCapChk = Number(_rawCapIn);
      if (!Number.isFinite(_rawCapChk) || _rawCapChk <= 0) {
        throw new RangeError("初始资金 initial_capital 必须大于 0");
      }
    }
    const p = normalizeParams(rawParams);
    const barsRaw = (ind && ind.bars) || [];
    const bars = (o && (o.hs300Bars || o.cybBars)) ? attachL1MarketFlags(barsRaw, o.hs300Bars, o.cybBars) : barsRaw;
    const effInd = (bars !== barsRaw) ? Object.assign({}, ind, { bars }) : ind;
    const n = bars.length;
    if (!n) {
      return {
        mode, mode_label: MODE_LABELS[mode] || mode,
        range: { key: rangeKey || "1y", label: RANGE_LABELS[rangeKey || "1y"] || "近1年", start: "", end: "", display_start: "", display_end: "" },
        metrics: { total_return_pct: 0, annual_return_pct: 0, benchmark_return_pct: 0, benchmark_max_drawdown_pct: 0, excess_return_pct: 0, max_drawdown_pct: 0, win_rate_pct: null, profit_factor: 0, payoff_ratio: 0, sharpe_ratio: null, sharpe: null, sortino_ratio: null, calmar_ratio: null, calmar: null, trade_count: 0, trades: 0, wins: 0, losses: 0, avg_win_pct: 0, avg_loss_pct: 0, avg_hold_days: 0, has_open_position: false, exposure_pct: 0, max_consecutive_losses: 0, initial_capital: p.initial_capital, final_equity: p.initial_capital, days: 0, regime_days: { TREND: 0, BOX: 0, WEAK: 0 }, regime_total_days: 0, regime_stats: {} },
        latest: { date: "", close: 0, price: 0, action: "WAIT", action_label: "暂无数据", label: "暂无数据", tone: "neutral", is_current: true, reasons: ["历史K线不足"], position: null, in_position: false, causal_score: 50, pre_levels: { close: 0, stop_ref: null, support_ma20: null, breakout_20: null, max_entry_price: null, plain_advice: "暂无足够数据" }, buy: { ok: false, reason: "", checks: [] }, sell: { ok: false, reason: "", checks: [] }, smart_v14: { state_code: "WAIT_FLAT", badge_label: "空仓观望", headline: "暂无足够历史K线", plain_reason: "历史K线数据不足，暂无法生成有效信号。", defense_line: "等待数据就绪", urgency: "normal" } },
        trades: [], equity: [], bars: [], radar_stop_series: null, radar_st_mult: null, radar_stop_price: null, radar_aligned: false, warnings: ["历史K线不足"], deferred_exits: 0, skipped_entries: 0,
      };
    }

    const _dispOpts = (_optCap !== undefined && o.initialCapitalOverride === undefined)
      ? Object.assign({}, o, { initialCapitalOverride: _optCap })
      : o;
    if (mode === "s1_vol_tgt" || mode === "s1_pure") return runBacktestS1(effInd, mode, p, rangeKey, customStart, customEnd, _dispOpts);
    if (mode === "v3_b") return runBacktestV3B(effInd, p, rangeKey, customStart, customEnd, _dispOpts);
    if (mode === "v3_a") return runBacktestV3A(effInd, p, rangeKey, customStart, customEnd, _dispOpts);
    const sliceInfo = (o.forceStartIdx !== undefined && o.forceEndIdx !== undefined)
      ? { startIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceStartIdx))), endIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceEndIdx))) }
      : sliceRangeIndices(bars, rangeKey || "1y", customStart, customEnd);
    const startIdx = Math.min(sliceInfo.startIdx, sliceInfo.endIdx);
    const endIdx = Math.max(sliceInfo.startIdx, sliceInfo.endIdx);
    const warnings = Array.isArray(ind.warnings) ? ind.warnings.slice() : [];
    if (sliceInfo.rangeWarning) warnings.push(sliceInfo.rangeWarning);

    const initCap = (_optCap !== undefined && Number.isFinite(Number(_optCap)) && Number(_optCap) > 0) ? Number(_optCap) : p.initial_capital;
    const maxGap = p.max_gap_pct / 100;

    let cash = initCap;
    const dailyCashFactor = (p.cash_yield_annual > 0) ? (1.0 + (p.cash_yield_annual / 100.0) / 252.0) : 1.0;
    let shares = 0;
    const state = {
      inPos: false, is20cm: is20cmCode(o.code || ind.code || ""), entryPrice: 0, origEntryPrice: 0, carryPrice: 0, isWarmupCarry: false,
      entryDate: "", entryIdx: -1, entryCost: 0,
      peakPrice: 0, stopPrice: null, cooldownUntil: 0, triggerCooldown: false, mktWeakDays: 0,
    };
    let pending = null;
    let skippedEntries = 0;
    let deferredExits = 0;
    const skippedEntryEvents = [];
    const deferredExitEvents = [];

    const trades = [];
    const equityCurve = includeSeries ? [] : null;
    const stopLineCurve = includeSeries ? [] : null;
    const dailySignalCurve = [];
    const dailyStopCurve = [];
    const dailyRets = [];
    let prevEq = initCap;

    let benchBase = 0;
    for (let bi = startIdx; bi <= endIdx; bi++) {
      const bc = Number(bars[bi] && bars[bi].close);
      if (Number.isFinite(bc) && bc > 0) { benchBase = bc; break; }
    }
    let lastValidBenchEq = initCap;
    let peakEq = initCap, maxDD = 0, benchPeak = initCap, benchMaxDD = 0;
    let holdDaysTotal = 0;
    const regimeDays = { TREND: 0, BOX: 0, WEAK: 0 };
    let lastEval = null;
    const useShadowDamp = (mode === "v6_adaptive" || mode === "v7_dk_pro");
    const shadowCoef = mode === "v7_dk_pro" ? p.v7_shadow_damp : 0.25;
    const stopMultScale = (Number.isFinite(Number(o.stopMultScale)) && Number(o.stopMultScale) > 0) ? Number(o.stopMultScale) : 1.0;
    const rawRadarMult = o.radar_st_mult !== undefined
      ? o.radar_st_mult
      : (rawParams && typeof rawParams === "object" && rawParams.radar_st_mult !== undefined ? rawParams.radar_st_mult : (ind.radarStMult ?? null));
    const radarStMult = normalizeRadarStMult(rawRadarMult);
    let radarAtr = null;
    let radarStDir = null;
    let radarStLine = null;
    if (radarStMult !== null) {
      if (ind.radarStLine && ind.radarStMult === radarStMult) {
        radarAtr = ind.radarAtr || ind.dkAtr;
        radarStDir = ind.radarStDir;
        radarStLine = ind.radarStLine;
      } else {
        radarAtr = (p.dk_atr_len === 14 && ind.dkAtr)
          ? ind.dkAtr
          : calcEwmAtrF64(ind.highs, ind.lows, ind.closes, ind.seenPosVol, ind.vols, 14, ind.opens);
        const rst = calcSuperTrendF64(ind.highs, ind.lows, ind.closes, radarAtr, radarStMult);
        radarStDir = rst.dir;
        radarStLine = rst.line;
      }
    }
    const radarAligned = radarStMult !== null && mode === "dk_swing" && !!radarStLine;
    const activeInd = radarAligned
      ? Object.assign({}, effInd, { dkAtr: radarAtr, dkStDir: radarStDir, dkStLine: radarStLine })
      : effInd;
    const activeParams = radarAligned
      ? Object.assign({}, p, { dk_atr_len: 14, dk_atr_mult: radarStMult })
      : p;

    // 市场与代码规则解析（兼容东财 secid 前缀如 1.688017 / 105.NVDA / 116.00700）
    let region = String(o.region || "").toUpperCase();
    const rawCode = String(o.code || "").trim();
    const emMatch = /^(\d{1,3})\.([A-Za-z0-9._-]+)$/.exec(rawCode);
    let cnExch = "";
    let codeStr = rawCode;
    if (emMatch) {
      const mkt = emMatch[1];
      codeStr = emMatch[2];
      if (mkt === "1") cnExch = "sh";
      else if (mkt === "0") cnExch = "sz";
      else if (mkt === "105" || mkt === "106" || mkt === "107") { if (!region) region = "US"; }
      else if (mkt === "116") { if (!region) region = "HK"; }
      else if (mkt === "100" || mkt === "124") { if (!region) region = "INDEX"; }
    } else {
      const hkPref = /^hk[._-]?(\d{1,5})$/i.exec(rawCode);
      const hkSuf = !hkPref ? /^(\d{1,5})\.hk$/i.exec(rawCode) : null;
      if (hkPref || hkSuf) {
        if (!region) region = "HK";
        codeStr = (hkPref ? hkPref[1] : hkSuf[1]).padStart(5, "0");
      } else {
        const prefixMatch = /^(sh|sz|bj)[._-]?(\d{6})$/i.exec(rawCode);
        const suffixMatch = !prefixMatch ? /^(\d{6})\.(sh|sz|bj)$/i.exec(rawCode) : null;
        cnExch = prefixMatch ? prefixMatch[1].toLowerCase() : (suffixMatch ? suffixMatch[2].toLowerCase() : "");
        codeStr = prefixMatch ? prefixMatch[2] : (suffixMatch ? suffixMatch[1] : rawCode);
      }
    }

    const nameStr = String(o.name || "").toUpperCase();
    const isIndex = !!(
      o.isIndex ||
      region === "INDEX" ||
      /^[\^.]/.test(rawCode) ||
      (cnExch === "sh" && /^(?:000|930)\d{3}$/.test(codeStr)) ||
      /^(?:399|899|980)\d{3}$/.test(codeStr) ||
      (!nameStr.includes("ETF") && !nameStr.includes("LOF") && (nameStr.includes("指数") || /指$/.test(nameStr)))
    );
    const assetTypeLow = String(o.assetType || o.asset_type || "stock").toLowerCase();
    const isCrypto = assetTypeLow === "crypto" || /^CRYPTO\./i.test(rawCode) || /-(?:USD|USDT|USDC)$/.test(codeStr.toUpperCase());
    const isUs = !isCrypto && (region === "US" || (/^[A-Za-z]/.test(codeStr) && region !== "HK" && region !== "CN"));
    const isHk = !isCrypto && (region === "HK" || (!isUs && /^\d{5}$/.test(codeStr)));
    const isUsOrHk = isUs || isHk || isCrypto;
    const hkPadded = isHk ? codeStr.replace(/\D/g, "").padStart(5, "0") : "";
    const isHkEtf = isHk && (["02800", "03033", "02828", "03067", "03188", "02822"].includes(hkPadded) || nameStr.includes("ETF"));
    const isCnFund = !isIndex && !isUsOrHk && (assetTypeLow === "fund" || assetTypeLow === "etf" || /^(?:51|52|53|56|58|15|50|16|180)/.test(codeStr) || nameStr.includes("ETF") || nameStr.includes("LOF") || nameStr.includes("REIT"));
    const effCostType = isIndex ? "index" : (isCrypto ? "crypto" : (isHk ? "hk" : (isUs ? "us" : assetTypeLow)));
    const buyFeeRate = v14CostRates(effCostType, p, "buy", rawCode, o.name);
    const sellFeeRate = v14CostRates(effCostType, p, "sell", rawCode, o.name);

    const ETF_20_SET = new Set([
      "159915", "159949", "159952", "159967", "159977", "159607",
      "159681", "159781", "159782", "159783", "159786", "159787",
      "159788", "159789", "159790", "159792",
    ]);
    let rawLimit = null;
    let limitPct = null;
    const _rawLimOpt = o.limitPct !== undefined ? o.limitPct : o.limit_pct;
    if (_rawLimOpt !== undefined) {
      rawLimit = (_rawLimOpt !== null && Number.isFinite(Number(_rawLimOpt)) && Number(_rawLimOpt) > 0) ? Number(_rawLimOpt) : null;
      limitPct = rawLimit;
    } else if (isIndex || isUsOrHk) {
      limitPct = null;
      rawLimit = null;
    } else {
      if (
        /^(?:688|689|300|301|302|588|589|11|12)/.test(codeStr) ||
        ETF_20_SET.has(codeStr) ||
        (isCnFund && (nameStr.includes("科创") || nameStr.includes("创业") || nameStr.includes("双创")))
      ) { rawLimit = 0.20; limitPct = 0.20; }
      else if (cnExch === "bj" || /^(?:8|4|920)/.test(codeStr)) { rawLimit = 0.30; limitPct = 0.30; }
      else if (!isCnFund && /^(?:S\*ST|\*ST|SST|ST(?=[^A-Z]|$))/.test(nameStr)) { rawLimit = 0.05; limitPct = 0.05; }
      else { rawLimit = 0.10; limitPct = 0.10; }
    }
    const hasCustomLot = o.lotSize !== undefined && Number.isFinite(Number(o.lotSize)) && Number(o.lotSize) > 0;
    const isCnBond = !isIndex && !isUsOrHk && (String(o.assetType || o.asset_type || "stock").toLowerCase() === "bond" || /^(11|12)\d{4}$/.test(codeStr));
    const isStarBoard = !hasCustomLot && !isIndex && !isUsOrHk && !isCnBond && /^(688|689)/.test(codeStr);
    const isBjBoard = !hasCustomLot && !isIndex && !isUsOrHk && !isCnBond && (cnExch === "bj" || /^(8|4|920)/.test(codeStr));
    const lotSize = hasCustomLot
      ? (Number(o.lotSize) < 1 ? Number(o.lotSize) : Math.round(Number(o.lotSize)))
      : (isCrypto ? 1e-4 : (isCnBond ? 10 : ((isIndex || isUs || isStarBoard || isBjBoard) ? 1 : (isHk ? getHkLotSize(codeStr) : 100))));
    const minBuyShares = isCrypto ? 1e-4 : (isCnBond ? 10 : (isStarBoard ? 200 : (isBjBoard ? 100 : lotSize)));
    let insufficientLotWarned = false;

    const tickScale = (isCnFund || isCnBond) ? 1000 : 100;
    const roundTick = (x) => Math.round(x * tickScale + 1e-9) / tickScale;
    const limitEps = 1e-4;
    const closedTradeStats = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const b = bars[i];
      const prevClose = i > 0 ? bars[i - 1].close : b.open;
      const isSuspended = !isIndex && !!(ind.seenPosVol && ind.seenPosVol[i]) && b.volume <= 0 && b.open === b.high && b.high === b.low && b.low === b.close;
      let isLimitUp = false;
      let isLimitDown = false;
      const limTol = prevClose > 0 ? Math.min(limitEps, prevClose * 1e-4) : limitEps;
      if (rawLimit !== null && prevClose > 0) {
        const limUp = roundTick(prevClose * (1 + rawLimit));
        const limDn = roundTick(prevClose * (1 - rawLimit));
        if (limUp <= prevClose + 1e-9) {
          isLimitUp = (b.open / prevClose - 1) >= (rawLimit - 1e-4);
        } else {
          isLimitUp = b.open >= (limUp - limTol);
        }
        if (limDn >= prevClose - 1e-9) {
          isLimitDown = (b.open / prevClose - 1) <= (-rawLimit + 1e-4);
        } else {
          isLimitDown = b.open <= (limDn + limTol);
        }
      }

      let deferredThisBar = false;
      if (i > startIdx && dailyCashFactor !== 1.0 && cash > 0) { cash *= dailyCashFactor; }
      // Step 1: 次日开盘 T+1 撮合
      if (pending) {
        if (pending.side === "BUY" && !state.inPos) {
          const gapRatio = pending.sigClose > 0 ? (b.open - pending.sigClose) / pending.sigClose : 0;
          if (isSuspended || isLimitUp || gapRatio > maxGap) {
            if (i >= startIdx) {
              const _skipRsn = isSuspended ? "停牌无法买入" : (isLimitUp ? "涨停一字封死无法买入" : "开盘高开超阈值暂不追高");
              skippedEntries++; skippedEntryEvents.push({ date: b.date, reason: _skipRsn });
            }
            pending = null;
          } else {
            const buyPx = b.open;
            let entryAllowed = true;
            if (i >= startIdx) {
              const unitCost = buyPx * (1 + buyFeeRate);
              let buyShares = 0;
              if (unitCost > 0) {
                if (isStarBoard) {
                  const rawSh = Math.floor((cash + 1e-9) / unitCost);
                  buyShares = rawSh >= 200 ? rawSh : 0;
                  while (buyShares >= 200 && buyShares * unitCost > cash + 1e-9) buyShares -= 1;
                  if (buyShares < 200) buyShares = 0;
                } else if (isBjBoard) {
                  const rawSh = Math.floor((cash + 1e-9) / unitCost);
                  buyShares = rawSh >= 100 ? rawSh : 0;
                  while (buyShares >= 100 && buyShares * unitCost > cash + 1e-9) buyShares -= 1;
                  if (buyShares < 100) buyShares = 0;
                } else {
                  buyShares = Math.floor((cash + 1e-9) / (unitCost * lotSize)) * lotSize;
                  if (lotSize < 1) buyShares = Math.round(buyShares * 1e4) / 1e4;
                  while (buyShares >= lotSize && buyShares * unitCost > cash + 1e-9) {
                    buyShares = lotSize < 1 ? Math.round((buyShares - lotSize) * 1e4) / 1e4 : (buyShares - lotSize);
                  }
                }
              }
              if (buyShares > 0) {
                const spent = buyShares * unitCost;
                shares = buyShares;
                state.entryCost = spent;
                state.entryBuyFee = buyShares * buyPx * buyFeeRate;
                cash = Math.max(0, cash - spent);
              } else {
                shares = 0;
                state.entryCost = 0;
                entryAllowed = false;
                skippedEntries++; skippedEntryEvents.push({ date: b.date, reason: "资金不足一手未买入" });
                if (!insufficientLotWarned) {
                  insufficientLotWarned = true;
                  warnings.push(`资金不足最低买入手数（${b.date} 需约 ${r2(minBuyShares * unitCost)} 元购买 ${minBuyShares} 股，当前可用 ${r2(cash)} 元），已跳过建仓`);
                }
              }
            }
            if (entryAllowed) {
              state.inPos = true;
              state.halved = false;
              state.entryPrice = buyPx;
              state.origEntryPrice = buyPx;
              state.carryPrice = 0;
              state.isWarmupCarry = false;
              state.entryDate = b.date;
              state.entryIdx = i;
              state.mktWeakDays = 0;
              state.peakPrice = Math.max(buyPx, useShadowDamp ? (b.close + shadowCoef * Math.max(0, b.high - b.close)) : b.high);
              if (mode === "d14a") {
                const prevAtr = i > 0 ? ind.atr14[i - 1] : NaN;
                const atrSafe = (Number.isFinite(prevAtr) && prevAtr > 0) ? Math.max(prevAtr, buyPx * 0.005) : buyPx * 0.025;
                const d14EntryMult = Number.isFinite(p.d14a_atr_mult) ? p.d14a_atr_mult : 2.4;
                const d14AtrScale = (Number.isFinite(p.atr_mult) && p.atr_mult > 0) ? (p.atr_mult / 2.2) : 1.0;
                state.stopPrice = Math.max(buyPx * 0.93, buyPx - d14EntryMult * d14AtrScale * stopMultScale * atrSafe);
              } else if (mode === "dk_swing") {
                const prevDkLine = i > 0 ? activeInd.dkStLine[i - 1] : NaN;
                const prevDkAtr = i > 0 ? activeInd.dkAtr[i - 1] : NaN;
                const dkAtrSafe = (Number.isFinite(prevDkAtr) && prevDkAtr > 0)
                  ? Math.max(prevDkAtr, buyPx * 0.005)
                  : buyPx * 0.025;
                const fallbackStop = Math.max(buyPx < 0.05 ? Math.max(1e-12, buyPx * 1e-4) : 0.01, Math.min(buyPx * 0.98, buyPx - activeParams.dk_atr_mult * stopMultScale * dkAtrSafe));
                state.stopPrice = (Number.isFinite(prevDkLine) && prevDkLine > 0 && prevDkLine < buyPx)
                  ? Math.max(buyPx * 0.93, prevDkLine)
                  : Math.max(buyPx * 0.93, fallbackStop);
              } else if (mode === "v7_dk_pro") {
                const prevV7Atr = i > 0 ? ind.v7Atr[i - 1] : NaN;
                const atrSafe = (Number.isFinite(prevV7Atr) && prevV7Atr > 0) ? Math.max(prevV7Atr, buyPx * 0.005) : buyPx * 0.025;
                state.stopPrice = Math.max(0, buyPx - p.v7_base_mult * stopMultScale * atrSafe);
              } else {
                const prevAtrVal = i > 0 ? ind.atr14[i - 1] : NaN;
                const prevDnaKVal = i > 0 ? ind.dnaKAtr[i - 1] : NaN;
                const atr = (Number.isFinite(prevAtrVal) && prevAtrVal > 0) ? Math.max(prevAtrVal, buyPx * 0.005) : buyPx * 0.025;
                const entryKAtr = (Number.isFinite(prevDnaKVal) ? prevDnaKVal : p.atr_mult) * stopMultScale;
                state.stopPrice = Math.max(0, buyPx - entryKAtr * atr);
              }
            }
            pending = null;
          }
        } else if (pending.side === "SELL" && state.inPos) {
          if (isSuspended || isLimitDown) {
            if (i >= startIdx) {
              const _defRsn = isSuspended ? "停牌暂无法卖出" : "跌停封死暂无法卖出";
              deferredExits++; deferredExitEvents.push({ date: b.date, reason: _defRsn }); deferredThisBar = true;
            }
            pending.deferred = true;
            pending.deferReason = isSuspended ? "停牌顺延" : "跌停封板顺延";
          } else {
            const sellPx = b.open;
            if (i >= startIdx && shares > 0) {
              const net = shares * sellPx * (1 - sellFeeRate);
              const pnl = net - state.entryCost;
              const retPct = state.entryCost > 0 ? (pnl / state.entryCost) * 100 : 0;
              const hDays = Math.max(1, i - Math.max(startIdx, state.entryIdx));
              closedTradeStats.push({ entryDate: state.entryDate, rawPnl: pnl, costBasis: state.entryCost, rawRetPct: retPct, holdDays: hDays, partial: false });
              trades.push({
                seq: trades.length + 1,
                entry_date: state.entryDate,
                entry_price: rPrice(state.isWarmupCarry ? state.carryPrice : state.entryPrice),
                orig_entry_price: rPrice(state.origEntryPrice || state.entryPrice),
                carry_price: state.isWarmupCarry ? rPrice(state.carryPrice) : null,
                is_warmup_carry: !!state.isWarmupCarry,
                exit_date: b.date,
                exit_price: rPrice(sellPx),
                shares: lotSize < 1 ? Math.round(shares * 1e4) / 1e4 : Math.round(shares),
                cost_basis: r2(state.entryCost),
                proceeds: r2(net),
                fee: r2((state.entryBuyFee || 0) + shares * sellPx * sellFeeRate),
                hold_days: hDays,
                net_return_pct: r2(retPct),
                pnl: r2(pnl),
                exit_reason: pending.reason,
                forced: false,
                entry_plot_index: state.entryIdx >= startIdx ? (state.entryIdx - startIdx) : 0,
                exit_plot_index: i - startIdx,
                entry_mode: mode,
              });
              cash += net;
              shares = 0;
            }
            state.inPos = false;
            state.halved = false;
            state.isWarmupCarry = false;
            state.carryPrice = 0;
            state.stopPrice = null;
            if (pending.triggerCooldown) {
              state.cooldownUntil = i + p.v6_double_top_cooldown;
            }
            pending = null;
          }
        } else if (pending.side === "SELL_HALF" && state.inPos) {
          if (isSuspended || isLimitDown) {
            if (i >= startIdx) {
              const _defRsn = isSuspended ? "停牌暂无法卖出" : "跌停封死暂无法卖出";
              deferredExits++; deferredExitEvents.push({ date: b.date, reason: _defRsn }); deferredThisBar = true;
            }
            pending.deferred = true;
            pending.deferReason = isSuspended ? "停牌顺延" : "跌停封板顺延";
          } else {
            const sellPx = b.open;
            if (i >= startIdx && shares > 0) {
              const pFrac = is20cmCode(o.code || ind.code || "") ? (1 / 3) : 0.5;
              let halfSh = 0;
              if (isStarBoard) {
                if (shares >= 400) {
                  const candStar = Math.max(200, Math.floor(shares * pFrac));
                  halfSh = (shares - candStar) >= 200 ? candStar : 0;
                }
              } else if (isBjBoard) {
                if (shares >= 200) {
                  const candBj = Math.max(100, Math.floor(shares * pFrac));
                  halfSh = (shares - candBj) >= 100 ? candBj : 0;
                }
              } else {
                halfSh = Math.floor((shares * pFrac) / lotSize) * lotSize;
                if (lotSize < 1) halfSh = Math.round(halfSh * 1e4) / 1e4;
              }
              if (halfSh > 0 && (shares - halfSh) > 0) {
                const halfRatio = halfSh / shares;
                const halfCost = state.entryCost * halfRatio;
                const halfBuyFee = (state.entryBuyFee || 0) * halfRatio;
                const halfSellFee = halfSh * sellPx * sellFeeRate;
                const halfNet = halfSh * sellPx * (1 - sellFeeRate);
                const halfPnl = halfNet - halfCost;
                const halfRetPct = halfCost > 0 ? (halfPnl / halfCost) * 100 : 0;
                const hDays = Math.max(1, i - Math.max(startIdx, state.entryIdx));
                closedTradeStats.push({ entryDate: state.entryDate, rawPnl: halfPnl, costBasis: halfCost, rawRetPct: halfRetPct, holdDays: hDays, partial: true });
                trades.push({
                  seq: trades.length + 1,
                  entry_date: state.entryDate,
                  entry_price: rPrice(state.isWarmupCarry ? state.carryPrice : state.entryPrice),
                  orig_entry_price: rPrice(state.origEntryPrice || state.entryPrice),
                  carry_price: state.isWarmupCarry ? rPrice(state.carryPrice) : null,
                  is_warmup_carry: !!state.isWarmupCarry,
                  exit_date: b.date,
                  exit_price: rPrice(sellPx),
                  shares: lotSize < 1 ? Math.round(halfSh * 1e4) / 1e4 : Math.round(halfSh),
                  cost_basis: r2(halfCost),
                  proceeds: r2(halfNet),
                  fee: r2(halfBuyFee + halfSellFee),
                  hold_days: hDays,
                  net_return_pct: r2(halfRetPct),
                  pnl: r2(halfPnl),
                  exit_reason: pending.reason,
                  forced: false,
                  partial: true,
                  entry_plot_index: state.entryIdx >= startIdx ? (state.entryIdx - startIdx) : 0,
                  exit_plot_index: i - startIdx,
                  entry_mode: mode,
                });
                cash += halfNet;
                shares = lotSize < 1 ? (Math.round((shares - halfSh) * 1e4) / 1e4) : (shares - halfSh);
                state.entryCost -= halfCost;
                state.entryBuyFee = (state.entryBuyFee || 0) - halfBuyFee;
                state.halved = true;
              }
            }
            pending = null;
          }
        } else {
          pending = null;
        }
      }

      // Warmup 持仓承接（严格按整手规则计算股数与剩余现金，显式区分 orig_entry_price 与 carry_price）
      if (i === startIdx && state.inPos && shares === 0 && state.entryIdx < startIdx) {
        const carryPx = prevClose > 0 ? prevClose : b.open;
        if (carryPx > 0 && cash > 0) {
          let carryShares = 0;
          if (isStarBoard) {
            const rawSh = Math.floor((cash + 1e-9) / carryPx);
            carryShares = rawSh >= 200 ? rawSh : 0;
          } else if (isBjBoard) {
            const rawSh = Math.floor((cash + 1e-9) / carryPx);
            carryShares = rawSh >= 100 ? rawSh : 0;
          } else {
            carryShares = Math.floor((cash + 1e-9) / (carryPx * lotSize)) * lotSize;
          }
          if (carryShares > 0) {
            const carryCost = carryShares * carryPx;
            shares = carryShares;
            state.entryCost = carryCost;
            state.origEntryPrice = state.entryPrice;
            state.carryPrice = carryPx;
            state.isWarmupCarry = true;
            cash = Math.max(0, cash - carryCost);
          } else {
            state.inPos = false;
            state.stopPrice = null;
            state.isWarmupCarry = false;
            state.carryPrice = 0;
            if (pending && pending.side === "SELL") {
              if (deferredThisBar && deferredExits > 0) { deferredExits--; if (deferredExitEvents.length) deferredExitEvents.pop(); }
              pending = null;
            }
            if (!insufficientLotWarned) {
              insufficientLotWarned = true;
              warnings.push(`区间起始承接持仓资金不足最低手数（需约 ${r2(minBuyShares * carryPx)} 元购买 ${minBuyShares} 股），已按空仓起跑`);
            }
          }
        }
      }

      // Step 2: 更新上影线阻尼峰值
      if (state.inPos) {
        const effHigh = useShadowDamp ? (b.close + shadowCoef * Math.max(0, b.high - b.close)) : b.high;
        if (effHigh > state.peakPrice) state.peakPrice = effHigh;
      }

      // Step 3: 收盘信号评估
      const ev = evaluateEntryExit(activeInd, i, mode, activeParams, state, i === endIdx, stopMultScale);
      if (state.inPos && Number.isFinite(ev.stopPrice)) state.stopPrice = ev.stopPrice;
      lastEval = ev;

      if (pending && pending.side === "SELL_HALF" && state.inPos && !isSuspended && ev.sell) {
        pending = {
          side: "SELL", reason: ev.sellReason, sigClose: b.close,
          triggerCooldown: !!ev.triggerCooldown, deferred: !!pending.deferred,
          deferReason: pending.deferReason || "跌停封板顺延",
        };
      }
      if (!pending) {
        if (!state.inPos && !isSuspended && ev.buy) {
          pending = { side: "BUY", reason: ev.buyReason, sigClose: b.close, triggerCooldown: false };
        } else if (state.inPos && !isSuspended && ev.sell) {
          pending = { side: "SELL", reason: ev.sellReason, sigClose: b.close, triggerCooldown: !!ev.triggerCooldown };
        } else if (state.inPos && !isSuspended && ev.sellHalf) {
          pending = { side: "SELL_HALF", reason: ev.sellHalfReason || "R8分批锁利", sigClose: b.close, triggerCooldown: false };
        }
      }

      if (i < startIdx) continue;

      const _dSigSide = (pending && pending.side) ? String(pending.side).toUpperCase() : "";
      dailySignalCurve.push(_dSigSide === "BUY" ? 1 : (_dSigSide === "SELL" ? 0 : (state.inPos ? 1 : 0)));
      const _dStopV = (Number.isFinite(state.stopPrice) && state.stopPrice > 0)
        ? state.stopPrice
        : ((lastEval && Number.isFinite(lastEval.stopPrice) && lastEval.stopPrice > 0) ? lastEval.stopPrice : null);
      dailyStopCurve.push(_dStopV);

      if (state.inPos && shares > 0) holdDaysTotal++;
      const reg = ind.regime[i] || "BOX";
      regimeDays[reg] = (regimeDays[reg] || 0) + 1;

      const eq = cash + ((state.inPos && shares > 0) ? (shares * b.close * (1 - sellFeeRate)) : 0);
      const benchEq = (benchBase > 0 && Number.isFinite(b.close) && b.close > 0) ? (initCap * (b.close / benchBase)) : lastValidBenchEq;
      if (Number.isFinite(benchEq) && benchEq > 0) lastValidBenchEq = benchEq;
      if (eq > peakEq) peakEq = eq;
      if (benchEq > benchPeak) benchPeak = benchEq;
      const dd = peakEq > 0 ? ((eq - peakEq) / peakEq) * 100 : 0;
      const bdd = benchPeak > 0 ? ((benchEq - benchPeak) / benchPeak) * 100 : 0;
      if (dd < maxDD) maxDD = dd;
      if (bdd < benchMaxDD) benchMaxDD = bdd;
      if (i > startIdx && prevEq > 0) dailyRets.push((eq - prevEq) / prevEq);
      prevEq = eq;

      if (includeSeries) {
        const stratNav = initCap > 0 && Number.isFinite(eq) ? Math.round((eq / initCap) * 1e6) / 1e6 : 1;
        const benchNav = initCap > 0 && Number.isFinite(benchEq) ? Math.round((benchEq / initCap) * 1e6) / 1e6 : 1;
        stopLineCurve.push((state.inPos && shares > 0 && Number.isFinite(state.stopPrice) && state.stopPrice > 0) ? r4(state.stopPrice) : null);
        equityCurve.push({
          date: b.date,
          strategy: safeNum(stratNav, 1),
          benchmark: safeNum(benchNav, 1),
          equity: r2(eq),
          drawdown_pct: r2(dd),
        });
      }
    }

    const lastBar = bars[endIdx];
    const lastClose = lastBar ? lastBar.close : 0;
    const closedTrades = trades.slice();
    if (Boolean(o.closeAtEnd || o.close_at_end) && state.inPos && shares > 0 && lastBar) {
      const m2m = shares * lastClose * (1 - sellFeeRate);
      const pnl = m2m - state.entryCost;
      const retPct = state.entryCost > 0 ? (pnl / state.entryCost) * 100 : 0;
      trades.push({
        seq: trades.length + 1,
        entry_date: state.entryDate,
        entry_price: rPrice(state.isWarmupCarry ? state.carryPrice : state.entryPrice),
        orig_entry_price: rPrice(state.origEntryPrice || state.entryPrice),
        carry_price: state.isWarmupCarry ? rPrice(state.carryPrice) : null,
        is_warmup_carry: !!state.isWarmupCarry,
        exit_date: lastBar.date,
        exit_price: rPrice(lastClose),
        shares: lotSize < 1 ? (Math.round(shares * 1e4) / 1e4) : Math.round(shares),
        cost_basis: r2(state.entryCost),
        proceeds: r2(m2m),
        fee: r2((state.entryBuyFee || 0) + shares * lastClose * sellFeeRate),
        hold_days: Math.max(1, endIdx - Math.max(startIdx, state.entryIdx) + 1),
        net_return_pct: r2(retPct),
        pnl: r2(pnl),
        exit_reason: "区间结束估值平仓",
        forced: true,
        entry_plot_index: state.entryIdx >= startIdx ? (state.entryIdx - startIdx) : 0,
        exit_plot_index: endIdx - startIdx,
        entry_mode: mode,
      });
      cash += m2m;
      shares = 0;
      state.inPos = false;
      state.stopPrice = null;
      state.halved = false;
      state.peakPrice = 0;
      state.mktWeakDays = 0;
      pending = null;
    } else if (Boolean(o.closeAtEnd || o.close_at_end)) {
      pending = null;
    }

    if (includeSeries && equityCurve && equityCurve.length && equityCurve[0].benchmark > 0 && Math.abs(equityCurve[0].benchmark - 1.0) > 1e-6) {
      const _b0Main = equityCurve[0].benchmark;
      for (const pt of equityCurve) {
        pt.benchmark = safeNum(Math.round((pt.benchmark / _b0Main) * 1e6) / 1e6, 1);
      }
    }
    const finalEq = cash + ((state.inPos && shares > 0) ? (shares * lastClose * (1 - sellFeeRate)) : 0);
    const totalRetPct = ((finalEq / initCap) - 1) * 100;
    let benchEndClose = (Number.isFinite(lastClose) && lastClose > 0) ? lastClose : 0;
    if (benchEndClose <= 0) {
      for (let bi = endIdx; bi >= startIdx; bi--) {
        const bc = Number(bars[bi] && bars[bi].close);
        if (Number.isFinite(bc) && bc > 0) { benchEndClose = bc; break; }
      }
    }
    const benchRetPct = (benchBase > 0 && benchEndClose > 0) ? ((benchEndClose / benchBase) - 1) * 100 : 0;
    const days = Math.max(1, endIdx - startIdx + 1);
    const years = Math.max(days / 252, 0.12);
    const rawAnn = days >= 30 ? (Math.pow(Math.max(0.01, finalEq / initCap), 1 / years) - 1) * 100 : null;
    const annRetPct = rawAnn !== null ? Math.max(-99.9, Math.min(500, rawAnn)) : null;

    // v18.4.11 (DOCX 7.1/7.2): Group partial take-profit + final exit by entryDate into one round-trip cycle
    const cycMap = new Map();
    closedTradeStats.forEach((t, ti) => {
      const ck = String(t.entryDate || `_leg_${ti}`);
      let cObj = cycMap.get(ck);
      if (!cObj) { cObj = { rawPnl: 0, costBasis: 0, rets: [], holdDays: 0 }; cycMap.set(ck, cObj); }
      cObj.rawPnl += t.rawPnl;
      cObj.costBasis += Number(t.costBasis || 0);
      cObj.rets.push(t.rawRetPct);
      cObj.holdDays = Math.max(cObj.holdDays, t.holdDays || 0);
    });
    const cycleStats = Array.from(cycMap.values()).map((cObj) => ({
      rawPnl: cObj.rawPnl,
      rawRetPct: cObj.costBasis > 1e-6
        ? (cObj.rawPnl / cObj.costBasis) * 100
        : (cObj.rets.reduce((a, b) => a + b, 0) / Math.max(1, cObj.rets.length)),
      holdDays: cObj.holdDays,
    }));
    const wins = cycleStats.filter((t) => t.rawPnl > 0);
    const losses = cycleStats.filter((t) => t.rawPnl < 0);
    const winRate = cycleStats.length ? (wins.length / cycleStats.length) * 100 : 0;
    const grossWin = wins.reduce((s, t) => s + t.rawPnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.rawPnl, 0));
    const profitFactor = cycleStats.length ? (grossLoss > 1e-6 ? Math.min(99, grossWin / grossLoss) : (grossWin > 0 ? 99 : 0)) : null;
    const avgWinPct = wins.length ? wins.reduce((s, t) => s + t.rawRetPct, 0) / wins.length : 0;
    const avgLossPct = losses.length
      ? (losses.reduce((s, t) => s + t.rawRetPct, 0) / losses.length)
      : 0;
    const absAvgLoss = Math.abs(avgLossPct);
    const payoffRatio = cycleStats.length
      ? (absAvgLoss > 1e-9 ? Math.min(99, avgWinPct / absAvgLoss) : (avgWinPct > 0 ? 99 : 0))
      : 0;
    const avgHoldDays = cycleStats.length ? cycleStats.reduce((s, t) => s + t.holdDays, 0) / cycleStats.length : 0;
    let maxConsecLoss = 0, curLoss = 0;
    for (const t of cycleStats) {
      if (t.rawPnl < 0) { curLoss++; if (curLoss > maxConsecLoss) maxConsecLoss = curLoss; }
      else curLoss = 0;
    }

    const rfDaily = 0.02 / 252;
    const meanR = dailyRets.length ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0;
    const stdR = dailyRets.length > 1 ? Math.sqrt(dailyRets.reduce((a, b) => a + (b - meanR) ** 2, 0) / (dailyRets.length - 1)) : 0;
    const downSq = dailyRets.reduce((acc, r) => acc + (r < 0 ? r * r : 0), 0);
    const downStd = dailyRets.length > 1 ? Math.sqrt(downSq / dailyRets.length) : 0;
    const rawSharpe = stdR > 1e-8
      ? ((meanR - rfDaily) / stdR) * Math.sqrt(252)
      : (holdDaysTotal > 0 && dailyRets.length > 0 && meanR > rfDaily ? 10 : (holdDaysTotal > 0 && dailyRets.length > 0 && meanR < -1e-6 ? -10 : 0));
    const rawSortino = holdDaysTotal === 0
      ? 0
      : (downStd > 1e-10
        ? ((meanR - rfDaily) / downStd) * Math.sqrt(252)
        : (dailyRets.length > 0 && meanR > rfDaily ? 15 : (dailyRets.length > 0 && meanR < -1e-6 ? -15 : 0)));
    const hasEnoughObs = dailyRets.length >= 20;
    const sharpe = hasEnoughObs ? r2(Math.max(-10, Math.min(10, rawSharpe))) : null;
    const sortino = hasEnoughObs ? r2(Math.max(-15, Math.min(15, rawSortino))) : null;
    const calmar = (days >= 30 && annRetPct !== null) ? r2(Math.max(-20, Math.min(20, annRetPct / Math.max(1.0, Math.abs(maxDD))))) : null;

    // Port Windows institutional DSR & drawdown recovery metrics 1:1
    const _modeTrialsMap = { d14a: 10, v3_b: 8, dk_swing: 8, v3_a: 12, auto_best: 12 };
    const dsrTrials = _modeTrialsMap[mode] || 12;
    let dsrProb = null;
    if (dailyRets.length >= 20 && holdDaysTotal > 0) {
      const meanEx = meanR - rfDaily;
      if (stdR > 1e-8) {
        const srDaily = meanEx / stdR;
        const _normPpf = (pRaw) => {
          const pp = Math.min(1 - 1e-12, Math.max(1e-12, pRaw));
          const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
          const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
          const c = [-7.784894002430293e-3, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
          const d = [7.784695709041462e-3, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
          const pl = 0.02425, ph = 1 - pl;
          if (pp < pl) { const q = Math.sqrt(-2 * Math.log(pp)); return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1); }
          if (pp <= ph) { const q = pp - 0.5, r = q * q; return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1); }
          const q = Math.sqrt(-2 * Math.log(1 - pp)); return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);
        };
        const _normCdf = (x) => {
          const z = x / Math.SQRT2, sg = z < 0 ? -1 : 1, ax = Math.abs(z), t = 1 / (1 + 0.3275911 * ax);
          const erf = sg * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax));
          return 0.5 * (1 + erf);
        };
        const euler = 0.5772156649;
        const sr0Annual = dsrTrials > 1 ? 0.5 * ((1 - euler) * _normPpf(1 - 1 / dsrTrials) + euler * _normPpf(1 - 1 / (dsrTrials * Math.E))) : 0;
        const sr0Daily = sr0Annual / Math.sqrt(252);
        let m3 = 0, m4 = 0;
        for (const r of dailyRets) { const df = r - meanR; m3 += df * df * df; m4 += df * df * df * df; }
        const skew = (m3 / dailyRets.length) / (stdR * stdR * stdR);
        const kurt = Math.min(20, Math.max(1, (m4 / dailyRets.length) / (stdR * stdR * stdR * stdR)));
        const denomSq = Math.max(1e-6, 1 - skew * srDaily + ((kurt - 1) / 4) * srDaily * srDaily);
        const zDsr = ((srDaily - sr0Daily) * Math.sqrt(Math.max(dailyRets.length - 1, 1))) / Math.sqrt(denomSq);
        dsrProb = Math.round(_normCdf(Math.max(-8, Math.min(8, zDsr))) * 1000) / 10;
      } else if (meanEx > 1e-10) dsrProb = 99.9;
      else if (meanEx < -1e-10) dsrProb = 0.1;
    }
    const overfitRiskLabel = dsrProb === null
      ? "历史样本偏少"
      : (dsrProb >= 75 ? "规律较稳定（可重点参考）" : (dsrProb >= 50 ? "中等可靠（建议结合近期实盘观察）" : "偶然性偏大（谨慎参考）"));
    let _recPeak = null, _curUnder = 0, maxDdRecDays = 0, maxDdRecovered = true;
    const _eqArr = Array.isArray(equityCurve) ? equityCurve : [];
    for (let _ei = 0; _ei < _eqArr.length; _ei++) {
      const _ev = Number(_eqArr[_ei].equity);
      if (!Number.isFinite(_ev)) continue;
      if (_recPeak === null || _ev >= _recPeak - 1e-12) {
        _recPeak = _ev;
        if (_curUnder > maxDdRecDays) maxDdRecDays = _curUnder;
        _curUnder = 0;
      } else { _curUnder++; }
    }
    if (_curUnder > 0 && _curUnder >= maxDdRecDays) { maxDdRecDays = _curUnder; maxDdRecovered = false; }
    const isCurrentlyRecovered = (_curUnder === 0);

    const effBasisPx = state.isWarmupCarry ? state.carryPrice : state.entryPrice;
    const effBuyMult = state.isWarmupCarry ? 1 : (1 + buyFeeRate);
    const unrealPct = (state.inPos && effBasisPx > 0)
      ? ((lastClose / effBasisPx) * ((1 - sellFeeRate) / effBuyMult) - 1) * 100
      : 0;
    const lastRsrs = Number.isFinite(ind.rsrsRight[endIdx]) ? ind.rsrsRight[endIdx] : 0;
    const lastEr = Number.isFinite(ind.er20[endIdx]) ? ind.er20[endIdx] : 0;
    const lastRsi = Number.isFinite(ind.rsi14[endIdx]) ? ind.rsi14[endIdx] : 50;
    const lastBias = Number.isFinite(ind.bias20[endIdx]) ? ind.bias20[endIdx] : 0;
    const lastPz20 = Number.isFinite(ind.priceZ20[endIdx]) ? ind.priceZ20[endIdx] : 0;

    const lastIsSuspended = !isIndex && !!(ind.seenPosVol && ind.seenPosVol[endIdx]) && lastBar && lastBar.volume <= 0 && lastBar.open === lastBar.high && lastBar.high === lastBar.low && lastBar.low === lastBar.close;
    const cooldownLeft = Math.max(0, (state.cooldownUntil || 0) - endIdx);
    const inCooldown = mode === "v6_adaptive" && !state.inPos && cooldownLeft > 0;
    let action = "WAIT", actionLabel = "空仓观望", tone = "neutral";
    const reasons = [];
    let unifiedBuyReason = lastEval?.buyReason || "";
    let unifiedSellReason = lastEval?.sellReason || "";
    if (pending && pending.side === "BUY") {
      action = "BUY"; actionLabel = "建议全仓买入"; tone = "buy";
      unifiedBuyReason = pending.reason || unifiedBuyReason;
      if (unifiedBuyReason) reasons.push(unifiedBuyReason);
    } else if (pending && pending.side === "SELL") {
      action = "SELL"; actionLabel = "建议清仓离场"; tone = "sell";
      const baseSellReason = pending.reason || unifiedSellReason || "触发离场信号";
      unifiedSellReason = pending.deferred
        ? `${baseSellReason}（因${pending.deferReason || "不可交易顺延"}，待复牌/开板执行）`
        : baseSellReason;
      reasons.push(unifiedSellReason);
    } else if (pending && pending.side === "SELL_HALF") {
      action = "SELL_HALF"; actionLabel = "建议分批锁利"; tone = "sell";
      const baseSellReason = pending.reason || unifiedSellReason || "触发分批锁利信号";
      unifiedSellReason = pending.deferred
        ? `${baseSellReason}（因${pending.deferReason || "不可交易顺延"}，待复牌/开板执行）`
        : baseSellReason;
      reasons.push(unifiedSellReason);
    } else if (state.inPos && lastIsSuspended && lastEval && lastEval.sell) {
      action = "SELL"; actionLabel = "停牌离场预警"; tone = "sell";
      const baseSellReason = lastEval.sellReason || "触发离场条件";
      unifiedSellReason = `${baseSellReason}（当日停牌，已触发离场条件，待复牌执行）`;
      reasons.push("当日停牌，已触发离场条件，待复牌执行");
      if (lastEval.sellReason) reasons.push(lastEval.sellReason);
    } else if (state.inPos) {
      action = "HOLD"; actionLabel = "继续持仓"; tone = "hold";
      unifiedSellReason = "";
      reasons.push(`趋势维持，移动止损参考 ${Number.isFinite(state.stopPrice) ? fmtPrice(Math.max(0, state.stopPrice)) : "--"}`);
    } else if (lastIsSuspended && lastEval && lastEval.buy) {
      unifiedBuyReason = "当日停牌，暂停触发买入";
      reasons.push("当日停牌，买点信号暂缓执行");
    } else if (inCooldown) {
      reasons.push(`处于双顶止盈冷却期（剩余 ${cooldownLeft} 个交易日），暂不追回`);
    } else {
      reasons.push("暂未触发买入共振，耐心等待右侧信号");
    }

    const hasRsrs = Number.isFinite(ind.rsrsRight[endIdx]);
    const hasSer20 = Number.isFinite(ind.ser20[endIdx]);
    const hasMa20 = Number.isFinite(ind.ma20[endIdx]);
    let score = 50;
    if (hasRsrs) score += Math.max(-20, Math.min(25, lastRsrs * 18));
    if (hasSer20) score += Math.max(-15, Math.min(15, ind.ser20[endIdx] * 20));
    if (hasMa20) score += (lastClose >= ind.ma20[endIdx]) ? 10 : -10;
    if (lastBias > 0.18) score -= 12;
    if (lastRsi > 78) score -= 8;
    if (action === "SELL") score = Math.min(score, 35);
    else if (inCooldown) score = Math.min(score, 48);
    else if (action === "WAIT") score = Math.min(score, 68);
    else if (action === "BUY") score = Math.max(score, 58);
    const causalScore = Math.max(5, Math.min(98, Math.round(score)));

    const stopBufferPct = (state.inPos && Number.isFinite(state.stopPrice) && lastClose > 0)
      ? r2(((lastClose - state.stopPrice) / lastClose) * 100)
      : null;
    const effLockPx = (state.inPos && Number.isFinite(state.stopPrice) && lastClose > 0)
      ? Math.min(state.stopPrice, lastClose)
      : state.stopPrice;
    const lockedProfitPct = (state.inPos && Number.isFinite(effLockPx) && effBasisPx > 0)
      ? r2(((effLockPx / effBasisPx) * ((1 - sellFeeRate) / effBuyMult) - 1) * 100)
      : null;

    const positionObj = state.inPos ? {
      entry_date: state.entryDate,
      entry_price: rPrice(effBasisPx),
      orig_entry_price: rPrice(state.origEntryPrice || state.entryPrice),
      carry_price: state.isWarmupCarry ? rPrice(state.carryPrice) : null,
      is_warmup_carry: !!state.isWarmupCarry,
      stop_price: Number.isFinite(state.stopPrice) ? rPrice(Math.max(0, state.stopPrice)) : null,
      unrealized_net_pct: r2(unrealPct),
      stop_buffer_pct: stopBufferPct,
      locked_profit_pct: lockedProfitPct,
    } : null;

    let preStopRef = null;
    if (Number.isFinite(state.stopPrice)) {
      preStopRef = rPrice(Math.max(0, state.stopPrice));
    } else if (mode === "d14a") {
      const d14Atr = (Number.isFinite(ind.atr14[endIdx]) && ind.atr14[endIdx] > 0) ? Math.max(ind.atr14[endIdx], lastClose * 0.005) : (lastClose > 0 ? lastClose * 0.025 : NaN);
      const d14PreMult = Number.isFinite(p.d14a_atr_mult) ? p.d14a_atr_mult : 2.4;
      const d14AtrScale = (Number.isFinite(p.atr_mult) && p.atr_mult > 0) ? (p.atr_mult / 2.2) : 1.0;
      preStopRef = Number.isFinite(d14Atr) ? rPrice(Math.max(lastClose < 0.05 ? Math.max(1e-12, lastClose * 1e-4) : 0.01, Math.max(lastClose * 0.93, lastClose - d14PreMult * d14AtrScale * stopMultScale * d14Atr))) : null;
    } else if (mode === "dk_swing") {
      if (activeInd.dkStDir[endIdx] === 1 && Number.isFinite(activeInd.dkStLine[endIdx])) {
        preStopRef = rPrice(Math.max(lastClose * 0.93, activeInd.dkStLine[endIdx]));
      } else {
        const dkAtrSafe = (Number.isFinite(activeInd.dkAtr[endIdx]) && activeInd.dkAtr[endIdx] > 0)
          ? Math.max(activeInd.dkAtr[endIdx], lastClose * 0.005)
          : (lastClose > 0 ? lastClose * 0.025 : NaN);
        preStopRef = Number.isFinite(dkAtrSafe) ? rPrice(Math.max(lastClose * 0.93, lastClose - activeParams.dk_atr_mult * stopMultScale * dkAtrSafe)) : null;
      }
    } else if (mode === "v7_dk_pro") {
      const v7AtrSafe = (Number.isFinite(ind.v7Atr[endIdx]) && ind.v7Atr[endIdx] > 0)
        ? Math.max(ind.v7Atr[endIdx], lastClose * 0.005)
        : (lastClose > 0 ? lastClose * 0.025 : NaN);
      preStopRef = Number.isFinite(v7AtrSafe)
        ? rPrice(Math.max(0, lastClose - p.v7_base_mult * stopMultScale * v7AtrSafe))
        : null;
    } else {
      const lastAtr = (Number.isFinite(ind.atr14[endIdx]) && ind.atr14[endIdx] > 0) ? Math.max(ind.atr14[endIdx], lastClose * 0.005) : (lastClose > 0 ? lastClose * 0.025 : NaN);
      const lastKAtr = (Number.isFinite(ind.dnaKAtr[endIdx]) ? ind.dnaKAtr[endIdx] : p.atr_mult) * stopMultScale;
      preStopRef = Number.isFinite(lastAtr) ? rPrice(Math.max(0, lastClose - lastKAtr * lastAtr)) : null;
    }
    const effMaxGap = limitPct !== null ? Math.min(maxGap, limitPct) : maxGap;
    const maxEntryPrice = lastClose > 0 ? rPrice(lastClose * (1 + effMaxGap)) : null;

    const stopDisp = preStopRef != null ? fmtPrice(preStopRef) : "--";
    const maxBuyDisp = maxEntryPrice != null ? fmtPrice(maxEntryPrice) : "--";
    const plainAdvice = action === "BUY"
      ? (mode === "d14a"
        ? `磐石稳趋买点已触发，建议不超过 ${maxBuyDisp} 顺势介入，跌破追踪止损 ${stopDisp} 果断离场`
        : `趋势买点已触发，建议不超过 ${maxBuyDisp} 追买，跌破止损线 ${stopDisp} 果断离场`)
      : (action === "SELL"
        ? ((pending && pending.deferred) || (state.inPos && lastIsSuspended && lastEval && lastEval.sell) ? "当日停牌或跌停封板，已触发离场条件，待复牌或开板后第一时间清仓" : `已触发离场/止损条件（参考止损 ${stopDisp}），建议清仓控制回撤`)
        : (state.inPos
          ? (mode === "d14a"
            ? `磐石稳趋主升延续，继续持有，沿移动止损 ${stopDisp} 守利润防回撤`
            : `上涨趋势延续，继续持有，跌破止损线 ${stopDisp} 离场`)
          : (inCooldown
            ? `高位止盈后冷静观察期（剩余 ${cooldownLeft} 天），耐心等待回调企稳`
            : (mode === "d14a"
              ? "暂未到买点，等待 20 日趋势效率达标并放量突破 20 日新高后再顺势介入"
              : (mode === "v6_adaptive" ? "暂未到买点，等待站稳 20 日趋势线且买盘承接力达标后再出手" : "暂未到买点，等待放量站稳趋势成本线后再出手")))));

    const curRegime = ind.regime[endIdx] || "BOX";
    const breakout20Val = (() => {
      let mx = -Infinity;
      for (let k = Math.max(0, endIdx - 19); k <= endIdx; k++) {
        const v = ind.highs[k];
        if (Number.isFinite(v) && v > mx) mx = v;
      }
      return (Number.isFinite(mx) && mx > lastClose * 1.003) ? rPrice(mx) : (lastClose > 0 ? rPrice(lastClose * 1.03) : null);
    })();
    const atr14PctVal = (Number.isFinite(ind.atr14[endIdx]) && lastClose > 0)
      ? Math.max(1.0, (ind.atr14[endIdx] / lastClose) * 100)
      : 3.2;
    const rawRiskPct = (preStopRef != null && lastClose > 0 && preStopRef < lastClose)
      ? ((lastClose - preStopRef) / lastClose) * 100
      : (action === "SELL" ? 0 : Math.min(12, Math.max(2.5, atr14PctVal * 2.2)));
    const riskPct = r2(Math.max(0.5, Math.min(25, rawRiskPct)));
    const breakoutUpside = (breakout20Val > lastClose * 1.02 && lastClose > 0)
      ? ((breakout20Val / lastClose) - 1) * 100 * 1.8
      : 0;
    const rawRewardPct = action === "SELL"
      ? 0
      : Math.max(atr14PctVal * 3.8, breakoutUpside, curRegime === "TREND" ? riskPct * 2.4 : (curRegime === "BOX" ? riskPct * 1.8 : riskPct * 1.2));
    const rewardPct = r2(Math.max(0, Math.min(48, rawRewardPct)));
    const rrRatio = (action === "SELL" || riskPct <= 0.1) ? 0 : r2(rewardPct / riskPct);
    const entryValueGrade = action === "SELL"
      ? "D"
      : (rrRatio >= 2.5 && lastBias <= 0.12 && lastRsi <= 74 && curRegime !== "WEAK"
        ? "A"
        : (rrRatio >= 1.8 && lastBias <= 0.16 && lastRsi <= 78
          ? "B"
          : (rrRatio >= 1.2 && lastBias <= 0.22 ? "C" : "D")));
    const gradeLabelMap = { A: "高性价比", B: "性价比良好", C: "性价比一般", D: "性价比偏低/谨防追高" };
    const sigOneLiner = action === "SELL"
      ? `离场优先：已触发止损/离场条件（参考止损 ${stopDisp}），建议先保本控回撤`
      : (action === "BUY"
        ? `${gradeLabelMap[entryValueGrade]}（${entryValueGrade}级 · 盈亏比 1:${rrRatio.toFixed(1)}）：距止损 ${riskPct.toFixed(1)}%，上行空间约 +${rewardPct.toFixed(1)}%`
        : (state.inPos
          ? `持仓观察（${entryValueGrade}级 · 盈亏比 1:${rrRatio.toFixed(1)}）：距止损安全垫 ${stopBufferPct != null ? stopBufferPct.toFixed(1) : riskPct.toFixed(1)}%，沿 ${stopDisp} 持有`
          : `观望等待（${entryValueGrade}级 · 潜在盈亏比 1:${rrRatio.toFixed(1)}）：若触发买点，止损空间约 ${riskPct.toFixed(1)}%`));
    const signalQuality = {
      risk_pct: riskPct,
      reward_pct: rewardPct,
      rr_ratio: rrRatio,
      entry_value_grade: entryValueGrade,
      grade_label: gradeLabelMap[entryValueGrade],
      one_liner: sigOneLiner,
    };

    const positionAdvice = buildUnifiedPositionAdvice({
      riskPct,
      regime: curRegime,
      bias20Pct: lastBias * 100,
      aligned: opts && opts.resonance_bullish_count,
      conflictLevel: opts && opts.conflict_level,
      action,
    });

    const riskAlerts = [];
    const pushAlert = (code, level, title, detail) => {
      const msg = detail || title;
      riskAlerts.push({ code, level, title, detail: msg, text: msg });
    };
    if (action === "SELL") {
      pushAlert("SELL_TRIGGERED", "danger", "已触发离场信号", `已触发离场信号（参考止损 ${stopDisp}）`);
    } else if (state.inPos && stopBufferPct !== null && stopBufferPct <= 0) {
      pushAlert("STOP_BREACHED", "danger", "现价已跌破止损线", `现价已跌破止损线（${stopBufferPct.toFixed(1)}%）`);
    } else if (state.inPos && stopBufferPct !== null && stopBufferPct < 2.5) {
      pushAlert("STOP_NEAR", "warn", "紧贴移动止损线", `紧贴移动止损线（缓冲仅 +${stopBufferPct.toFixed(1)}%）`);
    }
    if (lastBias * 100 > 16) {
      pushAlert("HIGH_BIAS", "warn", "短线乖离偏高", `偏离 20 日均线 +${(lastBias * 100).toFixed(1)}%，短期追高回撤风险偏大`);
    }
    if (lastRsi > 76) {
      pushAlert("OVERBOUGHT_RSI", "warn", "短线 RSI 超买", `RSI(${Math.round(lastRsi)}) 进入短线超买区`);
    }
    if (curRegime === "WEAK") {
      pushAlert("WEAK_REGIME", "warn", "弱势防守体制", "处于弱势防守体制，宜轻仓或等待右侧转强");
    }
    if (lastIsSuspended) {
      pushAlert("SUSPENDED", "danger", "当日停牌", "当日停牌，流动性受限");
    }
    if (inCooldown) {
      pushAlert("COOLDOWN", "info", "双顶止盈冷却期", `双顶止盈冷却期（剩余 ${cooldownLeft} 交易日）`);
    }
    if (Math.abs(maxDD) > 28) {
      pushAlert("HIGH_HIST_DD", "warn", "历史回撤偏大", `历史最大回撤达 -${Math.abs(maxDD).toFixed(1)}%，建议严格控制单票仓位`);
    }
    if (maxConsecLoss >= 3) {
      pushAlert("LOSS_STREAK", "warn", "历史连亏警示", `历史最长连亏 ${maxConsecLoss} 笔，需防范震荡期连续止损磨损`);
    }
    if (cycleStats.length > 0 && cycleStats.length < 3) {
      pushAlert("LOW_SAMPLE", "info", "回测样本较少", `区间已平仓仅 ${closedTrades.length} 笔，回测样本较少仅供参考`);
    }
    if (dsrProb !== null && dsrProb < 45) {
      pushAlert("LOW_DSR", "info", "策略可信度偏低", `策略可信度偏低（${dsrProb}%），建议严守止损`);
    }

    const rawRadarStop = (radarStLine && Number.isFinite(radarStLine[endIdx])) ? radarStLine[endIdx] : NaN;
    const radarStopPrice = radarAligned ? preStopRef : (Number.isFinite(rawRadarStop) && mode === "dk_swing" ? rPrice(Math.max(lastClose < 0.05 ? Math.max(1e-12, lastClose * 1e-4) : 0.01, rawRadarStop)) : null);
    const radarStopSpacePct = (radarStopPrice !== null && lastClose > 0)
      ? r2(((radarStopPrice / lastClose) - 1) * 100)
      : null;

    const latest = {
      date: lastBar ? lastBar.date : "",
      close: lastClose,
      price: lastClose,
      action,
      action_label: actionLabel,
      label: actionLabel,
      tone,
      is_current: endIdx >= (bars.length - 1),
      intraday: Boolean(lastBar && lastBar.intraday),
      reasons,
      position: positionObj,
      in_position: state.inPos,
      entry_date: positionObj ? positionObj.entry_date : null,
      entry_price: positionObj ? positionObj.entry_price : null,
      stop_price: (positionObj && Number(positionObj.stop_price) > 0) ? positionObj.stop_price : null,
      trailing_stop: (positionObj && Number(positionObj.stop_price) > 0) ? positionObj.stop_price : null,
      unrealized_net_pct: r2(unrealPct),
      rsrs: Number.isFinite(ind.rsrsRight[endIdx]) ? r3(ind.rsrsRight[endIdx]) : null,
      er20: Number.isFinite(ind.er20[endIdx]) ? r3(ind.er20[endIdx]) : null,
      er: Number.isFinite(ind.er20[endIdx]) ? r3(ind.er20[endIdx]) : null,
      rsi: Number.isFinite(lastRsi) ? Math.round(lastRsi * 10) / 10 : null,
      price_z20: Number.isFinite(ind.priceZ20[endIdx]) ? r2(ind.priceZ20[endIdx]) : null,
      bias_pct: r2(lastBias * 100),
      regime: ind.regime[endIdx] || "BOX",
      regime_label: ({ TREND: "趋势主升", BOX: "箱体震荡", WEAK: "弱势防守" })[ind.regime[endIdx] || "BOX"] || "箱体震荡",
      weather: computeStockWeather({
        regime: ind.regime[endIdx] || "BOX",
        action,
        close: lastClose,
        ma20: Number.isFinite(ind.ma20[endIdx]) ? ind.ma20[endIdx] : null,
        rsrs: Number.isFinite(ind.rsrsRight[endIdx]) ? ind.rsrsRight[endIdx] : null,
        er20: Number.isFinite(ind.er20[endIdx]) ? ind.er20[endIdx] : null,
        bias20: Number.isFinite(ind.bias20[endIdx]) ? ind.bias20[endIdx] : 0,
        stopPrice: positionObj ? positionObj.stop_price : null,
        isSuspended: lastIsSuspended,
        regimeHistory: Array.isArray(ind.regime) ? ind.regime.slice(0, endIdx + 1) : null,
      }),
      causal_score: causalScore,
      ma20: Number.isFinite(ind.ma20[endIdx]) ? rPrice(ind.ma20[endIdx]) : null,
      control_fast: Number.isFinite(ind.controlFast[endIdx]) ? rPrice(ind.controlFast[endIdx]) : null,
      control_slow: Number.isFinite(ind.controlSlow[endIdx]) ? rPrice(ind.controlSlow[endIdx]) : null,
      pre_levels: Object.assign({
        close: lastClose,
        stop_price: preStopRef,
        stop_ref: preStopRef,
        max_entry_price: maxEntryPrice,
        support_ma20: Number.isFinite(ind.ma20[endIdx]) ? rPrice(ind.ma20[endIdx]) : null,
        breakout_20: breakout20Val,
        plain_advice: plainAdvice,
        ma20: Number.isFinite(ind.ma20[endIdx]) ? rPrice(ind.ma20[endIdx]) : null,
      }, computeMomentumLevel({
        action,
        inPosition: state.inPos,
        distStop: (preStopRef != null && lastClose > 0) ? ((lastClose - preStopRef) / lastClose) * 100 : null,
        inCooldown,
        mode,
        close: lastClose,
        ma20: Number.isFinite(ind.ma20[endIdx]) ? ind.ma20[endIdx] : null,
        er20: Number.isFinite(ind.er20[endIdx]) ? ind.er20[endIdx] : null,
        cf: Number.isFinite(ind.controlFast[endIdx]) ? ind.controlFast[endIdx] : null,
        suspSellWarn: Boolean(state.inPos && lastIsSuspended && lastEval && lastEval.sell),
      })),
      buy: { ok: action === "BUY", reason: unifiedBuyReason, checks: lastEval?.buyChecks || [] },
      sell: { ok: action === "SELL", reason: unifiedSellReason, checks: lastEval?.sellChecks || [] },
      v6: { cooldown_left: cooldownLeft, k_atr: r2(Number.isFinite(ind.dnaKAtr[endIdx]) ? ind.dnaKAtr[endIdx] : p.atr_mult) },
      radar_st_mult: radarStMult,
      radar_stop_price: radarStopPrice,
      radar_stop_space_pct: radarStopSpacePct,
      radar_st_dir: radarStDir ? radarStDir[endIdx] : null,
      radar_aligned: radarAligned,
      signal_quality: signalQuality,
      position_advice: positionAdvice,
      risk_alerts: riskAlerts,
    };

    const regKeys = ["TREND", "BOX", "WEAK"];
    const regPcts = { TREND: 0, BOX: 0, WEAK: 0 };
    if (days > 0) {
      const exact = regKeys.map((k) => {
        const raw = ((regimeDays[k] || 0) / days) * 10000;
        const fl = Math.floor(raw);
        return { k, fl, rem: raw - fl };
      });
      const remBp = 10000 - exact.reduce((s, x) => s + x.fl, 0);
      exact.sort((a, b) => (b.rem - a.rem) || (regKeys.indexOf(a.k) - regKeys.indexOf(b.k)));
      for (let idx = 0; idx < remBp && idx < exact.length; idx++) {
        exact[idx].fl += 1;
      }
      for (const x of exact) regPcts[x.k] = x.fl / 100;
    }
    const regimeStats = {
      TREND: { days: regimeDays.TREND || 0, pct: regPcts.TREND },
      BOX: { days: regimeDays.BOX || 0, pct: regPcts.BOX },
      WEAK: { days: regimeDays.WEAK || 0, pct: regPcts.WEAK },
    };

    const safeSharpe = sharpe !== null && Number.isFinite(sharpe) ? sharpe : null;
    const safeSortino = sortino !== null && Number.isFinite(sortino) ? sortino : null;
    const metrics = {
      total_return_pct: r2(totalRetPct),
      annual_return_pct: annRetPct !== null ? r2(annRetPct) : null,
      benchmark_return_pct: r2(benchRetPct),
      benchmark_max_drawdown_pct: r2(benchMaxDD),
      excess_return_pct: r2(totalRetPct - benchRetPct),
      max_drawdown_pct: r2(maxDD),
      win_rate_pct: cycleStats.length > 0 && Number.isFinite(winRate) ? Math.round(winRate * 10) / 10 : null,
      profit_factor: profitFactor !== null ? r2(profitFactor) : null,
      payoff_ratio: r2(payoffRatio),
      sharpe_ratio: safeSharpe,
      sharpe: safeSharpe,
      sortino_ratio: safeSortino,
      calmar_ratio: calmar,
      calmar: calmar,
      trade_count: cycleStats.length,
      trades: cycleStats.length,
      wins: wins.length,
      losses: losses.length,
      avg_win_pct: (avgWinPct > 0 && r2(avgWinPct) === 0) ? r4(avgWinPct) : r2(avgWinPct),
      avg_loss_pct: (avgLossPct < 0 && r2(avgLossPct) === 0) ? r4(avgLossPct) : r2(avgLossPct),
      avg_hold_days: Number.isFinite(avgHoldDays) ? Math.round(avgHoldDays * 10) / 10 : 0,
      has_open_position: Boolean(state.inPos),
      exposure_pct: r2((holdDaysTotal / days) * 100),
      max_consecutive_losses: maxConsecLoss,
      current_loss_streak: curLoss,
      max_dd_recovery_days: maxDdRecDays,
      max_dd_recovered: maxDdRecovered,
      is_currently_recovered: isCurrentlyRecovered,
      dsr_prob_pct: dsrProb,
      dsr_trials: dsrTrials,
      overfit_risk_label: overfitRiskLabel,
      initial_capital: safeNum(initCap, DEFAULT_PARAMS.initial_capital),
      final_equity: r2(finalEq),
      days,
      regime_days: regimeDays,
      regime_total_days: days,
      regime_stats: regimeStats,
    };

    let visibleBars = null;
    let radarStopSeries = null;
    if (includeSeries) {
      visibleBars = new Array(endIdx - startIdx + 1);
      if (radarStMult !== null && radarStLine) {
        radarStopSeries = new Array(endIdx - startIdx + 1);
      }
      for (let i = startIdx; i <= endIdx; i++) {
        const b = bars[i];
        const prevC = i > 0 ? bars[i - 1].close : b.open;
        visibleBars[i - startIdx] = {
          date: b.date,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
          volume_unit: b.volume_unit,
          amount: b.amount,
          change_pct: prevC > 0 ? r2(((b.close / prevC) - 1) * 100) : 0,
          ma5: Number.isFinite(ind.ma5[i]) ? r3(ind.ma5[i]) : null,
          ma10: Number.isFinite(ind.ma10[i]) ? r3(ind.ma10[i]) : null,
          ma20: Number.isFinite(ind.ma20[i]) ? r3(ind.ma20[i]) : null,
          ma60: Number.isFinite(ind.ma60[i]) ? r3(ind.ma60[i]) : null,
          llt: Number.isFinite(ind.llt[i]) ? r3(ind.llt[i]) : null,
          control_fast: Number.isFinite(ind.controlFast[i]) ? r3(ind.controlFast[i]) : null,
          control_slow: Number.isFinite(ind.controlSlow[i]) ? r3(ind.controlSlow[i]) : null,
          rsrs: Number.isFinite(ind.rsrsRight[i]) ? r3(ind.rsrsRight[i]) : null,
          macd: Number.isFinite(ind.macd[i]) ? r3(ind.macd[i]) : null,
          rsi: Number.isFinite(ind.rsi14[i]) ? Math.round(ind.rsi14[i] * 10) / 10 : null,
          er20: Number.isFinite(ind.er20[i]) ? r3(ind.er20[i]) : null,
          price_z20: Number.isFinite(ind.priceZ20[i]) ? r2(ind.priceZ20[i]) : null,
          ser20: Number.isFinite(ind.ser20[i]) ? r3(ind.ser20[i]) : null,
          sei: Number.isFinite(ind.ser20[i]) ? r3(ind.ser20[i]) : null,
          regime: ind.regime[i],
          radar_stop: (radarStLine && Number.isFinite(radarStLine[i])) ? r3(radarStLine[i]) : null,
        };
        if (radarStopSeries) {
          radarStopSeries[i - startIdx] = {
            date: b.date,
            stop: Number.isFinite(radarStLine[i]) ? r3(radarStLine[i]) : null,
            dir: radarStDir ? radarStDir[i] : null,
          };
        }
      }
    }

    latest.smart_v14 = buildSmartSignalV14({
      sig: latest,
      bars,
      mode,
      position: latest.position,
      pending: pending || null,
      deferredExits: deferredExitEvents,
      skippedEntries: skippedEntryEvents,
      cooldownLeft: (latest.v6 && latest.v6.cooldown_left) || 0,
      positionPct: 100.0,
      ipoFallback: false,
    });
    const rKey = rangeKey || "1y";
    return {
      mode,
      mode_label: MODE_LABELS[mode] || mode,
      range: {
        key: rKey,
        label: RANGE_LABELS[rKey] || rKey,
        start: bars[startIdx] ? bars[startIdx].date : "",
        end: lastBar ? lastBar.date : "",
        display_start: bars[startIdx] ? bars[startIdx].date : "",
        display_end: lastBar ? lastBar.date : "",
      },
      metrics,
      latest,
      trades,
      equity: equityCurve || [],
      stop_line: stopLineCurve || [],
      bars: visibleBars || [],
      radar_stop_series: radarStopSeries,
      radar_st_mult: radarStMult,
      radar_stop_price: radarStopPrice,
      radar_aligned: radarAligned,
      regime_days: regimeDays,
      regime_total_days: days,
      regime_stats: regimeStats,
      warnings,
      pending: pending || null,
      _cooldown_left: (latest.v6 && latest.v6.cooldown_left) || 0,
      position_pct: 100.0,
      deferred_exits: deferredExits,
      skipped_entries: skippedEntries,
      deferred_exit_events: deferredExitEvents,
      skipped_entry_events: skippedEntryEvents,
      start_index: startIdx,
      end_index: endIdx,
      daily_signal_curve: dailySignalCurve,
      daily_stop_curve: dailyStopCurve,
    };
  }

  function scoreMetrics(m, opts) {
    const cnt = m.trade_count || 0;
    if (cnt === 0 && !((m.exposure_pct || 0) >= 35)) return -500;
    const ret = Number(m.total_return_pct || 0);
    const calmar = Number.isFinite(m.calmar_ratio) ? m.calmar_ratio : 0;
    const sharpe = Number.isFinite(m.sharpe_ratio) ? m.sharpe_ratio : 0;
    let s = 25 * Math.tanh(ret / 60) + Math.max(-15, Math.min(25, calmar * 12)) + Math.max(-10, Math.min(20, sharpe * 6));
    const dd = Math.abs(m.max_drawdown_pct || 0);
    if (dd > 24) s -= (dd - 24) * 1.8;
    if (cnt < 3) s -= 8;
    const dsrRaw = m.dsr_prob_pct != null ? Number(m.dsr_prob_pct) : null;
    if (dsrRaw !== null && Number.isFinite(dsrRaw)) {
      if (dsrRaw < 50) s -= (50 - dsrRaw) * 0.25;
      else if (dsrRaw >= 75) s += 2.0;
    }
    const reg = opts && opts.regime ? String(opts.regime).toUpperCase() : "";
    const mode = (opts && opts.mode) || m.mode || "";
    if (reg === "TREND") {
      if (mode === "v3_b") s += 3.0;
      else if (mode === "s1_vol_tgt") s += 2.8;
      else if (mode === "d14a") s += 2.2;
    } else if (reg === "BOX") {
      if (mode === "d14a") s += 2.8;
      else if (mode === "s1_vol_tgt") s += 2.0;
      else if (mode === "v3_b") s += 1.0;
    } else if (reg === "WEAK") {
      if (mode === "d14a") s += 3.2;
      else if (mode === "s1_vol_tgt") s += 1.5;
    }
    return r2(s);
  }

  function analyzeFull(rawBars, mode, rawParams, rangeKey, customStart, customEnd, opts) {
    const o = opts || {};
    const _afCapOpt = (o.initialCapitalOverride !== undefined)
      ? o.initialCapitalOverride
      : (o.initialCapital !== undefined ? o.initialCapital : o.initial_capital);
    const _afCapRaw = (_afCapOpt !== undefined) ? _afCapOpt : (rawParams && typeof rawParams === "object" ? rawParams.initial_capital : undefined);
    if (_afCapRaw !== undefined && _afCapRaw !== null && _afCapRaw !== "") {
      const _afCapNum = Number(_afCapRaw);
      if (!Number.isFinite(_afCapNum) || _afCapNum <= 0) {
        throw new RangeError("初始资金 initial_capital 必须大于 0");
      }
    }
    const p = normalizeParams(rawParams);
    const radarStMult = normalizeRadarStMult(
      o.radar_st_mult !== undefined
        ? o.radar_st_mult
        : (rawParams && typeof rawParams === "object" ? rawParams.radar_st_mult : undefined)
    );
    const ind = computeIndicators(rawBars, p, { code: o.code, radar_st_mult: radarStMult });
    const bars = ind.bars;
    const { startIdx, endIdx: _funnelEndIdx } = sliceRangeIndices(bars, rangeKey || "1y", customStart, customEnd);
    const coreModes = ["d14a", "s1_vol_tgt", "v3_b"];
    const cmpKeyMap = { d14a: "d14a", s1_vol_tgt: "s1_vol_tgt", v3_b: "v3_b" };
    const rawReqMode = mode || "auto_best";
    const reqMode = normalizeMode(rawReqMode);
    const baseOpts = {
      region: o.region, code: o.code, name: o.name,
      limitPct: o.limitPct !== undefined ? o.limitPct : o.limit_pct,
      stopMultScale: o.stopMultScale !== undefined ? o.stopMultScale : o.stop_mult_scale,
      isIndex: o.isIndex !== undefined ? o.isIndex : o.is_index,
      lotSize: o.lotSize !== undefined ? o.lotSize : o.lot_size,
      radar_st_mult: radarStMult,
      hs300Bars: o.hs300Bars || o.hs300_bars,
      cybBars: o.cybBars || o.cyb_bars,
      assetType: o.assetType || o.asset_type || "stock",
      closeAtEnd: o.closeAtEnd !== undefined ? o.closeAtEnd : o.close_at_end,
      initialCapital: o.initialCapital !== undefined ? o.initialCapital : o.initial_capital,
      initial_capital: o.initial_capital !== undefined ? o.initial_capital : o.initialCapital,
      initialCapitalOverride: o.initialCapitalOverride !== undefined ? o.initialCapitalOverride : (o.initialCapital !== undefined ? o.initialCapital : o.initial_capital),
    };

    // 在 4 大核心策略中执行真样本外 Walk-Forward 选优（含 DSR 折扣 + 体制加权 + 弱市全亏回退 v6_adaptive）
    // 严禁未来函数：auto_best 回退体制仅读取 startIdx - 1 历史体制，禁止读取 bars[bars.length - 1]
    const preStartRegime = (ind.regime && startIdx > 0 && ind.regime[startIdx - 1]) ? ind.regime[startIdx - 1] : "BOX";
    const curLatestRegime = preStartRegime;
    let wfMode = preStartRegime === "WEAK" ? "d14a" : "s1_vol_tgt";
    let wfStatus = preStartRegime === "WEAK" ? "weak_fallback" : "baseline";
    let wfReason = preStartRegime === "WEAK"
      ? "区间前夕处于弱势防守体制，默认启用防守基石「磐石稳趋」"
      : "前置样本不足，默认启用均衡核心「双核驭波」";
    if (rangeKey !== "all" && startIdx >= 80 && bars[startIdx]) {
      const dispMs = Date.parse(bars[startIdx].date + "T00:00:00Z");
      const wfStartStr = new Date(dispMs - 366 * 86400000).toISOString().slice(0, 10);
      const wfEndIdx = startIdx - 1;
      let wfStartIdx = -1;
      for (let i = 0; i <= wfEndIdx; i++) {
        if (bars[i].date >= wfStartStr) { wfStartIdx = i; break; }
      }
      if (wfStartIdx >= 0) wfStartIdx = Math.max(wfStartIdx, 20);
      if (wfStartIdx >= 0 && (wfEndIdx - wfStartIdx + 1) >= 60) {
        const wfRegime = (ind.regime && ind.regime[wfEndIdx]) ? ind.regime[wfEndIdx] : preStartRegime;
        let bestCand = null;
        let allWfNonPositive = true;
        for (const cm of coreModes) {
          const wr = runBacktest(ind, cm, p, "custom", null, null, Object.assign({}, baseOpts, { includeSeries: false, forceStartIdx: wfStartIdx, forceEndIdx: wfEndIdx, closeAtEnd: false, close_at_end: false }));
          if (wr.metrics.total_return_pct > 0) allWfNonPositive = false;
          const sc = scoreMetrics(wr.metrics, { regime: wfRegime, mode: cm });
          const normalQual = wr.metrics.trade_count >= 2 && wr.metrics.total_return_pct > 0 && sc > 0;
          const bullRelaxQual = (wr.trades.length >= 1 || Boolean(wr.latest && wr.latest.in_position)) && wr.metrics.exposure_pct >= 35 && wr.metrics.total_return_pct > 0 && sc > 0;
          if (normalQual || bullRelaxQual) {
            const cand = {
              mode: cm,
              sc,
              calmar: Number.isFinite(wr.metrics.calmar_ratio) ? wr.metrics.calmar_ratio : -999,
              sharpe: Number.isFinite(wr.metrics.sharpe_ratio) ? wr.metrics.sharpe_ratio : -999,
              mdd: Number.isFinite(wr.metrics.max_drawdown_pct) ? wr.metrics.max_drawdown_pct : -999,
              prio: WF_TIE_PRIORITY[cm] || 0,
            };
            const better = !bestCand
              || cand.sc > bestCand.sc
              || (cand.sc === bestCand.sc && (
                cand.calmar > bestCand.calmar
                || (cand.calmar === bestCand.calmar && (
                  cand.sharpe > bestCand.sharpe
                  || (cand.sharpe === bestCand.sharpe && (
                    cand.mdd > bestCand.mdd
                    || (cand.mdd === bestCand.mdd && cand.prio > bestCand.prio)
                  ))
                ))
              ));
            if (better) bestCand = cand;
          }
        }
        if (bestCand) {
          wfMode = bestCand.mode;
          wfStatus = "walk_forward";
          wfReason = `前置窗口 (${bars[wfStartIdx].date} ~ ${bars[wfEndIdx].date}) 结合${wfRegime === "TREND" ? "趋势" : (wfRegime === "WEAK" ? "弱市" : "震荡")}体制与 DSR 选出 ${MODE_LABELS[bestCand.mode]}`;
        } else if (allWfNonPositive || wfRegime === "WEAK" || preStartRegime === "WEAK") {
          wfMode = "d14a";
          wfStatus = "weak_fallback";
          wfReason = `前置窗口 (${bars[wfStartIdx].date} ~ ${bars[wfEndIdx].date}) 弱市全亏，自动回退防守型 ${MODE_LABELS.d14a}`;
        }
      }
    }

    const chosenMode = reqMode === "auto_best" ? wfMode : reqMode;
    if (reqMode !== "auto_best") {
      wfReason = `手动指定 ${MODE_LABELS[reqMode] || reqMode}`;
    }
    const comparison = {};
    const ranking = [];
    let active = null;
    let bullCount = 0;
    let buyCount = 0, holdCount = 0, waitCount = 0, sellCount = 0;
    const resonanceSignals = [];

    for (const cm of coreModes) {
      const isChosen = (cm === chosenMode);
      const r = runBacktest(ind, cm, p, rangeKey, customStart, customEnd, Object.assign({}, baseOpts, { includeSeries: isChosen }));
      if (isChosen) active = r;
      const act = r.latest.action || "WAIT";
      if (act === "BUY") { buyCount++; bullCount++; }
      else if (act === "HOLD") { holdCount++; bullCount++; }
      else if (act === "SELL") { sellCount++; }
      else { waitCount++; }
      resonanceSignals.push({
        mode: cm,
        label: MODE_LABELS[cm],
        action: act,
        action_label: r.latest.action_label || act,
        tone: r.latest.tone || "neutral",
        stop_price: r.latest.pre_levels ? r.latest.pre_levels.stop_ref : null,
      });
      comparison[cm] = Object.assign({}, r.metrics);
      if (cmpKeyMap[cm] && cmpKeyMap[cm] !== cm) comparison[cmpKeyMap[cm]] = r.metrics;
      ranking.push({
        mode: cm,
        label: MODE_LABELS[cm],
        total_return_pct: r.metrics.total_return_pct,
        max_drawdown_pct: r.metrics.max_drawdown_pct,
        win_rate_pct: r.metrics.win_rate_pct,
        trade_count: r.metrics.trade_count,
        exposure_pct: r.metrics.exposure_pct,
        action: act,
        score: scoreMetrics(r.metrics, { regime: curLatestRegime, mode: cm }),
        is_wf_selected: (wfStatus === "walk_forward" || wfStatus === "weak_fallback") && cm === wfMode,
        is_display_top: false,
      });
    }
    ranking.sort((a, b) => (Number(b.is_wf_selected) - Number(a.is_wf_selected)) || (b.score - a.score));
    const allZeroTrades = ranking.every((x) => (x.trade_count || 0) === 0 && (x.exposure_pct || 0) === 0);
    const allEqualRet = ranking.length > 0 && ranking.every((x) => x.total_return_pct === ranking[0].total_return_pct);
    if (!allZeroTrades && !allEqualRet) {
      let bestDisp = ranking[0];
      for (let i = 1; i < ranking.length; i++) {
        const cur = ranking[i];
        const better = cur.total_return_pct > bestDisp.total_return_pct
          || (cur.total_return_pct === bestDisp.total_return_pct && (
            cur.max_drawdown_pct > bestDisp.max_drawdown_pct
            || (cur.max_drawdown_pct === bestDisp.max_drawdown_pct && (WF_TIE_PRIORITY[cur.mode] || 0) > (WF_TIE_PRIORITY[bestDisp.mode] || 0))
          ));
        if (better) bestDisp = cur;
      }
      if (bestDisp) bestDisp.is_display_top = true;
    }

    if (!active) {
      active = runBacktest(ind, chosenMode, p, rangeKey, customStart, customEnd, Object.assign({}, baseOpts, { includeSeries: true }));
    }
    const bhBars = Array.isArray(active.bars) ? active.bars : [];
    let bhAnnual = null, bhSharpe = null, bhSortino = null, bhCalmar = null;
    const bhTotRet = Number(active.metrics.benchmark_return_pct || 0);
    const bhMdd = Number(active.metrics.benchmark_max_drawdown_pct || 0);
    if (bhBars.length >= 2) {
      const nDays = bhBars.length;
      const totFactor = 1 + bhTotRet / 100;
      if (nDays >= 30) {
        const yearsBh = Math.max(nDays / 252, 0.12);
        const rawAnn = totFactor > 0 ? (Math.pow(Math.max(0.01, totFactor), 1 / yearsBh) - 1) * 100 : -99.9;
        bhAnnual = r2(Math.max(-99.9, Math.min(500, rawAnn)));
      }
      const dRets = [];
      for (let bi = 1; bi < bhBars.length; bi++) {
        const pc = Number(bhBars[bi - 1].close), cc = Number(bhBars[bi].close);
        if (pc > 0 && cc > 0) dRets.push(cc / pc - 1);
      }
      if (dRets.length >= 20) {
        const rfDaily = 0.02 / 252;
        const meanR = dRets.reduce((a, b) => a + b, 0) / dRets.length;
        const meanEx = meanR - rfDaily;
        const varR = dRets.reduce((a, b) => a + (b - meanR) * (b - meanR), 0) / Math.max(1, dRets.length - 1);
        const stdR = Math.sqrt(varR);
        bhSharpe = stdR > 1e-8
          ? r2(Math.max(-10, Math.min(10, (meanEx / stdR) * Math.sqrt(252))))
          : (meanEx > 1e-10 ? 10 : (meanEx < -1e-10 ? -10 : 0));
        const dnSq = dRets.reduce((acc, x) => acc + (x < 0 ? x * x : 0), 0) / dRets.length;
        const dnStd = Math.sqrt(dnSq);
        bhSortino = dnStd > 1e-10
          ? r2(Math.max(-15, Math.min(15, (meanEx / dnStd) * Math.sqrt(252))))
          : (meanEx > 1e-10 ? 15 : (meanEx < -1e-10 ? -15 : 0));
      }
      if (bhAnnual !== null && nDays >= 30) {
        bhCalmar = r2(Math.max(-20, Math.min(20, bhAnnual / Math.max(1.0, Math.abs(bhMdd)))));
      }
    }
    comparison.buy_hold = {
      mode: "buy_hold",
      mode_label: "一直持仓",
      total_return_pct: bhTotRet,
      annual_return_pct: bhAnnual,
      max_drawdown_pct: bhMdd,
      win_rate_pct: null,
      exposure_pct: bhBars.length ? 100 : 0,
      trade_count: bhBars.length ? 1 : 0,
      trades: bhBars.length ? 1 : 0,
      sharpe_ratio: bhSharpe,
      sharpe: bhSharpe,
      sortino_ratio: bhSortino,
      calmar_ratio: bhCalmar,
      calmar: bhCalmar,
      label: "一直持仓",
      is_benchmark: true,
    };
    active.comparison = comparison;
    const hasOppositeConflict = (buyCount > 0 && sellCount > 0) || (bullCount > 0 && sellCount > 0);
    const maxActionCnt = Math.max(buyCount, holdCount, waitCount, sellCount);
    const conflictLevel = hasOppositeConflict
      ? "high"
      : (maxActionCnt >= coreModes.length || bullCount === coreModes.length || waitCount === coreModes.length || sellCount === coreModes.length ? "low" : "medium");
    const consensusAction = sellCount >= 2
      ? "SELL"
      : (buyCount >= 2
        ? "BUY"
        : (bullCount >= 2
          ? (buyCount > 0 ? "BUY" : "HOLD")
          : (waitCount >= 2 ? "WAIT" : (active && active.latest ? active.latest.action : "WAIT"))));
    const rawConf = Math.round(((Math.max(bullCount, waitCount, sellCount) / coreModes.length) * 100));
    const confidencePct = Math.max(20, Math.min(98, conflictLevel === "high" ? Math.round(rawConf * 0.65) : (conflictLevel === "medium" ? Math.round(rawConf * 0.82) : rawConf)));
    const resExplanation = hasOppositeConflict
      ? `策略存在多空分歧（${buyCount}买/${holdCount}持/${waitCount}观望/${sellCount}卖），建议优先遵循止损纪律并控制仓位`
      : (bullCount >= 2
        ? `${bullCount}/${coreModes.length} 铁三角策略共振看多（${buyCount}买/${holdCount}持），趋势一致性较强`
        : (sellCount >= 2
          ? `${sellCount}/${coreModes.length} 铁三角策略触发离场警示，注意回撤风险`
          : (waitCount >= 2
            ? `${waitCount}/${coreModes.length} 铁三角策略一致观望，耐心等待右侧买点`
            : `多策略信号中性分化（${buyCount}买/${holdCount}持/${waitCount}观望/${sellCount}卖），以当前主选策略为准`)));
    active.latest.resonance = {
      bullish_count: bullCount,
      buy_count: buyCount,
      hold_count: holdCount,
      wait_count: waitCount,
      sell_count: sellCount,
      total: coreModes.length,
      signals: resonanceSignals,
      conflict_level: conflictLevel,
      consensus_action: consensusAction,
      confidence_pct: confidencePct,
      explanation: resExplanation,
      label: bullCount >= coreModes.length ? "三策略全共振看多" : (bullCount === 2 ? "两策略偏多共振" : (bullCount === 1 ? "仅单策略看多分歧" : (sellCount > 0 ? "策略偏空预警" : "三策略一致空仓"))),
    };
    if (active && active.latest && active.latest.signal_quality) {
      active.latest.position_advice = buildUnifiedPositionAdvice({
        riskPct: active.latest.signal_quality.risk_pct,
        regime: active.latest.regime,
        bias20Pct: active.latest.bias_pct,
        aligned: bullCount,
        conflictLevel,
        action: active.latest.action,
      });
    }
    active.auto_best = {
      active: reqMode === "auto_best",
      best_mode: wfMode,
      best_label: MODE_LABELS[wfMode],
      selected_mode: chosenMode,
      selected_label: MODE_LABELS[chosenMode],
      wf_status: wfStatus,
      reason: wfReason,
      ranking,
    };
    // v25.3.1: Expose 3 funnel metrics (bull_score_v2, fake_risk_v2, rs60_pct) on single-stock latest
    const evalBars = (Array.isArray(bars) && _funnelEndIdx >= 0) ? bars.slice(0, _funnelEndIdx + 1) : [];
    if (active && active.latest && evalBars.length >= 61) {
      try {
        const evalEndDate = String(evalBars[evalBars.length - 1].date || "").slice(0, 10);
        const _hsRaw = baseOpts.hs300Bars;
        const _hs = Array.isArray(_hsRaw)
          ? (evalEndDate ? _hsRaw.filter((b) => b && String(b.date || "").slice(0, 10) <= evalEndDate) : _hsRaw)
          : null;
        const _cybRaw = baseOpts.cybBars;
        const _cyb = Array.isArray(_cybRaw)
          ? (evalEndDate ? _cybRaw.filter((b) => b && String(b.date || "").slice(0, 10) <= evalEndDate) : _cybRaw)
          : null;
        let hs300Ret60 = 0.0;
        if (Array.isArray(_hs) && _hs.length >= 61) {
          const c1 = v25SafeFloat(_hs[_hs.length - 1].close, 0.0);
          const c0 = v25SafeFloat(_hs[_hs.length - 61].close, 0.0);
          if (c1 > 0.0 && c0 > 0.0) hs300Ret60 = c1 / c0 - 1.0;
        }
        const _v25f = v25ComputeStockFeatures(
          {
            code: String(o.code || "000000"),
            name: String(o.name || o.code || ""),
            assetType: baseOpts.assetType,
            bars: evalBars,
            stop_ref: active.latest.stop_price != null ? active.latest.stop_price : (active.latest.pre_levels ? active.latest.pre_levels.stop_ref : null),
          },
          hs300Ret60,
          _hs,
          _cyb,
          false
        );
        if (_v25f) {
          active.latest.bull_score_v2 = v23Round(_v25f.bullScoreV2, 1);
          active.latest.fake_risk_v2 = v23Round(_v25f.fakeRiskV2, 1);
          active.latest.rs60_pct = v23Round(_v25f.rs60 * 100.0, 1);
        }
      } catch (_) {}
    }
    active.requested_mode = rawReqMode;
    active.params = p;
    return active;
  }


  // =========================================================================
  // v18.4.11 Phase 2: L2 Dual-Engine 50/50 Cross-Sectional Rotation Engine
  // 1:1 Numeric Parity with Windows core_strategy.py
  // =========================================================================
  function l2PctRanks(pairs, higherIsBetter) {
    const n = pairs.length;
    if (!n) return {};
    const ordered = pairs.slice().sort((a, b) => {
      const va = higherIsBetter ? a[1] : -a[1];
      const vb = higherIsBetter ? b[1] : -b[1];
      if (va !== vb) return va - vb;
      return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0);
    });
    const ranks = {};
    let i = 0;
    while (i < n) {
      let j = i;
      const v = ordered[i][1];
      while (j + 1 < n && ordered[j + 1][1] === v) j++;
      const avgR = (i + j) / 2.0 + 1.0;
      const pct = avgR / n;
      for (let k = i; k <= j; k++) ranks[ordered[k][0]] = pct;
      i = j + 1;
    }
    return ranks;
  }

  function l2OlsSlopeR2(logCloses) {
    const n = logCloses.length;
    if (n < 2) return 0.0;
    const mx = (n - 1) / 2.0;
    let sumY = 0;
    for (let i = 0; i < n; i++) sumY += logCloses[i];
    const my = sumY / n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = i - mx;
      const dy = logCloses[i] - my;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    if (sxx <= 1e-18) return 0.0;
    const slope = sxy / sxx;
    const r2 = syy > 1e-18 ? ((sxy * sxy) / (sxx * syy)) : 0.0;
    return slope * r2;
  }

  function scoreL2CrossSection(universeItems, evalDate) {
    const feats = [];
    for (const item of (universeItems || [])) {
      const sym = String((item && (item.symbol || item.code)) || "");
      const name = String((item && item.name) || sym);
      const bars = (item && item.bars) || [];
      if (!sym || bars.length < 65) continue;
      let idx = bars.length - 1;
      if (evalDate) {
        idx = -1;
        for (let k = bars.length - 1; k >= 0; k--) {
          if (String(bars[k].date || "").slice(0, 10) <= evalDate) { idx = k; break; }
        }
        if (idx < 64) continue;
      }
      const closes = [];
      let bad = false;
      for (let k = idx - 64; k <= idx; k++) {
        const bk = bars[k];
        const rc = (bk && typeof bk === "object") ? bk.close : null;
        const c = (rc === null || rc === undefined || typeof rc === "boolean" || (typeof rc === "string" && rc.trim() === "")) ? NaN : Number(rc);
        if (!Number.isFinite(c) || c <= 0) { bad = true; break; }
        closes.push(c);
      }
      if (bad) continue;
      const len = closes.length;
      const cNow = closes[len - 1];
      let s20 = 0, s60 = 0;
      for (let k = len - 20; k < len; k++) s20 += closes[k];
      for (let k = len - 60; k < len; k++) s60 += closes[k];
      const ma20Now = s20 / 20.0;
      const ma60Now = s60 / 60.0;
      const bias20 = (cNow / ma20Now) - 1.0;
      const ret5 = (cNow / closes[len - 6]) - 1.0;
      const ret20 = (cNow / closes[len - 21]) - 1.0;
      const ret60Skip10 = (closes[len - 11] / closes[len - 61]) - 1.0;

      let aboveCnt = 0;
      for (let off = 0; off < 20; off++) {
        const endK = len - 1 - off;
        let sm = 0;
        for (let k = endK - 19; k <= endK; k++) sm += closes[k];
        if (closes[endK] > (sm / 20.0)) aboveCnt++;
      }
      const pctAboveMa20 = aboveCnt / 20.0;

      const log40 = [];
      for (let k = len - 40; k < len; k++) log40.push(Math.log(closes[k]));
      const smoothTrend = l2OlsSlopeR2(log40);

      const drets = [];
      let sumDr = 0;
      for (let k = len - 60; k < len; k++) {
        const r = (closes[k] / closes[k - 1]) - 1.0;
        drets.push(r);
        sumDr += r;
      }
      const mDr = sumDr / 60.0;
      let varDr = 0;
      for (let k = 0; k < 60; k++) {
        const d = drets[k] - mDr;
        varDr += d * d;
      }
      const vol60 = Math.sqrt(Math.max(0.0, varDr / 60.0)) * Math.sqrt(252.0);
      const antiChaseOk = (bias20 <= 0.15) && (ret5 <= 0.15);
      const trendPoolOk = (cNow > ma60Now) && (ma20Now > ma60Now);
      feats.push({
        symbol: sym,
        name,
        date: String(bars[idx].date || "").slice(0, 10),
        close: Math.round(cNow * 1e4) / 1e4,
        ma20: Math.round(ma20Now * 1e4) / 1e4,
        ma60: Math.round(ma60Now * 1e4) / 1e4,
        bias20: Math.round(bias20 * 1e6) / 1e6,
        ret5: Math.round(ret5 * 1e6) / 1e6,
        ret20: Math.round(ret20 * 1e6) / 1e6,
        ret60_skip10: Math.round(ret60Skip10 * 1e6) / 1e6,
        pct_above_ma20: Math.round(pctAboveMa20 * 1e6) / 1e6,
        smooth_trend: Math.round(smoothTrend * 1e8) / 1e8,
        vol60: Math.round(vol60 * 1e6) / 1e6,
        anti_chase_ok: antiChaseOk,
        trend_pool_ok: trendPoolOk,
      });
    }

    const m4Pool = feats.filter((f) => f.trend_pool_ok);
    const rSmooth = l2PctRanks(m4Pool.map((f) => [f.symbol, f.smooth_trend]), true);
    const rAbove = l2PctRanks(m4Pool.map((f) => [f.symbol, f.pct_above_ma20]), true);
    const rLowvM4 = l2PctRanks(m4Pool.map((f) => [f.symbol, f.vol60]), false);
    const m4Scored = m4Pool.map((f) => Object.assign({}, f, {
      score_m4: Math.round((0.30 * rSmooth[f.symbol] + 0.30 * rAbove[f.symbol] + 0.40 * rLowvM4[f.symbol]) * 1e6) / 1e6,
    })).sort((a, b) => (b.score_m4 !== a.score_m4 ? b.score_m4 - a.score_m4 : (a.symbol < b.symbol ? -1 : 1)));
    const m4BySym = {};
    m4Scored.forEach((row, idx) => { row.rank_m4 = idx + 1; m4BySym[row.symbol] = row; });

    const rPb = l2PctRanks(feats.map((f) => [f.symbol, f.ret20]), false);
    const rMid = l2PctRanks(feats.map((f) => [f.symbol, f.ret60_skip10]), true);
    const rLowvPb = l2PctRanks(feats.map((f) => [f.symbol, f.vol60]), false);
    const pb2Scored = feats.map((f) => Object.assign({}, f, {
      score_pb2: Math.round((0.35 * rPb[f.symbol] + 0.30 * rMid[f.symbol] + 0.35 * rLowvPb[f.symbol]) * 1e6) / 1e6,
    })).sort((a, b) => (b.score_pb2 !== a.score_pb2 ? b.score_pb2 - a.score_pb2 : (a.symbol < b.symbol ? -1 : 1)));
    const pb2BySym = {};
    pb2Scored.forEach((row, idx) => { row.rank_pb2 = idx + 1; pb2BySym[row.symbol] = row; });

    return {
      eval_date: evalDate || (feats.length ? feats[0].date : ""),
      universe_count: feats.length,
      m4_eligible_count: m4Scored.length,
      m4_ranked: m4Scored,
      pb2_ranked: pb2Scored,
      m4_by_sym: m4BySym,
      pb2_by_sym: pb2BySym,
    };
  }

  function generateL2RotationPlan(l1Latest, scores, holdingsA, holdingsB, trancheId) {
    const l1 = Object.assign({}, l1Latest || {});
    const rawTs = l1.target_slots;
    const targetSlots = (rawTs !== null && rawTs !== undefined && !(typeof rawTs === "string" && rawTs.trim() === "") && typeof rawTs !== "boolean" && Number.isFinite(Number(rawTs)))
      ? Math.max(0, Math.min(5, Math.trunc(Number(rawTs))))
      : 3;
    trancheId = (trancheId !== null && trancheId !== undefined && typeof trancheId !== "boolean" && !(typeof trancheId === "string" && trancheId.trim() === "") && Number.isFinite(Number(trancheId)))
      ? (Math.abs(Math.trunc(Number(trancheId))) % 2)
      : 0;
    const tranche = Math.abs(Number(trancheId || 0)) % 2;
    function safeL1Pct(val, fallback) {
      if (val === null || val === undefined || typeof val === "boolean") return fallback;
      if (typeof val === "string" && val.trim() === "") return fallback;
      const fv = Number(val);
      if (!Number.isFinite(fv)) return fallback;
      return Math.max(0.0, Math.min(100.0, fv));
    }
    const defaultEqPct = Math.min(100, Math.max(0, targetSlots * 20));
    const eqFromKey = safeL1Pct(l1.target_equity_pct, null);
    const targetEquityPctF = eqFromKey !== null ? eqFromKey : safeL1Pct(l1.target_pct, defaultEqPct);
    const targetEquityPct = Math.round(targetEquityPctF);
    const cashMmfPct = Math.round(safeL1Pct(l1.cash_mmf_pct, 100.0 - targetEquityPctF));
    const engineBudgetPct = targetEquityPctF / 2.0;
    const ha = (holdingsA || []).map(String);
    const hb = (holdingsB || []).map(String);
    const m4Map = (scores && scores.m4_by_sym) || {};
    const pb2Map = (scores && scores.pb2_by_sym) || {};
    const m4List = (scores && scores.m4_ranked) || [];
    const pb2List = (scores && scores.pb2_ranked) || [];

    function planEngine(engName, holdings, bySym, ranked, rankKey, scoreKey, bufExit, budgetPct) {
      const sells = [];
      const kept = [];
      for (const sym of holdings) {
        const info = bySym[sym];
        if (!info || Number(info[rankKey]) > bufExit) {
          sells.push({
            engine: engName,
            symbol: sym,
            name: info ? info.name : sym,
            rank: info ? Number(info[rankKey]) : null,
            reason: `跌出前${bufExit}缓冲带或破MA60趋势线`,
            limit_guard: "T+1开盘跌停/停牌自动顺延",
          });
        } else {
          kept.push(info);
        }
      }
      kept.sort((a, b) => (Number(a[rankKey]) !== Number(b[rankKey]) ? Number(a[rankKey]) - Number(b[rankKey]) : (a.symbol < b.symbol ? -1 : 1)));
      while (kept.length > targetSlots) {
        const dropped = kept.pop();
        sells.push({
          engine: engName,
          symbol: dropped.symbol,
          name: dropped.name,
          rank: Number(dropped[rankKey]),
          reason: `L1大盘体制控仓至${targetSlots}槽，按排名减仓`,
          limit_guard: "T+1开盘跌停/停牌自动顺延",
        });
      }
      const need = Math.max(0, targetSlots - kept.length);
      const trancheCap = targetSlots > 0 ? (tranche === 0 ? Math.max(1, Math.floor((targetSlots + 1) / 2)) : Math.max(1, Math.floor(targetSlots / 2))) : 0;
      const buyQuota = (holdings.length > 0 && need > 0) ? Math.min(need, trancheCap) : need;
      const keptSyms = new Set(kept.map((x) => x.symbol));
      const buys = [];
      for (const cand of ranked) {
        if (buys.length >= buyQuota) break;
        if (keptSyms.has(cand.symbol)) continue;
        if (!cand.anti_chase_ok) continue;
        buys.push({
          engine: engName,
          symbol: cand.symbol,
          name: cand.name,
          rank: Number(cand[rankKey]),
          score: cand[scoreKey],
          close: cand.close,
          bias20_pct: Math.round(cand.bias20 * 10000) / 100,
          weight_pct: targetSlots > 0 ? Math.round((budgetPct / targetSlots) * 100) / 100 : 0,
          reason: `截面排名前${cand[rankKey]}且满足防追高(乖离≤15%/5日涨≤15%)`,
          limit_guard: "T+1开盘涨停/停牌自动跳过",
        });
        keptSyms.add(cand.symbol);
      }
      const holds = kept.map((x) => ({
        engine: engName,
        symbol: x.symbol,
        name: x.name,
        rank: Number(x[rankKey]),
        score: x[scoreKey],
        close: x.close,
        weight_pct: targetSlots > 0 ? Math.round((budgetPct / targetSlots) * 100) / 100 : 0,
        discipline: "严禁15%提前止盈",
      }));
      return [sells, buys, holds];
    }

    const [sa, ba, ka] = planEngine("M4_龙头轮动", ha, m4Map, m4List, "rank_m4", "score_m4", 15, engineBudgetPct);
    const [sb, bb, kb] = planEngine("PB2_趋势回踩", hb, pb2Map, pb2List, "rank_pb2", "score_pb2", 20, engineBudgetPct);
    return {
      eval_date: (scores && scores.eval_date) || l1.date || "",
      l1_regime: l1,
      tranche_id: tranche,
      tranche_label: tranche === 0 ? "奇数周 A 批错峰调仓（半数槽位）" : "偶数周 B 批错峰调仓（半数槽位）",
      target_slots_per_engine: targetSlots,
      target_equity_pct: targetEquityPct,
      cash_mmf_pct: cashMmfPct,
      mmf_annual_yield_pct: 1.5,
      sell_orders: sa.concat(sb),
      buy_orders: ba.concat(bb),
      hold_orders: ka.concat(kb),
      top_m4: m4List.slice(0, 10),
      top_pb2: pb2List.slice(0, 10),
      discipline_note: "严禁人工赚15%提前止盈或主观跳过买点；闲置资金默认转入场内货基/国债逆回购（1.5%基准）。",
    };
  }


  function attachL1MarketFlags(bars, hs300Bars, cybBars) {
    if (!Array.isArray(bars)) return bars;
    function ma60Flags(ibars) {
      const m = new Map();
      if (!Array.isArray(ibars) || ibars.length < 60) return m;
      const hs = ibars.filter((b) => Number(b && b.close || 0) > 0)
        .slice()
        .sort((a, b) => String(a.date || "").slice(0, 10).localeCompare(String(b.date || "").slice(0, 10)));
      const cs = hs.map((b) => Number(b.close));
      for (let i = 59; i < hs.length; i++) {
        let s = 0;
        for (let k = i - 59; k <= i; k++) s += cs[k];
        m.set(String(hs[i].date || "").slice(0, 10), cs[i] > (s / 60.0));
      }
      return m;
    }
    const f300 = ma60Flags(hs300Bars);
    const fcyb = ma60Flags(cybBars);
    const lastKey = (m) => { let lk = ""; for (const k of m.keys()) if (k > lk) lk = k; return lk; };
    const d300Last = lastKey(f300);
    const dcybLast = lastKey(fcyb);
    const ffill = (m, ld, td) => {
      if (m.has(td)) return m.get(td);
      if (ld && td > ld) {
        const diffDays = (Date.parse(td + "T00:00:00Z") - Date.parse(ld + "T00:00:00Z")) / 86400000;
        if (Number.isFinite(diffDays) && diffDays >= 0 && diffDays <= 3) return m.get(ld);
      }
      return undefined;
    };
    return bars.map((b) => {
      const d = String(b && b.date || "").slice(0, 10);
      const nb = Object.assign({}, b);
      const v300 = ffill(f300, d300Last, d);
      const vcyb = ffill(fcyb, dcybLast, d);
      if (v300 !== undefined) nb.mkt_hs300_above_ma60 = v300;
      if (vcyb !== undefined) nb.mkt_cyb_above_ma60 = vcyb;
      return nb;
    });
  }


  function computeRangeStats(ind, opts = {}) {
    const fullBars = ind && Array.isArray(ind.bars) ? ind.bars : (Array.isArray(ind) ? ind : []);
    if (!fullBars || fullBars.length < 2) {
      return { ok: false, error: "K线数据不足，无法进行区间测算" };
    }
    const dates = fullBars.map((b) => String((b && b.date) || "").slice(0, 10));
    let sd = String(opts.start_date || opts.startDate || "").trim().slice(0, 10);
    let ed = String(opts.end_date || opts.endDate || "").trim().slice(0, 10);
    if (sd && ed && sd > ed) { const tmp = sd; sd = ed; ed = tmp; }
    let sIdx = 0;
    if (sd) {
      let found = -1;
      for (let i = 0; i < dates.length; i += 1) { if (dates[i] >= sd) { found = i; break; } }
      sIdx = found >= 0 ? found : Math.max(0, fullBars.length - 2);
    }
    let eIdx = fullBars.length - 1;
    if (ed) {
      let found = -1;
      for (let i = fullBars.length - 1; i >= 0; i -= 1) { if (dates[i] <= ed) { found = i; break; } }
      eIdx = found >= 0 ? found : sIdx;
    }
    if (eIdx < sIdx) { const tmp = sIdx; sIdx = eIdx; eIdx = tmp; }
    if (sIdx === eIdx && fullBars.length >= 2) {
      if (sIdx > 0) sIdx -= 1; else eIdx = Math.min(fullBars.length - 1, eIdx + 1);
    }
    const seg = fullBars.slice(sIdx, eIdx + 1);
    const finPos = (v) => { const n = Number(v); return (Number.isFinite(n) && n > 0) ? n : null; };
    let basePx = sIdx > 0 ? finPos(fullBars[sIdx - 1].close) : (finPos(seg[0].open) || finPos(seg[0].close));
    if (basePx === null) basePx = finPos(seg[0].close) || 1;
    let lastValidClose = null;
    const _rsCode = String(opts.code || (ind && ind.code) || "").trim();
    const _rsAssetType = String(opts.asset_type || opts.assetType || "stock").toLowerCase();
    const _rsRegion = String(opts.region || "").toUpperCase();
    const _rsCodeU = _rsCode.toUpperCase();
    const _isCryptoRange = _rsAssetType === "crypto" || _rsRegion === "CRYPTO" || /^CRYPTO\./i.test(_rsCodeU) || /-(?:USD|USDT|USDC)$/.test(_rsCodeU) || seg.some((x) => String((x && x.volume_unit) || "").toLowerCase() === "coin");
    let isCnRange;
    if (_isCryptoRange || _rsAssetType === "hk" || _rsAssetType === "us") {
      isCnRange = false;
    } else if (_rsRegion === "CN") {
      isCnRange = true;
    } else if (_rsRegion === "HK" || _rsRegion === "US" || _rsRegion === "INDEX") {
      isCnRange = false;
    } else if (/^(SH|SZ|BJ)[._-]?\d{6}$/.test(_rsCodeU) || /^\d{6}\.(SH|SZ|BJ)$/.test(_rsCodeU) || /^[01]\.\d{6}$/.test(_rsCodeU)) {
      isCnRange = true;
    } else {
      const _isHkUsCode = /^(100|105|106|107|116|124)\./.test(_rsCodeU) || /\.(HK|US)$/.test(_rsCodeU) || /^HK[._-]?\d{1,5}$/.test(_rsCodeU) || /^\d{5}$/.test(_rsCodeU) || /^[A-Z]/.test(_rsCodeU);
      isCnRange = !_isHkUsCode;
    }
    const rangeVolUnit = _isCryptoRange ? "coin" : (isCnRange ? "lot" : "share");
    let minPx = Infinity, maxPx = -Infinity, totVol = 0, totAmt = 0, closeSum = 0, closeCnt = 0;
    let pkB = basePx, bhMdd = 0;
    for (let i = 0; i < seg.length; i += 1) {
      const b = seg[i];
      const lo = finPos(b.low) || finPos(b.close) || 0;
      const hi = finPos(b.high) || finPos(b.close) || 0;
      const cl = finPos(b.close) || 0;
      if (lo > 0 && lo < minPx) minPx = lo;
      if (hi > 0 && hi > maxPx) maxPx = hi;
      if (cl > 0) {
        lastValidClose = cl;
        closeSum += cl; closeCnt += 1;
        if (cl > pkB) pkB = cl;
        const ddv = pkB > 0 ? ((cl / pkB) - 1) * 100 : 0;
        if (ddv < bhMdd) bhMdd = ddv;
      }
      const bv = Number(b.volume || 0);
      const ba = Number(b.amount || 0);
      const bUnit = String(b.volume_unit || "").toLowerCase();
      if (Number.isFinite(bv) && bv > 0) {
        totVol += (isCnRange && bUnit === "share") ? (bv / 100) : bv;
        if (Number.isFinite(ba) && ba > 0) totAmt += ba;
      }
    }
    const endClose = finPos(seg[seg.length - 1].close) || lastValidClose || basePx;
    if (!Number.isFinite(minPx)) minPx = endClose;
    if (!Number.isFinite(maxPx)) maxPx = endClose;
    let avgPx = closeCnt > 0 ? (closeSum / closeCnt) : endClose;
    if (totAmt > 0 && totVol > 0) {
      let vwap = rangeVolUnit === "lot" ? (totAmt / (totVol * 100)) : (totAmt / totVol);
      if (!(vwap >= minPx * 0.5 && vwap <= maxPx * 1.5)) vwap = rangeVolUnit === "lot" ? (totAmt / totVol) : (totAmt / (totVol * 100));
      if (vwap >= minPx * 0.5 && vwap <= maxPx * 1.5) avgPx = vwap;
    }
    const ampPct = basePx > 0 ? r2(((maxPx - minPx) / basePx) * 100) : 0;
    const chgPct = basePx > 0 ? r2(((endClose / basePx) - 1) * 100) : 0;

    const code = String(opts.code || (ind && ind.code) || "");
    const name = String(opts.name || "");
    const assetType = String(opts.asset_type || opts.assetType || "stock");
    const is20 = is20cmCode(code);
    const hs300Bars = opts.hs300Bars || opts.hs300_bars || null;
    const cybBars = opts.cybBars || opts.cyb_bars || null;
    const idxBars = (is20 && Array.isArray(cybBars) && cybBars.length) ? cybBars : (Array.isArray(hs300Bars) ? hs300Bars : []);
    const idxLabel = (is20 && Array.isArray(cybBars) && cybBars.length) ? "创业板指" : "沪深300";
    let mktChgPct = null;
    if (idxBars.length) {
      const ibs = idxBars.filter((b) => Number(b && b.close || 0) > 0).slice()
        .sort((a, b) => String(a.date || "").slice(0, 10).localeCompare(String(b.date || "").slice(0, 10)));
      const d0 = dates[sIdx], d1 = dates[eIdx];
      let bPre = null, bEnd = null;
      for (let i = 0; i < ibs.length; i += 1) {
        const bd = String(ibs[i].date || "").slice(0, 10);
        if (bd < d0) bPre = ibs[i];
        if (bd <= d1) bEnd = ibs[i];
      }
      if (!bPre) bPre = ibs.find((b) => String(b.date || "").slice(0, 10) >= d0) || null;
      if (bPre && bEnd && Number(bPre.close) > 0) {
        mktChgPct = r2(((Number(bEnd.close) / Number(bPre.close)) - 1) * 100);
      }
    }

    const pNorm = normalizeParams(opts.params || {});
    let effPrimary = normalizeMode(opts.primaryMode || opts.primary_mode || opts.mode || "s1_vol_tgt");
    if (effPrimary === "auto_best") effPrimary = "s1_vol_tgt";
    const allModes = ["d14a", "s1_vol_tgt", "v3_b"];
    const stratList = [];
    let bhRetFinal = chgPct;
    const indObj = (ind && Array.isArray(ind.bars)) ? ind : computeIndicators(fullBars, pNorm, { code });
    const rangeCap = (opts.initialCapital !== undefined && opts.initialCapital !== null && opts.initialCapital !== "")
      ? opts.initialCapital
      : ((opts.initial_capital !== undefined && opts.initial_capital !== null && opts.initial_capital !== "") ? opts.initial_capital : pNorm.initial_capital);
    const rangeRegion = opts.region || (ind && ind.region) || "";
    for (let mi = 0; mi < allModes.length; mi += 1) {
      const mId = allModes[mi];
      const bt = runBacktest(indObj, mId, pNorm, "custom", dates[sIdx], dates[eIdx], {
        includeSeries: false,
        forceStartIdx: sIdx,
        forceEndIdx: eIdx,
        closeAtEnd: true,
        code,
        name,
        assetType,
        region: rangeRegion,
        hs300Bars,
        cybBars,
        initialCapitalOverride: rangeCap,
        initialCapital: rangeCap,
        initial_capital: rangeCap,
        limitPct: opts.limitPct !== undefined ? opts.limitPct : opts.limit_pct,
        isIndex: opts.isIndex !== undefined ? opts.isIndex : opts.is_index,
        lotSize: opts.lotSize !== undefined ? opts.lotSize : opts.lot_size,
        stopMultScale: opts.stopMultScale !== undefined ? opts.stopMultScale : opts.stop_mult_scale,
      });
      const mt = (bt && bt.metrics) || {};
      const trList = (bt && bt.trades) || [];
      if (mi === 0 && mt.benchmark_return_pct != null && Number.isFinite(Number(mt.benchmark_return_pct))) {
        bhRetFinal = r2(Number(mt.benchmark_return_pct));
      }
      const entryDates = new Set();
      const exitOpenDates = new Set();
      const fullHoldDates = new Set();
      const trSpans = new Map();
      for (let ti = 0; ti < trList.length; ti += 1) {
        const edT = String(trList[ti].entry_date || "").slice(0, 10);
        const xdT = String(trList[ti].exit_date || "").slice(0, 10);
        if (!edT || !xdT) continue;
        const isForcedExit = Boolean(trList[ti].forced);
        const prevSp = trSpans.get(edT);
        if (!prevSp || xdT > prevSp[0] || (xdT === prevSp[0] && !prevSp[1] && isForcedExit)) {
          trSpans.set(edT, [xdT, isForcedExit]);
        }
      }
      for (const [edT, [xdT, isForcedExit]] of trSpans.entries()) {
        entryDates.add(edT);
        if ((!isForcedExit) && xdT > edT) {
          exitOpenDates.add(xdT);
        }
        for (let k = sIdx; k <= eIdx; k += 1) {
          const bD = dates[k];
          if (edT < bD && bD < xdT) {
            fullHoldDates.add(bD);
          } else if (isForcedExit && xdT > edT && bD === xdT) {
            fullHoldDates.add(bD);
          }
        }
      }
      let redFac = 1.0, blueFac = 1.0;
      for (let k = sIdx; k <= eIdx; k += 1) {
        const dK = dates[k];
        let oCur = Number(fullBars[k].open || 0);
        const cCur = Number(fullBars[k].close || 0);
        if (oCur <= 0) oCur = cCur;
        const cPrv = k > 0 ? Number(fullBars[k - 1].close || 0) : oCur;
        if (!(Number.isFinite(cCur) && cCur > 0 && Number.isFinite(cPrv) && cPrv > 0 && Number.isFinite(oCur) && oCur > 0)) continue;
        const isEnt = entryDates.has(dK);
        const isExt = exitOpenDates.has(dK);
        if (isEnt && isExt) {
          redFac *= (oCur / cPrv) * (cCur / oCur);
        } else if (isEnt) {
          blueFac *= (oCur / cPrv);
          redFac *= (cCur / oCur);
        } else if (isExt) {
          redFac *= (oCur / cPrv);
          blueFac *= (cCur / oCur);
        } else if (fullHoldDates.has(dK)) {
          redFac *= (cCur / cPrv);
        } else {
          blueFac *= (cCur / cPrv);
        }
      }
      const totR = r2(Number(mt.total_return_pct || 0));
      stratList.push({
        mode: mId,
        mode_label: MODE_LABELS[mId] || mId,
        total_return_pct: totR,
        excess_return_pct: r2(totR - bhRetFinal),
        trade_count: Number(mt.trade_count || 0),
        wins: Number(mt.wins || 0),
        losses: Number(mt.losses || 0),
        win_rate_pct: mt.win_rate_pct != null ? mt.win_rate_pct : null,
        profit_factor: mt.profit_factor != null ? mt.profit_factor : null,
        max_drawdown_pct: r2(Number(mt.max_drawdown_pct || 0)),
        avg_hold_days: Number(mt.avg_hold_days || 0),
        exposure_pct: Math.round(Number(mt.exposure_pct || 0) * 10) / 10,
        holding_cum_pct: r2((redFac - 1) * 100),
        cash_avoided_pct: r2((blueFac - 1) * 100),
        has_open_position: Boolean(mt.has_open_position),
        trades: trList.slice(-20).map((t) => ({
          entry_date: t.entry_date,
          exit_date: t.exit_date,
          entry_price: t.entry_price,
          exit_price: t.exit_price,
          net_return_pct: t.net_return_pct,
          hold_days: t.hold_days,
          partial: Boolean(t.partial),
          forced: Boolean(t.forced),
        })),
      });
    }
    const primaryObj = stratList.find((x) => x.mode === effPrimary) || stratList[0];
    return {
      ok: true,
      secid: code,
      name,
      primary_mode: effPrimary,
      market: {
        start_date: dates[sIdx],
        end_date: dates[eIdx],
        start_index: sIdx,
        end_index: eIdx,
        bar_count: seg.length,
        low: rPrice(minPx),
        high: rPrice(maxPx),
        avg_price: rPrice(avgPx),
        total_volume_lots: r2(totVol),
        total_volume: rangeVolUnit === "coin" ? Number(totVol.toFixed(4)) : r2(totVol),
        volume_unit: rangeVolUnit,
        total_amount: r2(totAmt),
        amplitude_pct: ampPct,
        change_pct: chgPct,
        benchmark_return_pct: bhRetFinal,
        benchmark_max_drawdown_pct: r2(bhMdd),
        market_index_label: idxLabel,
        market_index_change_pct: mktChgPct,
        prev_start_date: sIdx > 0 ? dates[sIdx - 1] : null,
        next_start_date: (sIdx + 1) < eIdx ? dates[sIdx + 1] : null,
        prev_end_date: (eIdx - 1) > sIdx ? dates[eIdx - 1] : null,
        next_end_date: (eIdx + 1) < dates.length ? dates[eIdx + 1] : null,
      },
      primary: primaryObj,
      strategies: stratList,
      buy_hold: {
        mode: "buy_hold",
        mode_label: "一直持仓",
        total_return_pct: bhRetFinal,
        excess_return_pct: 0.0,
        trade_count: 1,
        win_rate_pct: null,
        profit_factor: null,
        max_drawdown_pct: r2(bhMdd),
        exposure_pct: 100.0,
      },
    };
  }


  // =========================================================================
  // v18.4.11 Phase 1 (R2 Hardened): Dual-Platform 0-Diff Strategy & Portfolio Engines (JS)
  // =========================================================================
  const V14_SMART_STATES = [
    "WAIT_FLAT", "PLAN_BUY_T1", "LIMIT_UP_BLOCKED", "HOLD_PROFIT_OR_NORMAL",
    "T1_LOCKED_TODAY", "PLAN_SELL_T1", "LIMIT_DOWN_LOCKED", "SUSPENDED",
    "COOLDOWN", "DEFENSE_HEDGE", "CAPITAL_FIT_WARN", "IPO_FALLBACK_D14A",
  ];

  const V14_CORE_ETF_LIST = [
    { code: "sh510300", name: "沪深300ETF", role: "equity" },
    { code: "sh510500", name: "中证500ETF", role: "equity" },
    { code: "sz159915", name: "创业板ETF", role: "equity" },
    { code: "sh588000", name: "科创50ETF", role: "equity" },
    { code: "sh510880", name: "红利ETF", role: "equity" },
    { code: "sh512100", name: "中证1000ETF", role: "equity" },
    { code: "sh512010", name: "医药ETF", role: "equity" },
    { code: "sh512492", name: "半导体ETF", role: "equity" },
    { code: "sh512660", name: "军工ETF", role: "equity" },
    { code: "sh515790", name: "光伏ETF", role: "equity" },
    { code: "sh512880", name: "证券ETF", role: "equity" },
    { code: "sh518880", name: "黄金ETF", role: "gold" },
  ];

  const V14_ACTION_CN = {
    BUY: "计划次日买",
    SELL: "计划次日卖",
    HOLD: "继续持有",
    WAIT: "空仓观望",
  };

  function v14AsciiCmp(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
  }

  function v14SafePosNum(v) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean" || typeof v === "object") return null;
    const n = Number(v);
    return (Number.isFinite(n) && n > 0) ? n : null;
  }

  function v14SafeFinNum(v) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean" || typeof v === "object") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function v14IsBarSuspended(b) {
    if (!b) return false;
    const vol = v14SafeFinNum(b.volume) || 0;
    const o = v14SafeFinNum(b.open) || 0, h = v14SafeFinNum(b.high) || 0, l = v14SafeFinNum(b.low) || 0, c = v14SafeFinNum(b.close) || 0;
    const tol = Math.max(1e-30, 1e-6 * Math.abs(c));
    return vol <= 0 && Math.abs(h - l) <= tol && Math.abs(o - c) <= tol;
  }

  function v14CausalMa120(bars, ind) {
    const n = bars.length;
    const out = new Array(n).fill(null);
    let s = 0;
    for (let i = 0; i < n; i++) {
      const c = v14SafePosNum(bars[i].close) || 0;
      s += c;
      if (i >= 120) s -= (v14SafePosNum(bars[i - 120].close) || 0);
      if (i >= 119) {
        const iv = (ind && ind.ma120 && Number.isFinite(ind.ma120[i]) && ind.ma120[i] > 0) ? ind.ma120[i] : (s / 120.0);
        out[i] = iv;
      }
    }
    return out;
  }

  function v14CausalInvVolScale(bars, ind) {
    const n = bars.length;
    const raw = new Array(n).fill(1.0);
    for (let i = 0; i < n; i++) {
      const c = v14SafePosNum(bars[i].close);
      const atr = (ind && ind.atr14 && Number.isFinite(ind.atr14[i]) && ind.atr14[i] > 0) ? ind.atr14[i] : v14SafePosNum(bars[i].atr);
      const atrPct = (atr !== null && c !== null) ? Math.max(atr / c, 0.005) : 0.025;
      let val = 0.038 / atrPct;
      if (val < 0.60) val = 0.60;
      else if (val > 1.00) val = 1.00;
      raw[i] = val;
    }
    const smooth = new Array(n).fill(1.0);
    for (let i = 0; i < n; i++) {
      const j0 = Math.max(0, i - 4);
      let s = 0;
      for (let j = j0; j <= i; j++) s += raw[j];
      smooth[i] = s / (i - j0 + 1);
    }
    return smooth;
  }

  function v14CleanCode(code) {
    const raw = String(code || "").trim();
    const noSfx = raw.replace(/\.(sh|sz|bj|hk|us|ss)$/i, "");
    return noSfx.replace(/^(?:(?:sh|sz|bj|hk)(?=\d)|\d+\.)/i, "");
  }

  function v14LotRules(code, assetType, isIndex) {
    const at = String(assetType || "stock").toLowerCase();
    const raw = String(code || "").trim().toUpperCase();
    const c = v14CleanCode(raw);
    if (isIndex || at === "index" || /^(100|124)\./.test(raw) || raw === "1.000300" || raw === "0.399006" || raw === "0.899050" || raw === "1.000001" || raw === "1.000905" || raw === "1.000852") {
      return { lotSize: 1, minShares: 1 };
    }
    if (at === "crypto" || raw.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(c)) {
      return { lotSize: 1e-4, minShares: 1e-4 };
    }
    if (at === "hk" || raw.startsWith("116.") || /^HK\d/.test(raw) || raw.endsWith(".HK") || /^\d{5}$/.test(c)) {
      const lot = getHkLotSize(c);
      return { lotSize: lot, minShares: lot };
    }
    const isCnSfxL = /\.(SH|SS|SZ|BJ)$/.test(raw) || /^(SH|SZ|BJ)\d/.test(raw);
    if (!isCnSfxL && (at === "us" || /^(105|106|107)\./.test(raw) || raw.endsWith(".US") || /^[A-Za-z]/.test(c))) {
      return { lotSize: 1, minShares: 1 };
    }
    if (at === "bond") {
      return { lotSize: 10, minShares: 10 };
    }
    if (at === "etf" || at === "fund" || /^(51|52|53|56|58|15|50|16|180)/.test(c)) {
      return { lotSize: 100, minShares: 100 };
    }
    if (/^\d{6}$/.test(c) && /^(11|12)/.test(c)) {
      return { lotSize: 10, minShares: 10 };
    }
    if (/^(688|689)/.test(c)) return { lotSize: 1, minShares: 200 };
    if (/^(8|4|920)/.test(c)) return { lotSize: 1, minShares: 100 };
    return { lotSize: 100, minShares: 100 };
  }

  function v14CostRates(assetType, p, side, code, name) {
    const at = String(assetType || "stock").toLowerCase();
    const raw = String(code || "").trim().toUpperCase();
    const c = v14CleanCode(raw);
    const nm = String(name || "").toUpperCase();
    const isCnSfx0 = /^(SH|SZ|BJ)\d/.test(raw) || /\.(SH|SS|SZ|BJ)$/.test(raw);
    const isNonCn0 = at === "index" || at === "us" || at === "hk" || at === "crypto" || raw.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(c) || /^(100|105|106|107|116|124)\./.test(raw) || raw.endsWith(".HK") || raw.endsWith(".US") || /^\d{5}$/.test(c) || (!isCnSfx0 && /^[A-Za-z]/.test(c));
    const isCnEtfCode = !isNonCn0 && /^\d{6}$/.test(c) && (/^(?:51|56|58)\d{4}$/.test(c) || /^159\d{3}$/.test(c));
    const defBps = (at === "fund" || at === "etf" || isCnEtfCode) ? 5.0 : 15.0;
    const rawBps = (p && p.cost_bps !== undefined && p.cost_bps !== null && p.cost_bps !== "") ? Number(p.cost_bps) : defBps;
    const baseBps = (Number.isFinite(rawBps) ? Math.max(0, rawBps) : defBps) / 10000.0;
    if (baseBps === 0.0) return 0.0;
    if (at === "index" || at === "us" || at === "crypto" || at === "fund" || at === "etf" || isCnEtfCode || raw.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(c)) {
      return baseBps;
    }
    const isHk = at === "hk" || raw.startsWith("116.") || /^HK\d/.test(raw) || raw.endsWith(".HK") || /^\d{5}$/.test(c);
    if (isHk) {
      const padded = c.replace(/\D/g, "").padStart(5, "0");
      if (["02800", "03033", "02828", "03067", "03188", "02822"].includes(padded) || nm.includes("ETF")) return baseBps;
      return baseBps + 0.0010;
    }
    if (String(side || "buy").toLowerCase() === "sell") {
      const isCnSfx = /^(SH|SZ|BJ)\d/.test(raw) || /\.(SH|SS|SZ|BJ)$/.test(raw);
      if (!isCnSfx && (/^(105|106|107)\./.test(raw) || raw.endsWith(".US") || /[A-Za-z]/.test(c))) {
        return baseBps;
      }
      if (/^\d{6}$/.test(c) && (/^(50|51|56|58|589|15|16|52|53|180|11|12)/.test(c) || nm.includes("ETF"))) {
        return baseBps;
      }
      return baseBps + 0.0005;
    }
    return baseBps;
  }

  function v14LimitPct(code, assetType, name, isIndex) {
    const at = String(assetType || "stock").toLowerCase();
    const raw = String(code || "").trim().toUpperCase();
    const c = v14CleanCode(raw);
    if (isIndex || at === "us" || at === "hk" || at === "index" || at === "crypto" || raw.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(c) || /^(100|105|106|107|116|124)\./.test(raw) || raw.endsWith(".HK") || raw.endsWith(".US") || /^\d{5}$/.test(c) || /^[A-Za-z]/.test(c)) return 0.0;
    if (raw === "1.000300" || raw === "0.399006" || raw === "0.899050" || raw === "1.000001" || raw === "1.000905" || raw === "1.000852") return 0.0;
    if (/^(?:SH|1\.)000\d{3}$/.test(raw) || /^000\d{3}\.(?:SH|SS)$/.test(raw) || /^(?:SH|1\.)930\d{3}$/.test(raw) || /^(?:399|899|980)\d{3}$/.test(c)) return 0.0;
    if (/^(688|689|300|301|302|588|589)/.test(c)) return 0.20;
    if (/^\d{6}$/.test(c) && /^(11|12)/.test(c)) return 0.20;
    const etf20 = ["159915", "159949", "159952", "159967", "159977", "159607", "159681", "159781", "159782", "159783", "159786", "159787", "159788", "159789", "159790", "159792"];
    if (etf20.includes(c) || ((at === "fund" || at === "etf") && /(科创|创业|双创)/.test(String(name || "")))) return 0.20;
    if (/^(92|43|83|87)/.test(c)) return 0.30;
    if (at !== "fund" && at !== "etf" && /^(?:S\*ST|\*ST|SST|ST(?=[^A-Z]|$))/i.test(String(name || "").trim())) return 0.05;
    return 0.10;
  }

  function v14IsT0Asset(code, assetType) {
    const at = String(assetType || "stock").toLowerCase();
    const raw = String(code || "").trim().toUpperCase();
    const c = v14CleanCode(raw);
    if (at === "us" || at === "hk" || at === "crypto" || at === "index" || at === "bond") return true;
    if (/^(100|105|106|107|116|124)\./.test(raw) || /^HK\d/.test(raw) || raw.startsWith("CRYPTO.") || raw.endsWith(".HK") || raw.endsWith(".US")) return true;
    const isCnSfx = /\.(SH|SS|SZ|BJ)$/.test(raw) || /^(SH|SZ|BJ)\d/.test(raw);
    if (/-(?:USD|USDT|USDC)$/.test(c) || /^\d{5}$/.test(c) || (!isCnSfx && /^[A-Za-z]/.test(c))) return true;
    if (at !== "fund" && at !== "etf" && at !== "index" && /^\d{6}$/.test(c) && /^(11|12)/.test(c)) return true;
    return false;
  }

  function v14ComputeInstMetrics(equityCurve, trades, annualReturnPct, maxDrawdownPct, trials, exposureDays) {
    const eq = equityCurve || [];
    const vals = [];
    for (let i = 0; i < eq.length; i++) {
      const fv = Number(eq[i] && eq[i].equity);
      if (Number.isFinite(fv) && fv > 0) vals.push(fv);
    }
    const rets = [];
    for (let i = 1; i < vals.length; i++) {
      if (vals[i - 1] > 0) rets.push(vals[i] / vals[i - 1] - 1.0);
    }
    const n = rets.length;
    const rfDaily = 0.02 / 252.0;
    const tr = Math.max(1, trials || 12);
    let sharpe = null, sortino = null, dsrProb = null;
    if (n >= 20) {
      let meanR = 0;
      for (let i = 0; i < n; i++) meanR += rets[i];
      meanR /= n;
      let meanEx = 0;
      for (let i = 0; i < n; i++) meanEx += (rets[i] - rfDaily);
      meanEx /= n;
      let varSum = 0;
      for (let i = 0; i < n; i++) {
        const d = rets[i] - meanR;
        varSum += d * d;
      }
      const varR = varSum / Math.max(n - 1, 1);
      const stdR = varR > 0 ? Math.sqrt(varR) : 0.0;
      if (exposureDays !== undefined && exposureDays !== null && exposureDays === 0) {
        sharpe = 0.0;
        dsrProb = null;
      } else if (stdR > 1e-8) {
        const srDaily = meanEx / stdR;
        sharpe = r2(Math.max(-10.0, Math.min(10.0, srDaily * Math.sqrt(252.0))));
        const _normPpf = (pRaw) => {
          const pp = Math.min(1 - 1e-12, Math.max(1e-12, pRaw));
          const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
          const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
          const c = [-7.784894002430293e-3, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
          const d = [7.784695709041462e-3, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
          const pl = 0.02425, ph = 1 - pl;
          if (pp < pl) { const q = Math.sqrt(-2 * Math.log(pp)); return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1); }
          if (pp <= ph) { const q = pp - 0.5, r = q * q; return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1); }
          const q = Math.sqrt(-2 * Math.log(1 - pp)); return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);
        };
        const _normCdf = (x) => {
          const z = x / Math.SQRT2, sg = z < 0 ? -1 : 1, ax = Math.abs(z), t = 1 / (1 + 0.3275911 * ax);
          const erf = sg * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax));
          return 0.5 * (1 + erf);
        };
        const euler = 0.5772156649;
        const sr0Annual = tr > 1 ? 0.5 * ((1 - euler) * _normPpf(1 - 1 / tr) + euler * _normPpf(1 - 1 / (tr * Math.E))) : 0;
        const sr0Daily = sr0Annual / Math.sqrt(252.0);
        let m3 = 0, m4 = 0;
        for (let i = 0; i < n; i++) { const df = rets[i] - meanR; m3 += df * df * df; m4 += df * df * df * df; }
        const skew = stdR > 1e-10 ? (m3 / n) / (stdR ** 3) : 0.0;
        const kurt = Math.min(20.0, Math.max(1.0, stdR > 1e-10 ? (m4 / n) / (stdR ** 4) : 3.0));
        const denomSq = Math.max(1e-6, 1.0 - skew * srDaily + ((kurt - 1.0) / 4.0) * (srDaily * srDaily));
        const zDsr = ((srDaily - sr0Daily) * Math.sqrt(Math.max(n - 1, 1))) / Math.sqrt(denomSq);
        dsrProb = Math.round(_normCdf(Math.max(-8.0, Math.min(8.0, zDsr))) * 1000.0) / 10.0;
      } else if (meanEx > 1e-10) {
        sharpe = 10.0; dsrProb = 99.9;
      } else if (meanEx < -1e-10) {
        sharpe = -10.0; dsrProb = 0.1;
      } else {
        sharpe = 0.0;
      }
      if (exposureDays !== undefined && exposureDays !== null && exposureDays === 0) {
        sortino = 0.0;
      } else if (stdR <= 1e-8) {
        sortino = meanEx > 1e-10 ? 15.0 : (meanEx < -1e-10 ? -15.0 : 0.0);
      } else {
        let downSq = 0;
        for (let i = 0; i < n; i++) if (rets[i] < 0) downSq += rets[i] * rets[i];
        const downStd = downSq > 0 ? Math.sqrt(downSq / n) : 0.0;
        if (downStd > 1e-10) sortino = r2(Math.max(-15.0, Math.min(15.0, (meanEx / downStd) * Math.sqrt(252.0))));
        else if (meanEx > 1e-10) sortino = 15.0;
        else sortino = 0.0;
      }
    }
    let calmar = null;
    if (vals.length >= 20 && annualReturnPct !== null && annualReturnPct !== undefined && maxDrawdownPct !== null && maxDrawdownPct !== undefined) {
      const annF = Number(annualReturnPct), mddAbs = Math.abs(Number(maxDrawdownPct));
      if (Number.isFinite(annF) && Number.isFinite(mddAbs)) {
        calmar = r2(Math.max(-20.0, Math.min(20.0, annF / Math.max(1.0, mddAbs))));
      }
    }
    return {
      sharpe_ratio: sharpe,
      sharpe: sharpe,
      sortino_ratio: sortino,
      sortino: sortino,
      calmar_ratio: calmar,
      calmar: calmar,
      dsr_prob_pct: dsrProb,
      dsr_trials: tr,
    };
  }

  function v14CalcCausalScore(action, ind, idx, close) {
    let sc = 50.0;
    const rsrs = (ind && ind.rsrsRight && Number.isFinite(ind.rsrsRight[idx])) ? ind.rsrsRight[idx] : null;
    const ser = (ind && ind.ser20 && Number.isFinite(ind.ser20[idx])) ? ind.ser20[idx] : null;
    const ma20 = (ind && ind.ma20 && Number.isFinite(ind.ma20[idx])) ? ind.ma20[idx] : null;
    const bias20 = (ind && ind.bias20 && Number.isFinite(ind.bias20[idx])) ? ind.bias20[idx] : null;
    const rsi = (ind && ind.rsi14 && Number.isFinite(ind.rsi14[idx])) ? ind.rsi14[idx] : null;
    if (rsrs !== null) sc += rsrs * 18.0;
    if (ser !== null) sc += ser * 20.0;
    if (ma20 !== null && ma20 > 0) sc += (close > ma20 ? 10.0 : -10.0);
    if (bias20 !== null && bias20 > 0.18) sc -= 12.0;
    if (rsi !== null && rsi > 78.0) sc -= 8.0;
    sc = Math.max(5.0, Math.min(98.0, sc));
    if (action === "SELL") sc = Math.min(35.0, sc);
    else if (action === "WAIT") sc = Math.min(68.0, sc);
    else sc = Math.max(58.0, sc);
    return Math.round(sc);
  }

  function buildSmartSignalV14({ sig, bars, mode = "d14a", position = null, pending = null, deferredExits = [], skippedEntries = [], cooldownLeft = 0, positionPct = 100.0, ipoFallback = false, code = "", assetType = "stock" } = {}) {
    const action = String((sig && sig.action) || "WAIT").toUpperCase();
    const actionCn = V14_ACTION_CN[action] || "空仓观望";
    const pre = (sig && sig.pre_levels) || {};
    const stopPx = v14SafePosNum(pre.stop_price !== undefined && pre.stop_price !== null ? pre.stop_price : pre.stop_ref);
    const distStop = v14SafeFinNum(pre.dist_stop_pct);
    const lastBar = (bars && bars.length) ? bars[bars.length - 1] : null;
    const lastDate = lastBar ? String(lastBar.date || "") : "";
    const lastSusp = v14IsBarSuspended(lastBar);
    const mLabel = MODE_LABELS[mode] || mode;
    const defList = Array.isArray(deferredExits) ? deferredExits : [];
    const skipList = Array.isArray(skippedEntries) ? skippedEntries : [];
    const pendSide = (pending && typeof pending === "object") ? String(pending.side || "").toUpperCase() : "";
    const _wObj = (sig && sig.weather && typeof sig.weather === "object") ? sig.weather : {};
    const _wAlign = String(_wObj.alignment || "");
    const _wScore = (_wObj.score !== undefined && _wObj.score !== null && Number.isFinite(Number(_wObj.score))) ? Math.round(Number(_wObj.score)) : null;
    const _wIcon = String(_wObj.icon || "");
    const _wLbl = String(_wObj.label || "");
    const _wShort = _wLbl.includes("·") ? _wLbl.split("·").pop().trim() : _wLbl;
    const _wPill = (_wScore !== null && _wShort) ? `${_wIcon} 个股天气 ${_wScore}分 · ${_wShort}` : "";
    const _wMeta = { weather_alignment: _wAlign, weather_score: _wScore, weather_pill: _wPill, caution_breakout: _wAlign === "caution_breakout" };

    if (lastSusp) {
      return Object.assign({
        state_code: "SUSPENDED",
        badge_label: "停牌冻结",
        headline: "标的停牌中 · 信号冻结待复牌",
        plain_reason: "股票当前停牌，所有买卖信号与止损计时自动暂停，复牌首日重新评估。",
        defense_line: stopPx !== null ? `参考防守价 ${stopPx.toFixed(2)} 元` : "复牌后重算",
        urgency: "normal",
      }, _wMeta);
    }
    const lastDef = defList.length ? defList[defList.length - 1] : null;
    if (lastDef && String(lastDef.date || "") === lastDate && String(lastDef.reason || "").includes("跌停")) {
      return Object.assign({
        state_code: "LIMIT_DOWN_LOCKED",
        badge_label: "跌停待卖",
        headline: "跌停暂无法卖出 · 已加入优先离场队列",
        plain_reason: "已触发纪律卖出但跌停封死无法成交，系统如实保留持仓不假装已跑掉，开板后优先执行离场。",
        defense_line: "开板后优先市价/限价离场",
        urgency: "danger",
      }, _wMeta);
    }
    const _smCode = String(code || (sig && sig.code) || "");
    const _smAt = String(assetType || (sig && sig.asset_type) || "stock");
    if (position && !v14IsT0Asset(_smCode, _smAt) && String(position.entry_date || "") === lastDate && (action === "SELL" || pendSide === "SELL")) {
      return Object.assign({
        state_code: "T1_LOCKED_TODAY",
        badge_label: "T+1 锁仓中",
        headline: "今日刚买受 T+1 限制 · 明日开盘按纪律处理",
        plain_reason: "A 股当日买入不可当日卖出，系统已锁定风控单，明日开盘按最新收盘信号执行。",
        defense_line: stopPx !== null ? `防守参考价 ${stopPx.toFixed(2)} 元` : "明日开盘确认",
        urgency: "action",
      }, _wMeta);
    }
    const lastSkip = skipList.length ? skipList[skipList.length - 1] : null;
    if (lastSkip && String(lastSkip.date || "") === lastDate && String(lastSkip.reason || "").includes("涨停")) {
      return Object.assign({
        state_code: "LIMIT_UP_BLOCKED",
        badge_label: "涨停买不进",
        headline: "信号有效但涨停封死 · 不追高顺延观察",
        plain_reason: "触发买点但开盘一字涨停无法成交，按纪律不盲目追高，顺延至下一交易日观察。",
        defense_line: "顺延观察，切勿盲目挂高追进",
        urgency: "normal",
      }, _wMeta);
    }
    if (action === "SELL" || pendSide === "SELL") {
      const rTxt = (sig && sig.sell && sig.sell.reason) || (pending && pending.reason) || "已触及纪律离场条件";
      return Object.assign({
        state_code: "PLAN_SELL_T1",
        badge_label: "计划次日卖",
        headline: "触发纪律离场 · 计划明日开盘卖出",
        plain_reason: `${rTxt}，请按纪律在明日开盘执行卖出。`,
        defense_line: stopPx !== null ? `已跌破防守位 ${stopPx.toFixed(2)} 元` : "执行纪律离场",
        urgency: "danger",
      }, _wMeta);
    }
    if (ipoFallback) {
      return Object.assign({
        state_code: "IPO_FALLBACK_D14A",
        badge_label: "次新自动兜底",
        headline: `上市仅 ${bars.length} 天 · 已自动切换「磐石稳趋」诊断`,
        plain_reason: `该标的上市不足 120 个交易日，暂缺半年线数据，已自动无缝兜底至「磐石稳趋」并给出当前结论（${actionCn}）。`,
        defense_line: stopPx !== null ? `防守参考价 ${stopPx.toFixed(2)} 元` : "按磐石稳趋 -7% 硬底防守",
        urgency: "normal",
      }, _wMeta);
    }


    if (action === "BUY" || pendSide === "BUY") {
      const rTxt = (sig && sig.buy && sig.buy.reason) || (pending && pending.reason) || "已满足趋势开仓条件";
      if (_wAlign === "caution_breakout") {
        const halfPct = Math.max(20, Math.round(positionPct * 0.5));
        const scTxt = _wScore !== null ? `${_wScore} 分` : "偏低";
        return Object.assign({
          state_code: "PLAN_BUY_T1",
          badge_label: "谨慎试探 · 谨防假突破",
          headline: `触发买点但趋势偏弱 · 建议半仓试探 ${halfPct}%`,
          plain_reason: `${rTxt}。但当前个股天气仅 ${scTxt}（<58分，实测假突破率偏高），建议半仓试探或等放量站稳确认。`,
          defense_line: stopPx !== null ? `建仓后严格防守 ${stopPx.toFixed(2)} 元` : "严格执行止损底线",
          urgency: "warn",
        }, _wMeta);
      }
      const isRes = _wAlign === "resonant_buy";
      return Object.assign({
        state_code: "PLAN_BUY_T1",
        badge_label: isRes ? "共振买点 · 次日买" : "计划次日买",
        headline: isRes ? `趋势共振买点 · 计划明日开盘买入 ${Math.round(positionPct)}%` : `计划明日开盘买入 · 建议仓位 ${Math.round(positionPct)}%`,
        plain_reason: `${rTxt}（按 T+1 次日开盘价执行，非今日收盘前成交）。`,
        defense_line: stopPx !== null ? `建仓后防守底线约 ${stopPx.toFixed(2)} 元` : "按策略硬底防守",
        urgency: "action",
      }, _wMeta);
    }
    if (position || action === "HOLD") {
      const unreal = v14SafeFinNum(position && position.unrealized_net_pct) || 0;
      const sign = unreal >= 0 ? "+" : "";
      const cushion = distStop !== null ? ` · 安全垫 ${distStop.toFixed(1)}%` : "";
      const isDef = _wAlign === "defend_hold";
      return Object.assign({
        state_code: "HOLD_PROFIT_OR_NORMAL",
        badge_label: isDef ? "防守持有 · 贴紧止损" : "继续持有",
        headline: `${isDef ? "防守持有" : "继续持有"} · 建议仓位 ${Math.round(positionPct)}%（当前 ${sign}${unreal.toFixed(1)}%）`,
        plain_reason: isDef ? `「${mLabel}」尚未触发离场，但个股天气偏弱，请贴紧防守线切勿盲目加仓。` : `「${mLabel}」趋势结构保持完好，未触及离场纪律，安心拿住不折腾。`,
        defense_line: stopPx !== null ? `防守参考价 ${stopPx.toFixed(2)} 元${cushion}` : "按趋势带动态跟踪",
        urgency: isDef ? "warn" : "normal",
      }, _wMeta);
    }
    if (cooldownLeft > 0) {
      return Object.assign({
        state_code: "COOLDOWN",
        badge_label: `冷静期 ${cooldownLeft} 天`,
        headline: `止损冷静期（剩余 ${cooldownLeft} 个交易日）· 暂不反复进出`,
        plain_reason: `刚按纪律止损，为避免震荡市来回打脸，剩余 ${cooldownLeft} 个交易日内暂不重新开仓。`,
        defense_line: "冷静期结束后自动恢复监测",
        urgency: "normal",
      }, _wMeta);
    }
    const curC = v14SafePosNum(pre.close !== undefined && pre.close !== null ? pre.close : (sig && sig.close)) || 0;
    const rawTrig = v14SafePosNum(pre.breakout_20);
    const trigPx = (rawTrig !== null && (curC <= 0 || rawTrig > curC * 1.001))
      ? rawTrig
      : (curC > 0 ? r2(curC * 1.03) : null);
    const rawStop = v14SafePosNum(pre.stop_ref);
    const wfStopPx = rawStop !== null ? rawStop : (curC > 0 ? r2(curC * 0.95) : null);
    const _wChecks = (sig && sig.buy && Array.isArray(sig.buy.checks)) ? sig.buy.checks : ((sig && Array.isArray(sig.checks)) ? sig.checks : []);
    const mktBlocked = _wChecks.some((c) => c && !c.ok && /大盘|沪深300|创业板指|L1/.test(String(c.label || "")));
    let trigTxt;
    if (mktBlocked) {
      trigTxt = trigPx !== null
        ? `受大盘滤网保护暂不新开仓，待大盘企稳且收盘站稳 ${trigPx.toFixed(2)} 元上方再启动`
        : "受大盘滤网保护暂不新开仓，待大盘企稳后再启动";
    } else if (trigPx !== null) {
      trigTxt = `下次收盘站稳 ${trigPx.toFixed(2)} 元上方再考虑启动`;
    } else {
      trigTxt = "等待趋势走稳后再考虑启动";
    }
    const defTxt = wfStopPx !== null
      ? `预设防守参考位 ${wfStopPx.toFixed(2)} 元（跌破说明短线走弱）`
      : "当前空仓无持仓风险，耐心等待右侧确认";
    return Object.assign({
      state_code: "WAIT_FLAT",
      badge_label: "空仓观望",
      headline: "暂不买入 · 趋势未走稳先拿现金休息",
      plain_reason: `当前未满足「${mLabel}」开仓条件，${trigTxt}。`,
      defense_line: defTxt,
      urgency: "normal",
    }, _wMeta);
  }

  // =========================================================================
  // v22.1 双核驭波引擎：s1_vol_tgt（下行波动自适应·主力默认） & s1_pure（满仓兼容模式）
  // 零过拟合 3 条核心规则（完全因果，T日收盘信号 -> T+1日开盘成交）：
  //   1) 严格分板 L1 双核共振入场：收盘价 C > MA50 且所属板块大盘多头
  //      （10cm主板: 沪深300 > MA60；20cm创业板/科创板: 创业板指 > MA60）
  //   2) 补跌盾离场：对应大盘转弱(!MKT) 或 收盘 < MA50 * 0.98 连续 2 个交易日，次日开盘清仓
  //   3) 下行半方差自适应控仓（s1_vol_tgt）：仅对下跌日计算 20 日年化下行波动率
  //      downVol20 = sqrt((sum_{r<0} r^2 / 20) * 2) * sqrt(252)，仅在下跌放量波动时收缩仓位
  //      clamp(0.50 / downVol20, 0.45, 1.00)，暴涨日不误伤仓位；调仓带宽 18% 防碎步磨损
  // =========================================================================
  // [DO_NOT_DELETE] s1_vol_tgt 双核驭波策略执行器：MA50 生命线 + 分板 L1 门控 + 20日下行半方差控仓（0-diff 锁定）
  function runBacktestS1(ind, mode, p, rangeKey, customStart, customEnd, o) {
    const useVolTgt = (mode === "s1_vol_tgt");
    const _optCapS1 = o ? (o.initialCapitalOverride !== undefined ? o.initialCapitalOverride : (o.initialCapital !== undefined ? o.initialCapital : o.initial_capital)) : undefined;
    const initCap = (_optCapS1 !== undefined && _optCapS1 !== null && _optCapS1 !== "" && Number.isFinite(Number(_optCapS1)) && Number(_optCapS1) > 0)
      ? Number(_optCapS1)
      : Number((p && p.initial_capital) || 100000);
    const barsRaw = (ind && Array.isArray(ind.bars)) ? ind.bars : [];
    const bars = (o && (Array.isArray(o.hs300Bars) || Array.isArray(o.cybBars)))
      ? attachL1MarketFlags(barsRaw, o.hs300Bars || [], o.cybBars || [])
      : barsRaw;
    const n = bars.length;

    const sliceInfo = (o && o.forceStartIdx !== undefined && o.forceEndIdx !== undefined)
      ? { startIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceStartIdx))), endIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceEndIdx))) }
      : sliceRangeIndices(bars, rangeKey || "1y", customStart, customEnd);
    const startIdx = Math.min(sliceInfo.startIdx, sliceInfo.endIdx);
    const endIdx = Math.max(sliceInfo.startIdx, sliceInfo.endIdx);

    const code = String((o && o.code) || (bars[0] && (bars[0].secid || bars[0].code)) || "");
    const name = String((o && o.name) || (bars[0] && bars[0].name) || "");
    const assetType = String((o && (o.assetType || o.asset_type)) || "stock");
    const buyCost = (o && Number.isFinite(o.buyCostOverride)) ? o.buyCostOverride : v14CostRates(assetType, p, "buy", code, name);
    const sellCost = (o && Number.isFinite(o.sellCostOverride)) ? o.sellCostOverride : v14CostRates(assetType, p, "sell", code, name);
    const isIdxFlag = Boolean(o && (o.isIndex || o.is_index));
    const _limOptS1 = o ? (o.limitPct !== undefined ? o.limitPct : o.limit_pct) : undefined;
    const lim = (o && Number.isFinite(o.limitPctOverride)) ? o.limitPctOverride
      : ((_limOptS1 === null) ? 0.0 : ((_limOptS1 !== undefined && Number.isFinite(Number(_limOptS1))) ? Number(_limOptS1) : v14LimitPct(code, assetType, name, isIdxFlag)));
    const is20 = is20cmCode(code);
    const lotObj = v14LotRules(code, assetType, isIdxFlag);
    const lotSize = (o && Number.isFinite(o.lotSize) && o.lotSize > 0) ? (o.lotSize < 1 ? o.lotSize : Math.round(o.lotSize)) : lotObj.lotSize;
    const minShares = (o && Number.isFinite(o.lotSize) && o.lotSize > 0) ? (o.lotSize < 1 ? o.lotSize : Math.round(o.lotSize)) : lotObj.minShares;
    const isT0 = v14IsT0Asset(code, assetType);
    const cashYieldAnnual = Number((p && p.cash_yield_annual) || 0.0);
    const dailyCashFactor = cashYieldAnnual > 0 ? (1.0 + (cashYieldAnnual / 100.0) / 252.0) : 1.0;

    // Causal MA50 (v22.4 upgrade) & 20-day annualized downside semi-volatility (downVol20)
    const ma50 = new Float64Array(n);
    const vol20 = new Float64Array(n);
    const dailyRets = new Float64Array(n);
    let s50 = 0;
    for (let i = 0; i < n; i++) {
      const c = v14SafePosNum(bars[i].close) || 0;
      const pc = i > 0 ? (v14SafePosNum(bars[i - 1].close) || c) : c;
      s50 += c;
      if (i >= 50) s50 -= (v14SafePosNum(bars[i - 50].close) || 0);
      ma50[i] = i >= 49 ? (s50 / 50.0) : NaN;
      dailyRets[i] = (i > 0 && pc > 0) ? (c / pc - 1.0) : 0.0;
      if (i >= 20) {
        let dv = 0;
        for (let j = i - 19; j <= i; j++) {
          const r = dailyRets[j];
          if (r < 0) dv += r * r;
        }
        vol20[i] = Math.sqrt((dv / 20.0) * 2.0) * Math.sqrt(252.0);
      } else {
        vol20[i] = 0.40;
      }
    }

    const VOL_TARGET = 0.50;
    const VOL_FLOOR = 0.45;
    const REBAL_BAND = 0.18;
    const MA50_EXIT_BUF = 0.98;
    const EXIT_CONFIRM_DAYS = 2;

    let cash = initCap;
    let shares = 0;
    let entryPrice = 0, entryDate = "", entryIdx = -1, tradeCost = 0, highestPx = 0;
    let belowDays = 0;
    let pending = null; // { side: 'BUY'|'SELL'|'REBAL', target_frac, reason, signal_date }

    const trades = [];
    const rebalanceTrades = [];
    const equityCurve = [];
    const inPosCurve = [];
    const stopLineCurve = [];
    const dailySignalCurve = [];
    const dailyStopCurve = [];
    const skippedEntries = [];
    const deferredExits = [];
    let exposureSum = 0, exposureDays = 0;
    let s1BenchC0 = 0, s1LastBNav = 1;
    let lastBuyReason = "", lastSellReason = "", lastBuySig = false, lastSellSig = false;

    for (let i = startIdx; i <= endIdx; i++) {
      const b = bars[i];
      const dt = String(b.date || "");
      const oPx = v14SafePosNum(b.open) || v14SafePosNum(b.close) || 0;
      const hPx = v14SafePosNum(b.high) || oPx;
      const lPx = v14SafePosNum(b.low) || oPx;
      const cPx = v14SafePosNum(b.close) || oPx;
      const prevC = i > 0 ? (v14SafePosNum(bars[i - 1].close) || 0) : 0;
      const isSusp = v14IsBarSuspended(b);

      if (i > startIdx && dailyCashFactor !== 1.0 && cash > 0) cash *= dailyCashFactor;

      if (pending !== null && isSusp) {
        if (pending.side === "BUY") {
          if (shares === 0) skippedEntries.push({ date: dt, reason: "停牌无法买入" });
          pending = null;
        } else if (pending.side === "SELL") {
          deferredExits.push({ date: dt, reason: "停牌暂无法卖出" });
        } else {
          pending = null;
        }
      } else if (pending !== null && !isSusp && oPx > 0) {
        let limUpLocked = false, limDnLocked = false;
        if (lim > 0 && prevC > 0) {
          const _s1Clean = v14CleanCode(code);
          const mult = ((assetType === "etf" || assetType === "fund" || assetType === "bond") || /^(?:51|52|53|56|58|15|50|16|180|11|12)/.test(_s1Clean)) ? 1000 : 100;
          const limTolS1 = Math.min(1e-4, prevC * 1e-4);
          const luPx = Math.floor(prevC * (1 + lim) * mult + 0.5 + 1e-12) / mult;
          const ldPx = Math.floor(prevC * (1 - lim) * mult + 0.5 + 1e-12) / mult;
          const luThr = luPx > prevC + 1e-9 ? luPx : (prevC * (1 + lim));
          const ldThr = ldPx < prevC - 1e-9 ? ldPx : (prevC * (1 - lim));
          limUpLocked = (oPx >= luThr - limTolS1);
          limDnLocked = (oPx <= ldThr + limTolS1);
        }

        const totEqOpen = cash + shares * oPx;
        const curWOpen = totEqOpen > 0 ? (shares * oPx) / totEqOpen : 0;
        const tgtW = Math.max(0.0, Math.min(1.0, Number(pending.target_frac || 0)));

        if (tgtW > curWOpen) {
          if (limUpLocked) {
            if (shares === 0) skippedEntries.push({ date: dt, reason: "涨停一字封死无法买入" });
            pending = null;
          } else {
            const addCash = Math.min(cash, totEqOpen * (tgtW - curWOpen));
            const unitCost = oPx * (1.0 + buyCost);
            let rawSh = Math.floor(addCash / (unitCost * lotSize)) * lotSize;
            if (lotSize < 1) rawSh = Math.round(rawSh * 1e4) / 1e4;
            if (rawSh >= Math.max(lotSize, minShares)) {
              const gross = rawSh * oPx;
              const fee = gross * buyCost;
              if (gross + fee <= cash + 1e-6) {
                if (shares === 0) {
                  entryPrice = oPx; entryDate = dt; entryIdx = i;
                  tradeCost = gross + fee; highestPx = Math.max(oPx, hPx, cPx);
                  belowDays = 0;
                } else {
                  entryPrice = (entryPrice * shares + oPx * rawSh) / (shares + rawSh);
                  tradeCost += (gross + fee);
                }
                cash = Math.max(0, cash - gross - fee);
                shares = lotSize < 1 ? Math.round((shares + rawSh) * 1e4) / 1e4 : (shares + rawSh);
              }
            }
            pending = null;
          }
        } else if (tgtW < curWOpen) {
          if (tgtW <= 0.01 && !isT0 && i === entryIdx && shares > 0) {
            deferredExits.push({ date: dt, reason: "T+1当日锁仓顺延" });
          } else if (tgtW <= 0.01 && limDnLocked) {
            deferredExits.push({ date: dt, reason: "跌停封死暂无法卖出" });
          } else if (tgtW > 0.01 && ((!isT0 && i === entryIdx && shares > 0) || limDnLocked)) {
            pending = null;
          } else {
            let sellSh = (tgtW <= 0.01)
              ? shares
              : Math.floor(((shares * oPx - totEqOpen * tgtW) / oPx) / lotSize) * lotSize;
            if (lotSize < 1) sellSh = Math.round(sellSh * 1e4) / 1e4;
            if (tgtW > 0.01 && sellSh > shares) sellSh = shares;
            if (tgtW <= 0.01 ? sellSh > 0 : (sellSh >= Math.max(lotSize, minShares) && (shares - sellSh) >= minShares)) {
              const gross = sellSh * oPx;
              const fee = gross * sellCost;
              const frac = sellSh / shares;
              const cb = tradeCost * frac;
              const netPnl = (gross - fee) - cb;
              cash += Math.max(0, gross - fee);
              shares = lotSize < 1 ? Math.round((shares - sellSh) * 1e4) / 1e4 : (shares - sellSh);
              tradeCost = Math.max(0, tradeCost - cb);
              if (shares <= 1e-9) {
                shares = 0;
                const retPct = cb > 0 ? (netPnl / cb) * 100.0 : 0.0;
                const hDays = Math.max(1, i - entryIdx);
                const rsn = String(pending.reason || "双核共振离场");
                trades.push({
                  entry_date: entryDate, exit_date: dt,
                  entry_price: rPrice(entryPrice), exit_price: rPrice(oPx),
                  shares: lotSize < 1 ? Math.round(sellSh * 1e4) / 1e4 : Math.round(sellSh), cost_basis: r2(cb),
                  proceeds: r2(Math.max(0, gross - fee)), pnl: r2(netPnl),
                  net_return_pct: r2(retPct), return_pct: r2(retPct),
                  hold_days: hDays, holding_days: hDays,
                  exit_reason: rsn, reason: rsn, forced: false, partial: false,
                });
                entryPrice = 0; entryDate = ""; entryIdx = -1; tradeCost = 0; highestPx = 0; belowDays = 0;
              } else {
                const retPct = cb > 0 ? (netPnl / cb) * 100.0 : 0.0;
                const hDays = Math.max(1, i - entryIdx);
                const rsn = String(pending.reason || "波动率自适应减仓");
                rebalanceTrades.push({
                  entry_date: entryDate, exit_date: dt,
                  entry_price: rPrice(entryPrice), exit_price: rPrice(oPx),
                  shares: lotSize < 1 ? Math.round(sellSh * 1e4) / 1e4 : Math.round(sellSh), cost_basis: r2(cb),
                  proceeds: r2(Math.max(0, gross - fee)), pnl: r2(netPnl),
                  net_return_pct: r2(retPct), return_pct: r2(retPct),
                  hold_days: hDays, holding_days: hDays,
                  exit_reason: rsn, reason: rsn, forced: false, partial: true,
                });
              }
            }
            pending = null;
          }
        } else {
          pending = null;
        }
      }

      const eq = cash + shares * cPx;
      if (!Number.isFinite(s1BenchC0) || s1BenchC0 <= 0) {
        for (let bi = startIdx; bi <= endIdx; bi++) {
          const bc = Number(bars[bi] && bars[bi].close);
          if (Number.isFinite(bc) && bc > 0) { s1BenchC0 = bc; break; }
        }
      }
      const sNav = initCap > 0 ? Math.round((eq / initCap) * 1e6) / 1e6 : 1;
      const bNav = (s1BenchC0 > 0 && Number.isFinite(cPx) && cPx > 0) ? Math.round((cPx / s1BenchC0) * 1e6) / 1e6 : s1LastBNav;
      if (Number.isFinite(bNav) && bNav > 0) s1LastBNav = bNav;
      equityCurve.push({ date: dt, strategy: sNav, benchmark: bNav, equity: r2(eq) });

      const inPos = shares > 0;
      const curW = eq > 0 ? (shares * cPx) / eq : 0;
      if (inPos) {
        exposureDays++;
        exposureSum += curW;
        if (hPx > highestPx) highestPx = hPx;
      }
      inPosCurve.push(inPos);
      const m50 = ma50[i];
      const stopRef = (Number.isFinite(m50) && m50 > 0) ? roundStopPrice(m50 * MA50_EXIT_BUF, assetType, code) : null;
      stopLineCurve.push(inPos ? stopRef : null);

      lastBuySig = false; lastSellSig = false; lastBuyReason = ""; lastSellReason = "";
      if (!isSusp && Number.isFinite(m50) && m50 > 0 && cPx > 0) {
        const mktOk = (is20 && b.mkt_cyb_above_ma60 != null)
          ? (b.mkt_cyb_above_ma60 !== false)
          : (b.mkt_hs300_above_ma60 !== false);
        const v20 = vol20[i];
        const vScale = (useVolTgt && Number.isFinite(v20) && v20 > VOL_TARGET)
          ? Math.max(VOL_FLOOR, Math.min(1.0, VOL_TARGET / v20))
          : 1.0;

        if (!inPos) {
          belowDays = 0;
          if (pending === null && cPx > m50 && mktOk) {
            lastBuySig = true;
            lastBuyReason = useVolTgt
              ? `双核驭波：股价站上MA50(${m50.toFixed(2)})且${is20 ? "创业板指" : "沪深300"}多头，建议仓位${Math.round(vScale * 100)}%(下行波动${(v20 * 100).toFixed(0)}%)`
              : `双核驭波·满仓：股价站上MA50(${m50.toFixed(2)})且${is20 ? "创业板指" : "沪深300"}多头，全仓入场`;
            pending = { side: "BUY", target_frac: vScale, reason: lastBuyReason, signal_date: dt };
          }
        } else {
          if (!mktOk || cPx < m50 * MA50_EXIT_BUF) belowDays++;
          else belowDays = 0;

          if (belowDays >= EXIT_CONFIRM_DAYS && (!pending || pending.side !== "SELL")) {
            lastSellSig = true;
            lastSellReason = !mktOk
              ? `补跌盾触发：${is20 ? "创业板指" : "沪深300"}跌破MA60确认${belowDays}日，纪律清仓避险`
              : `跌破生命线：收盘连续${belowDays}日低于MA50下沿(${(m50 * MA50_EXIT_BUF).toFixed(2)})，纪律离场`;
            pending = { side: "SELL", target_frac: 0.0, reason: lastSellReason, signal_date: dt };
          } else if (useVolTgt && pending === null && Math.abs(vScale - curW) >= REBAL_BAND) {
            const dirLabel = vScale < curW ? "下行高波降仓锁利" : "下行低波回补仓位";
            pending = {
              side: "REBALANCE",
              target_frac: vScale,
              reason: `下行波动自适应控仓(${dirLabel})：20日下行波动${(v20 * 100).toFixed(0)}%，目标仓位调至${Math.round(vScale * 100)}%`,
              signal_date: dt,
            };
          }
        }
      }
      const _psS1 = pending ? String(pending.side || "").toUpperCase() : "";
      dailySignalCurve.push(_psS1 === "BUY" ? 1 : (_psS1 === "SELL" ? 0 : (_psS1 === "REBALANCE" ? (Number(pending.target_frac || 0) > 0.01 ? 1 : 0) : (inPos ? 1 : 0))));
      dailyStopCurve.push((stopRef !== null && stopRef > 0) ? stopRef : null);
    }

    const closeAtEnd = Boolean(o && (o.closeAtEnd || o.close_at_end));
    if (closeAtEnd && shares > 0 && endIdx >= startIdx) {
      const lastB = bars[endIdx];
      const lastC = v14SafePosNum(lastB.close) || entryPrice;
      const gross = shares * lastC;
      const fee = gross * sellCost;
      const netPnl = (gross - fee) - tradeCost;
      const retPct = tradeCost > 0 ? (netPnl / tradeCost) * 100.0 : 0.0;
      const hDays = Math.max(1, endIdx - entryIdx);
      cash += Math.max(0, gross - fee);
      trades.push({
        entry_date: entryDate, exit_date: String(lastB.date || ""),
        entry_price: rPrice(entryPrice), exit_price: rPrice(lastC),
        shares: lotSize < 1 ? Math.round(shares * 1e4) / 1e4 : Math.round(shares), cost_basis: r2(tradeCost),
        proceeds: r2(Math.max(0, gross - fee)), pnl: r2(netPnl),
        net_return_pct: r2(retPct), return_pct: r2(retPct),
        hold_days: hDays, holding_days: hDays,
        exit_reason: "期末按收盘价平仓统计", reason: "期末按收盘价平仓统计", forced: true, partial: false,
      });
      shares = 0;
      pending = null;
      lastBuySig = false;
      lastSellSig = false;
      if (equityCurve.length) {
        equityCurve[equityCurve.length - 1].equity = r2(cash);
        equityCurve[equityCurve.length - 1].strategy = initCap > 0 ? Math.round((cash / initCap) * 1e6) / 1e6 : 1;
      }
    } else if (closeAtEnd) {
      pending = null;
      lastBuySig = false;
      lastSellSig = false;
    }
    if (equityCurve.length && equityCurve[0].benchmark > 0 && Math.abs(equityCurve[0].benchmark - 1.0) > 1e-6) {
      const _b0S1 = equityCurve[0].benchmark;
      for (const pt of equityCurve) {
        pt.benchmark = Math.round((pt.benchmark / _b0S1) * 1e6) / 1e6;
      }
    }

    const finalEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : initCap;
    const totRet = ((finalEq / initCap) - 1.0) * 100.0;
    const _bhC0 = s1BenchC0 > 0 ? s1BenchC0 : 0;
    let _bhC1 = (bars[endIdx] && Number.isFinite(bars[endIdx].close) && bars[endIdx].close > 0) ? bars[endIdx].close : 0;
    if (_bhC1 <= 0) {
      for (let bi = endIdx; bi >= startIdx; bi--) {
        const bc = Number(bars[bi] && bars[bi].close);
        if (Number.isFinite(bc) && bc > 0) { _bhC1 = bc; break; }
      }
    }
    const bhRet = (_bhC0 > 0 && _bhC1 > 0) ? (((_bhC1 / _bhC0) - 1.0) * 100.0) : (equityCurve.length ? ((equityCurve[equityCurve.length - 1].benchmark - 1.0) * 100.0) : 0.0);
    let bhPk = 1.0, bhMdd = 0.0;
    for (const pt of equityCurve) {
      if (pt.benchmark > bhPk) bhPk = pt.benchmark;
      const bdd = bhPk > 0 ? ((pt.benchmark / bhPk) - 1.0) * 100.0 : 0.0;
      if (bdd < bhMdd) bhMdd = bdd;
    }
    let peak = initCap, maxDd = 0.0;
    for (const pt of equityCurve) {
      if (pt.equity > peak) peak = pt.equity;
      const dd = peak > 0 ? ((pt.equity / peak) - 1.0) * 100.0 : 0.0;
      if (dd < maxDd) maxDd = dd;
    }
    const wins = trades.filter((t) => t.pnl > 0);
    const losses = trades.filter((t) => t.pnl <= 0);
    const gw = wins.reduce((a, b) => a + b.pnl, 0);
    const gl = Math.abs(losses.reduce((a, b) => a + b.pnl, 0));
    const pf = gl > 1e-9 ? gw / gl : (gw > 0 ? 99.0 : 0.0);
    const nDays = Math.max(1, equityCurve.length);
    const yearsS1 = Math.max(nDays / 252.0, 0.12);
    const rawAnnS1 = nDays >= 30 ? (Math.pow(Math.max(0.01, finalEq / initCap), 1.0 / yearsS1) - 1.0) * 100.0 : null;
    const annRet = rawAnnS1 !== null ? Math.max(-99.9, Math.min(500.0, rawAnnS1)) : null;
    const inst = v14ComputeInstMetrics(equityCurve, trades, annRet, maxDd, 4, exposureDays);

    const lastBar = bars[endIdx];
    const lastClose = v14SafePosNum(lastBar.close) || 0;
    const lastMa50 = ma50[endIdx];
    const lastVol20 = vol20[endIdx];
    let lastStop = (Number.isFinite(lastMa50) && lastMa50 > 0) ? roundStopPrice(lastMa50 * MA50_EXIT_BUF, assetType, code) : (lastClose > 0 ? roundStopPrice(lastClose * 0.95, assetType, code) : null);
    if (shares === 0 && lastClose > 0 && lastStop !== null && lastStop >= lastClose) lastStop = roundStopPrice(lastClose * 0.95, assetType, code);
    let _s1Hi20 = -Infinity;
    for (let k = Math.max(0, endIdx - 19); k <= endIdx; k++) {
      const hv = Number(bars[k] && bars[k].high);
      if (Number.isFinite(hv) && hv > _s1Hi20) _s1Hi20 = hv;
    }
    const s1Breakout20 = (Number.isFinite(_s1Hi20) && _s1Hi20 > lastClose * 1.003) ? rPrice(_s1Hi20) : (lastClose > 0 ? rPrice(lastClose * 1.03) : null);
    const targetFracEnd = (useVolTgt && Number.isFinite(lastVol20) && lastVol20 > VOL_TARGET)
      ? Math.max(VOL_FLOOR, Math.min(1.0, VOL_TARGET / lastVol20))
      : 1.0;
    const posPctEnd = Math.round(targetFracEnd * 1000) / 10;

    const posObj = shares > 0 ? {
      shares: lotSize < 1 ? Math.round(shares * 1e4) / 1e4 : Math.round(shares),
      entry_price: rPrice(entryPrice),
      entry_date: entryDate,
      highest_price: rPrice(highestPx),
      stop_price: lastStop,
      halved: posPctEnd < 99.0,
      unrealized_net_pct: entryPrice > 0 ? r2((((lastClose * (1 - sellCost)) / (entryPrice * (1 + buyCost))) - 1) * 100) : 0,
    } : null;

    const action = lastSellSig ? "SELL" : (lastBuySig ? "BUY" : (shares > 0 ? "HOLD" : "WAIT"));
    const mktEndOk = (is20 && lastBar.mkt_cyb_above_ma60 != null)
      ? (lastBar.mkt_cyb_above_ma60 !== false)
      : (lastBar.mkt_hs300_above_ma60 !== false);
    const buyChecks = [
      { label: `收盘站上 50 日均线 (${Number.isFinite(lastMa50) ? lastMa50.toFixed(2) : "--"})`, ok: Number.isFinite(lastMa50) && lastClose > lastMa50 },
      { label: is20 ? "20cm双创大盘多头(创业板指>MA60)" : "10cm主板大盘多头(沪深300>MA60)", ok: mktEndOk },
    ];
    if (useVolTgt) {
      buyChecks.push({ label: `下行波动自适应控仓：20日下行年化波动 ${(lastVol20 * 100).toFixed(1)}% → 目标仓位 ${posPctEnd}%`, ok: true });
    }
    const sellChecks = [
      { label: `连续2日大盘破位或跌破MA50下沿 (${lastStop !== null ? fmtPrice(lastStop) : "--"})`, ok: lastSellSig },
    ];

    const lastRegimeS1 = (ind.regime && ind.regime[endIdx]) || ((ind.ma20 && ind.ma20[endIdx] && lastClose >= ind.ma20[endIdx]) ? "TREND" : "BOX");
    const lastMa20S1 = (ind.ma20 && Number.isFinite(ind.ma20[endIdx])) ? rPrice(ind.ma20[endIdx]) : null;
    const lastMa60S1 = (ind.ma60 && Number.isFinite(ind.ma60[endIdx])) ? rPrice(ind.ma60[endIdx]) : null;
    const lastRsrsS1 = (ind.rsrsRight && Number.isFinite(ind.rsrsRight[endIdx])) ? r3(ind.rsrsRight[endIdx]) : null;
    const lastEr20S1 = (ind.er20 && Number.isFinite(ind.er20[endIdx])) ? r3(ind.er20[endIdx]) : null;
    const lastRsiS1 = (ind.rsi14 && Number.isFinite(ind.rsi14[endIdx])) ? Math.round(ind.rsi14[endIdx] * 10) / 10 : null;
    const lastBias20S1 = (ind.bias20 && Number.isFinite(ind.bias20[endIdx])) ? ind.bias20[endIdx] : 0;
    const latest = {
      date: String(lastBar.date || ""),
      close: rPrice(lastClose),
      price: rPrice(lastClose),
      action,
      action_label: action === "BUY" ? (useVolTgt ? `建议买入(${Math.round(posPctEnd)}%仓)` : "建议全仓买入")
        : (action === "SELL" ? "建议清仓离场" : (action === "HOLD" ? "继续持仓" : "空仓观望")),
      tone: action === "BUY" ? "buy" : (action === "SELL" ? "sell" : (action === "HOLD" ? "hold" : "neutral")),
      regime: lastRegimeS1,
      regime_label: ({ TREND: "趋势主升", BOX: "箱体震荡", WEAK: "弱势防守" })[lastRegimeS1] || "箱体震荡",
      ma20: lastMa20S1,
      ma60: lastMa60S1,
      rsrs: lastRsrsS1,
      er20: lastEr20S1,
      rsi: lastRsiS1,
      bias_pct: r2(lastBias20S1 * 100),
      causal_score: v14CalcCausalScore(action, ind, endIdx, lastClose),
      position: posObj,
      in_position: shares > 0,
      target_position_pct: posPctEnd,
      vol20_ann_pct: r2(lastVol20 * 100),
      down_vol20_ann_pct: r2(lastVol20 * 100),
      buy: { ok: action === "BUY", reason: lastBuyReason, checks: buyChecks },
      sell: { ok: action === "SELL", reason: lastSellReason, checks: sellChecks },
      pre_levels: Object.assign({
        close: rPrice(lastClose),
        stop_price: lastStop,
        stop_ref: lastStop,
        stop_is_active: shares > 0,
        dist_stop_pct: (lastStop && lastClose > 0) ? r2(((lastClose - lastStop) / lastClose) * 100) : null,
        breakout_20: s1Breakout20,
        dist_breakout_pct: (s1Breakout20 && lastClose > 0) ? r2(((s1Breakout20 - lastClose) / lastClose) * 100) : null,
        support_ma20: lastMa20S1,
        ma20: lastMa20S1,
      }, computeMomentumLevel({
        action,
        inPosition: shares > 0,
        distStop: (lastStop && lastClose > 0) ? ((lastClose - lastStop) / lastClose) * 100 : null,
        inCooldown: false,
        mode,
        close: lastClose,
        ma20: lastMa20S1,
        er20: lastEr20S1,
        cf: (ind.controlFast && Number.isFinite(ind.controlFast[endIdx])) ? ind.controlFast[endIdx] : lastMa20S1,
        suspSellWarn: false,
      })),
    };
    latest.weather = computeStockWeather({
      regime: lastRegimeS1,
      action, close: lastClose, ma20: lastMa20S1,
      rsrs: lastRsrsS1, er20: lastEr20S1,
      bias20: lastBias20S1,
      stopPrice: lastStop, isSuspended: v14IsBarSuspended(lastBar),
      regimeHistory: Array.isArray(ind.regime) ? ind.regime.slice(0, endIdx + 1) : null,
    });
    latest.smart_v14 = buildSmartSignalV14({
      sig: latest, bars, mode, position: posObj, pending,
      deferredExits, skippedEntries, cooldownLeft: 0, positionPct: posPctEnd, ipoFallback: false,
    });

    const visibleBarsS1 = new Array(endIdx - startIdx + 1);
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const b = bars[idx];
      const prevC = idx > 0 ? bars[idx - 1].close : b.open;
      visibleBarsS1[idx - startIdx] = {
        date: b.date, open: b.open, high: b.high, low: b.low, close: b.close,
        volume: b.volume, volume_unit: b.volume_unit, amount: b.amount,
        change_pct: prevC > 0 ? r2(((b.close / prevC) - 1) * 100) : 0,
        ma5: (ind.ma5 && Number.isFinite(ind.ma5[idx])) ? r3(ind.ma5[idx]) : null,
        ma10: (ind.ma10 && Number.isFinite(ind.ma10[idx])) ? r3(ind.ma10[idx]) : null,
        ma20: (ind.ma20 && Number.isFinite(ind.ma20[idx])) ? r3(ind.ma20[idx]) : null,
        ma60: (ind.ma60 && Number.isFinite(ind.ma60[idx])) ? r3(ind.ma60[idx]) : null,
        llt: (ind.llt && Number.isFinite(ind.llt[idx])) ? r3(ind.llt[idx]) : null,
        control_fast: (ind.controlFast && Number.isFinite(ind.controlFast[idx])) ? r3(ind.controlFast[idx]) : null,
        control_slow: (ind.controlSlow && Number.isFinite(ind.controlSlow[idx])) ? r3(ind.controlSlow[idx]) : null,
        rsrs: (ind.rsrsRight && Number.isFinite(ind.rsrsRight[idx])) ? r3(ind.rsrsRight[idx]) : null,
        macd: (ind.macd && Number.isFinite(ind.macd[idx])) ? r3(ind.macd[idx]) : null,
        rsi: (ind.rsi14 && Number.isFinite(ind.rsi14[idx])) ? Math.round(ind.rsi14[idx] * 10) / 10 : null,
        er20: (ind.er20 && Number.isFinite(ind.er20[idx])) ? r3(ind.er20[idx]) : null,
        price_z20: (ind.priceZ20 && Number.isFinite(ind.priceZ20[idx])) ? r2(ind.priceZ20[idx]) : null,
        ser20: (ind.ser20 && Number.isFinite(ind.ser20[idx])) ? r3(ind.ser20[idx]) : null,
        sei: (ind.ser20 && Number.isFinite(ind.ser20[idx])) ? r3(ind.ser20[idx]) : null,
        regime: ind.regime ? ind.regime[idx] : undefined,
      };
    }

    const rKey = rangeKey || "1y";
    return {
      mode,
      mode_label: MODE_LABELS[mode] || mode,
      range: { key: rKey, label: RANGE_LABELS[rKey] || rKey, start: bars[startIdx].date, end: lastBar.date, display_start: bars[startIdx].date, display_end: lastBar.date },
      metrics: Object.assign({
        total_return_pct: r2(totRet),
        annual_return_pct: annRet !== null ? r2(annRet) : null,
        buy_hold_return_pct: r2(bhRet),
        benchmark_return_pct: r2(bhRet),
        benchmark_max_drawdown_pct: r2(bhMdd),
        excess_return_pct: r2(totRet - bhRet),
        max_drawdown_pct: r2(maxDd),
        trade_count: trades.length,
        trades: trades.length,
        wins: wins.length,
        losses: losses.length,
        win_rate_pct: trades.length ? r2((wins.length / trades.length) * 100) : 0,
        profit_factor: r2(pf),
        avg_hold_days: trades.length ? r2(trades.reduce((a, t) => a + Number(t.hold_days || 0), 0) / trades.length) : 0,
        has_open_position: shares > 0,
        exposure_pct: r2((exposureSum / nDays) * 100),
        initial_capital: r2(initCap),
        final_equity: finalEq,
      }, inst),
      latest,
      bars: visibleBarsS1,
      trades,
      rebalance_trades: rebalanceTrades,
      equity: equityCurve,
      stop_line: stopLineCurve,
      in_pos_curve: inPosCurve,
      start_index: startIdx,
      end_index: endIdx,
      daily_signal_curve: dailySignalCurve,
      daily_stop_curve: dailyStopCurve,
      pending,
      cash: r2(cash),
      position_pct: posPctEnd,
      deferred_exits: deferredExits,
      skipped_entries: skippedEntries,
      ipo_fallback_d14a: false,
    };
  }

  // [DO_NOT_DELETE] v3_b 长风捕龙策略执行器：MA120 趋势持仓 + 双指数或门 L1 + 100%/30% 翻倍利润锁（0-diff 锁定）
  function runBacktestV3B(ind, p, rangeKey, customStart, customEnd, o) {
    const _optCapV3b = o ? (o.initialCapitalOverride !== undefined ? o.initialCapitalOverride : (o.initialCapital !== undefined ? o.initialCapital : o.initial_capital)) : undefined;
    const rawInitCap = (_optCapV3b !== undefined && _optCapV3b !== null && _optCapV3b !== "") ? _optCapV3b : p.initial_capital;
    const initCap = Number(rawInitCap);
    if (!Number.isFinite(initCap) || initCap <= 0) {
      throw new RangeError("初始资金 initial_capital 必须大于 0");
    }
    const barsRawV3b = (ind && ind.bars) || [];
    const bars = (o && (o.hs300Bars || o.cybBars)) ? attachL1MarketFlags(barsRawV3b, o.hs300Bars, o.cybBars) : barsRawV3b;
    const n = bars.length;
    if (n < 120 && o && o.allowIpoFallback === true) {
      const pFb = Object.assign({}, p, { initial_capital: initCap });
      const fb = runBacktest(ind, "d14a", pFb, rangeKey, customStart, customEnd, o);
      fb.mode = "v3_b";
      fb.mode_label = MODE_LABELS.v3_b;
      fb.ipo_fallback_d14a = true;
      if (fb.latest) {
        fb.latest.smart_v14 = buildSmartSignalV14({
          sig: fb.latest,
          bars,
          mode: "v3_b",
          position: fb.latest.position,
          pending: fb.pending || null,
          deferredExits: Array.isArray(fb.deferred_exit_events) ? fb.deferred_exit_events : (Array.isArray(fb.deferred_exits) ? fb.deferred_exits : []),
          skippedEntries: Array.isArray(fb.skipped_entry_events) ? fb.skipped_entry_events : (Array.isArray(fb.skipped_entries) ? fb.skipped_entries : []),
          cooldownLeft: Number(fb._cooldown_left || 0),
          positionPct: Number(fb.position_pct || 100),
          ipoFallback: true,
        });
      }
      return fb;
    }

    const sliceInfo = (o && o.forceStartIdx !== undefined && o.forceEndIdx !== undefined)
      ? { startIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceStartIdx))), endIdx: Math.max(0, Math.min(n - 1, Math.round(o.forceEndIdx))) }
      : sliceRangeIndices(bars, rangeKey || "1y", customStart, customEnd);
    const startIdx = Math.min(sliceInfo.startIdx, sliceInfo.endIdx);
    const endIdx = Math.max(sliceInfo.startIdx, sliceInfo.endIdx);

    const code = String((o && o.code) || (bars[0] && (bars[0].secid || bars[0].code)) || "");
    const name = String((o && o.name) || (bars[0] && bars[0].name) || "");
    const assetType = String((o && (o.assetType || o.asset_type)) || "stock");
    const buyCost = (o && Number.isFinite(o.buyCostOverride)) ? o.buyCostOverride : v14CostRates(assetType, p, "buy", code, name);
    const sellCost = (o && Number.isFinite(o.sellCostOverride)) ? o.sellCostOverride : v14CostRates(assetType, p, "sell", code, name);
    const isIdxFlag = Boolean(o && (o.isIndex || o.is_index));
    const _limOptV3b = o ? (o.limitPct !== undefined ? o.limitPct : o.limit_pct) : undefined;
    const lim = (o && Number.isFinite(o.limitPctOverride)) ? o.limitPctOverride
      : ((_limOptV3b === null) ? 0.0 : ((_limOptV3b !== undefined && Number.isFinite(Number(_limOptV3b))) ? Number(_limOptV3b) : v14LimitPct(code, assetType, name, isIdxFlag)));
    const is20V3B = is20cmCode(code);
    const lotObj = v14LotRules(code, assetType, isIdxFlag);
    const lotSize = (o && Number.isFinite(o.lotSize) && o.lotSize > 0) ? (o.lotSize < 1 ? o.lotSize : Math.round(o.lotSize)) : lotObj.lotSize;
    const minShares = (o && Number.isFinite(o.lotSize) && o.lotSize > 0) ? (o.lotSize < 1 ? o.lotSize : Math.round(o.lotSize)) : lotObj.minShares;
    const isT0 = v14IsT0Asset(code, assetType);
    const cashYieldAnnual = Number(p.cash_yield_annual || 0.0);
    const dailyCashFactor = cashYieldAnnual > 0 ? (1.0 + (cashYieldAnnual / 100.0) / 252.0) : 1.0;

    const ma120Arr = v14CausalMa120(bars, ind);
    const invVolArr = v14CausalInvVolScale(bars, ind);
    const V3B_LOCK_PEAK_GAIN = 1.00;
    const V3B_LOCK_MAX_DD = 0.30;

    let cash = initCap;
    let shares = 0;
    let entryPrice = 0, entryDate = "", entryIdx = -1, entryCostPaid = 0, entryGross = 0, highestPx = 0;
    let belowBandDays = 0, cooldownLeft = 0;
    let pending = null;

    const trades = [];
    const equityCurve = [];
    const inPosCurve = [];
    const stopLineCurve = [];
    const dailySignalCurve = [];
    const dailyStopCurve = [];
    const skippedEntries = [];
    const deferredExits = [];
    let exposureDays = 0;
    let v3bBenchC0 = 0, v3bLastBNav = 1;
    let lastBuyReason = "", lastSellReason = "", lastBuySig = false, lastSellSig = false;

    for (let i = startIdx; i <= endIdx; i++) {
      const b = bars[i];
      const dt = String(b.date || "");
      const oPx = v14SafePosNum(b.open) || v14SafePosNum(b.close) || 0;
      const hPx = v14SafePosNum(b.high) || oPx;
      const lPx = v14SafePosNum(b.low) || oPx;
      const cPx = v14SafePosNum(b.close) || oPx;
      const prevC = i > 0 ? (v14SafePosNum(bars[i - 1].close) || 0) : 0;
      const isSusp = v14IsBarSuspended(b);

      if (i > startIdx && dailyCashFactor !== 1.0 && cash > 0) {
        cash *= dailyCashFactor;
      }

      if (pending !== null && isSusp) {
        if (pending.side === "BUY") {
          if (shares <= 0) skippedEntries.push({ date: dt, reason: "停牌无法买入" });
          pending = null;
        } else if (pending.side === "SELL") {
          deferredExits.push({ date: dt, reason: "停牌暂无法卖出" });
        } else {
          pending = null;
        }
      } else if (pending !== null && !isSusp && oPx > 0) {
        let limUpLocked = false, limDnLocked = false;
        if (lim > 0 && prevC > 0) {
          const _v3bClean = v14CleanCode(code);
          const _v3bMult = ((assetType === "etf" || assetType === "fund" || assetType === "bond") || /^(?:51|52|53|56|58|15|50|16|180|11|12)/.test(_v3bClean)) ? 1000 : 100;
          const limTolV3b = Math.min(1e-4, prevC * 1e-4);
          const _luPx = Math.floor(prevC * (1 + lim) * _v3bMult + 0.5 + 1e-12) / _v3bMult;
          const _ldPx = Math.floor(prevC * (1 - lim) * _v3bMult + 0.5 + 1e-12) / _v3bMult;
          const _luThr = _luPx > prevC + 1e-9 ? _luPx : (prevC * (1 + lim));
          const _ldThr = _ldPx < prevC - 1e-9 ? _ldPx : (prevC * (1 - lim));
          limUpLocked = (oPx >= _luThr - limTolV3b);
          limDnLocked = (oPx <= _ldThr + limTolV3b);
        }
        if (pending.side === "BUY" && shares <= 0) {
          if (limUpLocked) {
            skippedEntries.push({ date: dt, reason: "涨停一字封死无法买入" });
            pending = null;
          } else {
            const frac = Math.max(0.60, Math.min(1.00, Number(pending.target_frac || 1.0)));
            const budget = cash * frac;
            const unitCost = oPx * (1.0 + buyCost);
            let rawSh = Math.floor(budget / (unitCost * lotSize)) * lotSize;
            if (lotSize < 1) rawSh = Math.round(rawSh * 1e4) / 1e4;
            if (rawSh >= minShares) {
              const gross = rawSh * oPx;
              const fee = gross * buyCost;
              if (gross + fee <= cash + 1e-6) {
                cash = Math.max(0, cash - gross - fee);
                shares = rawSh;
                entryPrice = oPx;
                entryDate = dt;
                entryIdx = i;
                entryCostPaid = fee;
                entryGross = gross;
                highestPx = Math.max(oPx, hPx, cPx);
                belowBandDays = 0;
              }
            }
            pending = null;
          }
        } else if (pending.side === "SELL" && shares > 0) {
          if (!isT0 && i === entryIdx) {
            deferredExits.push({ date: dt, reason: "T+1当日锁仓顺延" });
          } else if (limDnLocked) {
            deferredExits.push({ date: dt, reason: "跌停封死暂无法卖出" });
          } else {
            const gross = shares * oPx;
            const fee = gross * sellCost;
            cash += Math.max(0, gross - fee);
            const netPnl = (gross - fee) - (entryGross + entryCostPaid);
            const retPct = (entryGross + entryCostPaid) > 0 ? (netPnl / (entryGross + entryCostPaid) * 100.0) : 0.0;
            const exitRsn = pending.reason || "长风捕龙·跌破半年线宽带离场";
            const hDays = Math.max(1, i - entryIdx);
            const retR2 = r2(retPct);
            trades.push({
              entry_date: entryDate,
              exit_date: dt,
              entry_price: rPrice(entryPrice),
              exit_price: rPrice(oPx),
              shares: lotSize < 1 ? Math.round(shares * 1e4) / 1e4 : Math.round(shares),
              cost_basis: r2(entryGross + entryCostPaid),
              proceeds: r2(Math.max(0, gross - fee)),
              pnl: r2(netPnl),
              net_return_pct: retR2,
              return_pct: retR2,
              hold_days: hDays,
              holding_days: hDays,
              exit_reason: exitRsn,
              reason: exitRsn,
              forced: false,
              partial: false,
            });
            shares = 0; entryPrice = 0; entryDate = ""; entryIdx = -1; highestPx = 0; belowBandDays = 0;
            cooldownLeft = 15;
            pending = null;
          }
        }
      }

      const eq = cash + shares * cPx;
      if (!Number.isFinite(v3bBenchC0) || v3bBenchC0 <= 0) {
        for (let bi = startIdx; bi <= endIdx; bi++) {
          const bc = Number(bars[bi] && bars[bi].close);
          if (Number.isFinite(bc) && bc > 0) { v3bBenchC0 = bc; break; }
        }
      }
      const _sNav = initCap > 0 ? Math.round((eq / initCap) * 1e6) / 1e6 : 1;
      const _bNav = (v3bBenchC0 > 0 && Number.isFinite(cPx) && cPx > 0) ? Math.round((cPx / v3bBenchC0) * 1e6) / 1e6 : v3bLastBNav;
      if (Number.isFinite(_bNav) && _bNav > 0) v3bLastBNav = _bNav;
      equityCurve.push({ date: dt, strategy: _sNav, benchmark: _bNav, equity: r2(eq) });
      const inPos = shares > 0;
      if (inPos) {
        exposureDays++;
        if (hPx > highestPx) highestPx = hPx;
      }
      inPosCurve.push(inPos);
      const ma120 = ma120Arr[i];
      const baseStopRef = (ma120 !== null && ma120 > 0) ? (ma120 * 0.94) : null;
      const lockStopRef = (inPos && entryPrice > 0 && highestPx >= entryPrice * (1.0 + V3B_LOCK_PEAK_GAIN))
        ? (highestPx * (1.0 - V3B_LOCK_MAX_DD)) : null;
      const stopRef = (baseStopRef !== null || lockStopRef !== null)
        ? roundStopPrice(Math.max(baseStopRef || 0, lockStopRef || 0), assetType, code) : null;
      stopLineCurve.push(inPos ? stopRef : null);

      lastBuySig = false; lastSellSig = false; lastBuyReason = ""; lastSellReason = "";
      const scaleI = invVolArr[i];
      if (!isSusp && ma120 !== null && ma120 > 0 && cPx > 0) {
        if (!inPos) {
          if (cooldownLeft > 0) {
            cooldownLeft--;
          } else if (pending === null && cPx > ma120 * 1.01) {
            const hasCybV3B = (b.mkt_cyb_above_ma60 != null);
            const hasHsV3B = (b.mkt_hs300_above_ma60 != null);
            const mktOkV3B = (hasCybV3B && hasHsV3B)
              ? (b.mkt_cyb_above_ma60 !== false || b.mkt_hs300_above_ma60 !== false)
              : (hasCybV3B ? (b.mkt_cyb_above_ma60 !== false)
                : (hasHsV3B ? (b.mkt_hs300_above_ma60 !== false) : true));
            if (mktOkV3B) {
              lastBuySig = true;
              const mktTagV3B = (b.mkt_cyb_above_ma60 === true && b.mkt_hs300_above_ma60 === true)
                ? "双指共振多头"
                : (b.mkt_cyb_above_ma60 === true ? "创业板指多头"
                  : (b.mkt_hs300_above_ma60 === true ? "沪深300多头(风格切换豁免)" : "大盘无拦截"));
              lastBuyReason = `长风捕龙：收盘站稳半年线上方(${cPx.toFixed(2)}>${(ma120 * 1.01).toFixed(2)})且${mktTagV3B}，逆波动建议仓位${Math.round(scaleI * 100)}%`;
              pending = { side: "BUY", reason: lastBuyReason, target_frac: scaleI, signal_date: dt };
            }
          }
        } else {
          if (cPx < ma120 * 0.94) belowBandDays++;
          else belowBandDays = 0;
          const v3bPeakGain = (entryPrice > 0) ? (highestPx / entryPrice - 1.0) : 0.0;
          const v3bDdFromPk = (highestPx > 0) ? (1.0 - cPx / highestPx) : 0.0;
          const hitProfLock = (v3bPeakGain >= V3B_LOCK_PEAK_GAIN) && (v3bDdFromPk >= V3B_LOCK_MAX_DD);
          if ((belowBandDays >= 5 || hitProfLock) && (pending === null || pending.side !== "SELL")) {
            lastSellSig = true;
            lastSellReason = hitProfLock
              ? `长风捕龙·翻倍利润锁：最高浮盈${(v3bPeakGain * 100).toFixed(1)}%后较峰值(${highestPx.toFixed(2)})回撤${(v3bDdFromPk * 100).toFixed(1)}%(≥30%)，锁定主升浪利润`
              : `长风捕龙：连续${belowBandDays}日收于半年线防守下沿(${(ma120 * 0.94).toFixed(2)})下方，纪律离场`;
            pending = { side: "SELL", reason: lastSellReason, signal_date: dt };
          }
        }
      }
      const _psV3b = pending ? String(pending.side || "").toUpperCase() : "";
      dailySignalCurve.push(_psV3b === "BUY" ? 1 : (_psV3b === "SELL" ? 0 : (inPos ? 1 : 0)));
      dailyStopCurve.push((stopRef !== null && stopRef > 0) ? stopRef : null);
    }

    const closeAtEnd = Boolean(o && (o.closeAtEnd || o.close_at_end));
    if (closeAtEnd && shares > 0 && endIdx >= startIdx) {
      const lastB = bars[endIdx];
      const lastDt = String(lastB.date || "");
      const lastC = v14SafePosNum(lastB.close) || entryPrice;
      const gross = shares * lastC;
      const fee = gross * sellCost;
      cash += Math.max(0, gross - fee);
      const netPnl = (gross - fee) - (entryGross + entryCostPaid);
      const retPct = (entryGross + entryCostPaid) > 0 ? (netPnl / (entryGross + entryCostPaid) * 100.0) : 0.0;
      const hDays = Math.max(1, endIdx - entryIdx);
      const retR2 = r2(retPct);
      trades.push({
        entry_date: entryDate,
        exit_date: lastDt,
        entry_price: rPrice(entryPrice),
        exit_price: rPrice(lastC),
        shares: lotSize < 1 ? (Math.round(shares * 1e4) / 1e4) : Math.round(shares),
        cost_basis: r2(entryGross + entryCostPaid),
        proceeds: r2(Math.max(0, gross - fee)),
        pnl: r2(netPnl),
        net_return_pct: retR2,
        return_pct: retR2,
        hold_days: hDays,
        holding_days: hDays,
        exit_reason: "回测末日按收盘估值强平",
        reason: "回测末日按收盘估值强平",
        forced: true,
        partial: false,
      });
      shares = 0;
      pending = null;
      lastBuySig = false;
      lastSellSig = false;
      if (equityCurve.length) {
        equityCurve[equityCurve.length - 1].equity = r2(cash);
        equityCurve[equityCurve.length - 1].strategy = initCap > 0 ? Math.round((cash / initCap) * 1e6) / 1e6 : 1;
      }
    } else if (closeAtEnd) {
      pending = null;
      lastBuySig = false;
      lastSellSig = false;
    }
    if (equityCurve.length && equityCurve[0].benchmark > 0 && Math.abs(equityCurve[0].benchmark - 1.0) > 1e-6) {
      const _b0Norm = equityCurve[0].benchmark;
      for (const pt of equityCurve) {
        pt.benchmark = Math.round((pt.benchmark / _b0Norm) * 1e6) / 1e6;
      }
    }
    const finalEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : initCap;
    const totRet = ((finalEq / initCap) - 1.0) * 100.0;
    const c0 = v3bBenchC0 > 0 ? v3bBenchC0 : 0;
    let c1 = v14SafePosNum(bars[endIdx] && bars[endIdx].close) || 0;
    if (c1 <= 0) {
      for (let bi = endIdx; bi >= startIdx; bi--) {
        const bc = v14SafePosNum(bars[bi] && bars[bi].close);
        if (bc > 0) { c1 = bc; break; }
      }
    }
    const bhRet = (c0 > 0 && c1 > 0) ? ((c1 / c0) - 1.0) * 100.0 : 0.0;
    let bhPeak = 0.0, bhMdd = 0.0;
    for (let bi = startIdx; bi <= endIdx; bi++) {
      const bc = v14SafePosNum(bars[bi] && bars[bi].close);
      if (bc > 0) {
        if (bc > bhPeak) bhPeak = bc;
        if (bhPeak > 0) {
          const bdd = ((bc / bhPeak) - 1.0) * 100.0;
          if (bdd < bhMdd) bhMdd = bdd;
        }
      }
    }
    let peak = initCap, maxDd = 0;
    for (const pt of equityCurve) {
      if (pt.equity > peak) peak = pt.equity;
      const dd = peak > 0 ? ((pt.equity / peak) - 1.0) * 100.0 : 0;
      if (dd < maxDd) maxDd = dd;
    }
    const wins = trades.filter((t) => t.pnl > 0);
    const losses = trades.filter((t) => t.pnl <= 0);
    const gw = wins.reduce((a, b) => a + b.pnl, 0);
    const gl = Math.abs(losses.reduce((a, b) => a + b.pnl, 0));
    const pf = gl > 1e-9 ? gw / gl : (gw > 0 ? 99.0 : 0.0);
    const nDays = Math.max(1, equityCurve.length);
    const yearsV3b = Math.max(nDays / 252.0, 0.12);
    const rawAnnV3b = nDays >= 30 ? (Math.pow(Math.max(0.01, finalEq / initCap), 1.0 / yearsV3b) - 1.0) * 100.0 : null;
    const annRet = rawAnnV3b !== null ? Math.max(-99.9, Math.min(500.0, rawAnnV3b)) : null;
    const inst = v14ComputeInstMetrics(equityCurve, trades, annRet, maxDd, 8, exposureDays);

    const lastBar = bars[endIdx];
    const lastClose = v14SafePosNum(lastBar.close) || 0;
    const lastMa120 = ma120Arr[endIdx];
    const lastBaseStop = (lastMa120 !== null && lastMa120 > 0) ? (lastMa120 * 0.94) : null;
    const lastLockActive = (shares > 0 && entryPrice > 0 && highestPx >= entryPrice * (1.0 + V3B_LOCK_PEAK_GAIN));
    const lastLockStop = lastLockActive ? (highestPx * (1.0 - V3B_LOCK_MAX_DD)) : null;
    const lastStop = (lastBaseStop !== null || lastLockStop !== null)
      ? roundStopPrice(Math.max(lastBaseStop || 0, lastLockStop || 0), assetType, code) : null;
    const posObj = shares > 0 ? {
      shares: lotSize < 1 ? Math.round(shares * 1e4) / 1e4 : Math.round(shares),
      entry_price: rPrice(entryPrice),
      entry_date: entryDate,
      highest_price: rPrice(highestPx),
      stop_price: lastStop,
      halved: false,
      unrealized_net_pct: entryPrice > 0 ? r2((((lastClose * (1 - sellCost)) / (entryPrice * (1 + buyCost))) - 1) * 100) : 0,
    } : null;

    const action = lastSellSig ? "SELL" : (lastBuySig ? "BUY" : (shares > 0 ? "HOLD" : "WAIT"));
    const posPctEnd = Math.round(invVolArr[endIdx] * 1000) / 10;
    const hasCybEndV3B = (lastBar.mkt_cyb_above_ma60 != null);
    const hasHsEndV3B = (lastBar.mkt_hs300_above_ma60 != null);
    const mktEndOkV3B = (hasCybEndV3B && hasHsEndV3B)
      ? (lastBar.mkt_cyb_above_ma60 !== false || lastBar.mkt_hs300_above_ma60 !== false)
      : (hasCybEndV3B ? (lastBar.mkt_cyb_above_ma60 !== false)
        : (hasHsEndV3B ? (lastBar.mkt_hs300_above_ma60 !== false) : true));
    const v3bBuyChecks = [
      { label: `收盘站稳 120 日半年线上沿 (${lastMa120 ? (lastMa120 * 1.01).toFixed(2) : "--"})`, ok: Boolean(lastMa120 && lastClose > lastMa120 * 1.01) },
      { label: "双指数或门大盘入场门控(创业板指>MA60 或 沪深300>MA60)", ok: mktEndOkV3B },
      { label: `止损冷静期已结束 (剩余 ${cooldownLeft} 日)`, ok: cooldownLeft === 0 },
    ];
    const lastPeakGainV3B = (shares > 0 && entryPrice > 0) ? (highestPx / entryPrice - 1.0) : 0.0;
    const lastDdFromPkV3B = (shares > 0 && highestPx > 0) ? (1.0 - lastClose / highestPx) : 0.0;
    const hitProfLockEnd = (lastPeakGainV3B >= V3B_LOCK_PEAK_GAIN) && (lastDdFromPkV3B >= V3B_LOCK_MAX_DD);
    const v3bSellChecks = [
      { label: `连续 5 日收盘低于半年线宽带下沿 (${lastBaseStop !== null ? lastBaseStop.toFixed(2) : "--"})`, ok: lastSellSig && !hitProfLockEnd },
      { label: lastLockActive ? `翻倍利润锁已激活：峰值保护位 ${lastLockStop.toFixed(2)} (较峰值回撤 ${(lastDdFromPkV3B * 100).toFixed(1)}%/30%)` : "翻倍利润锁：最高浮盈≥100%且较峰值回撤≥30%", ok: hitProfLockEnd },
    ];
    const lastRegimeV3b = (ind.regime && ind.regime[endIdx]) || ((ind.ma20 && ind.ma20[endIdx] && lastClose >= ind.ma20[endIdx]) ? "TREND" : "BOX");
    const lastMa20V3b = (ind.ma20 && Number.isFinite(ind.ma20[endIdx])) ? rPrice(ind.ma20[endIdx]) : null;
    const lastMa60V3b = (ind.ma60 && Number.isFinite(ind.ma60[endIdx])) ? rPrice(ind.ma60[endIdx]) : null;
    const lastRsrsV3b = (ind.rsrsRight && Number.isFinite(ind.rsrsRight[endIdx])) ? r3(ind.rsrsRight[endIdx]) : null;
    const lastEr20V3b = (ind.er20 && Number.isFinite(ind.er20[endIdx])) ? r3(ind.er20[endIdx]) : null;
    const lastRsiV3b = (ind.rsi14 && Number.isFinite(ind.rsi14[endIdx])) ? Math.round(ind.rsi14[endIdx] * 10) / 10 : null;
    const lastBias20V3b = (ind.bias20 && Number.isFinite(ind.bias20[endIdx])) ? ind.bias20[endIdx] : 0;
    const latest = {
      date: String(lastBar.date || ""),
      close: rPrice(lastClose),
      price: rPrice(lastClose),
      action,
      action_label: action === "BUY" ? `建议买入(${Math.round(posPctEnd)}%仓)` : (action === "SELL" ? "建议清仓离场" : (action === "HOLD" ? "继续持仓" : "空仓观望")),
      tone: action === "BUY" ? "buy" : (action === "SELL" ? "sell" : (action === "HOLD" ? "hold" : "neutral")),
      regime: lastRegimeV3b,
      regime_label: ({ TREND: "趋势主升", BOX: "箱体震荡", WEAK: "弱势防守" })[lastRegimeV3b] || "箱体震荡",
      ma20: lastMa20V3b,
      ma60: lastMa60V3b,
      rsrs: lastRsrsV3b,
      er20: lastEr20V3b,
      rsi: lastRsiV3b,
      bias_pct: r2(lastBias20V3b * 100),
      causal_score: v14CalcCausalScore(action, ind, endIdx, lastClose),
      position: posObj,
      in_position: shares > 0,
      target_position_pct: posPctEnd,
      v6: { cooldown_left: cooldownLeft },
      buy: { ok: action === "BUY", reason: lastBuyReason, checks: v3bBuyChecks },
      sell: { ok: action === "SELL", reason: lastSellReason, checks: v3bSellChecks },
      pre_levels: (() => {
        let _v3Hi20 = -Infinity;
        for (let k = Math.max(0, endIdx - 19); k <= endIdx; k++) {
          const hv = Number(bars[k] && bars[k].high);
          if (Number.isFinite(hv) && hv > _v3Hi20) _v3Hi20 = hv;
        }
        const _v3Bo = (Number.isFinite(_v3Hi20) && _v3Hi20 > lastClose * 1.003) ? rPrice(_v3Hi20) : (lastClose > 0 ? rPrice(lastClose * 1.03) : null);
        const _v3St = (shares === 0 && lastClose > 0 && lastStop !== null && lastStop >= lastClose) ? roundStopPrice(lastClose * 0.95, assetType, code) : lastStop;
        return Object.assign({
          close: rPrice(lastClose),
          stop_price: _v3St,
          stop_ref: _v3St,
          stop_is_active: shares > 0,
          dist_stop_pct: (_v3St && lastClose > 0) ? r2(((lastClose - _v3St) / lastClose) * 100) : null,
          breakout_20: _v3Bo,
          dist_breakout_pct: (_v3Bo && lastClose > 0) ? r2(((_v3Bo - lastClose) / lastClose) * 100) : null,
          support_ma20: lastMa20V3b,
          ma20: lastMa20V3b,
        }, computeMomentumLevel({
          action,
          inPosition: shares > 0,
          distStop: (_v3St && lastClose > 0) ? ((lastClose - _v3St) / lastClose) * 100 : null,
          inCooldown: cooldownLeft > 0,
          mode: "v3_b",
          close: lastClose,
          ma20: lastMa20V3b,
          er20: lastEr20V3b,
          cf: (ind.controlFast && Number.isFinite(ind.controlFast[endIdx])) ? ind.controlFast[endIdx] : lastMa20V3b,
          suspSellWarn: false,
        }));
      })(),
    };
    latest.weather = computeStockWeather({
      regime: lastRegimeV3b,
      action, close: lastClose, ma20: lastMa20V3b,
      rsrs: lastRsrsV3b, er20: lastEr20V3b,
      bias20: lastBias20V3b,
      stopPrice: lastStop, isSuspended: v14IsBarSuspended(lastBar),
      regimeHistory: Array.isArray(ind.regime) ? ind.regime.slice(0, endIdx + 1) : null,
    });
    latest.smart_v14 = buildSmartSignalV14({
      sig: latest, bars, mode: "v3_b", position: posObj, pending,
      deferredExits, skippedEntries, cooldownLeft, positionPct: posPctEnd, ipoFallback: false,
    });

    const visibleBarsV3b = new Array(endIdx - startIdx + 1);
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const b = bars[idx];
      const prevC = idx > 0 ? bars[idx - 1].close : b.open;
      visibleBarsV3b[idx - startIdx] = {
        date: b.date, open: b.open, high: b.high, low: b.low, close: b.close,
        volume: b.volume, volume_unit: b.volume_unit, amount: b.amount,
        change_pct: prevC > 0 ? r2(((b.close / prevC) - 1) * 100) : 0,
        ma5: (ind.ma5 && Number.isFinite(ind.ma5[idx])) ? r3(ind.ma5[idx]) : null,
        ma10: (ind.ma10 && Number.isFinite(ind.ma10[idx])) ? r3(ind.ma10[idx]) : null,
        ma20: (ind.ma20 && Number.isFinite(ind.ma20[idx])) ? r3(ind.ma20[idx]) : null,
        ma60: (ind.ma60 && Number.isFinite(ind.ma60[idx])) ? r3(ind.ma60[idx]) : null,
        llt: (ind.llt && Number.isFinite(ind.llt[idx])) ? r3(ind.llt[idx]) : null,
        control_fast: (ind.controlFast && Number.isFinite(ind.controlFast[idx])) ? r3(ind.controlFast[idx]) : null,
        control_slow: (ind.controlSlow && Number.isFinite(ind.controlSlow[idx])) ? r3(ind.controlSlow[idx]) : null,
        rsrs: (ind.rsrsRight && Number.isFinite(ind.rsrsRight[idx])) ? r3(ind.rsrsRight[idx]) : null,
        macd: (ind.macd && Number.isFinite(ind.macd[idx])) ? r3(ind.macd[idx]) : null,
        rsi: (ind.rsi14 && Number.isFinite(ind.rsi14[idx])) ? Math.round(ind.rsi14[idx] * 10) / 10 : null,
        er20: (ind.er20 && Number.isFinite(ind.er20[idx])) ? r3(ind.er20[idx]) : null,
        price_z20: (ind.priceZ20 && Number.isFinite(ind.priceZ20[idx])) ? r2(ind.priceZ20[idx]) : null,
        ser20: (ind.ser20 && Number.isFinite(ind.ser20[idx])) ? r3(ind.ser20[idx]) : null,
        sei: (ind.ser20 && Number.isFinite(ind.ser20[idx])) ? r3(ind.ser20[idx]) : null,
        regime: ind.regime ? ind.regime[idx] : undefined,
      };
    }

    const rKey = rangeKey || "1y";
    return {
      mode: "v3_b",
      mode_label: MODE_LABELS.v3_b,
      range: { key: rKey, label: RANGE_LABELS[rKey] || rKey, start: bars[startIdx].date, end: lastBar.date, display_start: bars[startIdx].date, display_end: lastBar.date },
      metrics: Object.assign({
        total_return_pct: r2(totRet),
        annual_return_pct: annRet !== null ? r2(annRet) : null,
        buy_hold_return_pct: r2(bhRet),
        benchmark_return_pct: r2(bhRet),
        benchmark_max_drawdown_pct: r2(bhMdd),
        excess_return_pct: r2(totRet - bhRet),
        max_drawdown_pct: r2(maxDd),
        trade_count: trades.length,
        trades: trades.length,
        wins: wins.length,
        losses: losses.length,
        win_rate_pct: trades.length ? r2((wins.length / trades.length) * 100) : 0,
        profit_factor: r2(pf),
        avg_hold_days: trades.length ? Math.round((trades.reduce((a, t) => a + Number(t.hold_days || 0), 0) / trades.length) * 10) / 10 : 0,
        has_open_position: shares > 0,
        exposure_pct: r2((exposureDays / nDays) * 100),
        initial_capital: r2(initCap),
        final_equity: finalEq,
      }, inst),
      latest,
      bars: visibleBarsV3b,
      trades,
      equity: equityCurve,
      stop_line: stopLineCurve,
      in_pos_curve: inPosCurve,
      start_index: startIdx,
      end_index: endIdx,
      daily_signal_curve: dailySignalCurve,
      daily_stop_curve: dailyStopCurve,
      pending,
      cash: r2(cash),
      position_pct: posPctEnd,
      _cooldown_left: cooldownLeft,
      deferred_exits: deferredExits,
      skipped_entries: skippedEntries,
      ipo_fallback_d14a: false,
    };
  }

  function runBacktestV3A(ind, p, rangeKey, customStart, customEnd, o) {
    const rawInitCap = (o && o.initialCapitalOverride !== undefined) ? o.initialCapitalOverride : p.initial_capital;
    const initCap = Number(rawInitCap);
    if (!Number.isFinite(initCap) || initCap <= 0) {
      throw new RangeError("初始资金 initial_capital 必须大于 0");
    }
    const pCore = Object.assign({}, p, { initial_capital: initCap * 0.60 });
    const oCore = Object.assign({}, o, { initialCapitalOverride: initCap * 0.60, includeSeries: true });
    const pSat = Object.assign({}, p, { initial_capital: initCap * 0.40 });
    const oSat = Object.assign({}, o, { initialCapitalOverride: initCap * 0.40, includeSeries: true });

    const resCore = runBacktestV3B(ind, pCore, rangeKey, customStart, customEnd, oCore);
    const resSat = runBacktest(ind, "d14a", pSat, rangeKey, customStart, customEnd, oSat);

    const eqCore = resCore.equity || [];
    const eqSat = resSat.equity || [];
    const nEq = Math.min(eqCore.length, eqSat.length);
    const equityCurve = [];
    const stopLineCurve = [];
    const inPosCurve = [];
    let exposureDays = 0;
    for (let i = 0; i < nEq; i++) {
      const vc = Number(eqCore[i].equity !== undefined ? eqCore[i].equity : eqCore[i].strategy || 0);
      const vs = Number(eqSat[i].equity !== undefined ? eqSat[i].equity : eqSat[i].strategy || 0);
      const _eqSum = vc + vs;
      const _sNavA = initCap > 0 ? Math.round((_eqSum / initCap) * 1e6) / 1e6 : 1;
      const _bNavA = (eqSat[i] && Number.isFinite(Number(eqSat[i].benchmark))) ? Number(eqSat[i].benchmark) : ((eqCore[i] && Number.isFinite(Number(eqCore[i].benchmark))) ? Number(eqCore[i].benchmark) : 1);
      equityCurve.push({ date: eqCore[i].date, strategy: _sNavA, benchmark: _bNavA, equity: r2(_eqSum) });
      const sc = resCore.stop_line && resCore.stop_line[i] !== undefined ? resCore.stop_line[i] : null;
      const ss = resSat.stop_line && resSat.stop_line[i] !== undefined ? resSat.stop_line[i] : null;
      stopLineCurve.push(sc !== null ? sc : ss);
      const ip = Boolean((resCore.in_pos_curve && resCore.in_pos_curve[i]) || (resSat.in_pos_curve && resSat.in_pos_curve[i]) || ss !== null);
      inPosCurve.push(ip);
      if (ip) exposureDays++;
    }

    const trades = []
      .concat((resCore.trades || []).map((t) => Object.assign({}, t, { sleeve: "底仓·长牛不放(60%)" })))
      .concat((resSat.trades || []).map((t) => Object.assign({}, t, { sleeve: "活仓·稳步趋势(40%)" })));
    trades.sort((a, b) => v14AsciiCmp(String(a.exit_date || ""), String(b.exit_date || "")) || v14AsciiCmp(String(a.entry_date || ""), String(b.entry_date || "")));

    if (equityCurve.length && equityCurve[0].benchmark > 0 && Math.abs(equityCurve[0].benchmark - 1.0) > 1e-6) {
      const _b0V3A = equityCurve[0].benchmark;
      for (const pt of equityCurve) {
        pt.benchmark = Math.round((pt.benchmark / _b0V3A) * 1e6) / 1e6;
      }
    }
    const finalEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : initCap;
    const totRet = ((finalEq / initCap) - 1.0) * 100.0;
    const _rawBhV3A = Number((resSat.metrics && (resSat.metrics.benchmark_return_pct != null ? resSat.metrics.benchmark_return_pct : resSat.metrics.buy_hold_return_pct)) ?? (resCore.metrics && resCore.metrics.benchmark_return_pct) ?? 0);
    const bhRet = Number.isFinite(_rawBhV3A) ? _rawBhV3A : 0;
    let peak = initCap, maxDd = 0;
    for (const pt of equityCurve) {
      if (pt.equity > peak) peak = pt.equity;
      const dd = peak > 0 ? ((pt.equity / peak) - 1.0) * 100.0 : 0;
      if (dd < maxDd) maxDd = dd;
    }
    const wins = trades.filter((t) => Number(t.pnl || 0) > 0);
    const losses = trades.filter((t) => Number(t.pnl || 0) <= 0);
    const gw = wins.reduce((a, b) => a + Number(b.pnl || 0), 0);
    const gl = Math.abs(losses.reduce((a, b) => a + Number(b.pnl || 0), 0));
    const pf = gl > 1e-9 ? gw / gl : (gw > 0 ? 99.0 : 0.0);
    const nDays = Math.max(1, equityCurve.length);
    const annRet = finalEq > 0 ? (Math.pow(finalEq / initCap, 252.0 / nDays) - 1.0) * 100.0 : -100.0;
    const inst = v14ComputeInstMetrics(equityCurve, trades, annRet, maxDd, 12, exposureDays);

    const corePos = resCore.latest && resCore.latest.position;
    const satPos = resSat.latest && resSat.latest.position;
    const coreW = corePos ? ((resCore.position_pct || 100) * 0.60) : 0.0;
    const satW = satPos ? 40.0 : 0.0;
    const combPct = (corePos || satPos) ? (Math.round((coreW + satW) * 10) / 10) : 100.0;
    let combPos = null;
    if (corePos || satPos) {
      const _v3aCode = (o && o.code) || (ind && ind.code) || "";
      const _v3aAt = (o && (o.assetType || o.asset_type)) || "stock";
      const _v3aLot = v14LotRules(_v3aCode, _v3aAt, Boolean(o && o.isIndex)).lotSize;
      const _shRaw = Number((corePos && corePos.shares) || 0) + Number((satPos && satPos.shares) || 0);
      const shTot = _v3aLot < 1 ? (Math.round(_shRaw * 1e4) / 1e4) : Math.round(_shRaw);
      combPos = {
        shares: shTot,
        entry_price: (corePos || satPos).entry_price,
        entry_date: (corePos || satPos).entry_date || "",
        stop_price: stopLineCurve[stopLineCurve.length - 1],
        halved: Boolean(satPos && satPos.halved),
        unrealized_net_pct: r2(Number((corePos && corePos.unrealized_net_pct) || 0) * 0.60 + Number((satPos && satPos.unrealized_net_pct) || 0) * 0.40),
        sleeve_detail: { core_holding: Boolean(corePos), sat_holding: Boolean(satPos), target_position_pct: combPct },
      };
    }

    const satPendRaw = resSat.pending || null;
    const combPending = resCore.pending
      ? (satPendRaw
        ? Object.assign({}, resCore.pending, {
            sleeve_scope: "both",
            reason: String(resCore.pending.reason || "") + `（同步提示：活仓40%亦触发${String(satPendRaw.side || "").toUpperCase()}：${String(satPendRaw.reason || "")}）`,
          })
        : resCore.pending)
      : ((satPendRaw && corePos)
        ? Object.assign({}, satPendRaw, {
            sleeve_scope: "sat_only",
            reason: (String(satPendRaw.side || "").toUpperCase() === "SELL" ? "活仓(40%)触发清仓，底仓(60%)继续持有：" : (String(satPendRaw.side || "").toUpperCase() === "SELL_HALF" ? "活仓(40%)触发减半，底仓(60%)继续持有：" : "活仓(40%)触发加仓，底仓(60%)维持持有：")) + String(satPendRaw.reason || ""),
          })
        : satPendRaw);
    const combDeferred = (Array.isArray(resCore.deferred_exits) ? resCore.deferred_exits : []).concat(Array.isArray(resSat.deferred_exit_events) ? resSat.deferred_exit_events : (Array.isArray(resSat.deferred_exits) ? resSat.deferred_exits : []));
    const combSkipped = (Array.isArray(resCore.skipped_entries) ? resCore.skipped_entries : []).concat(Array.isArray(resSat.skipped_entry_events) ? resSat.skipped_entry_events : (Array.isArray(resSat.skipped_entries) ? resSat.skipped_entries : []));
    const cdLeft = Number(resCore._cooldown_left || (resCore.latest && resCore.latest.v6 && resCore.latest.v6.cooldown_left) || 0);

    const latest = Object.assign({}, resCore.latest || resSat.latest || {});
    if (combPending && combPending.side) {
      const pAct = String(combPending.side).toUpperCase();
      latest.action = pAct;
      latest.action_label = pAct === "BUY" ? "建议全仓买入" : (pAct === "SELL" ? "建议清仓离场" : (pAct === "SELL_HALF" ? "建议分批锁利" : (pAct === "HOLD" ? "继续持仓" : "空仓观望")));
      latest.tone = pAct === "BUY" ? "buy" : ((pAct === "SELL" || pAct === "SELL_HALF") ? "sell" : (pAct === "HOLD" ? "hold" : "neutral"));
      if (pAct === "SELL" || pAct === "SELL_HALF") latest.sell = Object.assign({}, latest.sell || {}, { ok: true, reason: combPending.reason || "" });
      if (pAct === "BUY") latest.buy = Object.assign({}, latest.buy || {}, { ok: true, reason: combPending.reason || "" });
    } else if (combPos && (!latest.action || latest.action === "WAIT")) {
      latest.action = "HOLD";
      latest.action_label = "继续持仓";
      latest.tone = "hold";
    }
    latest.position = combPos;
    latest.in_position = Boolean(combPos);
    const _v3aStop = (combPos && Number.isFinite(Number(combPos.stop_price)) && Number(combPos.stop_price) > 0)
      ? Number(combPos.stop_price)
      : (stopLineCurve.length && Number.isFinite(Number(stopLineCurve[stopLineCurve.length - 1])) && Number(stopLineCurve[stopLineCurve.length - 1]) > 0
        ? Number(stopLineCurve[stopLineCurve.length - 1]) : null);
    {
      const _v3aClose = Number(latest.close || 0);
      const _v3aEi = Math.max(0, ((ind && ind.bars) ? ind.bars.length - 1 : 0));
      const _v3aMom = computeMomentumLevel({
        action: latest.action || "WAIT",
        inPosition: Boolean(combPos),
        distStop: (_v3aStop !== null && _v3aClose > 0) ? ((_v3aClose - _v3aStop) / _v3aClose) * 100 : null,
        inCooldown: cdLeft > 0,
        mode: "v3_a",
        close: _v3aClose,
        ma20: (ind && ind.ma20 && Number.isFinite(ind.ma20[_v3aEi])) ? ind.ma20[_v3aEi] : null,
        er20: (ind && ind.er20 && Number.isFinite(ind.er20[_v3aEi])) ? ind.er20[_v3aEi] : null,
        cf: (ind && ind.controlFast && Number.isFinite(ind.controlFast[_v3aEi])) ? ind.controlFast[_v3aEi] : ((ind && ind.ma20 && Number.isFinite(ind.ma20[_v3aEi])) ? ind.ma20[_v3aEi] : null),
        suspSellWarn: false,
      });
      latest.pre_levels = Object.assign({}, latest.pre_levels || {}, _v3aStop !== null ? {
        stop_price: _v3aStop,
        stop_ref: _v3aStop,
        dist_stop_pct: _v3aClose > 0 ? r2(((_v3aClose - _v3aStop) / _v3aClose) * 100) : null,
      } : {}, _v3aMom);
    }
    if (!Number.isFinite(latest.causal_score)) {
      latest.causal_score = v14CalcCausalScore(latest.action || "WAIT", ind, ((ind && ind.bars) ? ind.bars.length - 1 : 0), Number(latest.close || 0));
    }
    if (!latest.weather) {
      const _ei = Math.max(0, ((ind && ind.bars) ? ind.bars.length - 1 : 0));
      const _lc = Number(latest.close || 0), _m20 = (ind && ind.ma20) ? ind.ma20[_ei] : null;
      latest.weather = computeStockWeather({
        regime: (_m20 && _lc >= _m20) ? "TREND" : "BOX", action: latest.action || "WAIT", close: _lc, ma20: _m20,
        rsrs: (ind && ind.rsrs) ? ind.rsrs[_ei] : null, er20: (ind && ind.er20) ? ind.er20[_ei] : null,
        bias20: (_m20 && _m20 > 0) ? ((_lc / _m20 - 1) * 100) : 0, stopPrice: _v3aStop,
      });
    }
    latest.smart_v14 = buildSmartSignalV14({
      sig: latest,
      bars: (ind && ind.bars) || [],
      mode: "v3_a",
      position: combPos,
      pending: combPending,
      deferredExits: combDeferred,
      skippedEntries: combSkipped,
      cooldownLeft: cdLeft,
      positionPct: combPct,
      ipoFallback: Boolean(resCore.ipo_fallback_d14a),
    });

    return {
      mode: "v3_a",
      mode_label: MODE_LABELS.v3_a,
      range: resCore.range,
      bars: resCore.bars || resSat.bars || [],
      metrics: Object.assign({
        total_return_pct: r2(totRet),
        annual_return_pct: r2(annRet),
        buy_hold_return_pct: r2(bhRet),
        benchmark_return_pct: r2(bhRet),
        benchmark_max_drawdown_pct: Number((resCore.metrics && resCore.metrics.benchmark_max_drawdown_pct !== undefined) ? resCore.metrics.benchmark_max_drawdown_pct : (resSat.metrics && resSat.metrics.benchmark_max_drawdown_pct) || 0),
        excess_return_pct: r2(totRet - bhRet),
        max_drawdown_pct: r2(maxDd),
        trade_count: trades.length,
        trades: trades.length,
        win_rate_pct: trades.length ? r2((wins.length / trades.length) * 100) : 0,
        profit_factor: r2(pf),
        exposure_pct: r2((exposureDays / nDays) * 100),
        initial_capital: r2(initCap),
        final_equity: finalEq,
      }, inst),
      latest,
      pending: combPending,
      trades,
      equity: equityCurve,
      stop_line: stopLineCurve,
      in_pos_curve: inPosCurve,
      position_pct: combPct,
      _cooldown_left: cdLeft,
      deferred_exits: combDeferred,
      skipped_entries: combSkipped,
      ipo_fallback_d14a: Boolean(resCore.ipo_fallback_d14a),
    };
  }

  function v14StdDdof0(vals) {
    const n = vals.length;
    if (n <= 1) return 0;
    let m = 0;
    for (let i = 0; i < n; i++) m += vals[i];
    m /= n;
    let v = 0;
    for (let i = 0; i < n; i++) { const d = vals[i] - m; v += d * d; }
    v /= n;
    return (v > 0 && Number.isFinite(v)) ? Math.sqrt(v) : 0;
  }

  function buildRebalanceOrders({ total_capital = 200000, target_weights = {}, latest_prices = {}, current_holdings = {}, names_map = {}, suspended_codes = [], asset_type = "etf", lot_size = 100, min_trade_yuan = 500 } = {}) {
    const capFin = v14SafeFinNum(total_capital);
    const cap = Math.max(0, capFin !== null ? capFin : 0);
    const lot = Math.max(1, Math.round(lot_size || 100));
    const lotFor = (c) => {
      if (lot_size !== 100) return { lotSize: lot, minShares: lot };
      try {
        if (typeof v14LotRules === "function") {
          const lr = v14LotRules(c, asset_type, false);
          if (lr && lr.lotSize > 0 && lr.minShares > 0) return { lotSize: lr.lotSize, minShares: lr.minShares };
        }
      } catch (_) {}
      return { lotSize: lot, minShares: lot };
    };
    const feeFor = (c, side) => v14CostRates(asset_type, null, side, c, (names_map && names_map[c]) || "");
    const holdings = {};
    for (const [k, v] of Object.entries(current_holdings || {})) {
      const fv = v14SafeFinNum(v);
      if (fv !== null && fv > 0) {
        const { lotSize: klot } = lotFor(String(k));
        holdings[String(k)] = klot < 1 ? (Math.round(fv * 1e4) / 1e4) : Math.floor(fv + 0.5 + 1e-12);
      }
    }
    const suspSet = new Set((suspended_codes || []).map((c) => String(c)));

    let heldVal = 0;
    const missingQuoteCodes = [];
    for (const [code, sh] of Object.entries(holdings)) {
      const px = v14SafePosNum(latest_prices && latest_prices[code]);
      if (sh > 0 && px !== null) {
        heldVal += sh * px;
      } else if (sh > 0 && px === null) {
        missingQuoteCodes.push(code);
      }
    }
    const incompleteValuation = missingQuoteCodes.length > 0;
    const effCap = Math.max(cap, heldVal);
    let availCash = incompleteValuation ? 0 : Math.max(0, effCap - heldVal);
    const codeSet = new Set(Object.keys(target_weights || {}));
    const rawTw = {};
    let sumTw = 0;
    for (const [k, v] of Object.entries(target_weights || {})) {
      const fv = Math.max(0, v14SafeFinNum(v) || 0);
      rawTw[k] = fv;
      sumTw += fv;
    }
    const normTw = {};
    if (sumTw > 1.0 + 1e-9) {
      for (const [k, v] of Object.entries(rawTw)) normTw[k] = v / sumTw;
    } else {
      Object.assign(normTw, rawTw);
    }
    target_weights = normTw;
    for (const [c, sh] of Object.entries(holdings)) if (sh > 0) codeSet.add(c);
    const allCodes = Array.from(codeSet).sort(v14AsciiCmp);

    const sells = [], buys = [], holds = [], skippedNotes = [];
    const missingQuoteSet = new Set(missingQuoteCodes);
    for (const mCode of missingQuoteCodes) {
      skippedNotes.push(`${mCode} 缺少最新报价，已冻结原有持仓不计入可用现金`);
    }
    const missingTargetQuotes = [];
    for (const code of allCodes) {
      const twCheck = Math.max(0, v14SafeFinNum(normTw && normTw[code]) || 0);
      const pxCheck = v14SafePosNum(latest_prices && latest_prices[code]);
      if (twCheck > 0 && pxCheck === null && !missingQuoteSet.has(code)) {
        missingTargetQuotes.push(code);
        skippedNotes.push(`${(names_map && names_map[code]) || code}(${code}) 缺少最新报价，无法计算买入股数已跳过`);
      }
    }
    let estFeeTotal = 0;
    const unitFor = (c) => {
      const atL = String(asset_type || "").toLowerCase();
      const rawC = String(c || "").trim().toUpperCase();
      const cleanC = v14CleanCode(rawC);
      if (atL === "crypto" || rawC.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(cleanC)) return "枚/份";
      if (atL === "etf" || atL === "fund" || (/^\d{6}$/.test(cleanC) && (/^(?:51|56|58)\d{4}$/.test(cleanC) || /^159\d{3}$/.test(cleanC)))) return "份";
      return "股";
    };
    const pxDec = asset_type === "etf" ? 3 : 2;
    const etfSlipBuf = asset_type === "etf" ? 0.01 : 0.0;

    for (const code of allCodes) {
      const px = v14SafePosNum(latest_prices && latest_prices[code]);
      if (px === null) continue;
      const curSh = holdings[code] || 0;
      const tw = Math.max(0, v14SafeFinNum(target_weights && target_weights[code]) || 0);
      if (suspSet.has(code) && curSh > 0) {
        holds.push({
          code, name: names_map[code] || code, action: "HOLD", action_label: "停牌锁定持有",
          current_shares: curSh, target_shares: curSh, delta_shares: 0,
          price: r4(px), est_amount: r2(curSh * px), target_weight_pct: r2(tw * 100),
        });
        continue;
      }
      const { lotSize: clot, minShares: cmin } = lotFor(code);
      const sellFeeC = feeFor(code, "sell");
      let tgtSh = Math.floor(((effCap * tw) / (px * clot)) + 1e-9) * clot;
      if (clot < 1) tgtSh = Math.round(tgtSh * 1e4) / 1e4;
      if (tgtSh > 0 && tgtSh < cmin) tgtSh = 0;
      if (curSh > tgtSh) {
        let diff = curSh - tgtSh;
        if (tgtSh > 0) {
          diff = Math.floor((diff / clot) + 1e-9) * clot;
          if (clot < 1) diff = Math.round(diff * 1e4) / 1e4;
        } else {
          diff = curSh;
        }
        let minSellBlocked = false;
        if (cmin > clot && tgtSh > 0) {
          if ((curSh - diff) > 0 && (curSh - diff) < cmin) {
            diff = curSh >= cmin ? Math.floor((curSh - cmin) / clot) * clot : 0;
          }
          if (diff > 0 && diff < cmin) {
            diff = 0;
            minSellBlocked = true;
          } else if (diff === 0 && curSh > tgtSh) {
            minSellBlocked = true;
          }
        }
        if (diff > 0 && (tgtSh === 0 || diff * px >= min_trade_yuan)) {
          const gross = diff * px;
          const fee = gross * sellFeeC;
          availCash += Math.max(0, gross - fee);
          estFeeTotal += fee;
          const uLblS = unitFor(code);
          sells.push({
            code, name: names_map[code] || code, action: "SELL",
            action_label: tgtSh > 0 ? `卖出 ${diff} ${uLblS}` : `清仓 ${diff} ${uLblS}`,
            current_shares: curSh, target_shares: clot < 1 ? (Math.round((curSh - diff) * 1e4) / 1e4) : (curSh - diff), delta_shares: clot < 1 ? (-Math.round(diff * 1e4) / 1e4) : -diff,
            price: rPrice(px), est_amount: r2(gross), target_weight_pct: r2(tw * 100),
          });
        } else if (curSh > 0) {
          if (minSellBlocked) skippedNotes.push(`${names_map[code] || code}(${code}) 单笔减仓须≥${cmin}股且剩余≥${cmin}股，已维持持仓`);
          holds.push({ code, name: names_map[code] || code, action: "HOLD", action_label: "继续持有", current_shares: curSh, target_shares: curSh, delta_shares: 0, price: r4(px), est_amount: r2(curSh * px), target_weight_pct: r2(tw * 100) });
        }
      }
    }

    const p1Handled = new Set(sells.concat(holds).map((o) => o.code));
    const buyCands = [];
    for (const code of allCodes) {
      if (suspSet.has(code) || p1Handled.has(code)) continue;
      const px = v14SafePosNum(latest_prices && latest_prices[code]);
      if (px === null) continue;
      const curSh = holdings[code] || 0;
      const tw = Math.max(0, v14SafeFinNum(target_weights && target_weights[code]) || 0);
      const { lotSize: clotB, minShares: cminB } = lotFor(code);
      let tgtSh = Math.floor(((effCap * (1 - etfSlipBuf) * tw) / (px * clotB)) + 1e-9) * clotB;
      if (clotB < 1) tgtSh = Math.round(tgtSh * 1e4) / 1e4;
      if (tgtSh > 0 && tgtSh < cminB) tgtSh = 0;
      if (tgtSh > curSh) buyCands.push({ tw, code, px, curSh, tgtSh });
      else if (tgtSh <= curSh && curSh > 0) {
        holds.push({ code, name: names_map[code] || code, action: "HOLD", action_label: "继续持有", current_shares: curSh, target_shares: curSh, delta_shares: 0, price: r4(px), est_amount: r2(curSh * px), target_weight_pct: r2(tw * 100) });
      }
    }
    buyCands.sort((a, b) => (b.tw - a.tw) || v14AsciiCmp(a.code, b.code));
    for (const { tw, code, px, curSh, tgtSh } of buyCands) {
      const want = tgtSh - curSh;
      const { lotSize: clotE, minShares: cminE } = lotFor(code);
      const buyFeeC = feeFor(code, "buy");
      const spendableCash = Math.max(0, availCash - effCap * etfSlipBuf);
      let maxAfford = Math.floor((spendableCash / (px * (1 + buyFeeC) * clotE)) + 1e-9) * clotE;
      if (clotE < 1) maxAfford = Math.round(maxAfford * 1e4) / 1e4;
      let execSh = Math.min(want, maxAfford);
      execSh = Math.floor((execSh / clotE) + 1e-9) * clotE;
      if (clotE < 1) execSh = Math.round(execSh * 1e4) / 1e4;
      let minBuyBlocked = false;
      if (execSh > 0 && execSh < cminE) { execSh = 0; minBuyBlocked = true; }
      if (execSh >= cminE && execSh * px >= min_trade_yuan) {
        const gross = execSh * px;
        const fee = gross * buyFeeC;
        availCash = Math.max(0, availCash - gross - fee);
        estFeeTotal += fee;
        const uLblB = unitFor(code);
        buys.push({
          code, name: names_map[code] || code, action: "BUY",
          action_label: `买入 ${execSh} ${uLblB}`,
          current_shares: curSh, target_shares: clotE < 1 ? (Math.round((curSh + execSh) * 1e4) / 1e4) : (curSh + execSh), delta_shares: execSh,
          price: rPrice(px), est_amount: r2(gross), target_weight_pct: r2(tw * 100),
        });
      } else {
        if (minBuyBlocked) skippedNotes.push(`${names_map[code] || code}(${code}) 单笔买入须≥${cminE}股，当前预算/增量不足已跳过`);
        if (curSh > 0) {
          holds.push({ code, name: names_map[code] || code, action: "HOLD", action_label: "继续持有", current_shares: curSh, target_shares: curSh, delta_shares: 0, price: r4(px), est_amount: r2(curSh * px), target_weight_pct: r2(tw * 100) });
        }
      }
    }

    const orders = sells.concat(buys, holds);
    const _fmtJsR = (v, d) => { const sc = Math.pow(10, d); const n = Number(v); return ((n >= 0 ? Math.floor(n * sc + 0.5 + 1e-12) : -Math.floor(-n * sc + 0.5 + 1e-12)) / sc).toFixed(d); };
    const _fmtRebalPx = (v, baseDec) => {
      const fv = Number(v);
      const av = Math.abs(fv);
      if (av > 0 && av < 1) {
        const dec = av < 0.01 ? 8 : Math.max(baseDec, 4);
        let s = _fmtJsR(fv, dec).replace(/0+$/, "").replace(/\.$/, "");
        const dotIdx = s.indexOf(".");
        if (dotIdx >= 0 && (s.length - dotIdx - 1) < baseDec) s = _fmtJsR(fv, baseDec);
        return s;
      }
      return _fmtJsR(fv, baseDec);
    };
    const lines = [`【浩子搞钱助手 · 整手调仓指令单】总资金 ¥${Math.round(effCap)}`];
    for (const o of sells) lines.push(`- [卖] ${o.name}(${o.code}) ${o.action_label} @ ~${_fmtRebalPx(o.price, pxDec)} (目标 ${_fmtJsR(o.target_weight_pct, 1)}%)`);
    for (const o of buys) lines.push(`- [买] ${o.name}(${o.code}) ${o.action_label} @ ~${_fmtRebalPx(o.price, pxDec)} (目标 ${_fmtJsR(o.target_weight_pct, 1)}%)`);
    for (const o of holds) lines.push(`- [持] ${o.name}(${o.code}) ${o.action_label} ${o.target_shares} ${unitFor(o.code)} (目标 ${_fmtJsR(o.target_weight_pct, 1)}%)`);
    for (const sn of skippedNotes) lines.push(`- [跳过] ${sn}`);
    lines.push(`- [现金/货基] 预留 ¥${Math.round(availCash)}（预估双边费用 ¥${_fmtJsR(estFeeTotal, 1)}）`);
    return {
      orders, sell_count: sells.length, buy_count: buys.length, hold_count: holds.length,
      skipped_notes: skippedNotes,
      missing_target_quotes: missingTargetQuotes,
      incomplete_valuation: incompleteValuation,
      remaining_cash: r2(availCash),
      remaining_cash_pct: effCap > 0 ? Math.round((availCash / effCap) * 1000) / 10 : 100.0,
      est_fee_yuan: r2(estFeeTotal),
      copy_text: lines.join("\n"),
    };
  }

  function computeEtfRotationE2A(etfItems, { total_capital = 200000, current_holdings = null, gold_code = "sh518880", gold_cap = 0.60, top_k = 3, breadth_min = 3, target_vol = 0.12 } = {}) {
    const _gcNum = (gold_cap === "" || gold_cap === null || gold_cap === undefined) ? NaN : Number(gold_cap);
    const gCap = Number.isFinite(_gcNum) ? Math.max(0, Math.min(1, _gcNum)) : 0.60;
    const _bNum = (breadth_min === "" || breadth_min === null || breadth_min === undefined) ? NaN : Number(breadth_min);
    const bMin = (Number.isFinite(_bNum) && _bNum > 0) ? Math.max(1, Math.round(_bNum)) : 3;
    const equityScores = [];
    const latestPrices = {};
    const namesMap = {};
    const suspendedCodes = new Set();
    let goldAboveMa50 = false, resolvedGoldCode = gold_code, breadthCnt = 0, equityTotal = 0;

    for (const item of (etfItems || [])) {
      const code = String(item.code || item.secid || item.symbol || "").trim();
      const name = String(item.name || code);
      const bars = item.bars || [];
      if (!code || bars.length < 61) continue;
      const winCloses = [];
      let bad = false;
      for (let j = bars.length - 61; j < bars.length; j++) {
        const cv = v14SafePosNum(bars[j] && bars[j].close);
        if (cv === null) { bad = true; break; }
        winCloses.push(cv);
      }
      if (bad) continue;
      const c = winCloses[winCloses.length - 1];
      latestPrices[code] = c;
      namesMap[code] = name;
      if (v14IsBarSuspended(bars[bars.length - 1])) {
        suspendedCodes.add(code);
        continue;
      }
      let s50 = 0;
      for (let j = winCloses.length - 50; j < winCloses.length; j++) s50 += winCloses[j];
      const ma50 = s50 / 50.0;
      const mom20 = c / winCloses[winCloses.length - 21] - 1.0;
      const mom60 = c / winCloses[0] - 1.0;
      const rets20 = [];
      for (let j = winCloses.length - 20; j < winCloses.length; j++) {
        rets20.push(winCloses[j] / winCloses[j - 1] - 1.0);
      }
      const vol20 = v14StdDdof0(rets20) * Math.sqrt(252.0);
      const aboveMa50 = c > ma50;
      if (code === gold_code || name.includes("黄金")) {
        resolvedGoldCode = code;
        goldAboveMa50 = aboveMa50;
        continue;
      }
      equityTotal++;
      if (aboveMa50) {
        breadthCnt++;
        const riskAdj = (0.5 * (mom20 + mom60)) / Math.max(vol20, 0.05);
        equityScores.push({
          code, name, close: r4(c), ma50: r4(ma50),
          mom20_pct: r2(mom20 * 100), mom60_pct: r2(mom60 * 100), vol20_pct: r2(vol20 * 100),
          risk_adj: r4(riskAdj), vol20: Math.max(vol20, 0.08),
        });
      }
    }

    equityScores.sort((a, b) => (b.risk_adj - a.risk_adj) || v14AsciiCmp(a.code, b.code));
    const targetWeights = {};
    const defenseMode = breadthCnt < bMin || equityScores.length === 0;
    let cashWeight = 0, tempLabel = "", smartV14 = null;

    if (defenseMode) {
      if (gCap > 0 && goldAboveMa50 && latestPrices[resolvedGoldCode]) targetWeights[resolvedGoldCode] = r4(gCap);
      const sumW = Object.values(targetWeights).reduce((a, b) => a + b, 0);
      cashWeight = Math.max(0, 1.0 - sumW);
      tempLabel = `偏冷避险（仅 ${breadthCnt}/${Math.max(1, equityTotal)} 只权益 ETF 站稳 50 日线）`;
      smartV14 = {
        state_code: "DEFENSE_HEDGE",
        badge_label: "避险模式",
        headline: `市场走弱触发避险 · 自动切入黄金 ${Math.round((targetWeights[resolvedGoldCode] || 0) * 100)}% + 货基 ${Math.round(cashWeight * 100)}%`,
        plain_reason: `当前仅 ${breadthCnt}/${Math.max(1, equityTotal)} 只核心权益 ETF 在趋势线上，系统自动清空权益并启用黄金避险（严格封顶 ${Math.round(gCap * 100)}%）。`,
        defense_line: `等待至少 ${bMin} 只核心权益 ETF 重新站稳 50 日线后恢复进攻`,
        urgency: "action",
      };
    } else {
      const picked = equityScores.slice(0, Math.max(1, top_k));
      const invVols = picked.map((p) => 1.0 / p.vol20);
      const sIv = invVols.reduce((a, b) => a + b, 0);
      const rawW = invVols.map((iv) => iv / sIv);
      let estPortVol = 0;
      for (let k = 0; k < picked.length; k++) estPortVol += rawW[k] * picked[k].vol20;
      const _tvNum = Number(target_vol); const tvScale = Math.min(1.0, (Number.isFinite(_tvNum) && _tvNum > 0 ? _tvNum : 0.12) / Math.max(estPortVol, 0.05));
      for (let k = 0; k < picked.length; k++) targetWeights[picked[k].code] = r4(rawW[k] * tvScale);
      const sumEq = Object.values(targetWeights).reduce((a, b) => a + b, 0);
      const rem = Math.max(0, 1.0 - sumEq);
      if (gCap > 0 && rem > 0.02 && goldAboveMa50 && latestPrices[resolvedGoldCode]) {
        const gw = Math.min(rem, gCap);
        if (gw > 0) targetWeights[resolvedGoldCode] = r4(gw);
      }
      const sumAll = Object.values(targetWeights).reduce((a, b) => a + b, 0);
      cashWeight = Math.max(0, 1.0 - sumAll);
      tempLabel = `偏暖进攻（${breadthCnt}/${Math.max(1, equityTotal)} 只权益 ETF 站稳 50 日线）`;
      smartV14 = {
        state_code: "HOLD_PROFIT_OR_NORMAL",
        badge_label: "正常轮动",
        headline: `市场温度偏暖 · 精选前 ${picked.length} 只核心 ETF 轮动`,
        plain_reason: `已有 ${breadthCnt}/${Math.max(1, equityTotal)} 只核心权益 ETF 走稳，按风险调整动量与逆波动自动配仓，剩余 ${Math.round(cashWeight * 100)}% 留作货基缓冲。`,
        defense_line: `权益广度跌破 ${bMin} 只时自动切换黄金/货基避险`,
        urgency: "normal",
      };
    }

    const rebalance = buildRebalanceOrders({
      total_capital, target_weights: targetWeights, latest_prices: latestPrices,
      current_holdings, names_map: namesMap, asset_type: "etf", lot_size: 100, suspended_codes: Array.from(suspendedCodes),
    });

    return {
      engine_id: "etf_e2a",
      engine_name: "核心ETF轮动",
      cadence_days: 10,
      gold_cap: gCap,
      breadth: breadthCnt,
      equity_total: equityTotal,
      defense_mode: defenseMode,
      temperature_label: tempLabel,
      target_weights: targetWeights,
      cash_weight: r4(cashWeight),
      ranked_etfs: equityScores,
      smart_v14: smartV14,
      rebalance,
    };
  }

  function computeStockRotationF1(universeItems, { total_capital = 200000, current_holdings = null, k = 20, bond_ballast_20 = false, l1_soft_switch = false, l1_exposure = 1.0 } = {}) {
    const _kNum = (k === "" || k === null || k === undefined) ? NaN : Number(k);
    const kEff = (Number.isFinite(_kNum) && _kNum > 0) ? Math.max(1, Math.round(_kNum)) : 20;
    const capFin = v14SafeFinNum(total_capital);
    const cap = Math.max(0, capFin !== null ? capFin : 0);
    const rows = [];
    const latestPrices = {};
    const namesMap = {};
    const suspendedCodes = [];
    const heldCodes = new Set(Object.entries(current_holdings || {}).filter(([, sh]) => (v14SafeFinNum(sh) || 0) > 0).map(([c]) => String(c)));

    for (const item of (universeItems || [])) {
      const code = String(item.code || item.secid || item.symbol || "").trim();
      const name = String(item.name || code);
      const bars = item.bars || [];
      if (!code || bars.length < 61) continue;
      const isSusp = v14IsBarSuspended(bars[bars.length - 1]);
      const cLast = v14SafePosNum(bars[bars.length - 1] && bars[bars.length - 1].close);
      if (isSusp) {
        if (heldCodes.has(code) && cLast !== null) {
          latestPrices[code] = cLast;
          namesMap[code] = name;
          suspendedCodes.push(code);
        }
        continue;
      }
      const winCloses = [];
      let bad = false;
      for (let j = bars.length - 61; j < bars.length; j++) {
        const cv = v14SafePosNum(bars[j] && bars[j].close);
        if (cv === null) { bad = true; break; }
        winCloses.push(cv);
      }
      if (bad) continue;
      const c = winCloses[winCloses.length - 1];
      latestPrices[code] = c;
      namesMap[code] = name;
      const mom60 = c / winCloses[0] - 1.0;
      const rets60 = [];
      for (let j = 1; j < winCloses.length; j++) rets60.push(winCloses[j] / winCloses[j - 1] - 1.0);
      const vol60 = v14StdDdof0(rets60) * Math.sqrt(252.0);
      rows.push({ code, name, close: r4(c), mom60, vol60: Math.max(vol60, 0.15) });
    }

    if (rows.length) {
      const momRanks = l2PctRanks(rows.map((r) => [r.code, r.mom60]), true);
      const volRanks = l2PctRanks(rows.map((r) => [r.code, r.vol60]), false);
      for (const r of rows) {
        r.score = r4(0.60 * (momRanks[r.code] || 0) + 0.40 * (volRanks[r.code] || 0));
        r.mom60_pct = r2(r.mom60 * 100);
        r.vol60_pct = r2(r.vol60 * 100);
      }
      rows.sort((a, b) => (b.score - a.score) || v14AsciiCmp(a.code, b.code));
    }

    const rankByCode = {};
    rows.forEach((r, idx) => { rankByCode[r.code] = idx + 1; });
    const suspSet = new Set(suspendedCodes);
    const curCodes = Object.entries(current_holdings || {}).filter(([c, sh]) => (v14SafeFinNum(sh) || 0) > 0 && !suspSet.has(c)).map(([c]) => c);
    const bufLimit = 2 * kEff;
    const kept = curCodes.filter((c) => (rankByCode[c] || 999999) <= bufLimit).sort((a, b) => ((rankByCode[a] || 999999) - (rankByCode[b] || 999999)) || v14AsciiCmp(a, b));
    const selectedCodes = kept.slice(0, kEff);
    for (const r of rows) {
      if (selectedCodes.length >= kEff) break;
      if (!selectedCodes.includes(r.code)) selectedCodes.push(r.code);
    }

    const rowMap = {};
    rows.forEach((r) => { rowMap[r.code] = r; });
    let eqBudget = 1.0;
    if (bond_ballast_20) eqBudget *= 0.80;
    if (l1_soft_switch) {
      const l1Val = (l1_exposure === "" || l1_exposure === null || l1_exposure === undefined) ? 1.0 : Number(l1_exposure);
      eqBudget *= Math.max(0.35, Math.min(1.0, Number.isFinite(l1Val) ? l1Val : 1.0));
    }

    const targetWeights = {};
    if (selectedCodes.length) {
      const ivs = selectedCodes.map((c) => 1.0 / rowMap[c].vol60);
      const sIv = ivs.reduce((a, b) => a + b, 0);
      selectedCodes.forEach((c, idx) => { targetWeights[c] = r4((ivs[idx] / sIv) * eqBudget); });
    }
    const cashWeight = Math.max(0, 1.0 - Object.values(targetWeights).reduce((a, b) => a + b, 0));
    const smallCapWarn = cap > 0 && cap < 50000 && kEff > 5;
    const smartV14 = smallCapWarn ? {
      state_code: "CAPITAL_FIT_WARN",
      badge_label: "资金适配提示",
      headline: `当前资金 ${(cap / 10000).toFixed(1)} 万元 · 建议优先用「核心ETF轮动」或前 5 只浓缩模式`,
      plain_reason: `A 股需按 100 股整手买入，${(cap / 10000).toFixed(1)} 万元分散到 ${kEff} 只股票难以凑满整手，建议一键切换核心ETF轮动或前 5 只浓缩模式。`,
      defense_line: "可在上方一键切换为前 5 只浓缩模式或核心ETF轮动",
      urgency: "action",
    } : {
      state_code: "HOLD_PROFIT_OR_NORMAL",
      badge_label: "月度轮动",
      headline: `精选前 ${selectedCodes.length} 只强趋势低波股 · 跌出前 ${bufLimit} 名才换仓`,
      plain_reason: `按 60% 近三月动量 + 40% 低波动选出 ${selectedCodes.length} 只好股并逆波动配仓，有效权益仓位 ${Math.round(eqBudget * 100)}%。`,
      defense_line: `已启用跌出前 ${bufLimit} 名才换仓的防折腾缓冲带` + (bond_ballast_20 ? " · 已开启20%债基压舱" : ""),
      urgency: "normal",
    };

    const rebalance = buildRebalanceOrders({
      total_capital: cap, target_weights: targetWeights, latest_prices: latestPrices,
      current_holdings, names_map: namesMap, suspended_codes: suspendedCodes, asset_type: "stock", lot_size: 100,
    });

    return {
      engine_id: "stock_f1",
      engine_name: "强股月轮动",
      cadence_days: 20,
      k: kEff,
      buffer_rank: bufLimit,
      bond_ballast_20: Boolean(bond_ballast_20),
      l1_soft_switch: Boolean(l1_soft_switch),
      equity_budget: r4(eqBudget),
      cash_weight: r4(cashWeight),
      target_weights: targetWeights,
      selected_codes: selectedCodes,
      ranked_top: rows.slice(0, Math.min(40, rows.length)),
      smart_v14: smartV14,
      rebalance,
    };
  }


  // =========================================================================
  // v23.0 UNIFIED U1 DYNAMIC BARBELL + INV-VOL-CONV PORTFOLIO ENGINE
  //   - Replaces L2 M4+PB2 as default Today Auto-Pick engine
  //   - Keeps F1 (computeStockRotationF1) as low-frequency monthly complement
  //   - 1:1 Bit-Exact Parity with s1_resonance_v23_0.py
  // =========================================================================
  function buildV25PoolAdvisor(universeCount, activeProfile) {
    const n = Math.max(0, Math.round(Number(universeCount || 0)));
    const prof = String(activeProfile || "elite_4s").trim().toLowerCase();
    if (n < 500) {
      return {
        universe_count: n, tier: "starved", tier_index: 0, tier_label: "样本饥荒 (<500)",
        recommended_profile: "elite_4s", recommended_gate: "先扩池至 ≥800 只（严禁降门禁凑单）",
        message: `当前宽池 ${n} 只（<500 样本饥荒区）：实证表明放宽门槛无法改善负期望，严禁降标凑单，建议先扩充至 ≥800 只宽池。`,
        should_switch: false,
      };
    }
    if (n < 800) {
      return {
        universe_count: n, tier: "transition", tier_index: 1, tier_label: "过渡区 (500–799)",
        recommended_profile: "elite_4s", recommended_gate: "3–4槽过渡 · 大牛分不低于 55",
        message: `当前宽池 ${n} 只（过渡区）：建议尽快扩充至 ≥800 只相变拐点以解锁高盈亏比，切勿将大牛分降至 55 以下。`,
        should_switch: false,
      };
    }
    if (n < 1500) {
      return {
        universe_count: n, tier: "golden", tier_index: 2, tier_label: "黄金平衡 (800–1499)",
        recommended_profile: "elite_4s", recommended_gate: "B58 / F40 · 精选4槽或均衡6槽",
        message: `当前宽池 ${n} 只（黄金平衡区）：默认 elite_4s / balanced_6s（B58/F40）处于最优稳态区间。`,
        should_switch: prof === "wide_1500_strict",
      };
    }
    if (n < 3500) {
      return {
        universe_count: n, tier: "peak_wide", tier_index: 3, tier_label: "宽池巅峰 (1500–3499)",
        recommended_profile: "wide_1500_strict", recommended_gate: "B65 / F35 · 宽池严选4槽 (Calmar 0.75)",
        message: `当前宽池 ${n} 只（大宽池巅峰区）：主动收紧至宽池严选（B65/F35/4槽）实测 Calmar 跃升至 0.75、盈亏比 3.28。`,
        should_switch: prof !== "wide_1500_strict",
      };
    }
    return {
      universe_count: n, tier: "full_market", tier_index: 4, tier_label: "全市场超严选 (3500+)",
      recommended_profile: "wide_1500_strict", recommended_gate: "B65–70 / F30–35 · 头部极值红利",
      message: `当前宽池 ${n} 只（全A股级超宽池）：建议启用宽池严选（B65/F35）充分收割全市场极端尾部红利。`,
      should_switch: prof !== "wide_1500_strict",
    };
  }

  const V25_U1_PROFILES = Object.freeze({
    elite_4s: Object.freeze({
      max_slots: 4,
      target_slot_vol: 0.095,
      min_weight: 0.06,
      max_weight: 0.28,
      min_bull_score: 58.0,
      max_fake_risk: 40.0,
      port_vol_target: 0.22,
      adaptive_fresh_20cm: true,
      fresh_only: true,
    }),
    balanced_6s: Object.freeze({
      max_slots: 6,
      target_slot_vol: 0.064,
      min_weight: 0.06,
      max_weight: 0.20,
      min_bull_score: 55.0,
      max_fake_risk: 40.0,
      port_vol_target: 0.20,
      adaptive_fresh_20cm: true,
      fresh_only: true,
    }),
    strict_fresh: Object.freeze({
      max_slots: 6,
      target_slot_vol: 0.064,
      min_weight: 0.06,
      max_weight: 0.20,
      min_bull_score: 55.0,
      max_fake_risk: 40.0,
      port_vol_target: 0.20,
      adaptive_fresh_20cm: false,
      fresh_only: true,
    }),
    wide_1500_strict: Object.freeze({
      max_slots: 4,
      target_slot_vol: 0.095,
      min_weight: 0.06,
      max_weight: 0.28,
      min_bull_score: 65.0,
      max_fake_risk: 35.0,
      port_vol_target: 0.22,
      adaptive_fresh_20cm: true,
      fresh_only: true,
    }),
  });

  const V25_U1_DEFAULTS = Object.freeze({
    profile: "elite_4s",
    max_slots: 4,
    target_slot_vol: 0.095,
    min_weight: 0.06,
    max_weight: 0.28,
    max_r10_cap: 0.12,
    max_r10_cap_20cm: 0.18,
    use_v3b: false,
    corr_cap: 0.68,
    max_per_ind: 2,
    breadth_hi: 0.35,
    breadth_lo: 0.15,
    port_vol_target: 0.22,
    vol_floor_mult: 0.40,
    deadband: 0.12,
    trim_tol: 0.04,
    fresh_only: true,
    adaptive_fresh_20cm: true,
    min_bull_score: 58.0,
    max_fake_risk: 40.0,
    net_alpha_fake_weight: 0.80,
    hard_excl_min_bars: 120,
    hard_excl_min_price: 4.0,
    hard_excl_min_ma20_amt: 50000000.0,
    hard_excl_st: true,
    buy_fee: 0.0015,
    sell_fee_stock: 0.0020,
    sell_fee_etf: 0.0005,
    min_trade_yuan: 2000,
    pool_warn_min: 800,
  });
  const V24_U1_DEFAULTS = V25_U1_DEFAULTS;
  const V23_U1_DEFAULTS = V25_U1_DEFAULTS;

  function v23Round(v, dec) {
    if (!Number.isFinite(v)) return 0;
    const p = Math.pow(10, dec);
    return Math.round((v + Number.EPSILON * (v >= 0 ? 1 : -1)) * p) / p;
  }

  function v23IsStar(code) {
    const dig = String(code || "").replace(/\D/g, "");
    return dig.startsWith("688") || dig.startsWith("689");
  }

  function v23LimitPct(code, assetType, name = "") {
    const lim = v14LimitPct(code, assetType, name, false);
    return (Number.isFinite(lim) && lim > 0) ? lim : null;
  }

  function v23IsOneWordLimit(bar, prevClose, limitPct, dir) {
    if (limitPct === null || limitPct === undefined || !Number.isFinite(Number(limitPct)) || Number(limitPct) <= 0) return false;
    if (!bar || !Number.isFinite(bar.open) || !Number.isFinite(prevClose) || prevClose <= 0) return true;
    const o = Number(bar.open), h = Number(bar.high), l = Number(bar.low);
    if (!(o === h && h === l)) return false;
    const lp = Number(limitPct);
    if (dir > 0) return o >= prevClose * (1.0 + lp - 0.003);
    return o <= prevClose * (1.0 - lp + 0.003);
  }

  function v25Clip01(v) {
    if (!Number.isFinite(v)) return 0.0;
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
  }

  function v25SafeFloat(val, fallback = 0.0) {
    const x = Number(val);
    return Number.isFinite(x) ? x : fallback;
  }


  // v26.1: Cached O(1) L1 index MA60 lookup + zero-dict pure-scalar d14a & s1_vol_tgt signal engine
  // Bit-for-bit equivalent to attachL1MarketFlags + computeIndicators + runBacktest("d14a" & "s1_vol_tgt"),
  // eliminating per-bar object allocation & unused equity/trade curves (~5-8x faster on 3000-stock cold starts).
  const _v26L1Ma60Cache = new Map();
  function v26GetL1Ma60Map(ibars) {
    if (!Array.isArray(ibars) || ibars.length < 60) return { map: null, lastDate: "" };
    const b0 = ibars[0] || {};
    const bl = ibars[ibars.length - 1] || {};
    const ck = `${ibars.length}|${String(b0.date || "").slice(0, 10)}|${String(bl.date || "").slice(0, 10)}|${Number(bl.close || 0).toFixed(4)}`;
    const hit = _v26L1Ma60Cache.get(ck);
    if (hit) return hit;
    const hs = ibars.filter((b) => b && Number(b.close || 0) > 0)
      .slice()
      .sort((a, b) => String(a.date || "").slice(0, 10).localeCompare(String(b.date || "").slice(0, 10)));
    const map = new Map();
    let sum60 = 0.0;
    let lastDate = "";
    for (let i = 0; i < hs.length; i++) {
      const ci = Number(hs[i].close);
      sum60 += ci;
      if (i >= 60) sum60 -= Number(hs[i - 60].close);
      if (i >= 59) {
        const d = String(hs[i].date || "").slice(0, 10);
        map.set(d, ci > (sum60 / 60.0));
        if (d > lastDate) lastDate = d;
      }
    }
    const res = { map, lastDate };
    if (_v26L1Ma60Cache.size >= 32) _v26L1Ma60Cache.clear();
    _v26L1Ma60Cache.set(ck, res);
    return res;
  }

  function v26FastD14aS1Signals(rawBars, hs300Bars, cybzBars, assetType = "stock", code = "", name = "") {
    if (!Array.isArray(rawBars) || !rawBars.length) return [0, 0, null, 0, 0, null];
    // 1. Monotonic date check (dedup/sort only if needed)
    let isMono = true;
    let prevDt = "";
    for (let i = 0; i < rawBars.length; i++) {
      const dt = String((rawBars[i] && rawBars[i].date) || "").slice(0, 10);
      if (!dt || (prevDt && dt <= prevDt)) { isMono = false; break; }
      prevDt = dt;
    }
    let bars = rawBars;
    if (!isMono) {
      const dedup = new Map();
      for (let i = 0; i < rawBars.length; i++) {
        const dt = String((rawBars[i] && rawBars[i].date) || "").slice(0, 10);
        if (dt) dedup.set(dt, rawBars[i]);
      }
      bars = Array.from(dedup.keys()).sort().map((k) => dedup.get(k));
    }
    const n = bars.length;
    if (n === 0) return [0, 0, null, 0, 0, null];

    const dtArr = new Array(n);
    const oArr = new Float64Array(n);
    const hArr = new Float64Array(n);
    const lArr = new Float64Array(n);
    const cArr = new Float64Array(n);
    const vArr = new Float64Array(n);
    const spArr = new Uint8Array(n);
    const suspD14 = new Uint8Array(n);
    const suspS1 = new Uint8Array(n);
    const atLow = String(assetType || "stock").toLowerCase();
    const isIdx = (atLow === "index");
    let spF = 0;

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      dtArr[i] = String(b.date || "").slice(0, 10);
      const cf = Number(b.close);
      const cVal = Number.isFinite(cf) ? cf : 0.0;
      const ofRaw = b.open != null ? Number(b.open) : cVal;
      const oVal = Number.isFinite(ofRaw) ? ofRaw : cVal;
      const hfRaw = b.high != null ? Number(b.high) : oVal;
      const hVal = Number.isFinite(hfRaw) ? hfRaw : oVal;
      const lfRaw = b.low != null ? Number(b.low) : oVal;
      const lVal = Number.isFinite(lfRaw) ? lfRaw : oVal;
      const vfRaw = b.volume != null ? Number(b.volume) : 0.0;
      const vVal = Number.isFinite(vfRaw) ? vfRaw : 0.0;
      oArr[i] = oVal; hArr[i] = hVal; lArr[i] = lVal; cArr[i] = cVal; vArr[i] = vVal;
      if (vVal > 0.0) spF = 1;
      spArr[i] = spF;
      if (!isIdx && (b._suspended || (spF && vVal <= 0.0 && oVal === hVal && hVal === lVal && lVal === cVal))) suspD14[i] = 1;
      if (vVal <= 0.0 && cVal > 0.0) {
        const tol = Math.max(1e-30, 1e-6 * Math.abs(cVal));
        if (Math.abs(hVal - lVal) <= tol && Math.abs(oVal - cVal) <= tol) suspS1[i] = 1;
      }
    }

    // 2. L1 market allow flags
    const b0 = bars[0] || {};
    const bar0Code = String(code || b0.secid || b0.code || "");
    const bar0Name = String(name || b0.name || "");
    const is20 = is20cmCode(bar0Code);
    const hasExtL1 = Boolean((hs300Bars && hs300Bars.length) || (cybzBars && cybzBars.length));
    const mktAllow = new Uint8Array(n);
    if (hasExtL1) {
      const l300 = v26GetL1Ma60Map(hs300Bars);
      const lcyb = v26GetL1Ma60Map(cybzBars);
      const ff = (lObj, targetD) => {
        if (!lObj || !lObj.map) return undefined;
        if (lObj.map.has(targetD)) return lObj.map.get(targetD);
        if (lObj.lastDate && targetD > lObj.lastDate) {
          const t1 = Date.parse(targetD + "T00:00:00Z");
          const t0 = Date.parse(lObj.lastDate + "T00:00:00Z");
          if (Number.isFinite(t1) && Number.isFinite(t0) && ((t1 - t0) / 86400000) <= 3) {
            return lObj.map.get(lObj.lastDate);
          }
        }
        return undefined;
      };
      for (let i = 0; i < n; i++) {
        const d = dtArr[i];
        let v300 = ff(l300, d);
        let vcyb = ff(lcyb, d);
        if (v300 === undefined) v300 = bars[i].mkt_hs300_above_ma60;
        if (vcyb === undefined) vcyb = bars[i].mkt_cyb_above_ma60;
        if (is20 && vcyb !== undefined && vcyb !== null) {
          mktAllow[i] = (vcyb !== false) ? 1 : 0;
        } else {
          mktAllow[i] = (v300 !== false) ? 1 : 0;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        const vcyb = bars[i].mkt_cyb_above_ma60;
        if (is20 && vcyb !== undefined && vcyb !== null) {
          mktAllow[i] = (vcyb !== false) ? 1 : 0;
        } else {
          mktAllow[i] = (bars[i].mkt_hs300_above_ma60 !== false) ? 1 : 0;
        }
      }
    }

    // 3. Plain typed-array indicators (MA20, MA50, MA60, ATR14, ER20, regWeak, downVol20)
    const ma20 = new Float64Array(n); ma20.fill(NaN);
    const ma50 = new Float64Array(n); ma50.fill(NaN);
    const ma60 = new Float64Array(n); ma60.fill(NaN);
    let s20 = 0.0, s50 = 0.0, s60 = 0.0;
    for (let i = 0; i < n; i++) {
      const ci = cArr[i];
      s20 += ci; s50 += ci; s60 += ci;
      if (i >= 20) s20 -= cArr[i - 20];
      if (i >= 50) s50 -= cArr[i - 50];
      if (i >= 60) s60 -= cArr[i - 60];
      if (i >= 19) ma20[i] = s20 / 20.0;
      if (i >= 49) ma50[i] = s50 / 50.0;
      if (i >= 59) ma60[i] = s60 / 60.0;
    }

    const tr14 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (spArr[i] && vArr[i] <= 0.0 && oArr[i] === hArr[i] && hArr[i] === lArr[i] && lArr[i] === cArr[i]) {
        tr14[i] = NaN;
      } else if (i === 0) {
        const dhl = hArr[0] - lArr[0];
        tr14[0] = dhl > 0.0 ? dhl : 0.0;
      } else {
        const pc = cArr[i - 1];
        const d1 = hArr[i] - lArr[i];
        const d2 = Math.abs(hArr[i] - pc);
        const d3 = Math.abs(lArr[i] - pc);
        tr14[i] = d1 >= d2 ? (d1 >= d3 ? d1 : d3) : (d2 >= d3 ? d2 : d3);
      }
    }
    const atrArr = new Float64Array(n); atrArr.fill(NaN);
    for (let i = 0; i < n; i++) {
      const j0 = i < 14 ? 0 : (i - 13);
      let sw = 0.0, cw = 0;
      for (let jj = j0; jj <= i; jj++) {
        const tv = tr14[jj];
        if (Number.isFinite(tv)) { sw += tv; cw++; }
      }
      if (cw >= 10) atrArr[i] = sw / cw;
      else if (i > 0 && Number.isFinite(atrArr[i - 1])) atrArr[i] = atrArr[i - 1];
    }

    const er20Arr = new Float64Array(n);
    const regWeak = new Uint8Array(n);
    const adArr = new Float64Array(n);
    const negSq = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const c0 = cArr[i - 1], c1 = cArr[i];
      adArr[i] = Math.abs(c1 - c0);
      if (c0 > 0.0 && c1 > 0.0 && c1 < c0) {
        const r = (c1 - c0) / c0;
        negSq[i] = r * r;
      }
    }
    const downVol = new Float64Array(n); downVol.fill(0.40);
    const sqrt252 = Math.sqrt(252.0);
    let ps = 0.0;
    for (let i = 0; i < n; i++) {
      if (i >= 1) {
        ps += adArr[i];
        if (i > 20) ps -= adArr[i - 20];
      }
      if (i >= 20) {
        const ci = cArr[i];
        const erTol = Math.max(1e-30, 1e-9 * Math.abs(ci));
        const er = ps > erTol ? Math.min(1.0, Math.abs(ci - cArr[i - 20]) / ps) : 0.0;
        er20Arr[i] = er;
        const j0 = i < 10 ? 0 : (i - 10);
        const m60i = ma60[i], m60j = ma60[j0];
        const sl60 = (Number.isFinite(m60i) && Number.isFinite(m60j) && m60j > 0.0) ? ((m60i - m60j) / m60j) : 0.0;
        const m20i = ma20[i];
        if (er >= 0.25 && Number.isFinite(m20i) && ci >= m20i * 0.98 && sl60 >= -0.01) {
          regWeak[i] = 0;
        } else if (Number.isFinite(m60i) && ci < m60i * 0.94 && sl60 < -0.015) {
          regWeak[i] = 1;
        }
        let ssq = 0.0;
        for (let k = i - 19; k <= i; k++) ssq += negSq[k];
        downVol[i] = Math.sqrt((ssq / 20.0) * 2.0) * sqrt252;
      }
    }

    // 4. Shared rules
    const p = normalizeParams(DEFAULT_PARAMS);
    const limitPct = v14LimitPct(bar0Code, assetType, bar0Name);
    const buyCost = v14CostRates(assetType, p, "buy", bar0Code, bar0Name);
    const sellCost = v14CostRates(assetType, p, "sell", bar0Code, bar0Name);
    const pureB0 = v14CleanCode(bar0Code);
    const isCryptoB = (atLow === "crypto");
    const isUsB = (atLow === "us");
    const isHkB = (atLow === "hk");
    const isCnBondB = (atLow === "bond");
    const isStarB = !isIdx && !isUsB && !isHkB && !isCryptoB && !isCnBondB && /^(688|689)/.test(pureB0);
    const isBjB = !isIdx && !isUsB && !isHkB && !isCryptoB && !isCnBondB && (/^(43|83|87|88|92)/.test(pureB0) || /^bj/i.test(bar0Code));
    const lotSize = isCryptoB ? 1e-4 : (isCnBondB ? 10 : ((isIdx || isUsB || isStarB || isBjB) ? 1 : (isHkB ? getHkLotSize(pureB0) : 100)));
    const minShares = isCryptoB ? 1e-4 : (isCnBondB ? 10 : (isStarB ? 200 : (isBjB ? 100 : lotSize)));
    const pMult = ((atLow === "etf" || atLow === "fund" || atLow === "bond") || /^(?:51|52|53|56|58|15|50|16|180|11|12)/.test(pureB0)) ? 1000 : 100;
    const maxGap = Math.max(0.0, Number(p.max_gap_pct || 0)) / 100.0;
    const cashYieldAnn = Number(p.cash_yield_annual || 0);
    const dailyCashFactor = cashYieldAnn > 0.0 ? (1.0 + (cashYieldAnn / 100.0) / 252.0) : 1.0;
    const endIdx = n - 1;
    const stopFloorFn = (px) => (px > 0 && px < 1.0) ? Math.max(1e-8, px * 0.01) : 0.01;
    const roundHalfUpLim = (val) => Math.floor(val * pMult + 0.5 + 1e-12) / pMult;

    // 5. Fast d14a simulation
    const d14ErMin = Number(p.d14a_er_min != null ? p.d14a_er_min : 0.15);
    const d14Scale = Number(p.atr_mult != null ? p.atr_mult : 2.2) / 2.2;
    const d14BaseM = Number(p.d14a_atr_mult != null ? p.d14a_atr_mult : 2.4);
    const d14InitM = d14BaseM * d14Scale;
    const biasCap = is20 ? 0.20 : 0.16;
    const dayCap = is20 ? 0.09 : 0.06;
    const partTrig = is20 ? 0.25 : 0.12;
    const partFrac = is20 ? (1.0 / 3.0) : 0.50;
    const remAtrM = is20 ? 4.2 : 4.0;
    const partTpOn = p.d14a_partial_tp_enabled !== false;

    let cash = 1000000.0, shares = 0.0, inPos = false, entryPrice = 0.0, highest = 0.0;
    let stopPrice = null, halved = false, mktWeakDays = 0, pendingSide = 0, lastEvSell = false;

    for (let i = 0; i < n; i++) {
      const op = oArr[i], cp = cArr[i], rh = hArr[i], rl = lArr[i];
      const isSusp = suspD14[i] === 1;
      let blockedExit = false;
      if (i > 0 && dailyCashFactor !== 1.0 && cash > 0.0) cash *= dailyCashFactor;

      if (pendingSide !== 0 && i > 0) {
        const prevC = cArr[i - 1];
        const gap = prevC > 0.0 ? (op / prevC - 1.0) : 0.0;
        const limTol = prevC > 0.0 ? Math.min(1e-4, prevC * 1e-4) : 1e-4;
        const isOneLine = Math.abs(rh - rl) <= limTol;
        if (pendingSide === 1 && !inPos) {
          let luHit = false;
          if (limitPct != null && limitPct > 0 && prevC > 0.0) {
            const limUpPx = roundHalfUpLim(prevC * (1.0 + limitPct));
            luHit = (limUpPx <= prevC + 1e-9) ? ((gap >= limitPct - 1e-4) && isOneLine) : ((op >= limUpPx - limTol) && isOneLine);
          }
          if (isSusp || luHit || (maxGap > 0.0 && gap > maxGap)) {
            pendingSide = 0;
          } else {
            const buyPxCost = op * (1.0 + buyCost);
            if (cash > 0.0 && buyPxCost > 0.0) {
              let buySh = 0;
              if (isStarB || isBjB) {
                const rawSh = Math.floor((cash + 1e-9) / buyPxCost);
                buySh = rawSh >= minShares ? rawSh : 0;
                while (buySh >= minShares && (buySh * buyPxCost) > cash + 1e-9) buySh -= 1;
                if (buySh < minShares) buySh = 0;
              } else {
                buySh = Math.floor((cash + 1e-9) / (buyPxCost * lotSize)) * lotSize;
                if (lotSize < 1) buySh = Math.round(buySh * 1e4) / 1e4;
                while (buySh >= lotSize && (buySh * buyPxCost) > cash + 1e-9) {
                  buySh = lotSize < 1 ? (Math.round((buySh - lotSize) * 1e4) / 1e4) : (buySh - lotSize);
                }
              }
              if (buySh > 0) {
                shares = buySh;
                cash = Math.max(0.0, cash - shares * buyPxCost);
                highest = op >= rh ? op : rh;
                const prevA = atrArr[i - 1];
                const atrSafe = (Number.isFinite(prevA) && prevA > 0.0) ? Math.max(prevA, op * 0.005) : (op * 0.025);
                stopPrice = Math.max(op * 0.93, op - d14InitM * atrSafe);
                entryPrice = op;
                inPos = true;
                halved = false;
                mktWeakDays = 0;
              }
            }
            pendingSide = 0;
          }
        } else if (pendingSide === 2 && inPos) {
          let ldHit = false;
          if (limitPct != null && limitPct > 0 && prevC > 0.0) {
            const limDnPx = roundHalfUpLim(prevC * (1.0 - limitPct));
            ldHit = (limDnPx >= prevC - 1e-9) ? ((gap <= -limitPct + 1e-4) && isOneLine) : ((op <= limDnPx + limTol) && isOneLine);
          }
          if (isSusp || ldHit) {
            blockedExit = true;
          } else {
            cash += shares * op * (1.0 - sellCost);
            inPos = false; shares = 0.0; highest = 0.0; stopPrice = null; halved = false; mktWeakDays = 0; pendingSide = 0;
          }
        } else if (pendingSide === 3 && inPos) {
          let ldHit = false;
          if (limitPct != null && limitPct > 0 && prevC > 0.0) {
            const limDnPx = roundHalfUpLim(prevC * (1.0 - limitPct));
            ldHit = (limDnPx >= prevC - 1e-9) ? ((gap <= -limitPct + 1e-4) && isOneLine) : ((op <= limDnPx + limTol) && isOneLine);
          }
          if (isSusp || ldHit) {
            blockedExit = true;
          } else {
            let halfSh = 0;
            if (isStarB) {
              if (shares >= 400) {
                const cand = Math.max(200, Math.floor(shares * partFrac));
                halfSh = (shares - cand) >= 200 ? cand : 0;
              }
            } else if (isBjB) {
              if (shares >= 200) {
                const cand = Math.max(100, Math.floor(shares * partFrac));
                halfSh = (shares - cand) >= 100 ? cand : 0;
              }
            } else {
              halfSh = Math.floor((shares * partFrac) / lotSize) * lotSize;
              if (lotSize < 1) halfSh = Math.round(halfSh * 1e4) / 1e4;
            }
            if (halfSh > 0 && (shares - halfSh) > 0) {
              cash += halfSh * op * (1.0 - sellCost);
              shares -= halfSh;
              halved = true;
            }
            pendingSide = 0;
          }
        }
      }

      if (inPos && rh > highest) highest = rh;

      let evBuy = false, evSell = false, evSellHalf = false;
      const m20i = ma20[i];
      if (i >= 20 && Number.isFinite(m20i) && m20i > 0.0) {
        const c20Prev = cArr[i - 20] > 0.0 ? cArr[i - 20] : cp;
        const prevCd = cArr[i - 1];
        const dayRet = prevCd > 0.0 ? (cp / prevCd - 1.0) : 0.0;
        const bias20 = (cp - m20i) / m20i;
        const mktOk = mktAllow[i] === 1;
        if (cp > c20Prev && cp >= m20i && er20Arr[i] >= d14ErMin && bias20 >= -0.02 && bias20 <= biasCap && dayRet <= dayCap && regWeak[i] === 0 && mktOk) {
          evBuy = true;
        }
        if (inPos) {
          const pkPx = highest >= cp ? highest : cp;
          const closeGain = entryPrice > 0.0 ? (cp / entryPrice - 1.0) : 0.0;
          const ai = atrArr[i];
          const atrV = (Number.isFinite(ai) && ai > 0.0) ? Math.max(ai, cp * 0.005) : (cp * 0.025);
          const mult = (halved ? remAtrM : d14BaseM) * d14Scale;
          const trail = pkPx - mult * atrV;
          const hardFloor = entryPrice > 0.0 ? (entryPrice * 0.93) : 0.0;
          const sfFloor = stopFloorFn(cp);
          const candStop = Math.max(sfFloor, trail, hardFloor);
          if (stopPrice === null || candStop > stopPrice) stopPrice = candStop;
          if (!mktOk) mktWeakDays += 1; else mktWeakDays = 0;
          const hitStop = (stopPrice !== null && cp < stopPrice) || (mktWeakDays >= 3 && closeGain < 0.15);
          if (hitStop) evSell = true;
          else if (partTpOn && !halved && entryPrice > 0.0 && closeGain >= partTrig) evSellHalf = true;
        }
      }
      if (i === endIdx) lastEvSell = evSell;
      if (blockedExit && pendingSide === 3 && inPos && !isSusp && evSell) pendingSide = 2;
      if (!blockedExit) {
        if (!inPos) pendingSide = (!isSusp && evBuy) ? 1 : 0;
        else if (!isSusp && evSell) pendingSide = 2;
        else if (!isSusp && evSellHalf) pendingSide = 3;
        else pendingSide = 0;
      }
    }

    const lastIsSuspD14 = (!isIdx) && (suspD14[endIdx] === 1 || (spArr[endIdx] === 1 && vArr[endIdx] <= 0.0));
    let dNow = 0, dPrev = 0, dSt = null;
    if (pendingSide === 1) { dNow = 1; dPrev = 0; }
    else if (pendingSide === 2) { dNow = 0; dPrev = 1; }
    else if (pendingSide === 3) { dNow = 1; dPrev = 1; }
    else if (inPos && lastIsSuspD14 && lastEvSell) { dNow = 0; dPrev = 1; }
    else if (inPos) { dNow = 1; dPrev = 1; }
    if (dNow) {
      if (stopPrice !== null && Number.isFinite(stopPrice) && stopPrice > 0.0) {
        dSt = stopPrice;
      } else {
        const lc = cArr[endIdx], la = atrArr[endIdx];
        const atrSafeL = (Number.isFinite(la) && la > 0.0) ? Math.max(la, lc * 0.005) : (lc * 0.025);
        let d14Pre = Math.max(stopFloorFn(lc), lc * 0.93, lc - d14InitM * atrSafeL);
        if (lc > 0.0 && d14Pre >= lc) d14Pre = roundStopPrice(lc * 0.95, assetType, code) || (lc * 0.95);
        dSt = (Number.isFinite(d14Pre) && d14Pre > 0.0) ? d14Pre : null;
      }
    }

    // 6. Fast s1_vol_tgt simulation
    const s1Lot = lotSize > 0 ? lotSize : 100;
    const s1Min = minShares > 0 ? minShares : s1Lot;
    const isT0S1 = v14IsT0Asset(bar0Code, assetType);
    const limS1 = (limitPct != null && limitPct > 0.0) ? limitPct : 0.0;
    const VOL_TARGET = 0.50, VOL_FLOOR = 0.45, REBAL_BAND = 0.18, MA50_EXIT_BUF = 0.98, EXIT_CONFIRM_DAYS = 2;

    cash = 1000000.0; shares = 0.0;
    let entryIdx = -1, belowDays = 0, s1Pending = 0, pendingFrac = 1.0, lastS1Sell = false, lastS1Stop = null;
    for (let i = 0; i < n; i++) {
      const c = cArr[i] > 0.0 ? cArr[i] : oArr[i];
      const o = oArr[i] > 0.0 ? oArr[i] : c;
      const h = hArr[i] > 0.0 ? hArr[i] : o;
      const l = lArr[i] > 0.0 ? lArr[i] : o;
      const prevC = i > 0 ? cArr[i - 1] : 0.0;
      const isSusp = suspS1[i] === 1;
      if (i > 0 && dailyCashFactor !== 1.0 && cash > 0.0) cash *= dailyCashFactor;

      if (s1Pending !== 0 && isSusp) {
        if ((s1Pending === 1 && shares <= 0.0) || s1Pending === 3) s1Pending = 0;
      } else if (s1Pending !== 0 && !isSusp && o > 0.0) {
        let limUpLocked = false, limDnLocked = false;
        if (limS1 > 0.0 && prevC > 0.0) {
          const limTol = Math.min(1e-4, prevC * 1e-4);
          const luPx = roundHalfUpLim(prevC * (1.0 + limS1));
          const ldPx = roundHalfUpLim(prevC * (1.0 - limS1));
          const luThr = luPx > prevC + 1e-9 ? luPx : (prevC * (1.0 + limS1));
          const ldThr = ldPx < prevC - 1e-9 ? ldPx : (prevC * (1.0 - limS1));
          const oneL = true; // v26p24: opening limit only (no look-ahead)
          limUpLocked = (o >= luThr - limTol) && oneL;
          limDnLocked = (o <= ldThr + limTol) && oneL;
        }
        if (s1Pending === 1 && shares <= 0.0) {
          if (!limUpLocked) {
            const frac = Math.max(VOL_FLOOR, Math.min(1.0, pendingFrac));
            const budget = cash * frac;
            const unitCost = o * (1.0 + buyCost);
            let rawSh = Math.floor(budget / (unitCost * s1Lot)) * s1Lot;
            if (s1Lot < 1) rawSh = Math.round(rawSh * 1e4) / 1e4;
            if (rawSh >= s1Min) {
              const gross = rawSh * o, fee = gross * buyCost;
              if (gross + fee <= cash + 1e-6) {
                cash = Math.max(0.0, cash - gross - fee);
                shares = rawSh; entryIdx = i; belowDays = 0;
              }
            }
          }
          s1Pending = 0;
        } else if (s1Pending === 2 && shares > 0.0) {
          if (!((!isT0S1 && i === entryIdx) || limDnLocked)) {
            const gross = shares * o, fee = gross * sellCost;
            if (gross > fee) cash += (gross - fee);
            shares = 0.0; entryIdx = -1; belowDays = 0; s1Pending = 0;
          }
        } else if (s1Pending === 3 && shares > 0.0) {
          const totOpen = cash + shares * o;
          const tgtFrac = Math.max(VOL_FLOOR, Math.min(1.0, pendingFrac));
          const tgtVal = totOpen * tgtFrac;
          const curVal = shares * o;
          if (tgtVal < curVal) {
            if (!((!isT0S1 && i === entryIdx) || limDnLocked)) {
              let sellSh = Math.floor(((curVal - tgtVal) / o) / s1Lot) * s1Lot;
              if (s1Lot < 1) sellSh = Math.round(sellSh * 1e4) / 1e4;
              if (sellSh >= Math.max(s1Lot, s1Min) && (shares - sellSh) >= s1Min) {
                const gross = sellSh * o, fee = gross * sellCost;
                if (gross > fee) cash += (gross - fee);
                shares = s1Lot < 1 ? (Math.round((shares - sellSh) * 1e4) / 1e4) : (shares - sellSh);
              }
            }
          } else if (tgtVal > curVal && !limUpLocked) {
            const addBudget = Math.min(cash, tgtVal - curVal);
            const unitCost = o * (1.0 + buyCost);
            let addSh = Math.floor(addBudget / (unitCost * s1Lot)) * s1Lot;
            if (s1Lot < 1) addSh = Math.round(addSh * 1e4) / 1e4;
            if (addSh >= Math.max(s1Lot, s1Min)) {
              const gross = addSh * o, fee = gross * buyCost;
              if (gross + fee <= cash + 1e-6) {
                cash = Math.max(0.0, cash - gross - fee);
                shares = s1Lot < 1 ? (Math.round((shares + addSh) * 1e4) / 1e4) : (shares + addSh);
              }
            }
          }
          s1Pending = 0;
        }
      }

      const eq = cash + shares * c;
      const inPosS1 = shares > 0.0;
      const m50 = ma50[i];
      const m50Ok = Number.isFinite(m50) && m50 > 0.0;
      const dv = downVol[i];
      const vScale = (Number.isFinite(dv) && dv > VOL_TARGET) ? Math.max(VOL_FLOOR, Math.min(1.0, VOL_TARGET / dv)) : 1.0;
      const mktOk = mktAllow[i] === 1;
      let sellSig = false;
      if (!isSusp && m50Ok && c > 0.0) {
        if (!inPosS1) {
          belowDays = 0;
          if (s1Pending === 0 && c > m50 && mktOk) { s1Pending = 1; pendingFrac = vScale; }
        } else {
          if (!mktOk || c < m50 * MA50_EXIT_BUF) belowDays += 1; else belowDays = 0;
          if (belowDays >= EXIT_CONFIRM_DAYS && s1Pending !== 2) { sellSig = true; s1Pending = 2; }
          else if (s1Pending === 0 && eq > 0.0) {
            const curW = (shares * c) / eq;
            if (Math.abs(vScale - curW) >= REBAL_BAND) { s1Pending = 3; pendingFrac = vScale; }
          }
        }
      }
      if (i === endIdx) {
        lastS1Sell = sellSig;
        lastS1Stop = m50Ok ? roundStopPrice(m50 * MA50_EXIT_BUF, assetType, code) : (c > 0 ? roundStopPrice(c * 0.95, assetType, code) : null);
      }
    }

    const inPosS1End = shares > 0.0;
    let sNow = 0, sPrev = 0, sSt = null;
    if (s1Pending === 1) { sNow = 1; sPrev = 0; }
    else if (s1Pending === 2) { sNow = 0; sPrev = 1; }
    else if (inPosS1End && lastIsSuspD14 && lastS1Sell) { sNow = 0; sPrev = 1; }
    else if (inPosS1End) { sNow = 1; sPrev = 1; }
    if (sNow && lastS1Stop !== null && Number.isFinite(lastS1Stop) && lastS1Stop > 0.0) {
      let sStV = lastS1Stop;
      if (!inPosS1End && cArr[endIdx] > 0.0 && sStV >= cArr[endIdx]) {
        sStV = roundStopPrice(cArr[endIdx] * 0.95, assetType, code) || (cArr[endIdx] * 0.95);
      }
      sSt = sStV;
    }
    return [dNow, dPrev, dSt, sNow, sPrev, sSt];
  }

  function v25ComputeStockFeatures(item, hs300Ret60, hs300Bars, cybzBars, useV3b = false) {
    const code = String(item.code || item.symbol || "").trim();
    const name = String(item.name || code);
    const assetType = String(item.assetType || item.asset_type || "stock").toLowerCase();
    const industry = String(item.industry || item.sector || "").trim();
    const rawBars = item.bars || [];
    if (!code || rawBars.length < 61) return null;

    const nb = rawBars.length;
    const last = rawBars[nb - 1];
    const prev = rawBars[nb - 2];
    const c = v25SafeFloat(last.close, 0.0);
    const pc = v25SafeFloat(prev.close, 0.0);
    if (!(c > 0.0 && pc > 0.0)) return null;

    const oLast = v25SafeFloat(last.open, c);
    const hLast = v25SafeFloat(last.high, Math.max(oLast, c));
    const lLast = v25SafeFloat(last.low, Math.min(oLast, c));

    const suspended = v14IsBarSuspended(last);
    const limitPct = v23LimitPct(code, assetType, name);
    const locRet = new Float64Array(nb);
    const absChg = new Float64Array(nb);
    for (let i = 1; i < nb; i++) {
      const ci = v25SafeFloat(rawBars[i].close, 0.0);
      const pi = v25SafeFloat(rawBars[i - 1].close, 0.0);
      locRet[i] = (ci > 0.0 && pi > 0.0) ? (ci / pi - 1.0) : 0.0;
      absChg[i] = (ci > 0.0 && pi > 0.0) ? Math.abs(ci - pi) : 0.0;
    }

    let sum50 = 0;
    for (let i = nb - 50; i < nb; i++) sum50 += v25SafeFloat(rawBars[i].close, c);
    const ma50 = sum50 / 50.0;
    const aboveMa50 = (c - ma50) > 1e-9 ? 1 : 0;

    const cM10 = v25SafeFloat(rawBars[nb - 11].close, c);
    const ret10 = cM10 > 0.0 ? (c / cM10 - 1.0) : 0.0;
    let maxR10 = -1.0;
    for (let i = nb - 10; i < nb; i++) if (locRet[i] > maxR10) maxR10 = locRet[i];

    let s20 = 0, s20_2 = 0, abs20 = 0;
    for (let i = nb - 20; i < nb; i++) {
      s20 += locRet[i];
      s20_2 += locRet[i] * locRet[i];
      abs20 += absChg[i];
    }
    const m20 = s20 / 20.0;
    const vol20 = Math.sqrt(Math.max(1e-10, s20_2 / 20.0 - m20 * m20));
    const annVol20 = vol20 * Math.sqrt(242.0);
    const cM20 = v25SafeFloat(rawBars[nb - 21].close, c);
    const er20 = abs20 > Math.max(1e-30, 1e-9 * Math.abs(c)) ? ((c - cM20) / abs20) : 0.0;

    const cM60 = v25SafeFloat(rawBars[nb - 61].close, c);
    const ret60 = cM60 > 0.0 ? (c / cM60 - 1.0) : 0.0;
    let abs60 = 0, hh60 = 0;
    for (let i = nb - 60; i < nb; i++) {
      abs60 += absChg[i];
      const hi = v25SafeFloat(rawBars[i].high, v25SafeFloat(rawBars[i].close, 0.0));
      if (hi > hh60) hh60 = hi;
    }
    const er60 = abs60 > Math.max(1e-30, 1e-9 * Math.abs(c)) ? ((c - cM60) / abs60) : 0.0;
    const distHigh60 = hh60 > 0 ? (c / hh60 - 1.0) : 0.0;
    const rs60 = ret60 - (Number.isFinite(hs300Ret60) ? hs300Ret60 : 0.0);

    const rets60 = [];
    for (let i = nb - 60; i < nb; i++) rets60.push(locRet[i]);

    // Dual-Index v2 causal primitives
    let pre15H = -Infinity, pre15L = Infinity;
    for (let i = nb - 16; i < nb - 1; i++) {
      const hi = v25SafeFloat(rawBars[i].high, v25SafeFloat(rawBars[i].close, c));
      const lo = v25SafeFloat(rawBars[i].low, v25SafeFloat(rawBars[i].close, c));
      if (hi > pre15H) pre15H = hi;
      if (lo < pre15L) pre15L = lo;
    }
    const baseTight = (pre15H - pre15L) / c;

    const w250 = Math.max(0, nb - 250);
    let hh250 = 0;
    for (let i = w250; i < nb; i++) {
      const hi = v25SafeFloat(rawBars[i].high, v25SafeFloat(rawBars[i].close, 0.0));
      if (hi > hh250) hh250 = hi;
    }
    const distHigh250 = hh250 > 0 ? (c / hh250 - 1.0) : -0.35;

    const w120 = Math.max(0, nb - 120);
    let ll120 = Infinity;
    for (let i = w120; i < nb; i++) {
      const lo = v25SafeFloat(rawBars[i].low, v25SafeFloat(rawBars[i].close, c));
      if (lo < ll120) ll120 = lo;
    }
    const runup120 = ll120 > 0 ? (c / ll120 - 1.0) : 0.0;
    const cM120 = v25SafeFloat(rawBars[Math.max(0, nb - 121)].close, c);
    const ret120 = cM120 > 0 ? (c / cM120 - 1.0) : 0.0;

    let totV20 = 0.0, upV20 = 0.0, totAmt20 = 0.0;
    const rawVu = String(item.volume_unit || "").toLowerCase();
    const pureCd = String(code || "").split(".").pop();
    const defaultLot = (rawVu === "lot") || (rawVu === "" && /^\d{6}$/.test(pureCd));
    let prevHigh20 = 0.0;
    for (let i = Math.max(0, nb - 21); i < Math.max(0, nb - 1); i++) {
      const hi20 = v25SafeFloat(rawBars[i].high, v25SafeFloat(rawBars[i].close, 0.0));
      if (hi20 > prevHigh20) prevHigh20 = hi20;
    }
    const distHigh20 = prevHigh20 > 0.0 ? ((prevHigh20 - c) / prevHigh20) : 1.0;
    for (let i = nb - 20; i < nb; i++) {
      const bi = rawBars[i];
      const ci = v25SafeFloat(bi.close, 0.0);
      const pi = v25SafeFloat(rawBars[i - 1].close, 0.0);
      const vi = Math.max(0.0, v25SafeFloat(bi.volume, 0.0));
      const biVu = String(bi.volume_unit || "").toLowerCase();
      const volMult = biVu === "share" ? 1.0 : ((biVu === "lot" || defaultLot) ? 100.0 : 1.0);
      const viNorm = vi * volMult;
      let ai = v25SafeFloat(bi.amount, 0.0);
      if (ai <= 0.0) ai = ci * viNorm;
      totV20 += viNorm;
      if (ci >= pi) upV20 += viNorm;
      totAmt20 += ai;
    }
    const ma20Amt = totAmt20 / 20.0;
    const mv20 = totV20 / 20.0;
    const _lastVu = String(last.volume_unit || "").toLowerCase();
    const _lastMult = _lastVu === "share" ? 1.0 : ((_lastVu === "lot" || defaultLot) ? 100.0 : 1.0);
    const vLast = Math.max(0.0, v25SafeFloat(last.volume, 0.0)) * _lastMult;
    const vr1 = mv20 > 0.0 ? (vLast / mv20) : 1.0;
    const upVolShare = totV20 > 0.0 ? (upV20 / totV20) : 0.5;
    const rngD = Math.max(1e-6, hLast - lLast);
    const cPos = v25Clip01((c - lLast) / rngD);
    const bodyRatio = (c - oLast) / rngD;

    let sigD15 = item.sig_d15 !== undefined && item.sig_d15 !== null ? (item.sig_d15 ? 1 : 0) : null;
    let sigS1 = item.sig_s1 !== undefined && item.sig_s1 !== null ? (item.sig_s1 ? 1 : 0) : null;
    let sigV3B = item.sig_v3b !== undefined && item.sig_v3b !== null ? (item.sig_v3b ? 1 : 0) : null;
    let prevSigCnt = item.prev_sig_cnt !== undefined && item.prev_sig_cnt !== null ? Number(item.prev_sig_cnt) : null;
    let stopRef = item.stop_ref !== undefined ? item.stop_ref : null;

    const needV3b = !!useV3b;
    if (sigD15 === null || sigS1 === null || (needV3b && sigV3B === null) || prevSigCnt === null) {
      let dNow, dPrev, dSt, sNow, sPrev, sSt, vNow = 0, vPrev = 0, vSt = null;
      if (!needV3b) {
        [dNow, dPrev, dSt, sNow, sPrev, sSt] = v26FastD14aS1Signals(rawBars, hs300Bars, cybzBars, assetType, code, name);
      } else {
        const workBars = (hs300Bars || cybzBars) ? attachL1MarketFlags(rawBars, hs300Bars || [], cybzBars || []) : rawBars;
        const ind = computeIndicators(workBars, DEFAULT_PARAMS, { code });
        const evalMode = (m) => {
          const res = runBacktest(ind, m, DEFAULT_PARAMS, "all", null, null, { code, name, assetType, closeAtEnd: false });
          const lat = res.latest || {};
          const act = String(lat.action || "WAIT");
          const inNow = (act === "BUY" || act === "HOLD" || act === "SELL_HALF") ? 1 : 0;
          const inPrev = (act === "HOLD" || act === "SELL" || act === "SELL_HALF") ? 1 : 0;
          const rawSt = lat.stop_price != null ? lat.stop_price : (lat.pre_levels && lat.pre_levels.stop_price != null ? lat.pre_levels.stop_price : null);
          const st = (inNow && rawSt != null && Number.isFinite(Number(rawSt)) && Number(rawSt) > 0) ? Number(rawSt) : null;
          return [inNow, inPrev, st];
        };
        [dNow, dPrev, dSt] = evalMode("d14a");
        [sNow, sPrev, sSt] = evalMode("s1_vol_tgt");
        [vNow, vPrev, vSt] = evalMode("v3_b");
      }
      sigD15 = dNow;
      sigS1 = sNow;
      sigV3B = needV3b ? vNow : 0;
      prevSigCnt = dPrev + sPrev + (needV3b ? vPrev : 0);
      const stops = [dSt, sSt, needV3b ? vSt : null].filter((x) => x !== null && Number.isFinite(x) && x > 0);
      stopRef = stops.length > 0 ? v23Round(Math.max(...stops), 4) : null;
    } else if (!needV3b) {
      sigV3B = 0;
    }

    const sigCnt = sigD15 + sigS1 + (needV3b ? sigV3B : 0);

    // BullScore v2 & FakeBreakoutRisk v2 (0..100, strictly causal)
    const ssrc = (sigD15 === 1 && sigS1 === 1) ? 1.0 : (sigD15 === 1 ? 0.55 : 0.15);
    const rsrc = (sigS1 === 1 && sigD15 === 0) ? 0.80 : ((sigD15 === 1 && sigS1 === 0) ? 0.25 : 0.0);

    // v25.3.1: Unified full-market board volatility/tightness scale (shared by Quote page, Screener & Portfolio)
    // 10cm Mainboard/ETF/Index/OTC=1.0, HK/US=1.35, 20cm ChiNext/STAR/CB/ETF=1.45, 30cm BSE=1.65, Crypto=2.0
    const cuSc = String(code || "").trim().toUpperCase();
    const atSc = String(assetType || "").trim().toLowerCase();
    let volScale = 1.0;
    if (atSc === "crypto" || /^(CRYPTO[.:]|99\.)/.test(cuSc)) {
      volScale = 2.0;
    } else if (limitPct !== null && limitPct !== undefined) {
      if (limitPct >= 0.25) volScale = 1.65;
      else if (limitPct > 0.15) volScale = 1.45;
      else volScale = 1.0;
    } else if (atSc === "us" || atSc === "hk" || /^(105|106|107|116|124)\./.test(cuSc) || /\.(US|HK)$/.test(cuSc)) {
      volScale = 1.35;
    }
    const effTight = baseTight / volScale;
    const effVol20 = annVol20 / volScale;

    const sTight = v25Clip01((0.34 - effTight) / 0.22);
    const sLowv = v25Clip01((0.70 - effVol20) / 0.42);
    const sH60 = v25Clip01((distHigh60 + 0.18) / 0.18);
    const sH250 = v25Clip01((distHigh250 + 0.35) / 0.35);
    const sE20 = v25Clip01((er20 + 0.05) / 0.50);
    const sLife = 0.55 * v25Clip01((1.10 - runup120) / 0.85) + 0.45 * v25Clip01((ret120 + 0.10) / 0.55);
    const sFlow = 0.50 * ssrc + 0.50 * v25Clip01((upVolShare - 0.42) / 0.30);
    const bullScoreV2 = 100.0 * (
      0.22 * sTight + 0.20 * sLowv + 0.20 * (0.55 * sH60 + 0.45 * sH250)
      + 0.18 * sE20 + 0.10 * sLife + 0.10 * sFlow
    );

    const rLoose = 0.55 * v25Clip01((effTight - 0.12) / 0.24) + 0.45 * v25Clip01((effVol20 - 0.28) / 0.45);
    const rSup = v25Clip01(-distHigh60 / 0.18);
    const rMes = 1.0 - sE20;
    const rCan = 0.55 * v25Clip01((0.80 - bodyRatio) / 1.10) + 0.45 * (1.0 - cPos);
    const rFlw = 0.60 * v25Clip01((0.68 - upVolShare) / 0.32) + 0.40 * v25Clip01((1.30 - vr1) / 0.80);
    const rTrp = 0.55 * rsrc + 0.45 * v25Clip01((runup120 - 0.35) / 0.90);
    const fakeRiskV2 = 100.0 * (
      0.22 * rLoose + 0.20 * rSup + 0.18 * rMes + 0.16 * rCan + 0.14 * rFlw + 0.10 * rTrp
    );

    const chasePen = ret10 > 0.20 ? (ret10 - 0.20) * 2.0 : 0.0;
    const leaderRaw = 0.45 * rs60 + 0.40 * er60 + 0.15 * er20 + 0.30 * distHigh60 - chasePen;

    return {
      code, name, assetType, industry,
      date: String(last.date || "").slice(0, 10),
      barCount: nb,
      close: c, prevClose: pc, limitPct,
      suspended,
      limitUpBlocked: v23IsOneWordLimit(last, pc, limitPct, 1),
      limitDownBlocked: v23IsOneWordLimit(last, pc, limitPct, -1),
      aboveMa50,
      vol20, annVol20,
      ret10, maxR10,
      ret60, rs60, er20, er60, distHigh60,
      distHigh250, distHigh20, baseTight, ma20Amt,
      upVolShare, vr1, cPos, bodyRatio,
      bullScoreV2, fakeRiskV2,
      leaderRaw, lowVolRaw: -vol20,
      sigD15, sigS1, sigV3B,
      sigCnt, prevSigCnt,
      isFresh: (sigCnt >= 1 && prevSigCnt === 0),
      stopRef, rets60,
    };
  }

  const v23ComputeStockFeatures = v25ComputeStockFeatures;

  function v23PearsonCorr(a, b) {
    const n = Math.min(a.length, b.length);
    if (n < 20) return 0.0;
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const x = a[a.length - n + i], y = b[b.length - n + i];
      sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    }
    const num = n * sxy - sx * sy;
    const den = Math.sqrt(Math.max(1e-12, (n * sxx - sx * sx) * (n * syy - sy * sy)));
    return num / den;
  }

  const U1_DEFAULT_FX_RATES = Object.freeze({ CNY: 1.0, HKD: 0.92, USD: 7.25 });
  function u1InferCurrency(code, assetType, explicitCcy) {
    if (explicitCcy && typeof explicitCcy === "string") {
      const u = explicitCcy.trim().toUpperCase();
      if (u === "CNY" || u === "HKD" || u === "USD") return u;
    }
    const at = String(assetType || "stock").toLowerCase();
    const raw = String(code || "").trim().toUpperCase();
    const c = v14CleanCode(raw);
    if (at === "crypto" || raw.startsWith("CRYPTO.") || /-(?:USD|USDT|USDC)$/.test(c)) return "USD";
    if (at === "hk" || raw.startsWith("116.") || /^HK\d/.test(raw) || raw.endsWith(".HK") || /^\d{5}$/.test(c)) return "HKD";
    const isCnSfx = /^(SH|SZ|BJ)\d/.test(raw) || /\.(SH|SS|SZ|BJ)$/.test(raw) || /^[01]\.\d{6}$/.test(raw);
    if (!isCnSfx && (at === "us" || /^(105|106|107)\./.test(raw) || raw.endsWith(".US") || /^[A-Za-z]/.test(c))) return "USD";
    return "CNY";
  }
  function u1ResolveFxRates(rawFx) {
    const out = { CNY: U1_DEFAULT_FX_RATES.CNY, HKD: U1_DEFAULT_FX_RATES.HKD, USD: U1_DEFAULT_FX_RATES.USD };
    let explicit = false;
    if (rawFx && typeof rawFx === "object" && !Array.isArray(rawFx) && Object.keys(rawFx).length > 0) {
      explicit = true;
      for (const [k, rawV] of Object.entries(rawFx)) {
        const v = Number(rawV);
        if (Number.isFinite(v) && v > 0) out[String(k).trim().toUpperCase()] = v;
      }
    }
    return { rates: out, explicit };
  }

  function u1CalendarAudit(items, hs, cy) {
    const counts=new Map(), dates=bs=>(bs||[]).slice(-65).filter(x=>x&&x.date&&Number(x.close)>0).map(x=>String(x.date).slice(0,10));
    const pool=(items||[]).filter(x=>x && /^\d{6}$/.test(x.code) && (!x.asset_type||x.asset_type==="stock") && x.bars?.length>=60);
    for(const x of pool)for(const d of new Set(dates(x.bars))) counts.set(d,(counts.get(d)||0)+1);
    const H=dates(hs),C=dates(cy),used=pool.some(x=>/^(30|68)/.test(x.code));
    const ds=[...new Set([...H,...(used?C:[]),...[...counts].filter(([,n])=>5*n>=pool.length).map(([d])=>d)])].sort().slice(-60);
    const missing=xs=>ds.filter(d=>!xs.includes(d));
    const bad=xs=>xs.length<60 || xs.some((d,i)=>i>0 && d<=xs[i-1]);
    const h=missing(H),c=used?missing(C):[];
    const blocked=pool.length>0 && !!(h.length||c.length||bad(H)||(used&&bad(C)));
    return {blocked,hs_missing:h,cy_missing:c,through:ds.at(-1)||"",hs_date:H.at(-1)||"",cy_date:C.at(-1)||"",recent:ds.slice(-3)};
  }
  function computeDynamicPortfolioU1V25(universeItems, opts = {}) {
    const cfg = Object.assign({}, V25_U1_DEFAULTS);
    const extraWarnings = [];
    if (opts && typeof opts === "object") {
      if (opts.profile !== undefined && opts.profile !== null) {
        if (Object.prototype.hasOwnProperty.call(V25_U1_PROFILES, opts.profile)) {
          Object.assign(cfg, V25_U1_PROFILES[opts.profile]);
          cfg.profile = opts.profile;
        } else {
          extraWarnings.push(`未知配置档位 '${opts.profile}'，已自动回退至默认精锐档位 'elite_4s'。`);
        }
      }
      for (const [k, v] of Object.entries(opts)) {
        if (k !== "profile" && v !== undefined && v !== null) cfg[k] = v;
      }
    }

    const totalCapital = Math.max(0.0, v25SafeFloat(cfg.total_capital !== undefined ? cfg.total_capital : 200000.0, 200000.0));
    const { rates: fxRates, explicit: fxExplicit } = u1ResolveFxRates(cfg.fx_rates || (opts && opts.fx_rates));
    const rawHoldings = cfg.current_holdings || {};
    const _u1AtByCode = new Map();
    const _u1CcyByCode = new Map();
    const _u1SeenCcys = new Set();
    for (const uit of (universeItems || [])) {
      if (uit && typeof uit === "object") {
        const uc = String(uit.code || uit.symbol || "").trim();
        if (uc) {
          const uat = String(uit.assetType || uit.asset_type || "stock").toLowerCase();
          _u1AtByCode.set(uc, uat);
          const uccy = u1InferCurrency(uc, uat, uit.currency);
          _u1CcyByCode.set(uc, uccy);
        }
      }
    }
    const _fxOf = (cd, atFallback) => {
      const ccy = _u1CcyByCode.get(cd) || u1InferCurrency(cd, atFallback || _u1AtByCode.get(cd) || "stock");
      _u1SeenCcys.add(ccy);
      return { ccy, fx: fxRates[ccy] || 1.0 };
    };
    const holdingsMap = {};
    for (const [code, val] of Object.entries(rawHoldings)) {
      const cStr = String(code);
      const { lotSize: hlot } = v14LotRules(cStr, _u1AtByCode.get(cStr) || "stock", false);
      if (val && typeof val === "object") {
        const fv = v25SafeFloat(val.shares, 0.0);
        const sh = hlot < 1 ? (Math.round(fv * 1e4) / 1e4) : Math.round(fv);
        if (sh > 0) {
          const _avRaw = val.available_shares !== undefined ? val.available_shares : val.sellable_shares;
          let _avVal = null;
          if (_avRaw !== undefined && _avRaw !== null) {
            const _avF = v25SafeFloat(_avRaw, -1.0);
            if (_avF >= 0.0) _avVal = Math.min(sh, hlot < 1 ? (Math.round(_avF * 1e4) / 1e4) : Math.round(_avF));
          }
          holdingsMap[cStr] = {
            shares: sh,
            cost_price: v25SafeFloat(val.cost_price, 0.0),
            entry_date: String(val.entry_date || ""),
            available_shares: _avVal,
            last_buy_date: String(val.last_buy_date || val.latest_buy_date || "").slice(0, 10),
          };
        }
      } else {
        const fv = v25SafeFloat(val, 0.0);
        const sh = hlot < 1 ? (Math.round(fv * 1e4) / 1e4) : Math.round(fv);
        if (sh > 0) holdingsMap[cStr] = { shares: sh, cost_price: 0.0, entry_date: "" };
      }
    }

    const hs300Bars = cfg.hs300_bars || null;
    const cybzBars = cfg.cybz_bars || null;
    let hs300Ret60 = 0.0;
    if (Array.isArray(hs300Bars) && hs300Bars.length >= 61) {
      const c1 = v25SafeFloat(hs300Bars[hs300Bars.length - 1].close, 0.0);
      const c0 = v25SafeFloat(hs300Bars[hs300Bars.length - 61].close, 0.0);
      if (c1 > 0.0 && c0 > 0.0) hs300Ret60 = c1 / c0 - 1.0;
    }

    const _v26FeatCache = (typeof computeDynamicPortfolioU1V25._v26FeatCache === "object" && computeDynamicPortfolioU1V25._v26FeatCache instanceof Map)
      ? computeDynamicPortfolioU1V25._v26FeatCache
      : (computeDynamicPortfolioU1V25._v26FeatCache = new Map());
    const _v253F64B = new Float64Array(1);
    const _v253U32B = new Uint32Array(_v253F64B.buffer);
    const _v253FullBarsHash = (bars) => {
      if (!Array.isArray(bars) || !bars.length) return "0:0:0";
      let h1 = 2166136261 >>> 0, h2 = 0x9e3779b9 >>> 0;
      const mixN = (v, salt) => {
        _v253F64B[0] = Number(v) || 0;
        const lo = _v253U32B[0], hi = _v253U32B[1];
        h1 = Math.imul(h1 ^ (lo + salt), 16777619) >>> 0;
        h1 = Math.imul(h1 ^ (hi + (salt << 1)), 16777619) >>> 0;
        h2 = (Math.imul(h2 ^ hi, 2246822519) + Math.imul(lo ^ salt, 3266489917)) >>> 0;
      };
      for (let i = 0; i < bars.length; i++) {
        const x = bars[i] || {};
        const ds = String(x.date || "");
        let dH = 0;
        for (let j = 0; j < ds.length; j++) dH = (Math.imul(dH, 31) + ds.charCodeAt(j)) | 0;
        h1 = Math.imul(h1 ^ dH, 16777619) >>> 0;
        h2 = (Math.imul(h2, 31) + dH + i) >>> 0;
        mixN(x.open, 11); mixN(x.high, 29); mixN(x.low, 47); mixN(x.close, 71); mixN(x.volume, 101); mixN(x.amount || 0, 137);
      }
      return `${bars.length}:${h1}:${h2}`;
    };
    const _v26HsSig = _v253FullBarsHash(hs300Bars);
    const _v26CySig = _v253FullBarsHash(cybzBars);
    const _v26UseV3b = !!cfg.use_v3b ? 1 : 0;

    const featList = [];
    const featByCode = {};
    let above50Cnt = 0;
    for (const item of (universeItems || [])) {
      const _ibars = item && Array.isArray(item.bars) ? item.bars : null;
      const _ilast = _ibars && _ibars.length ? _ibars[_ibars.length - 1] : null;
      const _itemId = String((item && (item.code || item.symbol)) || "").trim();
      const _hasSigOverride = Boolean(item && (item.sig_d15 !== undefined || item.sig_s1 !== undefined || item.sig_v3b !== undefined || item.prev_sig_cnt !== undefined));
      const _fKey = (_ilast && _itemId && !_hasSigOverride)
        ? `${_itemId}|${item.name || ""}|${item.asset_type || ""}|${item.industry || ""}|${String(item.volume_unit || "").toLowerCase()}|${_v253FullBarsHash(_ibars)}|${_v26HsSig}|${hs300Ret60.toFixed(8)}|${_v26CySig}|${_v26UseV3b}`
        : "";
      let f = _fKey && _v26FeatCache.has(_fKey) ? _v26FeatCache.get(_fKey) : undefined;
      if (f === undefined) {
        f = v25ComputeStockFeatures(item, hs300Ret60, hs300Bars, cybzBars, !!cfg.use_v3b);
        if (_fKey) {
          if (_v26FeatCache.size >= 6000) {
            const _oldK = _v26FeatCache.keys().next().value;
            if (_oldK !== undefined) _v26FeatCache.delete(_oldK);
          }
          _v26FeatCache.set(_fKey, f);
        }
      }
      if (f) f = Object.assign({}, f);
      if (!f) continue;
      _fxOf(f.code, f.assetType);
      const _rlOpt = opts && opts.raw_ledger;
      if (_rlOpt) {
        const _rm = _rlOpt instanceof Map ? _rlOpt.get(f.code) : _rlOpt[f.code];
        const _rRow = _rm ? (_rm instanceof Map ? _rm.get(f.date) : _rm[f.date]) : null;
        if (_rRow && _rRow.close !== undefined && _rRow.close !== null) f.close = Number(_rRow.close);
      }
      featList.push(f);
      featByCode[f.code] = f;
      if (f.aboveMa50 === 1) above50Cnt += 1;
    }

    const universeCount = featList.length;
    const breadth50 = universeCount > 0 ? above50Cnt / universeCount : 0.0;

    let baseBudget = 1.0;
    let regimeLabel = "强势进攻期 (满槽运行)";
    const bLoPct = Math.round(cfg.breadth_lo * 100);
    const bHiPct = Math.round(cfg.breadth_hi * 100);
    if (breadth50 < cfg.breadth_lo) {
      baseBudget = 0.0;
      regimeLabel = `系统性防御期 (Breadth50<${bLoPct}% · 禁开新仓)`;
    } else if (breadth50 < cfg.breadth_hi) {
      baseBudget = 0.50;
      regimeLabel = `震荡均衡期 (Breadth50 ${bLoPct}–${bHiPct}% · 半仓控制)`;
    }

    let portVol20Ann = null;
    let volThrottleActive = false;
    let targetExposure = baseBudget;
    const eqHistRaw = cfg.portfolio_equity_history || [];
    const eqHist = eqHistRaw.map(Number).filter((x) => Number.isFinite(x) && x > 0.0);
    if (eqHist.length >= 21) {
      const rets = [];
      for (let i = eqHist.length - 20; i < eqHist.length; i++) rets.push(eqHist[i] / eqHist[i - 1] - 1.0);
      const m = rets.reduce((a, b) => a + b, 0) / 20.0;
      const v = rets.reduce((a, b) => a + (b - m) * (b - m), 0) / 20.0;
      portVol20Ann = Math.sqrt(Math.max(1e-10, v)) * Math.sqrt(242.0);
      if (portVol20Ann > cfg.port_vol_target) {
        const capExp = Math.max(cfg.vol_floor_mult, cfg.port_vol_target / portVol20Ann);
        if (capExp < targetExposure) {
          targetExposure = capExp;
          volThrottleActive = true;
        }
      }
    }

    let heldMktVal = 0.0;
    for (const [code, h] of Object.entries(holdingsMap)) {
      const f = featByCode[code];
      const { fx } = _fxOf(code, f ? f.assetType : undefined);
      const px = f ? f.close : (h.cost_price > 0 ? h.cost_price : 0.0);
      heldMktVal += h.shares * px * fx;
    }

    const _optCash = (opts && opts.available_cash !== undefined && opts.available_cash !== null && typeof opts.available_cash !== "boolean")
      ? Number(opts.available_cash) : NaN;
    const _hasExplicitCash = Number.isFinite(_optCash) && _optCash >= 0.0;
    const effEquity = _hasExplicitCash
      ? ((_optCash + heldMktVal) > 0 ? (_optCash + heldMktVal) : totalCapital)
      : Math.max(totalCapital, heldMktVal);
    let availCash = _hasExplicitCash ? _optCash : Math.max(0.0, effEquity - heldMktVal);
    const _todayBjU1 = (() => {
      const s = String((opts && opts.today_date) || "").trim().slice(0, 10);
      if (s) return s;
      const bj = new Date(Date.now() + 8 * 3600 * 1000);
      return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, "0")}-${String(bj.getUTCDate()).padStart(2, "0")}`;
    })();

    const sells = [];
    const surviving = [];
    const holdingsDiagnosis = [];
    let missingHoldingsCnt = 0;
    let missingHoldingsVal = 0.0;
    const netAlphaW = Number(cfg.net_alpha_fake_weight !== undefined ? cfg.net_alpha_fake_weight : 0.80);
    const _u1FeeParams = (opts && opts.cost_bps !== undefined && opts.cost_bps !== null) ? { cost_bps: cfg.cost_bps } : null;
    const _u1CustomBuyFee = Boolean(opts && opts.buy_fee !== undefined && opts.buy_fee !== null);
    const _u1CustomSellStock = Boolean(opts && opts.sell_fee_stock !== undefined && opts.sell_fee_stock !== null);
    const _u1CustomSellEtf = Boolean(opts && opts.sell_fee_etf !== undefined && opts.sell_fee_etf !== null);
    const _u1FeeFor = (atV, sideV, cdV, nmV) => {
      if (sideV === "buy" && _u1CustomBuyFee) return Number(cfg.buy_fee);
      const atL = String(atV || "").toLowerCase();
      if (sideV === "sell") {
        if ((atL === "etf" || atL === "fund") && _u1CustomSellEtf) return Number(cfg.sell_fee_etf);
        if (atL !== "etf" && atL !== "fund" && _u1CustomSellStock) return Number(cfg.sell_fee_stock);
      }
      return v14CostRates(atV, _u1FeeParams, sideV, cdV, nmV);
    };

    for (const code of Object.keys(holdingsMap).sort()) {
      const h = holdingsMap[code];
      const f = featByCode[code];
      const { fx: hFx } = _fxOf(code, f ? f.assetType : undefined);
      if (!f) {
        missingHoldingsCnt += 1;
        missingHoldingsVal += h.shares * (h.cost_price > 0 ? h.cost_price : 0.0) * hFx;
        holdingsDiagnosis.push({
          code, name: code, shares: h.shares, status: "DATA_MISSING", status_label: "行情缺失",
          action: "HOLD", reason: "未在当前行情池中匹配到最新K线，维持原持仓",
        });
        continue;
      }
      const val = h.shares * f.close * hFx;
      const unrealPct = h.cost_price > 0 ? (f.close / h.cost_price - 1.0) : 0.0;
      const weightPct = effEquity > 0 ? (val / effEquity) * 100.0 : 0.0;
      const bsR = v23Round(f.bullScoreV2, 1);
      const frR = v23Round(f.fakeRiskV2, 1);

      const _hEd = String((h && h.entry_date) || "").trim().slice(0, 10);
      const _totalSh = h.shares;
      let _sellableSh = _totalSh;
      let _t1LockedSh = 0;
      if (f.assetType === "stock") {
        if (h.available_shares !== undefined && h.available_shares !== null) {
          _sellableSh = Math.min(_totalSh, Math.max(0, h.available_shares));
          _t1LockedSh = Math.max(0, _totalSh - _sellableSh);
        } else if (_hEd && _hEd >= _todayBjU1) {
          _sellableSh = 0;
          _t1LockedSh = _totalSh;
        }
      }
      const _isT1Locked = Boolean(_t1LockedSh > 0 && _sellableSh <= 0);
      const _isT1Partial = Boolean(_t1LockedSh > 0 && _sellableSh > 0);
      if (f.sigCnt === 0) {
        if (f.suspended || f.limitDownBlocked || _sellableSh <= 0) {
          const _t1Only = Boolean(_isT1Locked && !f.suspended && !f.limitDownBlocked);
          const _lrc = _t1Only ? "T1_LOCKED" : (f.suspended ? "SUSPENDED" : "LIMIT_DOWN");
          surviving.push({ code, h, f, val, unrealPct, weightPct, locked: true, t1Locked: _t1Only, sellableShares: 0, t1LockedShares: _t1LockedSh, lockReasonCode: _lrc });
          holdingsDiagnosis.push({
            code, name: f.name, shares: h.shares, price: v23Round(f.close, 4),
            market_value: v23Round(val, 2), weight_pct: v23Round(weightPct, 2),
            unreal_pnl_pct: v23Round(unrealPct * 100, 2), sig_cnt: 0,
            bull_score_v2: bsR, fake_risk_v2: frR,
            status: "DEFER_SELL", status_label: _t1Only ? "信号离场(T+1顺延)" : "信号离场(跌停/停牌顺延)",
            action: "HOLD", t1_locked: _t1Only, lock_reason_code: _lrc,
            sellable_shares: 0, t1_locked_shares: _t1LockedSh,
            reason: _t1Only ? "核心趋势信号全熄灭，今日新买（A股T+1锁仓）顺延至下一交易日开盘卖出" : "核心趋势信号全熄灭，因停牌或一字跌停顺延至下一可成交开盘日卖出",
          });
        } else if (_isT1Partial) {
          const _hFx = _fxOf(code, f.assetType).fx;
          const _sellVal = _sellableSh * f.close * _hFx;
          const _remVal = _t1LockedSh * f.close * _hFx;
          const _remW = effEquity > 0 ? (_remVal / effEquity) * 100.0 : 0.0;
          const feeRate = _u1FeeFor(f.assetType, "sell", code, f.name);
          availCash += _sellVal * (1.0 - feeRate);
          sells.push({
            code, name: f.name, action: "SELL", sell_type: "SIGNAL_EXIT",
            shares: _sellableSh, price: v23Round(f.close, 4), est_amount: v23Round(_sellVal, 2),
            unreal_pnl_pct: v23Round(unrealPct * 100, 2),
            bull_score_v2: bsR, fake_risk_v2: frR,
            sellable_shares: _sellableSh, t1_locked_shares: _t1LockedSh,
            reason: `D15+S1 核心趋势信号全熄灭，先卖出可卖老仓 ${_sellableSh} 股（剩余 ${_t1LockedSh} 股因A股T+1顺延次日开盘卖出）`,
          });
          const _hRem = Object.assign({}, h, { shares: _t1LockedSh, available_shares: 0 });
          surviving.push({ code, h: _hRem, f, val: _remVal, unrealPct, weightPct: _remW, locked: true, t1Locked: true, sellableShares: 0, t1LockedShares: _t1LockedSh, lockReasonCode: "T1_LOCKED" });
          holdingsDiagnosis.push({
            code, name: f.name, shares: h.shares, price: v23Round(f.close, 4),
            market_value: v23Round(val, 2), weight_pct: v23Round(weightPct, 2),
            unreal_pnl_pct: v23Round(unrealPct * 100, 2), sig_cnt: 0,
            bull_score_v2: bsR, fake_risk_v2: frR,
            status: "PARTIAL_SIGNAL_EXIT", status_label: `先卖${_sellableSh}股(余${_t1LockedSh}股T+1顺延)`,
            action: "SELL", t1_locked: true, lock_reason_code: "T1_LOCKED",
            sellable_shares: _sellableSh, t1_locked_shares: _t1LockedSh,
            reason: `核心趋势信号归零，先卖出可卖老仓 ${_sellableSh} 股，今日加仓 ${_t1LockedSh} 股受A股T+1约束顺延至次日开盘卖出`,
          });
        } else {
          const feeRate = _u1FeeFor(f.assetType, "sell", code, f.name);
          availCash += val * (1.0 - feeRate);
          sells.push({
            code, name: f.name, action: "SELL", sell_type: "SIGNAL_EXIT",
            shares: h.shares, price: v23Round(f.close, 4), est_amount: v23Round(val, 2),
            unreal_pnl_pct: v23Round(unrealPct * 100, 2),
            bull_score_v2: bsR, fake_risk_v2: frR,
            reason: "D15+S1 核心趋势信号全熄灭，严格执行止损/止盈离场",
          });
          holdingsDiagnosis.push({
            code, name: f.name, shares: h.shares, price: v23Round(f.close, 4),
            market_value: v23Round(val, 2), weight_pct: v23Round(weightPct, 2),
            unreal_pnl_pct: v23Round(unrealPct * 100, 2), sig_cnt: 0,
            bull_score_v2: bsR, fake_risk_v2: frR,
            status: "SIGNAL_EXIT", status_label: "触发清仓",
            action: "SELL", reason: "核心趋势信号归零，次日开盘清仓",
          });
        }
      } else {
        surviving.push({ code, h, f, val, unrealPct, weightPct, locked: false, t1Locked: _isT1Locked, sellableShares: _sellableSh, t1LockedShares: _t1LockedSh });
      }
    }

    let survivingVal = surviving.reduce((a, b) => a + b.val, 0.0);
    let curExposure = effEquity > 0 ? (survivingVal + missingHoldingsVal) / effEquity : 0.0;
    let keptSurviving = [];
    if (curExposure > targetExposure + cfg.deadband) {
      const ordered = surviving.slice().sort((a, b) => (a.unrealPct !== b.unrealPct ? a.unrealPct - b.unrealPct : (a.code < b.code ? -1 : 1)));
      for (const item of ordered) {
        const _mSellSh = (item.sellableShares !== undefined && item.sellableShares !== null) ? Math.max(0, Math.round(Number(item.sellableShares))) : Math.round(Number(item.h.shares || 0));
        const _mLockSh = Math.max(0, Math.round(Number(item.h.shares || 0)) - _mSellSh);
        if (!item.locked && !item.t1Locked && _mSellSh > 0 && !item.f.suspended && !item.f.limitDownBlocked && curExposure > targetExposure + cfg.trim_tol) {
          // v31.3.0 #09: Cap MACRO_TRIM sell quantity to sellableShares; defer any T+1 locked portion
          const _mFx = _fxOf(item.code, item.f.assetType).fx;
          const _mSellVal = _mSellSh * item.f.close * _mFx;
          const feeRate = _u1FeeFor(item.f.assetType, "sell", item.code, item.f.name);
          availCash += _mSellVal * (1.0 - feeRate);
          curExposure -= effEquity > 0 ? _mSellVal / effEquity : 0.0;
          let _mBaseReason = volThrottleActive
            ? `组合20日波动率(${v23Round(portVol20Ann * 100, 1).toFixed(1)}%)超${Math.round(v23Round(cfg.port_vol_target * 100, 0))}%软上限，优先削减弱势仓位`
            : `市场宽度(${v23Round(breadth50 * 100, 1).toFixed(1)}%)收缩至防守档位，优先削减浮亏/弱势仓位`;
          if (_mLockSh > 0) _mBaseReason += `（仅卖出可卖老仓 ${_mSellSh} 股，今日新买 ${_mLockSh} 股受T+1约束顺延）`;
          sells.push({
            code: item.code, name: item.f.name, action: "SELL", sell_type: "MACRO_TRIM",
            shares: _mSellSh, price: v23Round(item.f.close, 4), est_amount: v23Round(_mSellVal, 2),
            unreal_pnl_pct: v23Round(item.unrealPct * 100, 2),
            bull_score_v2: v23Round(item.f.bullScoreV2, 1),
            fake_risk_v2: v23Round(item.f.fakeRiskV2, 1),
            sellable_shares: _mSellSh, t1_locked_shares: _mLockSh,
            reason: _mBaseReason,
          });
          holdingsDiagnosis.push({
            code: item.code, name: item.f.name, shares: item.h.shares,
            price: v23Round(item.f.close, 4), market_value: v23Round(item.val, 2),
            weight_pct: v23Round(item.weightPct, 2), unreal_pnl_pct: v23Round(item.unrealPct * 100, 2),
            sig_cnt: item.f.sigCnt,
            bull_score_v2: v23Round(item.f.bullScoreV2, 1),
            fake_risk_v2: v23Round(item.f.fakeRiskV2, 1),
            status: _mLockSh > 0 ? "PARTIAL_MACRO_TRIM" : "MACRO_TRIM",
            status_label: _mLockSh > 0 ? `宏观降仓卖${_mSellSh}股(余${_mLockSh}股T+1)` : "宏观降仓减持",
            action: "SELL", t1_locked: _mLockSh > 0,
            sellable_shares: _mSellSh, t1_locked_shares: _mLockSh,
            reason: _mBaseReason,
          });
          if (_mLockSh > 0) {
            const _hRemM = Object.assign({}, item.h, { shares: _mLockSh, available_shares: 0 });
            const _remValM = _mLockSh * item.f.close * _mFx;
            const _remWM = effEquity > 0 ? (_remValM / effEquity) * 100.0 : 0.0;
            keptSurviving.push({
              code: item.code, h: _hRemM, f: item.f, val: _remValM,
              unrealPct: item.unrealPct, weightPct: _remWM,
              locked: true, t1Locked: true, sellableShares: 0,
              t1LockedShares: _mLockSh, lockReasonCode: "T1_LOCKED",
            });
          }
        } else {
          keptSurviving.push(item);
        }
      }
    } else {
      keptSurviving = surviving.slice();
    }

    const holds = [];
    for (const item of keptSurviving) {
      let maxCorr = 0.0, maxCorrPeer = "";
      for (const other of keptSurviving) {
        if (other.code === item.code) continue;
        const cr = v23PearsonCorr(item.f.rets60, other.f.rets60);
        if (cr > maxCorr) { maxCorr = cr; maxCorrPeer = other.f.name; }
      }
      const stCode = item.unrealPct >= 0.20 ? "SAFE_PROFIT" : "HOLD_TREND";
      const stLbl = item.unrealPct >= 0.20 ? "厚垫牛股持有" : "趋势正常持有";
      const bsR = v23Round(item.f.bullScoreV2, 1);
      const frR = v23Round(item.f.fakeRiskV2, 1);
      holds.push({
        code: item.code, name: item.f.name, shares: item.h.shares,
        price: v23Round(item.f.close, 4), market_value: v23Round(item.val, 2),
        weight_pct: v23Round(item.weightPct, 2), unreal_pnl_pct: v23Round(item.unrealPct * 100, 2),
        sig_cnt: item.f.sigCnt, sig_flags: { d15: item.f.sigD15, s1: item.f.sigS1, v3b: item.f.sigV3B },
        bull_score_v2: bsR, fake_risk_v2: frR,
        stop_ref: item.f.stopRef,
        max_corr: v23Round(maxCorr, 2), max_corr_peer: maxCorrPeer,
        entry_date: item.h && item.h.entry_date ? item.h.entry_date : null,
        last_buy_date: item.h && item.h.last_buy_date ? item.h.last_buy_date : null,
        sellable_shares: (item.sellableShares !== undefined && item.sellableShares !== null) ? Number(item.sellableShares) : Number(item.h.shares || 0),
        t1_locked_shares: Number(item.t1LockedShares || 0),
        t1_locked: Boolean(item.t1Locked),
        lock_reason_code: item.lockReasonCode || (item.t1Locked ? "T1_LOCKED" : null),
        reason: item.locked
          ? (item.t1Locked
            ? (item.f.sigCnt === 0 ? "核心趋势信号已熄灭，今日新买（A股T+1锁仓）顺延至下一交易日开盘卖出" : "触发宏观风险预算降仓，今日新买（A股T+1锁仓）顺延至下一交易日开盘卖出")
            : "核心趋势信号已熄灭但因停牌/跌停锁死，顺延至下一可成交开盘日卖出")
          : "持仓保护生效：仅双核趋势全部熄灭或触发大盘风控减仓时卖出",
      });
      if (!item.locked) {
        holdingsDiagnosis.push({
          code: item.code, name: item.f.name, shares: item.h.shares,
          price: v23Round(item.f.close, 4), market_value: v23Round(item.val, 2),
          weight_pct: v23Round(item.weightPct, 2), unreal_pnl_pct: v23Round(item.unrealPct * 100, 2),
          sig_cnt: item.f.sigCnt, bull_score_v2: bsR, fake_risk_v2: frR,
          status: maxCorr >= cfg.corr_cap ? "CORR_WARNING" : stCode,
          status_label: maxCorr >= cfg.corr_cap ? `同源高相关提醒(${v23Round(maxCorr, 2)})` : stLbl,
          action: "HOLD", stop_ref: item.f.stopRef,
          reason: maxCorr >= cfg.corr_cap
            ? `与 ${maxCorrPeer} 60日相关系数达 ${v23Round(maxCorr, 2)}，后续不再加配同板块`
            : "信号有效，继续持有",
        });
      }
    }

    const heldSet = new Set(Object.keys(holdingsMap));
    const eligible = [];
    const nearBreakoutPool = [];
    const dualRejectedPool = [];
    const stage3FilteredPool = [];
    let sigTriggeredCount = 0;
    let freshPassedCount = 0;
    let hardExcludedCount = 0;
    let dualRejectedCount = 0;
    let staleSkippedCount = 0;
    const minBars = Math.round(cfg.hard_excl_min_bars !== undefined ? cfg.hard_excl_min_bars : 120);
    const minPrice = Number(cfg.hard_excl_min_price !== undefined ? cfg.hard_excl_min_price : 4.0);
    const minAmt = Number(cfg.hard_excl_min_ma20_amt !== undefined ? cfg.hard_excl_min_ma20_amt : 50000000.0);
    const exclSt = cfg.hard_excl_st !== undefined ? !!cfg.hard_excl_st : true;
    const minBull = Number(cfg.min_bull_score !== undefined ? cfg.min_bull_score : 58.0);
    const maxFake = Number(cfg.max_fake_risk !== undefined ? cfg.max_fake_risk : 40.0);
    const adaptive20cm = cfg.adaptive_fresh_20cm !== undefined ? !!cfg.adaptive_fresh_20cm : true;

    const audit=cfg.live_calendar?u1CalendarAudit(universeItems,hs300Bars,cybzBars):{blocked:false};
    const gapCodes=new Set();
    if(cfg.live_calendar && !audit.blocked)for(const x of universeItems||[]){
      const last=x.bars?.slice(-3).map(b=>String(b.date).slice(0,10))||[];
      if(last.at(-1)===audit.through && audit.recent.some(d=>!last.includes(d)))gapCodes.add(x.code);
    }
    const _hasHs300ValidPre = Array.isArray(hs300Bars) && hs300Bars.length >= 60;
    const _hasCybzValidPre = Array.isArray(cybzBars) && cybzBars.length >= 60;
    let _rawMaxSnap = "";
    const _updSnap = (d) => { const s = String(d || "").slice(0, 10); if (s && s > _rawMaxSnap) _rawMaxSnap = s; };
    if (_hasHs300ValidPre) _updSnap(hs300Bars[hs300Bars.length - 1] && hs300Bars[hs300Bars.length - 1].date);
    if (_hasCybzValidPre) _updSnap(cybzBars[cybzBars.length - 1] && cybzBars[cybzBars.length - 1].date);
    const _uniDateCnts = {};
    for (const _ff of featList) {
      const _sd = String((_ff && _ff.date) || "").slice(0, 10);
      if (_sd) {
        _updSnap(_sd);
        _uniDateCnts[_sd] = (_uniDateCnts[_sd] || 0) + 1;
      }
    }
    let snapshotDate = _rawMaxSnap;
    let _snapAlignWarn = "";
    if (_rawMaxSnap && featList.length >= 10) {
      const _maxCov = (_uniDateCnts[_rawMaxSnap] || 0) / featList.length;
      if (_maxCov < 0.50) {
        const _entries = Object.entries(_uniDateCnts).sort((a, b) => (b[1] - a[1]) || (b[0] > a[0] ? 1 : -1));
        if (_entries.length && _entries[0][0] < _rawMaxSnap) {
          snapshotDate = _entries[0][0];
          _snapAlignWarn = `基准指数已更新至 ${_rawMaxSnap}，宽池个股当前对齐完整交易日 ${snapshotDate}（落后该日的个股仍严格拦截）。`;
        }
      }
    }

    for (const f of featList) {
      if (heldSet.has(f.code) || f.suspended || f.limitUpBlocked) continue;
      const _fDt = String(f.date || "").slice(0, 10);
      if (snapshotDate && _fDt && _fDt < snapshotDate) {
        staleSkippedCount += 1;
        stage3FilteredPool.push({
          f,
          netAlpha: f.bullScoreV2 - netAlphaW * f.fakeRiskV2,
          stage: "stale_date",
          reason: `行情日期陈旧(${_fDt} < 基准日${snapshotDate})，禁开新仓`,
        });
        continue;
      }
      if(audit.blocked||gapCodes.has(f.code)){
        stage3FilteredPool.push({f,netAlpha:f.bullScoreV2-netAlphaW*f.fakeRiskV2,stage:"calendar_gap",reason:audit.blocked?"指数交易日不完整，待核对":"近期个股日线缺日，暂停新买"});
        continue;
      }
      const _is20cmPre = (f.limitPct !== null && f.limitPct > 0.15);
      const _is10cmPre = (f.limitPct !== null && f.limitPct <= 0.15);
      if ((_is10cmPre && !_hasHs300ValidPre) || (_is20cmPre && !_hasCybzValidPre)) {
        stage3FilteredPool.push({
          f,
          netAlpha: f.bullScoreV2 - netAlphaW * f.fakeRiskV2,
          stage: "missing_index",
          reason: "对应板块基准指数K线缺失，L1大盘滤网无法验证，暂停新买",
        });
        continue;
      }

      const nameUp = f.name.toUpperCase();
      const { fx: fFx } = _fxOf(f.code, f.assetType);
      const isSt = exclSt && (f.assetType === "stock") && (nameUp.includes("ST") || f.name.includes("退"));
      const failsHard = (f.barCount < minBars) || isSt || (f.assetType !== "etf" && f.close * fFx < minPrice) || (f.ma20Amt * fFx < minAmt);

      if (f.sigCnt < 1) {
        const dh20 = Number.isFinite(f.distHigh20) ? f.distHigh20 : 1.0;
        if (!failsHard && f.aboveMa50 === 1 && dh20 >= -0.005 && dh20 <= 0.045 && f.bullScoreV2 >= 45.0 && f.fakeRiskV2 <= 50.0) {
          nearBreakoutPool.push(f);
        }
        continue;
      }

      sigTriggeredCount += 1;
      const is20cm = (f.limitPct !== null && f.limitPct > 0.15);
      const needFresh = !!cfg.fresh_only && !(adaptive20cm && is20cm);
      if (needFresh && !f.isFresh) {
        stage3FilteredPool.push({
          f,
          netAlpha: f.bullScoreV2 - netAlphaW * f.fakeRiskV2,
          reason: "非首日触发（趋势延续 · 10cm主板仅收首日）",
        });
        continue;
      }
      const r10Cap = is20cm ? cfg.max_r10_cap_20cm : cfg.max_r10_cap;
      if (f.maxR10 >= r10Cap) {
        stage3FilteredPool.push({
          f,
          netAlpha: f.bullScoreV2 - netAlphaW * f.fakeRiskV2,
          reason: "近10日最高涨幅 " + v23Round(f.maxR10 * 100, 1).toFixed(1) + "% ≥ 上限（防追高）",
        });
        continue;
      }
      freshPassedCount += 1;

      if (failsHard) {
        hardExcludedCount += 1;
        const hParts = [];
        if (f.barCount < minBars) hParts.push(`上市<${minBars}日`);
        if (isSt) hParts.push("ST/退市");
        if (f.assetType !== "etf" && f.close * fFx < minPrice) hParts.push(`低价<¥${Math.round(minPrice)}`);
        if (f.ma20Amt * fFx < minAmt) hParts.push(`20日均额<${Math.round(minAmt / 10000)}万`);
        stage3FilteredPool.push({
          f,
          netAlpha: f.bullScoreV2 - netAlphaW * f.fakeRiskV2,
          reason: "硬门禁：" + hParts.join(" · "),
        });
        continue;
      }

      const netAlpha = f.bullScoreV2 - netAlphaW * f.fakeRiskV2;
      if (f.bullScoreV2 < minBull || f.fakeRiskV2 > maxFake) {
        dualRejectedCount += 1;
        const rParts = [];
        if (f.bullScoreV2 < minBull) rParts.push(`大牛分 ${v23Round(f.bullScoreV2, 1).toFixed(1)} < ${Math.round(minBull)}`);
        if (f.fakeRiskV2 > maxFake) rParts.push(`假突破 ${v23Round(f.fakeRiskV2, 1).toFixed(1)} > ${Math.round(maxFake)}`);
        dualRejectedPool.push({ f, netAlpha, reason: rParts.join(" · ") });
        continue;
      }

      eligible.push({ f, netAlpha });
    }

    eligible.sort((a, b) => (b.netAlpha !== a.netAlpha ? b.netAlpha - a.netAlpha : (a.f.code < b.f.code ? -1 : (a.f.code > b.f.code ? 1 : 0))));
    nearBreakoutPool.sort((a, b) => (b.bullScoreV2 !== a.bullScoreV2 ? b.bullScoreV2 - a.bullScoreV2 : ((a.distHigh20 || 1) !== (b.distHigh20 || 1) ? (a.distHigh20 || 1) - (b.distHigh20 || 1) : (a.code < b.code ? -1 : (a.code > b.code ? 1 : 0)))));
    dualRejectedPool.sort((a, b) => (b.netAlpha !== a.netAlpha ? b.netAlpha - a.netAlpha : (a.f.code < b.f.code ? -1 : (a.f.code > b.f.code ? 1 : 0))));
    stage3FilteredPool.sort((a, b) => (b.netAlpha - a.netAlpha) || a.f.code.localeCompare(b.f.code));

    const v25BoardOf = (cd) => {
      const p = String(cd || "").split(".").pop() || "";
      if (/^(300|301)/.test(p)) return "chinext";
      if (/^(688|689)/.test(p)) return "star";
      if (/^(60|00)/.test(p)) return "main";
      return "other";
    };
    const nbPick = nearBreakoutPool.slice(0, 15);
    const nbSeen = new Set(nbPick.map((f) => f.code));
    for (const [bk, quota] of [["chinext", 6], ["star", 6]]) {
      let have = nbPick.filter((f) => v25BoardOf(f.code) === bk).length;
      if (have < quota) {
        for (const f of nearBreakoutPool) {
          if (nbSeen.has(f.code)) continue;
          if (v25BoardOf(f.code) === bk) {
            nbPick.push(f);
            nbSeen.add(f.code);
            have += 1;
            if (have >= quota) break;
          }
        }
      }
    }
    nbPick.sort((a, b) => (b.bullScoreV2 !== a.bullScoreV2 ? b.bullScoreV2 - a.bullScoreV2 : ((a.distHigh20 || 1) !== (b.distHigh20 || 1) ? (a.distHigh20 || 1) - (b.distHigh20 || 1) : (a.code < b.code ? -1 : (a.code > b.code ? 1 : 0)))));
    const _v25IdxAboveMa60 = (_ibars) => {
      if (!Array.isArray(_ibars) || _ibars.length < 60) return null;
      let _sum = 0;
      const _tail = _ibars.slice(-60);
      for (let _k = 0; _k < 60; _k++) {
        const _c = v25SafeFloat(_tail[_k] && _tail[_k].close, 0.0);
        if (_c <= 0.0) return null;
        _sum += _c;
      }
      return v25SafeFloat(_tail[59] && _tail[59].close, 0.0) >= (_sum / 60.0);
    };
    const _l1Hs300Bull = _v25IdxAboveMa60(hs300Bars);
    const _l1CybBull = _v25IdxAboveMa60(cybzBars);
    const nearBreakouts = nbPick.map((f) => {
      const _bk = v25BoardOf(f.code);
      return {
        code: f.code, name: f.name, industry: f.industry || "",
        board: _bk,
        close: v23Round(f.close, 4),
        dist_high20_pct: v23Round((f.distHigh20 || 0) * 100.0, 2),
        bull_score_v2: v23Round(f.bullScoreV2, 1),
        fake_risk_v2: v23Round(f.fakeRiskV2, 1),
        net_alpha_v2: v23Round(f.bullScoreV2 - netAlphaW * f.fakeRiskV2, 2),
        rs60_pct: v23Round(f.rs60 * 100.0, 1),
        er60: v23Round(f.er60, 2),
        ma20_amt_wan: v23Round(f.ma20Amt / 10000.0, 0),
        l1_blocked: (_bk === "chinext" || _bk === "star") ? (_l1CybBull === false) : (_l1Hs300Bull === false),
      };
    });
    const dualRejectedPreview = dualRejectedPool.slice(0, 15).map((x) => ({
      code: x.f.code, name: x.f.name, industry: x.f.industry || "",
      close: v23Round(x.f.close, 4),
      bull_score_v2: v23Round(x.f.bullScoreV2, 1),
      fake_risk_v2: v23Round(x.f.fakeRiskV2, 1),
      net_alpha_v2: v23Round(x.netAlpha, 2),
      sig_cnt: x.f.sigCnt,
      is_fresh: !!x.f.isFresh,
      reject_reason: x.reason,
    }));
    const stage3FilteredPreview = stage3FilteredPool.slice(0, 15).map((x) => ({
      code: x.f.code, name: x.f.name, industry: x.f.industry || "",
      close: v23Round(x.f.close, 4),
      bull_score_v2: v23Round(x.f.bullScoreV2, 1),
      fake_risk_v2: v23Round(x.f.fakeRiskV2, 1),
      net_alpha_v2: v23Round(x.netAlpha, 2),
      rs60_pct: v23Round(x.f.rs60 * 100.0, 1),
      ma20_amt_wan: v23Round(x.f.ma20Amt / 10000.0, 0),
      sig_cnt: x.f.sigCnt,
      is_fresh: !!x.f.isFresh,
      reason: x.reason,
      reject_reason: x.reason,
    }));

    survivingVal = keptSurviving.reduce((a, b) => a + b.val, 0.0);
    let budgetLeft = Math.max(0.0, Math.min(availCash, targetExposure * effEquity - survivingVal - missingHoldingsVal));
    const openSlots = Math.max(0, Math.round(cfg.max_slots) - keptSurviving.length - missingHoldingsCnt);

    const buys = [];
    const selectedFeats = keptSurviving.map((x) => x.f);
    const indCnt = {};
    for (const x of keptSurviving) {
      const hi = x.f.industry || "";
      if (hi && !hi.includes("其他")) indCnt[hi] = (indCnt[hi] || 0) + 1;
    }
    const maxPerInd = Math.round(cfg.max_per_ind !== undefined ? cfg.max_per_ind : 2);
    const rankedTop = [];

    for (let i = 0; i < eligible.length; i++) {
      const cand = eligible[i];
      const f = cand.f;
      let rejectReason = null;
      let maxCorrHeld = 0.0;
      for (const ex of selectedFeats) {
        const cr = v23PearsonCorr(f.rets60, ex.rets60);
        if (cr > maxCorrHeld) maxCorrHeld = cr;
      }

      const convMult = f.sigCnt >= 3 ? 1.25 : (f.sigCnt === 2 ? 1.10 : 0.85);
      const rawW = (cfg.target_slot_vol / Math.max(0.15, f.annVol20)) * convMult;
      const expScale = Math.max(0.0, Math.min(1.0, Number(targetExposure) || 0.0));
      const baseW = (opts && opts.sizing_mode === "flat") ? (1 / cfg.max_slots) : Math.max(cfg.min_weight, Math.min(cfg.max_weight, rawW));
      const targetW = expScale < 1.0 ? (baseW * expScale) : baseW;
      const ind = f.industry || "";

      const minSlotCash = Math.max(cfg.min_trade_yuan, effEquity * (cfg.min_weight * expScale * 0.8));
      if (buys.length < openSlots && budgetLeft >= minSlotCash) {
        if (ind && !ind.includes("其他") && (indCnt[ind] || 0) >= maxPerInd) {
          rejectReason = `同行业(${ind})已达上限 ${maxPerInd} 只，防行业抱团拦截`;
        } else if (maxCorrHeld >= cfg.corr_cap) {
          rejectReason = `与现有/已选持仓相关系数 ${v23Round(maxCorrHeld, 2)} ≥ ${cfg.corr_cap}，去重拦截`;
        } else {
          const allocCash = Math.min(targetW * effEquity, budgetLeft);
          const { ccy: bCcy, fx: bFx } = _fxOf(f.code, f.assetType);
          const _u1BuyFee = _u1FeeFor(f.assetType, "buy", f.code, f.name);
          const _u1Lr = v14LotRules(f.code, f.assetType, false);
          const _u1Lot = (_u1Lr && _u1Lr.lotSize > 0) ? _u1Lr.lotSize : 100;
          const _u1MinSh = (_u1Lr && _u1Lr.minShares > 0) ? _u1Lr.minShares : _u1Lot;
          const _unitPx = f.close * bFx * (1.0 + _u1BuyFee);
          let rawSh = 0;
          if (_unitPx > 0) {
            if (_u1Lot < 1) {
              rawSh = Math.round(Math.floor((allocCash / (_unitPx * _u1Lot)) + 1e-9) * _u1Lot * 1e4) / 1e4;
            } else {
              rawSh = Math.floor((allocCash / (_unitPx * _u1Lot)) + 1e-9) * _u1Lot;
            }
          }
          const estAmt = rawSh * f.close * bFx;
          if (allocCash < cfg.min_trade_yuan || rawSh < _u1MinSh || estAmt < cfg.min_trade_yuan) {
            rejectReason = "可用预算不足最小交易单位门槛";
          } else {
            const costBasis = estAmt * (1.0 + _u1BuyFee);
            budgetLeft -= costBasis;
            selectedFeats.push(f);
            if (ind && !ind.includes("其他")) indCnt[ind] = (indCnt[ind] || 0) + 1;
            const entryTag = f.isFresh ? "首日真突破" : "20cm趋势接力";
            buys.push({
              code: f.code, name: f.name, action: "BUY",
              currency: bCcy, fx_rate: bFx,
              shares: rawSh, price: v23Round(f.close, 4), est_amount: v23Round(estAmt, 2),
              target_weight_pct: v23Round(targetW * 100, 2),
              bull_score_v2: v23Round(f.bullScoreV2, 1),
              fake_risk_v2: v23Round(f.fakeRiskV2, 1),
              net_alpha_v2: v23Round(cand.netAlpha, 2),
              barbell_score: v23Round(cand.netAlpha, 2),
              industry: ind,
              sig_cnt: f.sigCnt, sig_flags: { d15: f.sigD15, s1: f.sigS1, v3b: f.sigV3B },
              ann_vol20_pct: v23Round(f.annVol20 * 100, 1),
              rs60_pct: v23Round(f.rs60 * 100, 1),
              er60: v23Round(f.er60, 2),
              stop_ref: f.stopRef,
              reason: `${entryTag} · 大牛分 ${v23Round(f.bullScoreV2, 1).toFixed(1)} / 假突破 ${v23Round(f.fakeRiskV2, 1).toFixed(1)} / 净Alpha ${v23Round(cand.netAlpha, 1).toFixed(1)}，按反波动率动态配仓 ${v23Round(targetW * 100, 1).toFixed(1)}%`,
            });
          }
        }
      } else {
        rejectReason = buys.length >= openSlots ? "槽位已满" : "宏观仓位预算已用尽";
      }

      if (i < 30) {
        rankedTop.push({
          rank: i + 1, code: f.code, name: f.name, industry: ind,
          close: v23Round(f.close, 4),
          bull_score_v2: v23Round(f.bullScoreV2, 1),
          fake_risk_v2: v23Round(f.fakeRiskV2, 1),
          net_alpha_v2: v23Round(cand.netAlpha, 2),
          barbell_score: v23Round(cand.netAlpha, 2),
          is_fresh: !!f.isFresh,
          sig_cnt: f.sigCnt, ann_vol20_pct: v23Round(f.annVol20 * 100, 1),
          rs60_pct: v23Round(f.rs60 * 100, 1), max_r10_pct: v23Round(f.maxR10 * 100, 1),
          target_weight_pct: v23Round(targetW * 100, 2),
          selected: rejectReason === null,
          reject_reason: rejectReason,
        });
      }
    }

    const postExposureVal = survivingVal + missingHoldingsVal + buys.reduce((a, b) => a + b.est_amount, 0);
    const postExposurePct = effEquity > 0 ? (postExposureVal / effEquity) * 100.0 : 0.0;
    const warnings = extraWarnings.slice();
    const has10cm = featList.some((f) => f.limitPct !== null && f.limitPct <= 0.15);
    const has20cm = featList.some((f) => f.limitPct !== null && f.limitPct > 0.15);
    const hasHs300Valid = Array.isArray(hs300Bars) && hs300Bars.length >= 60;
    const hasCybzValid = Array.isArray(cybzBars) && cybzBars.length >= 60;
    const researchOnly = Boolean((!hasHs300Valid && !hasCybzValid) || (has10cm && !hasHs300Valid && !has20cm) || (has20cm && !hasCybzValid && !has10cm));
    if (has10cm && !hasHs300Valid) {
      warnings.push("沪深300指数K线缺失或不足60根，10cm主板标的L1大盘滤网无法验证，已暂停10cm新买指令。");
    }
    if (has20cm && !hasCybzValid) {
      warnings.push("创业板指K线缺失或不足60根，20cm创业板/科创板标的L1大盘滤网无法验证，已暂停20cm新买指令。");
    }
    if (audit.blocked) warnings.push("指数交易日覆盖异常，本轮暂停新买，请补齐基准。");
    if (_snapAlignWarn) warnings.push(_snapAlignWarn);
    if (staleSkippedCount > 0) {
      warnings.push(`检测到 ${staleSkippedCount} 只候选标的K线日期落后于基准日 ${snapshotDate}，已自动拦截禁开新仓。`);
    }
    const poolAdvisor = buildV25PoolAdvisor(universeCount, String(cfg.profile || "elite_4s"));
    if (universeCount < cfg.pool_warn_min) {
      warnings.push(poolAdvisor.message);
    }
    if (!fxExplicit && (_u1SeenCcys.size > 1 || (_u1SeenCcys.size === 1 && !_u1SeenCcys.has("CNY")))) {
      warnings.push(`检测到跨币种标的池(${Array.from(_u1SeenCcys).sort().join(",")})且未显式传入 fx_rates，已按默认参考汇率(USD=${fxRates.USD}, HKD=${fxRates.HKD})折算至人民币估值与配仓。`);
    }

    return {
      engine_id: "u1_dual_v25",
      engine_name: "v31.0.0 双指数自适应龙头引擎 (U1)",
      profile: cfg.profile,
      calendar_audit:{...audit,stock_gaps:gapCodes.size},
      research_only: researchOnly||audit.blocked,
      snapshot_date: snapshotDate,
      stale_skipped_count: staleSkippedCount,
      universe_count: universeCount,
      pool_advisor: poolAdvisor,
      hard_excluded_count: hardExcludedCount,
      dual_rejected_count: dualRejectedCount,
      eligible_fresh_count: eligible.length,
      macro_dashboard: {
        profile: String(cfg.profile || "elite_4s"),
        max_slots: Math.round(v25SafeFloat(cfg.max_slots, 4)),
        active_slots: holds.length + missingHoldingsCnt,
        breadth50_pct: v23Round(breadth50 * 100, 1),
        regime_label: regimeLabel,
        base_budget_pct: v23Round(baseBudget * 100, 1),
        port_vol_20_pct: portVol20Ann !== null ? v23Round(portVol20Ann * 100, 1) : null,
        vol_throttle_active: volThrottleActive,
        target_exposure_pct: v23Round(targetExposure * 100, 1),
        current_exposure_pct: v23Round((effEquity > 0 ? heldMktVal / effEquity : 0) * 100, 1),
        post_rebalance_exposure_pct: v23Round(postExposurePct, 1),
        target_cash_pct: v23Round(Math.max(0, 100.0 - postExposurePct), 1),
        l1_hs300_bull: _l1Hs300Bull,
        l1_cyb_bull: _l1CybBull,
      },
      today_orders: {
        sells,
        buys,
        holds,
        summary_headline: sells.length === 0 && buys.length === 0
          ? `今日无调仓指令 · 继续持有 ${holds.length} 只趋势仓位（有效仓位 ${v23Round(postExposurePct, 0)}%）`
          : `今日指令：卖出 ${sells.length} 只 · 动态买入 ${buys.length} 只 · 持有 ${holds.length} 只（调仓后仓位 ${v23Round(postExposurePct, 0)}%）`,
      },
      holdings_diagnosis: holdingsDiagnosis,
      ranked_candidates: rankedTop,
      near_breakouts: nearBreakouts,
      dual_rejected_preview: dualRejectedPreview,
      stage3_filtered_preview: stage3FilteredPreview,
      funnel_stats: {
        universe_count: universeCount,
        above_ma50_count: above50Cnt,
        sig_triggered_count: sigTriggeredCount,
        fresh_passed_count: freshPassedCount,
        hard_excluded_count: hardExcludedCount,
        dual_rejected_count: dualRejectedCount,
        eligible_count: eligible.length,
        selected_count: buys.length,
        near_breakout_count: nearBreakoutPool.length,
        min_bull_score: v23Round(minBull, 1),
        max_fake_risk: v23Round(maxFake, 1),
      },
      warnings,
    };
  }

  const computeDynamicPortfolioU1V24 = computeDynamicPortfolioU1V25;
  const computeDynamicPortfolioU1V23 = computeDynamicPortfolioU1V25;


  function _v23ExtractDailySigCurve(workBars, btRes, mode, indObj, meta) {
    // Wave 2: 1:1 mirror of Python _v23_extract_daily_sig_curve (skip SELL_HALF, -1d signal-day shift, latestSignal last-bar sync, no stop look-ahead)
    const n = Array.isArray(workBars) ? workBars.length : 0;
    const inPos = new Array(n).fill(0);
    const stopArr = new Array(n).fill(null);
    if (!n || !btRes || typeof btRes !== "object") return { inPos, stopArr };
    if (Array.isArray(btRes.daily_signal_curve) && btRes.daily_signal_curve.length > 0) {
      const si = Number.isFinite(Number(btRes.start_index)) ? Math.round(Number(btRes.start_index)) : 0;
      const dsc = btRes.daily_signal_curve;
      const dst = Array.isArray(btRes.daily_stop_curve) ? btRes.daily_stop_curve : null;
      for (let k = 0; k < dsc.length; k++) {
        const idx = si + k;
        if (idx >= 0 && idx < n) {
          inPos[idx] = dsc[k] ? 1 : 0;
          if (dst && k < dst.length && dst[k] !== null && dst[k] !== undefined) {
            const sf = Number(dst[k]);
            if (Number.isFinite(sf) && sf > 0) stopArr[idx] = sf;
          }
        }
      }
      return { inPos, stopArr };
    }
    const dates = workBars.map((b) => String(b.date || "").slice(0, 10));
    const d2i = new Map();
    for (let i = 0; i < n; i++) {
      if (dates[i]) d2i.set(dates[i], i);
    }
    const trades = Array.isArray(btRes.trades) ? btRes.trades : [];
    for (const tr of trades) {
      if (!tr || typeof tr !== "object") continue;
      const isPartial = Boolean(tr.partial || String(tr.action || "").toUpperCase() === "SELL_HALF");
      if (isPartial) continue;
      const ed = String(tr.entry_date || "").slice(0, 10);
      const xd = String(tr.exit_date || "").slice(0, 10);
      if (!ed || !d2i.has(ed)) continue;
      const ei = d2i.get(ed);
      const sigStart = Math.max(0, ei - 1);
      const sigEnd = (xd && d2i.has(xd)) ? Math.max(sigStart, d2i.get(xd) - 1) : n;
      for (let i = sigStart; i < Math.min(n, sigEnd); i++) {
        inPos[i] = 1;
      }
    }
    const pos = btRes.position || (btRes.latest && btRes.latest.position) || null;
    if (pos && typeof pos === "object" && pos.entry_date) {
      const ed = String(pos.entry_date || "").slice(0, 10);
      if (d2i.has(ed)) {
        const sigStart = Math.max(0, d2i.get(ed) - 1);
        for (let i = sigStart; i < n; i++) inPos[i] = 1;
      }
      const stN = Number(pos.stop_price);
      if (Number.isFinite(stN) && stN > 0 && n > 0) stopArr[n - 1] = stN;
    }
    if (n > 0) {
      const pend = btRes.pending;
      if (pend && typeof pend === "object") {
        const pSide = String(pend.side || "").toUpperCase();
        if (pSide === "BUY") inPos[n - 1] = 1;
        else if (pSide === "SELL") inPos[n - 1] = 0;
        else if (pSide === "REBALANCE") {
          const tf = Number(pend.target_frac || 0);
          if (Number.isFinite(tf)) inPos[n - 1] = tf > 0.01 ? 1 : 0;
        }
      } else if (btRes.latest && typeof btRes.latest === "object") {
        const lt = btRes.latest;
        const act = String(lt.action || "").toUpperCase();
        if (act === "BUY") inPos[n - 1] = 1;
        else if (act === "SELL") inPos[n - 1] = 0;
        else if (lt.in_position !== undefined && lt.in_position !== null) inPos[n - 1] = lt.in_position ? 1 : 0;
        const ltSt = Number(lt.stop_price);
        if (Number.isFinite(ltSt) && ltSt > 0) stopArr[n - 1] = ltSt;
      }
      if (stopArr[n - 1] === null && btRes.latest && typeof btRes.latest === "object") {
        const ltSt2 = Number(btRes.latest.stop_price);
        if (Number.isFinite(ltSt2) && ltSt2 > 0) stopArr[n - 1] = ltSt2;
      }
    }
    return { inPos, stopArr };
  }

  function runU1PortfolioReplay(universeItems, opts = {}) {
    const cfg = Object.assign({}, V25_U1_DEFAULTS);
    if (opts && typeof opts === "object") {
      if (opts.profile && Object.prototype.hasOwnProperty.call(V25_U1_PROFILES, opts.profile)) {
        Object.assign(cfg, V25_U1_PROFILES[opts.profile]);
      }
      Object.assign(cfg, opts);
    }
    const repProfile = String(cfg.profile || "elite_4s");
    const repUseV3b = !!cfg.use_v3b;
    const _rawAllocMode = String(cfg.alloc_mode || "").trim().toLowerCase();
    const repAllocMode = (_rawAllocMode === "cash_sweep" || _rawAllocMode === "barbell_75_25") ? _rawAllocMode : null;
    const repEqScale = repAllocMode === "barbell_75_25" ? 0.75 : 1.0;
    const repPermBondPct = repAllocMode === "barbell_75_25" ? 0.125 : 0.0;
    const repPermGoldPct = repAllocMode === "barbell_75_25" ? 0.125 : 0.0;
    let repDefPnl = 0.0;
    const repEtfCostBps = Math.max(0.0, Math.min(50.0, Number(cfg.etf_cost_bps != null ? cfg.etf_cost_bps : 2.0) || 0.0));
    const repEtfFeeRate = repEtfCostBps / 10000.0;
    let repPrevBondMv = 0.0;
    let repPrevGoldMv = 0.0;
    let repDefCostTotal = 0.0;
    let repDefRealDays = 0;
    let repDefProxyDays = 0;
    const repBondRetMap = new Map();
    const repGoldRetMap = new Map();
    for (const [srcK, dstM] of [["bond_bars", repBondRetMap], ["gold_bars", repGoldRetMap]]) {
      const sb = Array.isArray(cfg[srcK]) ? cfg[srcK] : [];
      for (let bi = 1; bi < sb.length; bi++) {
        const pcB = Number((sb[bi - 1] && sb[bi - 1].close) || 0);
        const ccB = Number((sb[bi] && sb[bi].close) || 0);
        const dtB = String((sb[bi] && sb[bi].date) || "").slice(0, 10);
        if (pcB > 0 && ccB > 0 && dtB) dstM.set(dtB, (ccB / pcB) - 1.0);
      }
    }
    const _rawIc = (cfg.initial_capital !== undefined && cfg.initial_capital !== null)
      ? cfg.initial_capital
      : ((cfg.total_capital !== undefined && cfg.total_capital !== null) ? cfg.total_capital : 200000);
    const initCap = Math.max(10000, Number.isFinite(Number(_rawIc)) ? Number(_rawIc) : 200000);
    const maxSlots = Math.max(1, Math.min(30, Math.round(Number(cfg.max_slots || V25_U1_DEFAULTS.max_slots))));
    const startDate = String(cfg.start_date || "").trim().slice(0, 10);
    const _hasCostBps = Boolean(opts && opts.cost_bps !== undefined && opts.cost_bps !== null);
    const costBps = _hasCostBps ? Math.max(0, Math.min(200, Number(opts.cost_bps))) : null;
    const { rates: repFxRates, explicit: repFxExplicit } = u1ResolveFxRates(cfg.fx_rates || (opts && opts.fx_rates));
    const repSeenCcys = new Set();
    const enableStopRefExit = Boolean(cfg.enable_stop_ref_exit);
    const _repFeeParams = costBps !== null ? { cost_bps: costBps } : null;
    const _repCustomBuyFee = Boolean(opts && opts.buy_fee !== undefined && opts.buy_fee !== null);
    const _repCustomSellStock = Boolean(opts && opts.sell_fee_stock !== undefined && opts.sell_fee_stock !== null);
    const _repCustomSellEtf = Boolean(opts && opts.sell_fee_etf !== undefined && opts.sell_fee_etf !== null);
    const _repFeeFor = (atV, sideV, cdV, nmV) => {
      if (sideV === "buy" && _repCustomBuyFee) return Number(opts.buy_fee);
      const atL = String(atV || "").toLowerCase();
      if (sideV === "sell") {
        if ((atL === "etf" || atL === "fund") && _repCustomSellEtf) return Number(opts.sell_fee_etf);
        if (atL !== "etf" && atL !== "fund" && _repCustomSellStock) return Number(opts.sell_fee_stock);
      }
      return v14CostRates(atV, _repFeeParams, sideV, cdV, nmV);
    };
    const hs300Bars = Array.isArray(cfg.hs300_bars) ? cfg.hs300_bars : [];
    const cybzBars = Array.isArray(cfg.cybz_bars) ? cfg.cybz_bars : [];
    const shouldCancel = typeof cfg.shouldCancel === "function" ? cfg.shouldCancel : null;

    const rawLedger = (cfg.raw_ledger && typeof cfg.raw_ledger === "object") ? cfg.raw_ledger : null;
    const sizingMode = String(cfg.sizing_mode || "dynamic").trim().toLowerCase();
    const _rawLookup = (code, dt) => {
      if (!rawLedger) return null;
      const m = rawLedger instanceof Map ? rawLedger.get(code) : rawLedger[code];
      if (!m) return null;
      return (m instanceof Map ? m.get(dt) : m[dt]) || null;
    };
    const repActions = [];
    const repRejected = [];
    const repLedger = [];
    const precomp = [];
    const allDatesSet = new Set();
    for (const item of (universeItems || [])) {
      if (shouldCancel && shouldCancel()) return { ok: false, cancelled: true, error: "已停止历史推演" };
      const code = String(item.code || item.symbol || "").trim();
      const rawBars = Array.isArray(item.bars) ? item.bars : [];
      if (!code || rawBars.length < 65) continue;
      const name = String(item.name || code);
      const secid = String(item.secid || (((/^(?:6|5|900|930)/.test(code) && !code.startsWith("920")) ? "1." : "0.") + code));
      const assetType = String(item.assetType || item.asset_type || "stock").toLowerCase();
      let workBars = (hs300Bars.length || cybzBars.length)
        ? attachL1MarketFlags(rawBars, hs300Bars, cybzBars)
        : rawBars.map((b) => Object.assign({}, b));
      const indObj = computeIndicators(workBars, normalizeParams({}), code);
      const _btP = normalizeParams(costBps !== null ? { cost_bps: costBps } : {});
      const rD = runBacktest(indObj, "d14a", _btP, "all", null, null, { code, name, assetType, closeAtEnd: false });
      const rS = runBacktest(indObj, "s1_vol_tgt", _btP, "all", null, null, { code, name, assetType, closeAtEnd: false });
      const rV = repUseV3b ? runBacktest(indObj, "v3_b", _btP, "all", null, null, { code, name, assetType, closeAtEnd: false }) : null;
      const _extMeta = { code, name, assetType };
      const cD = _v23ExtractDailySigCurve(workBars, rD, "d14a", indObj, _extMeta);
      const cS = _v23ExtractDailySigCurve(workBars, rS, "s1_vol_tgt", indObj, _extMeta);
      const cV = repUseV3b ? _v23ExtractDailySigCurve(workBars, rV, "v3_b", indObj, _extMeta) : null;
      const dateToIdx = new Map();
      for (let i = 0; i < workBars.length; i++) {
        const dt = String(workBars[i].date || "").slice(0, 10);
        if (dt) {
          dateToIdx.set(dt, i);
          allDatesSet.add(dt);
        }
      }
      const industry = String(item.industry || item.sector || "").trim();
      const currency = u1InferCurrency(code, assetType, item.currency);
      const fxRate = repFxRates[currency] || 1.0;
      repSeenCcys.add(currency);
      precomp.push({
        code, secid, name, assetType, industry, currency, fxRate, bars: workBars, dateToIdx,
        sd: cD.inPos, ss: cS.inPos, sv: cV && cV.inPos,
        stD: cD.stopArr, stS: cS.stopArr, stV: cV && cV.stopArr,
      });
    }

    const calDates = hs300Bars.length
      ? Array.from(new Set(hs300Bars.map((b) => String(b.date || "").slice(0, 10)).filter(Boolean))).sort()
      : Array.from(allDatesSet).sort();
    let simDates = startDate
      ? calDates.filter((d) => d >= startDate)
      : (calDates.length > 242 ? calDates.slice(-242) : calDates);
    if (startDate && !simDates.length) {
      return {
        ok: false,
        error: `起始日期 ${startDate} 超出可用行情范围（最新交易日 ${calDates.length ? calDates[calDates.length - 1] : "无"}）`,
        requested_start_date: startDate,
        actual_start_date: null,
        truncated: false,
      };
    }
    if (!simDates.length && calDates.length) simDates = calDates.slice(-1);

    const hs300DateIdx = new Map();
    hs300Bars.forEach((b, i) => { const dt = String(b.date || "").slice(0, 10); if (dt) hs300DateIdx.set(dt, i); });
    const cybzDateIdx = new Map();
    cybzBars.forEach((b, i) => { const dt = String(b.date || "").slice(0, 10); if (dt) cybzDateIdx.set(dt, i); });

    let cash = initCap;
    const holdings = new Map();
    const trades = [];
    const equityCurve = [];
    const benchmarkCurve = [];
    const eqHist = [];
    let lastU1Res = null;
    let benchNav = 1.0;
    let prevBenchPx = new Map();
    let pendingSells = [];
    let pendingBuys = [];
    const precompByCode = new Map(precomp.map((st) => [st.code, st]));

    const _u1DayExecState = (stObj, dtStr) => {
      if (!stObj) return { bar: null, susp: true, lu: false, ld: false };
      const idx = stObj.dateToIdx.get(dtStr);
      if (idx === undefined) return { bar: null, susp: true, lu: false, ld: false };
      const rawDay = _rawLookup(stObj.code, dtStr);
      const bar = rawDay || stObj.bars[idx];
      const oPx = Number(bar.open || 0);
      if (!(oPx > 0) || !Number.isFinite(oPx) || bar.suspended_at_open === true) return { bar, susp: true, lu: false, ld: false };
      const prevC = (rawDay && rawDay.ref !== undefined && rawDay.ref !== null) ? (Math.round((Number(rawDay.ref) + 1e-9) * 100) / 100) : (idx > 0 ? Number(stObj.bars[idx - 1].close || 0) : 0);
      const at = stObj.assetType || "stock";
      const lim = v14LimitPct(stObj.code, at, stObj.name, false);
      const mult = (at === "etf" || at === "fund" || at === "bond") ? 1000 : 100;
      let lu = false, ld = false;
      const limTolU = prevC > 0 ? Math.min(1e-4, prevC * 1e-4) : 1e-4;
      if (lim > 0 && prevC > 0) {
        const luPx = Math.floor(prevC * (1 + lim) * mult + 0.5 + 1e-12) / mult;
        const ldPx = Math.floor(prevC * (1 - lim) * mult + 0.5 + 1e-12) / mult;
        lu = oPx >= (luPx > prevC + 1e-9 ? luPx : prevC * (1 + lim)) - limTolU;
        ld = oPx <= (ldPx < prevC - 1e-9 ? ldPx : prevC * (1 - lim)) + limTolU;
      }
      return { bar, susp: false, lu, ld };
    };

    for (const d of simDates) {
      if (shouldCancel && shouldCancel()) return { ok: false, cancelled: true, error: "已停止历史推演" };
      const dayRets = [];
      const curBenchPx = new Map();
      for (const st of precomp) {
        const idx = st.dateToIdx.get(d);
        if (idx !== undefined) {
          const px = Number(st.bars[idx].close || 0);
          if (px > 0) {
            curBenchPx.set(st.code, px);
            const p0 = prevBenchPx.get(st.code);
            if (p0 && p0 > 0) dayRets.push(px / p0 - 1);
          }
        }
      }
      if (dayRets.length) benchNav *= (1 + dayRets.reduce((a, b) => a + b, 0) / dayRets.length);
      for (const [kPx, vPx] of curBenchPx.entries()) prevBenchPx.set(kPx, vPx);

      // T+1 Open Matching of prior T-close pendingSells & pendingBuys
      if (rawLedger) {
        for (const [c0, h0] of holdings) {
          const b0 = precompByCode.get(c0);
          if (!b0 || !b0.dateToIdx.has(d)) continue;
          const row0 = _rawLookup(c0, d);
          if (row0 && (row0.div || Number(row0.ratio || 1) !== 1)) {
            const beforeSh = h0.shares;
            const divV = Number(row0.div || 0);
            const ratV = Number(row0.ratio !== undefined ? row0.ratio : 1);
            const money = Math.round(beforeSh * divV * 100) / 100;
            h0.shares = Math.round(beforeSh * ratV);
            cash = Math.round((cash + money) * 100) / 100;
            h0.avg_cost = (h0.avg_cost - divV) / ratV;
            h0.entry_cost = Math.round((h0.entry_cost - money) * 100) / 100;
            repActions.push({ date: d, code: c0, before: beforeSh, after: h0.shares, money });
          }
        }
      }
      const nextDeferredSells = [];
      for (const sOrd of pendingSells) {
        const sCode = String(sOrd.code || "");
        const h = holdings.get(sCode);
        if (!h) continue;
        if (h.entry_date >= d && !v14IsT0Asset(sCode, h.asset_type || "stock")) {
          nextDeferredSells.push(sOrd);
          continue;
        }
        const stExec = _u1DayExecState(precompByCode.get(sCode), d);
        if (stExec.susp || stExec.ld || !stExec.bar) {
          repRejected.push([d, sCode, "defer_sell"]);
          nextDeferredSells.push(sOrd);
          continue;
        }
        const px = Number(stExec.bar.open || 0);
        if (!(px > 0)) {
          nextDeferredSells.push(sOrd);
          continue;
        }
        const sellFeeRate = _repFeeFor(h.asset_type || "stock", "sell", sCode, h.name || "");
        const sFx = h.fx_rate || 1.0;
        const gross = Math.round(h.shares * px * sFx * 100) / 100;
        const fee = Math.round(gross * sellFeeRate * 100) / 100;
        const proceeds = Math.round((gross - fee) * 100) / 100;
        const pnl = Math.round((proceeds - h.entry_cost) * 100) / 100;
        const retPct = h.entry_cost > 0 ? Math.round(((proceeds / h.entry_cost) - 1) * 10000) / 100 : 0;
        cash = Math.round((cash + proceeds) * 100) / 100;
        trades.push({
          side: "SELL", date: d, time: `${d} 09:30:00`,
          code: sCode, secid: h.secid, name: h.name,
          shares: h.shares, price: Math.round(px * 1000) / 1000, fee,
          pnl, return_pct: retPct,
          strategy_name: h.strategy_name || "组合引擎",
          reason: String(sOrd.reason || "三策略全部离场"),
        });
        holdings.delete(sCode);
      }

      for (const bOrd of pendingBuys) {
        if (holdings.size >= maxSlots) break;
        const bCode = String(bOrd.code || "");
        if (!bCode || holdings.has(bCode)) continue;
        const stExec = _u1DayExecState(precompByCode.get(bCode), d);
        if (stExec.susp || stExec.lu || !stExec.bar) { repRejected.push([d, bCode, "skip_buy"]); continue; }
        const px = Number(stExec.bar.open || 0);
        if (!(px > 0)) continue;
        const bStObj = precompByCode.get(bCode);
        const bAt = (bStObj && bStObj.assetType) || "stock";
        const bCcy = (bStObj && bStObj.currency) || u1InferCurrency(bCode, bAt);
        const bFx = (bStObj && bStObj.fxRate) || (repFxRates[bCcy] || 1.0);
        const bName = String(bOrd.name || (bStObj && bStObj.name) || bCode);
        const bBuyFeeRate = _repFeeFor(bAt, "buy", bCode, bName);
        const { lotSize: lot, minShares: minSh } = v14LotRules(bCode, bAt, false);
        const rawTsh = Number(bOrd.shares || 0) * (rawLedger ? Number(stExec.bar.ratio !== undefined ? stExec.bar.ratio : 1) : 1);
        const targetShares = lot < 1 ? (Math.round(rawTsh * 1e4) / 1e4) : Math.round(rawTsh);
        const maxAfford = Math.floor((cash / (px * bFx * (1 + bBuyFeeRate) * lot)) + 1e-9) * lot;
        let sh = Math.floor((Math.min(targetShares, maxAfford) / lot) + 1e-9) * lot;
        if (lot < 1) sh = Math.round(sh * 1e4) / 1e4;
        if (sh < minSh) continue;
        let gross = Math.round(sh * px * bFx * 100) / 100;
        let fee = Math.round(gross * bBuyFeeRate * 100) / 100;
        let cost = Math.round((gross + fee) * 100) / 100;
        while (sh >= minSh && cost > cash + 1e-6) {
          sh = lot < 1 ? Math.round((sh - lot) * 1e4) / 1e4 : (sh - lot);
          gross = Math.round(sh * px * bFx * 100) / 100;
          fee = Math.round(gross * bBuyFeeRate * 100) / 100;
          cost = Math.round((gross + fee) * 100) / 100;
        }
        if (sh < minSh) continue;
        cash = Math.round(Math.max(0, cash - cost) * 100) / 100;
        const sf = bOrd.sig_flags || {};
        const sNames = [];
        if (sf.d15) sNames.push("磐石稳趋");
        if (sf.s1) sNames.push("双核驭波");
        if (sf.v3b) sNames.push("长风捕龙");
        const stratLbl = sNames.length ? sNames.join("+") : "组合引擎";
        const bSecid = String(bOrd.secid || (((/^(?:6|5|900|930)/.test(bCode) && !bCode.startsWith("920")) ? "1." : "0.") + bCode));
        holdings.set(bCode, {
          code: bCode, secid: bSecid, name: String(bOrd.name || bCode),
          asset_type: bAt, currency: bCcy, fx_rate: bFx, shares: sh, avg_cost: Math.round(px * 10000) / 10000,
          entry_date: d, entry_cost: cost, strategy_name: stratLbl,
          stop_ref: bOrd.stop_ref ? Number(bOrd.stop_ref) : null,
          last_price: Math.round(px * 10000) / 10000,
        });
        trades.push({
          side: "BUY", date: d, time: `${d} 09:30:00`,
          code: bCode, secid: bSecid, name: String(bOrd.name || bCode),
          shares: sh, price: Math.round(px * 1000) / 1000, fee,
          pnl: null, return_pct: null,
          strategy_name: stratLbl, score: bOrd.barbell_score != null ? Math.round((Math.abs(Number(bOrd.barbell_score)) <= 1.5 ? Number(bOrd.barbell_score) * 100 : Number(bOrd.barbell_score)) * 10) / 10 : null,
          reason: `次日开盘买入（${stratLbl}，综合分 ${bOrd.barbell_score != null ? (Math.round((Math.abs(Number(bOrd.barbell_score)) <= 1.5 ? Number(bOrd.barbell_score) * 100 : Number(bOrd.barbell_score)) * 10) / 10).toFixed(1) : "--"}）`,
        });
      }
      pendingSells = [];
      pendingBuys = [];

      const dayItems = [];
      const priceByCode = new Map();
      for (const st of precomp) {
        const idx = st.dateToIdx.get(d);
        if (idx === undefined || idx < 60) continue;
        const bSlice = st.bars.slice(Math.max(0, idx - 255), idx + 1);
        const rawCRow = _rawLookup(st.code, d);
        const cPx = (rawCRow && rawCRow.close !== undefined && rawCRow.close !== null) ? Number(rawCRow.close) : Number(bSlice[bSlice.length - 1].close || 0);
        if (cPx <= 0) continue;
        priceByCode.set(st.code, cPx);
        const sD = st.sd[idx], sS = st.ss[idx], sV = repUseV3b ? st.sv[idx] : 0;
        const prevCnt = idx >= 1 ? (st.sd[idx - 1] + st.ss[idx - 1] + (repUseV3b ? st.sv[idx - 1] : 0)) : 0;
        const stCands = [sD ? st.stD[idx] : null, sS ? st.stS[idx] : null, (repUseV3b && sV) ? st.stV[idx] : null].filter((x) => x !== null && x > 0);
        const stopRef = stCands.length ? ((rawCRow && Number(rawCRow.factor || 0) > 0) ? (Math.max(...stCands) / Number(rawCRow.factor)) : Math.max(...stCands)) : null;
        dayItems.push({
          code: st.code, secid: st.secid, name: st.name, asset_type: st.assetType, industry: st.industry || "",
          currency: st.currency,
          bars: bSlice, sig_d15: sD, sig_s1: sS, sig_v3b: sV,
          prev_sig_cnt: prevCnt, stop_ref: stopRef,
        });
      }
      if (!dayItems.length) {
        pendingSells = nextDeferredSells.slice();
        continue;
      }

      let heldMv = 0;
      const curHMap = {};
      for (const [cCode, h] of holdings.entries()) {
        const px = priceByCode.get(cCode) || h.last_price;
        h.last_price = px;
        heldMv += h.shares * px * (h.fx_rate || 1.0);
        curHMap[cCode] = { shares: h.shares, cost_price: h.avg_cost, entry_date: h.entry_date, name: h.name, secid: h.secid };
      }
      const totEqPre = cash + heldMv;

      const hIdx = hs300DateIdx.get(d);
      const hSlice = (hIdx !== undefined && hIdx >= 60) ? hs300Bars.slice(Math.max(0, hIdx - 65), hIdx + 1) : null;
      const cIdx = cybzDateIdx.get(d);
      const cSlice = (cIdx !== undefined && cIdx >= 60) ? cybzBars.slice(Math.max(0, cIdx - 65), cIdx + 1) : null;

      const _u1StepOpts = {
        profile: repProfile,
        use_v3b: repUseV3b,
        total_capital: totEqPre * repEqScale,
        current_holdings: curHMap,
        hs300_bars: hSlice,
        cybz_bars: cSlice,
        portfolio_equity_history: eqHist.length >= 21 ? eqHist.slice(-25) : [],
        max_slots: maxSlots,
        leader_weight: cfg.leader_weight !== undefined ? cfg.leader_weight : 0.70,
        lowvol_weight: cfg.lowvol_weight !== undefined ? cfg.lowvol_weight : 0.30,
        raw_ledger: rawLedger,
        sizing_mode: sizingMode,
        max_r10_cap_20cm: cfg.max_r10_cap_20cm !== undefined ? cfg.max_r10_cap_20cm : 0.18,
      };
      if (opts && typeof opts === "object") {
        for (const _fk of [
          "min_bull_score", "max_fake_risk", "min_net_alpha",
          "hard_excl_min_bars", "hard_excl_min_price", "hard_excl_min_ma20_amt", "hard_excl_st",
          "fresh_only", "adaptive_fresh_20cm",
          "corr_cap", "max_per_ind", "cost_bps", "buy_fee", "sell_fee_stock",
          "sell_fee_etf", "min_weight", "max_weight", "target_slot_vol",
          "breadth_lo", "breadth_hi", "port_vol_target", "vol_floor_mult",
          "deadband", "trim_tol", "min_trade_yuan", "max_r10_cap",
          "net_alpha_fake_weight", "fx_rates",
        ]) {
          if (opts[_fk] !== undefined && opts[_fk] !== null) _u1StepOpts[_fk] = opts[_fk];
        }
        if (opts.min_ma20_amt !== undefined && opts.min_ma20_amt !== null && _u1StepOpts.hard_excl_min_ma20_amt === undefined) {
          _u1StepOpts.hard_excl_min_ma20_amt = opts.min_ma20_amt;
        }
        if (opts.strict_fresh_only !== undefined && opts.strict_fresh_only !== null && _u1StepOpts.fresh_only === undefined) {
          _u1StepOpts.fresh_only = opts.strict_fresh_only;
        }
      }
      const u1Res = computeDynamicPortfolioU1V25(dayItems, _u1StepOpts);
      lastU1Res = u1Res;

      const _to = (u1Res && u1Res.today_orders) || {};
      for (const hd of (_to.holds || [])) {
        const hc = String(hd.code || "");
        if (holdings.has(hc) && hd.stop_ref) holdings.get(hc).stop_ref = Number(hd.stop_ref);
      }
      const seenSc = new Set();
      for (const ds of nextDeferredSells) {
        const dsc = String(ds.code || "");
        if (holdings.has(dsc) && !seenSc.has(dsc)) {
          pendingSells.push(ds);
          seenSc.add(dsc);
        }
      }
      for (const ns of (_to.sells || [])) {
        const nsc = String(ns.code || "");
        if (holdings.has(nsc) && !seenSc.has(nsc)) {
          pendingSells.push(ns);
          seenSc.add(nsc);
        }
      }
      if (enableStopRefExit) {
        for (const [hcSr, hSr] of holdings.entries()) {
          if (seenSc.has(hcSr)) continue;
          const srPx = hSr.stop_ref;
          const curCSr = priceByCode.get(hcSr);
          if (srPx !== null && srPx !== undefined && Number(srPx) > 0 && curCSr !== undefined && curCSr > 0 && curCSr < Number(srPx)) {
            pendingSells.push({
              code: hcSr,
              name: hSr.name || hcSr,
              action: "SELL",
              sell_type: "STOP_REF_EXIT",
              shares: hSr.shares,
              reason: `收盘价(${curCSr.toFixed(4)})跌破防守参考位 stop_ref(${Number(srPx).toFixed(4)})，触发可选止损离场`,
            });
            seenSc.add(hcSr);
          }
        }
      }
      pendingBuys = Array.isArray(_to.buys) ? _to.buys.slice() : [];

      let heldMvEod = 0;
      for (const [cCode, h] of holdings.entries()) heldMvEod += h.shares * (priceByCode.get(cCode) || h.last_price) * (h.fx_rate || 1.0);
      if (repAllocMode !== null) {
        const totBeforeDef = cash + heldMvEod;
        if (totBeforeDef > 0) {
          const offCapD = totBeforeDef * repEqScale;
          const offIdleD = Math.max(0, offCapD - heldMvEod);
          const rawSwD = Math.max(0, offIdleD - totBeforeDef * 0.03);
          const swBondD = rawSwD >= (totBeforeDef * 0.05) ? rawSwD : 0.0;
          const bondMvD = Math.min(cash, totBeforeDef * repPermBondPct + swBondD);
          const goldMvD = Math.min(Math.max(0, cash - bondMvD), totBeforeDef * repPermGoldPct);
          // v31.8.0 P0-9: Settle today defensive return on BEGINNING-of-day holdings (zero lookahead), then rebalance at close
          const _bHasReal = repBondRetMap.has(d);
          const _gHasReal = repGoldRetMap.has(d);
          const bRetD = _bHasReal ? repBondRetMap.get(d) : (0.032 / 242.0);
          const gRetD = _gHasReal ? repGoldRetMap.get(d) : (0.080 / 242.0);
          if (repPrevBondMv > 0 || repPrevGoldMv > 0) {
            const _usedProxy = (repPrevBondMv > 0 && !_bHasReal) || (repPrevGoldMv > 0 && !_gHasReal);
            if (_usedProxy) repDefProxyDays += 1;
            else repDefRealDays += 1;
          }
          const bodDefGain = repPrevBondMv * bRetD + repPrevGoldMv * gRetD;
          const eodPrevB = repPrevBondMv * (1.0 + bRetD);
          const eodPrevG = repPrevGoldMv * (1.0 + gRetD);
          const defTurnoverD = Math.abs(bondMvD - eodPrevB) + Math.abs(goldMvD - eodPrevG);
          const defCostD = defTurnoverD * repEtfFeeRate;
          const dayDefGain = bodDefGain - defCostD;
          repPrevBondMv = bondMvD;
          repPrevGoldMv = goldMvD;
          repDefCostTotal = Math.round((repDefCostTotal + defCostD) * 100) / 100;
          cash = Math.round(Math.max(0, cash + dayDefGain) * 100) / 100;
          repDefPnl = Math.round((repDefPnl + dayDefGain) * 100) / 100;
        }
      }
      const totEq = Math.round((cash + heldMvEod) * 100) / 100;
      repLedger.push([d, cash, heldMvEod]);
      eqHist.push(totEq);
      const nav = initCap > 0 ? Math.round((totEq / initCap) * 10000) / 10000 : 1.0;
      const expPct = totEq > 0 ? Math.round((heldMvEod / totEq) * 1000) / 10 : 0;
      equityCurve.push({
        date: d, equity: totEq, nav,
        return_pct: Math.round((nav - 1) * 10000) / 100,
        exposure_pct: expPct, holdings_count: holdings.size,
      });
      benchmarkCurve.push({
        date: d, nav: Math.round(benchNav * 10000) / 10000,
        return_pct: Math.round((benchNav - 1) * 10000) / 100,
      });
    }

    const finalEq = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : initCap;
    const totalRetPct = initCap > 0 ? Math.round(((finalEq / initCap) - 1) * 10000) / 100 : 0;
    let peak = initCap, maxDd = 0;
    for (const pt of equityCurve) {
      if (pt.equity > peak) peak = pt.equity;
      const dd = peak > 0 ? ((pt.equity / peak) - 1) * 100 : 0;
      if (dd < maxDd) maxDd = dd;
    }
    const closed = trades.filter((t) => t.side === "SELL" && t.return_pct !== null);
    const wins = closed.filter((t) => t.return_pct > 0).map((t) => t.return_pct);
    const losses = closed.filter((t) => t.return_pct <= 0).map((t) => t.return_pct);
    const winRate = closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : 0;
    const avgWin = wins.length ? Math.round((wins.reduce((a, b) => a + b, 0) / wins.length) * 100) / 100 : 0;
    const avgLoss = losses.length ? Math.round((losses.reduce((a, b) => a + b, 0) / losses.length) * 100) / 100 : 0;
    const payoff = (wins.length && losses.length && Math.abs(avgLoss) > 1e-6) ? Math.round((avgWin / Math.abs(avgLoss)) * 100) / 100 : 0;
    const sumWin = closed.filter((t) => (t.pnl || 0) > 0).reduce((a, t) => a + t.pnl, 0);
    const sumLoss = Math.abs(closed.filter((t) => (t.pnl || 0) <= 0).reduce((a, t) => a + t.pnl, 0));
    const pf = sumLoss > 1e-6 ? Math.round((sumWin / sumLoss) * 100) / 100 : (sumWin > 0 ? 9.99 : 0);
    // v31.8.0 P0-9: Guard near-zero volatility / pure-proxy Sharpe so constant proxy yields null ("不可估计")
    let sharpe = null;
    if (equityCurve.length >= 5 && (trades.length > 0 || repDefRealDays >= 4)) {
      const dRets = [];
      for (let i = 1; i < equityCurve.length; i += 1) {
        if (equityCurve[i - 1].equity > 0) dRets.push(equityCurve[i].equity / equityCurve[i - 1].equity - 1);
      }
      if (dRets.length >= 4) {
        const mu = dRets.reduce((a, b) => a + b, 0) / dRets.length;
        const vr = dRets.reduce((a, r) => a + (r - mu) * (r - mu), 0) / dRets.length;
        const sdR = Math.sqrt(vr);
        if (sdR >= 1e-4) sharpe = Math.round(Math.max(-10, Math.min(10, (mu / sdR) * Math.sqrt(242))) * 100) / 100;
      }
    }
    let maxConsecLoss = 0, curCl = 0;
    for (const t of closed) {
      if (t.return_pct <= 0) { curCl++; if (curCl > maxConsecLoss) maxConsecLoss = curCl; } else { curCl = 0; }
    }

    const heldList = Array.from(holdings.keys()).sort().map((cCode) => {
      const h = holdings.get(cCode);
      const mv = Math.round(h.shares * h.last_price * (h.fx_rate || 1.0) * 100) / 100;
      const upnl = Math.round((mv - h.entry_cost) * 100) / 100;
      const upct = h.entry_cost > 0 ? Math.round(((mv / h.entry_cost) - 1) * 10000) / 100 : 0;
      return {
        code: h.code, secid: h.secid, name: h.name,
        shares: h.shares, avg_cost: h.avg_cost, last_price: h.last_price,
        market_value: mv, entry_date: h.entry_date, entry_cost: h.entry_cost,
        unrealized_pnl: upnl, unrealized_pct: upct,
        strategy_name: h.strategy_name || "组合引擎",
        stop_ref: h.stop_ref,
        weight_pct: finalEq > 0 ? Math.round((mv / finalEq) * 1000) / 10 : 0,
      };
    });
    const heldMvFinal = Math.round(heldList.reduce((a, x) => a + x.market_value, 0) * 100) / 100;
    return {
      ok: true,
      engine: "u1_portfolio_v23",
      alloc_mode: repAllocMode || "legacy",
      defensive_pnl: repDefPnl,
      defensive_cost_bps: repEtfCostBps,
      defensive_cost_total: repDefCostTotal,
      defensive_return_source: !repAllocMode ? "none" : ((repDefRealDays > 0 && repDefProxyDays === 0) ? "real_etf_bars" : ((repDefRealDays > 0 && repDefProxyDays > 0) ? "mixed_real_and_proxy" : "proxy_3.2pct_bond_8.0pct_gold")),
      defensive_real_days: repDefRealDays,
      defensive_proxy_days: repDefProxyDays,
      start_date: simDates.length ? simDates[0] : startDate,
      end_date: simDates.length ? simDates[simDates.length - 1] : "",
      trading_days: equityCurve.length,
      universe_count: precomp.length,
      initial_capital: Math.round(initCap * 100) / 100,
      cash: Math.round(cash * 100) / 100,
      holdings_mv: heldMvFinal,
      total_equity: finalEq,
      total_return_pct: totalRetPct,
      exposure_pct: finalEq > 0 ? Math.round((heldMvFinal / finalEq) * 1000) / 10 : 0,
      max_slots: maxSlots,
      macro: (lastU1Res && lastU1Res.macro_dashboard) || {},
      holdings: heldList,
      trades,
      equity_curve: equityCurve,
      benchmark_curve: benchmarkCurve,
      perf: {
        realized_trades: closed.length,
        win_rate_pct: winRate,
        max_drawdown_pct: Math.round(maxDd * 100) / 100,
        sharpe_ratio: sharpe,
        avg_win_pct: avgWin,
        avg_loss_pct: avgLoss,
        payoff_ratio: payoff,
        profit_factor: pf,
        max_consecutive_losses: maxConsecLoss,
      },
      warnings: (!repFxExplicit && (repSeenCcys.size > 1 || (repSeenCcys.size === 1 && !repSeenCcys.has("CNY"))))
        ? [`检测到跨币种标的池(${Array.from(repSeenCcys).sort().join(",")})且未显式传入 fx_rates，已按默认参考汇率(USD=${repFxRates.USD}, HKD=${repFxRates.HKD})折算至人民币估值与配仓。`]
        : [],
      actions: repActions,
      rejected: repRejected,
      ledger: repLedger,
      risk_audit: {
        raw_ledger_active: Boolean(rawLedger),
        sizing_mode: sizingMode,
        max_consecutive_losses: maxConsecLoss,
        open_limit_skips: repRejected.filter((r) => r[2] === "skip_buy").length,
        open_limit_defers: repRejected.filter((r) => r[2] === "defer_sell").length,
        corporate_actions_count: repActions.length,
        total_dividends: Math.round(repActions.reduce((a, x) => a + Number(x.money || 0), 0) * 100) / 100,
      },
      last_u1: lastU1Res,
    };
  }

  const HaoziQuant = {
    V25_U1_PROFILES,
    V25_U1_DEFAULTS,
    u1CalendarAudit, computeDynamicPortfolioU1V25,
    v26FastD14aS1Signals,
    V24_U1_DEFAULTS,
    computeDynamicPortfolioU1V24,
    V23_U1_DEFAULTS,
    computeDynamicPortfolioU1V23,
    runU1PortfolioReplay,
    computeRangeStats,
    MODE_LABELS,
    RANGE_DAYS,
    HK_LOT_SIZE_MAP,
    WF_TIE_PRIORITY,
    getHkLotSize,
    normDateStr,
    RANGE_LABELS,
    DEFAULT_PARAMS,
    smoothRegimeHysteresis,
    computeStockWeather,
    PARAM_BOUNDS,
    sliceRangeIndices,
    normalizeMode,
    normalizeParams,
    normalizeRadarStMult,
    is20cmCode,
    sanitizeSplitAnomalies,
    computeL1MarketRegime,
    attachL1MarketFlags,
    scoreL2CrossSection,
    generateL2RotationPlan,
    sanitizeBars,
    computeIndicators,
    clearIndicatorCache,
    runBacktest,
    analyzeFull,
    V14_SMART_STATES,
    V14_CORE_ETF_LIST,
    buildSmartSignalV14,
    buildRebalanceOrders,
    computeEtfRotationE2A,
    computeStockRotationF1,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HaoziQuant;
  } else {
    root.HaoziQuant = HaoziQuant;
  }
})(typeof window !== "undefined" ? window : globalThis);