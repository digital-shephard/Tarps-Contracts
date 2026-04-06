/**
 * migrate-to-v2.js
 * Full Uniswap V3 → V2 migration:
 *   1. Deploy new TarpsPriceOracle (V2, needs USDC address)
 *   2. Deploy new TarpsLauncher (V2 deployPerpEngine signature)
 *   3. Upgrade TarpsTokenFactory impl + set V2 addresses via setters
 *   4. Upgrade TarpsBetting impl (V2 settlement, removes cardinality check)
 *   5. Call betting.setOracle(newOracle) to point to V2 oracle
 *   6. Update state-base.json
 *
 * Run: npx hardhat run scripts/migrate-to-v2.js --network base
 */
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// Uniswap V2 on Base mainnet
const UNISWAP_V2_FACTORY = "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6";
const UNISWAP_V2_ROUTER  = "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24";

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`---`);

  const USDC          = state.config.usdc;
  const FACTORY_PROXY = state.steps.deployTokenFactory.address;
  const BETTING_PROXY = state.steps.deployBetting?.address
                     || state.steps.deployBettingProxy?.address;

  console.log(`USDC:          ${USDC}`);
  console.log(`FactoryProxy:  ${FACTORY_PROXY}`);
  console.log(`BettingProxy:  ${BETTING_PROXY}`);

  // ──────────────────────────────────────────────────────────────
  // 1. Deploy new TarpsPriceOracle (V2)
  // ──────────────────────────────────────────────────────────────
  console.log("\n[1/5] Deploying TarpsPriceOracle V2...");
  const OracleFactory = await ethers.getContractFactory("TarpsPriceOracle");
  const newOracle = await OracleFactory.deploy(USDC);
  await newOracle.waitForDeployment();
  const newOracleAddr = await newOracle.getAddress();
  console.log(`  TarpsPriceOracle (V2): ${newOracleAddr}`);

  // ──────────────────────────────────────────────────────────────
  // 2. Deploy new TarpsLauncher (V2 deployPerpEngine signature)
  // ──────────────────────────────────────────────────────────────
  console.log("\n[2/5] Deploying TarpsLauncher V2...");
  const LauncherFactory = await ethers.getContractFactory("TarpsLauncher");
  const newLauncher = await LauncherFactory.deploy();
  await newLauncher.waitForDeployment();
  const newLauncherAddr = await newLauncher.getAddress();
  console.log(`  TarpsLauncher (V2): ${newLauncherAddr}`);

  const setFactoryTx = await newLauncher.setFactory(FACTORY_PROXY);
  await setFactoryTx.wait();
  console.log(`  setFactory(${FACTORY_PROXY}) ✓`);

  // ──────────────────────────────────────────────────────────────
  // 3. Upgrade TarpsTokenFactory impl + update V2 addresses
  // ──────────────────────────────────────────────────────────────
  console.log("\n[3/5] Upgrading TarpsTokenFactory to V2...");

  const FactoryImplFactory = await ethers.getContractFactory("TarpsTokenFactory");
  const newFactoryImpl = await FactoryImplFactory.deploy();
  await newFactoryImpl.waitForDeployment();
  const newFactoryImplAddr = await newFactoryImpl.getAddress();
  console.log(`  New impl: ${newFactoryImplAddr}`);

  const factoryProxy = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);

  const upgradeFactoryTx = await factoryProxy.upgradeToAndCall(newFactoryImplAddr, "0x");
  await upgradeFactoryTx.wait();
  console.log(`  Proxy upgraded ✓`);

  // Set V2 addresses (overwrites old V3 factory/positionManager slots)
  const setV2Tx = await factoryProxy.setUniswapV2Addresses(UNISWAP_V2_FACTORY, UNISWAP_V2_ROUTER);
  await setV2Tx.wait();
  console.log(`  setUniswapV2Addresses ✓`);

  const setOracleFactoryTx = await factoryProxy.setPriceOracle(newOracleAddr);
  await setOracleFactoryTx.wait();
  console.log(`  setPriceOracle ✓`);

  const setLauncherTx = await factoryProxy.setLauncher(newLauncherAddr);
  await setLauncherTx.wait();
  console.log(`  setLauncher ✓`);

  // Verify state
  const v2Factory = await factoryProxy.uniswapV2Factory();
  const v2Router  = await factoryProxy.uniswapV2Router();
  const oracle    = await factoryProxy.priceOracle();
  const launcher  = await factoryProxy.launcher();
  console.log(`  uniswapV2Factory: ${v2Factory}`);
  console.log(`  uniswapV2Router:  ${v2Router}`);
  console.log(`  priceOracle:      ${oracle}`);
  console.log(`  launcher:         ${launcher}`);

  // ──────────────────────────────────────────────────────────────
  // 4. Upgrade TarpsBetting impl (V2 settlement)
  // ──────────────────────────────────────────────────────────────
  console.log("\n[4/5] Upgrading TarpsBetting to V2...");
  const BettingImplFactory = await ethers.getContractFactory("TarpsBetting");
  const newBettingImpl = await BettingImplFactory.deploy();
  await newBettingImpl.waitForDeployment();
  const newBettingImplAddr = await newBettingImpl.getAddress();
  console.log(`  New impl: ${newBettingImplAddr}`);

  const bettingProxy = await ethers.getContractAt("TarpsBetting", BETTING_PROXY);
  const upgradeBettingTx = await bettingProxy.upgradeToAndCall(newBettingImplAddr, "0x");
  await upgradeBettingTx.wait();
  console.log(`  Proxy upgraded ✓`);

  // ──────────────────────────────────────────────────────────────
  // 5. Update oracle in betting contract
  // ──────────────────────────────────────────────────────────────
  console.log("\n[5/5] Updating oracle in TarpsBetting...");
  const setOracleBettingTx = await bettingProxy.setOracle(newOracleAddr);
  await setOracleBettingTx.wait();
  console.log(`  setOracle(${newOracleAddr}) ✓`);

  // ──────────────────────────────────────────────────────────────
  // Update state file
  // ──────────────────────────────────────────────────────────────
  state.steps.deployPriceOracle = {
    address: newOracleAddr,
    tx: newOracle.deploymentTransaction()?.hash,
  };
  state.steps.deployLauncher = {
    address: newLauncherAddr,
    tx: newLauncher.deploymentTransaction()?.hash,
  };
  state.steps.deployTokenFactory = {
    ...state.steps.deployTokenFactory,
    impl: newFactoryImplAddr,
  };
  if (!state.steps.deployBetting) state.steps.deployBetting = {};
  state.steps.deployBetting = {
    ...state.steps.deployBetting,
    address: BETTING_PROXY,
    impl: newBettingImplAddr,
  };
  state.config.uniswapV2Factory = UNISWAP_V2_FACTORY;
  state.config.uniswapV2Router  = UNISWAP_V2_ROUTER;

  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(`\nstate-${networkName}.json updated ✓`);

  console.log("\n═══════════════════════════════════════════════════");
  console.log("  V2 Migration Complete");
  console.log("═══════════════════════════════════════════════════");
  console.log(`  TarpsPriceOracle (V2):    ${newOracleAddr}`);
  console.log(`  TarpsLauncher (V2):       ${newLauncherAddr}`);
  console.log(`  TarpsTokenFactory impl:   ${newFactoryImplAddr}`);
  console.log(`  TarpsBetting impl:        ${newBettingImplAddr}`);
  console.log("\n  Next: Run seed-and-launch.js to launch first V2 token");
  console.log("        Verify contracts on Basescan");
}

main().catch(e => { console.error("Migration failed:", e.message); process.exit(1); });
