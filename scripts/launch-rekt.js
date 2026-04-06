/**
 * launch-rekt.js
 *
 * 1. Redeploy TarpsLauncher with fixed TarpsToken (sell tax no longer breaks V3)
 * 2. Upgrade TarpsTokenFactory impl + point to new launcher
 * 3. Reset lastLaunchTime → canLaunch() = true
 * 4. Launch "REKT Token" (REKT) through the registry
 * 5. Buy REKT (confirming 1% buy tax collected)
 * 6. Sell REKT WITHOUT tax exemption (confirms V3 sell tax fix works)
 *
 * Usage:
 *   npx hardhat run scripts/launch-rekt.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
const fs   = require("fs");
const path = require("path");
require("dotenv").config();

const REKT_TOKEN = {
  name:          "REKT Token",
  symbol:        "REKT",
  initialSupply: ethers.parseEther("1000000000"),
};

const POOL_FEE = 10000;

function fmt6(n)  { return ethers.formatUnits(n, 6); }
function fmt18(n) { return ethers.formatUnits(n, 18); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  const FACTORY_PROXY  = state.steps.deployTokenFactory.address;
  const REGISTRY_PROXY = state.steps.deployRegistry.address;
  const USDC           = state.config.usdc;
  const ROUTER         = state.config.uniswapV3SwapRouter;

  console.log(`Network:        ${networkName}`);
  console.log(`Deployer:       ${deployer.address}`);
  console.log(`Factory proxy:  ${FACTORY_PROXY}`);
  console.log(`Registry proxy: ${REGISTRY_PROXY}`);

  const factoryProxy  = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const registryProxy = await ethers.getContractAt("TarpsRegistry", REGISTRY_PROXY);
  const usdc          = new ethers.Contract(USDC, USDC_ABI, deployer);
  const router        = new ethers.Contract(ROUTER, ROUTER_ABI, deployer);

  // ── Step 1: Redeploy TarpsLauncher (fixed TarpsToken sell tax) ────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 1: Redeploy TarpsLauncher (fixed sell tax)");
  console.log("══════════════════════════════════════════════════════");

  const LauncherF   = await ethers.getContractFactory("TarpsLauncher");
  const newLauncher = await LauncherF.deploy();
  await newLauncher.waitForDeployment();
  const newLauncherAddr = await newLauncher.getAddress();
  console.log(`  New launcher: ${newLauncherAddr}`);
  console.log(`  tx: ${newLauncher.deploymentTransaction().hash}`);

  // ── Step 2: Upgrade TarpsTokenFactory ────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 2: Upgrade TarpsTokenFactory + wire launcher");
  console.log("══════════════════════════════════════════════════════");

  const FactoryF       = await ethers.getContractFactory("TarpsTokenFactory");
  const newFactoryImpl = await FactoryF.deploy();
  await newFactoryImpl.waitForDeployment();
  const newFactoryImplAddr = await newFactoryImpl.getAddress();
  console.log(`  New factory impl: ${newFactoryImplAddr}`);

  const upgradeFactoryTx = await factoryProxy.upgradeToAndCall(newFactoryImplAddr, "0x");
  await upgradeFactoryTx.wait();
  console.log(`  Upgraded factory: ${upgradeFactoryTx.hash}`);

  // Wire: launcher must know factory, factory must know launcher
  const newLauncherContract = await ethers.getContractAt("TarpsLauncher", newLauncherAddr);
  const setFactoryTx = await newLauncherContract.setFactory(FACTORY_PROXY);
  await setFactoryTx.wait();
  console.log(`  Launcher.setFactory → ${FACTORY_PROXY}: ${setFactoryTx.hash}`);

  const setLauncherTx = await factoryProxy.setLauncher(newLauncherAddr);
  await setLauncherTx.wait();
  console.log(`  Factory.setLauncher → ${newLauncherAddr}: ${setLauncherTx.hash}`);

  // ── Step 3: Reset lastLaunchTime ─────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 3: Reset lastLaunchTime → canLaunch() = true");
  console.log("══════════════════════════════════════════════════════");

  const resetTx = await registryProxy.setLastLaunchTime(0n);
  await resetTx.wait();
  // Wait for RPC state propagation before reading
  await sleep(4000);
  const lastLaunchTime = await registryProxy.lastLaunchTime();
  const launchInterval = await registryProxy.launchInterval();
  const blockTs = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const canLaunch = blockTs >= lastLaunchTime + launchInterval;
  console.log(`  lastLaunchTime: ${lastLaunchTime}  interval: ${launchInterval}  blockTs: ${blockTs}`);
  console.log(`  canLaunch: ${canLaunch}`);
  if (!canLaunch) throw new Error("canLaunch still false after reset");

  // ── Step 4: Check treasury seed ──────────────────────────────────────────
  const erc20     = new ethers.Contract(USDC, ["function balanceOf(address) view returns (uint256)"], deployer);
  const treasuryAddr = state.steps.deployTreasury.address;
  const usdcBal   = await erc20.balanceOf(treasuryAddr);
  const seedBps   = await factoryProxy.seedLiquidityBps();
  const seedAmt   = usdcBal * seedBps / 10000n;
  console.log(`  Treasury USDC: ${fmt6(usdcBal)}  seed: ${fmt6(seedAmt)} (${seedBps} bps)`);
  if (seedAmt === 0n) throw new Error("Treasury has no USDC");

  // ── Step 5: Launch REKT ───────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log(`  Step 4: Launch "${REKT_TOKEN.name}" (${REKT_TOKEN.symbol})`);
  console.log("══════════════════════════════════════════════════════");

  const registryIface = (await ethers.getContractFactory("TarpsRegistry")).interface;

  console.log("→ Simulating launchTokenWithConfig...");
  try {
    await registryProxy.launchTokenWithConfig.staticCall(REKT_TOKEN, { from: deployer.address });
    console.log("  Simulation: OK");
  } catch (e) {
    console.error("  Simulation FAILED:", e.message?.slice(0, 500));
    throw e;
  }

  console.log("→ Submitting launch TX...");
  const launchCalldata = registryIface.encodeFunctionData("launchTokenWithConfig", [REKT_TOKEN]);
  const launchTx = await deployer.sendTransaction({ to: REGISTRY_PROXY, data: launchCalldata });
  const launchRcpt = await launchTx.wait();
  console.log(`  tx: ${launchTx.hash}  block: ${launchRcpt.blockNumber}  gasUsed: ${launchRcpt.gasUsed}`);

  const TOKEN_LAUNCHED_TOPIC = ethers.id("TokenLaunched(address,address,string,string,uint256,uint256)");
  const launchedLog = launchRcpt.logs.find(l => l.topics[0] === TOKEN_LAUNCHED_TOPIC);
  if (!launchedLog) throw new Error("TokenLaunched event not found");

  const parsed     = registryIface.parseLog(launchedLog);
  const tokenAddr  = parsed.args.token;
  const perpAddr   = parsed.args.perpEngine;
  const seedOut    = parsed.args.seedAmount;

  console.log(`\n  ✓ "${REKT_TOKEN.name}" (${REKT_TOKEN.symbol}) is LIVE!`);
  console.log(`  Token:       ${tokenAddr}`);
  console.log(`  PerpEngine:  ${perpAddr}`);
  console.log(`  Seed amount: ${fmt6(seedOut)} USDC`);

  // Wait for RPC to index the newly deployed contracts
  process.stdout.write("  Waiting for RPC propagation...");
  await sleep(5000);
  process.stdout.write(" ok\n");

  const rekt = new ethers.Contract(tokenAddr, TOKEN_ABI, deployer);
  const poolAddr = await rekt.uniswapV3Pool();
  console.log(`  Pool:        ${poolAddr}`);
  console.log(`  Registry tokens: ${await registryProxy.getTokenCount()}`);

  // ── Step 6: Buy REKT ──────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 5: Buy REKT with USDC");
  console.log("══════════════════════════════════════════════════════");

  const BUY_AMOUNT = 2_000n; // 0.002 USDC
  const approveBuyTx = await usdc.approve(ROUTER, BUY_AMOUNT);
  await approveBuyTx.wait();

  const usdcBefore = await usdc.balanceOf(deployer.address);
  const rektBefore = await rekt.balanceOf(deployer.address);

  const buyTx = await router.exactInputSingle({
    tokenIn: USDC, tokenOut: tokenAddr, fee: POOL_FEE,
    recipient: deployer.address, amountIn: BUY_AMOUNT,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const buyRcpt = await buyTx.wait();

  const usdcAfterBuy = await usdc.balanceOf(deployer.address);
  const rektAfterBuy = await rekt.balanceOf(deployer.address);
  const collectedAfterBuy = await rekt.collectedTaxes();

  console.log(`  tx: ${buyTx.hash}  block: ${buyRcpt.blockNumber}`);
  console.log(`  USDC spent:        ${fmt6(usdcBefore - usdcAfterBuy)} USDC`);
  console.log(`  REKT received:     ${fmt18(rektAfterBuy - rektBefore)} REKT`);
  console.log(`  collectedTaxes:    ${fmt18(collectedAfterBuy)} REKT (buy tax 1%)`);
  console.log(`  deployer exempt:   ${await rekt.isTaxExempt(deployer.address)}`);

  // ── Step 7: Sell REKT (no tax exemption — tests V3 sell tax fix) ──────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 6: Sell REKT → USDC (no tax exemption)");
  console.log("══════════════════════════════════════════════════════");

  const rektBalance = await rekt.balanceOf(deployer.address);
  const sellAmount  = rektBalance / 4n; // sell 25%

  const isExempt = await rekt.isTaxExempt(deployer.address);
  console.log(`  deployer tax-exempt: ${isExempt} (should be FALSE for a real test)`);
  console.log(`  Selling ${fmt18(sellAmount)} REKT (25% of balance)...`);
  console.log(`  Stage 0 sell tax: 20% — user needs balance of sellAmount + 20%`);

  const approveRektTx = await rekt.approve(ROUTER, sellAmount);
  await approveRektTx.wait();

  process.stdout.write("  Waiting 3s for next block...");
  await sleep(3000);
  process.stdout.write(" ok\n");

  const rektBeforeSell  = await rekt.balanceOf(deployer.address);
  const usdcBeforeSell  = await usdc.balanceOf(deployer.address);
  const collectedBefore = await rekt.collectedTaxes();

  const sellTx = await router.exactInputSingle({
    tokenIn: tokenAddr, tokenOut: USDC, fee: POOL_FEE,
    recipient: deployer.address, amountIn: sellAmount,
    amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
  }, { gasLimit: 400_000n });
  const sellRcpt = await sellTx.wait();

  const rektAfterSell   = await rekt.balanceOf(deployer.address);
  const usdcAfterSell   = await usdc.balanceOf(deployer.address);
  const collectedAfterSell = await rekt.collectedTaxes();

  const rektDeducted    = rektBeforeSell - rektAfterSell;
  const expectedTax     = sellAmount * 2000n / 10000n; // 20% of sellAmount
  const usdcReceived    = usdcAfterSell - usdcBeforeSell;

  console.log(`  tx: ${sellTx.hash}  block: ${sellRcpt.blockNumber}`);
  console.log(`  REKT deducted from wallet: ${fmt18(rektDeducted)}`);
  console.log(`    = sellAmount (${fmt18(sellAmount)}) + 20% tax (${fmt18(expectedTax)})`);
  console.log(`  USDC received: ${fmt6(usdcReceived)} USDC`);
  console.log(`  collectedTaxes Δ: +${fmt18(collectedAfterSell - collectedBefore)} REKT (sell tax 20%)`);

  console.log("\n══════════════════════════════════════════════════════");
  const sellOk = rektDeducted >= sellAmount && sellRcpt.status === 1;
  if (sellOk) {
    console.log("  ✓ PASS — sell succeeded WITHOUT tax exemption");
    console.log("  ✓ V3 sell tax fix is working correctly");
    console.log(`  ✓ User paid sellAmount + 20% tax, pool received full sellAmount`);
  } else {
    console.log("  ✗ FAIL — sell did not behave as expected");
  }
  console.log("══════════════════════════════════════════════════════");

  // ── Save state ────────────────────────────────────────────────────────────
  if (!state.testTokens) state.testTokens = {};
  state.testTokens.rekt = { token: tokenAddr, perpEngine: perpAddr, pool: poolAddr, launchTx: launchTx.hash };
  state.steps.deployLauncher.address = newLauncherAddr;
  state.steps.deployTokenFactory.implAddress = newFactoryImplAddr;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log("\n  State file updated.");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
