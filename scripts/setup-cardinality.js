const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

// TarpsToken2
const TOKEN2   = "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855";
const BETTING  = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481"; // SwapRouter02 (no deadline)
const POOL_FEE = 10000; // 1%

const TARGET_CARDINALITY = 10;
const SWAP_AMOUNT = 1000n; // 0.001 USDC per swap

const POOL_ABI = [
  "function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external",
];

const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];

const USDC_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)",
];

const TOKEN_ABI = [
  "function uniswapV3Pool() external view returns (address)",
];

const BETTING_ABI = [
  "function setMinCardinality(uint256 _minCardinality) external",
  "function setBetLimits(uint256 _minBetAmount, uint256 _maxBetAmount, uint256 _maxPotentialPayout) external",
  "function minBetAmount() external view returns (uint256)",
  "function maxBetAmount() external view returns (uint256)",
  "function minCardinality() external view returns (uint256)",
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const token  = new ethers.Contract(TOKEN2, TOKEN_ABI, deployer);
  const usdc   = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);
  const betting = new ethers.Contract(BETTING, BETTING_ABI, deployer);

  const poolAddr = await token.uniswapV3Pool();
  const pool = new ethers.Contract(poolAddr, POOL_ABI, deployer);
  console.log(`Pool:     ${poolAddr}`);

  // ── Step 1: Read current cardinality ──────────────────────────────────────
  let s = await pool.slot0();
  console.log(`\nCardinality: ${s.observationCardinality} filled / ${s.observationCardinalityNext} allocated`);

  // ── Step 2: Allocate slots if needed ──────────────────────────────────────
  if (Number(s.observationCardinalityNext) < TARGET_CARDINALITY) {
    console.log(`\n→ increaseObservationCardinalityNext(${TARGET_CARDINALITY})...`);
    const tx = await pool.increaseObservationCardinalityNext(TARGET_CARDINALITY);
    await tx.wait();
    console.log(`  tx: ${tx.hash}`);
    s = await pool.slot0();
    console.log(`  Cardinality now: ${s.observationCardinality} / ${s.observationCardinalityNext}`);
  } else {
    console.log(`  ✓ cardinalityNext already ${s.observationCardinalityNext}`);
  }

  // ── Step 3: Fill slots via tiny swaps ─────────────────────────────────────
  // Each swap in a new block increments observationCardinality by 1
  const needed = TARGET_CARDINALITY - Number(s.observationCardinality);

  if (needed > 0) {
    const usdcBalance = await usdc.balanceOf(deployer.address);
    const totalNeeded = SWAP_AMOUNT * BigInt(needed);
    console.log(`\nDeployer USDC balance: ${ethers.formatUnits(usdcBalance, 6)}`);
    if (usdcBalance < totalNeeded) {
      throw new Error(`Insufficient USDC: need ${ethers.formatUnits(totalNeeded, 6)}, have ${ethers.formatUnits(usdcBalance, 6)}`);
    }

    console.log(`\n→ Filling ${needed} observation slot(s) via ${needed} tiny swaps...`);
    console.log(`  (Each swap must land in a different block — 3 s gap between.)`);

    // Approve router for all swaps upfront
    const approveTx = await usdc.approve(ROUTER, totalNeeded);
    await approveTx.wait();
    console.log(`  Approved ${ethers.formatUnits(totalNeeded, 6)} USDC to router`);

    for (let i = 0; i < needed; i++) {
      if (i > 0) {
        process.stdout.write("  Waiting for next block...");
        await sleep(3000);
        process.stdout.write(" done\n");
      }

      const swapTx = await router.exactInputSingle({
        tokenIn: USDC,
        tokenOut: TOKEN2,
        fee: POOL_FEE,
        recipient: deployer.address,
        amountIn: SWAP_AMOUNT,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: 0n,
      });
      await swapTx.wait();

      const after = await pool.slot0();
      console.log(`  Swap ${i + 1}/${needed} — cardinality: ${after.observationCardinality}/${after.observationCardinalityNext}  tx: ${swapTx.hash}`);

      if (Number(after.observationCardinality) >= TARGET_CARDINALITY) break;
    }
  } else {
    console.log(`  ✓ Cardinality already ${s.observationCardinality} — no swaps needed`);
  }

  // Verify final cardinality
  const final = await pool.slot0();
  if (Number(final.observationCardinality) < TARGET_CARDINALITY) {
    console.warn(`\n  WARNING: cardinality is ${final.observationCardinality}, expected ${TARGET_CARDINALITY}.`);
    console.warn(`  Each swap must be in a different block. Re-run if needed.`);
  } else {
    console.log(`\n  ✓ Pool cardinality: ${final.observationCardinality}`);
  }

  // ── Step 4: Update TarpsBetting min cardinality ───────────────────────────
  const currentMinCard = await betting.minCardinality();
  if (Number(currentMinCard) !== TARGET_CARDINALITY) {
    console.log(`\n→ setMinCardinality(${TARGET_CARDINALITY})...`);
    const tx = await betting.setMinCardinality(TARGET_CARDINALITY);
    await tx.wait();
    console.log(`  tx: ${tx.hash}`);
  } else {
    console.log(`\n  ✓ minCardinality already ${currentMinCard}`);
  }

  // ── Step 5: Lower min bet to 0.001 USDC ──────────────────────────────────
  const MIN_BET    = 1_000n;           // 0.001 USDC
  const MAX_BET    = 10_000_000n;      // $10 USDC
  const MAX_PAYOUT = 50_000_000_000n;  // $50k USDC

  const currentMinBet = await betting.minBetAmount();
  if (currentMinBet !== MIN_BET) {
    console.log(`\n→ setBetLimits(${ethers.formatUnits(MIN_BET, 6)} USDC min, ${ethers.formatUnits(MAX_BET, 6)} USDC max)...`);
    const tx = await betting.setBetLimits(MIN_BET, MAX_BET, MAX_PAYOUT);
    await tx.wait();
    console.log(`  tx: ${tx.hash}`);
  } else {
    console.log(`  ✓ minBetAmount already ${ethers.formatUnits(currentMinBet, 6)} USDC`);
  }

  console.log("\n✓ Setup complete. Ready to run: npx hardhat run scripts/test-bet.js --network base");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
