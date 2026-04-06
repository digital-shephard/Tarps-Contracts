const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName}`);
  console.log(`Deployer: ${deployer.address}`);

  const FACTORY_PROXY  = state.steps.deployTokenFactory.address;
  const OLD_LAUNCHER   = state.steps.deployLauncher.address;

  console.log(`Factory proxy: ${FACTORY_PROXY}`);
  console.log(`Old launcher:  ${OLD_LAUNCHER}`);

  // 1. Upgrade factory impl (adds setLauncher + keeps setPoolAddress-after-liquidity fix)
  console.log("\n→ Deploying new TarpsTokenFactory implementation...");
  const FactoryF = await ethers.getContractFactory("TarpsTokenFactory");
  const newFactoryImpl = await FactoryF.deploy();
  await newFactoryImpl.waitForDeployment();
  const newFactoryImplAddr = await newFactoryImpl.getAddress();
  console.log(`  New factory impl: ${newFactoryImplAddr}`);
  console.log(`  tx: ${newFactoryImpl.deploymentTransaction().hash}`);

  console.log("\n→ Upgrading factory proxy...");
  const factoryProxy = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const upgradeTx = await factoryProxy.upgradeToAndCall(newFactoryImplAddr, "0x");
  await upgradeTx.wait();
  console.log(`  tx: ${upgradeTx.hash}`);

  // 2. Deploy new TarpsLauncher (embeds new TarpsPerpEngine bytecode with TWAP try/catch)
  console.log("\n→ Deploying new TarpsLauncher...");
  const LauncherF = await ethers.getContractFactory("TarpsLauncher");
  const newLauncher = await LauncherF.deploy();
  await newLauncher.waitForDeployment();
  const newLauncherAddr = await newLauncher.getAddress();
  console.log(`  New launcher: ${newLauncherAddr}`);
  console.log(`  tx: ${newLauncher.deploymentTransaction().hash}`);

  // 3. Point new launcher at the factory
  console.log("\n→ Setting factory on new launcher...");
  const setFactoryTx = await newLauncher.setFactory(FACTORY_PROXY);
  await setFactoryTx.wait();
  console.log(`  tx: ${setFactoryTx.hash}`);

  // 4. Point factory at new launcher
  console.log("\n→ Setting launcher on factory...");
  const setLauncherTx = await factoryProxy.setLauncher(newLauncherAddr);
  await setLauncherTx.wait();
  console.log(`  tx: ${setLauncherTx.hash}`);

  // Update state
  state.steps.deployTokenFactory.implAddress = newFactoryImplAddr;
  state.steps.deployLauncher.address = newLauncherAddr;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  console.log("\n  Done. Re-run seed-and-launch.js to launch the token.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error("\nFailed:", err.message); process.exit(1); });
