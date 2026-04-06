/**
 * check-treasury-flow.js
 *
 * Reads current treasury + LP state and prints the expected distribution breakdown
 * for any upcoming bet. Run before and after a bet to verify fees + losses
 * are correctly routed.
 *
 * Usage:
 *   npx hardhat run scripts/check-treasury-flow.js --network base
 *
 * On a losing bet of amount A (2% platform fee):
 *   fee = A * 2%
 *   ├─ 20% of fee → platformTreasury wallet
 *   ├─ 65% of fee → treasury.seedFund (+= seedFundAmount)
 *   ├─ 10% of fee → treasury holder rewards (rewardPerShare accrual)
 *   └─  5% of fee → tarpsToken address (buyback)
 *   lpProfit = A * 98% → perpEngine.availableLiquidity
 *
 * On a winning bet of amount A with payout P:
 *   player receives P from TarpsBetting + perpEngine (via payoutBetProfit)
 *   perpEngine.availableLiquidity decreases by (P - A) = profit
 *   No treasury fees on a win.
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const TREASURY   = "0x2F5e90b561D7e634819a5CC14ce2F3abd98cf5E4";
const BETTING    = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const TOKEN2     = "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855";
const USDC       = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// Platform fee constants (must match TarpsBetting.sol)
const PLATFORM_FEE  = 200n;   // 2% in basis points
const BASIS_POINTS  = 10000n;

// Treasury split constants (must match TarpsTreasury.sol)
const PLATFORM_SHARE  = 2000n;  // 20% → dev wallet
const SEED_FUND_SHARE = 6500n;  // 65% → seed fund
const HOLDER_SHARE    = 1000n;  // 10% → holder rewards
// Remainder (5%) → tarpsToken buyback

const TREASURY_ABI = [
  "function seedFund() view returns (uint256)",
  "function platformTreasury() view returns (address)",
  "function tarpsToken() view returns (address)",
  "function totalFeesCollected(address) view returns (uint256)",
  "function rewardPerShare(address) view returns (uint256)",
  "function totalShares(address) view returns (uint256)",
];

const BETTING_ABI = [
  "function tokenPerpEngine(address) view returns (address)",
  "function totalOpenInterest(address) view returns (uint256)",
  "function totalActiveCollateral() view returns (uint256)",
  "function minBetAmount() view returns (uint256)",
  "function maxBetAmount() view returns (uint256)",
];

const PERP_ABI = [
  "function availableLiquidity() view returns (uint256)",
  "function getTotalBacking() view returns (uint256)",
  "function cachedLPValue() view returns (uint256)",
];

const USDC_ABI = [
  "function balanceOf(address) view returns (uint256)",
];

function fmt(n, decimals = 6) {
  return ethers.formatUnits(n, decimals);
}

async function main() {
  const provider = ethers.provider;

  const treasury = new ethers.Contract(TREASURY, TREASURY_ABI, provider);
  const betting  = new ethers.Contract(BETTING, BETTING_ABI, provider);
  const usdc     = new ethers.Contract(USDC, USDC_ABI, provider);

  const engineAddr    = await betting.tokenPerpEngine(TOKEN2);
  const perp          = new ethers.Contract(engineAddr, PERP_ABI, provider);
  const platformAddr  = await treasury.platformTreasury();
  const tarpsTokenAddr = await treasury.tarpsToken();

  // Read treasury state
  const [
    seedFund,
    totalFees,
    rewardPerShare,
    totalShares,
    platformBal,
    treasuryBal,
    tarpsTokenBal,
  ] = await Promise.all([
    // Raw storage slot 3 for seedFund (avoids RPC proxy caching issues)
    provider.getStorage(TREASURY, 3).then(r => BigInt(r)),
    treasury.totalFeesCollected(TOKEN2),
    treasury.rewardPerShare(TOKEN2),
    treasury.totalShares(TOKEN2),
    usdc.balanceOf(platformAddr),
    usdc.balanceOf(TREASURY),
    tarpsTokenAddr !== ethers.ZeroAddress ? usdc.balanceOf(tarpsTokenAddr) : 0n,
  ]);

  // Read perp engine state
  const [availableLiq, totalBacking, cachedLP] = await Promise.all([
    perp.availableLiquidity(),
    perp.getTotalBacking(),
    perp.cachedLPValue(),
  ]);

  // Read betting state
  const [openInterest, activeCollateral, minBet, maxBet] = await Promise.all([
    betting.totalOpenInterest(TOKEN2),
    betting.totalActiveCollateral(),
    betting.minBetAmount(),
    betting.maxBetAmount(),
  ]);

  console.log("═══════════════════════════════════════════════════");
  console.log("  TarpsBetting Treasury Flow State");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  Network:         ${hre.network.name}`);
  console.log();
  console.log("  ── Treasury (TarpsTreasury) ──────────────────────");
  console.log(`  seedFund:        ${fmt(seedFund)} USDC  (raw slot 3)`);
  console.log(`  USDC balance:    ${fmt(treasuryBal)} USDC`);
  console.log(`  totalFees[TOKEN2]: ${fmt(totalFees)} USDC`);
  console.log(`  rewardPerShare:  ${rewardPerShare.toString()} (WAD)`);
  console.log(`  totalShares:     ${fmt(totalShares, 18)} TOKEN2`);
  console.log();
  console.log("  ── Platform Wallet ──────────────────────────────");
  console.log(`  address:         ${platformAddr}`);
  console.log(`  USDC balance:    ${fmt(platformBal)} USDC`);
  console.log();
  if (tarpsTokenAddr !== ethers.ZeroAddress) {
    console.log("  ── TARPS Buyback Target ─────────────────────────");
    console.log(`  address:         ${tarpsTokenAddr}`);
    console.log(`  USDC balance:    ${fmt(tarpsTokenBal)} USDC`);
    console.log();
  }
  console.log("  ── PerpEngine ────────────────────────────────────");
  console.log(`  address:         ${engineAddr}`);
  console.log(`  availableLiq:    ${fmt(availableLiq)} USDC`);
  console.log(`  cachedLPValue:   ${fmt(cachedLP)} USDC`);
  console.log(`  totalBacking:    ${fmt(totalBacking)} USDC`);
  console.log();
  console.log("  ── Betting Open Interest ─────────────────────────");
  console.log(`  openInterest[TOKEN2]: ${fmt(openInterest)} USDC`);
  console.log(`  activeCollateral:     ${fmt(activeCollateral)} USDC`);
  console.log(`  minBetAmount:         ${fmt(minBet)} USDC`);
  console.log(`  maxBetAmount:         ${fmt(maxBet)} USDC`);
  console.log();

  // ── Expected distribution for a hypothetical 0.001 USDC losing bet ──────
  const exampleBet = 1000n; // 0.001 USDC (minimum)
  const fee        = exampleBet * PLATFORM_FEE / BASIS_POINTS;
  const feeToPlat  = fee * PLATFORM_SHARE  / BASIS_POINTS;
  const feeToSeed  = fee * SEED_FUND_SHARE / BASIS_POINTS;
  const feeToHold  = fee * HOLDER_SHARE    / BASIS_POINTS;
  const feeToBuyb  = fee - feeToPlat - feeToSeed - feeToHold;
  const lpProfit   = exampleBet - fee;
  const maxRisk    = totalBacking * 1000n / 10000n; // 10% of LP

  console.log("  ── Expected Flow (0.001 USDC losing bet) ─────────");
  console.log(`  Bet amount:      ${fmt(exampleBet)} USDC`);
  console.log(`  Platform fee(2%): ${fee} units (${fmt(fee)} USDC)`);
  console.log(`    → platformTreasury (20%): ${feeToPlat} units`);
  console.log(`    → seedFund        (65%): ${feeToSeed} units`);
  console.log(`    → holderRewards   (10%): ${feeToHold} units`);
  console.log(`    → tarps buyback    (5%): ${feeToBuyb} units`);
  console.log(`  LP profit   (98%): ${lpProfit} units (${fmt(lpProfit)} USDC)`);
  console.log();
  console.log(`  Current LP max risk budget: ${maxRisk} units (${fmt(maxRisk)} USDC)`);
  if (maxRisk < exampleBet) {
    console.log(`  ⚠️  Risk budget (${fmt(maxRisk)} USDC) < bet size (${fmt(exampleBet)} USDC)`);
    console.log(`     LP needs more backing to accept larger bets.`);
  }
  console.log("═══════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
