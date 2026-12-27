/**
 * TX-ALPHA Cloudflare Worker — TAIFEX Night/Day Futures & TWSE/TPEX Intraday Quote Relay
 *
 * Endpoints:
 *   GET /api/futures             -> TAIFEX TXF & MXF Day + Night Session quotes (5s cache)
 *   GET /api/stock?symbols=2330  -> TWSE / TPEX MIS intraday quotes (5s cache)
 *   GET /api/health              -> Relay status & Taipei clock
 *
 * Compliance / ToS Notice:
 *   TAIFEX (mis.taifex.com.tw) & TWSE (mis.twse.com.tw) public quote endpoints are intended
 *   for personal/non-commercial viewing and have ~5-second snapshot intervals. Before public
 *   commercial redistribution, verify TAIFEX/TWSE Terms of Use or switch the upstream adapter
 *   to a licensed broker/data API such as Fugle (developer.fugle.tw) or SinoPac Shioaji.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8'
};

function getTaipeiInfo() {
  const now = new Date();
  const tpe = new Date(now.getTime() + 8 * 3600 * 1000);
  const hh = tpe.getUTCHours();
  const mm = tpe.getUTCMinutes();
  const mins = hh * 60 + mm;
  const isNight = mins >= 15 * 60 || mins < 5 * 60;
  const isDay = mins >= 8 * 60 + 45 && mins <= 13 * 60 + 45;
  const isoTpe = tpe.toISOString().replace('T', ' ').slice(0, 19) + ' TPE';
  return { hh, mm, isNight, isDay, isoTpe };
}

async function fetchTaifexList(marketType, cid = 'TXF') {
  const res = await fetch('https://mis.taifex.com.tw/futures/api/getQuoteList', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Referer': 'https://mis.taifex.com.tw/futures/',
      'User-Agent': 'Mozilla/5.0 (compatible; TX-ALPHA-Relay/1.0)'
    },
    body: JSON.stringify({
      MarketType: String(marketType),
      SymbolType: 'F',
      KindID: '1',
      CID: cid,
      ExpireMonth: '',
      RowSize: '全部',
      PageNo: '',
      SortColumn: '',
      AscDesc: 'A'
    })
  });
  if (!res.ok) return [];
  const json = await res.json();
  return json?.RtData?.QuoteList || [];
}

function pickFrontContract(list, isNight) {
  const suffix = isNight ? '-M' : '-F';
  const rec = list.find((q) => String(q.SymbolID || '').endsWith(suffix) && Number(q.CLastPrice) > 0)
    || list.find((q) => Number(q.CLastPrice) > 0 && !String(q.SymbolID || '').endsWith('-S') && !String(q.SymbolID || '').endsWith('-P'));
  if (!rec) return null;
  const t = String(rec.CTime || '').padStart(6, '0');
  const fmtTime = t.length >= 6 ? `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : '';
  return {
    symbolId: rec.SymbolID,
    name: rec.DispCName,
    last: Number(rec.CLastPrice) || 0,
    diff: Number(rec.CDiff) || 0,
    diffPct: Number(rec.CDiffRate) || 0,
    open: Number(rec.COpenPrice) || 0,
    high: Number(rec.CHighPrice) || 0,
    low: Number(rec.CLowPrice) || 0,
    ref: Number(rec.CRefPrice) || 0,
    volume: Number(rec.CTotalVolume) || 0,
    date: rec.CDate || '',
    time: fmtTime
  };
}

async function handleFutures() {
  const tpe = getTaipeiInfo();
  const [dayTxf, nightTxf, dayMxf, nightMxf] = await Promise.all([
    fetchTaifexList(0, 'TXF'),
    fetchTaifexList(1, 'TXF'),
    fetchTaifexList(0, 'MXF'),
    fetchTaifexList(1, 'MXF')
  ]);
  const spotRec = dayTxf.find((q) => String(q.SymbolID || '') === 'TXF-S');
  const spot = spotRec ? {
    last: Number(spotRec.CLastPrice) || 0,
    diff: Number(spotRec.CDiff) || 0,
    diffPct: Number(spotRec.CDiffRate) || 0,
    time: String(spotRec.CTime || '').replace(/^(\d{2})(\d{2})(\d{2}).*$/, '$1:$2:$3'),
    date: spotRec.CDate || ''
  } : null;

  const txDay = pickFrontContract(dayTxf, false);
  const txNight = pickFrontContract(nightTxf, true);
  const mxfDay = pickFrontContract(dayMxf, false);
  const mxfNight = pickFrontContract(nightMxf, true);

  const activeSession = tpe.isNight && txNight ? 'night' : 'day';
  const activeTx = activeSession === 'night' ? (txNight || txDay) : (txDay || txNight);
  const activeMxf = activeSession === 'night' ? (mxfNight || mxfDay) : (mxfDay || mxfNight);

  return {
    ok: true,
    activeSession,
    sessionLabel: activeSession === 'night' ? '期交所夜盤（盤後交易時段）' : (tpe.isDay ? '期交所日盤（盤中）' : '期交所日盤收盤'),
    fetchedAt: tpe.isoTpe,
    source: 'TAIFEX 行情資訊網 (mis.taifex.com.tw)',
    isDelayed: false,
    delayLabel: '近即時（每 5 秒輪詢，非逐筆 Tick）',
    spot,
    tx: { active: activeTx, day: txDay, night: txNight },
    mxf: { active: activeMxf, day: mxfDay, night: mxfNight }
  };
}

async function handleStocks(url) {
  const raw = url.searchParams.get('symbols') || '2330';
  const list = raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 20);
  const exCh = list.flatMap((code) => {
    if (code.includes('_')) return [code.toLowerCase()];
    // Query both tse and otc so both TWSE and TPEX stocks resolve cleanly
    return [`tse_${code}.tw`, `otc_${code}.tw`];
  }).join('|');

  const res = await fetch(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`, {
    headers: {
      'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp',
      'User-Agent': 'Mozilla/5.0 (compatible; TX-ALPHA-Relay/1.0)'
    }
  });
  const json = res.ok ? await res.json() : { msgArray: [] };
  const tpe = getTaipeiInfo();
  const seen = new Set();
  const quotes = [];
  for (const r of (json.msgArray || [])) {
    if (!r.c || seen.has(r.c)) continue;
    const prev = Number(r.y) || 0;
    const last = Number(r.z) || Number((r.b || '').split('_')[0]) || Number((r.a || '').split('_')[0]) || prev;
    if (!(last > 0)) continue;
    seen.add(r.c);
    const diff = prev > 0 ? Number((last - prev).toFixed(2)) : 0;
    const diffPct = prev > 0 ? Number(((diff / prev) * 100).toFixed(2)) : 0;
    quotes.push({
      code: r.c,
      name: r.n || r.c,
      exch: r.ex === 'otc' ? 'TPEX' : 'TWSE',
      last,
      prev,
      diff,
      diffPct,
      open: Number(r.o) || last,
      high: Number(r.h) || last,
      low: Number(r.l) || last,
      volumeLots: Number(r.v) || 0,
      date: r.d || '',
      time: r.t || ''
    });
  }
  return {
    ok: true,
    fetchedAt: tpe.isoTpe,
    source: 'TWSE / TPEX 基本市況報導網站 (mis.twse.com.tw)',
    isDelayed: false,
    delayLabel: '官方近即時快照（約 5 秒更新）',
    quotes
  };
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/futures') {
        const data = await handleFutures();
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=4' }
        });
      }
      if (url.pathname === '/api/stock') {
        const data = await handleStocks(url);
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=4' }
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        service: 'TX-ALPHA Quote Relay Worker',
        time: getTaipeiInfo().isoTpe,
        endpoints: ['/api/futures', '/api/stock?symbols=2330,2317']
      }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        status: 502,
        headers: CORS_HEADERS
      });
    }
  }
};
