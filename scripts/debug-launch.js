const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const REGISTRY = "0x0024763019f1F36a8C85BFb8582e8e0186d621A0";
const FACTORY  = "0xA09412bE924DB30f3b7f782215eE47eC15db4bcB";
const DEPLOYER = "0xe054b6905b5Adb2E39B0405Cec9f08b1cAF4f9A6";

async function main() {
  // Fork Base at latest block
  await hre.network.provider.request({
    method: "hardhat_reset",
    params: [{ forking: { jsonRpcUrl: process.env.BASE_RPC_URL || "https://mainnet.base.org" } }],
  });

  await hre.network.provider.request({ method: "hardhat_impersonateAccount", params: [DEPLOYER] });
  const signer = await ethers.getSigner(DEPLOYER);

  const registry = await ethers.getContractAt("TarpsRegistry", REGISTRY, signer);
  const factory  = await ethers.getContractAt("TarpsTokenFactory", FACTORY, signer);

  console.log("Simulating launchDailyToken...");

  try {
    await registry.launchDailyToken.staticCall({ gasLimit: 10_000_000 });
    console.log("Static call succeeded");
  } catch (err) {
    console.log("Static call revert:", err.reason || err.shortMessage || err.message);
    if (err.data) console.log("Error data:", err.data);
  }

  // Now send the actual tx with high gas to capture revert reason
  try {
    const tx = await registry.launchDailyToken({ gasLimit: 10_000_000 });
    const receipt = await tx.wait();
    console.log("Tx succeeded! Gas used:", receipt.gasUsed.toString());
    const events = receipt.logs.map(l => {
      try { return registry.interface.parseLog(l); } catch { return null; }
    }).filter(Boolean);
    console.log("Events:", events.map(e => e.name));
  } catch (err) {
    console.log("Tx revert:", err.reason || err.shortMessage || err.message);
    // Try calling through factory directly with dummy config to isolate
    const config = {
      name: "TarpsToken1",
      symbol: "TARPS1",
      initialSupply: ethers.parseEther("1000000000"),
    };
    const BETTING = "0xb03528AC018021725cDF4082182dca7D8988D44b";
    console.log("\nTrying factory.createToken directly (needs REGISTRY_ROLE workaround)...");
    // Grant registry role to deployer for testing
    const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
    const grantTx = await factory.grantRole(REGISTRY_ROLE, DEPLOYER);
    await grantTx.wait();
    console.log("Granted REGISTRY_ROLE to deployer");

    try {
      await factory.createToken.staticCall(config, BETTING, { gasLimit: 10_000_000 });
      console.log("factory.createToken static call succeeded!");
    } catch (e2) {
      console.log("factory.createToken revert:", e2.reason || e2.shortMessage || e2.message);
      if (e2.data) console.log("Error data:", e2.data);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error(err); process.exit(1); });
