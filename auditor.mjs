const LP_LABEL_RE = /pool|raydium|meteora|orca|pump|amm|vault|burn|dead|liquidity|\blp\b|authority|router|exchange|binance|okx|bybit|coinbase|kraken|gate|mexc|kucoin|jupiter|whirlpool|dlmm|clmm|bonding|treasury|lock|staking|stake|dao|foundation|multisig|custody|bridge|wormhole|escrow|vesting|distributor|merkle|community|reserve|program|phoenix|lifinity|kamino|marginfi|drift|jito|sanctum/i;

export function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function calcSlippagePct(tradeUsd, reserveUsd) {
  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0) return 99.9;
  const quoteHalf = reserveUsd / 2;
  return Number(((tradeUsd / (quoteHalf + tradeUsd)) * 100).toFixed(2));
}

export function isNonRetailHolder(label = '') {
  return LP_LABEL_RE.test(String(label || ''));
}

export function isMatureDeepPool({ reserveUsd, ageHours, slip5k, vol24, fdvUsd = 0 }) {
  const deepSingle = reserveUsd >= 500000 && ageHours !== null && ageHours >= 168 && slip5k < 2.0 && (vol24 === undefined || vol24 >= 10000);
  const multiVenueBlueChip = reserveUsd >= 150000 && ageHours !== null && ageHours >= 720 && fdvUsd >= 100000000 && (vol24 === undefined || vol24 >= 50000);
  return deepSingle || multiVenueBlueChip;
}

function scoreLiquidityBase({ reserveUsd, slip5k, slip10k, fdvLiq, ageHours, isMature, dexName = '' }) {
  const findings = [];
  let dimLiq = 0;

  if (slip5k >= 15) {
    dimLiq += 14;
    findings.push({
      level: 'danger',
      dim: 'Liquidity',
      text: `Severe exit trap: $5k market sell incurs ~${slip5k}% CPMM est. impact (Pool reserve $${Math.round(reserveUsd).toLocaleString()}).`,
    });
  } else if (slip5k >= 5) {
    dimLiq += 9;
    findings.push({
      level: 'warn',
      dim: 'Liquidity',
      text: `Thin exit depth: $5k sell costs ~${slip5k}% CPMM est. slippage ($10k costs ~${slip10k}%).`,
    });
  } else {
    findings.push({
      level: 'ok',
      dim: 'Liquidity',
      text: `Healthy exit depth: $5k sell impact is ~${slip5k}% CPMM est. across $${Math.round(reserveUsd).toLocaleString()} pool reserve.`,
    });
  }

  if (/dlmm|clmm|whirlpool/i.test(dexName)) {
    findings.push({
      level: 'warn',
      dim: 'Liquidity',
      text: `${dexName} uses concentrated/bin liquidity — CPMM estimate is a lower bound; single-sided or out-of-range bins can cause sharply higher exit slippage.`,
    });
  }

  if (isMature) {
    const matureDesc = reserveUsd >= 500000
      ? 'Mature multi-venue pool (>= $500k reserve & >= 7d age)'
      : 'Mature multi-venue blue-chip pool (>= $150k reserve, >= 30d age & >= $100M FDV)';
    findings.push({
      level: 'ok',
      dim: 'Liquidity',
      text: `${matureDesc}: single-pool FDV/Liquidity overhang penalty exempted.`,
    });
  } else if (fdvLiq >= 50) {
    dimLiq += 7;
    findings.push({
      level: 'danger',
      dim: 'Liquidity',
      text: `Extreme FDV-to-Liquidity overhang (${fdvLiq}x): valuation far exceeds available exit cash.`,
    });
  } else if (fdvLiq >= 20) {
    dimLiq += 4;
    findings.push({
      level: 'warn',
      dim: 'Liquidity',
      text: `Elevated FDV/Liquidity ratio (${fdvLiq}x).`,
    });
  }

  if (ageHours !== null && ageHours < 48) {
    dimLiq += 4;
    findings.push({
      level: 'warn',
      dim: 'Liquidity',
      text: `Freshly deployed pool (${ageHours}h old) — heightened early rug/migration risk.`,
    });
  }

  return { dimLiq: Math.min(25, dimLiq), findings };
}

function scoreVolumeBase({ volLiq, txPerBuyer, txPerSeller, chg24, isMature }) {
  const findings = [];
  let dimVol = 0;

  if (isMature) {
    if (volLiq >= 35) {
      dimVol += 4;
      findings.push({
        level: 'warn',
        dim: 'Volume',
        text: `Very high 24h Volume/Liquidity turnover (${volLiq}x) on a mature pool — elevated volatility.`,
      });
    } else {
      findings.push({
        level: 'ok',
        dim: 'Volume',
        text: `Normal multi-venue DEX arbitrage activity (${volLiq}x 24h Vol/Liq, ${txPerBuyer} buys/buyer).`,
      });
    }
  } else {
    if (volLiq >= 20) {
      dimVol += 11;
      findings.push({
        level: 'danger',
        dim: 'Volume',
        text: `Abnormal 24h Volume/Liquidity churn (${volLiq}x) — strong signature of bot rotation or wash volume.`,
      });
    } else if (volLiq >= 8) {
      dimVol += 6;
      findings.push({
        level: 'warn',
        dim: 'Volume',
        text: `High 24h Volume/Liquidity turnover (${volLiq}x) relative to pool size.`,
      });
    }

    if (txPerBuyer >= 4.5 || txPerSeller >= 4.5) {
      dimVol += 7;
      findings.push({
        level: 'danger',
        dim: 'Volume',
        text: `Repetitive wallet churn detected: ${txPerBuyer} buys/buyer & ${txPerSeller} sells/seller over 24h.`,
      });
    } else if (txPerBuyer >= 2.5) {
      dimVol += 3;
    }
  }

  if (!isMature && chg24 <= -45) {
    dimVol += 4;
  }

  return { dimVolBase: Math.min(20, dimVol), findings };
}

export function quickAssessPool(pool, includedMap) {
  const a = pool?.attributes || {};
  const rel = pool?.relationships || {};
  const baseId = rel.base_token?.data?.id || '';
  const quoteId = rel.quote_token?.data?.id || '';
  const dexId = rel.dex?.data?.id || '';

  const baseInfo = includedMap.get(baseId)?.attributes || {};
  const quoteInfo = includedMap.get(quoteId)?.attributes || {};
  const dexInfo = includedMap.get(dexId)?.attributes || {};

  const reserveUsd = num(a.reserve_in_usd);
  const vol24 = num(a.volume_usd?.h24);
  const vol1 = num(a.volume_usd?.h1);
  const fdvUsd = num(a.fdv_usd || a.market_cap_usd);
  const priceUsd = num(a.base_token_price_usd);
  const chg24 = num(a.price_change_percentage?.h24);
  const chg1 = num(a.price_change_percentage?.h1);
  const tx24 = a.transactions?.h24 || {};
  const buys = num(tx24.buys);
  const sells = num(tx24.sells);
  const buyers = num(tx24.buyers);
  const sellers = num(tx24.sellers);

  const volLiq = reserveUsd > 0 ? vol24 / reserveUsd : 999;
  const fdvLiq = reserveUsd > 0 && fdvUsd > 0 ? fdvUsd / reserveUsd : 0;
  const slip5k = calcSlippagePct(5000, reserveUsd);
  const slip10k = calcSlippagePct(10000, reserveUsd);
  const ageHours = a.pool_created_at
    ? Math.max(0.1, (Date.now() - Date.parse(a.pool_created_at)) / 3600000)
    : null;
  const txPerBuyer = buyers > 0 ? Number((buys / buyers).toFixed(2)) : 0;
  const txPerSeller = sellers > 0 ? Number((sells / sellers).toFixed(2)) : 0;

  const isMature = isMatureDeepPool({ reserveUsd, ageHours, slip5k, vol24, fdvUsd });

  const { dimLiq } = scoreLiquidityBase({ reserveUsd, slip5k, slip10k, fdvLiq, ageHours, isMature });
  const { dimVolBase } = scoreVolumeBase({ volLiq, txPerBuyer, txPerSeller, chg24, isMature });

  // Align Screen Score directly to the same 0-100 scale as runDeepAudit
  let quickRisk = 0;
  if (vol24 < 5000 && ageHours !== null && ageHours < 6) {
    quickRisk = Math.round((dimLiq / 25) * 100);
    quickRisk = Math.max(quickRisk, 38);
  } else {
    quickRisk = Math.round(((dimLiq + dimVolBase) / 45) * 100);
  }
  quickRisk = Math.min(99, Math.max(0, quickRisk));

  const tags = [];
  if (isMature) {
    tags.push('MATURE POOL');
  } else {
    if (slip5k >= 12) tags.push('THIN POOL');
    else if (slip5k >= 5) tags.push('HIGH SLIPPAGE');
    if (fdvLiq >= 50) tags.push('FDV/LIQ MISMATCH');
    if (volLiq >= 20) tags.push('EXTREME CHURN');
    else if (volLiq >= 8) tags.push('HIGH TURNOVER');
    if (ageHours !== null && ageHours < 48) tags.push('NEW <48H');
    if (buys + sells > 50 && txPerBuyer > 4.5) tags.push('BOT CHURN');
    if (chg24 <= -45) tags.push('POST-DUMP');
  }

  const tokenAddress = baseInfo.address || baseId.replace(/^solana_/, '');
  const rawImg = baseInfo.image_url || '';
  const safeImg = rawImg && !rawImg.includes('missing.png') && /^https:\/\//i.test(rawImg) ? rawImg : '';

  return {
    poolAddress: a.address,
    tokenAddress,
    pairName: a.name || `${baseInfo.symbol || 'TOKEN'} / ${quoteInfo.symbol || 'SOL'}`,
    symbol: baseInfo.symbol || (a.name ? a.name.split('/')[0].trim() : 'TOKEN'),
    tokenName: baseInfo.name || baseInfo.symbol || 'Unknown Token',
    imageUrl: safeImg,
    dexName: dexInfo.name || dexId || 'Solana DEX',
    priceUsd,
    chg1,
    chg24,
    reserveUsd,
    vol24,
    vol1,
    fdvUsd,
    volLiq: Number(volLiq.toFixed(2)),
    fdvLiq: Number(fdvLiq.toFixed(1)),
    slip5k,
    buys,
    sells,
    buyers,
    sellers,
    ageHours: ageHours === null ? null : Number(ageHours.toFixed(1)),
    poolCreatedAt: a.pool_created_at || null,
    isDeepMature: isMature,
    quickRisk,
    tags: tags.slice(0, 3),
  };
}

export function runDeepAudit({ poolSummary, ohlcvList, holdersRaw, holdersChartRaw, tradersRaw, mintInfoRaw = null }) {
  const findings = [];
  const p = poolSummary;
  const isMature = Boolean(p.isDeepMature);

  // --- Dimension 1: Liquidity & Exit Slippage Reality (0-25) ---
  const slipSizes = [1000, 5000, 10000, 25000, 50000];
  const slippageLadder = slipSizes.map((usd) => ({
    usd,
    impactPct: calcSlippagePct(usd, p.reserveUsd),
  }));
  const slip5k = slippageLadder[1].impactPct;
  const slip10k = slippageLadder[2].impactPct;

  const liqRes = scoreLiquidityBase({
    reserveUsd: p.reserveUsd,
    slip5k,
    slip10k,
    fdvLiq: p.fdvLiq,
    ageHours: p.ageHours,
    isMature,
    dexName: p.dexName,
  });
  const dimLiq = liqRes.dimLiq;
  findings.push(...liqRes.findings);

  // --- Dimension 2: Wash Volume & Fake Breakout Structure (0-25) ---
  const candles = (ohlcvList || [])
    .map((r) => ({ ts: num(r[0]) * 1000, o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), v: num(r[5]) }))
    .filter((c) => c.ts > 0 && c.c > 0)
    .sort((a, b) => a.ts - b.ts);

  let upperWickTraps = 0;
  let peakHigh = 0;
  let peakTs = 0;
  for (const c of candles) {
    if (c.h > peakHigh) {
      peakHigh = c.h;
      peakTs = c.ts;
    }
    const rng = c.h - c.l;
    if (rng > 0 && (c.h - c.c) / rng >= 0.62 && c.v > 0) upperWickTraps++;
  }
  const latestClose = candles.length ? candles[candles.length - 1].c : p.priceUsd;
  const ddFromHighPct = peakHigh > 0 ? Number((((latestClose / peakHigh) - 1) * 100).toFixed(1)) : 0;
  const txPerBuyer = p.buyers > 0 ? Number((p.buys / p.buyers).toFixed(2)) : 0;
  const txPerSeller = p.sellers > 0 ? Number((p.sells / p.sellers).toFixed(2)) : 0;

  const volRes = scoreVolumeBase({
    volLiq: p.volLiq,
    txPerBuyer,
    txPerSeller,
    chg24: p.chg24,
    isMature,
  });
  let dimVol = volRes.dimVolBase;
  findings.push(...volRes.findings);

  const wickRatio = candles.length >= 6 ? upperWickTraps / candles.length : 0;
  if (!isMature && wickRatio >= 0.25) {
    dimVol += 5;
    findings.push({
      level: 'warn',
      dim: 'Volume',
      text: `Frequent upper-wick breakout rejections (${upperWickTraps}/${candles.length} hourly bars rejected).`,
    });
  }
  if (ddFromHighPct <= -40) {
    dimVol += isMature ? 3 : 5;
    findings.push({
      level: isMature ? 'warn' : 'danger',
      dim: 'Volume',
      text: `Post-pump collapse: price is down ${ddFromHighPct}% from its ${candles.length}h peak ($${peakHigh < 0.01 ? peakHigh.toExponential(2) : peakHigh.toFixed(4)}).`,
    });
  } else if (!isMature && ddFromHighPct <= -25) {
    dimVol += 3;
    findings.push({
      level: 'warn',
      dim: 'Volume',
      text: `Token is ${ddFromHighPct}% below its recent ${candles.length}h high.`,
    });
  }
  dimVol = Math.min(25, dimVol);

  // --- Dimension 3: Holder Concentration & Price-vs-Holders Divergence (0-25) ---
  const holders = (holdersRaw || []).map((h) => {
    const label = h.label || '';
    const isSystem = isNonRetailHolder(label) || h.address === p.poolAddress;
    return {
      rank: num(h.rank),
      address: h.address || '',
      label,
      isSystem,
      pct: num(h.percentage),
      valueUsd: num(h.value),
    };
  });

  const nonLpHolders = holders.filter((h) => !h.isSystem && h.pct > 0);
  const rawTop10Pct = Number(nonLpHolders.slice(0, 10).reduce((s, h) => s + h.pct, 0).toFixed(2));
  const top10NonLpPct = rawTop10Pct > 0 ? rawTop10Pct : null;
  const top1NonLpPct = nonLpHolders.length ? Number(nonLpHolders[0].pct.toFixed(2)) : 0;

  const holderSeries = (holdersChartRaw || [])
    .map((pt) => [Date.parse(pt[0]), num(pt[1])])
    .filter((pt) => Number.isFinite(pt[0]) && pt[1] >= 0)
    .sort((a, b) => a[0] - b[0]);

  const alignedHolders = (candles.length >= 2 && holderSeries.length >= 2)
    ? holderSeries.filter((pt) => pt[0] >= candles[0].ts - 3600000)
    : holderSeries;
  const hWin = alignedHolders.length >= 2 ? alignedHolders : holderSeries;
  const latestHolders = holderSeries.length ? holderSeries[holderSeries.length - 1][1] : null;
  const firstHolders = hWin.length ? hWin[0][1] : null;
  const holderDeltaPct = firstHolders && firstHolders > 0
    ? Number((((latestHolders - firstHolders) / firstHolders) * 100).toFixed(1))
    : null;

  let holdersAtPeak = null;
  if (peakTs > 0 && holderSeries.length >= 2) {
    let bestDiff = Infinity;
    for (const pt of holderSeries) {
      const diff = Math.abs(pt[0] - peakTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        holdersAtPeak = pt[1];
      }
    }
  }

  let priceOverHolderWindowPct = null;
  if (candles.length >= 2 && hWin.length >= 2) {
    const startTs = hWin[0][0];
    const matching = candles.filter((c) => c.ts >= startTs - 3600000);
    const refStart = matching.length >= 2 ? matching[0].c : candles[0].c;
    const refEnd = candles[candles.length - 1].c;
    if (refStart > 0) priceOverHolderWindowPct = Number((((refEnd / refStart) - 1) * 100).toFixed(1));
  }

  let dimHolders = 0;
  if (top10NonLpPct === null) {
    findings.push({
      level: 'warn',
      dim: 'Holders',
      text: 'Top-holder supply share is not yet indexed for this token — concentration risk remains unverified.',
    });
  } else if (isMature) {
    if (top10NonLpPct >= 65) {
      dimHolders += 6;
      findings.push({
        level: 'warn',
        dim: 'Holders',
        text: `High top-10 wallet share (${top10NonLpPct}%) on a mature asset — likely includes unlabeled exchange custody or staking vaults.`,
      });
    } else {
      findings.push({
        level: 'ok',
        dim: 'Holders',
        text: `Mature holder distribution: Top-10 unlabeled wallets hold ${top10NonLpPct}% across ${(latestHolders ?? 0).toLocaleString()} holders.`,
      });
    }
  } else if (top10NonLpPct >= 50) {
    dimHolders += 13;
    findings.push({
      level: 'danger',
      dim: 'Holders',
      text: `Extreme whale concentration: Top-10 non-LP wallets control ${top10NonLpPct}% of supply (Top-1 holds ${top1NonLpPct}%).`,
    });
  } else if (top10NonLpPct >= 28) {
    dimHolders += 8;
    findings.push({
      level: 'warn',
      dim: 'Holders',
      text: `Moderate-high whale concentration: Top-10 non-LP wallets hold ${top10NonLpPct}%.`,
    });
  } else {
    findings.push({
      level: 'ok',
      dim: 'Holders',
      text: `Distributed non-LP supply: Top-10 non-LP wallets hold ${top10NonLpPct}%.`,
    });
  }

  if (!isMature && latestHolders !== null && latestHolders < 600 && p.vol24 > 500000) {
    dimHolders += 6;
    findings.push({
      level: 'danger',
      dim: 'Holders',
      text: `Hollow crowd alert: only ${latestHolders.toLocaleString()} holders despite $${Math.round(p.vol24).toLocaleString()} 24h volume.`,
    });
  }

  let divergenceLabel = 'Aligned';
  const stickyAfterPeak = holdersAtPeak !== null && latestHolders !== null && latestHolders >= holdersAtPeak * 0.85;
  if (!isMature && (ddFromHighPct <= -40 || p.chg24 <= -45) && latestHolders !== null && (stickyAfterPeak || (holderDeltaPct !== null && holderDeltaPct >= 0))) {
    dimHolders += 10;
    divergenceLabel = 'Bagholder Trap (Post-Dump)';
    findings.push({
      level: 'danger',
      dim: 'Holders',
      text: `Bagholder trap detected: price plunged ${ddFromHighPct}% from peak (24h ${p.chg24.toFixed(1)}%) while ${latestHolders.toLocaleString()} holders stayed trapped — classic post-distribution exit-liquidity lock-in.`,
    });
  } else if (priceOverHolderWindowPct !== null && holderDeltaPct !== null) {
    if (!isMature && priceOverHolderWindowPct >= 15 && holderDeltaPct <= 2) {
      dimHolders += 7;
      divergenceLabel = 'Bearish Pump Divergence';
      findings.push({
        level: 'danger',
        dim: 'Holders',
        text: `Price-vs-Holders divergence: price rose +${priceOverHolderWindowPct}% while holders changed ${holderDeltaPct}% — distribution setup.`,
      });
    } else if (priceOverHolderWindowPct >= 10 && holderDeltaPct >= 10 && ddFromHighPct > -25 && p.chg24 > -15) {
      divergenceLabel = 'Organic Expansion';
      findings.push({
        level: 'ok',
        dim: 'Holders',
        text: `Organic momentum: price (+${priceOverHolderWindowPct}%) backed by +${holderDeltaPct}% holder growth without severe peak collapse.`,
      });
    }
  }
  dimHolders = Math.min(25, dimHolders);

  // --- Dimension 4: Top Traders / Non-MEV Smart Money & Zero-Buy Insiders (0-25) ---
  const traders = (tradersRaw || []).map((t) => {
    const buyAmt = num(t.total_buy_token_amount);
    const sellAmt = num(t.total_sell_token_amount);
    const buys = num(t.total_buy_count);
    const sells = num(t.total_sell_count);
    const buyUsd = num(t.total_buy_usd);
    const sellUsd = num(t.total_sell_usd);
    const realizedUsd = num(t.realized_pnl_usd);
    const unrealizedUsd = num(t.unrealized_pnl_usd);
    const soldRatio = buyAmt > 0 ? Math.min(100, (sellAmt / buyAmt) * 100) : (sellAmt > 0 ? 100 : 0);

    const rawZeroBuy = (buys === 0 && sells > 0 && (sellUsd >= 500 || realizedUsd >= 500))
      || (buyAmt === 0 && sellAmt > 0 && sellUsd >= 500)
      || (buyAmt > 0 && sellAmt > buyAmt * 2.5 && sellUsd >= 500);
    const isZeroBuyInsider = !isMature && rawZeroBuy;
    const isCexTransferSeller = isMature && rawZeroBuy;
    const isMevBot = (buys + sells) >= 200;

    let roleTag = 'HOLDING';
    if (isZeroBuyInsider) roleTag = 'INSIDER 0-BUY';
    else if (isCexTransferSeller) roleTag = 'CEX / XFER';
    else if (isMevBot) roleTag = 'MEV BOT';
    else if (soldRatio >= 85) roleTag = 'EXITED';

    return {
      address: t.address || '',
      realizedUsd,
      unrealizedUsd,
      buyUsd,
      sellUsd,
      buyAmt,
      sellAmt,
      balance: num(t.token_balance),
      buys,
      sells,
      soldRatio: Number(soldRatio.toFixed(1)),
      isZeroBuyInsider,
      isCexTransferSeller,
      isMevBot,
      roleTag,
      explorerUrl: /^https:\/\//i.test(t.explorer_url || '')
        ? t.explorer_url
        : `https://solscan.io/account/${t.address || ''}`,
    };
  });

  const sumRealized = traders.reduce((s, t) => s + t.realizedUsd, 0);
  const sumUnrealized = traders.reduce((s, t) => s + t.unrealizedUsd, 0);

  // Exclude MEV bots from Smart-Money Sold % so arb bots never distort human holder exit ratio
  const humanBuyers = traders.filter((t) => !t.isMevBot && !t.isZeroBuyInsider && !t.isCexTransferSeller && t.buyUsd > 0);
  const nonMevAll = traders.filter((t) => !t.isMevBot);
  const sumRealizedNonMev = nonMevAll.reduce((s, t) => s + t.realizedUsd, 0);

  let topTradersSoldPct = null;
  let soldBasis = 'non-MEV traders';
  if (humanBuyers.length > 0) {
    const wBuy = humanBuyers.reduce((s, t) => s + t.buyUsd, 0);
    const weighted = wBuy > 0
      ? humanBuyers.reduce((s, t) => s + (t.soldRatio * t.buyUsd), 0) / wBuy
      : humanBuyers.reduce((s, t) => s + t.soldRatio, 0) / humanBuyers.length;
    topTradersSoldPct = Number(Math.min(100, weighted).toFixed(1));
  } else if (nonMevAll.length > 0) {
    const avg = nonMevAll.reduce((s, t) => s + t.soldRatio, 0) / nonMevAll.length;
    topTradersSoldPct = Number(Math.min(100, avg).toFixed(1));
  } else if (traders.length > 0) {
    soldBasis = 'MEV-only cohort';
    const avg = traders.reduce((s, t) => s + t.soldRatio, 0) / traders.length;
    topTradersSoldPct = Number(Math.min(100, avg).toFixed(1));
  }

  const exitedCount = humanBuyers.filter((t) => t.soldRatio >= 85).length;
  const zeroBuyInsiders = traders.filter((t) => t.isZeroBuyInsider);
  const zeroBuyExtractedUsd = zeroBuyInsiders.reduce((s, t) => s + Math.max(t.realizedUsd, t.sellUsd), 0);
  const mevBots = traders.filter((t) => t.isMevBot);
  const mevExtractedUsd = mevBots.reduce((s, t) => s + Math.max(0, t.realizedUsd), 0);
  const mevTxCount = mevBots.reduce((s, t) => s + t.buys + t.sells, 0);

  let dimTraders = 0;
  if (isMature) {
    findings.push({
      level: 'ok',
      dim: 'Top Traders',
      text: `Mature multi-venue flow: ${mevBots.length} arb/MEV bot(s) excluded from smart-money exit ratio (${topTradersSoldPct !== null ? `${topTradersSoldPct}% sold across ${soldBasis}` : 'N/A'}); CEX-to-DEX transfers are not penalized as rug insiders.`,
    });
  } else {
    if (zeroBuyInsiders.length > 0) {
      dimTraders += Math.min(10, 4 + zeroBuyInsiders.length * 2);
      findings.push({
        level: 'danger',
        dim: 'Insiders',
        text: `Zero-buy insider dumping: ${zeroBuyInsiders.length} top wallet(s) executed 0 buys and dumped $${Math.round(zeroBuyExtractedUsd).toLocaleString()} directly into the pool (team/airdrop/transferred supply).`,
      });
    }
    if (mevBots.length > 0) {
      dimTraders += 4;
      findings.push({
        level: 'warn',
        dim: 'MEV / Bots',
        text: `MEV / Arb bot extraction: ${mevBots.length} high-frequency bot(s) ran ${mevTxCount.toLocaleString()} trades and extracted $${Math.round(mevExtractedUsd).toLocaleString()} (excluded from human exit ratio).`,
      });
    }
    if (topTradersSoldPct !== null && soldBasis !== 'MEV-only cohort') {
      if (topTradersSoldPct >= 80 && sumRealizedNonMev > 0) {
        dimTraders += 12;
        findings.push({
          level: 'danger',
          dim: 'Top Traders',
          text: `Smart money already exited: ${topTradersSoldPct}% sold across ${soldBasis} ($${Math.round(sumRealizedNonMev).toLocaleString()} non-MEV realized PnL${humanBuyers.length ? `, ${exitedCount}/${humanBuyers.length} non-MEV wallets >=85% out` : ''}).`,
        });
      } else if (topTradersSoldPct >= 55 && sumRealizedNonMev > 0) {
        dimTraders += 7;
        findings.push({
          level: 'warn',
          dim: 'Top Traders',
          text: `Heavy profit-taking underway: ${topTradersSoldPct}% sold across ${soldBasis} ($${Math.round(sumRealizedNonMev).toLocaleString()} non-MEV realized).`,
        });
      } else if (traders.length > 0) {
        findings.push({
          level: 'ok',
          dim: 'Top Traders',
          text: `Non-MEV top traders still holding majority (${(100 - topTradersSoldPct).toFixed(1)}% remaining, $${Math.round(sumUnrealized).toLocaleString()} unrealized PnL).`,
        });
      }
      if (sumRealizedNonMev > p.reserveUsd * 0.4 && p.reserveUsd > 0) {
        dimTraders += 7;
        findings.push({
          level: 'danger',
          dim: 'Top Traders',
          text: `Pool drain warning: Non-MEV top traders already extracted $${Math.round(sumRealizedNonMev).toLocaleString()} — ${Math.round((sumRealizedNonMev / p.reserveUsd) * 100)}% of current pool reserve.`,
        });
      }
    }
  }
  dimTraders = Math.min(25, dimTraders);

  // --- Coverage-Normalized Total Score ---
  const hasLiq = p.reserveUsd > 0;
  const hasVol = candles.length >= 3 || p.vol24 >= 5000;
  const hasHolders = top10NonLpPct !== null || holderSeries.length >= 2;
  const hasTraders = traders.length > 0;
  const coveredCount = [hasLiq, hasVol, hasHolders, hasTraders].filter(Boolean).length;

  const rawScore = dimLiq + dimVol + dimHolders + dimTraders;
  let totalScore = Math.min(100, rawScore);
  let normalized = false;

  if (coveredCount > 0 && coveredCount < 4) {
    normalized = true;
    totalScore = Math.min(100, Math.round((rawScore / (coveredCount * 25)) * 100));
    if (!isMature && coveredCount <= 2 && p.ageHours !== null && p.ageHours < 6) {
      totalScore = Math.max(totalScore, 38);
    }
    findings.push({
      level: 'warn',
      dim: 'Coverage',
      text: `Partial indexing (${coveredCount}/4 dimensions available): score is normalized across indexed signals to prevent false Low-Risk ratings on newly launched pools.`,
    });
  }

  if (p.reserveUsd <= 0) {
    totalScore = Math.max(totalScore, 85);
  }

  const mintParsed = mintInfoRaw?.value?.data?.parsed?.info || null;
  if (mintParsed) {
    const hasFreeze = Boolean(mintParsed.freezeAuthority);
    const hasMint = Boolean(mintParsed.mintAuthority);
    const exts = Array.isArray(mintParsed.extensions) ? mintParsed.extensions : [];
    const feeExt = exts.find((e) => e?.extension === 'transferFeeConfig');
    const feeBps = num(feeExt?.state?.newerTransferFee?.transferFeeBasisPoints ?? feeExt?.state?.olderTransferFee?.transferFeeBasisPoints);
    const hasPermDelegate = exts.some((e) => e?.extension === 'permanentDelegate' && e?.state?.delegate);

    if (hasFreeze) {
      if (!isMature) totalScore = Math.min(100, Math.max(totalScore + 25, 65));
      findings.unshift({
        level: isMature ? 'warn' : 'danger',
        dim: 'Mint Auth',
        text: isMature
          ? 'Freeze Authority is active on a mature/regulated asset (common for custodial tokens).'
          : 'CRITICAL HONEYPOT RISK: Freeze Authority is NOT revoked — issuer can freeze buyer wallets and block sells.',
      });
    }
    if (hasMint) {
      if (!isMature) totalScore = Math.min(100, totalScore + 12);
      findings.unshift({
        level: isMature ? 'warn' : 'danger',
        dim: 'Mint Auth',
        text: isMature
          ? 'Mint Authority is active on a mature/regulated asset.'
          : 'Inflation rug risk: Mint Authority is NOT revoked — issuer can mint unlimited supply into the pool.',
      });
    }
    if (hasPermDelegate) {
      if (!isMature) totalScore = Math.min(100, Math.max(totalScore + 20, 65));
      findings.unshift({
        level: 'danger',
        dim: 'Token-2022',
        text: 'CRITICAL Token-2022 risk: Permanent Delegate extension is enabled — authority can drain or burn tokens from any holder.',
      });
    }
    if (feeBps > 0) {
      if (!isMature && feeBps >= 500) totalScore = Math.min(100, totalScore + 10);
      findings.unshift({
        level: feeBps >= 500 ? 'danger' : 'warn',
        dim: 'Token-2022',
        text: `Token-2022 transfer tax active: ${(feeBps / 100).toFixed(2)}% (${feeBps} bps) deducted on transfers/swaps.`,
      });
    }
  }

  let verdict = 'LOW RISK';
  let verdictTone = 'low';
  if (totalScore >= 70) { verdict = 'EXTREME TRAP'; verdictTone = 'extreme'; }
  else if (totalScore >= 50) { verdict = 'HIGH TRAP RISK'; verdictTone = 'high'; }
  else if (totalScore >= 30) { verdict = 'CAUTION'; verdictTone = 'caution'; }

  return {
    summary: p,
    score: totalScore,
    verdict,
    verdictTone,
    coverage: { count: coveredCount, total: 4, normalized },
    dimensions: {
      liquidity: dimLiq,
      volume: dimVol,
      holders: dimHolders,
      traders: dimTraders,
    },
    metrics: {
      slip5k,
      slip10k,
      ddFromHighPct,
      upperWickTraps,
      candleCount: candles.length,
      txPerBuyer,
      txPerSeller,
      top10NonLpPct,
      top1NonLpPct,
      latestHolders,
      holderDeltaPct,
      priceOverHolderWindowPct,
      divergenceLabel,
      topTradersSoldPct,
      soldBasis,
      sumRealizedUsd: Math.round(sumRealized),
      sumUnrealizedUsd: Math.round(sumUnrealized),
      exitedTradersCount: exitedCount,
      zeroBuyInsiderCount: zeroBuyInsiders.length,
      zeroBuyExtractedUsd: Math.round(zeroBuyExtractedUsd),
      mevBotCount: mevBots.length,
      mevExtractedUsd: Math.round(mevExtractedUsd),
    },
    findings,
    slippageLadder,
    candles,
    holderSeries,
    holders,
    traders,
    auditedAt: new Date().toISOString(),
  };
}
