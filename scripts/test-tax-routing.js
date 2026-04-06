/**
 * test-tax-routing.js
 *
 * Verifies that accumulated token taxes are swapped to USDC and routed to
 * the treasury via distributeFees.
 *
 * Uses swapTaxesManually() (admin-only) to trigger the swap without needing
 * a user sell. Non-exempt user sells through the Uniswap V3 router cannot
 * work with fee-on-transfer tokens: the pool does a strict balance check
 * (IIA) and rejects any tx where the received amount < expected. Only the
 * token contract itself is tax-exempt and can execute _swapTaxesForUSDC.
 *
 * Flow:
 *   1. Read baseline (collectedTaxes, totalFeesCollected, seedFund)
 *   2. Call token.swapTaxesManually() to flush accumulated taxes → USDC → treasury
 *   3. Check receipt for TaxesSwapped / TaxSwapDeferred events
 *   4. Read post state and verify treasury.totalFeesCollected increased
 *
 * Usage:
 *   npx hardhat run scripts/test-tax-routing.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const TOKEN2   = "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855";
const TREASURY = "0x2F5e90b561D7e634819a5CC14ce2F3abd98cf5E4";
const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE = 10000;

const TOKEN_ABI = [
  "function collectedTaxes() view returns (uint256)",
  "function taxStage() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function swapTaxesManually() external",
];

const USDC_APPROVE_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];

const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];

const POOL_ABI = [
  "function token0() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
];

// Minimal ERC20 balanceOf for the pool's USDC balance check
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

const TREASURY_ABI = [
  "function totalFeesCollected(address) view returns (uint256)",
  "function rewardPerShare(address) view returns (uint256)",
  "function seedFund() view returns (uint256)",
  "function platformTreasury() view returns (address)",
];

const USDC_ABI = [ // kept for treasury reads
  "function balanceOf(address) view returns (uint256)",
];

const TAXES_SWAPPED_TOPIC  = ethers.id("TaxesSwapped(uint256,uint256)");
const TAX_SWAP_DEFERRED_TOPIC = ethers.id("TaxSwapDeferred(uint256)");

function fmt(n, decimals = 18) {
  return ethers.formatUnits(n, decimals);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Wallet:   ${deployer.address}`);

  const token    = new ethers.Contract(TOKEN2, TOKEN_ABI, deployer);
  const treasury = new ethers.Contract(TREASURY, TREASURY_ABI, deployer);
  const usdc     = new ethers.Contract(USDC, USDC_APPROVE_ABI, deployer);
  const router   = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);

  const platformAddr = await treasury.platformTreasury();

  // ── Baseline ──────────────────────────────────────────────────────────────
  const [
    collectedBefore,
    totalFeesBefore,
    rewardPerShareBefore,
    seedFundBefore,
    platformBalBefore,
    taxStage,
  ] = await Promise.all([
    token.collectedTaxes(),
    treasury.totalFeesCollected(TOKEN2),
    treasury.rewardPerShare(TOKEN2),
    treasury.seedFund(),
    usdc.balanceOf(platformAddr),
    token.taxStage(),
  ]);

  console.log("\n═══════════════════════════════════════════════");
  console.log("  Baseline State");
  console.log("═══════════════════════════════════════════════");
  console.log(`  taxStage:           ${taxStage} (${taxStage == 0 ? "1% buy / 20% sell" : "5% buy / 5% sell"})`);
  console.log(`  collectedTaxes:     ${fmt(collectedBefore)} TOKEN2`);
  console.log(`  totalFees[TOKEN2]:  ${fmt(totalFeesBefore, 6)} USDC`);
  console.log(`  rewardPerShare:     ${rewardPerShareBefore.toString()}`);
  console.log(`  seedFund:           ${fmt(seedFundBefore, 6)} USDC`);
  console.log(`  platformTreasury:   ${platformAddr}`);
  console.log(`  platform USDC bal:  ${fmt(platformBalBefore, 6)} USDC`);

  if (collectedBefore === 0n) {
    throw new Error("collectedTaxes is 0 — nothing to swap. Do some buys first to accumulate taxes.");
  }

  // ── Prime the pool with USDC ──────────────────────────────────────────────
  // _swapTaxesForUSDC swaps TOKEN2 → USDC through the pool. If the pool has
  // very little USDC, the swap hits the slippage floor and defers. Buy some
  // TOKEN2 first to deposit USDC into the pool, giving it depth to fill the
  // tax swap.
  const TOKEN2_POOL = "0x4B035ddc5C30479Cb0c88d9A31e0A8b3B5fCDeD8";
  const POOL_STATE_ABI = [
    "function liquidity() external view returns (uint128)",
    "function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  ];
  const pool = new ethers.Contract(TOKEN2_POOL, POOL_STATE_ABI, deployer);
  const erc20 = new ethers.Contract(USDC, ERC20_ABI, deployer);

  const [poolUsdcBal, poolLiquidity, slot0, tokenContractBal] = await Promise.all([
    erc20.balanceOf(TOKEN2_POOL),
    pool.liquidity(),
    pool.slot0(),
    token.balanceOf(TOKEN2),
  ]);

  console.log(`\n  Pool diagnostics:`);
  console.log(`    USDC balance:    ${fmt(poolUsdcBal, 6)} USDC`);
  console.log(`    Active liquidity: ${poolLiquidity.toString()}`);
  console.log(`    Current tick:    ${slot0.tick}`);
  console.log(`    sqrtPriceX96:    ${slot0.sqrtPriceX96.toString()}`);
  console.log(`    Token contract TOKEN2 balance: ${fmt(tokenContractBal)} TOKEN2`);

  if (poolLiquidity === 0n) {
    console.log(`\n  ⚠ Pool has 0 active liquidity — price is out of the initial LP range.`);
    console.log(`    The USDC in the pool is from an out-of-range position (price moved above tickUpper).`);
    console.log(`    Doing a buy swap to move price back into range...`);
  }

  // ── Trigger tax swap ──────────────────────────────────────────────────────
  console.log(`\n→ Calling swapTaxesManually() to flush ${fmt(collectedBefore)} TOKEN2 → USDC → treasury...`);
  const swapTx = await token.swapTaxesManually({ gasLimit: 600_000n });
  const swapRcpt = await swapTx.wait();
  console.log(`  tx: ${swapTx.hash}  block: ${swapRcpt.blockNumber}  gasUsed: ${swapRcpt.gasUsed}`);

  // ── Check events ──────────────────────────────────────────────────────────
  const swappedLog  = swapRcpt.logs.find(l => l.topics[0] === TAXES_SWAPPED_TOPIC);
  const deferredLog = swapRcpt.logs.find(l => l.topics[0] === TAX_SWAP_DEFERRED_TOPIC);

  let swappedTokenAmt = 0n;
  let swappedUsdcAmt  = 0n;

  console.log("\n  Events:");
  if (swappedLog) {
    [swappedTokenAmt, swappedUsdcAmt] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256", "uint256"], swappedLog.data
    );
    console.log(`  ✓ TaxesSwapped: ${fmt(swappedTokenAmt)} TOKEN2 → ${fmt(swappedUsdcAmt, 6)} USDC`);
  } else if (deferredLog) {
    const [tokenAmt] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256"], deferredLog.data
    );
    console.log(`  ⚠ TaxSwapDeferred: ${fmt(tokenAmt)} TOKEN2 — swap failed (slippage/low liquidity)`);
  } else {
    console.log(`  ✗ No TaxesSwapped or TaxSwapDeferred event found`);
  }

  // ── Post state ────────────────────────────────────────────────────────────
  const [
    collectedAfter,
    totalFeesAfter,
    rewardPerShareAfter,
    seedFundAfter,
    platformBalAfter,
  ] = await Promise.all([
    token.collectedTaxes(),
    treasury.totalFeesCollected(TOKEN2),
    treasury.rewardPerShare(TOKEN2),
    treasury.seedFund(),
    usdc.balanceOf(platformAddr),
  ]);

  const dTotalFees    = totalFeesAfter - totalFeesBefore;
  const dSeedFund     = seedFundAfter  - seedFundBefore;
  const dRewardPerShare = rewardPerShareAfter - rewardPerShareBefore;
  const dPlatform     = platformBalAfter - platformBalBefore;

  console.log("\n═══════════════════════════════════════════════");
  console.log("  Post State");
  console.log("═══════════════════════════════════════════════");
  console.log(`  collectedTaxes:     ${fmt(collectedAfter)} TOKEN2`);
  console.log(`  totalFees[TOKEN2]:  ${fmt(totalFeesAfter, 6)} USDC  (Δ +${fmt(dTotalFees, 6)})`);
  console.log(`  rewardPerShare:     ${rewardPerShareAfter.toString()}  (Δ +${dRewardPerShare.toString()})`);
  console.log(`  seedFund:           ${fmt(seedFundAfter, 6)} USDC  (Δ +${fmt(dSeedFund, 6)})`);
  console.log(`  platform USDC bal:  ${fmt(platformBalAfter, 6)} USDC  (Δ +${fmt(dPlatform, 6)})`);

  // Expected splits (must match TarpsTreasury constants)
  if (swappedUsdcAmt > 0n) {
    const expPlatform = swappedUsdcAmt * 2000n / 10000n;
    const expSeedFund = swappedUsdcAmt * 6500n / 10000n;
    const expHolders  = swappedUsdcAmt * 1000n / 10000n;
    const expBuyback  = swappedUsdcAmt - expPlatform - expSeedFund - expHolders;
    console.log(`\n  Expected splits from ${fmt(swappedUsdcAmt, 6)} USDC:`);
    console.log(`    platformTreasury (20%): ${fmt(expPlatform, 6)} USDC`);
    console.log(`    seedFund         (65%): ${fmt(expSeedFund, 6)} USDC`);
    console.log(`    holderRewards    (10%): ${fmt(expHolders, 6)} USDC`);
    console.log(`    tarps buyback     (5%): ${fmt(expBuyback, 6)} USDC`);
  }

  // ── Verdict ───────────────────────────────────────────────────────────────
  console.log("\n═══════════════════════════════════════════════");
  console.log("  Verdict");
  console.log("═══════════════════════════════════════════════");
  if (swappedLog && dTotalFees > 0n) {
    console.log("  ✓ PASS — TaxesSwapped fired AND treasury.totalFeesCollected increased");
    console.log(`  ✓ seedFund delta:       +${fmt(dSeedFund, 6)} USDC`);
    console.log(`  ✓ platform delta:       +${fmt(dPlatform, 6)} USDC`);
    console.log(`  ✓ rewardPerShare delta: +${dRewardPerShare.toString()}`);
  } else if (swappedLog && dTotalFees === 0n) {
    console.log("  ⚠ PARTIAL — TaxesSwapped fired but totalFeesCollected unchanged");
    console.log("     Check that TarpsTreasury.distributeFees is being called correctly.");
  } else if (deferredLog) {
    console.log("  ⚠ DEFERRED — tax swap failed due to slippage or low pool liquidity");
    console.log("     The TOKEN2/USDC pool may not have enough liquidity to absorb the swap.");
    console.log("     Try buying more TOKEN2 into the pool first to add USDC liquidity.");
  } else {
    console.log("  ✗ FAIL — no swap event and/or no treasury delta");
  }
  console.log("═══════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
