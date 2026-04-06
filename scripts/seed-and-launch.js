const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const { verifyLaunchedContracts } = require("./lib/launched-verification");

// Amount of USDC to deposit into the seed fund (default $1 = 1_000_000 with 6 decimals)
const SEED_AMOUNT = process.env.SEED_AMOUNT_USDC
  ? BigInt(Math.round(parseFloat(process.env.SEED_AMOUNT_USDC) * 1e6))
  : 1_000_000n;

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);

  if (!fs.existsSync(statePath)) {
    throw new Error(`No deployment state found at ${statePath}. Deploy first.`);
  }

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName}`);
  console.log(`Deployer: ${deployer.address}`);

  if (deployer.address.toLowerCase() !== state.deployer.toLowerCase()) {
    throw new Error(
      `Deployer mismatch!\n  State:   ${state.deployer}\n  Current: ${deployer.address}`
    );
  }

  const USDC_ADDRESS   = state.config.usdc;
  const TREASURY       = state.steps.deployTreasury.address;
  const REGISTRY       = state.steps.deployRegistry.address;

  const usdc     = await ethers.getContractAt("IERC20", USDC_ADDRESS);
  const treasury = await ethers.getContractAt("TarpsTreasury", TREASURY);
  const registry = await ethers.getContractAt("TarpsRegistry", REGISTRY);

  // Read seedFund via raw storage (slot 3 in TarpsTreasury sequential layout)
  // The high-level ABI call can return stale/zero on some RPC nodes for proxy contracts.
  const seedFundRaw = await ethers.provider.getStorage(TREASURY, 3);
  const seedFundOnChain = BigInt(seedFundRaw);
  console.log(`\nTreasury seed fund: ${ethers.formatUnits(seedFundOnChain, 6)} USDC`);

  const canLaunch = await registry.canLaunch();
  const nextLaunch = await registry.nextLaunchTime();
  if (!canLaunch) {
    const when = new Date(Number(nextLaunch) * 1000).toISOString();
    throw new Error(`Registry not ready to launch yet. Next launch: ${when}`);
  }

  // ── Step 1 (optional): Deposit seed fund if needed ────────────────────────

  if (seedFundOnChain >= SEED_AMOUNT) {
    console.log(`\n✓ Seed fund already has ${ethers.formatUnits(seedFundOnChain, 6)} USDC — skipping deposit.`);
  } else {
    const needed = SEED_AMOUNT - seedFundOnChain;
    const usdcBal = await usdc.balanceOf(deployer.address);
    console.log(`Deployer USDC balance: ${ethers.formatUnits(usdcBal, 6)} USDC`);
    if (usdcBal < needed) {
      throw new Error(
        `Insufficient USDC. Need ${ethers.formatUnits(needed, 6)} more, have ${ethers.formatUnits(usdcBal, 6)}`
      );
    }

    console.log(`\n→ Approving ${ethers.formatUnits(needed, 6)} USDC to treasury...`);
    const approveTx = await usdc.approve(TREASURY, needed);
    await approveTx.wait();
    console.log(`  tx: ${approveTx.hash}`);

    console.log(`\n→ Depositing ${ethers.formatUnits(needed, 6)} USDC into seed fund...`);
    const depositTx = await treasury.depositSeedFund(needed);
    await depositTx.wait();
    console.log(`  tx: ${depositTx.hash}`);

    const newRaw = await ethers.provider.getStorage(TREASURY, 3);
    console.log(`  Seed fund now: ${ethers.formatUnits(BigInt(newRaw), 6)} USDC`);
  }

  // ── Step 3: Launch daily token ────────────────────────────────────────────

  console.log(`\n→ Calling launchDailyToken() on registry...`);
  const launchTx = await registry.launchDailyToken();
  const receipt = await launchTx.wait();
  console.log(`  tx: ${launchTx.hash}`);

  // Parse TokenLaunched event
  const registryIface = (await ethers.getContractFactory("TarpsRegistry")).interface;
  const event = receipt.logs
    .map(l => { try { return registryIface.parseLog(l); } catch { return null; } })
    .find(e => e?.name === "TokenLaunched");

  if (!event) throw new Error("TokenLaunched event not found in receipt");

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

  const tokenCount = await registry.getTokenCount();
  console.log(`  Total tokens launched: ${tokenCount}`);
  console.log("\n  Next launch available in 24h.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nFailed:", err.message);
    process.exit(1);
  });
