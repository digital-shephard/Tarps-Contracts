const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
  const networkName = hre.network.name;
  const state = JSON.parse(fs.readFileSync(
    path.join(__dirname, "..", "deployments", `state-${networkName}.json`), "utf8"
  ));
  const [deployer] = await ethers.getSigners();
  console.log(`Deployer: ${deployer.address}`);

  const FACTORY = state.steps.deployTokenFactory.address;
  const BETTING = state.steps.deployBettingProxy.address;

  const factory = await ethers.getContractAt("TarpsTokenFactory", FACTORY);

  // Grant REGISTRY_ROLE to deployer so we can call createToken directly
  const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
  console.log("\n→ Granting REGISTRY_ROLE to deployer...");
  const grantTx = await factory.grantRole(REGISTRY_ROLE, deployer.address, { gasLimit: 200_000 });
  await grantTx.wait();
  console.log(`  tx: ${grantTx.hash}`);

  const config = {
    name: "TarpsToken1",
    symbol: "TARPS1",
    initialSupply: ethers.parseEther("1000000000"),
  };

  console.log("\n→ Calling factory.createToken directly...");
  try {
    const tx = await factory.createToken(config, BETTING, { gasLimit: 10_000_000 });
    console.log(`  Sent tx: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`  Status: ${receipt.status === 1 ? "SUCCESS" : "REVERTED"}`);
    console.log(`  Gas used: ${receipt.gasUsed.toString()}`);
    const event = receipt.logs
      .map(l => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find(e => e?.name === "TokenCreated");
    if (event) console.log("  TokenCreated:", event.args.token, event.args.perpEngine);
  } catch (err) {
    console.log(`  FAILED: ${err.message.slice(0, 400)}`);
    if (err.receipt) {
      console.log(`  Tx hash: ${err.receipt.hash}`);
      console.log(`  Gas used: ${err.receipt.gasUsed}`);
    }
  }

  // Revoke REGISTRY_ROLE from deployer
  console.log("\n→ Revoking REGISTRY_ROLE from deployer...");
  const revokeTx = await factory.revokeRole(REGISTRY_ROLE, deployer.address, { gasLimit: 200_000 });
  await revokeTx.wait();
  console.log(`  tx: ${revokeTx.hash}`);
}

main()
  .then(() => process.exit(0))
  .catch(err => { console.error(err.message); process.exit(1); });
