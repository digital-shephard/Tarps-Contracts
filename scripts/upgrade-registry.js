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

  const REGISTRY_PROXY = state.steps.deployRegistry.address;
  console.log(`Registry proxy: ${REGISTRY_PROXY}`);
  console.log(`Old impl:       ${state.steps.deployRegistry.implAddress}`);

  // Deploy new implementation
  console.log("\n→ Deploying new TarpsRegistry implementation...");
  const R = await ethers.getContractFactory("TarpsRegistry");
  const newImpl = await R.deploy();
  await newImpl.waitForDeployment();
  const newImplAddress = await newImpl.getAddress();
  console.log(`  New impl: ${newImplAddress}`);
  console.log(`  tx: ${newImpl.deploymentTransaction().hash}`);

  // Upgrade proxy to new impl
  console.log("\n→ Upgrading proxy...");
  const proxy = await ethers.getContractAt("TarpsRegistry", REGISTRY_PROXY);
  const upgradeTx = await proxy.upgradeToAndCall(newImplAddress, "0x");
  await upgradeTx.wait();
  console.log(`  tx: ${upgradeTx.hash}`);

  // Update state
  state.steps.deployRegistry.implAddress = newImplAddress;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  console.log("\n  Registry upgraded successfully.");

  // Verify
  console.log("\n→ Verifying new implementation on Basescan...");
  try {
    await hre.run("verify:verify", { address: newImplAddress, constructorArguments: [] });
    console.log("  ✓ verified");
  } catch (e) {
    if (e.message.toLowerCase().includes("already verified")) console.log("  ✓ already verified");
    else console.error(`  ✗ ${e.message}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nFailed:", err.message);
    process.exit(1);
  });
