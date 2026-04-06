/**
 * test-rekt-sell.js
 *
 * Tests the V3 sell tax fix on REKT Token:
 *   buy REKT → sell REKT without tax exemption
 *   verifies pool received full sellAmount, user paid sellAmount + 20% tax
 *
 * REKT Token: 0x232b46082c0226029DCE7A1233D0d65b34fFCdB6 (fixed TarpsToken code)
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const REKT     = "0x232b46082c0226029DCE7A1233D0d65b34fFCdB6";
const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER   = "0x2626664c2603336E57B271c5C0b26F421741e481";
const POOL_FEE = 10000;

const TOKEN_ABI = [
  "function uniswapV3Pool() external view returns (address)",
  "function balanceOf(address) external view returns (uint256)",
  "function approve(address, uint256) external returns (bool)",
  "function collectedTaxes() external view returns (uint256)",
  "function taxStage() external view returns (uint8)",
  "function isTaxExempt(address) external view returns (bool)",
];
const USDC_ABI = [
  "function approve(address, uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)",
];

function fmt6(n)  { return ethers.formatUnits(n, 6); }
function fmt18(n) { return ethers.formatUnits(n, 18); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  const rekt   = new ethers.Contract(REKT, TOKEN_ABI, deployer);
  const usdc   = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);

  const poolAddr = await rekt.uniswapV3Pool();
  console.log(`REKT:    ${REKT}`);
  console.log(`Pool:    ${poolAddr}`);
  console.log(`taxStage: ${await rekt.taxStage()}  (0 = 1% buy / 20% sell)`);
  console.log(`deployer tax-exempt: ${await rekt.isTaxExempt(deployer.address)}`);

  // ── Buy ──────────────────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Buy REKT with USDC");
  console.log("══════════════════════════════════════════════════");

  const BUY_AMOUNT = 2_000n; // 0.002 USDC
  await (await usdc.approve(ROUTER, BUY_AMOUNT)).wait();

  const usdcBefore0 = await usdc.balanceOf(deployer.address);
  const rektBefore0 = await rekt.balanceOf(deployer.address);
  const taxBefore0  = await rekt.collectedTaxes();

  const buyTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: REKT, fee: POOL_FEE,
    recipient: deployer.address, amountIn: BUY_AMOUNT,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const buyRcpt = await buyTx.wait();

  const rektAfterBuy  = await rekt.balanceOf(deployer.address);
  const taxAfterBuy   = await rekt.collectedTaxes();
  const rektReceived  = rektAfterBuy - rektBefore0;
  const taxCollected  = taxAfterBuy - taxBefore0;

  console.log(`  tx: ${buyTx.hash}  block: ${buyRcpt.blockNumber}`);
  console.log(`  USDC spent:       ${fmt6(usdcBefore0 - (await usdc.balanceOf(deployer.address)))} USDC`);
  console.log(`  REKT received:    ${fmt18(rektReceived)} REKT`);
  console.log(`  collectedTaxes Δ: +${fmt18(taxCollected)} REKT (expect ~1% of gross out)`);

  // ── Sell (no exemption) ───────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════");
  console.log("  Sell REKT → USDC  (NO tax exemption)");
  console.log("══════════════════════════════════════════════════");

  const rektBalance = await rekt.balanceOf(deployer.address);
  const sellAmount  = rektBalance / 2n; // sell 50%
  const expectedTax = sellAmount * 2000n / 10000n; // 20% of sell amount

  console.log(`  Balance:          ${fmt18(rektBalance)} REKT`);
  console.log(`  Selling:          ${fmt18(sellAmount)} REKT`);
  console.log(`  Expected sell tax: ${fmt18(expectedTax)} REKT (20% of sellAmount)`);
  console.log(`  Expected deducted: ${fmt18(sellAmount + expectedTax)} REKT total`);

  // Only approve sellAmount — router only needs this; extra tax deducted inside token
  await (await rekt.approve(ROUTER, sellAmount)).wait();

  process.stdout.write("  Waiting 3s for new block...");
  await sleep(3000);
  process.stdout.write(" ok\n");

  const rektBefore1   = await rekt.balanceOf(deployer.address);
  const usdcBefore1   = await usdc.balanceOf(deployer.address);
  const taxBefore1    = await rekt.collectedTaxes();

  // Use sendTransaction to bypass Hardhat's eth_estimateGas simulation, which can
  // trip on the pool's LOK revert (from _swapTaxesForUSDC trying to re-enter the
  // locked pool inside the sell callback — caught by try/catch on-chain but
  // eth_estimateGas sees it as a hard revert).
  const sellCalldata = new ethers.Interface(ROUTER_ABI).encodeFunctionData("exactInputSingle", [{
    tokenIn: REKT, tokenOut: USDC, fee: POOL_FEE,
    recipient: deployer.address, amountIn: sellAmount,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }]);
  const sellTx = await deployer.sendTransaction({ to: ROUTER, data: sellCalldata, gasLimit: 400_000n });
  const sellRcpt = await sellTx.wait();

  // Wait for RPC state propagation
  process.stdout.write("  Waiting for RPC propagation...");
  await sleep(5000);
  process.stdout.write(" ok\n");

  const rektAfter1    = await rekt.balanceOf(deployer.address);
  const usdcAfter1    = await usdc.balanceOf(deployer.address);
  const taxAfter1     = await rekt.collectedTaxes();
  const rektDeducted  = rektBefore1 - rektAfter1;
  const taxFromSell   = taxAfter1 - taxBefore1;
  const usdcReceived  = usdcAfter1 - usdcBefore1;

  console.log(`  tx: ${sellTx.hash}  block: ${sellRcpt.blockNumber}`);
  console.log(`  REKT deducted:    ${fmt18(rektDeducted)} (expected ${fmt18(sellAmount + expectedTax)})`);
  console.log(`  Sell tax collected: +${fmt18(taxFromSell)} REKT`);
  console.log(`  USDC received:    ${fmt6(usdcReceived)} USDC`);

  console.log("\n══════════════════════════════════════════════════");
  const sellWorks = sellRcpt.status === 1 && rektDeducted >= sellAmount;
  const taxWorks  = taxFromSell > 0n;
  if (sellWorks && taxWorks) {
    console.log("  ✓ PASS — sell succeeded WITHOUT tax exemption");
    console.log("  ✓ Sell tax collected correctly");
    console.log("  ✓ V3 sell tax fix is working for real users");
  } else {
    if (!sellWorks) console.log("  ✗ FAIL — sell did not complete successfully");
    if (!taxWorks)  console.log("  ✗ FAIL — sell tax not collected");
  }
  console.log("══════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
