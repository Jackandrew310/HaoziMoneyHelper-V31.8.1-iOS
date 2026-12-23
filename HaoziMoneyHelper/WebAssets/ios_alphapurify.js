/*
 * @MODULE: ios_alphapurify.js (浩子搞钱助手 AlphaPurify 移动端 0-Diff 因子清洗、因果 IC 与暴露归因引擎)
 * @DO_NOT_DELETE: 与 Windows 端 core_alphapurify.py 严格数值对齐：
 *                 winsorizeMad / winsorizeSigma / standardizeZscore / ridgeNeutralize /
 *                 computeRollingIc / computeExposureMatrix。
 */
(function (root) {
  "use strict";

  function roundN(v, digits) {
    const p = Math.pow(10, digits);
    return Math.round((v + Number.EPSILON) * p) / p;
  }

  function cleanFloats(seq) {
    const out = [];
    if (!Array.isArray(seq)) return out;
    for (let i = 0; i < seq.length; i++) {
      const f = Number(seq[i]);
      if (Number.isFinite(f)) out.push(f);
    }
    return out;
  }

  function median(vals) {
    const s = vals.slice().sort((a, b) => a - b);
    const n = s.length;
    if (n === 0) return 0;
    const mid = Math.floor(n / 2);
    return n % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
  }

  function winsorizeMad(vals, nMad) {
    const k = nMad == null ? 3.0 : Number(nMad);
    const arr = vals.map(Number);
    if (arr.length < 3) return arr;
    const med = median(arr);
    const absDev = arr.map((x) => Math.abs(x - med));
    const mad = median(absDev);
    const scale = 1.4826 * mad;
    if (scale <= 1e-12) return arr;
    const lo = med - k * scale;
    const hi = med + k * scale;
    return arr.map((x) => (x < lo ? lo : x > hi ? hi : x));
  }

  function winsorizeSigma(vals, nSigma) {
    const k = nSigma == null ? 3.0 : Number(nSigma);
    const arr = vals.map(Number);
    const n = arr.length;
    if (n < 3) return arr;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[i];
    const mean = sum / n;
    let vsum = 0;
    for (let i = 0; i < n; i++) vsum += (arr[i] - mean) * (arr[i] - mean);
    const std = Math.sqrt(vsum / n);
    if (std <= 1e-12) return arr;
    const lo = mean - k * std;
    const hi = mean + k * std;
    return arr.map((x) => (x < lo ? lo : x > hi ? hi : x));
  }

  function standardizeZscore(vals) {
    const arr = vals.map(Number);
    const n = arr.length;
    if (n === 0) return [];
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[i];
    const mean = sum / n;
    let vsum = 0;
    for (let i = 0; i < n; i++) vsum += (arr[i] - mean) * (arr[i] - mean);
    const std = Math.sqrt(vsum / n);
    if (std <= 1e-12) return arr.map(() => 0.0);
    return arr.map((x) => (x - mean) / std);
  }

  function ranksAverage(vals) {
    const n = vals.length;
    const indexed = vals.map((v, idx) => [idx, v]).sort((a, b) => a[1] - b[1]);
    const ranks = new Array(n).fill(0.0);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && indexed[j + 1][1] === indexed[i][1]) j++;
      const avgR = 0.5 * (i + j) + 1.0;
      for (let k = i; k <= j; k++) ranks[indexed[k][0]] = avgR;
      i = j + 1;
    }
    return ranks;
  }

  function pearsonCorr(x, y) {
    const n = Math.min(x.length, y.length);
    if (n < 3) return 0.0;
    let sx = 0, sy = 0;
    for (let i = 0; i < n; i++) {
      sx += x[i];
      sy += y[i];
    }
    const mx = sx / n;
    const my = sy / n;
    let num = 0, dx2 = 0, dy2 = 0;
    for (let i = 0; i < n; i++) {
      const dx = x[i] - mx;
      const dy = y[i] - my;
      num += dx * dy;
      dx2 += dx * dx;
      dy2 += dy * dy;
    }
    const denom = Math.sqrt(dx2 * dy2);
    if (denom <= 1e-12) return 0.0;
    return Math.max(-1.0, Math.min(1.0, num / denom));
  }

  function spearmanCorr(x, y) {
    const n = Math.min(x.length, y.length);
    if (n < 3) return 0.0;
    return pearsonCorr(ranksAverage(x.slice(0, n)), ranksAverage(y.slice(0, n)));
  }

  function solveLinearSystem(a, b) {
    const n = b.length;
    const mat = a.map((row, i) => row.slice().concat([b[i]]));
    for (let col = 0; col < n; col++) {
      let piv = col;
      let best = Math.abs(mat[col][col]);
      for (let r = col + 1; r < n; r++) {
        const v = Math.abs(mat[r][col]);
        if (v > best) {
          best = v;
          piv = r;
        }
      }
      if (best <= 1e-12) return new Array(n).fill(0.0);
      if (piv !== col) {
        const tmp = mat[col];
        mat[col] = mat[piv];
        mat[piv] = tmp;
      }
      const diag = mat[col][col];
      for (let c = col; c <= n; c++) mat[col][c] /= diag;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const fac = mat[r][col];
        if (fac === 0.0) continue;
        for (let c = col; c <= n; c++) mat[r][c] -= fac * mat[col][c];
      }
    }
    return mat.map((row) => row[n]);
  }

  function ridgeNeutralize(stockRets, factorMatrix, lam, useMad) {
    const l = lam == null ? 0.05 : Number(lam);
    const madOn = useMad !== false;
    const yRaw = stockRets.map(Number);
    const n = yRaw.length;
    const k = Array.isArray(factorMatrix) ? factorMatrix.length : 0;
    if (n < 10 || k === 0 || factorMatrix.some((col) => !Array.isArray(col) || col.length < n)) {
      return {
        ok: false,
        alpha_daily: 0.0,
        betas: new Array(k).fill(0.0),
        r2: 0.0,
        residuals: yRaw.slice(),
        pure_alpha_cum_pct: 0.0,
        idio_vol_ann_pct: 0.0,
        info_ratio: 0.0,
      };
    }

    const y = madOn ? winsorizeMad(yRaw, 3.0) : yRaw.slice();
    const cols = factorMatrix.map((col) => {
      const sl = col.slice(0, n).map(Number);
      return madOn ? winsorizeMad(sl, 3.0) : sl;
    });

    const p = k + 1;
    const xtx = Array.from({ length: p }, () => new Array(p).fill(0.0));
    const xty = new Array(p).fill(0.0);
    for (let t = 0; t < n; t++) {
      const row = [1.0];
      for (let j = 0; j < k; j++) row.push(cols[j][t]);
      const yt = y[t];
      for (let i = 0; i < p; i++) {
        xty[i] += row[i] * yt;
        const ri = row[i];
        for (let j = 0; j < p; j++) xtx[i][j] += ri * row[j];
      }
    }
    for (let j = 1; j < p; j++) xtx[j][j] += l;

    const coef = solveLinearSystem(xtx, xty);
    const alphaD = coef[0];
    const betas = coef.slice(1);

    const residuals = [];
    const fittedClean = [];
    for (let t = 0; t < n; t++) {
      let pred = alphaD;
      let betaPart = 0.0;
      for (let j = 0; j < k; j++) {
        pred += betas[j] * cols[j][t];
        betaPart += betas[j] * Number(factorMatrix[j][t]);
      }
      fittedClean.push(pred);
      residuals.push(yRaw[t] - betaPart);
    }

    let ySum = 0;
    for (let t = 0; t < n; t++) ySum += y[t];
    const yMean = ySum / n;
    let ssTot = 0, ssRes = 0;
    for (let t = 0; t < n; t++) {
      ssTot += (y[t] - yMean) * (y[t] - yMean);
      ssRes += (y[t] - fittedClean[t]) * (y[t] - fittedClean[t]);
    }
    const r2 = ssTot > 1e-12 ? Math.max(0.0, Math.min(1.0, 1.0 - ssRes / ssTot)) : 0.0;

    const win = Math.min(20, n);
    const tailRes = residuals.slice(n - win);
    let cum = 1.0;
    for (let i = 0; i < tailRes.length; i++) {
      cum *= 1.0 + Math.max(-0.5, Math.min(0.5, tailRes[i]));
    }
    const pureAlphaPct = (cum - 1.0) * 100.0;

    let mSum = 0;
    for (let i = 0; i < tailRes.length; i++) mSum += tailRes[i];
    const mRes = mSum / tailRes.length;
    let vSum = 0;
    for (let i = 0; i < tailRes.length; i++) vSum += (tailRes[i] - mRes) * (tailRes[i] - mRes);
    const stdD = Math.sqrt(vSum / tailRes.length);
    const idioVolAnn = stdD * Math.sqrt(252.0) * 100.0;
    const ir = stdD > 1e-9 ? (mRes / stdD) * Math.sqrt(252.0) : 0.0;

    return {
      ok: true,
      alpha_daily: roundN(alphaD, 6),
      betas: betas.map((b) => roundN(b, 4)),
      r2: roundN(r2, 4),
      residuals: residuals.map((r) => roundN(r, 6)),
      pure_alpha_cum_pct: roundN(pureAlphaPct, 2),
      idio_vol_ann_pct: roundN(idioVolAnn, 2),
      info_ratio: roundN(ir, 2),
    };
  }

  function computeRollingIc(closes, horizons, lookbackMom) {
    const hs = Array.isArray(horizons) && horizons.length ? horizons : [5, 10, 20];
    const lb = lookbackMom == null ? 10 : Number(lookbackMom);
    const px = cleanFloats(closes);
    const n = px.length;
    const results = [];

    for (let hi = 0; hi < hs.length; hi++) {
      const hInt = Math.round(Number(hs[hi]));
      if (n < lb + hInt + 12) {
        results.push({
          horizon: hInt,
          samples: 0,
          pearson_ic: 0.0,
          rank_ic: 0.0,
          ic_ir: 0.0,
          quality: "insufficient",
        });
        continue;
      }

      const facs = [];
      const fwds = [];
      for (let t = lb; t < n - hInt; t++) {
        const p0 = px[t - lb];
        const pt = px[t];
        const pf = px[t + hInt];
        if (p0 <= 0 || pt <= 0 || pf <= 0) continue;
        facs.push(pt / p0 - 1.0);
        fwds.push(pf / pt - 1.0);
      }

      const m = facs.length;
      if (m < 10) {
        results.push({
          horizon: hInt,
          samples: m,
          pearson_ic: 0.0,
          rank_ic: 0.0,
          ic_ir: 0.0,
          quality: "insufficient",
        });
        continue;
      }

      const facsClean = winsorizeMad(facs, 3.0);
      const fwdsClean = winsorizeMad(fwds, 3.0);
      const pIc = pearsonCorr(facsClean, fwdsClean);
      const rIc = spearmanCorr(facsClean, fwdsClean);

      const win = Math.min(20, Math.max(8, Math.floor(m / 3)));
      const subIcs = [];
      const step = Math.max(4, Math.floor(win / 2));
      for (let st = 0; st <= m - win; st += step) {
        subIcs.push(spearmanCorr(facsClean.slice(st, st + win), fwdsClean.slice(st, st + win)));
      }

      let icIr = 0.0;
      if (subIcs.length >= 2) {
        let sm = 0;
        for (let i = 0; i < subIcs.length; i++) sm += subIcs[i];
        const mIc = sm / subIcs.length;
        let sv = 0;
        for (let i = 0; i < subIcs.length; i++) sv += (subIcs[i] - mIc) * (subIcs[i] - mIc);
        const sdIc = Math.sqrt(sv / subIcs.length);
        icIr = sdIc > 1e-6 ? mIc / sdIc : 0.0;
      }

      const absRic = Math.abs(rIc);
      const quality = absRic >= 0.12 ? "strong" : absRic >= 0.05 ? "moderate" : "weak";
      results.push({
        horizon: hInt,
        samples: m,
        pearson_ic: roundN(pIc, 4),
        rank_ic: roundN(rIc, 4),
        ic_ir: roundN(icIr, 2),
        quality: quality,
      });
    }

    const valid = results.filter((r) => r.samples >= 10);
    let best = null;
    for (let i = 0; i < valid.length; i++) {
      if (!best || Math.abs(valid[i].rank_ic) > Math.abs(best.rank_ic)) best = valid[i];
    }
    return {
      ok: true,
      lookback_mom: lb,
      horizons: results,
      best_horizon: best ? best.horizon : null,
      best_rank_ic: best ? best.rank_ic : 0.0,
    };
  }

  function computeExposureMatrix(residualMap, windowLen) {
    const win = windowLen == null ? 40 : Number(windowLen);
    const keys = Object.keys(residualMap || {}).filter(
      (k) => Array.isArray(residualMap[k]) && residualMap[k].length >= 10
    );
    const n = keys.length;
    if (n === 0) {
      return {
        ok: true,
        count: 0,
        symbols: [],
        matrix: [],
        avg_pair_corr: 0.0,
        effective_bets: 0.0,
        high_corr_pairs: [],
      };
    }

    let minLen = win;
    for (let i = 0; i < n; i++) {
      minLen = Math.min(minLen, residualMap[keys[i]].length);
    }
    const aligned = {};
    for (let i = 0; i < n; i++) {
      const arr = residualMap[keys[i]];
      aligned[keys[i]] = arr.slice(arr.length - minLen).map(Number);
    }

    const matrix = Array.from({ length: n }, () => new Array(n).fill(1.0));
    const pairCorrs = [];
    const highPairs = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const c = roundN(pearsonCorr(aligned[keys[i]], aligned[keys[j]]), 4);
        matrix[i][j] = c;
        matrix[j][i] = c;
        pairCorrs.push(c);
        if (Math.abs(c) >= 0.65) {
          highPairs.push({ a: keys[i], b: keys[j], corr: c });
        }
      }
    }

    let pSum = 0;
    for (let i = 0; i < pairCorrs.length; i++) pSum += pairCorrs[i];
    const avgCorr = pairCorrs.length ? pSum / pairCorrs.length : 0.0;
    const effBets = n > 1 ? n / (1.0 + (n - 1) * Math.max(0.0, avgCorr)) : n;
    highPairs.sort((x, y) => Math.abs(y.corr) - Math.abs(x.corr));

    return {
      ok: true,
      count: n,
      symbols: keys,
      matrix: matrix,
      avg_pair_corr: roundN(avgCorr, 4),
      effective_bets: roundN(effBets, 2),
      high_corr_pairs: highPairs.slice(0, 10),
    };
  }

  function barsToReturns(bars) {
    const dates = [];
    const closes = [];
    for (let i = 0; i < (bars || []).length; i++) {
      const b = bars[i];
      if (!b || typeof b !== "object") continue;
      const cf = Number(b.close);
      if (Number.isFinite(cf) && cf > 0) {
        dates.push(String(b.date || b.time || ""));
        closes.push(cf);
      }
    }
    const rets = [];
    for (let i = 1; i < closes.length; i++) {
      rets.push(closes[i] / closes[i - 1] - 1.0);
    }
    return { dates: dates.slice(1), closes: closes, returns: rets };
  }

  const api = {
    winsorizeMad: winsorizeMad,
    winsorizeSigma: winsorizeSigma,
    standardizeZscore: standardizeZscore,
    pearsonCorr: pearsonCorr,
    spearmanCorr: spearmanCorr,
    ridgeNeutralize: ridgeNeutralize,
    computeRollingIc: computeRollingIc,
    computeExposureMatrix: computeExposureMatrix,
    barsToReturns: barsToReturns,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.HaoziAlphaPurify = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
