/**
 * test-rekt-bet.js
 *
 * Verifies perps work on REKT Token:
 *   1. Check registration + cardinality, fill to 10 if needed
 *   2. 3 prep swaps (fresh observations)
 *   3. Place bet (long, +5%)
 *   4. Wait for window → pool ping → settle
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

const TARGET_CARDINALITY = 10;
const BET_AMOUNT = 1_000n; // 0.001 USDC

const TOKEN_ABI = ["function uniswapV3Pool() external view returns (address)"];
const USDC_ABI  = [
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
const ORACLE_ABI = ["function getCurrentPrice(address pool) external view returns (uint256)"];
const BETTING_ABI = [
  "function isTokenRegistered(address) external view returns (bool)",
  "function tokenPool(address) external view returns (address)",
  "function tokenPerpEngine(address) external view returns (address)",
  "function minCardinality() external view returns (uint256)",
  "function minBetAmount() external view returns (uint256)",
  "function minDelayBeforeWindow() external view returns (uint256)",
  "function windowDuration() external view returns (uint256)",
  "function previewMultiplier(address token, uint256 targetPrice, uint256 secondsUntilWindow, uint256 amount) external view returns (uint256)",
  "function placeBet(address token, uint256 targetPrice, bool isLong, uint256 startTimestamp, uint256 amount, uint256 minMultiplier) external returns (uint256 betId)",
  "function settleBet(uint256 betId) external",
  "function bets(uint256 betId) external view returns (address token, address user, uint256 targetPrice, bool isLong, uint256 startTime, uint256 endTime, uint256 amount, uint256 multiplier, uint256 potentialPayout, bool settled, bool won)",
];
const PERP_ABI = [
  "function availableLiquidity() external view returns (uint256)",
  "function getTotalBacking() external view returns (uint256)",
];

const BET_PLACED_TOPIC = ethers.id("BetPlaced(uint256,address,address,uint256,bool,uint256,uint256,uint256,uint256)");
function fmt6(n)  { return ethers.formatUnits(n, 6); }
function fmt18(n) { return ethers.formatUnits(n, 18); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const token   = new ethers.Contract(REKT, TOKEN_ABI, deployer);
  const usdc    = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router  = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);
  const oracle  = new ethers.Contract(ORACLE, ORACLE_ABI, deployer);
  const betting = new ethers.Contract(BETTING, BETTING_ABI, deployer);
  const perp    = new ethers.Contract(PERP, PERP_ABI, deployer);

  const poolAddr = await token.uniswapV3Pool();
  const pool     = new ethers.Contract(poolAddr, POOL_ABI, deployer);
  console.log(`REKT:    ${REKT}`);
  console.log(`Pool:    ${poolAddr}`);
  console.log(`Perp:    ${PERP}`);

  // ── Step 1: Preflight ────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 1: Preflight");
  console.log("══════════════════════════════════════════════════");

  const registered = await betting.isTokenRegistered(REKT);
  console.log(`  Registered in betting: ${registered}`);
  if (!registered) throw new Error("REKT not registered in TarpsBetting — run factory createToken");

  const regPool = await betting.tokenPool(REKT);
  const regPerp = await betting.tokenPerpEngine(REKT);
  console.log(`  betting.tokenPool:       ${regPool}`);
  console.log(`  betting.tokenPerpEngine: ${regPerp}`);

  const availLiq = await perp.availableLiquidity();
  const totalBacking = await perp.getTotalBacking();
  console.log(`  PerpEngine availableLiq: ${fmt6(availLiq)} USDC`);
  console.log(`  PerpEngine totalBacking: ${fmt6(totalBacking)} USDC`);

  let s = await pool.slot0();
  const minCard = await betting.minCardinality();
  console.log(`  Pool cardinality: ${s.observationCardinality}/${s.observationCardinalityNext}  (betting min: ${minCard})`);

  // ── Step 2: Increase cardinality if needed ────────────────────────────────
  if (Number(s.observationCardinalityNext) < TARGET_CARDINALITY) {
    console.log(`\n→ increaseObservationCardinalityNext(${TARGET_CARDINALITY})...`);
    const tx = await pool.increaseObservationCardinalityNext(TARGET_CARDINALITY);
    await tx.wait();
    s = await pool.slot0();
    console.log(`  tx: ${tx.hash}  cardinality: ${s.observationCardinality}/${s.observationCardinalityNext}`);
  }

  // Fill cardinality slots if not full
  const needed = TARGET_CARDINALITY - Number(s.observationCardinality);
  if (needed > 0) {
    console.log(`\n→ Filling ${needed} cardinality slots via buy swaps...`);
    const approveTx = await usdc.approve(ROUTER, BigInt(needed) * 1_000n);
    await approveTx.wait();
    for (let i = 0; i < needed; i++) {
      if (i > 0) { process.stdout.write("  3s..."); await sleep(3000); process.stdout.write(" ok\n"); }
      const swapTx = await router.exactInputSingle({
        tokenIn: USDC, tokenOut: REKT, fee: POOL_FEE,
        recipient: deployer.address, amountIn: 1_000n,
        amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
      }, { gasLimit: 400_000n });
      const rcpt = await swapTx.wait();
      s = await pool.slot0();
      console.log(`  swap ${i+1}/${needed} — block ${rcpt.blockNumber}  cardinality: ${s.observationCardinality}/${s.observationCardinalityNext}`);
      if (Number(s.observationCardinality) >= TARGET_CARDINALITY) break;
    }
  }

  s = await pool.slot0();
  if (Number(s.observationCardinality) < Number(minCard)) {
    throw new Error(`Cardinality ${s.observationCardinality} < min ${minCard}. Re-run.`);
  }
  console.log(`\n  ✓ Cardinality: ${s.observationCardinality}  Pool liquidity: ${await pool.liquidity()}`);

  // ── Step 3: 3 prep swaps (fresh observations before bet) ─────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 3: 3 prep swaps (fresh oracle observations)");
  console.log("══════════════════════════════════════════════════");

  const prepApprove = await usdc.approve(ROUTER, 3_000n + 1_000n /* ping */);
  await prepApprove.wait();
  for (let i = 0; i < 3; i++) {
    if (i > 0) { process.stdout.write("  3s..."); await sleep(3000); process.stdout.write(" ok\n"); }
    const swapTx = await router.exactInputSingle({
      tokenIn: USDC, tokenOut: REKT, fee: POOL_FEE,
      recipient: deployer.address, amountIn: 1_000n,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }, { gasLimit: 400_000n });
    const rcpt = await swapTx.wait();
    console.log(`  prep ${i+1}/3 — block ${rcpt.blockNumber}  tx: ${swapTx.hash}`);
  }

  // ── Step 4: Place bet ─────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Step 4: Place bet (long +5%)");
  console.log("══════════════════════════════════════════════════");

  const currentPrice = await oracle.getCurrentPrice(poolAddr);
  const targetPrice  = currentPrice * 105n / 100n;
  console.log(`  Current price: ${fmt18(currentPrice)} WAD`);
  console.log(`  Target price:  ${fmt18(targetPrice)} (+5%)`);

  const minDelay  = await betting.minDelayBeforeWindow();
  const windowDur = await betting.windowDuration();
  const multiplier = await betting.previewMultiplier(REKT, targetPrice, 60n, BET_AMOUNT);
  console.log(`  Multiplier:    ${Number(multiplier)/10000}x`);
  if (multiplier < 10001n) throw new Error(`Multiplier too low (${multiplier})`);

  await (await usdc.approve(BETTING, BET_AMOUNT)).wait();
  const freshBlock   = await ethers.provider.getBlock("latest");
  const startTs      = BigInt(freshBlock.timestamp) + minDelay + 50n;
  const endTs        = startTs + windowDur;
  console.log(`  Window: ${new Date(Number(startTs)*1000).toISOString()} → ${new Date(Number(endTs)*1000).toISOString()}`);

  const betCalldata = new ethers.Interface(BETTING_ABI).encodeFunctionData("placeBet", [
    REKT, targetPrice, true, startTs, BET_AMOUNT, 10001n
  ]);
  const betTx   = await deployer.sendTransaction({ to: BETTING, data: betCalldata, gasLimit: 800_000n });
  const betRcpt = await betTx.wait();
  const betLog  = betRcpt.logs.find(l => l.topics[0] === BET_PLACED_TOPIC);
  if (!betLog) throw new Error("BetPlaced event not found");
  const betId = BigInt(betLog.topics[1]);
  console.log(`  tx: ${betTx.hash}  betId: ${betId}`);

  // ── Step 5: Wait → ping → settle ─────────────────────────────────────────
  let curBlock = await ethers.provider.getBlock("latest");
  let waitSec = Number(endTs) - Number(curBlock.timestamp) + 3;
  if (waitSec > 0) {
    console.log(`\n→ Waiting ${waitSec}s for window to close...`);
    for (let i = 0; i < Math.ceil(waitSec * 1000 / 5000); i++) {
      await sleep(5000);
      curBlock = await ethers.provider.getBlock("latest");
      const rem = Math.max(0, Number(endTs) - Number(curBlock.timestamp));
      if (rem > 0) process.stdout.write(`  ${rem}s remaining...\r`);
    }
    console.log("  Window closed.           ");
  }

  console.log(`\n→ Pool ping...`);
  const pingTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: REKT, fee: POOL_FEE,
    recipient: deployer.address, amountIn: 1_000n,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const pingRcpt = await pingTx.wait();
  console.log(`  tx: ${pingTx.hash}  block: ${pingRcpt.blockNumber}`);

  console.log(`\n→ Settling bet ${betId}...`);
  const settleCalldata = new ethers.Interface(BETTING_ABI).encodeFunctionData("settleBet", [betId]);
  const settleTx = await deployer.sendTransaction({ to: BETTING, data: settleCalldata, gasLimit: 800_000n });
  await settleTx.wait();
  console.log(`  tx: ${settleTx.hash}`);

  // ── Result ────────────────────────────────────────────────────────────────
  let bet = await betting.bets(betId);
  for (let retry = 0; !bet.settled && retry < 4; retry++) { await sleep(2000); bet = await betting.bets(betId); }

  console.log("\n══════════════════════════════════════════════════");
  console.log("  Result");
  console.log("══════════════════════════════════════════════════");
  console.log(`  Settled:      ${bet.settled}`);
  console.log(`  Won:          ${bet.won}`);
  console.log(`  Amount:       ${fmt6(bet.amount)} USDC`);
  console.log(`  Multiplier:   ${Number(bet.multiplier)/10000}x`);
  console.log(`  Payout:       ${fmt6(bet.won ? bet.potentialPayout : 0n)} USDC`);

  if (bet.settled) {
    console.log(`\n  ✓ PASS — perps working on REKT Token`);
  } else {
    console.warn(`\n  WARNING: bet not settled — oracle may have returned 0`);
  }
  console.log("══════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
