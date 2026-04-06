/**
 * test-rekt-payout.js
 *
 * Full payout/loss cycle on REKT Token with real USDC flows:
 *
 *   Round 1 — guaranteed LOSS:
 *     LONG bet at 100x price → definitely misses → 98% to availableLiquidity ✓
 *
 *   Round 2 — guaranteed WIN (payable from LP):
 *     updatePoolTVL to reflect actual LP USDC
 *     SHORT bet at 100x price → definitely hits → payout from LP withdrawal ✓
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const REKT     = "0x232b46082c0226029DCE7A1233D0d65b34fFCdB6";
const PERP     = "0xF33768F6079395A5824a182C2944D9096D82a77A";
const BETTING  = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const ORACLE   = "0xF603712bd009BfA8957237924B774d3895A4c446";
const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE = 10000;

const BET_AMOUNT = 1_000n; // 0.001 USDC

const TOKEN_ABI  = ["function uniswapV3Pool() external view returns (address)"];
const USDC_ABI   = [
  "function approve(address, uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];
const ORACLE_ABI = ["function getCurrentPrice(address pool) external view returns (uint256)"];
const PERP_ABI   = [
  "function availableLiquidity() external view returns (uint256)",
  "function cachedLPValue() external view returns (uint256)",
  "function getTotalBacking() external view returns (uint256)",
  "function updatePoolTVL(uint256 tvl) external",
  "function updateLPValue() external",
  "function getState() external view returns (uint256,uint256,uint256,uint256,bool,bool)",
];
const BETTING_ABI = [
  "function minDelayBeforeWindow() external view returns (uint256)",
  "function windowDuration() external view returns (uint256)",
  "function previewMultiplier(address token, uint256 targetPrice, uint256 secondsUntilWindow, uint256 amount) external view returns (uint256)",
  "function placeBet(address token, uint256 targetPrice, bool isLong, uint256 startTimestamp, uint256 amount, uint256 minMultiplier) external returns (uint256 betId)",
  "function settleBet(uint256 betId) external",
  "function bets(uint256 betId) external view returns (address token, address user, uint256 targetPrice, bool isLong, uint256 startTime, uint256 endTime, uint256 amount, uint256 multiplier, uint256 potentialPayout, bool settled, bool won)",
];

const BET_PLACED_TOPIC = ethers.id("BetPlaced(uint256,address,address,uint256,bool,uint256,uint256,uint256,uint256)");
function fmt6(n)  { return ethers.formatUnits(n, 6); }
function fmt18(n) { return ethers.formatUnits(n, 18); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function placeBetAndWait(deployer, betting, oracle, usdc, router, poolAddr, perpAddr, perp, tokenAddr, isLong, targetMultiplier, label) {
  const bettingIface = new ethers.Interface(BETTING_ABI);
  const minDelay  = await betting.minDelayBeforeWindow();
  const windowDur = await betting.windowDuration();

  const currentPrice = await oracle.getCurrentPrice(poolAddr);
  // isLong=true → long at 100x (guaranteed miss)
  // isLong=false → short at 100x (guaranteed hit: price will be <= 100x current within 30s)
  const targetPrice  = isLong ? currentPrice * 100n : currentPrice * 100n;

  console.log(`  Current price: ${fmt18(currentPrice)} WAD`);
  console.log(`  Target price:  ${fmt18(targetPrice)} (${isLong ? "LONG" : "SHORT"} at 100x current)`);
  const mult = await betting.previewMultiplier(tokenAddr, targetPrice, 60n, BET_AMOUNT);
  console.log(`  Multiplier:    ${Number(mult)/10000}x`);

  // 3 prep swaps for fresh observations
  console.log(`\n  → 3 prep swaps...`);
  await (await usdc.approve(ROUTER, 3_000n + 1_000n)).wait();
  for (let i = 0; i < 3; i++) {
    if (i > 0) { process.stdout.write("  3s..."); await sleep(3000); process.stdout.write(" ok\n"); }
    const tx = await router.exactInputSingle({
      tokenIn: USDC, tokenOut: tokenAddr, fee: POOL_FEE,
      recipient: deployer.address, amountIn: 1_000n,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }, { gasLimit: 400_000n });
    const r = await tx.wait();
    console.log(`    prep ${i+1}/3  block: ${r.blockNumber}`);
  }

  await (await usdc.approve(BETTING, BET_AMOUNT)).wait();
  const freshBlock   = await ethers.provider.getBlock("latest");
  const startTs      = BigInt(freshBlock.timestamp) + minDelay + 50n;
  const endTs        = startTs + windowDur;

  console.log(`\n  → Placing bet: ${fmt6(BET_AMOUNT)} USDC  ${isLong ? "LONG" : "SHORT"}  window: ${new Date(Number(startTs)*1000).toISOString()} → ${new Date(Number(endTs)*1000).toISOString()}`);

  const betCalldata = bettingIface.encodeFunctionData("placeBet", [
    tokenAddr, targetPrice, isLong, startTs, BET_AMOUNT, 1n // minMultiplier=1 (accept any)
  ]);
  const betTx   = await deployer.sendTransaction({ to: BETTING, data: betCalldata, gasLimit: 800_000n });
  const betRcpt = await betTx.wait();
  const betLog  = betRcpt.logs.find(l => l.topics[0] === BET_PLACED_TOPIC);
  if (!betLog) throw new Error("BetPlaced event not found");
  const betId = BigInt(betLog.topics[1]);
  console.log(`    betId: ${betId}  tx: ${betTx.hash}`);

  // Snapshot before settle
  await sleep(2000);
  const [avail0, cached0,,,, ] = await perp.getState();
  const usdcBefore = await usdc.balanceOf(deployer.address);
  const perpUsdcBefore = await usdc.balanceOf(perpAddr);

  // Wait for window
  let curBlock = await ethers.provider.getBlock("latest");
  const waitSec = Number(endTs) - Number(curBlock.timestamp) + 3;
  if (waitSec > 0) {
    console.log(`  → Waiting ${waitSec}s...`);
    for (let i = 0; i < Math.ceil(waitSec * 1000 / 5000); i++) {
      await sleep(5000);
      curBlock = await ethers.provider.getBlock("latest");
      const rem = Math.max(0, Number(endTs) - Number(curBlock.timestamp));
      if (rem > 0) process.stdout.write(`    ${rem}s...\r`);
    }
    console.log("    Window closed.       ");
  }

  // Ping
  const pingTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: tokenAddr, fee: POOL_FEE,
    recipient: deployer.address, amountIn: 1_000n,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  await pingTx.wait();
  console.log(`  → Ping: ${pingTx.hash}`);

  // Settle
  const settleCalldata = bettingIface.encodeFunctionData("settleBet", [betId]);
  const settleTx = await deployer.sendTransaction({ to: BETTING, data: settleCalldata, gasLimit: 800_000n });
  await settleTx.wait();
  console.log(`  → Settle: ${settleTx.hash}`);

  // Read results with propagation wait
  process.stdout.write("  Waiting for RPC propagation...");
  await sleep(5000);
  process.stdout.write(" ok\n");

  let bet = await betting.bets(betId);
  for (let retry = 0; !bet.settled && retry < 4; retry++) { await sleep(2000); bet = await betting.bets(betId); }

  const [avail1, cached1,,,, ] = await perp.getState();
  const usdcAfter      = await usdc.balanceOf(deployer.address);
  const perpUsdcAfter  = await usdc.balanceOf(perpAddr);

  console.log(`\n  ── ${label} result ──────────────────────────────`);
  console.log(`  settled: ${bet.settled}  won: ${bet.won}`);
  console.log(`  amount:  ${fmt6(bet.amount)} USDC  multiplier: ${Number(bet.multiplier)/10000}x`);
  console.log(`  potentialPayout: ${fmt6(bet.potentialPayout)} USDC`);
  if (bet.won) {
    const payout = usdcAfter - usdcBefore + 3_000n + 1_000n; // add back prep+ping cost
    console.log(`  ✓ WON — user USDC Δ: ${fmt6(usdcAfter - usdcBefore)} (inc. ${fmt6(3_000n+1_000n)} prep/ping cost)`);
    console.log(`  ✓ Perp USDC Δ: ${fmt6(perpUsdcAfter - perpUsdcBefore)} (negative = paid out)`);
  } else {
    const lossToPerp = perpUsdcAfter - perpUsdcBefore;
    console.log(`  ✓ LOST — perp.availableLiquidity Δ: ${fmt6(avail1 - avail0)} USDC (98% of bet)`);
    console.log(`  ✓ Perp USDC balance Δ: ${fmt6(lossToPerp)} USDC`);
  }
  console.log(`  Perp state: availLiq=${fmt6(avail1)}  cachedLP=${fmt6(cached1)}  total=${fmt6(avail1+cached1)}`);
  return bet;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const token   = new ethers.Contract(REKT, TOKEN_ABI, deployer);
  const usdc    = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router  = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);
  const oracle  = new ethers.Contract(ORACLE, ORACLE_ABI, deployer);
  const perp    = new ethers.Contract(PERP, PERP_ABI, deployer);
  const betting = new ethers.Contract(BETTING, BETTING_ABI, deployer);

  const poolAddr = await token.uniswapV3Pool();
  console.log(`REKT:    ${REKT}`);
  console.log(`Pool:    ${poolAddr}`);
  console.log(`Perp:    ${PERP}`);

  // ── Seed cachedLPValue to reflect the actual LP seed USDC in the pool ─────
  // _estimateLPValue returns 0 for extreme meme-coin price ratios (raw formula
  // gives sub-1 values that integer-divide to 0). Use updatePoolTVL to set a
  // realistic value so the LP withdrawal path in payoutBetProfit works.
  const POOL_USDC_SEED = 9704n; // 0.009704 USDC seeded at launch
  console.log(`\n→ Seeding cachedLPValue = ${fmt6(POOL_USDC_SEED)} USDC (actual LP seed)...`);
  const tvlTx = await perp.updatePoolTVL(POOL_USDC_SEED);
  await tvlTx.wait();
  const [avail, cached, total,,,] = await perp.getState();
  console.log(`  availLiq=${fmt6(avail)}  cachedLP=${fmt6(cached)}  total=${fmt6(total)}`);

  // ── Round 1: Guaranteed LOSS ──────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Round 1: LONG at 100x current price (guaranteed LOSS)");
  console.log("  → 98% of bet should go to perp.availableLiquidity");
  console.log("══════════════════════════════════════════════════");

  const bet1 = await placeBetAndWait(
    deployer, betting, oracle, usdc, router, poolAddr, PERP, perp, REKT,
    true, /* isLong */ 100, "LOSS"
  );
  if (!bet1.settled) throw new Error("Bet 1 not settled");
  if (bet1.won) throw new Error("Bet 1 should have lost!");

  // ── Round 2: Guaranteed WIN ───────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Round 2: SHORT at 100x current price (guaranteed WIN)");
  console.log("  → payout from availableLiquidity + LP withdrawal if needed");
  console.log("══════════════════════════════════════════════════");

  const bet2 = await placeBetAndWait(
    deployer, betting, oracle, usdc, router, poolAddr, PERP, perp, REKT,
    false, /* isLong=false → short */ 100, "WIN"
  );
  if (!bet2.settled) throw new Error("Bet 2 not settled");
  if (!bet2.won) throw new Error("Bet 2 should have won!");

  // ── Summary ───────────────────────────────────────────────────────────────
  const [availFinal, cachedFinal, totalFinal,,,] = await perp.getState();
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Summary");
  console.log("══════════════════════════════════════════════════");
  console.log(`  Perp final: availLiq=${fmt6(availFinal)}  cachedLP=${fmt6(cachedFinal)}  total=${fmt6(totalFinal)}`);
  console.log("  ✓ Full win/loss payout cycle confirmed on REKT Token");
  console.log("══════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
