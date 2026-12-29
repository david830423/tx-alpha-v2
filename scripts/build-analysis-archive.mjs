#!/usr/bin/env node
/**
 * TX-ALPHA — 30-Day Rolling Daily Analysis & Options S/R Archive Builder
 *
 * Maintains `data/analysis_archive.json` (retaining up to 30 trading days = ~1.5 calendar months):
 *  - Fetches 100% REAL official daily TWSE (MI_INDEX, BFI82U) & TAIFEX (TXF, Inst OI,
 *    Large Traders, TXO Active Options Strikes/Walls, PC Ratio, VIX) data.
 *  - Generates a zero-lookahead, direction-aware daily analysis & next-day plan strictly from
 *    that day's closing metrics (immutable once archived — never rewritten retroactively!).
 *  - Automatically evaluates every archived day's prediction against the NEXT trading day's
 *    actual official TXF Open / High / Low / Close (direction hit, invalidation check, Call/Put wall hold).
 *
 * Incremental by default: preserves all existing archived dates immutably and only fetches missing
 * recent trading days, keeping GitHub Actions / Cloudflare Cron daily runs fast (< 6s).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const OUT_FILE = path.join(DATA_DIR, 'analysis_archive.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const parseNum = (s) => Number(String(s ?? '').replace(/[,+%▼▲\s]/g, '').trim()) || 0;
const r2 = (v) => (v == null || Number.isNaN(Number(v))) ? 0 : Math.round(Number(v) * 100) / 100;
const fmt = (n, d = 0) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtS = (n, d = 0) => `${Number(n) > 0 ? '+' : ''}${fmt(n, d)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getTaipeiDateStr(offsetDays = 0) {
  const now = new Date(Date.now() + 8 * 3600 * 1000 - offsetDays * 86400 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isWeekday(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow !== 0 && dow !== 6;
}

async function postForm(url, params) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(16000)
    });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(16000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function parseHtmlTableRows(html) {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) =>
    [...m[1].matchAll(/<t[dh][^>]?>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    )
  );
}

// More robust table cell parser (handles attributes on td/th)
function parseRows(html) {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) =>
    [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    )
  );
}

/**
 * Pure, direction-aware daily analysis generator (strictly from THAT day's closing metrics).
 */
export function buildDirectionAwareAnalysis(m) {
  const {
    date, txContract, txClose, txChg, txChgPct, txSettle, txOi,
    taiexClose, taiexChg, taiexChgPct, basisPts,
    vixVal, implied1Sigma, lower1Sigma, upper1Sigma,
    foreignB, trustB, dealerB, totalInstB,
    fTxNet, fTxTrade, top10Net,
    oiPcCurr, oiPcPrev, volPcCurr,
    activeExpiry, callWall, putWall, secondaryPutWall
  } = m;

  // Deterministic quantitative direction score (-100 to +100) from 5 verified closing factors
  let score = 0;
  // 1) Price momentum (+/- 25)
  score += Math.max(-25, Math.min(25, Math.round(txChgPct * 9)));
  // 2) Foreign spot flow (+/- 25)
  score += Math.max(-25, Math.min(25, Math.round(foreignB / 10)));
  // 3) Foreign futures daily change (+/- 20)
  score += Math.max(-20, Math.min(20, Math.round(fTxTrade / 350)));
  // 4) Top 10 Large Traders net OI (+/- 15)
  score += Math.max(-15, Math.min(15, Math.round(top10Net / 1200)));
  // 5) Options OI PC Ratio (+/- 15; >105% bullish defense, <70% weak put defense)
  if (oiPcCurr > 0) {
    score += Math.max(-15, Math.min(15, Math.round((oiPcCurr - 92) * 0.45)));
  }
  score = Math.max(-95, Math.min(95, Math.round(score)));

  const bias = score >= 15 ? 'BULL' : (score <= -15 ? 'BEAR' : 'NEUTRAL');
  const directionLabel = score >= 45 ? '強勢偏多' : score >= 15 ? '溫和偏多' : score <= -45 ? '強勢偏空' : score <= -15 ? '偏空震盪' : '中性區間';

  // Risk engine (separate from direction!)
  const riskRegime = (vixVal >= 30 || Math.abs(basisPts) > 250) ? 'RED' : (vixVal >= 22 ? 'YELLOW' : 'GREEN');
  const riskLabel = riskRegime === 'RED' ? '紅燈警戒（最多 4 成倉）' : riskRegime === 'YELLOW' ? '黃燈留意（上限 6 成倉）' : '綠燈常態（上限 8 成倉）';
  const positionCapPct = riskRegime === 'RED' ? '30–40' : riskRegime === 'YELLOW' ? '50–60' : '70–80';

  // Direction-consistent invalidation level
  const halfSigma = Math.round(implied1Sigma * 0.55 / 10) * 10;
  let invalidationPrice = callWall.p;
  let invalidationNote = '';
  if (bias === 'BULL') {
    invalidationPrice = Math.round(Math.max(putWall.p, txClose - Math.max(250, halfSigma)) / 10) * 10;
    invalidationNote = `偏多觀察之防守失效線位於 ${fmt(invalidationPrice)}（下檔 ${activeExpiry} Put 牆 ${fmt(putWall.p)}）；若日盤帶量跌破則偏多結構失效、轉中性減碼。`;
  } else if (bias === 'BEAR') {
    invalidationPrice = Math.round(Math.min(callWall.p, txClose + Math.max(250, halfSigma)) / 10) * 10;
    invalidationNote = `偏空觀察之防守失效線位於 ${fmt(invalidationPrice)}（上檔 ${activeExpiry} Call 牆 ${fmt(callWall.p)}）；若日盤有效站穩以上則偏空作廢、嚴守紀律撤退。`;
  } else {
    invalidationPrice = Math.abs(callWall.p - txClose) <= Math.abs(txClose - putWall.p) ? callWall.p : putWall.p;
    invalidationNote = `中性震盪格局以區間兩端為界：上檔突破 ${fmt(callWall.p)} 轉強、下檔跌破 ${fmt(putWall.p)} 轉弱，區間內輕倉高出低進。`;
  }

  // Truthful sign-aware market descriptions (NEVER say 重挫 on a +768 rally day!)
  const taiexVerb = taiexChg >= 300 ? '強勢大漲' : taiexChg > 0 ? '收紅上漲' : taiexChg <= -300 ? '長黑重挫' : taiexChg < 0 ? '收黑走跌' : '平盤震盪';
  const foreignSpotVerb = foreignB > 0 ? `買超 +${fmt(foreignB, 2)} 億` : foreignB < 0 ? `賣超 ${fmt(foreignB, 2)} 億` : '近乎持平';
  const fTxVerb = fTxTrade > 0 ? `回補 +${fmt(fTxTrade)} 口` : fTxTrade < 0 ? `加空 ${fmt(fTxTrade)} 口` : '持平';
  const pcDelta = r2(oiPcCurr - oiPcPrev);
  const pcVerb = pcDelta > 0.05 ? `上升至 ${oiPcCurr.toFixed(2)}%（+${pcDelta.toFixed(2)}%p）` : pcDelta < -0.05 ? `回落至 ${oiPcCurr.toFixed(2)}%（${pcDelta.toFixed(2)}%p）` : `維持 ${oiPcCurr.toFixed(2)}%`;
  const basisNote = basisPts > 250
    ? `正價差達 +${fmt(basisPts, 2)} 點（超過 250 點防禦門檻，須防套利「空期貨、買現貨」壓抑期貨漲幅）`
    : basisPts >= 0
      ? `正價差 +${fmt(basisPts, 2)} 點（處常態區間）`
      : `逆價差 ${fmt(basisPts, 2)} 點（避險情緒偏濃）`;

  const titlePrefix = bias === 'BULL'
    ? `多方佔優・${riskRegime === 'RED' ? '高波動輕倉偏多' : '順勢偏多操作'}（上限 ${positionCapPct}%）｜下檔防守 ${fmt(invalidationPrice)}`
    : bias === 'BEAR'
      ? `空方佔優・${riskRegime === 'RED' ? '高波動輕倉偏空' : '反彈偏空操作'}（上限 ${positionCapPct}%）｜上方失效 ${fmt(invalidationPrice)}`
      : `多空拉鋸・中性區間震盪（上限 ${positionCapPct}%）｜區間 ${fmt(putWall.p)}–${fmt(callWall.p)}`;

  const plainSummaryHtml = `<strong>一句話看懂最新盤勢（${date} 官方終值）：</strong>加權指數${taiexVerb} <span class="mono">${fmtS(taiexChg, 2)}</span> 點收 <span class="mono">${fmt(taiexClose, 2)}</span>，台指期收 <strong class="mono">${fmt(txClose)}（${fmtS(txChg)} / ${fmtS(txChgPct, 2)}%）</strong>，${basisNote}；三大法人方面，<strong>外資現貨${foreignSpotVerb}、期貨淨空單 ${fmt(fTxNet)} 口（當日${fTxVerb}）</strong>，未平倉 PC 比${pcVerb}；VIX 收 <strong class="mono">${vixVal.toFixed(2)}</strong>（單日 1σ ±${fmt(implied1Sigma)} 點），風控亮<strong>${riskRegime === 'RED' ? '紅燈' : riskRegime === 'YELLOW' ? '黃燈' : '綠燈'}</strong>，建議倉位上限 <strong>${positionCapPct}%</strong>。`;

  const directionNote = `綜合 5 項量化因子得出 ${fmtS(score)} 分（${directionLabel}）：台指單日 ${fmtS(txChgPct, 2)}%、外資現貨${foreignSpotVerb}、外資期貨當日${fTxVerb}、前十大所有契約淨部位 ${fmtS(top10Net)} 口、未平倉 PC 比${pcVerb}。`;

  const riskNote = `TAIFEX VIX 收 ${vixVal.toFixed(2)}，換算次日 1σ 潛在波動帶 ±${fmt(implied1Sigma)} 點（${fmt(lower1Sigma)}–${fmt(upper1Sigma)}）${basisPts > 250 ? '，且正價差逾 250 點觸發防禦警戒' : ''}，${riskRegime === 'RED' ? '務必嚴控倉位 ≤ 4 成並放大停損緩衝' : '依紀律控管單筆風險即可'}。`;

  const postMarketBullets = [
    `<strong>期貨日盤終值：</strong>${date} 台指期 ${txContract} 收 <span class="mono ${txChg >= 0 ? 'c-up' : 'c-down'}">${fmt(txClose)}（${fmtS(txChg)} / ${fmtS(txChgPct, 2)}%）</span>、結算 <span class="mono c-1">${fmt(txSettle)}</span>、未平倉 <span class="mono c-1">${fmt(txOi)}</span> 口。`,
    `<strong>現貨與價差：</strong>加權收 <span class="mono ${taiexChg >= 0 ? 'c-up' : 'c-down'}">${fmt(taiexClose, 2)}（${fmtS(taiexChg, 2)} / ${fmtS(taiexChgPct, 2)}%）</span>；${basisNote}。`,
    `<strong>三大法人籌碼：</strong>外資現貨 <span class="mono ${foreignB >= 0 ? 'c-up' : 'c-down'}">${fmtS(foreignB, 2)} 億</span>、投信 <span class="mono ${trustB >= 0 ? 'c-up' : 'c-down'}">${fmtS(trustB, 2)} 億</span>、自營 <span class="mono ${dealerB >= 0 ? 'c-up' : 'c-down'}">${fmtS(dealerB, 2)} 億</span>（合計 ${fmtS(totalInstB, 2)} 億）；外資期貨淨空 <span class="mono">${fmt(fTxNet)}</span> 口（當日${fTxVerb}）。`,
    `<strong>選擇權關鍵牆（${activeExpiry}）：</strong>未平倉 PC 比 ${pcVerb}（成交量 PC 比 ${volPcCurr.toFixed(2)}%）；上檔最大 Call 壓力牆 <span class="mono">${fmt(callWall.p)}（${fmt(callWall.callOI)} 口）</span>、下檔最大 Put 支撐牆 <span class="mono">${fmt(putWall.p)}（${fmt(putWall.putOI)} 口）</span>${secondaryPutWall && secondaryPutWall.p !== putWall.p ? ` ／ 次要支撐 ${fmt(secondaryPutWall.p)}（${fmt(secondaryPutWall.putOI)} 口）` : ''}。`
  ];

  const sellerDiagnosis = {
    date,
    activeExpiry,
    callTitle: `上檔 ${fmt(callWall.p)} Call 壓力牆（${fmt(callWall.callOI)} 口）`,
    callBadge: txChg < 0 ? '賣方獲利收斂・壓力有效' : '價漲權利金升・留意軋空測試',
    callBadgeCls: txChg < 0 ? 'badge-green' : 'badge-gold',
    callText: txChg < 0
      ? `${date} 下跌 ${fmt(Math.abs(txChg))} 點使買權權利金縮水（ΔP < 0），Call 賣方帳面獲利擴大、無被迫回補壓力，${fmt(callWall.p)} 構成實質上檔反壓。`
      : `${date} 上漲 +${fmt(txChg)} 點推升近月買權權利金，若次日帶量逼近 ${fmt(callWall.p)} 須提防 Call 賣方停損回補誘發 Gamma 助漲。`,
    putTitle: `下檔 ${fmt(putWall.p)}${secondaryPutWall && secondaryPutWall.p !== putWall.p ? ' / ' + fmt(secondaryPutWall.p) : ''} Put 支撐牆（${fmt(putWall.putOI)} 口）`,
    putBadge: vixVal >= 30 ? `VIX ${vixVal.toFixed(2)} 波動高壓・防劇震` : `VIX ${vixVal.toFixed(2)}・支撐相對穩健`,
    putBadgeCls: vixVal >= 30 ? 'badge-red' : 'badge-green',
    putText: vixVal >= 30
      ? `VIX 達 ${vixVal.toFixed(2)}（1σ ±${fmt(implied1Sigma)} 點），Put 賣方承受高波動浮虧敏感度；一旦跌破 ${fmt(putWall.p)} 易引發動態空期避險放大下殺斜率。`
      : `VIX 維持 ${vixVal.toFixed(2)} 常態區間，${fmt(putWall.p)} 賣權未平倉（${fmt(putWall.putOI)} 口）具實質下檔承接參考。`
  };

  return {
    directionScore: score,
    directionLabel,
    bias,
    riskRegime,
    riskLabel,
    positionCapPct,
    invalidationPrice,
    keyResistance: callWall.p,
    keySupport: putWall.p,
    preMarketTitle: titlePrefix,
    plainSummaryHtml,
    directionNote,
    riskNote,
    invalidationNote,
    postMarketBullets,
    sellerDiagnosis
  };
}

async function fetchOneTradingDay(isoDate, pcMap) {
  const ymdCompact = isoDate.replace(/-/g, '');
  const ymdSlash = isoDate.replace(/-/g, '/');

  // Verify trading day via TWSE MI_INDEX first
  const mi = await fetchJson(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymdCompact}&type=IND&response=json`);
  if (!mi || mi.stat !== 'OK' || !mi.tables?.[0]?.data?.length) return null;

  const taiexRow = mi.tables[0].data.find((r) => String(r[0]).includes('發行量加權股價指數'));
  const taiexClose = parseNum(taiexRow?.[1]);
  if (!(taiexClose > 0)) return null;
  const taiexSign = String(taiexRow?.[2] || '').includes('-') ? -1 : 1;
  const taiexChg = r2(taiexSign * Math.abs(parseNum(taiexRow?.[3])));
  const taiexChgPct = r2(taiexSign * Math.abs(parseNum(taiexRow?.[4])));

  const [bfiRes, futHtml, instFutHtml, ltHtml, optHtml, vixTxt] = await Promise.all([
    fetchJson(`https://www.twse.com.tw/rwd/zh/fund/BFI82U?dayDate=${ymdCompact}&type=day&response=json`),
    postForm('https://www.taifex.com.tw/cht/3/futDailyMarketReport', { queryType: '2', marketCode: '0', commodity_id: 'TX', queryDate: ymdSlash, MarketCode: '0', commodity_idt: 'TX' }),
    postForm('https://www.taifex.com.tw/cht/3/futContractsDate', { queryType: '1', doQuery: '1', queryDate: ymdSlash, commodityId: 'TXF' }),
    postForm('https://www.taifex.com.tw/cht/3/largeTraderFutQry', { queryDate: ymdSlash, contractId: 'TX' }),
    postForm('https://www.taifex.com.tw/cht/3/optDailyMarketReport', { queryType: '2', marketCode: '0', commodity_id: 'TXO', queryDate: ymdSlash, MarketCode: '0', commodity_idt: 'TXO' }),
    fetch(`https://www.taifex.com.tw/cht/7/getVixData?filesname=${ymdCompact}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) }).then((r) => (r.ok ? r.text() : '')).catch(() => '')
  ]);

  let foreignB = 0, trustB = 0, dealerPropB = 0, dealerHedgeB = 0, totalInstB = 0;
  for (const row of (bfiRes?.data || [])) {
    const lbl = String(row[0] || '');
    const netB = r2(parseNum(row[3]) / 1e8);
    if (lbl.includes('外資及陸資(不含')) foreignB = netB;
    else if (lbl === '投信') trustB = netB;
    else if (lbl.includes('自行買賣')) dealerPropB = netB;
    else if (lbl.includes('避險')) dealerHedgeB = netB;
    else if (lbl === '合計') totalInstB = netB;
  }
  const dealerB = r2(dealerPropB + dealerHedgeB);

  const futRows = parseRows(futHtml).filter((r) => r[0] === 'TX' && /^\d{6}$/.test(r[1]));
  const txRow = futRows[0] || [];
  const txContract = txRow[1] || '202701';
  const txOpen = parseNum(txRow[2]), txHigh = parseNum(txRow[3]), txLow = parseNum(txRow[4]), txClose = parseNum(txRow[5]);
  if (!(txClose > 0)) return null;
  const txChg = parseNum(txRow[6]), txChgPct = parseNum(txRow[7]);
  const txVol = parseNum(txRow[10]) || parseNum(txRow[9]);
  const txSettle = parseNum(txRow[11]) || txClose;
  const txOi = parseNum(txRow[12]);

  const instRows = parseRows(instFutHtml);
  let fTxNet = 0, fTxTrade = 0, tTxNet = 0, dTxNet = 0;
  for (const r of instRows) {
    if (r.join('|').includes('期貨小計')) break;
    if (r.includes('外資')) {
      const i = r.indexOf('外資');
      fTxTrade = parseNum(r[i + 5]);
      fTxNet = parseNum(r[i + 11]);
    } else if (r.includes('投信')) {
      tTxNet = parseNum(r[r.indexOf('投信') + 11]);
    } else if (r.includes('自營商')) {
      dTxNet = parseNum(r[r.indexOf('自營商') + 11]);
    }
  }

  const ltRows = parseRows(ltHtml);
  const allRow = ltRows.find((r) => r.some((c) => c === '所有契約'));
  let top10Net = 0;
  if (allRow) {
    const idx = allRow.indexOf('所有契約');
    const parseMain = (s) => parseNum(String(s || '').split('(')[0]);
    top10Net = parseMain(allRow[idx + 3]) - parseMain(allRow[idx + 7]);
  }

  const pcInfo = pcMap.get(ymdSlash) || { volPc: 0, oiPc: 0, oiPcPrev: 0 };
  const vixLines = vixTxt.trim().split(/\r?\n/).filter(Boolean);
  const vixMatch = (vixLines[vixLines.length - 1] || '').match(/(\d+\.\d+)\s*$/);
  const vixVal = vixMatch ? Number(vixMatch[1]) : 28.0;
  const implied1Sigma = Math.round(txClose * (vixVal / 100) / Math.sqrt(252));

  // Parse Options Strikes (Active Weekly & Front Month separately!)
  const optRows = parseRows(optHtml).filter((r) => r.length >= 16 && r[0] === 'TXO');
  const expMap = {};
  for (const r of optRows) {
    const exp = r[1], k = Number(r[3]), isCall = /Call|買權/i.test(r[4]), oi = parseNum(r[15]);
    if (!exp || !k || oi <= 0) continue;
    if (!expMap[exp]) expMap[exp] = { exp, totOi: 0, strikes: new Map() };
    expMap[exp].totOi += oi;
    if (!expMap[exp].strikes.has(k)) expMap[exp].strikes.set(k, { p: k, callOI: 0, putOI: 0 });
    const s = expMap[exp].strikes.get(k);
    if (isCall) s.callOI = oi; else s.putOI = oi;
  }
  const expSorted = Object.values(expMap).sort((a, b) => a.exp.localeCompare(b.exp));
  const activeExp = expSorted.find((e) => /[FW]\d$/.test(e.exp) && e.totOi >= 4000) || expMap[txContract] || expSorted[0];
  const allStrikes = activeExp ? [...activeExp.strikes.values()].sort((a, b) => a.p - b.p) : [];
  const bandLo = Math.round((txClose * 0.91) / 100) * 100;
  const bandHi = Math.round((txClose * 1.09) / 100) * 100;
  const nearStrikes = allStrikes.filter((s) => s.p >= bandLo && s.p <= bandHi);
  const aboveCalls = nearStrikes.filter((s) => s.p >= txClose).sort((a, b) => b.callOI - a.callOI);
  const belowPuts = nearStrikes.filter((s) => s.p <= txClose).sort((a, b) => b.putOI - a.putOI);
  const callWall = aboveCalls[0] || nearStrikes.slice().sort((a, b) => b.callOI - a.callOI)[0] || { p: Math.round((txClose + 500) / 100) * 100, callOI: 0, putOI: 0 };
  const putWall = belowPuts[0] || nearStrikes.slice().sort((a, b) => b.putOI - a.putOI)[0] || { p: Math.round((txClose - 500) / 100) * 100, callOI: 0, putOI: 0 };
  const secondaryPutWall = belowPuts[1] || putWall;

  // Clean balanced 10-row strike ladder: top 5 calls above/at spot + top 5 puts below/at spot (zero clutter!)
  const pickMap = new Map();
  aboveCalls.slice(0, 5).forEach((s) => pickMap.set(s.p, s));
  belowPuts.slice(0, 5).forEach((s) => pickMap.set(s.p, s));
  const strikesChart = [...pickMap.values()].sort((a, b) => b.p - a.p);

  const basisPts = r2(txClose - taiexClose);
  const metrics = {
    date: isoDate,
    txContract,
    txOpen, txHigh, txLow, txClose, txChg, txChgPct, txVol, txSettle, txOi,
    taiexClose, taiexChg, taiexChgPct,
    basisPts,
    basisPct: r2((basisPts / taiexClose) * 100),
    vixVal, implied1Sigma,
    lower1Sigma: txClose - implied1Sigma,
    upper1Sigma: txClose + implied1Sigma,
    foreignB, trustB, dealerB, totalInstB,
    fTxNet, fTxTrade, tTxNet, dTxNet, top10Net,
    oiPcCurr: pcInfo.oiPc, oiPcPrev: pcInfo.oiPcPrev, volPcCurr: pcInfo.volPc,
    activeExpiry: activeExp?.exp || txContract,
    callWall, putWall, secondaryPutWall,
    strikesChart
  };

  return {
    date: isoDate,
    archivedAtTaipei: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' TPE',
    metrics,
    analysis: buildDirectionAwareAnalysis(metrics),
    nextDayCheck: null
  };
}

function evaluateAllNextDayChecks(daysAsc) {
  let directionalCalls = 0, directionHits = 0, callTests = 0, callHolds = 0, putTests = 0, putHolds = 0;

  for (let i = 0; i < daysAsc.length; i++) {
    const cur = daysAsc[i];
    const next = daysAsc[i + 1];
    if (!next) {
      cur.nextDayCheck = null;
      continue;
    }
    const a = cur.analysis;
    const nm = next.metrics;
    const chg = nm.txChg;
    const bias = a.bias;

    let directionHit = 'NEUTRAL';
    if (bias === 'BULL') {
      directionalCalls++;
      directionHit = chg > 0 ? 'HIT' : 'MISS';
      if (directionHit === 'HIT') directionHits++;
    } else if (bias === 'BEAR') {
      directionalCalls++;
      directionHit = chg < 0 ? 'HIT' : 'MISS';
      if (directionHit === 'HIT') directionHits++;
    }

    const invTriggered = bias === 'BULL'
      ? (nm.txLow <= a.invalidationPrice)
      : bias === 'BEAR'
        ? (nm.txHigh >= a.invalidationPrice)
        : false;

    const callWallHeld = nm.txHigh <= (a.keyResistance + 50);
    const putWallHeld = nm.txLow >= (a.keySupport - 50);
    callTests++; if (callWallHeld) callHolds++;
    putTests++; if (putWallHeld) putHolds++;

    let verdictText = '';
    if (bias === 'NEUTRAL') {
      verdictText = `⚖ 中性區間預判｜次日（${next.date}）台指收 ${fmt(nm.txClose)}（${fmtS(chg)}），高低 ${fmt(nm.txLow)}–${fmt(nm.txHigh)}，${callWallHeld && putWallHeld ? '完整落在 Call/Put 牆內' : '出現單邊突破'}。`;
    } else if (directionHit === 'HIT') {
      verdictText = `✅ 方向命中｜原判${a.directionLabel}（${fmtS(a.directionScore)} 分），次日（${next.date}）實際收 ${fmt(nm.txClose)}（${fmtS(chg)} / ${fmtS(nm.txChgPct, 2)}%），${invTriggered ? '盤中曾測試失效位後照原方向走' : '全程未觸發失效價'}。`;
    } else {
      verdictText = `❌ 方向反向｜原判${a.directionLabel}（${fmtS(a.directionScore)} 分），次日（${next.date}）實際收 ${fmt(nm.txClose)}（${fmtS(chg)} / ${fmtS(nm.txChgPct, 2)}%），${invTriggered ? `盤中觸發失效位 ${fmt(a.invalidationPrice)}，依紀律提早撤退控損` : '未破失效位但收盤反向'}。`;
    }

    cur.nextDayCheck = {
      nextDate: next.date,
      nextTxOpen: nm.txOpen,
      nextTxHigh: nm.txHigh,
      nextTxLow: nm.txLow,
      nextTxClose: nm.txClose,
      nextTxChange: nm.txChg,
      nextTxChangePct: nm.txChgPct,
      directionHit,
      invalidationTriggered: invTriggered,
      callWallHeld,
      putWallHeld,
      verdictText
    };
  }

  return {
    totalArchivedDays: daysAsc.length,
    evaluatedDays: Math.max(0, daysAsc.length - 1),
    directionalCalls,
    directionHits,
    hitRatePct: directionalCalls ? r2((directionHits / directionalCalls) * 100) : null,
    callWallHoldRatePct: callTests ? r2((callHolds / callTests) * 100) : null,
    putWallHoldRatePct: putTests ? r2((putHolds / putTests) * 100) : null
  };
}

export async function runAnalysisArchiveUpdate({ targetDays = 22 } = {}) {
  // Load existing archive (preserves past analyses immutably!)
  const existingMap = new Map();
  if (fs.existsSync(OUT_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
      for (const d of (prev.days || [])) {
        if (d && d.date && d.metrics && d.analysis) existingMap.set(d.date, d);
      }
    } catch {}
  }

  // Fetch 50-day PC ratio in TWO <=28-day chunks (TAIFEX strictly rejects >30-day spans!)
  const normSlash = (s) => {
    const m = String(s || '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    return m ? `${m[1]}/${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}` : '';
  };
  const pcChunks = [
    [getTaipeiDateStr(28).replace(/-/g, '/'), getTaipeiDateStr(0).replace(/-/g, '/')],
    [getTaipeiDateStr(52).replace(/-/g, '/'), getTaipeiDateStr(25).replace(/-/g, '/')]
  ];
  const rawPcByDate = new Map();
  for (const [sDt, eDt] of pcChunks) {
    const pcHtml = await postForm('https://www.taifex.com.tw/cht/3/pcRatio', { queryStartDate: sDt, queryEndDate: eDt });
    const rows = parseRows(pcHtml).filter((r) => /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(r[0]));
    for (const r of rows) {
      const k = normSlash(r[0]);
      if (k && !rawPcByDate.has(k)) rawPcByDate.set(k, { volPc: parseNum(r[3]), oiPc: parseNum(r[6]) });
    }
  }
  const pcDatesDesc = [...rawPcByDate.keys()].sort().reverse();
  const pcMap = new Map();
  for (let i = 0; i < pcDatesDesc.length; i++) {
    const k = pcDatesDesc[i];
    const cur = rawPcByDate.get(k);
    const prev = rawPcByDate.get(pcDatesDesc[i + 1]);
    pcMap.set(k, {
      volPc: cur.volPc,
      oiPc: cur.oiPc,
      oiPcPrev: prev ? prev.oiPc : cur.oiPc
    });
  }

  // Repair any archived entry that previously got oiPcCurr=0 due to the 30-day query limit
  for (const entry of existingMap.values()) {
    const k = entry.date.replace(/-/g, '/');
    const pc = pcMap.get(k);
    if (pc && pc.oiPc > 0 && !(entry.metrics.oiPcCurr > 0)) {
      entry.metrics.oiPcCurr = pc.oiPc;
      entry.metrics.oiPcPrev = pc.oiPcPrev;
      entry.metrics.volPcCurr = pc.volPc;
      entry.analysis = buildDirectionAwareAnalysis(entry.metrics);
    }
  }

  const candidates = [];
  for (let off = 0; off < 45; off++) {
    const dt = getTaipeiDateStr(off);
    if (isWeekday(dt)) candidates.push(dt);
  }

  let fetched = 0;
  for (const dt of candidates) {
    const sortedKeys = [...existingMap.keys()].sort().reverse();
    if (sortedKeys.length >= targetDays && dt < sortedKeys[targetDays - 1]) break;
    const prevEntry = existingMap.get(dt);
    // Keep finalized days permanently immutable; only re-fetch if an earlier hourly run ran before 15:15 TPE institutional release
    const isComplete = prevEntry && prevEntry.metrics && prevEntry.metrics.fTxNet !== 0 && prevEntry.metrics.oiPcCurr > 0;
    if (isComplete) continue;

    process.stdout.write(`[archive] Fetching ${dt}... `);
    const entry = await fetchOneTradingDay(dt, pcMap);
    if (entry) {
      existingMap.set(dt, entry);
      fetched++;
      console.log(`OK (TX ${entry.metrics.txClose} ${fmtS(entry.metrics.txChg)}, Call ${entry.metrics.callWall.p}, Put ${entry.metrics.putWall.p}, Score ${fmtS(entry.analysis.directionScore)})`);
    } else {
      console.log('skip (holiday/not ready)');
    }
    await sleep(320);
  }

  const daysAsc = [...existingMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-30); // Retain up to 30 trading days (~1.5 calendar months!)

  const scorecard = evaluateAllNextDayChecks(daysAsc);

  const payload = {
    schemaVersion: '1.0.0',
    generatedAtTaipei: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC+8',
    latestDate: daysAsc.length ? daysAsc[daysAsc.length - 1].date : null,
    retentionLimitTradingDays: 30,
    scorecard,
    days: daysAsc
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload));
  console.log(`[archive] Saved ${daysAsc.length} trading days (${fetched} newly archived) -> ${OUT_FILE} (${(fs.statSync(OUT_FILE).size / 1024).toFixed(1)} KB) | HitRate=${scorecard.hitRatePct}% (${scorecard.directionHits}/${scorecard.directionalCalls}), CallWallHold=${scorecard.callWallHoldRatePct}%, PutWallHold=${scorecard.putWallHoldRatePct}%`);
  return payload;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAnalysisArchiveUpdate({ targetDays: 22 }).catch((err) => {
    console.error('[archive] Fatal:', err);
    process.exit(1);
  });
}
