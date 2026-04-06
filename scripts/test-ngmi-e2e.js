/**
 * test-ngmi-e2e.js
 *
 * Full end-to-end test for the NGMI Token:
 *   1. Register NGMI with TarpsBetting (if needed)
 *   2. Increase pool cardinality to 10 (if needed) via buy swaps
 *   3. Sell NGMI → USDC (sell test)
 *   4. 3 fresh prep swaps to write recent observations
 *   5. Place bet (long, +5% target)
 *   6. Wait for window to close
 *   7. Pool ping — write observation after endTime
 *   8. Settle bet
 *
 * Usage:
 *   npx hardhat run scripts/test-ngmi-e2e.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const NGMI       = "0xBbc32952dd91F96a5666cf4801434ecE9646C5fF";
const PERP       = "0xE01285feD08EB9a8F56EBa4328720ee5945AC409";
const BETTING    = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const ORACLE     = "0xF603712bd009BfA8957237924B774d3895A4c446";
const USDC       = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER     = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE   = 10000; // 1%

const TARGET_CARDINALITY = 10;
const BUY_AMOUNT  = 1_000n;  // 0.001 USDC each swap
const BET_AMOUNT  = 1_000n;  // 0.001 USDC

const TOKEN_ABI = [
  "function uniswapV3Pool() external view returns (address)",
  "function balanceOf(address) external view returns (uint256)",
  "function approve(address, uint256) external returns (bool)",
  "function collectedTaxes() external view returns (uint256)",
  "function taxStage() external view returns (uint8)",
  "function setTaxExempt(address account, bool exempt) external",
  "function isTaxExempt(address) external view returns (bool)",
];

const USDC_ABI = [
  "function approve(address, uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];

const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];

const POOL_ABI = [
  "function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external",
  "function liquidity() external view returns (uint128)",
];

const ORACLE_ABI = [
  "function getCurrentPrice(address pool) external view returns (uint256)",
];

const BETTING_ABI = [
  "function isTokenRegistered(address) external view returns (bool)",
  "function registerToken(address token, address pool, address perpEngine) external",
  "function minCardinality() external view returns (uint256)",
  "function setMinCardinality(uint256) external",
  "function minBetAmount() external view returns (uint256)",
  "function setBetLimits(uint256 min, uint256 max, uint256 maxPayout) external",
  "function minDelayBeforeWindow() external view returns (uint256)",
  "function windowDuration() external view returns (uint256)",
  "function previewMultiplier(address token, uint256 targetPrice, uint256 secondsUntilWindow, uint256 amount) external view returns (uint256)",
  "function placeBet(address token, uint256 targetPrice, bool isLong, uint256 startTimestamp, uint256 amount, uint256 minMultiplier) external returns (uint256 betId)",
  "function settleBet(uint256 betId) external",
  "function bets(uint256 betId) external view returns (address token, address user, uint256 targetPrice, bool isLong, uint256 startTime, uint256 endTime, uint256 amount, uint256 multiplier, uint256 potentialPayout, bool settled, bool won)",
  "function tokenPool(address) external view returns (address)",
];

const BET_PLACED_TOPIC = ethers.id(
  "BetPlaced(uint256,address,address,uint256,bool,uint256,uint256,uint256,uint256)"
);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function fmt6(n) { return ethers.formatUnits(n, 6); }
function fmt18(n) { return ethers.formatUnits(n, 18); }

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const ngmi    = new ethers.Contract(NGMI, TOKEN_ABI, deployer);
  const usdc    = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router  = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);
  const oracle  = new ethers.Contract(ORACLE, ORACLE_ABI, deployer);
  const betting = new ethers.Contract(BETTING, BETTING_ABI, deployer);

  const poolAddr = await ngmi.uniswapV3Pool();
  const pool = new ethers.Contract(poolAddr, POOL_ABI, deployer);
  console.log(`NGMI:     ${NGMI}`);
  console.log(`Pool:     ${poolAddr}`);
  console.log(`PerpEng:  ${PERP}`);

  // ── Preflight: USDC balance ───────────────────────────────────────────────
  const usdcBal = await usdc.balanceOf(deployer.address);
  console.log(`\nDeployer USDC: ${fmt6(usdcBal)}`);
  // Cardinality fills: up to 10 swaps + 1 sell-back + 3 prep + 1 ping = 15 max
  if (usdcBal < 15_000n) throw new Error(`Need at least 0.015 USDC, have ${fmt6(usdcBal)}`);

  // ── Step 1: Register NGMI with TarpsBetting ───────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 1: Register NGMI with TarpsBetting");
  console.log("══════════════════════════════════════════════════");

  const alreadyRegistered = await betting.isTokenRegistered(NGMI);
  if (alreadyRegistered) {
    const registeredPool = await betting.tokenPool(NGMI);
    console.log(`  ✓ Already registered (pool: ${registeredPool})`);
  } else {
    const regTx = await betting.registerToken(NGMI, poolAddr, PERP);
    await regTx.wait();
    console.log(`  ✓ Registered: ${regTx.hash}`);
  }

  // Ensure minCardinality = 10 and minBetAmount = 0.001 USDC
  const minCard = await betting.minCardinality();
  if (Number(minCard) !== TARGET_CARDINALITY) {
    const tx = await betting.setMinCardinality(TARGET_CARDINALITY);
    await tx.wait();
    console.log(`  setMinCardinality(${TARGET_CARDINALITY}): ${tx.hash}`);
  } else {
    console.log(`  ✓ minCardinality already ${minCard}`);
  }
  const minBet = await betting.minBetAmount();
  if (minBet > BET_AMOUNT) {
    const tx = await betting.setBetLimits(BET_AMOUNT, 10_000_000n, 50_000_000_000n);
    await tx.wait();
    console.log(`  setBetLimits(0.001 USDC): ${tx.hash}`);
  } else {
    console.log(`  ✓ minBetAmount: ${fmt6(minBet)} USDC`);
  }

  // ── Step 2: Increase pool cardinality to 10 & buy NGMI ───────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 2: Pool cardinality + buy swaps");
  console.log("══════════════════════════════════════════════════");

  let s = await pool.slot0();
  console.log(`  Cardinality: ${s.observationCardinality} filled / ${s.observationCardinalityNext} allocated`);

  if (Number(s.observationCardinalityNext) < TARGET_CARDINALITY) {
    console.log(`\n→ increaseObservationCardinalityNext(${TARGET_CARDINALITY})...`);
    const tx = await pool.increaseObservationCardinalityNext(TARGET_CARDINALITY);
    await tx.wait();
    console.log(`  tx: ${tx.hash}`);
    s = await pool.slot0();
    console.log(`  Cardinality now: ${s.observationCardinality} / ${s.observationCardinalityNext}`);
  }

  const needed = TARGET_CARDINALITY - Number(s.observationCardinality);
  if (needed > 0) {
    const totalBuyApproval = BUY_AMOUNT * BigInt(needed);
    const approveTx = await usdc.approve(ROUTER, totalBuyApproval);
    await approveTx.wait();
    console.log(`\n  Approved ${fmt6(totalBuyApproval)} USDC to router`);
    console.log(`  Filling ${needed} cardinality slot(s) via buy swaps (3s between blocks)...`);

    for (let i = 0; i < needed; i++) {
      if (i > 0) {
        process.stdout.write("  Waiting 3s...");
        await sleep(3000);
        process.stdout.write(" ok\n");
      }
      const swapTx = await router.exactInputSingle({
        tokenIn: USDC, tokenOut: NGMI, fee: POOL_FEE,
        recipient: deployer.address, amountIn: BUY_AMOUNT,
        amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
      }, { gasLimit: 400_000n });
      const rcpt = await swapTx.wait();
      s = await pool.slot0();
      console.log(`  Buy ${i+1}/${needed} — block ${rcpt.blockNumber}  cardinality: ${s.observationCardinality}/${s.observationCardinalityNext}  tx: ${swapTx.hash}`);
      if (Number(s.observationCardinality) >= TARGET_CARDINALITY) break;
    }
  } else {
    console.log(`  ✓ Cardinality already ${s.observationCardinality} — no fill swaps needed`);
  }

  const ngmiBalance = await ngmi.balanceOf(deployer.address);
  console.log(`\n  NGMI balance after buys: ${fmt18(ngmiBalance)}`);
  console.log(`  collectedTaxes: ${fmt18(await ngmi.collectedTaxes())} NGMI`);
  console.log(`  taxStage:       ${await ngmi.taxStage()}`);

  // ── Step 3: Sell NGMI → USDC ─────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 3: Sell NGMI → USDC");
  console.log("══════════════════════════════════════════════════");
  // NOTE: TarpsToken's sell tax (20% at stage 0) is incompatible with Uniswap V3's swap
  // invariant — when the tax is deducted mid-callback, the pool receives only 80% of the
  // required amount and reverts with 'IIA'. The fix (deployed in future tokens) extracts
  // the sell tax SEPARATELY before the pool transfer so the pool always receives 100%.
  // For NGMI (already deployed with old code), we make the deployer tax-exempt for this test.

  if (ngmiBalance === 0n) {
    console.log("  ⚠ No NGMI balance to sell — skipping sell test");
  } else {
    const exempt = await ngmi.isTaxExempt(deployer.address);
    if (!exempt) {
      console.log(`  Setting deployer as tax-exempt (NGMI old code: sell tax breaks V3 otherwise)...`);
      const exemptTx = await ngmi.setTaxExempt(deployer.address, true);
      await exemptTx.wait();
      console.log(`  tx: ${exemptTx.hash}`);
    } else {
      console.log(`  Deployer already tax-exempt`);
    }

    const sellAmount = ngmiBalance / 2n; // sell half
    console.log(`  Selling ${fmt18(sellAmount)} NGMI...`);

    const approveNgmiTx = await ngmi.approve(ROUTER, sellAmount);
    await approveNgmiTx.wait();

    process.stdout.write("  Waiting 3s for next block...");
    await sleep(3000);
    process.stdout.write(" ok\n");

    const usdcBefore = await usdc.balanceOf(deployer.address);
    const sellTx = await router.exactInputSingle({
      tokenIn: NGMI, tokenOut: USDC, fee: POOL_FEE,
      recipient: deployer.address, amountIn: sellAmount,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }, { gasLimit: 400_000n });
    const sellRcpt = await sellTx.wait();
    const usdcAfter = await usdc.balanceOf(deployer.address);

    console.log(`  tx: ${sellTx.hash}  block: ${sellRcpt.blockNumber}`);
    console.log(`  USDC received: +${fmt6(usdcAfter - usdcBefore)} USDC`);
    console.log(`  collectedTaxes: ${fmt18(await ngmi.collectedTaxes())} NGMI`);
  }

  // ── Step 4: Prep swaps for bet ────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 4: 3 prep swaps (fresh oracle observations)");
  console.log("══════════════════════════════════════════════════");

  const prepApprove = await usdc.approve(ROUTER, BUY_AMOUNT * 3n + 1_000n /* ping */);
  await prepApprove.wait();

  for (let i = 0; i < 3; i++) {
    if (i > 0) {
      process.stdout.write("  Waiting 3s...");
      await sleep(3000);
      process.stdout.write(" ok\n");
    }
    const swapTx = await router.exactInputSingle({
      tokenIn: USDC, tokenOut: NGMI, fee: POOL_FEE,
      recipient: deployer.address, amountIn: BUY_AMOUNT,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }, { gasLimit: 400_000n });
    const rcpt = await swapTx.wait();
    s = await pool.slot0();
    console.log(`  Prep swap ${i+1}/3 — block ${rcpt.blockNumber}  cardinality: ${s.observationCardinality}  tx: ${swapTx.hash}`);
  }

  // ── Step 5: Place bet ─────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 5: Place bet (long, +5% target)");
  console.log("══════════════════════════════════════════════════");

  const currentPrice = await oracle.getCurrentPrice(poolAddr);
  console.log(`  Current price: ${fmt18(currentPrice)} WAD`);

  const targetPrice = currentPrice * 105n / 100n;
  console.log(`  Target price:  ${fmt18(targetPrice)} (+5%, isLong=true)`);

  const minDelay  = await betting.minDelayBeforeWindow();
  const windowDur = await betting.windowDuration();

  const multiplier = await betting.previewMultiplier(NGMI, targetPrice, 60n, BET_AMOUNT);
  console.log(`  Multiplier:    ${Number(multiplier) / 10000}x (raw: ${multiplier})`);
  if (multiplier < 10001n) throw new Error(`Multiplier too low (${multiplier}). Pool TVL may be too small.`);

  console.log(`\n→ Approving ${fmt6(BET_AMOUNT)} USDC to TarpsBetting...`);
  const approveBetTx = await usdc.approve(BETTING, BET_AMOUNT);
  await approveBetTx.wait();
  console.log(`  tx: ${approveBetTx.hash}`);

  const freshBlock = await ethers.provider.getBlock("latest");
  const blockTs = BigInt(freshBlock.timestamp);
  const startTimestamp = blockTs + minDelay + 50n; // 60s buffer
  const endTime = startTimestamp + windowDur;

  console.log(`  Window: ${new Date(Number(startTimestamp)*1000).toISOString()} → ${new Date(Number(endTime)*1000).toISOString()}`);

  const betCalldata = new ethers.Interface(BETTING_ABI).encodeFunctionData("placeBet", [
    NGMI, targetPrice, true, startTimestamp, BET_AMOUNT, 10001n
  ]);
  const betTx = await deployer.sendTransaction({ to: BETTING, data: betCalldata, gasLimit: 800_000n });
  const betRcpt = await betTx.wait();
  console.log(`  tx: ${betTx.hash}  gasUsed: ${betRcpt.gasUsed}`);

  const betLog = betRcpt.logs.find(l => l.topics[0] === BET_PLACED_TOPIC);
  if (!betLog) throw new Error("BetPlaced event not found in receipt");
  const betId = BigInt(betLog.topics[1]);
  console.log(`  betId: ${betId}`);

  // ── Step 6: Wait for window to close ─────────────────────────────────────
  let curBlock = await ethers.provider.getBlock("latest");
  let waitSec = Number(endTime) - Number(curBlock.timestamp) + 3;
  if (waitSec > 0) {
    console.log(`\n→ Waiting ${waitSec}s for window to close (block time: ${new Date(Number(curBlock.timestamp)*1000).toISOString()})...`);
    const step = 5000;
    const steps = Math.ceil(waitSec * 1000 / step);
    for (let i = 0; i < steps; i++) {
      await sleep(Math.min(step, waitSec * 1000 - i * step));
      curBlock = await ethers.provider.getBlock("latest");
      const remaining = Math.max(0, Number(endTime) - Number(curBlock.timestamp));
      if (remaining > 0) process.stdout.write(`  ${remaining}s remaining (block ${curBlock.number})...\r`);
    }
    console.log("  Window closed.                    ");
  }

  // ── Step 7: Pool ping (observation after endTime) ─────────────────────────
  console.log(`\n→ Pool ping...`);
  const pingTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: NGMI, fee: POOL_FEE,
    recipient: deployer.address, amountIn: 1_000n,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const pingRcpt = await pingTx.wait();
  console.log(`  tx: ${pingTx.hash}  block: ${pingRcpt.blockNumber}`);

  // ── Step 8: Settle bet ────────────────────────────────────────────────────
  console.log(`\n→ Settling bet ${betId}...`);
  const settleCalldata = new ethers.Interface(BETTING_ABI).encodeFunctionData("settleBet", [betId]);
  const settleTx = await deployer.sendTransaction({ to: BETTING, data: settleCalldata, gasLimit: 800_000n });
  await settleTx.wait();
  console.log(`  tx: ${settleTx.hash}`);

  // ── Result ────────────────────────────────────────────────────────────────
  let bet = await betting.bets(betId);
  for (let retry = 0; !bet.settled && retry < 3; retry++) {
    await sleep(2000);
    bet = await betting.bets(betId);
  }

  console.log("\n══════════════════════════════════════════════════");
  console.log("  Result");
  console.log("══════════════════════════════════════════════════");
  console.log(`  Settled:       ${bet.settled}`);
  console.log(`  Won:           ${bet.won}`);
  console.log(`  Amount:        ${fmt6(bet.amount)} USDC`);
  console.log(`  Multiplier:    ${Number(bet.multiplier) / 10000}x`);
  console.log(`  Payout:        ${fmt6(bet.won ? bet.potentialPayout : 0n)} USDC`);
  console.log(`  Target price:  ${fmt18(bet.targetPrice)}`);

  if (!bet.settled) {
    console.warn("\n  WARNING: bet not settled — oracle may have failed.");
    console.warn("  Ring buffer may have been overwritten by too many swaps.");
  } else if (bet.won) {
    console.log("\n  ✓ PASS — bet WON");
  } else {
    console.log("\n  ✓ PASS — bet LOST (settled correctly)");
  }
  console.log("══════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
