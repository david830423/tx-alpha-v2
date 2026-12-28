/**
 * TX-ALPHA Cloudflare Worker — Exact-Second Post-Market Cron Trigger + 5s TAIFEX/TWSE Quote & News Relay
 *
 * Scheduled Cron Triggers (UTC -> Taipei UTC+8, Mon–Fri):
 *   - 50 22 * * 0-4  -> 06:50 TPE (Pre-market after night session)
 *   - 15 7  * * 1-5  -> 15:15 TPE (TAIFEX/TWSE official close, VIX, PC ratio, options walls)
 *   - 5  8  * * 1-5  -> 16:05 TPE (TWSE T86 + TPEx 3-Inst sector capital tide)
 *   - 25 8  * * 1-5  -> 16:25 TPE (Post-market safety backup if exchange publishes late)
 *   - 0  14 * * 1-5  -> 22:00 TPE (US open + Taiwan night session)
 *
 *   Each Cron Trigger immediately fires GitHub Actions `workflow_dispatch` (1–3s latency,
 *   eliminating GitHub Actions native `schedule` 15–60 min queue delays!).
 *
 * HTTP Endpoints:
 *   GET  /api/quotes?tw=2330,2454 -> Unified 5s TAIFEX (TX/MXF) + TWSE/TPEX quotes (used by TX-ALPHA Tab 1)
 *   GET  /api/futures             -> TAIFEX TXF & MXF Day + Night Session quotes (5s cache)
 *   GET  /api/stock?symbols=2330  -> TWSE / TPEX MIS intraday quotes (5s cache)
 *   GET  /api/news                -> Real-time cnyes (鉅亨網) Taiwan & US breaking news CORS relay
 *   POST /api/trigger-sync        -> Manually trigger GitHub Actions sync (requires Bearer SYNC_ADMIN_KEY)
 *   GET  /api/health              -> Worker status, Cron schedule & Taipei clock
 *
 * Required Cloudflare Secret (for Cron Trigger):
 *   npx wrangler secret put GITHUB_DISPATCH_TOKEN
 *   (Fine-grained GitHub PAT with `Actions: Read and write` on david830423/tx-alpha-v2)
 *
 * Compliance / ToS Notice:
 *   TAIFEX (mis.taifex.com.tw) & TWSE (mis.twse.com.tw) public quote endpoints are intended
 *   for personal/non-commercial viewing (~5s snapshot). Before commercial redistribution,
 *   verify exchange Terms of Use or switch upstream to licensed APIs (Fugle / SinoPac Shioaji).
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json; charset=utf-8'
};

const CRON_LABELS = {
  '50 22 * * 0-4': '06:50 TPE 盤前夜盤收盤同步',
  '15 7 * * 1-5': '15:15 TPE 盤後官方收盤／期權／VIX 同步',
  '5 8 * * 1-5': '16:05 TPE 證交所 T86＋櫃買三大法人板塊潮汐同步',
  '25 8 * * 1-5': '16:25 TPE 盤後資料補抓保險同步',
  '0 14 * * 1-5': '22:00 TPE 美股開盤＋台指夜盤同步'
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

/**
 * Dispatch GitHub Actions workflow immediately via GitHub REST API (zero cron queue lag).
 */
export async function dispatchGitHubSync(env, { source = 'cloudflare-cron', cronExpr = 'manual' } = {}) {
  const token = env.GITHUB_DISPATCH_TOKEN;
  const owner = env.GITHUB_OWNER || 'david830423';
  const repo = env.GITHUB_REPO || 'tx-alpha-v2';
  const workflow = env.GITHUB_WORKFLOW || 'daily-update.yml';
  const ref = env.GITHUB_REF || 'main';
  const tpe = getTaipeiInfo();

  if (!token) {
    return {
      ok: false,
      status: 500,
      error: 'Missing GITHUB_DISPATCH_TOKEN secret. Run: npx wrangler secret put GITHUB_DISPATCH_TOKEN',
      triggeredAt: tpe.isoTpe
    };
  }

  const endpoint = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'TX-ALPHA-Cloudflare-Cron/1.0',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      ref,
      inputs: {
        trigger_source: `${source} (${CRON_LABELS[cronExpr] || cronExpr})`,
        triggered_at_tpe: tpe.isoTpe
      }
    })
  });

  if (res.status === 204) {
    return {
      ok: true,
      status: 204,
      message: `Dispatched ${owner}/${repo}/${workflow}@${ref}`,
      cronExpr,
      label: CRON_LABELS[cronExpr] || cronExpr,
      triggeredAt: tpe.isoTpe
    };
  }
  const errText = await res.text().catch(() => '');
  return {
    ok: false,
    status: res.status,
    error: errText.slice(0, 300) || `GitHub API returned HTTP ${res.status}`,
    cronExpr,
    triggeredAt: tpe.isoTpe
  };
}

async function fetchTaifexList(marketType, cid = 'TXF') {
  const res = await fetch('https://mis.taifex.com.tw/futures/api/getQuoteList', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Referer: 'https://mis.taifex.com.tw/futures/',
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

async function handleStocks(rawSymbols = '2330') {
  const list = String(rawSymbols || '2330').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 20);
  const exCh = list.flatMap((code) => {
    if (code.includes('_')) return [code.toLowerCase()];
    return [`tse_${code}.tw`, `otc_${code}.tw`];
  }).join('|');

  const res = await fetch(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`, {
    headers: {
      Referer: 'https://mis.twse.com.tw/stock/fibest.jsp',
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

async function handleUnifiedQuotes(url) {
  const twParam = url.searchParams.get('tw') || '2330,2454,2308,2317,2382';
  const [fut, stk] = await Promise.all([handleFutures(), handleStocks(twParam)]);
  const stockMap = {};
  for (const q of (stk.quotes || [])) {
    stockMap[q.code] = {
      name: q.name,
      price: q.last,
      change: q.diff,
      changePct: q.diffPct,
      high: q.high,
      low: q.low,
      time: q.time ? `${q.time} TPE` : stk.fetchedAt,
      source: `Cloudflare Worker → ${q.exch} MIS`
    };
  }
  return {
    ok: true,
    fetchedAtTaipei: fut.fetchedAt,
    futures: {
      activeSession: fut.activeSession,
      tx: fut.tx.active,
      mxf: fut.mxf.active,
      spot: fut.spot
    },
    stocks: stockMap
  };
}

async function handleCnyesNews() {
  const fetchCat = async (cat, limit = 6) => {
    const r = await fetch(`https://api.cnyes.com/media/api/v1/newslist/category/${cat}?limit=${limit}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TX-ALPHA-Relay/1.0)' }
    });
    if (!r.ok) return [];
    const j = await r.json();
    return (j?.items?.data || []).map((item) => {
      const dt = new Date((item.publishAt || 0) * 1000 + 8 * 3600 * 1000);
      const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(dt.getUTCDate()).padStart(2, '0');
      const hh = String(dt.getUTCHours()).padStart(2, '0');
      const mi = String(dt.getUTCMinutes()).padStart(2, '0');
      return {
        ts: item.publishAt || 0,
        timeTst: `${mm}/${dd} ${hh}:${mi} TPE`,
        title: String(item.title || '').trim(),
        summary: String(item.summary || '').replace(/<[^>]+>/g, '').trim().slice(0, 140),
        url: `https://news.cnyes.com/news/id/${item.newsId}`,
        source: '鉅亨網 cnyes'
      };
    });
  };
  const [tw, us, hd] = await Promise.all([fetchCat('tw_stock', 6), fetchCat('us_stock', 4), fetchCat('headline', 4)]);
  const seen = new Set();
  const items = [...tw, ...us, ...hd]
    .filter((n) => n.title && !seen.has(n.title) && (seen.add(n.title), true))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 12);
  return { ok: true, fetchedAtTaipei: getTaipeiInfo().isoTpe, items };
}

export default {
  // Exact-second Cloudflare Cron Trigger handler (fires GitHub Actions workflow_dispatch immediately!)
  async scheduled(controller, env, ctx) {
    const run = async () => {
      const result = await dispatchGitHubSync(env, {
        source: 'cloudflare-cron',
        cronExpr: controller.cron
      });
      console.log('[TX-ALPHA Cron]', JSON.stringify(result));
      if (!result.ok) {
        throw new Error(`Cron dispatch failed (${result.status}): ${result.error}`);
      }
    };
    ctx.waitUntil(run());
  },

  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/quotes') {
        const data = await handleUnifiedQuotes(url);
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=4' }
        });
      }
      if (url.pathname === '/api/futures') {
        const data = await handleFutures();
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=4' }
        });
      }
      if (url.pathname === '/api/stock') {
        const data = await handleStocks(url.searchParams.get('symbols') || '2330');
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=4' }
        });
      }
      if (url.pathname === '/api/news') {
        const data = await handleCnyesNews();
        return new Response(JSON.stringify(data), {
          headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=60' }
        });
      }
      if (url.pathname === '/api/trigger-sync' && request.method === 'POST') {
        if (env.SYNC_ADMIN_KEY) {
          const auth = request.headers.get('Authorization') || '';
          if (auth !== `Bearer ${env.SYNC_ADMIN_KEY}`) {
            return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
              status: 401,
              headers: CORS_HEADERS
            });
          }
        }
        const result = await dispatchGitHubSync(env, { source: 'manual-worker-api', cronExpr: 'manual' });
        return new Response(JSON.stringify(result), {
          status: result.ok ? 200 : 502,
          headers: CORS_HEADERS
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        service: 'TX-ALPHA Quote Relay & Exact Cron Trigger Worker',
        time: getTaipeiInfo().isoTpe,
        cronTokenConfigured: Boolean(env.GITHUB_DISPATCH_TOKEN),
        cronScheduleTaipei: Object.entries(CRON_LABELS).map(([cron, label]) => ({ cron, label })),
        endpoints: [
          'GET /api/quotes?tw=2330,2454',
          'GET /api/futures',
          'GET /api/stock?symbols=2330,2317',
          'GET /api/news',
          'POST /api/trigger-sync'
        ]
      }), { headers: CORS_HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        status: 502,
        headers: CORS_HEADERS
      });
    }
  }
};
