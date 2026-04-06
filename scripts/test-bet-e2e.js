/**
 * End-to-end bet test with fresh pool observations.
 *
 * Runs 3 "prep swaps" in separate blocks to write fresh observations to the
 * Uniswap V3 ring buffer immediately before placing the bet.  This ensures
 * pool.observe() can bracket the bet window when settling, even with
 * low cardinality (10 slots).
 *
 * Flow:
 *   prep swap ×3 → approve → placeBet → wait for window → pool ping → settleBet
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const TOKEN2  = "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855";
const BETTING = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const ORACLE  = "0xF603712bd009BfA8957237924B774d3895A4c446";
const USDC    = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER  = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE = 10000;

const BET_AMOUNT = 1_000n; // 0.001 USDC

const ORACLE_ABI = [
  "function getCurrentPrice(address pool) external view returns (uint256)",
];

const BETTING_ABI = [
  "function placeBet(address token, uint256 targetPrice, bool isLong, uint256 startTimestamp, uint256 amount, uint256 minMultiplier) external returns (uint256 betId)",
  "function settleBet(uint256 betId) external",
  "function previewMultiplier(address token, uint256 targetPrice, uint256 secondsUntilWindow, uint256 amount) external view returns (uint256)",
  "function bets(uint256 betId) external view returns (address token, address user, uint256 targetPrice, bool isLong, uint256 startTime, uint256 endTime, uint256 amount, uint256 multiplier, uint256 potentialPayout, bool settled, bool won)",
  "function minDelayBeforeWindow() external view returns (uint256)",
  "function windowDuration() external view returns (uint256)",
  "function isTokenRegistered(address token) external view returns (bool)",
  "function minCardinality() external view returns (uint256)",
];

const USDC_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
];

const TOKEN_ABI = [
  "function uniswapV3Pool() external view returns (address)",
];

const POOL_ABI = [
  "function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
];

const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];

const BET_PLACED_TOPIC = ethers.id(
  "BetPlaced(uint256,address,address,uint256,bool,uint256,uint256,uint256,uint256)"
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const token  = new ethers.Contract(TOKEN2, TOKEN_ABI, deployer);
  const oracle = new ethers.Contract(ORACLE, ORACLE_ABI, deployer);
  const betting = new ethers.Contract(BETTING, BETTING_ABI, deployer);
  const usdc   = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);

  const poolAddr = await token.uniswapV3Pool();
  const pool = new ethers.Contract(poolAddr, POOL_ABI, deployer);
  console.log(`Pool:     ${poolAddr}`);

  // ── Pre-flight ──────────────────────────────────────────────────────────────
  if (!(await betting.isTokenRegistered(TOKEN2))) throw new Error("TOKEN2 not registered");

  const s = await pool.slot0();
  const minCard = await betting.minCardinality();
  console.log(`Pool cardinality: ${s.observationCardinality}/${s.observationCardinalityNext}  (betting min: ${minCard})`);
  if (s.observationCardinality < minCard) {
    throw new Error(`Pool cardinality ${s.observationCardinality} < minCardinality ${minCard}. Run setup-cardinality.js first.`);
  }

  const usdcBal = await usdc.balanceOf(deployer.address);
  // Need: 3 prep swaps (3000) + 1 pool ping (1000) + 1 bet (1000) = 6000
  if (usdcBal < 6_000n) {
    throw new Error(`Insufficient USDC: have ${ethers.formatUnits(usdcBal, 6)}, need at least 0.006`);
  }
  console.log(`USDC balance: ${ethers.formatUnits(usdcBal, 6)}`);

  // ── Step 1: Write fresh pool observations via 3 prep swaps ────────────────
  // These give pool.observe() a "before" bracketing point for the bet window.
  // Must land in 3 different blocks; 3-second gaps ensure that on Base L2.
  const PREP_SWAPS = 3;
  const PREP_AMOUNT = 1_000n; // 0.001 USDC each
  console.log(`\n→ Writing ${PREP_SWAPS} fresh pool observations (prep swaps)...`);
  const prepApprove = await usdc.approve(ROUTER, PREP_AMOUNT * BigInt(PREP_SWAPS) + 1_000n /* ping */);
  await prepApprove.wait();

  for (let i = 0; i < PREP_SWAPS; i++) {
    if (i > 0) {
      process.stdout.write("  Waiting 3s for next block...");
      await sleep(3000);
      process.stdout.write(" ok\n");
    }
    const swapTx = await router.exactInputSingle({
      tokenIn: USDC, tokenOut: TOKEN2, fee: POOL_FEE,
      recipient: deployer.address, amountIn: PREP_AMOUNT,
      amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
    }, { gasLimit: 400_000n });
    const swapRcpt = await swapTx.wait();
    const s2 = await pool.slot0();
    console.log(`  Prep swap ${i+1}/${PREP_SWAPS} — block ${swapRcpt.blockNumber}  cardinality: ${s2.observationCardinality}  tx: ${swapTx.hash}`);
  }

  // ── Step 2: Get current price ───────────────────────────────────────────────
  const currentPrice = await oracle.getCurrentPrice(poolAddr);
  console.log(`\nCurrent price: ${ethers.formatUnits(currentPrice, 18)} WAD`);

  // Target: +5% above current, betting LONG
  const targetPrice = currentPrice * 105n / 100n;
  console.log(`Target price:  ${ethers.formatUnits(targetPrice, 18)} (+5%, isLong=true)`);

  const minDelay = await betting.minDelayBeforeWindow();
  const windowDur = await betting.windowDuration();

  // Preview multiplier with 60s until window start
  const multiplier = await betting.previewMultiplier(TOKEN2, targetPrice, 60n, BET_AMOUNT);
  console.log(`Multiplier:    ${Number(multiplier) / 10000}x (raw: ${multiplier})`);
  if (multiplier < 10001n) throw new Error(`Multiplier too low (${multiplier}). Pool may be at risk cap.`);

  // ── Step 3: Approve USDC for bet ────────────────────────────────────────────
  console.log(`\n→ Approving ${ethers.formatUnits(BET_AMOUNT, 6)} USDC to TarpsBetting...`);
  const approveTx = await usdc.approve(BETTING, BET_AMOUNT);
  await approveTx.wait();
  console.log(`  tx: ${approveTx.hash}`);

  // Read block timestamp AFTER approve so startTimestamp is fresh
  const freshBlock = await ethers.provider.getBlock("latest");
  const blockTs = BigInt(freshBlock.timestamp);
  const startTimestamp = blockTs + minDelay + 50n; // 60s buffer
  const endTime = startTimestamp + windowDur;

  console.log(`\nWindow: ${new Date(Number(startTimestamp)*1000).toISOString()} → ${new Date(Number(endTime)*1000).toISOString()}`);
  console.log(`minDelay: ${minDelay}s  windowDuration: ${windowDur}s`);

  // ── Step 4: Place bet ────────────────────────────────────────────────────────
  console.log(`\n→ Placing bet (${ethers.formatUnits(BET_AMOUNT, 6)} USDC, long, target +5%)...`);
  const betTx = await betting.placeBet(TOKEN2, targetPrice, true, startTimestamp, BET_AMOUNT, 10001n, { gasLimit: 800_000n });
  const betRcpt = await betTx.wait();
  console.log(`  tx: ${betTx.hash}`);

  const betLog = betRcpt.logs.find(l => l.topics[0] === BET_PLACED_TOPIC);
  if (!betLog) throw new Error("BetPlaced event not found");
  const betId = BigInt(betLog.topics[1]);
  console.log(`  betId: ${betId}`);

  // ── Step 5: Wait for window to close ───────────────────────────────────────
  // Use block timestamp (not Date.now()) to avoid machine clock skew issues.
  let curBlock = await ethers.provider.getBlock("latest");
  let waitSec = Number(endTime) - Number(curBlock.timestamp) + 3; // 3s post-window buffer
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
    console.log("  Window closed.                  ");
  }

  // ── Step 6: Pool ping — write observation AFTER endTime ────────────────────
  // Uniswap V3 binary search needs an observation after bet.endTime to bracket
  // the window.  The 3 prep swaps above bracket startTime from below.
  console.log(`\n→ Pool ping (writes observation after window close)...`);
  const pingTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: TOKEN2, fee: POOL_FEE,
    recipient: deployer.address, amountIn: 1_000n,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const pingRcpt = await pingTx.wait();
  console.log(`  tx: ${pingTx.hash}  block: ${pingRcpt.blockNumber}`);

  // ── Step 7: Settle ─────────────────────────────────────────────────────────
  console.log(`\n→ Settling bet ${betId}...`);
  const settleTx = await betting.settleBet(betId, { gasLimit: 800_000n });
  await settleTx.wait();
  console.log(`  tx: ${settleTx.hash}`);

  // ── Result ─────────────────────────────────────────────────────────────────
  // RPC nodes can cache stale state for 1-2 blocks after a tx; retry a few times.
  let bet = await betting.bets(betId);
  for (let retry = 0; !bet.settled && retry < 3; retry++) {
    await sleep(2000);
    bet = await betting.bets(betId);
  }

  console.log("\n═══════════════════════════════════════");
  console.log("  Bet Result");
  console.log("═══════════════════════════════════════");
  console.log(`  Settled:      ${bet.settled}`);
  console.log(`  Won:          ${bet.won}`);
  console.log(`  Amount:       ${ethers.formatUnits(bet.amount, 6)} USDC`);
  console.log(`  Payout:       ${ethers.formatUnits(bet.won ? bet.potentialPayout : 0n, 6)} USDC`);
  console.log(`  Target price: ${ethers.formatUnits(bet.targetPrice, 18)}`);
  console.log(`  Multiplier:   ${Number(bet.multiplier) / 10000}x`);
  console.log("═══════════════════════════════════════");

  if (!bet.settled) {
    console.warn("\n  WARNING: bet not settled — oracle returned 0.");
    console.warn("  The pool observation ring buffer may have been overwritten.");
    console.warn("  Try increasing cardinality via setup-cardinality.js.");
  }
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
