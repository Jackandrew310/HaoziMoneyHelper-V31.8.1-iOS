/*
 * @MODULE: ios_astock_intel.js (浩子搞钱助手 a-stock-data CYQ 筹码分布与盘后复盘简报移动端 0-Diff 引擎)
 * @DO_NOT_DELETE: 与 Windows 端 core_astock_intel.py 严格数值对齐（computeCyqDistribution + buildDailyBriefMarkdown）。
 */
(function (root) {
  "use strict";

  function roundN(v, digits) {
    const p = Math.pow(10, digits);
    return Math.round((v + Number.EPSILON) * p) / p;
  }

  function computeCyqDistribution(bars, bins, lookback, decayFactor) {
    const nb = Math.max(40, Math.min(200, Math.round(bins == null ? 120 : Number(bins))));
    const lb = lookback == null ? 150 : Math.round(Number(lookback));
    const df = decayFactor == null ? 1.0 : Number(decayFactor);

    const src = Array.isArray(bars) ? bars.slice(-lb) : [];
    const valid = [];
    const rawRows = [];
    let maxRawTurn = 0;
    for (let i = 0; i < src.length; i++) {
      const b = src[i];
      if (!b || typeof b !== "object") continue;
      let hi = Number(b.high);
      let lo = Number(b.low);
      const cl = Number(b.close);
      if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(cl) || cl <= 0) continue;
      if (hi < lo) {
        const tmp = hi;
        hi = lo;
        lo = tmp;
      }
      const turnRaw = b.turnover != null ? b.turnover : (b.turnover_rate != null ? b.turnover_rate : b.hsl);
      let turn = turnRaw != null && String(turnRaw).trim() !== "" ? Number(turnRaw) : 3.0;
      if (!Number.isFinite(turn) || turn <= 0) turn = 3.0;
      if (turn > maxRawTurn) maxRawTurn = turn;
      rawRows.push([hi, lo, cl, turn]);
    }
    const seriesIsPct = rawRows.length > 0 ? (maxRawTurn > 0.10) : true;
    for (let i = 0; i < rawRows.length; i++) {
      const [hi, lo, cl, turn] = rawRows[i];
      let tr = seriesIsPct ? turn / 100.0 : turn;
      tr = Math.max(0.0005, Math.min(0.95, tr * df));
      valid.push([hi, lo, cl, tr]);
    }

    if (valid.length < 5) {
      return { ok: false, error: "历史K线不足，暂无法计算筹码分布" };
    }

    let pMin = Infinity;
    let pMax = -Infinity;
    for (let i = 0; i < valid.length; i++) {
      if (valid[i][1] < pMin) pMin = valid[i][1];
      if (valid[i][0] > pMax) pMax = valid[i][0];
    }
    if (pMax - pMin <= 1e-6) {
      pMin *= 0.98;
      pMax *= 1.02;
    }

    const step = (pMax - pMin) / (nb - 1);
    const prices = new Array(nb);
    for (let i = 0; i < nb; i++) prices[i] = pMin + i * step;
    const dist = new Array(nb).fill(0.0);

    for (let k = 0; k < valid.length; k++) {
      const [hi, lo, cl, tr] = valid[k];
      const keep = 1.0 - tr;
      for (let i = 0; i < nb; i++) dist[i] *= keep;

      if (hi - lo <= 1e-6) {
        const idx = Math.max(0, Math.min(nb - 1, Math.round((cl - pMin) / step)));
        dist[idx] += tr;
      } else {
        const avgPx = Math.max(lo, Math.min(hi, (hi + lo + 2.0 * cl) / 4.0));
        const weights = new Array(nb).fill(0.0);
        let wSum = 0.0;
        const iLo = Math.max(0, Math.floor((lo - pMin) / step));
        const iHi = Math.min(nb - 1, Math.ceil((hi - pMin) / step));
        for (let i = iLo; i <= iHi; i++) {
          const px = prices[i];
          if (px < lo || px > hi) continue;
          let w =
            px <= avgPx
              ? (px - lo) / Math.max(1e-6, avgPx - lo)
              : (hi - px) / Math.max(1e-6, hi - avgPx);
          w = Math.max(0.05, w);
          weights[i] = w;
          wSum += w;
        }
        if (wSum > 1e-12) {
          const scale = tr / wSum;
          for (let i = iLo; i <= iHi; i++) dist[i] += weights[i] * scale;
        } else {
          const idx = Math.max(0, Math.min(nb - 1, Math.round((cl - pMin) / step)));
          dist[idx] += tr;
        }
      }
    }

    let total = 0.0;
    for (let i = 0; i < nb; i++) total += dist[i];
    if (total <= 1e-12) return { ok: false, error: "筹码分布权重为空" };

    const norm = dist.map((v) => v / total);
    const lastClose = valid[valid.length - 1][2];

    let profitMass = 0.0;
    let avgCost = 0.0;
    let peakIdx = 0;
    for (let i = 0; i < nb; i++) {
      if (prices[i] <= lastClose) profitMass += norm[i];
      avgCost += prices[i] * norm[i];
      if (norm[i] > norm[peakIdx]) peakIdx = i;
    }
    const peakPrice = prices[peakIdx];

    function quantilePrice(q) {
      let acc = 0.0;
      for (let i = 0; i < nb; i++) {
        acc += norm[i];
        if (acc >= q) return prices[i];
      }
      return prices[nb - 1];
    }

    const c90Lo = quantilePrice(0.05);
    const c90Hi = quantilePrice(0.95);
    const c70Lo = quantilePrice(0.15);
    const c70Hi = quantilePrice(0.85);
    const conc90 = ((c90Hi - c90Lo) / Math.max(1e-6, c90Hi + c90Lo)) * 100.0;
    const conc70 = ((c70Hi - c70Lo) / Math.max(1e-6, c70Hi + c70Lo)) * 100.0;

    const histBins = 16;
    const hist = [];
    const chunk = nb / histBins;
    for (let bi = 0; bi < histBins; bi++) {
      const si = Math.round(bi * chunk);
      const ei = Math.min(nb, Math.max(si + 1, Math.round((bi + 1) * chunk)));
      let mass = 0.0;
      for (let j = si; j < ei; j++) mass += norm[j];
      const midP = 0.5 * (prices[si] + prices[ei - 1]);
      hist.push({ price: roundN(midP, 2), pct: roundN(mass * 100.0, 2) });
    }

    return {
      ok: true,
      last_close: roundN(lastClose, 2),
      profit_ratio_pct: roundN(profitMass * 100.0, 2),
      avg_cost: roundN(avgCost, 2),
      peak_price: roundN(peakPrice, 2),
      dist_to_cost_pct: roundN((lastClose / Math.max(1e-6, avgCost) - 1.0) * 100.0, 2),
      cost_90_low: roundN(c90Lo, 2),
      cost_90_high: roundN(c90Hi, 2),
      conc_90_pct: roundN(conc90, 2),
      cost_70_low: roundN(c70Lo, 2),
      cost_70_high: roundN(c70Hi, 2),
      conc_70_pct: roundN(conc70, 2),
      histogram: hist,
    };
  }

  function buildDailyBriefMarkdown(secid, name, opts) {
    const o = opts || {};
    const title = "盘后决策复盘｜" + (name || secid) + " (" + secid + ")";
    const lines = ["## " + title, ""];

    if (o.v26_decision && o.v26_decision.decision) {
      const dec = o.v26_decision.decision;
      const snap = o.v26_decision.snapshot || {};
      const reasons = (dec.reasons && dec.reasons.length ? dec.reasons.join(", ") : "无限制项");
      const polCn = { OBSERVE: "可观察", REVIEW: "待核实", BLOCK: "已阻断", STALE: "已过期" }[dec.policy] || dec.policy;
      lines.push("- **综合核验结论**：" + polCn + "（第 " + (snap.revision || 1) + " 版｜核验时间 " + (snap.as_of || "--").slice(0, 16).replace("T", " ") + "）");
      lines.push("- **覆盖与限制**：公告 `" + (snap.coverage || "--") + "` / 交易 `" + (snap.tradability || "--") + "` / 原因：" + reasons);
    } else {
      lines.push("- **综合核验结论**：尚未核验，点击上方「发起核验」即可生成。");
    }

    if (o.factor_lab && o.factor_lab.ok) {
      const r = o.factor_lab.ridge || {};
      const ic = o.factor_lab.rolling_ic || {};
      const pa = Number(r.pure_alpha_cum_pct || 0);
      const r2 = Number(r.r2 || 0) * 100;
      const iv = Number(r.idio_vol_ann_pct || 0);
      const ric = Number(ic.best_rank_ic || 0);
      lines.push(
        "- **去风口强弱**：20日独立超额 `" + (pa >= 0 ? "+" : "") + pa.toFixed(2) + "%`｜" +
        "风格 R² `" + r2.toFixed(1) + "%`｜年化特质波动 `" + iv.toFixed(1) + "%`｜" +
        "趋势延续度 `" + (ric >= 0 ? "+" : "") + ric.toFixed(4) + "`（" + (ic.best_horizon || "--") + "日）"
      );
    }

    if (o.cyq && o.cyq.ok) {
      lines.push(
        "- **筹码分布**：获利盘 `" + Number(o.cyq.profit_ratio_pct || 0).toFixed(1) + "%`｜" +
        "平均成本 `" + Number(o.cyq.avg_cost || 0).toFixed(2) + "`｜主筹码峰 `" + Number(o.cyq.peak_price || 0).toFixed(2) + "`｜" +
        "90%集中度 `" + Number(o.cyq.conc_90_pct || 0).toFixed(1) + "%`"
      );
    }

    if (o.fund_flow && o.fund_flow.ok) {
      const mn = Number(o.fund_flow.main_net_wan || 0);
      const mp = Number(o.fund_flow.main_pct || 0);
      const m5 = Number(o.fund_flow.main_5d_wan || 0);
      lines.push(
        "- **主力资金流（" + (o.fund_flow.date || "") + "）**：当日主力净流入 `" + (mn >= 0 ? "+" : "") + mn.toFixed(1) + " 万元`" +
        "（占比 `" + (mp >= 0 ? "+" : "") + mp.toFixed(2) + "%`），近5日累计 `" + (m5 >= 0 ? "+" : "") + m5.toFixed(1) + " 万元`"
      );
    }

    if (o.purify_gate && typeof o.purify_gate === "object") {
      const pgParts = [o.purify_gate.market_weather, o.purify_gate.stock_hint, o.purify_gate.badge].filter(Boolean);
      if (pgParts.length) {
        lines.push("- **大盘天气与风控**：" + pgParts.join(" ｜ "));
      }
    }

    lines.push("");
    lines.push("> 风险声明：本简报仅用于盘后研究与人工复盘，所有结论受规则核验器约束，不构成投资建议，且严禁自动下单（`order_enabled=false`）。");

    return {
      ok: true,
      title: title,
      secid: secid,
      order_enabled: false,
      markdown: lines.join("\n"),
    };
  }

  const api = {
    computeCyqDistribution: computeCyqDistribution,
    buildDailyBriefMarkdown: buildDailyBriefMarkdown,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.HaoziAStockIntel = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
