#!/usr/bin/env node
/**
 * TX-ALPHA — Official TWSE/TPEx Sector Capital Tide Fetcher (30-Day Institutional Replay)
 * Fetches REAL daily Three Major Institutional Investors (T86 + TPEx dailyTrade)
 * and REAL closing prices (MI_INDEX + TPEx otc) to compute exact NT$ Billion flows
 * across 24 curated Taiwan thematic/industry sectors + Foreign/Trust alignment badges.
 *
 * Incremental by default: loads existing data/sector_tide.json and only fetches missing
 * recent trading days (keeping the latest 25 trading days for smooth 1-month replay).
 *
 * Official public sources (for statistical display only, not investment advice):
 * - TWSE T86: https://www.twse.com.tw/rwd/zh/fund/T86
 * - TWSE MI_INDEX: https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX
 * - TPEx Insti: https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade
 * - TPEx OTC Close: https://www.tpex.org.tw/www/zh-tw/afterTrading/otc
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const OUT_FILE = path.join(DATA_DIR, 'sector_tide.json');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
};

export const SECTORS = [
  { id: 'foundry', name: '晶圓代工', hot: true, color: '#3b82f6', codes: ['2330', '2303', '5347', '6770', '3707', '3016'] },
  { id: 'ai_server', name: 'AI 伺服器組裝', hot: true, color: '#ef4444', codes: ['2317', '2382', '3231', '6669', '2356', '2376', '4938', '2324', '2357', '2353'] },
  { id: 'asic_ip', name: '客製 AI / ASIC', hot: true, color: '#f97316', codes: ['3661', '3443', '3035', '6643', '3529', '3228', '6531', '6533', '6223'] },
  { id: 'ic_design', name: 'IC 設計與邊緣 AI', hot: true, color: '#8b5cf6', codes: ['2454', '2379', '3034', '4961', '5274', '3014', '3545', '2401', '2458', '3227', '4968', '6415', '6756', '8016'] },
  { id: 'cowos_osat', name: 'CoWoS 與封測設備', hot: true, color: '#ec4899', codes: ['3711', '2449', '6239', '3374', '6515', '6147', '6257', '3131', '3583', '6187', '3680', '6640', '2467', '5443', '6196', '2404'] },
  { id: 'cpo_optics', name: '矽光子與 CPO', hot: true, color: '#06b6d4', codes: ['3081', '3363', '6442', '4979', '3163', '4908', '3450', '6451', '3234', '4977'] },
  { id: 'pcb_abf', name: 'PCB 與 ABF 載板', hot: true, color: '#14b8a6', codes: ['3037', '8046', '3189', '2368', '2313', '4958', '3044', '6191', '6269', '5469', '8155', '6153', '5349'] },
  { id: 'ccl_glass', name: 'CCL 銅箔與玻纖布', hot: true, color: '#eab308', codes: ['2383', '6274', '6213', '1815', '8358', '5340', '5475', '1802', '4989'] },
  { id: 'cooling', name: 'AI 液冷散熱與機殼', hot: true, color: '#0ea5e9', codes: ['3017', '3324', '2421', '3653', '6230', '8996', '8210', '6117', '2059', '6805', '3483'] },
  { id: 'power_conn', name: 'AI 電源與高速線束', hot: true, color: '#f59e0b', codes: ['2308', '2301', '3665', '3533', '6412', '3003', '6205', '3023', '6282'] },
  { id: 'memory', name: '記憶體與控制 IC', hot: true, color: '#10b981', codes: ['2408', '2344', '2337', '8299', '3260', '4967', '8271', '3006', '5289', '8150', '2451'] },
  { id: 'heavy_pwr', name: '重電能源與電網', hot: true, color: '#84cc16', codes: ['1519', '1503', '1513', '1514', '1609', '1605', '1608', '1618', '6806', '9958', '3708'] },
  { id: 'robotics', name: '機器人與自動化', hot: true, color: '#a855f7', codes: ['2049', '4576', '2359', '2360', '2395', '6414', '4562', '4540', '8234', '6215', '2464'] },
  { id: 'passive_wafer', name: '被動元件與矽晶圓', hot: true, color: '#6366f1', codes: ['2327', '2492', '6488', '5483', '3532', '6182', '2478', '3026', '6173', '2428'] },
  { id: 'financials', name: '金融保險與金控', hot: true, color: '#22c55e', codes: ['2881', '2882', '2891', '2886', '2884', '2892', '2885', '2880', '2887', '2890', '2883', '5880', '2801', '2834', '2812', '5876'] },
  { id: 'shipping_air', name: '航運與航空觀光', hot: true, color: '#0284c7', codes: ['2603', '2609', '2615', '2618', '2610', '2637', '2606', '2605', '2612'] },
  { id: 'network_sat', name: '網通與低軌衛星', hot: false, color: '#38bdf8', codes: ['2345', '5388', '6285', '3596', '2314', '3491', '2419', '3704', '6426', '3380'] },
  { id: 'optics_panel', name: '光學鏡頭與面板', hot: false, color: '#64748b', codes: ['3008', '3406', '2409', '3481', '8069', '3019', '4960', '6176', '6116'] },
  { id: 'telecom_def', name: '電信與高息防禦', hot: false, color: '#16a34a', codes: ['2412', '3045', '4904', '2912', '1216', '9910', '2207', '5904', '6505'] },
  { id: 'materials', name: '鋼鐵塑化與原物料', hot: false, color: '#78716c', codes: ['2002', '1301', '1303', '1326', '1101', '1102', '2027', '2014', '2105', '1402', '1907', '1314'] },
  { id: 'construction', name: '營建資產與租賃', hot: false, color: '#d97706', codes: ['2542', '2504', '2520', '2548', '2515', '5522', '5534', '5871', '9941', '2501', '2535'] },
  { id: 'biotech', name: '生技醫療與製藥', hot: false, color: '#db2777', codes: ['6446', '6472', '1795', '4743', '6547', '4128', '4162', '1760', '6657', '4746', '4105'] },
  { id: 'software_sec', name: '軟體資安與雲端', hot: false, color: '#7c3aed', codes: ['6690', '3029', '2453', '6112', '6214', '5203', '6752', '6140', '2468', '3138'] },
  { id: 'defense', name: '軍工航太與無人機', hot: false, color: '#475569', codes: ['2634', '8033', '5222', '2645', '4541', '3004', '8222', '2402', '6829'] }
];

function parseNum(v) {
  if (v == null) return 0;
  const s = String(v).replace(/,/g, '').replace(/[^\d.-]/g, '').trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function fetchJsonSafe(url, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i === retries) return null;
      await sleep(600 * (i + 1));
    }
  }
  return null;
}

async function fetchTradingDayData(isoDate) {
  const ymd = isoDate.replace(/-/g, '');
  const slash = isoDate.replace(/-/g, '/');

  // 1) Fetch TWSE T86 first to verify if it's a valid Taiwan trading day
  const t86 = await fetchJsonSafe(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${ymd}&selectType=ALLBUT0999&response=json`);
  if (!t86 || t86.stat !== 'OK' || !Array.isArray(t86.data) || t86.data.length < 200) {
    return null; // Holiday or data not yet published
  }

  // 2) Fetch TWSE MI_INDEX + TPEx Insti + TPEx OTC Close in parallel
  const [mi, tpexInst, tpexClose] = await Promise.all([
    fetchJsonSafe(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`),
    fetchJsonSafe(`https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=${slash}&id=&response=json`),
    fetchJsonSafe(`https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=${slash}&type=EW&response=json`)
  ]);

  const stockMap = new Map(); // code -> { code, name, mkt, close, chgPct, turnoverB, fB, tB, dB, totalB }

  // Parse TAIEX index from MI_INDEX table 0
  let taiexClose = null;
  let taiexChg = null;
  let taiexChgPct = null;
  if (mi && Array.isArray(mi.tables)) {
    const idxTbl = mi.tables.find((t) => Array.isArray(t.data) && t.data.some((r) => String(r[0]).includes('發行量加權股價指數')));
    if (idxTbl) {
      const row = idxTbl.data.find((r) => String(r[0]).includes('發行量加權股價指數'));
      if (row) {
        taiexClose = parseNum(row[1]);
        const sign = String(row[2]).includes('-') ? -1 : 1;
        taiexChg = sign * Math.abs(parseNum(row[3]));
        taiexChgPct = sign * Math.abs(parseNum(row[4]));
      }
    }
    const priceTbl = mi.tables.find((t) => Array.isArray(t.data) && t.data.length > 500);
    if (priceTbl) {
      for (const r of priceTbl.data) {
        const code = String(r[0] || '').trim();
        const close = parseNum(r[8]);
        if (!code || close <= 0) continue;
        const sign = String(r[9] || '').includes('-') ? -1 : String(r[9] || '').includes('+') ? 1 : 0;
        const chg = sign * Math.abs(parseNum(r[10]));
        const prev = close - chg;
        const chgPct = prev > 0 ? round2((chg / prev) * 100) : 0;
        const turnoverB = parseNum(r[4]) / 1e8;
        stockMap.set(code, {
          code,
          name: String(r[1] || '').trim(),
          mkt: 'TWSE',
          close,
          chgPct,
          turnoverB: round2(turnoverB),
          fB: 0,
          tB: 0,
          dB: 0,
          totalB: 0
        });
      }
    }
  }

  // Merge TWSE T86 shares * close / 1e8 -> exact NT$ Billion
  for (const r of t86.data) {
    const code = String(r[0] || '').trim();
    const st = stockMap.get(code);
    if (!st || st.close <= 0) continue;
    const fShares = parseNum(r[4]) + parseNum(r[7]);
    const tShares = parseNum(r[10]);
    const dShares = parseNum(r[11]);
    const totShares = parseNum(r[18]);
    st.fB = round2((fShares * st.close) / 1e8);
    st.tB = round2((tShares * st.close) / 1e8);
    st.dB = round2((dShares * st.close) / 1e8);
    st.totalB = round2((totShares * st.close) / 1e8);
  }

  // Parse TPEx OTC close
  const tpexPriceRows = tpexClose?.tables?.[0]?.data || [];
  for (const r of tpexPriceRows) {
    const code = String(r[0] || '').trim();
    const close = parseNum(r[2]);
    if (!code || close <= 0) continue;
    const chg = parseNum(r[3]);
    const prev = close - chg;
    const chgPct = prev > 0 ? round2((chg / prev) * 100) : 0;
    const turnoverB = parseNum(r[8]) / 1e8;
    stockMap.set(code, {
      code,
      name: String(r[1] || '').trim(),
      mkt: 'TPEX',
      close,
      chgPct,
      turnoverB: round2(turnoverB),
      fB: 0,
      tB: 0,
      dB: 0,
      totalB: 0
    });
  }

  // Merge TPEx Insti shares * close / 1e8
  const tpexInstRows = tpexInst?.tables?.[0]?.data || [];
  for (const r of tpexInstRows) {
    const code = String(r[0] || '').trim();
    const st = stockMap.get(code);
    if (!st || st.close <= 0) continue;
    const fShares = parseNum(r[10]);
    const tShares = parseNum(r[13]);
    const dShares = parseNum(r[22]);
    const totShares = parseNum(r[23]);
    st.fB = round2((fShares * st.close) / 1e8);
    st.tB = round2((tShares * st.close) / 1e8);
    st.dB = round2((dShares * st.close) / 1e8);
    st.totalB = round2((totShares * st.close) / 1e8);
  }

  // Aggregate by curated sectors
  const sectorRows = {};
  for (const sec of SECTORS) {
    let fB = 0, tB = 0, dB = 0, totalB = 0, turnoverB = 0;
    let pctSum = 0, pctCnt = 0;
    const members = [];

    for (const code of sec.codes) {
      const st = stockMap.get(code);
      if (!st) continue;
      fB += st.fB;
      tB += st.tB;
      dB += st.dB;
      totalB += st.totalB;
      turnoverB += st.turnoverB;
      pctSum += st.chgPct;
      pctCnt += 1;
      members.push({
        c: st.code,
        n: st.name,
        m: st.mkt === 'TPEX' ? 'OTC' : 'TW',
        p: st.close,
        ch: st.chgPct,
        f: st.fB,
        t: st.tB,
        d: st.dB,
        tot: st.totalB,
        tv: st.turnoverB
      });
    }
    members.sort((a, b) => Math.abs(b.tot) - Math.abs(a.tot));
    sectorRows[sec.id] = {
      f: round2(fB),
      t: round2(tB),
      d: round2(dB),
      tot: round2(totalB),
      tv: round2(turnoverB),
      avgChg: pctCnt ? round2(pctSum / pctCnt) : 0,
      top: members.slice(0, 8)
    };
  }

  // Detect Market-Wide Foreign/Trust Alignment Badges (土洋同買 / 土洋同賣 / 土洋對作) on curated + liquid stocks
  const liquidStocks = Array.from(stockMap.values()).filter((s) => /^\d{4}$/.test(s.code) && s.close > 0);
  const bothBuy = liquidStocks
    .filter((s) => s.fB >= 0.5 && s.tB >= 0.2)
    .sort((a, b) => (b.fB + b.tB) - (a.fB + a.tB))
    .slice(0, 10)
    .map((s) => ({ c: s.code, n: s.name, m: s.mkt === 'TPEX' ? 'OTC' : 'TW', p: s.close, ch: s.chgPct, f: s.fB, t: s.tB, tot: s.totalB }));

  const bothSell = liquidStocks
    .filter((s) => s.fB <= -0.5 && s.tB <= -0.2)
    .sort((a, b) => (a.fB + a.tB) - (b.fB + b.tB))
    .slice(0, 10)
    .map((s) => ({ c: s.code, n: s.name, m: s.mkt === 'TPEX' ? 'OTC' : 'TW', p: s.close, ch: s.chgPct, f: s.fB, t: s.tB, tot: s.totalB }));

  const clash = liquidStocks
    .filter((s) => (s.fB >= 1.0 && s.tB <= -0.5) || (s.fB <= -1.0 && s.tB >= 0.5))
    .sort((a, b) => (Math.abs(b.fB) + Math.abs(b.tB)) - (Math.abs(a.fB) + Math.abs(a.tB)))
    .slice(0, 10)
    .map((s) => ({ c: s.code, n: s.name, m: s.mkt === 'TPEX' ? 'OTC' : 'TW', p: s.close, ch: s.chgPct, f: s.fB, t: s.tB, tot: s.totalB }));

  return {
    date: isoDate,
    taiex: taiexClose ? { close: taiexClose, chg: round2(taiexChg || 0), chgPct: round2(taiexChgPct || 0) } : null,
    sectors: sectorRows,
    signals: { bothBuy, bothSell, clash }
  };
}

export async function runSectorTideUpdate({ targetDays = 22 } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let existingDays = new Map();
  if (fs.existsSync(OUT_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
      if (Array.isArray(prev.days)) {
        for (const d of prev.days) {
          if (d && d.date && d.sectors) existingDays.set(d.date, d);
        }
      }
    } catch (_) {}
  }

  // Generate candidate weekdays going back ~45 calendar days
  const candidates = [];
  for (let i = 0; i < 45; i++) {
    const dt = getTaipeiDateStr(i);
    if (isWeekday(dt)) candidates.push(dt);
  }

  const collected = new Map(existingDays);
  let fetchedCount = 0;

  for (const dt of candidates) {
    if (collected.size >= targetDays && collected.has(dt)) {
      continue;
    }
    // If we already have >= targetDays newer than dt, stop looking further back
    const sortedSoFar = Array.from(collected.keys()).sort().reverse();
    if (sortedSoFar.length >= targetDays && dt < sortedSoFar[targetDays - 1]) {
      break;
    }
    if (collected.has(dt)) continue;

    process.stdout.write(`[sector-tide] Fetching ${dt}... `);
    const dayObj = await fetchTradingDayData(dt);
    if (dayObj) {
      collected.set(dt, dayObj);
      fetchedCount++;
      console.log(`OK (TAIEX ${dayObj.taiex?.close ?? 'N/A'}, bothBuy=${dayObj.signals.bothBuy.length})`);
    } else {
      console.log('skip (holiday/not ready)');
    }
    await sleep(320);
  }

  // Sort chronologically ascending and keep latest 25 trading days
  const days = Array.from(collected.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-25);

  // Precompute 5-day cumulative total/foreign/trust for every day and sector
  for (let i = 0; i < days.length; i++) {
    const start = Math.max(0, i - 4);
    for (const sec of SECTORS) {
      let sum5 = 0, f5 = 0, t5 = 0;
      for (let j = start; j <= i; j++) {
        const s = days[j].sectors[sec.id];
        if (s) {
          sum5 += s.tot;
          f5 += s.f;
          t5 += s.t;
        }
      }
      const cur = days[i].sectors[sec.id];
      if (cur) {
        cur.tot5 = round2(sum5);
        cur.f5 = round2(f5);
        cur.t5 = round2(t5);
      }
    }
  }

  const payload = {
    schemaVersion: '1.0.0',
    generatedAtTaipei: new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC+8',
    source: 'TWSE 證交所 T86/MI_INDEX ＋ TPEx 櫃買中心三大法人官方公開資料（僅為統計呈現，不構成投資建議）',
    latestDate: days.length ? days[days.length - 1].date : null,
    totalTradingDays: days.length,
    sectorMeta: SECTORS.map(({ id, name, hot, color, codes }) => ({ id, name, hot, color, count: codes.length })),
    days
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(payload));
  console.log(`[sector-tide] Saved ${days.length} trading days (${fetchedCount} newly fetched) -> ${OUT_FILE} (${(fs.statSync(OUT_FILE).size / 1024).toFixed(1)} KB)`);
  return payload;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSectorTideUpdate({ targetDays: 22 }).catch((err) => {
    console.error('[sector-tide] Fatal error:', err);
    process.exit(1);
  });
}
