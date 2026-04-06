const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const DEPLOYMENTS_DIR = path.join(__dirname, "..", "deployments");

// Known on-chain addresses per network
const NETWORK_DEFAULTS = {
  base: {
    usdc:                     "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    uniswapV3Factory:         "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
    uniswapV3PositionManager: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
    uniswapV3SwapRouter:      "0x2626664c2603336E57B271c5C0b26F421741e481",
  },
  baseSepolia: {
    usdc:                     process.env.USDC_ADDRESS                    || "",
    uniswapV3Factory:         process.env.UNISWAP_V3_FACTORY              || "",
    uniswapV3PositionManager: process.env.UNISWAP_V3_POSITION_MANAGER     || "",
    uniswapV3SwapRouter:      process.env.UNISWAP_V3_SWAP_ROUTER          || "",
  },
  localhost: {
    usdc:                     process.env.USDC_ADDRESS                    || "",
    uniswapV3Factory:         process.env.UNISWAP_V3_FACTORY              || "",
    uniswapV3PositionManager: process.env.UNISWAP_V3_POSITION_MANAGER     || "",
    uniswapV3SwapRouter:      process.env.UNISWAP_V3_SWAP_ROUTER          || "",
  },
};

// All steps in deployment order
const STEP_NAMES = [
  "deployOracle",
  "deployTreasury",
  "deployBettingImpl",
  "deployBettingFactory",
  "approveBettingImpl",
  "deployBettingProxy",
  "deployLauncher",
  "deployTokenFactory",
  "setLauncherFactory",
  "deployRegistry",
  "grantRegistryRoleInFactory",
  "grantTreasuryAdminToFactory",
  "grantDistributorToBettingProxy",
  "grantDistributorToFactory",
  "grantBettingAdminToFactory",
];

// ─────────────────────────────────────────────────────────────────────────────
// STATE HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function statePath(networkName) {
  return path.join(DEPLOYMENTS_DIR, `state-${networkName}.json`);
}

function loadState(networkName) {
  const p = statePath(networkName);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

function saveState(state, networkName) {
  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(statePath(networkName), JSON.stringify(state, null, 2));
}

function initState(networkName, chainId, deployer, config) {
  const steps = {};
  for (const name of STEP_NAMES) {
    steps[name] = { status: "pending", address: null, txHash: null, completedAt: null };
  }
  return {
    network: networkName,
    chainId: chainId.toString(),
    deployer,
    startedAt: new Date().toISOString(),
    completedAt: null,
    config,
    steps,
  };
}

// Runs a deployment step — skips if already completed, saves state after
async function step(state, networkName, name, fn) {
  const entry = state.steps[name];
  if (entry.status === "completed") {
    console.log(`  ✓ ${name} (already done — ${entry.address || entry.txHash})`);
    return entry;
  }

  console.log(`\n→ ${name}`);
  try {
    const result = await fn();
    state.steps[name] = {
      ...entry,
      ...result,
      status: "completed",
      completedAt: new Date().toISOString(),
    };
    saveState(state, networkName);
    if (result.address) console.log(`  address: ${result.address}`);
    console.log(`  tx:      ${result.txHash}`);
    return state.steps[name];
  } catch (err) {
    state.steps[name].status = "failed";
    saveState(state, networkName);
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  const networkName = hre.network.name;
  const { chainId } = await ethers.provider.getNetwork();
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName} (chainId: ${chainId})`);
  console.log(`Deployer: ${deployer.address}`);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Balance:  ${ethers.formatEther(balance)} ETH`);

  // ── Load or create state ────────────────────────────────────────────────
  let state = loadState(networkName);

  if (!state) {
    const defaults = NETWORK_DEFAULTS[networkName] || {};
    const config = {
      usdc:                     process.env.USDC_ADDRESS                    || defaults.usdc                     || "",
      uniswapV3Factory:         process.env.UNISWAP_V3_FACTORY              || defaults.uniswapV3Factory         || "",
      uniswapV3PositionManager: process.env.UNISWAP_V3_POSITION_MANAGER     || defaults.uniswapV3PositionManager || "",
      uniswapV3SwapRouter:      process.env.UNISWAP_V3_SWAP_ROUTER          || defaults.uniswapV3SwapRouter      || "",
      platformTreasury:         process.env.PLATFORM_TREASURY_ADDRESS       || deployer.address,
      tarpsToken:               process.env.TARPS_TOKEN_ADDRESS             || ethers.ZeroAddress,
    };

    const required = ["usdc", "uniswapV3Factory", "uniswapV3PositionManager", "uniswapV3SwapRouter"];
    for (const key of required) {
      if (!config[key]) throw new Error(`Missing required config: ${key}. Set it in .env or NETWORK_DEFAULTS.`);
    }

    state = initState(networkName, chainId, deployer.address, config);
    saveState(state, networkName);
    console.log(`\nCreated deployment state: deployments/state-${networkName}.json`);
  } else {
    console.log(`\nResuming from: deployments/state-${networkName}.json`);
    if (state.deployer.toLowerCase() !== deployer.address.toLowerCase()) {
      throw new Error(`Deployer mismatch!\n  State:   ${state.deployer}\n  Current: ${deployer.address}`);
    }
  }

  const { config } = state;
  const s = state.steps; // live reference — updated in-place by step()

  console.log("\n── Deployment ──────────────────────────────────────────────────────────");

  // 1. TarpsPriceOracle
  await step(state, networkName, "deployOracle", async () => {
    const F = await ethers.getContractFactory("TarpsPriceOracle");
    const c = await F.deploy();
    await c.waitForDeployment();
    return { address: await c.getAddress(), txHash: c.deploymentTransaction().hash };
  });

  // 2. TarpsTreasury (upgradeable)
  await step(state, networkName, "deployTreasury", async () => {
    const F = await ethers.getContractFactory("TarpsTreasury");
    const impl = await F.deploy();
    await impl.waitForDeployment();
    const implAddress = await impl.getAddress();

    const initData = F.interface.encodeFunctionData("initialize", [
      config.usdc,
      config.platformTreasury,
      config.tarpsToken,
    ]);
    const ProxyF = await ethers.getContractFactory("TarpsBettingProxy");
    const proxy = await ProxyF.deploy(implAddress, initData);
    await proxy.waitForDeployment();
    return { address: await proxy.getAddress(), implAddress, txHash: proxy.deploymentTransaction().hash };
  });

  // 3. TarpsBetting implementation (logic contract, not callable directly)
  await step(state, networkName, "deployBettingImpl", async () => {
    const F = await ethers.getContractFactory("TarpsBetting");
    const c = await F.deploy();
    await c.waitForDeployment();
    return { address: await c.getAddress(), txHash: c.deploymentTransaction().hash };
  });

  // 4. TarpsBettingFactory (deploys proxy atomically — prevents front-running on initialize)
  await step(state, networkName, "deployBettingFactory", async () => {
    const F = await ethers.getContractFactory("TarpsBettingFactory");
    const c = await F.deploy();
    await c.waitForDeployment();
    return { address: await c.getAddress(), txHash: c.deploymentTransaction().hash };
  });

  // 5. Whitelist the implementation in BettingFactory
  await step(state, networkName, "approveBettingImpl", async () => {
    const bettingFactory = await ethers.getContractAt("TarpsBettingFactory", s.deployBettingFactory.address);
    const tx = await bettingFactory.approveImplementation(s.deployBettingImpl.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // 6. Deploy TarpsBetting proxy via BettingFactory
  await step(state, networkName, "deployBettingProxy", async () => {
    const bettingFactory = await ethers.getContractAt("TarpsBettingFactory", s.deployBettingFactory.address);
    const tx = await bettingFactory.deployBetting(
      s.deployBettingImpl.address,
      config.usdc,
      s.deployTreasury.address,
      s.deployOracle.address,
      deployer.address   // receives all admin/upgrader roles
    );
    const receipt = await tx.wait();

    // Parse proxy address from BettingDeployed event
    const iface = (await ethers.getContractFactory("TarpsBettingFactory")).interface;
    const parsed = receipt.logs
      .map(l => { try { return iface.parseLog(l); } catch { return null; } })
      .find(e => e?.name === "BettingDeployed");
    if (!parsed) throw new Error("BettingDeployed event not found in receipt");

    return { address: parsed.args.proxy, txHash: tx.hash };
  });

  // 7. TarpsLauncher (not upgradeable — no state, redeploy if logic changes)
  await step(state, networkName, "deployLauncher", async () => {
    const F = await ethers.getContractFactory("TarpsLauncher");
    const c = await F.deploy();
    await c.waitForDeployment();
    return { address: await c.getAddress(), txHash: c.deploymentTransaction().hash };
  });

  // 8. TarpsTokenFactory (upgradeable)
  await step(state, networkName, "deployTokenFactory", async () => {
    const F = await ethers.getContractFactory("TarpsTokenFactory");
    const impl = await F.deploy();
    await impl.waitForDeployment();
    const implAddress = await impl.getAddress();

    const initData = F.interface.encodeFunctionData("initialize", [
      s.deployTreasury.address,
      s.deployOracle.address,
      config.usdc,
      config.uniswapV3Factory,
      config.uniswapV3PositionManager,
      config.uniswapV3SwapRouter,
      deployer.address,             // projectAdmin — receives 0.1% of each token supply
      s.deployLauncher.address,
    ]);
    const ProxyF = await ethers.getContractFactory("TarpsBettingProxy");
    const proxy = await ProxyF.deploy(implAddress, initData);
    await proxy.waitForDeployment();
    return { address: await proxy.getAddress(), implAddress, txHash: proxy.deploymentTransaction().hash };
  });

  // 9. Point Launcher at TokenFactory (so factory can call deployToken/deployPerpEngine)
  await step(state, networkName, "setLauncherFactory", async () => {
    const launcher = await ethers.getContractAt("TarpsLauncher", s.deployLauncher.address);
    const tx = await launcher.setFactory(s.deployTokenFactory.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // 10. TarpsRegistry (upgradeable — keeper calls launchDailyToken every 24h)
  await step(state, networkName, "deployRegistry", async () => {
    const F = await ethers.getContractFactory("TarpsRegistry");
    const impl = await F.deploy();
    await impl.waitForDeployment();
    const implAddress = await impl.getAddress();

    const initData = F.interface.encodeFunctionData("initialize", [
      s.deployTreasury.address,
      s.deployTokenFactory.address,
      s.deployBettingProxy.address,
    ]);
    const ProxyF = await ethers.getContractFactory("TarpsBettingProxy");
    const proxy = await ProxyF.deploy(implAddress, initData);
    await proxy.waitForDeployment();
    return { address: await proxy.getAddress(), implAddress, txHash: proxy.deploymentTransaction().hash };
  });

  console.log("\n── Role wiring ─────────────────────────────────────────────────────────");

  const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
  const ADMIN_ROLE    = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));

  // Registry must call TokenFactory.createToken() → needs REGISTRY_ROLE in factory
  await step(state, networkName, "grantRegistryRoleInFactory", async () => {
    const factory = await ethers.getContractAt("TarpsTokenFactory", s.deployTokenFactory.address);
    const tx = await factory.grantRole(REGISTRY_ROLE, s.deployRegistry.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // TokenFactory calls treasury.grantDistributorRole() for new tokens — needs ADMIN_ROLE in treasury
  await step(state, networkName, "grantTreasuryAdminToFactory", async () => {
    const treasury = await ethers.getContractAt("TarpsTreasury", s.deployTreasury.address);
    const tx = await treasury.grantRole(ADMIN_ROLE, s.deployTokenFactory.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // BettingProxy calls treasury.payKeeperBounty() — needs DISTRIBUTOR_ROLE
  await step(state, networkName, "grantDistributorToBettingProxy", async () => {
    const treasury = await ethers.getContractAt("TarpsTreasury", s.deployTreasury.address);
    const tx = await treasury.grantDistributorRole(s.deployBettingProxy.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // TokenFactory calls treasury.withdrawUSDC() for seed liquidity — needs DISTRIBUTOR_ROLE
  await step(state, networkName, "grantDistributorToFactory", async () => {
    const treasury = await ethers.getContractAt("TarpsTreasury", s.deployTreasury.address);
    const tx = await treasury.grantDistributorRole(s.deployTokenFactory.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // TokenFactory calls bettingProxy.registerToken() for each new token — needs ADMIN_ROLE in betting
  await step(state, networkName, "grantBettingAdminToFactory", async () => {
    const betting = await ethers.getContractAt("TarpsBetting", s.deployBettingProxy.address);
    const tx = await betting.grantRole(ADMIN_ROLE, s.deployTokenFactory.address);
    await tx.wait();
    return { txHash: tx.hash };
  });

  // ── All done ────────────────────────────────────────────────────────────
  state.completedAt = new Date().toISOString();
  saveState(state, networkName);

  console.log("\n═══════════════════════════════════════════════════════════════════════");
  console.log("  Deployment complete");
  console.log("═══════════════════════════════════════════════════════════════════════");
  console.log(`  TarpsPriceOracle          ${s.deployOracle.address}`);
  console.log(`  TarpsTreasury (proxy)     ${s.deployTreasury.address}`);
  console.log(`  TarpsTreasury (impl)      ${s.deployTreasury.implAddress}`);
  console.log(`  TarpsBetting (impl)       ${s.deployBettingImpl.address}`);
  console.log(`  TarpsBettingFactory       ${s.deployBettingFactory.address}`);
  console.log(`  TarpsBetting (proxy)      ${s.deployBettingProxy.address}`);
  console.log(`  TarpsLauncher             ${s.deployLauncher.address}`);
  console.log(`  TarpsTokenFactory (proxy) ${s.deployTokenFactory.address}`);
  console.log(`  TarpsTokenFactory (impl)  ${s.deployTokenFactory.implAddress}`);
  console.log(`  TarpsRegistry (proxy)     ${s.deployRegistry.address}`);
  console.log(`  TarpsRegistry (impl)      ${s.deployRegistry.implAddress}`);
  console.log(`\n  State: deployments/state-${networkName}.json`);
  console.log("\n  Next steps:");
  console.log("  1. Call TarpsTreasury.depositSeedFund(amount) to bootstrap the seed fund before first launch");
  console.log("  2. Set up a keeper to call TarpsRegistry.launchDailyToken() every 24h");
  console.log("     - Deployer has KEEPER_ROLE by default; grant it to your keeper bot address via TarpsRegistry.grantRole()");
  console.log("  3. Run: npx hardhat run scripts/verify.js --network", networkName);
  if (config.tarpsToken === ethers.ZeroAddress) {
    console.log("  4. Deploy $TARPS token and call TarpsTreasury.setTarpsToken(address)");
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nDeployment failed:", err.message);
    process.exit(1);
  });
