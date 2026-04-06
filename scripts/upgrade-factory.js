const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);

  if (!fs.existsSync(statePath)) {
    throw new Error(`No deployment state found at ${statePath}`);
  }

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  console.log(`\nNetwork:  ${networkName}`);
  console.log(`Deployer: ${deployer.address}`);

  const FACTORY_PROXY = state.steps.deployTokenFactory.address;
  console.log(`Factory proxy: ${FACTORY_PROXY}`);
  console.log(`Old impl:      ${state.steps.deployTokenFactory.implAddress}`);

  // Deploy new implementation
  console.log("\n→ Deploying new TarpsTokenFactory implementation...");
  const F = await ethers.getContractFactory("TarpsTokenFactory");
  const newImpl = await F.deploy();
  await newImpl.waitForDeployment();
  const newImplAddress = await newImpl.getAddress();
  console.log(`  New impl: ${newImplAddress}`);
  console.log(`  tx: ${newImpl.deploymentTransaction().hash}`);

  // Upgrade proxy to new impl (UUPS: call upgradeToAndCall on the proxy)
  console.log("\n→ Upgrading proxy...");
  const proxy = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const upgradeTx = await proxy.upgradeToAndCall(newImplAddress, "0x");
  await upgradeTx.wait();
  console.log(`  tx: ${upgradeTx.hash}`);

  // Update state
  state.steps.deployTokenFactory.implAddress = newImplAddress;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  console.log("\n  Factory upgraded. Re-run seed-and-launch.js to launch the token.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nFailed:", err.message);
    process.exit(1);
  });
