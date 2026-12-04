# Solana Long-Tail Liquidity & Trap Auditor (v2.3)

**Live Demo:** [https://solana-trap-auditor.onrender.com](https://solana-trap-auditor.onrender.com)  
*(Hosted on Render Free Tier — first load after inactivity may take ~50s to wake up.)*

**A zero-dependency quantitative diagnostic terminal that exposes thin-pool exit traps, unrevoked Solana Mint/Freeze honeypots, wash turnover, post-dump bagholder lock-ins, asymmetric insider dumping, and MEV bot extraction across Solana long-tail pools.**

Built for the **Superteam Earn x CoinGecko Long Tail Hackathon** (`Analytics, Data & Media` track).

---

## Why This Exists

Standard Solana token dashboards highlight headline `24h +1,000%` pumps while burying structural exit traps. In long-tail pools, retail traders routinely enter tokens where:
- A **$5,000 market sell incurs 15%-40% CPMM price impact** (and even sharper slippage on single-sided CLMM/DLMM bins);
- **Freeze Authority, Mint Authority, or Token-2022 Permanent Delegate / Transfer Tax** remains active on-chain;
- Price has already collapsed **-75% to -85% from peak** while thousands of trapped holders stay locked in (`Bagholder Trap`);
- **Zero-buy / asymmetric-dump insider wallets** and **high-frequency MEV bots** have already drained multiples of the remaining pool reserve.

**Solana Trap Auditor** combines **CoinGecko Analyst Onchain API** telemetry with live **Solana Mainnet RPC** inspection to deliver an instant **0-100 Trap Risk Audit**.

---

## Core Capabilities

1. **Solana Long-Tail Scanner (`Megafilter`)**: Real-time screening across Raydium, PumpSwap, Meteora, and Orca with liquidity band filters (`$1k-$250k Micro Traps`, `$5k-$5M Long-Tail`, `$50k-$20M Mid-Cap`) and instant `Highest Risk` ranking.
2. **4-Dimension Quantitative Trap Engine + Solana Mint/Freeze Honeypot Audit**:
   - **On-Chain Solana Mint & Token-2022 Audit (`getAccountInfo`)**: Flags unrevoked `Freeze Authority` (honeypot risk), unrevoked `Mint Authority` (inflation rug risk), `Permanent Delegate`, and Token-2022 transfer tax extensions (bounded 3.5s RPC timeout with graceful degradation).
   - **Liquidity & Exit Reality**: Constant-product (`CPMM`) slippage ladder (`$1k` to `$50k` + custom sell simulator), explicit `CLMM/DLMM` lower-bound warnings, zero-liquidity hard circuit breaker, and `FDV / Liquidity` overhang checks with false-positive protection for verified mature multi-venue pools (`>= 7d / 30d` age).
   - **Wash Volume & Breakout Rejection**: `24h Vol / Liquidity` churn, repetitive wallet trade ratios (`buys/buyer`), 168h hourly upper-wick rejection rate, and drawdown from peak (`OHLCV`).
   - **Holders & Aligned Price-vs-Holders Divergence**: Auto-tags LP/DEX/vault contracts for true **Non-LP Top-10 concentration**, and aligns 168h price candles against the 7-day holder curve intersection to classify `Bagholder Trap (Post-Dump)`, `Bearish Pump Divergence`, or `Organic Expansion`.
   - **Insiders & Ex-MEV Smart-Money Exit**: Flags zero-buy and asymmetric-dump insiders (`sellAmt > 2.5x buyAmt`) separately from CEX-to-DEX transfers on mature assets, and isolates MEV bots (`>= 200` trades) from human realized PnL and smart-money exit ratios.
   - **Coverage-Normalized Scoring**: Normalizes scores for newly deployed pools with partial indexing so unindexed micro-pools never receive misleading `LOW RISK` ratings.
3. **Solana Wallet Exit-Risk Scanner (Read-Only Phantom + RPC)**: Connect Phantom (strictly read-only, zero transaction signing), paste any Solana address, or click **`Demo: Scan Pool Top Holder`** to batch-price up to 90 SPL mints via CoinGecko, filter dust (`< $1`), rank by real USD position size, and compute exact **position-sized exit slippage**.
4. **Media & Verification Export**: One-click **`Copy X Alert`** (ready-to-post quantitative risk thread summary) and **`Export JSON`** structured audit artifact.

---

## CoinGecko Analyst API & Solana RPC Endpoints Used

| Source & Endpoint | Role in Auditor |
| :--- | :--- |
| `GET /onchain/pools/megafilter` | Real-time Solana long-tail pool discovery with liquidity & sorting filters |
| `GET /onchain/search/pools` & `/tokens/{addr}/pools` | Lookup by Solana mint, pool address, or ticker with flagship base-pool ranking |
| `GET /onchain/simple/networks/solana/token_price/{mints}` | Batch USD pricing of up to 90 SPL holdings per wallet scan |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=168` | 7-day hourly candlestick structure, peak drawdown & upper-wick rejection rate |
| `GET /onchain/networks/solana/tokens/{addr}/top_holders` | Top-15 holders with LP/vault filtering for true non-LP whale share |
| `GET /onchain/networks/solana/tokens/{addr}/holders_chart?days=7` | 7-day holder count curve aligned with 168h price history |
| `GET /onchain/networks/solana/tokens/{addr}/top_traders` | Realized vs. unrealized PnL, asymmetric-dump insider detection & MEV isolation |
| `Solana RPC getAccountInfo / getTokenAccountsByOwner` | Live Mint/Freeze/Token-2022 honeypot checks & read-only wallet SPL balances |

---

## Security & Audit Hardening (v2.3)

- **Zero Blue-Chip False Positives**: `wSOL`, `JUP`, and `BONK` verified as `MATURE POOL` / `LOW RISK` with active Mint/Freeze checks and strict base-pool resolution.
- **API & Input Security**: Strict Solana Base58 validation on `/api/audit` (blocks upstream path traversal/SSRF), removal of spoofable `token` query parameters, integer sanitization on liquidity filters, XSS HTML escaping, and safe HTTPS link validation.
- **Abuse & Quota Protection**: Per-IP sliding-window rate limiting (`429` + `Retry-After`) with proxy-aware IP extraction, bounded memory maps, TTL response caching, and explicit `503` handling (never caching empty wallets during RPC outages).

---

## Architecture

- **Backend (`server.mjs`, `auditor.mjs`)**: Pure **Node.js 22+ standard library** (`node:http`, native `fetch`), zero npm dependencies, server-side `.env` API key isolation.
- **Frontend (`public/index.html`, `public/styles.css`, `public/app.js`)**: Dark-mode quantitative terminal powered by **Apache ECharts 5**, responsive layout, `AbortController` race guards, and non-JSON error resilience.

---

## Quickstart (Run Locally in 30 Seconds)

**Prerequisites:** Node.js `v22+` and a CoinGecko Analyst/Pro API key.

```bash
git clone https://github.com/bobo8866/solana-trap-auditor.git
cd solana-trap-auditor
cp .env.example .env
# Set CG_API_KEY in .env (and optionally SOLANA_RPC_URL)
node server.mjs
```

Open **`http://127.0.0.1:8895`** in your browser.

---

## License

MIT
