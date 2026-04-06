/**
 * upgrade-and-launch-funny.js
 *
 * 1. Redeploy TarpsLauncher (fixes _estimateLPValue overflow in TarpsPerpEngine)
 * 2. Upgrade TarpsTokenFactory impl + point to new launcher
 * 3. Upgrade TarpsRegistry impl (adds setLastLaunchTime)
 * 4. Reset lastLaunchTime so canLaunch() = true
 * 5. Launch a funny token through the registry
 *
 * Usage:
 *   npx hardhat run scripts/upgrade-and-launch-funny.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
const fs   = require("fs");
const path = require("path");
require("dotenv").config();
const { verifyLaunchedContracts } = require("./lib/launched-verification");

const FUNNY_TOKEN = {
  name:          "NGMI Token",
  symbol:        "NGMI",
  initialSupply: ethers.parseEther("1000000000"),
};

function fmt(n, d=6) { return ethers.formatUnits(n, d); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  const FACTORY_PROXY  = state.steps.deployTokenFactory.address;
  const REGISTRY_PROXY = state.steps.deployRegistry.address;
  const TREASURY_ADDR  = state.steps.deployTreasury.address;
  const USDC           = state.config.usdc;

  console.log(`Network:        ${networkName}`);
  console.log(`Deployer:       ${deployer.address}`);
  console.log(`Factory proxy:  ${FACTORY_PROXY}`);
  console.log(`Registry proxy: ${REGISTRY_PROXY}`);

  const factoryProxy  = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const registryProxy = await ethers.getContractAt("TarpsRegistry", REGISTRY_PROXY);

  // ── Step 1: Redeploy TarpsLauncher ───────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 1: Redeploy TarpsLauncher (fixed _estimateLPValue)");
  console.log("══════════════════════════════════════════════════════");

  const LauncherF   = await ethers.getContractFactory("TarpsLauncher");
  const newLauncher = await LauncherF.deploy();
  await newLauncher.waitForDeployment();
  const newLauncherAddr = await newLauncher.getAddress();
  console.log(`  New launcher: ${newLauncherAddr}`);
  console.log(`  tx: ${newLauncher.deploymentTransaction().hash}`);

  // ── Step 2: Upgrade TarpsTokenFactory ────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 2: Upgrade TarpsTokenFactory");
  console.log("══════════════════════════════════════════════════════");

  const FactoryF   = await ethers.getContractFactory("TarpsTokenFactory");
  const newFactoryImpl = await FactoryF.deploy();
  await newFactoryImpl.waitForDeployment();
  const newFactoryImplAddr = await newFactoryImpl.getAddress();
  console.log(`  New factory impl: ${newFactoryImplAddr}`);

  const upgradeFactoryTx = await factoryProxy.upgradeToAndCall(newFactoryImplAddr, "0x");
  await upgradeFactoryTx.wait();
  console.log(`  Upgraded: ${upgradeFactoryTx.hash}`);

  // Tell the launcher which factory address is allowed to call it
  const newLauncherContract = await ethers.getContractAt("TarpsLauncher", newLauncherAddr);
  const setFactoryTx = await newLauncherContract.setFactory(FACTORY_PROXY);
  await setFactoryTx.wait();
  console.log(`  Launcher.setFactory → factory proxy: ${setFactoryTx.hash}`);

  // Tell the factory which launcher to use
  const setLauncherTx = await factoryProxy.setLauncher(newLauncherAddr);
  await setLauncherTx.wait();
  console.log(`  Factory.setLauncher → new launcher: ${setLauncherTx.hash}`);

  // ── Step 3: Upgrade TarpsRegistry ────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 3: Upgrade TarpsRegistry (adds setLastLaunchTime)");
  console.log("══════════════════════════════════════════════════════");

  const RegistryF     = await ethers.getContractFactory("TarpsRegistry");
  const newRegistryImpl = await RegistryF.deploy();
  await newRegistryImpl.waitForDeployment();
  const newRegistryImplAddr = await newRegistryImpl.getAddress();
  console.log(`  New registry impl: ${newRegistryImplAddr}`);

  const upgradeRegistryTx = await registryProxy.upgradeToAndCall(newRegistryImplAddr, "0x");
  await upgradeRegistryTx.wait();
  console.log(`  Upgraded: ${upgradeRegistryTx.hash}`);

  // ── Step 4: Reset lastLaunchTime ─────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 4: Reset lastLaunchTime → enable launch");
  console.log("══════════════════════════════════════════════════════");

  const resetTx = await registryProxy.setLastLaunchTime(0n);
  await resetTx.wait();
  const canLaunch = await registryProxy.canLaunch();
  console.log(`  lastLaunchTime reset. canLaunch: ${canLaunch}`);
  if (!canLaunch) throw new Error("canLaunch still false after reset");

  // ── Step 5: Check treasury seed fund ─────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  Step 5: Verify treasury has USDC");
  console.log("══════════════════════════════════════════════════════");

  const erc20 = new ethers.Contract(USDC, ["function balanceOf(address) view returns (uint256)"], deployer);
  const usdcBal  = await erc20.balanceOf(TREASURY_ADDR);
  const seedBps  = await factoryProxy.seedLiquidityBps();
  const seedAmt  = usdcBal * seedBps / 10000n;
  console.log(`  Treasury USDC: ${fmt(usdcBal)}`);
  console.log(`  Seed amount:   ${fmt(seedAmt)} (${seedBps} bps)`);
  if (seedAmt === 0n) throw new Error("Treasury has no USDC for seed");

  // ── Step 6: Launch funny token via registry ───────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log(`  Step 6: Launch "${FUNNY_TOKEN.name}" (${FUNNY_TOKEN.symbol})`);
  console.log("══════════════════════════════════════════════════════");

  console.log(`\n→ Simulating launchTokenWithConfig...`);
  try {
    await registryProxy.launchTokenWithConfig.staticCall(FUNNY_TOKEN, { from: deployer.address });
    console.log("  Simulation: OK");
  } catch (simErr) {
    console.error("  Simulation FAILED:", simErr.message?.slice(0, 500));
    throw simErr;
  }

  console.log(`\n→ Submitting launch TX...`);
  const iface = RegistryF.interface;
  const launchCalldata = iface.encodeFunctionData("launchTokenWithConfig", [FUNNY_TOKEN]);
  const launchTx = await deployer.sendTransaction({ to: REGISTRY_PROXY, data: launchCalldata });
  const launchRcpt = await launchTx.wait();
  console.log(`  tx: ${launchTx.hash}  block: ${launchRcpt.blockNumber}  gasUsed: ${launchRcpt.gasUsed}`);

  const TOKEN_LAUNCHED_TOPIC = ethers.id("TokenLaunched(address,address,string,string,uint256,uint256)");
  const launchedLog = launchRcpt.logs.find(l => l.topics[0] === TOKEN_LAUNCHED_TOPIC);
  if (!launchedLog) throw new Error("TokenLaunched event not found in receipt");

  const parsedEvent = iface.parseLog(launchedLog);
  const tokenAddr  = parsedEvent.args.token;
  const perpAddr   = parsedEvent.args.perpEngine;
  const seedAmtOut = parsedEvent.args.seedAmount;

  console.log(`\n  ✓ "${FUNNY_TOKEN.name}" (${FUNNY_TOKEN.symbol}) is LIVE!`);
  console.log(`  Token:       ${tokenAddr}`);
  console.log(`  PerpEngine:  ${perpAddr}`);
  console.log(`  SeedAmount:  ${fmt(seedAmtOut)} USDC`);

  await verifyLaunchedContracts(hre, {
    tokenAddress: tokenAddr,
    perpEngineAddress: perpAddr,
    launchKey: FUNNY_TOKEN.symbol.toLowerCase(),
    retries: 10,
    retryDelayMs: 15000,
  });

  const tokenCount = await registryProxy.getTokenCount();
  console.log(`  Registry total tokens: ${tokenCount}`);

  // Update state file
  if (!state.testTokens) state.testTokens = {};
  state.testTokens.token3 = state.testTokens?.token3 || {};
  state.testTokens.ngmi = {
    ...(state.testTokens.ngmi || {}),
    token: tokenAddr,
    perpEngine: perpAddr,
    launchTx: launchTx.hash,
  };
  state.steps.deployLauncher.address = newLauncherAddr;
  state.steps.deployTokenFactory.implAddress = newFactoryImplAddr;
  state.steps.deployRegistry.implAddress = newRegistryImplAddr;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log("\n  State file updated.");

  console.log("\n══════════════════════════════════════════════════════");
  console.log(`  ✓ DONE — ${FUNNY_TOKEN.name} registered and live on Base`);
  console.log("══════════════════════════════════════════════════════");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
