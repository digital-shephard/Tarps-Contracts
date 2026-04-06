const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const { verifyLaunchedContracts } = require("./lib/launched-verification");

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName}`);
  console.log(`Deployer: ${deployer.address}`);

  const FACTORY_PROXY  = state.steps.deployTokenFactory.address;
  const REGISTRY_PROXY = state.steps.deployRegistry.address;
  const TREASURY       = state.steps.deployTreasury.address;
  const USDC_ADDRESS   = state.config.usdc;

  const registry = await ethers.getContractAt("TarpsRegistry", REGISTRY_PROXY);
  const usdc     = await ethers.getContractAt("IERC20", USDC_ADDRESS);

  // ── Step 1: Upgrade factory with sqrtPriceX96 fix ─────────────────────────
  console.log("\n→ Deploying fixed TarpsTokenFactory implementation...");
  const F = await ethers.getContractFactory("TarpsTokenFactory");
  const newImpl = await F.deploy();
  await newImpl.waitForDeployment();
  const newImplAddr = await newImpl.getAddress();
  console.log(`  New impl: ${newImplAddr}`);
  console.log(`  tx: ${newImpl.deploymentTransaction().hash}`);

  console.log("\n→ Upgrading factory proxy...");
  const factory = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const upgradeTx = await factory.upgradeToAndCall(newImplAddr, "0x");
  await upgradeTx.wait();
  console.log(`  tx: ${upgradeTx.hash}`);

  state.steps.deployTokenFactory.implAddress = newImplAddr;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  // ── Step 2: Ensure seed fund has USDC ─────────────────────────────────────
  const seedFundRaw = await ethers.provider.getStorage(TREASURY, 3);
  const seedFundOnChain = BigInt(seedFundRaw);
  const SEED_AMOUNT = 1_000_000n; // $1 USDC
  console.log(`\nTreasury seed fund: ${ethers.formatUnits(seedFundOnChain, 6)} USDC`);

  if (seedFundOnChain < SEED_AMOUNT) {
    const needed = SEED_AMOUNT - seedFundOnChain;
    const treasury = await ethers.getContractAt("TarpsTreasury", TREASURY);
    console.log(`\n→ Approving ${ethers.formatUnits(needed, 6)} USDC to treasury...`);
    const approveTx = await usdc.approve(TREASURY, needed);
    await approveTx.wait();
    console.log(`  tx: ${approveTx.hash}`);
    console.log(`\n→ Depositing into seed fund...`);
    const depositTx = await treasury.depositSeedFund(needed);
    await depositTx.wait();
    console.log(`  tx: ${depositTx.hash}`);
  } else {
    console.log("  ✓ Seed fund already sufficient");
  }

  // ── Step 3: Temporarily shorten launch interval ────────────────────────────
  const currentInterval = await registry.launchInterval();
  console.log(`\nCurrent launch interval: ${currentInterval}s`);

  if ((await registry.canLaunch()) === false) {
    console.log("→ Setting launch interval to 1 hour to allow immediate launch...");
    const setTx = await registry.setLaunchInterval(3600);
    await setTx.wait();
    console.log(`  tx: ${setTx.hash}`);
  }

  // ── Step 4: Launch ─────────────────────────────────────────────────────────
  console.log("\n→ Calling launchDailyToken()...");
  const launchTx = await registry.launchDailyToken();
  const receipt = await launchTx.wait();
  console.log(`  tx: ${launchTx.hash}`);

  const registryIface = (await ethers.getContractFactory("TarpsRegistry")).interface;
  const event = receipt.logs
    .map(l => { try { return registryIface.parseLog(l); } catch { return null; } })
    .find(e => e?.name === "TokenLaunched");

  if (!event) throw new Error("TokenLaunched event not found");

  const { token, perpEngine, name, symbol, timestamp, seedAmount } = event.args;

  console.log("\n═══════════════════════════════════════════════════════════════════════");
  console.log("  Token launched!");
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log(`  Name:        ${name} (${symbol})`);
  console.log(`  Token:       ${token}`);
  console.log(`  PerpEngine:  ${perpEngine}`);
  console.log(`  Seed amount: ${ethers.formatUnits(seedAmount, 6)} USDC`);
  console.log(`  Launched at: ${new Date(Number(timestamp) * 1000).toISOString()}`);

  await verifyLaunchedContracts(hre, {
    tokenAddress: token,
    perpEngineAddress: perpEngine,
    launchKey: symbol.toLowerCase(),
    retries: 10,
    retryDelayMs: 15000,
  });

  // ── Step 5: Restore 24h interval ──────────────────────────────────────────
  console.log("\n→ Restoring launch interval to 24 hours...");
  const restoreTx = await registry.setLaunchInterval(86400);
  await restoreTx.wait();
  console.log(`  tx: ${restoreTx.hash}`);

  const tokenCount = await registry.getTokenCount();
  console.log(`\n  Total tokens launched: ${tokenCount}`);
  console.log("  Next launch available in 24h.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nFailed:", err.message);
    process.exit(1);
  });
