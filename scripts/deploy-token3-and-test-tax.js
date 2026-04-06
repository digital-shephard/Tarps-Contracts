/**
 * deploy-token3-and-test-tax.js
 *
 * Uses TOKEN3 (already deployed with fixed SwapRouter02 interface) to verify
 * the full tax-to-treasury flow:
 *
 *   buy swaps → buy tax (1%) accumulates in collectedTaxes
 *   swapTaxesManually() → TOKEN3 → USDC via SwapRouter02 → treasury.distributeFees
 *
 * TOKEN3: 0x7feA147Dda3c0bbc2cB682b68302eB33Ee1C0Ea7
 * Pool3:  0x1fcC6D690063D2696C68e86f93d5061cFce641f2
 *
 * Usage:
 *   npx hardhat run scripts/deploy-token3-and-test-tax.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
const fs   = require("fs");
const path = require("path");
require("dotenv").config();

const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE = 10000;

const TAXES_SWAPPED_TOPIC     = ethers.id("TaxesSwapped(uint256,uint256)");
const TAX_SWAP_DEFERRED_TOPIC = ethers.id("TaxSwapDeferred(uint256)");

const USDC_ABI = [
  "function approve(address,uint256) external returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) external payable returns (uint256)",
];
const TOKEN_ABI = [
  "function collectedTaxes() view returns (uint256)",
  "function taxStage() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function swapTaxesManually() external",
  "function uniswapV3Pool() view returns (address)",
];
const TREASURY_ABI = [
  "function totalFeesCollected(address) view returns (uint256)",
  "function rewardPerShare(address) view returns (uint256)",
  "function seedFund() view returns (uint256)",
  "function platformTreasury() view returns (address)",
];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];
const POOL_ABI  = [
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)",
];

function fmt(n, dec = 18) { return ethers.formatUnits(n, dec); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  const TREASURY_ADDR = state.steps.deployTreasury.address;
  const token3Entry  = state.testTokens?.token3;
  if (!token3Entry) throw new Error("TOKEN3 not found in state file — run deployment step first");

  const TOKEN3_ADDR = token3Entry.token;
  const POOL3_ADDR  = token3Entry.pool;

  console.log(`Network:   ${networkName}`);
  console.log(`Deployer:  ${deployer.address}`);
  console.log(`TOKEN3:    ${TOKEN3_ADDR}`);
  console.log(`Pool3:     ${POOL3_ADDR}`);
  console.log(`Treasury:  ${TREASURY_ADDR}`);

  const usdc     = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router   = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);
  const treasury = new ethers.Contract(TREASURY_ADDR, TREASURY_ABI, deployer);
  const token3   = new ethers.Contract(TOKEN3_ADDR, TOKEN_ABI, deployer);
  const pool     = new ethers.Contract(POOL3_ADDR, POOL_ABI, deployer);
  const erc20    = new ethers.Contract(USDC, ERC20_ABI, deployer);

  // ── Step 1: Accumulate buy taxes (skip if already sufficient) ────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 1: Accumulate buy taxes via buy swaps");
  console.log("══════════════════════════════════════════════════════");

  const [collectedBefore, poolUsdcBefore, poolLiq, poolSlot0] = await Promise.all([
    token3.collectedTaxes(),
    erc20.balanceOf(POOL3_ADDR),
    pool.liquidity(),
    pool.slot0(),
  ]);

  console.log(`\n  collectedTaxes (current): ${fmt(collectedBefore)} TOKEN3`);
  console.log(`  Pool USDC balance:         ${fmt(poolUsdcBefore, 6)} USDC`);
  console.log(`  Pool liquidity:            ${poolLiq.toString()}`);
  console.log(`  Pool tick:                 ${poolSlot0.tick}`);

  if (poolLiq === 0n) {
    console.log(`\n  ⚠ Pool has 0 active liquidity — price may be out of LP range.`);
  }

  if (collectedBefore > 0n) {
    console.log(`\n  collectedTaxes already > 0 — skipping buy swaps`);
  } else {
    const BUY_AMOUNT    = 1_000n;  // 0.001 USDC each (6 decimals)
    const NUM_BUYS      = 5;
    const totalApproval = BUY_AMOUNT * BigInt(NUM_BUYS);

    const usdcBal = await usdc.balanceOf(deployer.address);
    console.log(`\n  Deployer USDC: ${fmt(usdcBal, 6)}`);
    if (usdcBal < totalApproval) throw new Error(`Insufficient USDC: need ${fmt(totalApproval,6)}, have ${fmt(usdcBal,6)}`);

    const approveSwapTx = await usdc.approve(ROUTER, totalApproval);
    await approveSwapTx.wait();
    console.log(`  Approved ${fmt(totalApproval,6)} USDC to router`);

    for (let i = 0; i < NUM_BUYS; i++) {
      if (i > 0) {
        process.stdout.write("  Waiting 3s...");
        await sleep(3000);
        process.stdout.write(" ok\n");
      }
      const buyTx = await router.exactInputSingle({
        tokenIn: USDC, tokenOut: TOKEN3_ADDR, fee: POOL_FEE,
        recipient: deployer.address, amountIn: BUY_AMOUNT,
        amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
      });
      const buyRcpt = await buyTx.wait();
      console.log(`  Buy ${i+1}/${NUM_BUYS}  block: ${buyRcpt.blockNumber}  tx: ${buyTx.hash}`);
    }

    const collectedAfterBuys = await token3.collectedTaxes();
    const poolUsdcAfterBuys  = await erc20.balanceOf(POOL3_ADDR);
    console.log(`\n  collectedTaxes after buys: ${fmt(collectedAfterBuys)} TOKEN3`);
    console.log(`  Pool USDC after buys:      ${fmt(poolUsdcAfterBuys, 6)} USDC`);
  }

  // ── Step 2: Trigger tax swap and verify treasury ──────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 2: swapTaxesManually → treasury");
  console.log("══════════════════════════════════════════════════════");

  const platformAddr = await treasury.platformTreasury();
  const [totalFeesBefore, seedFundBefore, platformBalBefore, collectedNow] = await Promise.all([
    treasury.totalFeesCollected(TOKEN3_ADDR),
    treasury.seedFund(),
    erc20.balanceOf(platformAddr),
    token3.collectedTaxes(),
  ]);

  console.log(`\n  Baseline:`);
  console.log(`    totalFees[TOKEN3]:  ${fmt(totalFeesBefore, 6)} USDC`);
  console.log(`    seedFund:           ${fmt(seedFundBefore, 6)} USDC`);
  console.log(`    platform USDC:      ${fmt(platformBalBefore, 6)} USDC`);
  console.log(`    collectedTaxes:     ${fmt(collectedNow)} TOKEN3`);

  if (collectedNow === 0n) throw new Error("collectedTaxes is 0 — nothing to swap. Buys may have failed.");

  console.log(`\n→ Calling swapTaxesManually()...`);
  const swapTx = await token3.swapTaxesManually({ gasLimit: 600_000n });
  const swapRcpt = await swapTx.wait();
  console.log(`  tx: ${swapTx.hash}  block: ${swapRcpt.blockNumber}  gasUsed: ${swapRcpt.gasUsed}`);
  // Wait 2 extra blocks for RPC state to propagate
  process.stdout.write("  Waiting for state propagation...");
  await sleep(4000);
  process.stdout.write(" ok\n");

  const swappedLog  = swapRcpt.logs.find(l => l.topics[0] === TAXES_SWAPPED_TOPIC);
  const deferredLog = swapRcpt.logs.find(l => l.topics[0] === TAX_SWAP_DEFERRED_TOPIC);

  let swappedUsdcAmt = 0n;
  console.log("\n  Events:");
  if (swappedLog) {
    const [tokenAmt, usdcAmt] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256","uint256"], swappedLog.data);
    swappedUsdcAmt = usdcAmt;
    console.log(`  ✓ TaxesSwapped: ${fmt(tokenAmt)} TOKEN3 → ${fmt(usdcAmt, 6)} USDC`);
  } else if (deferredLog) {
    const [tokenAmt] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], deferredLog.data);
    console.log(`  ✗ TaxSwapDeferred: ${fmt(tokenAmt)} TOKEN3 — swap failed`);
    console.log(`    (If SwapRouter selector bug was fixed in TOKEN3, this shouldn't happen)`);
  } else {
    console.log(`  ✗ No swap event found`);
  }

  const [totalFeesAfter, seedFundAfter, platformBalAfter, collectedFinal] = await Promise.all([
    treasury.totalFeesCollected(TOKEN3_ADDR),
    treasury.seedFund(),
    erc20.balanceOf(platformAddr),
    token3.collectedTaxes(),
  ]);

  const dTotalFees = totalFeesAfter - totalFeesBefore;
  const dSeedFund  = seedFundAfter  - seedFundBefore;
  const dPlatform  = platformBalAfter - platformBalBefore;

  // ── Result ────────────────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Result");
  console.log("══════════════════════════════════════════════════════");
  console.log(`  TaxesSwapped:          ${swappedLog ? "YES ✓" : "NO ✗"}`);
  console.log(`  collectedTaxes after:  ${fmt(collectedFinal)} TOKEN3`);
  console.log(`  totalFees[TOKEN3] Δ:   +${fmt(dTotalFees, 6)} USDC`);
  console.log(`  seedFund Δ:            +${fmt(dSeedFund, 6)} USDC`);
  console.log(`  platform wallet Δ:     +${fmt(dPlatform, 6)} USDC`);

  if (swappedUsdcAmt > 0n) {
    const expPlatform = swappedUsdcAmt * 2000n / 10000n;
    const expSeedFund = swappedUsdcAmt * 6500n / 10000n;
    const expHolders  = swappedUsdcAmt * 1000n / 10000n;
    const expBuyback  = swappedUsdcAmt - expPlatform - expSeedFund - expHolders;
    console.log(`\n  Expected splits (from ${fmt(swappedUsdcAmt,6)} USDC):`);
    console.log(`    platformTreasury (20%): ${fmt(expPlatform,6)} USDC  actual: ${fmt(dPlatform,6)}`);
    console.log(`    seedFund         (65%): ${fmt(expSeedFund,6)} USDC  actual: ${fmt(dSeedFund,6)}`);
    console.log(`    holderRewards    (10%): ${fmt(expHolders,6)} USDC`);
    console.log(`    tarps buyback     (5%): ${fmt(expBuyback,6)} USDC`);
  }

  console.log("\n══════════════════════════════════════════════════════");
  if (swappedLog && dTotalFees > 0n) {
    console.log("  ✓ PASS — tax swap fired and treasury received USDC");
    console.log("  ✓ Fixed SwapRouter02 interface is working correctly");
  } else if (deferredLog) {
    console.log("  ✗ FAIL — TaxSwapDeferred (possible slippage or low pool liquidity)");
    console.log("    Try buying more TOKEN3 to seed USDC into the pool, then retry.");
  } else {
    console.log("  ✗ FAIL — no swap event");
  }
  console.log("══════════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
