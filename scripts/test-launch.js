const hre = require("hardhat");

async function main() {
  console.log("Testing daily token launch...");
  
  // Update with your deployed registry address
  const REGISTRY_ADDRESS = process.env.REGISTRY_ADDRESS || "YOUR_REGISTRY_ADDRESS";
  
  const [deployer] = await ethers.getSigners();
  console.log("Using account:", deployer.address);
  
  // Get registry contract
  const TarpsRegistry = await ethers.getContractFactory("TarpsRegistry");
  const registry = TarpsRegistry.attach(REGISTRY_ADDRESS);
  
  console.log("\nLaunching daily token...");
  const tx = await registry.launchDailyToken();
  const receipt = await tx.wait();
  
  // Parse the TokenLaunched event
  const event = receipt.logs.find(log => {
    try {
      const parsed = registry.interface.parseLog(log);
      return parsed.name === "TokenLaunched";
    } catch {
      return false;
    }
  });
  
  if (event) {
    const parsed = registry.interface.parseLog(event);
    console.log("\n=== Token Launched Successfully! ===");
    console.log("Token Address:", parsed.args.token);
    console.log("Perp Engine:", parsed.args.perpEngine);
    console.log("Betting Engine:", parsed.args.bettingEngine);
    console.log("Timestamp:", parsed.args.timestamp.toString());
  }
  
  // Get token info
  const tokenCount = await registry.getTokenCount();
  console.log("\nTotal tokens launched:", tokenCount.toString());
  
  const activeTokens = await registry.getActiveTokens();
  console.log("Active tokens:", activeTokens.length);
  
  console.log("\nTest complete! ✅");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });







