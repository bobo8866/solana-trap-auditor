import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calcSlippagePct, quickAssessPool, runDeepAudit } from './auditor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(path.join(__dirname, 'public'));

function loadApiKey() {
  if (process.env.CG_API_KEY) return process.env.CG_API_KEY.trim();
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const m = fs.readFileSync(envPath, 'utf8').match(/^CG_API_KEY=(.+)$/m);
    if (m) return m[1].split('#')[0].trim().replace(/^['"]|['"]$/g, '');
  }
  return '';
}

const API_KEY = loadApiKey();
if (!API_KEY) {
  console.error('Missing CG_API_KEY in .env or environment.');
  process.exit(1);
}

const PORT = Number(process.env.PORT || 8895);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const RATE_LIMIT_HEAVY = Number(process.env.RATE_LIMIT_HEAVY || 40);
const RATE_LIMIT_LIGHT = Number(process.env.RATE_LIMIT_LIGHT || 120);
const RATE_WINDOW_MS = 60000;
const SOL_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const CG_BASE = 'https://pro-api.coingecko.com/api/v3';
const CG_HEADERS = { 'x-cg-pro-api-key': API_KEY, accept: 'application/json' };

const SOL_RPCS = [
  process.env.SOLANA_RPC_URL,
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
].filter(Boolean);

const STABLE_MINTS = new Map([
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', { symbol: 'USDC', name: 'USD Coin', priceUsd: 1 }],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', { symbol: 'USDT', name: 'Tether USD', priceUsd: 1 }],
  ['So11111111111111111111111111111111111111112', { symbol: 'wSOL', name: 'Wrapped SOL', priceUsd: null }],
]);

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

// --- Per-IP Sliding Window Rate Limiter ---
const rateBuckets = new Map();
function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(req, bucket, limit) {
  const ip = getClientIp(req);
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  let hits = rateBuckets.get(key) || [];
  hits = hits.filter((ts) => ts > cutoff);
  if (hits.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((hits[0] + RATE_WINDOW_MS - now) / 1000));
    rateBuckets.set(key, hits);
    return { allowed: false, limit, remaining: 0, retryAfterSec };
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 2000) {
    for (const [k, arr] of rateBuckets) {
      if (!arr.length || arr[arr.length - 1] <= cutoff) rateBuckets.delete(k);
    }
    while (rateBuckets.size > 5000) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
  }
  return { allowed: true, limit, remaining: Math.max(0, limit - hits.length), retryAfterSec: 0 };
}

// --- TTL Memory Cache ---
const cache = new Map();
function getCache(k) {
  const hit = cache.get(k);
  if (!hit) return null;
  if (Date.now() > hit.exp) { cache.delete(k); return null; }
  return hit.val;
}
function setCache(k, val, ttlMs = 60000) {
  cache.set(k, { val, exp: Date.now() + ttlMs });
  if (cache.size > 500) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
}

async function cgFetch(apiPath, ttlMs = 60000) {
  const cached = getCache(apiPath);
  if (cached) return cached;
  const res = await fetch(CG_BASE + apiPath, {
    headers: CG_HEADERS,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`CG ${res.status}: ${txt.slice(0, 180)}`);
  }
  const data = await res.json();
  setCache(apiPath, data, ttlMs);
  return data;
}

async function solRpc(method, params, timeoutMs = 4500) {
  let lastErr = null;
  for (const rpcUrl of SOL_RPCS) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'RPC error');
      return json.result;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All Solana RPC endpoints failed');
}

function mapIncluded(included = []) {
  const m = new Map();
  for (const item of included) {
    if (item?.id) m.set(item.id, item);
  }
  return m;
}

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    ...SEC_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStatic(reqPath, res) {
  let decoded;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400, SEC_HEADERS).end('Bad request');
    return;
  }
  const clean = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, clean);
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SEC_HEADERS).end('Forbidden');
    return;
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404, SEC_HEADERS).end('Not found');
    return;
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    ...SEC_HEADERS,
    'content-type': MIME[ext] || 'application/octet-stream',
  });
  const stream = fs.createReadStream(full);
  stream.on('error', () => { if (!res.headersSent) res.writeHead(500, SEC_HEADERS); res.end(); });
  stream.pipe(res);
}

async function handlePools(url, res, rlHeaders) {
  const sort = url.searchParams.get('sort') || 'h24_trending';
  const rawMin = Number(url.searchParams.get('min_liq') ?? 5000);
  const rawMax = Number(url.searchParams.get('max_liq') ?? 5000000);
  const minLiq = Number.isFinite(rawMin) && rawMin >= 0 ? Math.round(rawMin) : 5000;
  const maxLiq = Number.isFinite(rawMax) && rawMax > minLiq ? Math.round(rawMax) : Math.max(minLiq + 1000, 5000000);
  const allowedSort = new Set(['h24_trending', 'h24_volume_usd_desc', 'pool_created_at_desc', 'h24_tx_count_desc']);
  const safeSort = allowedSort.has(sort) ? sort : 'h24_trending';

  const qs = new URLSearchParams({
    page: '1',
    networks: 'solana',
    sort: safeSort,
    include: 'base_token,quote_token,dex',
    reserve_in_usd_min: String(minLiq),
    reserve_in_usd_max: String(maxLiq),
  });
  const raw = await cgFetch(`/onchain/pools/megafilter?${qs.toString()}`, 45000);
  const inc = mapIncluded(raw.included);
  let pools = (raw.data || []).map((p) => quickAssessPool(p, inc));
  if (url.searchParams.get('mode') === 'traps') {
    pools.sort((a, b) => b.quickRisk - a.quickRisk);
  }
  sendJson(res, 200, { pools, fetchedAt: new Date().toISOString() }, rlHeaders);
}

function rankPool(p) {
  const fakeReserve = p.ageHours !== null && p.ageHours < 48 && p.reserveUsd > 5000000 && p.vol24 < p.reserveUsd * 0.005;
  if (fakeReserve) return -1;
  const activeBonus = p.vol24 >= 10000 ? 1 : 0.05;
  const matureBonus = (p.ageHours === null || p.ageHours >= 48) ? 1.25 : 0.6;
  return (Math.min(p.reserveUsd, 50000000) * 0.75 + Math.min(p.vol24, 50000000) * 0.25) * activeBonus * matureBonus;
}

async function handleSearch(url, res, rlHeaders) {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return sendJson(res, 400, { error: 'Query is required' }, rlHeaders);

  const isSolAddr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q);
  if (isSolAddr) {
    try {
      const tokPools = await cgFetch(`/onchain/networks/solana/tokens/${q}/pools?page=1&include=base_token,quote_token,dex`, 45000);
      if (tokPools?.data?.length) {
        const inc = mapIncluded(tokPools.included);
        const all = tokPools.data.map((p) => quickAssessPool(p, inc));
        const baseMatches = all.filter((p) => p.tokenAddress === q).sort((a, b) => rankPool(b) - rankPool(a));
        const otherMatches = all.filter((p) => p.tokenAddress !== q).sort((a, b) => rankPool(b) - rankPool(a));
        const pools = [...baseMatches, ...otherMatches].slice(0, 8);
        return sendJson(res, 200, { pools, resolvedAs: 'token' }, rlHeaders);
      }
    } catch {}
    try {
      const onePool = await cgFetch(`/onchain/networks/solana/pools/${q}?include=base_token,quote_token,dex`, 45000);
      if (onePool?.data) {
        const inc = mapIncluded(onePool.included);
        return sendJson(res, 200, { pools: [quickAssessPool(onePool.data, inc)], resolvedAs: 'pool' }, rlHeaders);
      }
    } catch {}
  }

  const found = await cgFetch(`/onchain/search/pools?query=${encodeURIComponent(q)}&network=solana&include=base_token,quote_token,dex`, 45000);
  const inc = mapIncluded(found.included);
  const pools = (found.data || []).slice(0, 12).map((p) => quickAssessPool(p, inc));
  sendJson(res, 200, { pools, resolvedAs: 'search' }, rlHeaders);
}

async function handleAudit(url, res, rlHeaders) {
  const poolAddr = (url.searchParams.get('pool') || '').trim();
  if (!SOL_ADDR_RE.test(poolAddr)) {
    return sendJson(res, 400, { error: 'Valid Solana pool address required' }, rlHeaders);
  }

  const poolRaw = await cgFetch(`/onchain/networks/solana/pools/${poolAddr}?include=base_token,quote_token,dex`, 45000);
  const inc = mapIncluded(poolRaw.included);
  const poolSummary = quickAssessPool(poolRaw.data, inc);
  const tokenAddr = poolSummary.tokenAddress;
  if (!SOL_ADDR_RE.test(tokenAddr)) {
    return sendJson(res, 502, { error: 'Unable to resolve valid token mint from pool' }, rlHeaders);
  }

  const [ohlcvRes, holdersRes, hChartRes, tradersRes, mintRes] = await Promise.allSettled([
    cgFetch(`/onchain/networks/solana/pools/${poolAddr}/ohlcv/hour?limit=168`, 60000),
    cgFetch(`/onchain/networks/solana/tokens/${tokenAddr}/top_holders?holders=15`, 90000),
    cgFetch(`/onchain/networks/solana/tokens/${tokenAddr}/holders_chart?days=7`, 90000),
    cgFetch(`/onchain/networks/solana/tokens/${tokenAddr}/top_traders?traders=10`, 90000),
    solRpc('getAccountInfo', [tokenAddr, { encoding: 'jsonParsed' }], 3000),
  ]);

  const audit = runDeepAudit({
    poolSummary,
    ohlcvList: ohlcvRes.status === 'fulfilled' ? ohlcvRes.value?.data?.attributes?.ohlcv_list : [],
    holdersRaw: holdersRes.status === 'fulfilled' ? holdersRes.value?.data?.attributes?.holders : [],
    holdersChartRaw: hChartRes.status === 'fulfilled' ? hChartRes.value?.data?.attributes?.token_holders_list : [],
    tradersRaw: tradersRes.status === 'fulfilled' ? tradersRes.value?.data?.attributes?.traders : [],
    mintInfoRaw: mintRes.status === 'fulfilled' ? mintRes.value : null,
  });

  audit.endpointStatus = {
    ohlcv: ohlcvRes.status === 'fulfilled',
    topHolders: holdersRes.status === 'fulfilled',
    holdersChart: hChartRes.status === 'fulfilled',
    topTraders: tradersRes.status === 'fulfilled',
    mintAuth: mintRes.status === 'fulfilled',
  };

  sendJson(res, 200, audit, rlHeaders);
}

async function batchTokenPrices(mints) {
  const priceMap = new Map();
  const unique = [...new Set(mints)].slice(0, 90);
  const chunks = [];
  for (let i = 0; i < unique.length; i += 30) {
    chunks.push(unique.slice(i, i + 30));
  }
  const results = await Promise.allSettled(
    chunks.map((c) => cgFetch(`/onchain/simple/networks/solana/token_price/${c.join(',')}`, 60000))
  );
  let succeeded = false;
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const tp = r.value?.data?.attributes?.token_prices;
    if (!tp || typeof tp !== 'object') continue;
    succeeded = true;
    for (const [addr, val] of Object.entries(tp)) {
      const p = Number(val);
      if (Number.isFinite(p) && p > 0) {
        priceMap.set(addr, p);
        priceMap.set(addr.toLowerCase(), p);
      }
    }
  }
  return { priceMap, succeeded };
}

async function handleWallet(url, res, rlHeaders) {
  const address = (url.searchParams.get('address') || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return sendJson(res, 400, { error: 'Valid Solana wallet address required' }, rlHeaders);
  }

  const cacheKey = `wallet:v22:${address}`;
  const cached = getCache(cacheKey);
  if (cached) return sendJson(res, 200, cached, rlHeaders);

  const [balRes, splRes, spl22Res] = await Promise.allSettled([
    solRpc('getBalance', [address]),
    solRpc('getTokenAccountsByOwner', [address, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }]),
    solRpc('getTokenAccountsByOwner', [address, { programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }, { encoding: 'jsonParsed' }]),
  ]);

  if (balRes.status === 'rejected' && splRes.status === 'rejected' && spl22Res.status === 'rejected') {
    return sendJson(res, 503, { error: 'Solana RPC temporarily unavailable or rate-limited. Please retry.' }, rlHeaders);
  }

  const solBalance = balRes.status === 'fulfilled' ? (Number(balRes.value?.value || 0) / 1e9) : 0;
  const rawAccounts = [
    ...(splRes.status === 'fulfilled' ? (splRes.value?.value || []) : []),
    ...(spl22Res.status === 'fulfilled' ? (spl22Res.value?.value || []) : []),
  ];

  const byMint = new Map();
  for (const acc of rawAccounts) {
    const info = acc?.account?.data?.parsed?.info;
    const mint = info?.mint;
    const amt = Number(info?.tokenAmount?.uiAmount || 0);
    if (!mint || amt <= 0) continue;
    byMint.set(mint, (byMint.get(mint) || 0) + amt);
  }

  const allMints = [...byMint.entries()].map(([mint, amount]) => ({ mint, amount }));
  const stables = [];
  const candidates = [];
  for (const item of allMints) {
    if (STABLE_MINTS.has(item.mint) && STABLE_MINTS.get(item.mint).priceUsd === 1) {
      stables.push(item);
    } else {
      candidates.push(item);
    }
  }

  // Batch-price up to 90 SPL tokens first so we rank by REAL USD bag size and drop dust airdrops
  let toAudit = [];
  let selectionMethod = 'value-ranked-top8';
  let pricedCandidates = 0;

  if (candidates.length > 0) {
    const { priceMap, succeeded } = await batchTokenPrices(candidates.map((c) => c.mint));
    if (succeeded) {
      const valued = [];
      for (const c of candidates) {
        const px = priceMap.get(c.mint) ?? priceMap.get(c.mint.toLowerCase()) ?? 0;
        const estUsd = c.amount * px;
        if (px > 0) pricedCandidates++;
        if (estUsd >= 1) valued.push({ ...c, estUsd });
      }
      valued.sort((a, b) => b.estUsd - a.estUsd);
      toAudit = valued.slice(0, 8);
    } else {
      selectionMethod = 'fallback-first-8';
      toAudit = candidates.slice(0, 8);
    }
  }

  const poolChecks = await Promise.allSettled(
    toAudit.map((c) => cgFetch(`/onchain/networks/solana/tokens/${c.mint}/pools?page=1&include=base_token,quote_token,dex`, 60000))
  );

  const holdings = [];
  for (let i = 0; i < toAudit.length; i++) {
    const c = toAudit[i];
    const r = poolChecks[i];
    if (r.status !== 'fulfilled' || !r.value?.data?.length) continue;
    const inc = mapIncluded(r.value.included);
    const allPools = r.value.data.map((p) => quickAssessPool(p, inc));
    const baseMatches = allPools
      .filter((p) => p.tokenAddress === c.mint)
      .sort((a, b) => rankPool(b) - rankPool(a));
    const topPool = baseMatches[0];
    if (!topPool) continue;
    const bagUsd = c.amount * topPool.priceUsd;
    if (bagUsd < 1) continue;
    const personalSlipPct = calcSlippagePct(bagUsd, topPool.reserveUsd);
    holdings.push({
      mint: c.mint,
      poolAddress: topPool.poolAddress,
      symbol: topPool.symbol,
      pairName: topPool.pairName,
      amount: c.amount,
      priceUsd: topPool.priceUsd,
      bagUsd: Number(bagUsd.toFixed(2)),
      reserveUsd: topPool.reserveUsd,
      personalSlipPct,
      quickRisk: topPool.quickRisk,
      isDeepMature: topPool.isDeepMature,
      tags: topPool.tags,
    });
  }

  for (const s of stables) {
    const meta = STABLE_MINTS.get(s.mint);
    if (s.amount >= 1) {
      holdings.push({
        mint: s.mint,
        poolAddress: null,
        symbol: meta.symbol,
        pairName: meta.name,
        amount: s.amount,
        priceUsd: 1,
        bagUsd: Number(s.amount.toFixed(2)),
        reserveUsd: 1e9,
        personalSlipPct: 0.01,
        quickRisk: 0,
        isDeepMature: true,
        tags: ['STABLECOIN'],
      });
    }
  }

  holdings.sort((a, b) => b.bagUsd - a.bagUsd);
  const totalBagUsd = holdings.reduce((s, h) => s + h.bagUsd, 0);
  const highRiskUsd = holdings.filter((h) => h.quickRisk >= 50).reduce((s, h) => s + h.bagUsd, 0);
  const weightedRisk = totalBagUsd > 0
    ? Math.round(holdings.reduce((s, h) => s + (h.quickRisk * h.bagUsd), 0) / totalBagUsd)
    : 0;

  const payload = {
    address,
    solBalance: Number(solBalance.toFixed(4)),
    totalSplAccounts: allMints.length,
    pricedCandidates,
    scannedCount: holdings.length,
    selectionMethod,
    totalBagUsd: Number(totalBagUsd.toFixed(2)),
    highRiskUsd: Number(highRiskUsd.toFixed(2)),
    weightedRisk,
    holdings,
    scannedAt: new Date().toISOString(),
  };

  setCache(cacheKey, payload, 60000);
  sendJson(res, 200, payload, rlHeaders);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, version: '2.3.0', service: 'Solana Long-Tail Liquidity & Trap Auditor' });
    }

    if (url.pathname.startsWith('/api/')) {
      const isHeavy = url.pathname === '/api/audit' || url.pathname === '/api/wallet';
      const rl = checkRateLimit(req, isHeavy ? 'heavy' : 'light', isHeavy ? RATE_LIMIT_HEAVY : RATE_LIMIT_LIGHT);
      const rlHeaders = {
        'x-ratelimit-limit': String(rl.limit),
        'x-ratelimit-remaining': String(rl.remaining),
      };
      if (!rl.allowed) {
        return sendJson(res, 429, { error: 'Rate limit exceeded. Please retry shortly.' }, {
          ...rlHeaders,
          'retry-after': String(rl.retryAfterSec),
        });
      }
      if (url.pathname === '/api/pools') return await handlePools(url, res, rlHeaders);
      if (url.pathname === '/api/search') return await handleSearch(url, res, rlHeaders);
      if (url.pathname === '/api/audit') return await handleAudit(url, res, rlHeaders);
      if (url.pathname === '/api/wallet') return await handleWallet(url, res, rlHeaders);
      return sendJson(res, 404, { error: 'API endpoint not found' }, rlHeaders);
    }

    serveStatic(url.pathname, res);
  } catch (err) {
    console.error('[ERR]', err.message);
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Solana Trap Auditor v2.3.0 running at http://${HOST}:${PORT}`);
});
