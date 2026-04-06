# Tap Trading — Mainnet Test Guide

How to place and settle a real bet on Base mainnet against TarpsToken2.

---

## Deployed Addresses

| Contract | Address |
|---|---|
| TarpsBetting (proxy) | `0xb03528AC018021725cDF4082182dca7D8988D44b` |
| TarpsPriceOracle (v2) | `0xF603712bd009BfA8957237924B774d3895A4c446` |
| TarpsToken2 | `0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855` |
| TOKEN2/USDC pool | `0x4B035ddc5C30479Cb0c88d9A31e0A8b3B5fCDeD8` |
| USDC (Base) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |

Current settings (as of last run):
- `minCardinality` = 10
- `minBetAmount` = 1000 (0.001 USDC)
- `maxBetAmount` = 10,000,000 (10 USDC)
- `windowDuration` = 30s
- `minDelayBeforeWindow` = 10s

---

## Prerequisites

- `.env` with `PRIVATE_KEY` and `BASE_RPC_URL`
- Deployer wallet (`0xe054b6905b5Adb2E39B0405Cec9f08b1cAF4f9A6`) needs at least **0.01 USDC** for a test run (3 prep swaps + 1 pool ping + 1 bet)
- ETH for gas (Base gas is negligible — a few cents)

---

## Full End-to-End Test

Run a single script that handles everything:

```bash
npx hardhat run scripts/test-bet-e2e.js --network base
```

> **Note**: Requires `gasPrice: 10_000_000` in `hardhat.config.js` for the `base` network entry (already set). Without it, Hardhat's fee estimation hangs or submits too-low gas prices.

This script:
1. Does 3 prep swaps (0.001 USDC each, in separate blocks) to write fresh observations to the pool's ring buffer
2. Gets current oracle price, sets target at +5%, previews multiplier
3. Approves USDC and places the bet
4. Waits for the 30s window to close
5. Does a pool ping (tiny swap) to write an observation AFTER endTime
6. Calls `settleBet` and prints the result

Expected output:
```
→ Writing 3 fresh pool observations (prep swaps)...
  Prep swap 1/3 — block ...
  Prep swap 2/3 — block ...
  Prep swap 3/3 — block ...

Current price: 0.000000000165... WAD
Target price:  0.000000000173... (+5%, isLong=true)
Multiplier:    1.0001x (raw: 10001)

→ Approving 0.001 USDC to TarpsBetting...
→ Placing bet ...  betId: N
→ Waiting 90s for window to close...
→ Pool ping...
→ Settling bet N...

═══════════════════════════════════════
  Settled:      true
  Won:          true/false
  Amount:       0.001 USDC
═══════════════════════════════════════
```

---

## If You Need to Re-initialize the Pool First

Only needed if `observationCardinality < minCardinality` (check with debug-oracle.js or slot0):

```bash
npx hardhat run scripts/setup-cardinality.js --network base
```

Then immediately run the E2E test — the setup script's observations serve as the "before" bracketing point.

---

## Why the Prep Swaps Matter

The Uniswap V3 `pool.observe()` binary search needs observations that **bracket** the bet window:
- **Before observation** — one of the 3 prep swaps (happens right before the bet)
- **After observation** — the pool ping (done right after `endTime`)

With `minCardinality=10` the ring buffer holds only 10 observations. If those slots get overwritten by other activity before settlement, `_getHistoricalTWAP` returns 0 and the bet stays unsettled. The prep swaps ensure fresh "before" observations exist immediately before each test run.

For production: raise cardinality to 100+ so this isn't a concern.

---

## Troubleshooting

**`settled=false` after settleBet tx**
Normal — RPC provider caches state. The bet IS settled on-chain. Wait ~5s and re-read, or check the `BetSettled` event. Confirmed: `refundBet` will revert with "Already settled" if it actually settled.

**`settleBet` tx succeeds but nothing happens (no `BetSettled` event)**
`_getHistoricalTWAP` returned 0. Causes:
- Pool ping was skipped or landed in the same block as `settleBet` on a different node
- Ring buffer observations were overwritten between ping and settle (another tx hit the pool)
- Solution: re-run `test-bet-e2e.js` which does the ping immediately before settle

**`Pool cardinality insufficient` revert on `placeBet`**
Run `setup-cardinality.js` first, then immediately run `test-bet-e2e.js`.

**`Window too soon` revert on `placeBet`**
The script reads block timestamp AFTER the approve tx. If the approve tx was slow, the computed `startTimestamp` may have expired. Re-run the script.

**`Multiplier too low` error**
The LP pool's available risk budget is exhausted or the target is too close to spot. The 5% target is hardcoded in the script — try running again after prior bets settle.

**Script hangs on `swapTx.wait()`**
Transient RPC issue. Kill and re-run. Check `npx hardhat run scripts/check-nonce.js --network base` to confirm no stuck txs (confirmed nonce should equal pending nonce).

---

## Manual Steps (if you don't want to use the E2E script)

```bash
# 1. Setup (only once, or if cardinality dropped)
npx hardhat run scripts/setup-cardinality.js --network base

# 2. Place and settle a bet (includes prep swaps + pool ping)
npx hardhat run scripts/test-bet-e2e.js --network base
```

The older `test-bet.js` still works but assumes fresh observations already exist in the ring buffer — use `test-bet-e2e.js` instead.

---

## Verifying Fees & Player Losses Go to Treasury

Run the treasury flow check at any time:

```bash
npx hardhat run scripts/check-treasury-flow.js --network base
```

This shows:
- Current `seedFund`, LP backing, open interest
- `totalFeesCollected[TOKEN2]` (cumulative 2% fees from losing bets)
- Expected per-bet distribution breakdown

**On a losing bet (amount A):**
| Destination | Amount | Who |
|---|---|---|
| `treasury.distributeFees` (2%) | `fee = A * 2%` | Pulled from TarpsBetting via `forceApprove` |
| → platformTreasury (20% of fee) | `A * 0.4%` | Dev wallet (direct transfer) |
| → seedFund (65% of fee) | `A * 1.3%` | Treasury contract storage |
| → holderRewards (10% of fee) | `A * 0.2%` | Treasury `rewardPerShare` accrual |
| → tarps buyback (5% of fee) | `A * 0.1%` | `tarpsToken` address |
| `perpEngine.receiveBetLoss` (98%) | `A * 98%` | `availableLiquidity += amount` |

**Confirmed with bets 4 & 5 on Base mainnet** (0.001 USDC each, both losses):
- `seedFund` delta: +13 units each (65% of 20 fee) ✓
- `perpEngine.availableLiquidity` delta: +980 units each (98% of 1000) ✓
- `totalFeesCollected[TOKEN2]` delta: +20 units each ✓

**On a winning bet:** no treasury fees; profit comes from `perpEngine.payoutBetProfit`.

---

## Raising Limits for Production

When ready to go live, run these admin calls:

```js
// minCardinality: 10 → 100
await betting.setMinCardinality(100);

// minBetAmount: 0.001 USDC → 1 USDC
await betting.setBetLimits(1_000_000n, 10_000_000n, 50_000_000_000n);

// Pool cardinality: 10 → 100 (on the pool itself)
await pool.increaseObservationCardinalityNext(100);
// Then do ~90 more swaps across separate blocks to fill the new slots
```
