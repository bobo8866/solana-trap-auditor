const $ = (id) => document.getElementById(id);

const state = {
  sort: 'h24_trending',
  mode: 'default',
  pools: [],
  activePool: null,
  currentAudit: null,
  connectedWallet: null,
  auditSeq: 0,
  poolsAbort: null,
  charts: {},
};

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeHttpsUrl(url, fallback = '#') {
  const s = String(url || '').trim();
  return /^https:\/\//i.test(s) ? s : fallback;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    throw new Error(`Upstream HTTP ${res.status} (service starting or busy — please retry)`);
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtUsd(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${n.toFixed(2)}`;
}

function fmtPrice(v) {
  const n = Number(v) || 0;
  if (n === 0) return '$0';
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.001) return `$${n.toFixed(6)}`;
  return `$${n.toExponential(3)}`;
}

function shortAddr(a = '') {
  const s = String(a || '');
  return s.length > 12 ? `${s.slice(0, 5)}...${s.slice(-4)}` : s;
}

function toneClass(score) {
  if (score >= 70) return 'risk-extreme';
  if (score >= 50) return 'risk-high';
  if (score >= 30) return 'risk-caution';
  return 'risk-low';
}

function toneColor(score) {
  if (score >= 70) return '#ef4444';
  if (score >= 50) return '#f97316';
  if (score >= 30) return '#f59e0b';
  return '#22c55e';
}

function getChart(id) {
  if (!state.charts[id]) {
    state.charts[id] = echarts.init($(id));
  }
  return state.charts[id];
}

window.addEventListener('resize', () => {
  Object.values(state.charts).forEach((c) => c.resize());
});

function setTokenAvatar(imageUrl, symbol) {
  const img = $('tokImg');
  const avatar = $('tokAvatar');
  const letter = String(symbol || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  avatar.textContent = letter;

  img.onerror = () => {
    img.classList.add('hidden');
    avatar.classList.remove('hidden');
  };

  const safeUrl = safeHttpsUrl(imageUrl, '');
  if (safeUrl && !safeUrl.includes('missing.png')) {
    avatar.classList.add('hidden');
    img.classList.remove('hidden');
    img.src = safeUrl;
  } else {
    img.classList.add('hidden');
    avatar.classList.remove('hidden');
  }
}

async function loadPools() {
  if (state.poolsAbort) state.poolsAbort.abort();
  const controller = new AbortController();
  state.poolsAbort = controller;

  const [minLiq, maxLiq] = $('liqFilter').value.split(',');
  $('poolCount').textContent = 'Scanning Solana...';
  $('poolList').innerHTML = '<div class="muted" style="padding:16px">Fetching CoinGecko Megafilter...</div>';
  try {
    const qs = new URLSearchParams({ sort: state.sort, mode: state.mode, min_liq: minLiq, max_liq: maxLiq });
    const data = await fetchJson(`/api/pools?${qs}`, { signal: controller.signal });
    state.pools = data.pools || [];
    renderPoolList(state.pools);
    if (state.pools.length && !state.activePool) {
      selectPool(state.pools[0]);
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    $('poolList').innerHTML = `<div class="neg" style="padding:16px">Error: ${esc(err.message)}</div>`;
  }
}

function renderPoolList(pools) {
  $('poolCount').textContent = `${pools.length} pools`;
  if (!pools.length) {
    $('poolList').innerHTML = '<div class="muted" style="padding:16px">No pools matched filters.</div>';
    return;
  }
  $('poolList').innerHTML = '';
  for (const p of pools) {
    const hasDeep = Number.isFinite(p.deepScore);
    const shownScore = hasDeep ? p.deepScore : p.quickRisk;
    const badgeLabel = hasDeep ? `Audit ${shownScore}` : `Screen ${shownScore}`;
    const el = document.createElement('div');
    el.className = `pool-item ${state.activePool === p.poolAddress ? 'active' : ''}`;
    el.innerHTML = `
      <div class="pool-top">
        <span class="pool-name">${esc(p.pairName)}</span>
        <span class="risk-pill ${toneClass(shownScore)}">${esc(badgeLabel)}</span>
      </div>
      <div class="pool-metrics">
        <div><span>Liquidity</span><strong>${esc(fmtUsd(p.reserveUsd))}</strong></div>
        <div><span>24h Vol/Liq</span><strong>${esc(p.volLiq)}x</strong></div>
        <div><span>$5k Slip</span><strong class="${p.slip5k >= 5 ? 'neg' : ''}">${esc(p.slip5k)}%</strong></div>
      </div>
      ${p.tags?.length ? `<div class="pool-tags">${p.tags.map((t) => `<span class="mini-tag ${t === 'MATURE POOL' ? 'mature' : ''}">${esc(t)}</span>`).join('')}</div>` : ''}
    `;
    el.addEventListener('click', () => selectPool(p));
    $('poolList').appendChild(el);
  }
}

async function selectPool(p) {
  const reqId = ++state.auditSeq;
  state.activePool = p.poolAddress;
  renderPoolList(state.pools);
  $('auditContent').classList.add('hidden');
  $('auditLoading').classList.remove('hidden');
  $('auditLoading').textContent = `Running 4-dimension CoinGecko Analyst audit for ${p.pairName}...`;

  try {
    const qs = new URLSearchParams({ pool: p.poolAddress });
    const data = await fetchJson(`/api/audit?${qs}`);
    if (reqId !== state.auditSeq) return;
    state.currentAudit = data;

    // Sync exact deep audit score back to the scanner card so left & right match
    const match = state.pools.find((x) => x.poolAddress === p.poolAddress);
    if (match) {
      match.deepScore = data.score;
      renderPoolList(state.pools);
    }

    renderAudit(data);
  } catch (err) {
    if (reqId !== state.auditSeq) return;
    $('auditLoading').textContent = `Audit failed: ${err.message}`;
  }
}

function renderAudit(d) {
  $('auditLoading').classList.add('hidden');
  $('auditContent').classList.remove('hidden');

  const p = d.summary;
  const m = d.metrics;

  setTokenAvatar(p.imageUrl, p.symbol);

  $('tokPair').textContent = p.pairName;
  $('tokDex').textContent = p.dexName;
  if (p.isDeepMature) $('matureBadge').classList.remove('hidden');
  else $('matureBadge').classList.add('hidden');

  const vb = $('verdictBadge');
  vb.textContent = d.verdict;
  vb.className = `verdict-badge ${toneClass(d.score)}`;

  $('tokPrice').textContent = fmtPrice(p.priceUsd);
  $('tokChg24').textContent = `24h: ${p.chg24 >= 0 ? '+' : ''}${p.chg24.toFixed(1)}%`;
  $('tokChg24').className = p.chg24 >= 0 ? 'pos' : 'neg';
  $('tokAddr').textContent = `Mint: ${shortAddr(p.tokenAddress)} · Pool: ${shortAddr(p.poolAddress)}`;
  $('solscanLink').href = `https://solscan.io/token/${encodeURIComponent(p.tokenAddress)}`;

  $('scoreVal').textContent = d.score;
  $('scoreVal').style.color = toneColor(d.score);
  const scoreSubEl = document.querySelector('.score-sub');
  if (scoreSubEl) {
    scoreSubEl.textContent = d.coverage?.normalized
      ? `/ 100 (normalized · ${d.coverage.count}/4 dims indexed)`
      : '/ 100 (higher = riskier)';
  }

  $('kLiq').textContent = fmtUsd(p.reserveUsd);
  $('kFdvLiq').textContent = p.isDeepMature
    ? 'Multi-venue deep pool'
    : (p.fdvLiq ? `FDV/Liq: ${p.fdvLiq}x` : 'FDV: N/A');

  $('kSlip5').textContent = `${m.slip5k}%`;
  $('kSlip5').className = m.slip5k >= 5 ? 'neg' : 'pos';
  $('kSlip10').textContent = `$10k sell: ${m.slip10k}%`;

  $('kVolLiq').textContent = `${p.volLiq}x`;
  $('kTxRatio').textContent = `${m.txPerBuyer} buys/buyer · 24h Vol ${fmtUsd(p.vol24)}`;

  $('kTop10').textContent = m.top10NonLpPct !== null ? `${m.top10NonLpPct}%` : 'N/A';
  $('kTop10').className = !p.isDeepMature && (m.top10NonLpPct || 0) >= 35 ? 'neg' : '';
  $('kHolders').textContent = m.latestHolders !== null ? `${m.latestHolders.toLocaleString()} total holders` : 'Holders chart N/A';

  $('kSold').textContent = m.topTradersSoldPct !== null ? `${m.topTradersSoldPct}% Sold` : 'N/A';
  $('kSold').className = !p.isDeepMature && ((m.topTradersSoldPct || 0) >= 75 || m.zeroBuyInsiderCount > 0) ? 'neg' : '';
  const extraInsider = m.zeroBuyInsiderCount > 0
    ? ` · ${m.zeroBuyInsiderCount} 0-Buy Insiders`
    : (m.mevBotCount > 0 ? ` · ${m.mevBotCount} MEV bots excl.` : '');
  $('kRealized').textContent = `Realized ${fmtUsd(m.sumRealizedUsd)}${extraInsider}`;

  const divEl = $('divTag');
  divEl.textContent = `Price vs Holders: ${m.divergenceLabel}`;
  divEl.className = 'pill ' + (m.divergenceLabel.includes('Trap') || m.divergenceLabel.includes('Bearish') ? 'pill-danger' : m.divergenceLabel.includes('Organic') ? 'pill-ok' : '');

  const allowedLevels = new Set(['danger', 'warn', 'ok']);
  $('findingsList').innerHTML = d.findings.map((f) => {
    const lvl = allowedLevels.has(f.level) ? f.level : 'warn';
    return `
      <li class="f-${lvl}">
        <span class="f-tag">${esc(f.dim)}</span>
        <span>${esc(f.text)}</span>
      </li>
    `;
  }).join('');

  updateCustomSlippage();
  renderDivergenceChart(d);
  renderRadarChart(d);
  renderSlippageChart(d);
  renderTradersChart(d);
  renderTables(d);
}

function updateCustomSlippage() {
  if (!state.currentAudit) return;
  const sellUsd = Math.max(100, Number($('customSell').value) || 0);
  const res = state.currentAudit.summary.reserveUsd;
  const pct = res > 0 ? ((sellUsd / (res / 2 + sellUsd)) * 100).toFixed(2) : '99.9';
  $('customSlipOut').textContent = `→ -${pct}% est.`;
  $('customSlipOut').style.color = Number(pct) >= 10 ? '#ef4444' : '#38bdf8';
}

function renderDivergenceChart(d) {
  const chart = getChart('chartDivergence');
  const pricePts = (d.candles || []).map((c) => [c.ts, c.c]);
  const holderPts = d.holderSeries || [];

  if (pricePts.length < 2 && holderPts.length < 2) {
    chart.setOption({
      backgroundColor: 'transparent',
      graphic: [{
        type: 'text',
        left: 'center',
        top: 'middle',
        style: {
          text: 'Newly launched pool — waiting for multi-hour OHLCV & holder history',
          fill: '#8a9bb8',
          font: '600 13px -apple-system, sans-serif',
        },
      }],
    }, true);
    return;
  }

  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    legend: { top: 0, textStyle: { color: '#94a3b8' } },
    grid: { left: 68, right: 64, top: 34, bottom: 28 },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: '#334155' } },
      axisLabel: { color: '#8a9bb8', fontSize: 11 },
    },
    yAxis: [
      {
        type: 'value',
        name: 'Price ($)',
        scale: true,
        nameTextStyle: { color: '#38bdf8', fontSize: 11 },
        splitLine: { lineStyle: { color: '#1e293b' } },
        axisLabel: { color: '#8a9bb8', fontSize: 10, formatter: (v) => fmtPrice(v) },
      },
      {
        type: 'value',
        name: 'Holders',
        scale: true,
        nameTextStyle: { color: '#a855f7', fontSize: 11 },
        splitLine: { show: false },
        axisLabel: { color: '#a855f7', fontSize: 10 },
      },
    ],
    series: [
      {
        name: 'Token Price (1h Close)',
        type: 'line',
        yAxisIndex: 0,
        showSymbol: false,
        smooth: true,
        itemStyle: { color: '#38bdf8' },
        lineStyle: { width: 2.2, color: '#38bdf8' },
        areaStyle: { color: 'rgba(56,189,248,0.10)' },
        data: pricePts,
      },
      {
        name: 'Holder Count',
        type: 'line',
        yAxisIndex: 1,
        showSymbol: false,
        smooth: true,
        itemStyle: { color: '#a855f7' },
        lineStyle: { width: 2.2, color: '#a855f7', type: 'dashed' },
        data: holderPts,
      },
    ],
  }, true);
}

function renderRadarChart(d) {
  const chart = getChart('chartRadar');
  const dm = d.dimensions;
  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: {},
    radar: {
      radius: '68%',
      indicator: [
        { name: `Liquidity (${dm.liquidity}/25)`, max: 25 },
        { name: `Wash/Vol (${dm.volume}/25)`, max: 25 },
        { name: `Holders (${dm.holders}/25)`, max: 25 },
        { name: `Insiders/Exit (${dm.traders}/25)`, max: 25 },
      ],
      axisName: { color: '#cbd5e1', fontSize: 11 },
      splitArea: { areaStyle: { color: ['rgba(30,41,59,0.2)', 'rgba(30,41,59,0.45)'] } },
      splitLine: { lineStyle: { color: '#334155' } },
      axisLine: { lineStyle: { color: '#334155' } },
    },
    series: [{
      type: 'radar',
      data: [{
        value: [dm.liquidity, dm.volume, dm.holders, dm.traders],
        name: 'Trap Risk',
        lineStyle: { color: toneColor(d.score), width: 2 },
        areaStyle: { color: toneColor(d.score), opacity: 0.25 },
        itemStyle: { color: toneColor(d.score) },
      }],
    }],
  }, true);
}

function renderSlippageChart(d) {
  const chart = getChart('chartSlippage');
  const labels = d.slippageLadder.map((s) => `$${(s.usd / 1000)}k`);
  const vals = d.slippageLadder.map((s) => ({
    value: s.impactPct,
    itemStyle: { color: s.impactPct >= 15 ? '#ef4444' : s.impactPct >= 5 ? '#f59e0b' : '#22c55e' },
  }));
  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis', valueFormatter: (v) => `${v}% CPMM est.` },
    grid: { left: 48, right: 16, top: 20, bottom: 28 },
    xAxis: { type: 'category', data: labels, axisLabel: { color: '#cbd5e1' } },
    yAxis: {
      type: 'value',
      max: (val) => Math.min(100, Math.max(20, Math.ceil(val.max * 1.2))),
      splitLine: { lineStyle: { color: '#1e293b' } },
      axisLabel: { color: '#8a9bb8', formatter: '{value}%' },
    },
    series: [{
      type: 'bar',
      barWidth: '48%',
      data: vals,
      label: { show: true, position: 'top', color: '#e2e8f0', fontSize: 11, formatter: '{c}%' },
    }],
  }, true);
}

function renderTradersChart(d) {
  const chart = getChart('chartTraders');
  const tr = d.traders || [];
  const labels = tr.map((t, i) => {
    const tag = t.isZeroBuyInsider ? ' [0-BUY]' : t.isCexTransferSeller ? ' [XFER]' : t.isMevBot ? ' [BOT]' : '';
    return `#${i + 1} ${shortAddr(t.address)}${tag}`;
  });
  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    legend: { top: 0, textStyle: { color: '#94a3b8' } },
    grid: { left: 72, right: 20, top: 34, bottom: 38 },
    xAxis: { type: 'category', data: labels, axisLabel: { color: '#8a9bb8', fontSize: 10, interval: 0, rotate: 12 } },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#1e293b' } },
      axisLabel: { color: '#8a9bb8', formatter: (v) => fmtUsd(v) },
    },
    series: [
      { name: 'Realized PnL ($)', type: 'bar', data: tr.map((t) => Math.round(t.realizedUsd)), itemStyle: { color: '#22c55e' } },
      { name: 'Unrealized PnL ($)', type: 'bar', data: tr.map((t) => Math.round(t.unrealizedUsd)), itemStyle: { color: '#38bdf8' } },
    ],
  }, true);
}

function roleBadgeHtml(t) {
  if (t.isZeroBuyInsider) return '<span class="role-badge role-insider">INSIDER 0-BUY</span>';
  if (t.isCexTransferSeller) return '<span class="role-badge role-cex">CEX / XFER</span>';
  if (t.isMevBot) return '<span class="role-badge role-mev">MEV BOT</span>';
  if (t.soldRatio >= 85) return '<span class="role-badge role-exited">EXITED</span>';
  return '<span class="role-badge role-hold">HOLDING</span>';
}

function renderTables(d) {
  $('holdersBody').innerHTML = (d.holders || []).map((h) => `
    <tr>
      <td>${esc(h.rank)}</td>
      <td class="mono"><a href="https://solscan.io/account/${encodeURIComponent(h.address)}" target="_blank" rel="noreferrer">${esc(shortAddr(h.address))}</a>${h.label ? ` <span class="muted">(${esc(h.label)})</span>` : ''}</td>
      <td><span class="pill">${h.isSystem ? 'LP / System' : 'Wallet'}</span></td>
      <td><strong>${esc(h.pct.toFixed(2))}%</strong></td>
      <td>${esc(fmtUsd(h.valueUsd))}</td>
    </tr>
  `).join('') || '<tr><td colspan="5" class="muted">No holder records returned.</td></tr>';

  $('tradersBody').innerHTML = (d.traders || []).map((t) => `
    <tr>
      <td class="mono"><a href="${esc(safeHttpsUrl(t.explorerUrl, '#'))}" target="_blank" rel="noreferrer">${esc(shortAddr(t.address))}</a>${roleBadgeHtml(t)}</td>
      <td class="${t.realizedUsd >= 0 ? 'pos' : 'neg'}">${esc(fmtUsd(t.realizedUsd))}</td>
      <td class="${t.unrealizedUsd >= 0 ? 'pos' : 'neg'}">${esc(fmtUsd(t.unrealizedUsd))}</td>
      <td class="${t.soldRatio >= 80 && !t.isMevBot ? 'neg' : ''}"><strong>${esc(t.soldRatio)}%</strong></td>
      <td class="muted">${esc(t.buys)} / ${esc(t.sells)}</td>
    </tr>
  `).join('') || '<tr><td colspan="5" class="muted">No trader records returned.</td></tr>';
}

// --- Wallet Bag Scanner ---
async function scanWallet(address) {
  const addr = (address || '').trim();
  if (!addr) return;
  $('walletDrawer').classList.remove('hidden');
  $('walletAddrInput').value = addr;
  $('walletStatus').textContent = `Batch-pricing SPL holdings via CoinGecko & auditing top positions for ${shortAddr(addr)}...`;
  $('walletResult').classList.add('hidden');

  try {
    const data = await fetchJson(`/api/wallet?address=${encodeURIComponent(addr)}`);
    renderWalletResult(data);
  } catch (err) {
    $('walletStatus').textContent = `Wallet scan error: ${err.message}`;
  }
}

function renderWalletResult(w) {
  $('walletStatus').textContent = `Wallet ${shortAddr(w.address)} · ${w.solBalance} SOL · ${w.totalSplAccounts} SPL accounts (${w.pricedCandidates} batch-priced, top ${w.scannedCount} audited by USD value).`;
  $('walletResult').classList.remove('hidden');
  $('walletSummary').innerHTML = `
    <div class="ws-box"><span>Native SOL</span><strong>${esc(w.solBalance)} SOL</strong></div>
    <div class="ws-box"><span>Audited Top SPL Value</span><strong>${esc(fmtUsd(w.totalBagUsd))}</strong></div>
    <div class="ws-box"><span>High-Risk Exposure</span><strong class="${w.highRiskUsd > 0 ? 'neg' : 'pos'}">${esc(fmtUsd(w.highRiskUsd))}</strong></div>
    <div class="ws-box"><span>Weighted Bag Risk</span><strong style="color:${toneColor(w.weightedRisk)}">${esc(w.weightedRisk)} / 100</strong></div>
  `;

  if (!w.holdings.length) {
    $('walletBody').innerHTML = '<tr><td colspan="6" class="muted">No active SPL token balances >= $1 found in this wallet. Click "Demo: Scan Pool Top Holder" to inspect an active Solana trader bag.</td></tr>';
    return;
  }

  $('walletBody').innerHTML = '';
  for (const h of w.holdings) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${esc(h.symbol)}</strong> <span class="muted mono">${esc(shortAddr(h.mint))}</span></td>
      <td><strong>${esc(fmtUsd(h.bagUsd))}</strong></td>
      <td>${esc(fmtUsd(h.reserveUsd))}</td>
      <td class="${h.personalSlipPct >= 5 ? 'neg' : 'pos'}"><strong>-${esc(h.personalSlipPct)}%</strong></td>
      <td><span class="risk-pill ${toneClass(h.quickRisk)}">${esc(h.quickRisk)}</span></td>
      <td>${h.poolAddress ? '<button class="btn mini primary audit-bag-btn" type="button">Deep Audit</button>' : '<span class="muted">Stable</span>'}</td>
    `;
    const btn = tr.querySelector('.audit-bag-btn');
    if (btn) {
      btn.addEventListener('click', () => {
        selectPool({
          poolAddress: h.poolAddress,
          tokenAddress: h.mint,
          pairName: h.pairName,
        });
      });
    }
    $('walletBody').appendChild(tr);
  }
}

// --- Media Export & X Alert ---
function buildXAlertText(d) {
  const p = d.summary;
  const m = d.metrics;
  const lines = [
    `Solana Trap Audit: $${p.symbol} (${p.pairName})`,
    `Verdict: ${d.verdict} — Score ${d.score}/100${p.isDeepMature ? ' (Mature Pool)' : ''}`,
    `- Pool Liq: ${fmtUsd(p.reserveUsd)} | $5k Exit Slippage (CPMM Est.): ${m.slip5k}%`,
    `- 24h Vol/Liq: ${p.volLiq}x | Price vs Holders: ${m.divergenceLabel}`,
    `- Non-LP Top-10 Hold: ${m.top10NonLpPct !== null ? m.top10NonLpPct + '%' : 'N/A'} (${m.latestHolders ?? 'N/A'} holders)`,
    `- Smart-Money Exit (Ex-MEV): ${m.topTradersSoldPct !== null ? m.topTradersSoldPct + '%' : 'N/A'} (${fmtUsd(m.sumRealizedUsd)} total realized)`,
  ];
  if (m.zeroBuyInsiderCount > 0) {
    lines.push(`- ALERT: ${m.zeroBuyInsiderCount} zero-buy insider wallet(s) dumped ${fmtUsd(m.zeroBuyExtractedUsd)}`);
  }
  lines.push(`Mint: ${p.tokenAddress}`);
  lines.push('Audited via Solana Trap Auditor x CoinGecko Analyst API');
  return lines.join('\n');
}

async function copyText(str) {
  try {
    await navigator.clipboard.writeText(str);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = str;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

// --- Events ---
$('filterTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  btn.classList.add('active');
  state.sort = btn.dataset.sort;
  state.mode = btn.dataset.mode;
  state.activePool = null;
  loadPools();
});

$('liqFilter').addEventListener('change', () => {
  state.activePool = null;
  loadPools();
});

$('refreshBtn').addEventListener('click', () => loadPools());
$('customSell').addEventListener('input', updateCustomSlippage);

$('searchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  $('poolCount').textContent = 'Searching...';
  try {
    const data = await fetchJson(`/api/search?q=${encodeURIComponent(q)}`);
    state.pools = data.pools || [];
    state.activePool = null;
    renderPoolList(state.pools);
    if (state.pools.length) selectPool(state.pools[0]);
  } catch (err) {
    alert(`Search error: ${err.message}`);
  }
});

$('toggleWalletDrawerBtn').addEventListener('click', () => {
  $('walletDrawer').classList.toggle('hidden');
  if (!$('walletDrawer').classList.contains('hidden') && state.connectedWallet && !$('walletAddrInput').value) {
    $('walletAddrInput').value = state.connectedWallet;
  }
});
$('closeWalletDrawerBtn').addEventListener('click', () => $('walletDrawer').classList.add('hidden'));
$('scanWalletBtn').addEventListener('click', () => scanWallet($('walletAddrInput').value));

$('scanPoolWhaleBtn').addEventListener('click', () => {
  const holders = state.currentAudit?.holders || [];
  const whale = holders.find((h) => !h.isSystem && h.address);
  if (!whale) {
    alert('Wait for a pool audit to finish loading first.');
    return;
  }
  scanWallet(whale.address);
});

$('copyAlertBtn').addEventListener('click', async () => {
  if (!state.currentAudit) return;
  await copyText(buildXAlertText(state.currentAudit));
  $('copyAlertBtn').textContent = 'Copied Alert';
  setTimeout(() => { $('copyAlertBtn').textContent = 'Copy X Alert'; }, 1800);
});

$('exportJsonBtn').addEventListener('click', () => {
  if (!state.currentAudit) return;
  const sym = (state.currentAudit.summary.symbol || 'token').replace(/[^a-zA-Z0-9_-]/g, '');
  const blob = new Blob([JSON.stringify(state.currentAudit, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `solana-trap-audit-${sym}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('walletBtn').addEventListener('click', async () => {
  const provider = window.solana;
  if (!provider?.isPhantom) {
    $('walletDrawer').classList.remove('hidden');
    $('walletStatus').textContent = 'Phantom not detected in this window — paste any Solana address or click "Demo: Scan Pool Top Holder".';
    return;
  }
  try {
    const resp = await provider.connect();
    const pub = resp.publicKey.toString();
    state.connectedWallet = pub;
    $('walletBtn').textContent = `Phantom: ${shortAddr(pub)}`;
    $('walletBtn').classList.add('connected');
    scanWallet(pub);
  } catch (err) {
    console.warn('Wallet connect cancelled:', err);
  }
});

loadPools();
