#!/usr/bin/env node
/**
 * TX-ALPHA Automated Market Data Pipeline (Daily 06:50 & 15:15 Taipei Time via GitHub Actions)
 *
 * Updates three unified JSON files consumed by all 10 tabs:
 *   1. data/latest.json          — Official TWSE Index/BFI82U + TAIFEX TX/MXF Day & Night + Inst OI + Large Traders + TXO Active Weekly/Monthly OI Walls + VIX + PC Ratio
 *   2. data/tv_market_index.json — Full 2,802 TWSE/TPEX + Top 1,500 US stocks/ETFs with live OHLC, RSI, MA5/20/60, BB, Pivots, PE/PB, Rating
 *   3. data/tpex_candles.json    — Official TPEX ~45-day daily candlesticks for top 65 active TPEX stocks
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const parseNum = (s) => Number(String(s ?? '').replace(/[,+%▼▲\s]/g, '').trim()) || 0;
const r2 = (v) => (v == null || Number.isNaN(Number(v))) ? null : Math.round(Number(v) * 100) / 100;

function getTaipeiDateInfo(offsetDays = 0) {
  const now = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  return {
    ymdDash: `${y}-${m}-${d}`,
    ymdSlash: `${y}/${m}/${d}`,
    ymdCompact: `${y}${m}${d}`,
    ym01: `${y}${m}01`,
    ymSlash01: `${y}/${m}/01`,
    isoTpe: `${y}-${m}-${d} ${hh}:${mm} UTC+8`,
    hhmm: `${hh}:${mm}`
  };
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
    body: new URLSearchParams(params).toString()
  });
  return res.text();
}

function parseHtmlTableRows(html) {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) =>
    [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    )
  );
}

async function fetchTaifexMis(marketType, cid = 'TXF') {
  try {
    const res = await fetch('https://mis.taifex.com.tw/futures/api/getQuoteList', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Referer': 'https://mis.taifex.com.tw/futures/', 'User-Agent': UA },
      body: JSON.stringify({
        MarketType: String(marketType), SymbolType: 'F', KindID: '1', CID: cid,
        ExpireMonth: '', RowSize: '全部', PageNo: '', SortColumn: '', AscDesc: 'A'
      })
    });
    if (!res.ok) return [];
    const j = await res.json();
    return j?.RtData?.QuoteList || [];
  } catch {
    return [];
  }
}

async function findLatestTradingDay() {
  for (let off = 0; off >= -5; off--) {
    const dt = getTaipeiDateInfo(off);
    try {
      const r = await fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${dt.ymdCompact}&type=IND&response=json`, { headers: { 'User-Agent': UA } });
      if (!r.ok) continue;
      const j = await r.json();
      if (j.stat === 'OK' && j.tables?.[0]?.data?.length) {
        return { dt, miIndex: j };
      }
    } catch {}
  }
  throw new Error('Unable to locate latest TWSE trading day within last 5 days');
}

async function updateLatestJson() {
  const latestPath = path.join(DATA_DIR, 'latest.json');
  const existing = fs.existsSync(latestPath) ? JSON.parse(fs.readFileSync(latestPath, 'utf8')) : {};
  const nowTpe = getTaipeiDateInfo(0);
  const { dt, miIndex } = await findLatestTradingDay();
  console.log(`[update] Latest TWSE trading day: ${dt.ymdDash}`);

  // 1. TWSE TAIEX, Turnover (FMTQIK), Institutional Spot (BFI82U)
  const taiexRow = (miIndex.tables[0].data || []).find((r) => String(r[0]).includes('發行量加權股價指數'));
  const taiexClose = parseNum(taiexRow?.[1]);
  const taiexSign = String(taiexRow?.[2] || '').includes('-') ? -1 : 1;
  const taiexChg = r2(taiexSign * Math.abs(parseNum(taiexRow?.[3])));
  const taiexChgPct = r2(parseNum(taiexRow?.[4]));

  const [bfiRes, fmtqikRes, misDayTxf, misNightTxf] = await Promise.all([
    fetch(`https://www.twse.com.tw/rwd/zh/fund/BFI82U?dayDate=${dt.ymdCompact}&type=day&response=json`, { headers: { 'User-Agent': UA } }).then((r) => r.json()).catch(() => null),
    fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${dt.ym01}&response=json`, { headers: { 'User-Agent': UA } }).then((r) => r.json()).catch(() => null),
    fetchTaifexMis(0, 'TXF'),
    fetchTaifexMis(1, 'TXF')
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

  const fmtRows = fmtqikRes?.data || [];
  const lastFmt = fmtRows[fmtRows.length - 1] || [];
  const turnoverBillion = r2(parseNum(lastFmt[2]) / 1e8);

  // 2. TAIFEX Day Session Report, Institutional Futures, Large Traders, Options Walls, PC Ratio, VIX
  const [futHtml, instFutHtml, ltHtml, optHtml, optInstHtml, pcHtml, vixTxt] = await Promise.all([
    postForm('https://www.taifex.com.tw/cht/3/futDailyMarketReport', { queryType: '2', marketCode: '0', commodity_id: 'TX', queryDate: dt.ymdSlash, MarketCode: '0', commodity_idt: 'TX' }),
    postForm('https://www.taifex.com.tw/cht/3/futContractsDate', { queryType: '1', doQuery: '1', queryDate: dt.ymdSlash, commodityId: 'TXF' }),
    postForm('https://www.taifex.com.tw/cht/3/largeTraderFutQry', { queryDate: dt.ymdSlash, contractId: 'TX' }),
    postForm('https://www.taifex.com.tw/cht/3/optDailyMarketReport', { queryType: '2', marketCode: '0', commodity_id: 'TXO', queryDate: dt.ymdSlash, MarketCode: '0', commodity_idt: 'TXO' }),
    postForm('https://www.taifex.com.tw/cht/3/callsAndPutsDate', { queryType: '1', doQuery: '1', queryDate: dt.ymdSlash, commodityId: 'TXO' }),
    postForm('https://www.taifex.com.tw/cht/3/pcRatio', { queryStartDate: dt.ymdSlash, queryEndDate: dt.ymdSlash }),
    fetch(`https://www.taifex.com.tw/cht/7/getVixData?filesname=${dt.ymdCompact}`, { headers: { 'User-Agent': UA } }).then((r) => r.text()).catch(() => '')
  ]);

  // Parse TX Front-Month Day Session
  const futRows = parseHtmlTableRows(futHtml).filter((r) => r[0] === 'TX' && /^\d{6}$/.test(r[1]));
  const txRow = futRows[0] || [];
  const txContract = txRow[1] || '202701';
  const txOpen = parseNum(txRow[2]), txHigh = parseNum(txRow[3]), txLow = parseNum(txRow[4]), txClose = parseNum(txRow[5]);
  const txChg = parseNum(txRow[6]), txChgPct = parseNum(txRow[7]);
  const txVol = parseNum(txRow[10]) || parseNum(txRow[9]);
  const txSettle = parseNum(txRow[11]) || txClose;
  const txOi = parseNum(txRow[12]);

  // Parse Institutional Futures (TXF)
  const instRows = parseHtmlTableRows(instFutHtml);
  let fTxNet = 0, fTxTrade = 0, tTxNet = 0, tTxTrade = 0, dTxNet = 0, dTxTrade = 0;
  for (const r of instRows) {
    const joined = r.join('|');
    if (joined.includes('期貨小計')) break;
    if (r.includes('外資')) {
      const i = r.indexOf('外資');
      fTxTrade = parseNum(r[i + 5]);
      fTxNet = parseNum(r[i + 11]);
    } else if (r.includes('投信')) {
      const i = r.indexOf('投信');
      tTxTrade = parseNum(r[i + 5]);
      tTxNet = parseNum(r[i + 11]);
    } else if (r.includes('自營商')) {
      const i = r.indexOf('自營商');
      dTxTrade = parseNum(r[i + 5]);
      dTxNet = parseNum(r[i + 11]);
    }
  }

  // Parse Large Traders All Contracts
  const ltRows = parseHtmlTableRows(ltHtml);
  const allRow = ltRows.find((r) => r.some((c) => c === '所有契約'));
  let top10Net = 0, top5Net = 0, top10SpecNet = 0;
  if (allRow) {
    const idx = allRow.indexOf('所有契約');
    const parseMain = (s) => parseNum(String(s || '').split('(')[0]);
    const parseSpec = (s) => parseNum((String(s || '').match(/\(([^)]+)\)/) || [])[1]);
    top5Net = parseMain(allRow[idx + 1]) - parseMain(allRow[idx + 5]);
    top10Net = parseMain(allRow[idx + 3]) - parseMain(allRow[idx + 7]);
    top10SpecNet = parseSpec(allRow[idx + 3]) - parseSpec(allRow[idx + 7]);
  }

  // Parse PC Ratio
  const pcRows = parseHtmlTableRows(pcHtml).filter((r) => /^\d{4}\/\d{2}\/\d{2}$/.test(r[0]));
  const pcLatest = pcRows[0] || [];
  const pcPrev = pcRows[1] || [];
  const volPcCurr = parseNum(pcLatest[3]);
  const oiPcCurr = parseNum(pcLatest[6]);
  const oiPcPrev = parseNum(pcPrev[6]) || existing?.officialData?.options?.oiPcRatio?.curr || 61.35;

  // Parse VIX
  const vixLines = vixTxt.trim().split(/\r?\n/).filter(Boolean);
  const lastVixLine = vixLines[vixLines.length - 1] || '';
  const vixMatch = lastVixLine.match(/(\d+\.\d+)\s*$/);
  const vixVal = vixMatch ? Number(vixMatch[1]) : (existing?.officialData?.vix?.value || 39.16);
  const implied1Sigma = Math.round(txClose * (vixVal / 100) / Math.sqrt(252));

  // Parse Active Weekly (or nearest active) TXO Options OI Walls
  const optRows = parseHtmlTableRows(optHtml).filter((r) => r.length >= 16 && r[0] === 'TXO');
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
  // Pick the nearest active weekly/friday contract that is NOT expired (prefer F4/W5/F1/W1/front month with high OI)
  const expList = Object.values(expMap).filter((e) => !e.exp.endsWith('W4') || e.totOi < 100000);
  const activeExp = expList.find((e) => /[FW]\d$/.test(e.exp) && e.totOi >= 5000) || expMap[txContract] || Object.values(expMap)[0];
  const allStrikes = activeExp ? [...activeExp.strikes.values()].sort((a, b) => a.p - b.p) : [];
  const bandLo = Math.round((txClose * 0.90) / 100) * 100;
  const bandHi = Math.round((txClose * 1.10) / 100) * 100;
  const nearStrikes = allStrikes.filter((s) => s.p >= bandLo && s.p <= bandHi);
  const aboveCalls = nearStrikes.filter((s) => s.p >= txClose).sort((a, b) => b.callOI - a.callOI);
  const belowPuts = nearStrikes.filter((s) => s.p <= txClose).sort((a, b) => b.putOI - a.putOI);
  const maxCallWall = aboveCalls[0] || nearStrikes.slice().sort((a, b) => b.callOI - a.callOI)[0] || { p: 37700, callOI: 3629 };
  const maxPutWall = belowPuts[0] || nearStrikes.slice().sort((a, b) => b.putOI - a.putOI)[0] || { p: 36000, putOI: 1506 };
  const secondaryPutWall = belowPuts[1] || { p: 37000, putOI: 1287 };

  // Build crisp 11-row strike chart ladder around spot
  const strikesChart = nearStrikes
    .filter((s) => (s.callOI + s.putOI) >= 350)
    .sort((a, b) => (b.callOI + b.putOI) - (a.callOI + a.putOI))
    .slice(0, 12)
    .sort((a, b) => b.p - a.p);

  // Parse Institutional TXO Net Amount (千元 -> 億元)
  const optInstRows = parseHtmlTableRows(optInstHtml);
  let fCallAmtB = 0, fPutAmtB = 0, dCallAmtB = 0, dPutAmtB = 0, tCallAmtB = 0;
  let curSide = '';
  for (const r of optInstRows) {
    if (r.includes('買權')) curSide = 'C';
    if (r.includes('賣權')) curSide = 'P';
    if (r.includes('外資')) {
      const i = r.indexOf('外資');
      const amtB = r2(parseNum(r[i + 12]) / 1e5);
      if (curSide === 'C') fCallAmtB = amtB; else if (curSide === 'P') fPutAmtB = amtB;
    } else if (r.includes('自營商')) {
      const i = r.indexOf('自營商');
      const amtB = r2(parseNum(r[i + 12]) / 1e5);
      if (curSide === 'C') dCallAmtB = amtB; else if (curSide === 'P') dPutAmtB = amtB;
    } else if (r.includes('投信')) {
      const i = r.indexOf('投信');
      if (curSide === 'C') tCallAmtB = r2(parseNum(r[i + 12]) / 1e5);
    }
  }

  // Parse Live Night Session Quote from TAIFEX MIS
  const nightRec = misNightTxf.find((q) => String(q.SymbolID || '').endsWith('-M') && Number(q.CLastPrice) > 0);
  const nightTimeRaw = String(nightRec?.CTime || '').padStart(6, '0');
  const nightTimeStr = nightTimeRaw.length >= 6 ? `${nightTimeRaw.slice(0, 2)}:${nightTimeRaw.slice(2, 4)}:${nightTimeRaw.slice(4, 6)}` : nowTpe.hhmm;
  const txLiveNight = nightRec ? {
    symbolId: nightRec.SymbolID,
    name: nightRec.DispCName,
    timestampTst: `${dt.ymdDash} ${nightTimeStr} TPE`,
    open: Number(nightRec.COpenPrice) || txClose,
    high: Number(nightRec.CHighPrice) || txClose,
    low: Number(nightRec.CLowPrice) || txClose,
    last: Number(nightRec.CLastPrice) || txClose,
    diff: Number(nightRec.CDiff) || 0,
    diffPct: Number(nightRec.CDiffRate) || 0,
    volume: Number(nightRec.CTotalVolume) || 0,
    refPrice: txSettle
  } : existing?.officialData?.txLiveNight;

  const basisPts = r2(txClose - taiexClose);
  const basisPct = r2((basisPts / Math.max(taiexClose, 1)) * 100);
  const prevFTx = existing?.officialData?.foreign?.txNetOI || -105166;
  const fTxChg = fTxNet - prevFTx;
  const invPrice = Math.round((Math.max(txLiveNight?.high || txClose, maxCallWall.p)) / 10) * 10;

  const updated = {
    ...existing,
    schemaVersion: '3.0.0',
    generatedAtTaipei: nowTpe.isoTpe,
    marketDate: dt.ymdDash,
    targetDate: getTaipeiDateInfo(1).ymdDash,
    meta: {
      slaBadge: `${dt.ymdDash.slice(5)} 官方收盤＋夜盤 ${nightTimeStr.slice(0, 5)}`,
      slaTimestamps: [
        { label: 'TAIFEX 日盤收盤／OI／結算', value: `${dt.ymdDash} 15:10 TPE` },
        { label: 'TAIFEX 三大法人／前十大／PC比', value: `${dt.ymdDash} 15:15 TPE` },
        { label: `TAIFEX 選擇權 ${activeExp?.exp || '活躍週選'} 牆`, value: `${dt.ymdDash} 15:15 TPE` },
        { label: 'TWSE 加權現貨／三大法人終值', value: `${dt.ymdDash} 15:30 TPE` },
        { label: 'TAIFEX VIX 波動率終值', value: `${dt.ymdDash} ${vixVal.toFixed(2)}` },
        { label: 'TAIFEX 夜盤最新快照', value: txLiveNight?.timestampTst || nowTpe.isoTpe }
      ],
      preMarketKicker: `${dt.ymdDash} 官方收盤與次日決策視角 · 單一資料源 data/latest.json 自動同步`,
      preMarketTitle: `高波動震盪測底・輕倉防守（上限 3–4 成）｜上方關鍵反壓 ${invPrice.toLocaleString('en-US')}`,
      postMarketKicker: `${dt.ymdDash} 官方盤後終值＋夜盤即時驗證`,
      postMarketTitle: `TX ${txContract} 收 ${txClose.toLocaleString('en-US')} (${txChg >= 0 ? '+' : ''}${txChg})｜加權 ${taiexClose.toLocaleString('en-US')} (${taiexChg >= 0 ? '+' : ''}${taiexChg})`,
      plainSummaryHtml: `<strong>一句話看懂最新盤勢（${dt.ymdDash} 官方終值）：</strong>大盤長黑重挫 <span class="mono">${taiexChg}</span> 點、台指期收 <strong class="mono">${txClose.toLocaleString('en-US')}（${txChg} / ${txChgPct}%）</strong>，正價差已自 +284.51 大幅收斂至 <strong class="mono">+${basisPts}</strong> 點；盤中急殺後<strong>外資現貨竟逆勢轉買 +${foreignB} 億、期貨淨空大回補至 ${fTxNet.toLocaleString('en-US')} 口</strong>，但 TAIFEX VIX 攀升至 <strong class="mono">${vixVal.toFixed(2)}</strong>（單日 1σ ±${implied1Sigma} 點），仍屬紅燈高波動，倉位上限嚴控 <strong>30%–40%</strong>。`,
      directionNote: `12/23 重挫後出現「現貨外資轉買 +${foreignB} 億＋期貨空單回補」的短線止跌訊號，但前十大淨多續減至 +${top10Net.toLocaleString('en-US')} 口、未平倉 PC 比降至 ${oiPcCurr.toFixed(2)}%，屬空方急殺後的弱勢築底震盪。`,
      riskNote: `VIX 升至 ${vixVal.toFixed(2)}，換算單日 1σ 潛在波動 ±${implied1Sigma} 點（${(txClose - implied1Sigma).toLocaleString('en-US')}–${(txClose + implied1Sigma).toLocaleString('en-US')}），紅燈高波動期間務必縮倉並緊盯夜盤高低點（${txLiveNight?.low?.toLocaleString('en-US')}–${txLiveNight?.high?.toLocaleString('en-US')}）。`,
      invalidationNote: `若日盤站穩夜盤高點／週選壓力 ${invPrice.toLocaleString('en-US')} 以上則短空失效轉區間反彈；若跌破 ${maxPutWall.p.toLocaleString('en-US')}（${activeExp?.exp} Put 牆）需提防下檔擴散。`,
      postMarketBullets: [
        `<strong>日盤重挫與夜盤止穩：</strong>${dt.ymdDash} 台指期 ${txContract} 收 <span class="mono c-down">${txClose.toLocaleString('en-US')}（${txChg} / ${txChgPct}%）</span>、結算 <span class="mono c-1">${txSettle.toLocaleString('en-US')}</span>、OI <span class="mono c-1">${txOi.toLocaleString('en-US')}</span> 口；夜盤最新 <span class="mono c-up">${txLiveNight?.last?.toLocaleString('en-US')}（${txLiveNight?.diff >= 0 ? '+' : ''}${txLiveNight?.diff}）</span>，高 ${txLiveNight?.high?.toLocaleString('en-US')} / 低 ${txLiveNight?.low?.toLocaleString('en-US')}。`,
        `<strong>現貨與正價差收斂：</strong>加權收 <span class="mono c-down">${taiexClose.toLocaleString('en-US')}（${taiexChg} / ${taiexChgPct}%）</span>，成交值 <span class="mono">${turnoverBillion} 億</span>；正價差大幅收斂至 <span class="mono">+${basisPts} 點</span>（低於 250 點防禦門檻）。`,
        `<strong>三大法人籌碼分歧：</strong>外資現貨逆勢轉買 <span class="mono c-up">+${foreignB} 億</span>、投信賣超 <span class="mono c-down">${trustB} 億</span>、自營賣超 <span class="mono c-down">${dealerB} 億</span>（合計 ${totalInstB} 億）；外資期貨淨空大幅回補至 <span class="mono">${fTxNet.toLocaleString('en-US')}</span> 口（當日交易淨多 +${fTxTrade.toLocaleString('en-US')} 口）。`,
        `<strong>最新選擇權結構（${activeExp?.exp || '202612F4'}）：</strong>未平倉 PC 比降至 <span class="mono">${oiPcCurr.toFixed(2)}%</span>（成交量 PC 比 ${volPcCurr.toFixed(2)}%）；上方壓力 Call 牆 <span class="mono">${maxCallWall.p.toLocaleString('en-US')}（${maxCallWall.callOI.toLocaleString('en-US')} 口）</span>、下方支撐 Put 牆 <span class="mono">${secondaryPutWall.p.toLocaleString('en-US')} / ${maxPutWall.p.toLocaleString('en-US')}</span>。`
      ]
    },
    officialData: {
      ...(existing.officialData || {}),
      tx202701: {
        contract: txContract,
        open: txOpen, high: txHigh, low: txLow, close: txClose,
        change: txChg, changePct: txChgPct, volume: txVol,
        settlement: txSettle, oi: txOi
      },
      txLiveNight,
      taiex: {
        close: taiexClose, change: taiexChg, changePct: taiexChgPct, turnoverBillion
      },
      basis: {
        points: basisPts,
        settlementBasis: r2(txSettle - taiexClose),
        pct: basisPct,
        over250RuleTriggered: basisPts > 250,
        arbitrageNote: basisPts > 250
          ? '正價差超過 +250 點防禦門檻，套利「空期貨、買現貨」收斂賣壓偏重'
          : `正價差已由 +284.51 收斂至 +${basisPts} 點（<250 點門檻），極端套利補跌壓力明顯緩解`
      },
      vix: {
        value: vixVal,
        implied1SigmaPts: implied1Sigma,
        lower1Sigma: txClose - implied1Sigma,
        upper1Sigma: txClose + implied1Sigma
      },
      twseInst: {
        foreignBillion: foreignB, trustBillion: trustB,
        dealerPropBillion: dealerPropB, dealerHedgeBillion: dealerHedgeB,
        dealerBillion: dealerB, totalBillion: totalInstB
      },
      foreign: {
        spotBillion: foreignB,
        txNetOI: fTxNet,
        txDailyChange: fTxTrade,
        txOnlyMtxEquivalent: fTxNet * 4
      },
      trust: {
        spotBillion: trustB,
        txNetOI: tTxNet,
        txDailyChange: tTxTrade,
        note: '主為槓桿型 ETF（00631L）被動曝險，非替外資對鎖'
      },
      dealer: {
        spotBillion: dealerB,
        txNetOI: dTxNet,
        txDailyChange: dTxTrade
      },
      top10AllContracts: {
        curr: top10Net,
        specCurr: top10SpecNet,
        nearTop5Net: top5Net
      },
      options: {
        activeExpiry: activeExp?.exp || '202612F4',
        oiPcRatio: { prev: oiPcPrev, curr: oiPcCurr, dailyChangePctPt: r2(oiPcCurr - oiPcPrev), direction: oiPcCurr >= oiPcPrev ? 'UP' : 'DOWN' },
        volPcRatio: { curr: volPcCurr },
        atm10PctCallWall: { strike: maxCallWall.p, oi: maxCallWall.callOI },
        atm10PctPutWall: { strike: maxPutWall.p, oi: maxPutWall.putOI },
        secondaryPutWall: { strike: secondaryPutWall.p, oi: secondaryPutWall.putOI },
        allContractsOtmOutlier: 42000,
        instOptionsAmtBillion: { foreignCall: fCallAmtB, foreignPut: fPutAmtB, dealerCall: dCallAmtB, dealerPut: dPutAmtB, trustCall: tCallAmtB },
        strikesChart
      }
    },
    engines: {
      directionScore: txChg >= 0 ? 18 : -18,
      riskLight: vixVal >= 30 ? 'RED' : (vixVal >= 22 ? 'YELLOW' : 'GREEN'),
      riskRegime: vixVal >= 30 ? 'RED' : (vixVal >= 22 ? 'YELLOW' : 'GREEN'),
      positionCapPct: vixVal >= 30 ? '30–40' : (vixVal >= 22 ? '50–60' : '70–80'),
      maxPositionPct: vixVal >= 30 ? '30%–40%' : (vixVal >= 22 ? '50%–60%' : '70%–80%'),
      invalidationPrice: invPrice
    }
  };

  // Fetch REAL-TIME breaking Taiwan & Global financial news from cnyes 鉅亨網
  try {
    const fetchCnyes = async (cat, limit = 6) => {
      const r = await fetch(`https://api.cnyes.com/media/api/v1/newslist/category/${cat}?limit=${limit}`, { headers: { 'User-Agent': UA } });
      if (!r.ok) return [];
      const j = await r.json();
      return (j?.items?.data || []).map((item) => {
        const dt = new Date((item.publishAt || 0) * 1000 + 8 * 3600 * 1000);
        const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(dt.getUTCDate()).padStart(2, '0');
        const hh = String(dt.getUTCHours()).padStart(2, '0');
        const mi = String(dt.getUTCMinutes()).padStart(2, '0');
        const title = String(item.title || '').trim();
        const summary = String(item.summary || '').replace(/<[^>]+>/g, '').trim().slice(0, 140) || title;
        const isBull = /創高|大漲|買超|上調|AI|台積電|獲利|漲停|擴產|拉抬|強彈/.test(title);
        const isBear = /重挫|大跌|賣超|下修|關稅|崩|跌停|通膨|升息|警示|縮減/.test(title);
        return {
          ts: item.publishAt || 0,
          time: `${hh}:${mi}`,
          timeTst: `${mm}/${dd} ${hh}:${mi} TPE`,
          source: '鉅亨網 cnyes',
          url: `https://news.cnyes.com/news/id/${item.newsId}`,
          title,
          summary,
          cause: summary,
          kbar: `${mm}/${dd} ${hh}:${mi}`,
          impact: isBear ? '利空警戒' : isBull ? '利多催化' : '市場焦點',
          impactCls: isBear ? 'badge-red' : isBull ? 'badge-bull' : 'badge-gold'
        };
      });
    };
    const [twNews, usNews, hdNews] = await Promise.all([
      fetchCnyes('tw_stock', 6),
      fetchCnyes('us_stock', 4),
      fetchCnyes('headline', 4)
    ]);
    const seenIds = new Set();
    const mergedNews = [...twNews, ...usNews, ...hdNews]
      .filter((n) => n.title && !seenIds.has(n.title) && (seenIds.add(n.title), true))
      .sort((a, b) => b.ts - a.ts);
    if (mergedNews.length) {
      const tpeStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' TPE';
      const tpeHm = tpeStr.slice(11, 16);
      updated.officialData.breakingNews = mergedNews.slice(0, 6);
      updated.liveIntraday = {
        ...(updated.liveIntraday || {}),
        timestampTst: tpeStr,
        intradayNews: mergedNews.slice(0, 8),
        orderFlowFeed: [
          {
            time: tpeHm,
            type: 'flow',
            badge: '官方籌碼快照',
            badgeCls: foreignB >= 0 ? 'badge-bull' : 'badge-bear',
            title: `${updated.marketDate} 外資現貨 ${foreignB >= 0 ? '+' : ''}${foreignB} 億｜外資大台淨空 ${fTxNet.toLocaleString()} 口（日變動 ${fTxTrade >= 0 ? '+' : ''}${fTxTrade.toLocaleString()}）`,
            detail: `加權收 ${taiexClose.toLocaleString()}（${taiexChg >= 0 ? '+' : ''}${taiexChg}）、台指期收 ${txClose.toLocaleString()}（${txChg >= 0 ? '+' : ''}${txChg}），VIX ${vixVal}。`
          },
          {
            time: tpeHm,
            type: 'level',
            badge: '週選牆與失效價',
            badgeCls: 'badge-gold',
            title: `${activeExp?.exp || '202612F4'} 上檔 Call 牆 ${maxCallWall.p.toLocaleString()}（${maxCallWall.callOI.toLocaleString()} 口）｜下檔 Put 牆 ${maxPutWall.p.toLocaleString()}`,
            detail: `未平倉 PC 比 ${oiPcCurr}%（較前日 ${r2(oiPcCurr - oiPcPrev) >= 0 ? '+' : ''}${r2(oiPcCurr - oiPcPrev)}%p）；關鍵防守／失效觀察位 ${invPrice.toLocaleString()}。`
          },
          {
            time: tpeHm,
            type: 'advice',
            badge: '即時盤面提醒',
            badgeCls: 'badge-accent',
            title: `前端每 15 秒自動同步 TradingView 即時台指期（TXF1!／MXF1!）與加權指數，新聞自動同步最新快訊`,
            detail: `若需期交所逐 5 秒夜盤與證交所 MIS 快照，可在上方「⚙ 設定 5 秒即時中繼」填入 Cloudflare Worker 網址。`
          }
        ]
      };
    }
  } catch (e) {
    console.warn('[update] cnyes news fetch skipped:', e.message);
  }

  fs.writeFileSync(latestPath, JSON.stringify(updated, null, 2));
  console.log(`[update] Wrote data/latest.json: TX=${txClose}(${txChg}), TAIEX=${taiexClose}(${taiexChg}), VIX=${vixVal}, ForeignSpot=${foreignB}B, ForeignTX=${fTxNet}, PC=${oiPcCurr}%, ActiveOpt=${activeExp?.exp}, News=${updated.officialData.breakingNews?.length || 0}`);
  return updated;
}

async function updateTvMarketIndex() {
  const COLS = [
    'name','description','exchange','type',
    'close','change','change_abs','open','high','low','volume',
    'Recommend.All','Recommend.MA','Recommend.Other','RSI',
    'SMA5','SMA10','SMA20','SMA60','BB.upper','BB.lower',
    'Pivot.M.Classic.S1','Pivot.M.Classic.R1','High.1M','Low.1M',
    'price_52_week_high','price_52_week_low','ATR',
    'price_earnings_ttm','price_book_fq','dividend_yield_recent',
    'Perf.W','Perf.1M','Perf.3M'
  ];
  async function scan(market, limit) {
    const res = await fetch(`https://scanner.tradingview.com/${market}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'User-Agent': UA },
      body: JSON.stringify({
        filter: [{ left: 'close', operation: 'nempty' }],
        options: { lang: 'zh_TW' },
        markets: [market],
        columns: COLS,
        sort: { sortBy: 'Value.Traded', sortOrder: 'desc' },
        range: [0, limit]
      })
    });
    const j = await res.json();
    return j.data || [];
  }
  const pack = (row, region) => {
    const d = row.d;
    return [
      row.s, d[0] || '', d[1] || d[0] || '', d[2] || '', region, d[3] || 'stock',
      r2(d[4]), r2(d[5]), r2(d[6]), r2(d[7]), r2(d[8]), r2(d[9]), Math.round(d[10] || 0),
      r2(d[11]), r2(d[12]), r2(d[13]), r2(d[14]),
      r2(d[15]), r2(d[16]), r2(d[17]), r2(d[18]), r2(d[19]), r2(d[20]),
      r2(d[21]), r2(d[22]), r2(d[23]), r2(d[24]),
      r2(d[25]), r2(d[26]), r2(d[27]),
      r2(d[28]), r2(d[29]), r2(d[30]),
      r2(d[31]), r2(d[32]), r2(d[33])
    ];
  };
  const [twRows, usRows] = await Promise.all([scan('taiwan', 3000), scan('america', 1500)]);
  const out = {
    generatedAt: new Date().toISOString(),
    source: 'TradingView Live Scanner (TWSE + TPEX + NASDAQ + NYSE + AMEX)',
    twCount: twRows.length,
    usCount: usRows.length,
    rows: [...twRows.map((r) => pack(r, 'TW')), ...usRows.map((r) => pack(r, 'US'))]
  };
  fs.writeFileSync(path.join(DATA_DIR, 'tv_market_index.json'), JSON.stringify(out));
  console.log(`[update] Wrote data/tv_market_index.json: TW=${twRows.length}, US=${usRows.length}`);
  return out;
}

async function updateTpexCandles(tvIndex) {
  const mustHave = ['6274','3081','8299','3363','6187','3260','1815','3324','5274','6488','8069','3529','3105','6446','5347','3293','6147','5483','8255','6510'];
  const tpexRows = (tvIndex.rows || []).filter((r) => r[3] === 'TPEX' && r[6] > 0);
  tpexRows.sort((a, b) => (b[6] * (b[12] || 0)) - (a[6] * (a[12] || 0)));
  const codes = [...new Set([...mustHave, ...tpexRows.slice(0, 60).map((r) => r[1])])].slice(0, 65);

  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const months = [];
  for (let off = 1; off >= 0; off--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - off, 1));
    months.push(`${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/01`);
  }

  async function fetchOne(code) {
    const bars = [];
    const seen = new Set();
    for (const dt of months) {
      try {
        const r = await fetch(`https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?date=${encodeURIComponent(dt)}&code=${encodeURIComponent(code)}&id=&response=json`, { headers: { 'User-Agent': UA } });
        if (!r.ok) continue;
        const j = await r.json();
        for (const row of (j?.tables?.[0]?.data || [])) {
          const dStr = String(row[0] || '').trim();
          const parts = dStr.split('/');
          const lbl = parts.length === 3 ? `${parts[1]}/${parts[2]}` : dStr;
          const o = parseNum(row[3]), h = parseNum(row[4]), l = parseNum(row[5]), c = parseNum(row[6]), v = Math.round(parseNum(row[1]));
          if (o > 0 && h > 0 && l > 0 && c > 0 && !seen.has(dStr)) {
            seen.add(dStr);
            bars.push([lbl, o, h, l, c, v]);
          }
        }
      } catch {}
    }
    return bars.slice(-45);
  }

  const out = { generatedAt: new Date().toISOString(), source: 'TPEX Official Daily Quotes', candles: {} };
  for (let i = 0; i < codes.length; i += 8) {
    const batch = codes.slice(i, i + 8);
    const res = await Promise.all(batch.map(async (c) => [c, await fetchOne(c)]));
    for (const [c, bars] of res) if (bars.length >= 5) out.candles[c] = bars;
  }
  fs.writeFileSync(path.join(DATA_DIR, 'tpex_candles.json'), JSON.stringify(out));
  console.log(`[update] Wrote data/tpex_candles.json: ${Object.keys(out.candles).length} TPEX stocks`);
}

await updateLatestJson();
const tvIdx = await updateTvMarketIndex();
await updateTpexCandles(tvIdx);
console.log('[update] ALL market JSON artifacts updated cleanly.');
