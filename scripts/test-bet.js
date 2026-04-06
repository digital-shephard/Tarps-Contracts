const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

// TarpsToken2
const TOKEN2  = "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855";
const BETTING = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const ORACLE  = "0xF603712bd009BfA8957237924B774d3895A4c446"; // v2: decimal-normalized tick
const USDC    = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const BET_AMOUNT = 1_000n; // 0.001 USDC (min bet after setup-cardinality.js)

// BetPlaced(uint256 indexed betId, address indexed token, address indexed user,
//           uint256 targetPrice, bool isLong, uint256 startTime, uint256 endTime,
//           uint256 amount, uint256 multiplier)
const BET_PLACED_TOPIC = ethers.id(
  "BetPlaced(uint256,address,address,uint256,bool,uint256,uint256,uint256,uint256)"
);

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
  "function tokenPool(address token) external view returns (address)",
  "function isTokenRegistered(address token) external view returns (bool)",
];

const USDC_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
];

const TOKEN_ABI = [
  "function uniswapV3Pool() external view returns (address)",
];

const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481"; // SwapRouter02
const POOL_FEE = 10000;

const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];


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

  const pool = await token.uniswapV3Pool();
  console.log(`Pool:     ${pool}`);

  // ── Pre-flight checks ─────────────────────────────────────────────────────
  const isRegistered = await betting.isTokenRegistered(TOKEN2);
  if (!isRegistered) throw new Error("TarpsToken2 is not registered in TarpsBetting");

  const usdcBal = await usdc.balanceOf(deployer.address);
  if (usdcBal < BET_AMOUNT) {
    throw new Error(`Insufficient USDC: have ${ethers.formatUnits(usdcBal, 6)}, need ${ethers.formatUnits(BET_AMOUNT, 6)}`);
  }
  console.log(`USDC balance: ${ethers.formatUnits(usdcBal, 6)}`);

  // ── Current price ─────────────────────────────────────────────────────────
  // getCurrentPrice uses slot0 (no cardinality requirement beyond pool validity)
  const currentPrice = await oracle.getCurrentPrice(pool);
  console.log(`\nCurrent price: ${ethers.formatUnits(currentPrice, 18)} (WAD)`);

  // Target: +5% above current — betting LONG (we expect to lose; this is a mechanics test)
  const targetPrice = currentPrice * 105n / 100n;
  console.log(`Target price:  ${ethers.formatUnits(targetPrice, 18)} (+5%, isLong=true)`);

  // ── Timing ────────────────────────────────────────────────────────────────
  const minDelay = await betting.minDelayBeforeWindow();
  const windowDur = await betting.windowDuration();

  // ── Preview multiplier (computed before approve so we can gate on it) ─────
  // Use a 60s window start — large buffer so the tx lands well within the delay
  const previewSecondsUntil = 60n;
  const multiplier = await betting.previewMultiplier(TOKEN2, targetPrice, previewSecondsUntil, BET_AMOUNT);
  console.log(`Multiplier:    ${Number(multiplier) / 10000}x (raw: ${multiplier})`);

  if (multiplier < 10001n) {
    throw new Error(`Multiplier too low (${multiplier}). Pool may be at risk cap or target too close.`);
  }

  // ── Approve USDC ──────────────────────────────────────────────────────────
  console.log(`\n→ Approving ${ethers.formatUnits(BET_AMOUNT, 6)} USDC to TarpsBetting...`);
  const approveTx = await usdc.approve(BETTING, BET_AMOUNT);
  await approveTx.wait();
  console.log(`  tx: ${approveTx.hash}`);

  // Read fresh block timestamp AFTER approve so our startTimestamp is accurate
  const freshBlock = await ethers.provider.getBlock("latest");
  const blockTs = BigInt(freshBlock.timestamp);
  // 60s buffer: well above the 10s minimum, accommodates tx propagation delay
  const startTimestamp = blockTs + minDelay + 50n;
  const endTime = startTimestamp + windowDur;

  console.log(`\nWindow: ${new Date(Number(startTimestamp) * 1000).toISOString()} → ${new Date(Number(endTime) * 1000).toISOString()}`);
  console.log(`minDelay: ${minDelay}s  windowDuration: ${windowDur}s`);

  // ── Place bet ─────────────────────────────────────────────────────────────
  const minMultiplier = 10001n;
  console.log(`\n→ Placing bet (${ethers.formatUnits(BET_AMOUNT, 6)} USDC, long, target +5%)...`);
  const betTx = await betting.placeBet(
    TOKEN2, targetPrice, true, startTimestamp, BET_AMOUNT, minMultiplier
  );
  const receipt = await betTx.wait();
  console.log(`  tx: ${betTx.hash}`);

  // Parse betId from BetPlaced event (betId is topics[1], indexed uint256)
  const betLog = receipt.logs.find(l => l.topics[0] === BET_PLACED_TOPIC);
  if (!betLog) throw new Error("BetPlaced event not found in receipt");
  const betId = BigInt(betLog.topics[1]);
  console.log(`  betId: ${betId}`);

  // ── Wait for window to close ──────────────────────────────────────────────
  const nowMs = Date.now();
  const endTimeMs = Number(endTime) * 1000;
  const waitMs = endTimeMs - nowMs + 3000; // 3s buffer after window closes

  if (waitMs > 0) {
    console.log(`\n→ Waiting ${Math.ceil(waitMs / 1000)}s for window to close...`);
    const intervals = Math.ceil(waitMs / 5000);
    for (let i = 0; i < intervals; i++) {
      await sleep(Math.min(5000, waitMs - i * 5000));
      const remaining = Math.max(0, Math.ceil((endTimeMs - Date.now()) / 1000));
      if (remaining > 0) process.stdout.write(`  ${remaining}s remaining...\r`);
    }
    console.log("  Window closed.            ");
  }

  // ── Ping pool to write a fresh observation (keeper responsibility) ─────────
  // pool.observe() needs a stored observation AFTER the bet window endTime.
  // If the pool has been idle since before the bet was placed, the Uniswap
  // oracle binary search can't bracket the window and returns 0. A tiny swap
  // writes the needed observation so settlement can compute the TWAP.
  console.log(`\n→ Pinging pool with tiny swap to write fresh observation...`);
  const pingApprove = await usdc.approve(ROUTER, 1000n);
  await pingApprove.wait();
  const pingSwap = await router.exactInputSingle({
    tokenIn: USDC,
    tokenOut: TOKEN2,
    fee: POOL_FEE,
    recipient: deployer.address,
    amountIn: 1000n, // 0.001 USDC
    amountOutMinimum: 0n,
    sqrtPriceLimitX96: 0n,
  });
  await pingSwap.wait();
  console.log(`  tx: ${pingSwap.hash}`);

  // ── Settle ────────────────────────────────────────────────────────────────
  console.log(`\n→ Settling bet ${betId}...`);
  const settleTx = await betting.settleBet(betId);
  await settleTx.wait();
  console.log(`  tx: ${settleTx.hash}`);

  // ── Read result ───────────────────────────────────────────────────────────
  const bet = await betting.bets(betId);

  console.log("\n═══════════════════════════════════════");
  console.log("  Bet Result");
  console.log("═══════════════════════════════════════");
  console.log(`  Settled:        ${bet.settled}`);
  console.log(`  Won:            ${bet.won}`);
  console.log(`  Amount bet:     ${ethers.formatUnits(bet.amount, 6)} USDC`);
  console.log(`  Payout:         ${ethers.formatUnits(bet.won ? bet.potentialPayout : 0n, 6)} USDC`);
  console.log(`  Target price:   ${ethers.formatUnits(bet.targetPrice, 18)}`);
  console.log(`  Multiplier:     ${Number(bet.multiplier) / 10000}x`);
  console.log("═══════════════════════════════════════");

  if (!bet.settled) {
    console.warn("\n  WARNING: bet is not marked settled. Check for oracle failure.");
    console.warn("  If the pool TWAP failed, wait 24h then call refundBet(betId).");
  }
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
