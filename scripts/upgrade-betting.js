const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const BETTING_PROXY = "0xb03528AC018021725cDF4082182dca7D8988D44b";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);

  console.log("\n→ Deploying new TarpsBetting implementation...");
  const Betting = await ethers.getContractFactory("TarpsBetting");
  const newImpl = await Betting.deploy();
  await newImpl.waitForDeployment();
  const newImplAddr = await newImpl.getAddress();
  console.log(`  Impl: ${newImplAddr}`);
  console.log(`  tx:   ${newImpl.deploymentTransaction().hash}`);

  console.log("\n→ Upgrading proxy...");
  const betting = await ethers.getContractAt("TarpsBetting", BETTING_PROXY);
  const tx = await betting.upgradeToAndCall(newImplAddr, "0x");
  await tx.wait();
  console.log(`  tx: ${tx.hash}`);

  const statePath = path.join(__dirname, "..", "deployments", "state-base.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.steps.upgradeBetting = {
    status: "completed",
    implAddress: newImplAddr,
    completedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  console.log(`\n  ✓ Done. New impl: ${newImplAddr}`);
  console.log(`  Verify: npx hardhat verify --network base ${newImplAddr}`);
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error("\nFailed:", err.message); process.exit(1); });
