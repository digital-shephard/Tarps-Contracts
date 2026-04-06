const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// Current deployed addresses
const BETTING_PROXY = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const OLD_ORACLE    = "0xF3130be64fc21C5Ef13974af858451b4baE30406";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  // ── Step 1: Deploy new TarpsPriceOracle ──────────────────────────────────
  console.log("\n→ Deploying new TarpsPriceOracle (with decimal-normalized tick)...");
  const Oracle = await ethers.getContractFactory("TarpsPriceOracle");
  const newOracle = await Oracle.deploy();
  await newOracle.waitForDeployment();
  const newOracleAddr = await newOracle.getAddress();
  console.log(`  Oracle:   ${newOracleAddr}`);
  console.log(`  tx: ${newOracle.deploymentTransaction().hash}`);

  // ── Step 2: Deploy new TarpsBetting implementation ────────────────────────
  console.log("\n→ Deploying new TarpsBetting implementation (setOracle + fixed _getHistoricalTWAP)...");
  const Betting = await ethers.getContractFactory("TarpsBetting");
  const newImpl = await Betting.deploy();
  await newImpl.waitForDeployment();
  const newImplAddr = await newImpl.getAddress();
  console.log(`  Impl:     ${newImplAddr}`);
  console.log(`  tx: ${newImpl.deploymentTransaction().hash}`);

  // ── Step 3: Upgrade betting proxy ────────────────────────────────────────
  console.log("\n→ Upgrading TarpsBetting proxy...");
  const betting = await ethers.getContractAt("TarpsBetting", BETTING_PROXY);
  const upgradeTx = await betting.upgradeToAndCall(newImplAddr, "0x");
  await upgradeTx.wait();
  console.log(`  tx: ${upgradeTx.hash}`);

  // ── Step 4: Point betting to new oracle ───────────────────────────────────
  console.log("\n→ Calling setOracle on betting proxy...");
  const setOracleTx = await betting.setOracle(newOracleAddr);
  await setOracleTx.wait();
  console.log(`  tx: ${setOracleTx.hash}`);

  // ── Step 5: Smoke-test oracle with TarpsToken2's pool ────────────────────
  const TOKEN2_ABI = ["function uniswapV3Pool() external view returns (address)"];
  const token2 = new ethers.Contract(
    "0x23C76cDB5b9bE54ebC7044C9944E84Dd60803855",
    TOKEN2_ABI,
    deployer
  );
  const pool = await token2.uniswapV3Pool();

  const ORACLE_ABI = [
    "function getCurrentPrice(address pool) external view returns (uint256)",
    "function getTWAP(address pool) external view returns (uint256)",
  ];
  const oracle = new ethers.Contract(newOracleAddr, ORACLE_ABI, deployer);

  try {
    const spotPrice = await oracle.getCurrentPrice(pool);
    console.log(`\n  Smoke test — getCurrentPrice: ${ethers.formatUnits(spotPrice, 18)} (WAD)`);
  } catch (e) {
    console.error(`  ✗ getCurrentPrice failed: ${e.message}`);
  }

  try {
    const twapPrice = await oracle.getTWAP(pool);
    console.log(`  Smoke test — getTWAP:        ${ethers.formatUnits(twapPrice, 18)} (WAD)`);
  } catch (e) {
    console.error(`  ✗ getTWAP failed: ${e.message}`);
    console.error(`    (Pool may need ${300}s of TWAP history — wait and retry.)`);
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log("\n═══════════════════════════════════════════════════════════");
  console.log("  Upgrade complete");
  console.log("═══════════════════════════════════════════════════════════");
  console.log(`  Old oracle:   ${OLD_ORACLE}`);
  console.log(`  New oracle:   ${newOracleAddr}`);
  console.log(`  Betting impl: ${newImplAddr}`);
  console.log("\n  Next: npx hardhat run scripts/test-bet.js --network base");
  console.log("  Remember to verify:");
  console.log(`  npx hardhat verify --network base ${newOracleAddr}`);
  console.log(`  npx hardhat verify --network base ${newImplAddr}`);

  // Persist new oracle address for future scripts
  const statePath = path.join(__dirname, "..", "deployments", "state-base.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.steps.deployOracle.implAddress = OLD_ORACLE; // old was non-proxy
  state.steps.deployOracle.address = newOracleAddr;
  state.steps.upgradeBetting = {
    status: "completed",
    implAddress: newImplAddr,
    completedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log("\n  state-base.json updated.");
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
