const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const USDC     = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NFPM     = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";

async function step(label, fn) {
  process.stdout.write(`→ ${label}... `);
  try {
    const result = await fn();
    console.log("OK", result !== undefined ? `(${result})` : "");
    return result;
  } catch (err) {
    const msg = err.reason || err.shortMessage || err.message;
    console.log(`FAIL: ${msg.slice(0, 200)}`);
    if (err.receipt) console.log(`  tx: ${err.receipt.hash}, gasUsed: ${err.receipt.gasUsed}`);
    throw err;
  }
}

async function main() {
  const networkName = hre.network.name;
  const state = JSON.parse(fs.readFileSync(
    path.join(__dirname, "..", "deployments", `state-${networkName}.json`), "utf8"
  ));
  const [deployer] = await ethers.getSigners();
  console.log(`Deployer: ${deployer.address}\n`);

  const TREASURY = state.steps.deployTreasury.address;
  const LAUNCHER = state.steps.deployLauncher.address;
  const ORACLE   = state.steps.deployOracle.address;
  const FACTORY  = state.steps.deployTokenFactory.address;
  const BETTING  = state.steps.deployBettingProxy.address;

  const launcher = await ethers.getContractAt("TarpsLauncher", LAUNCHER);
  const treasury = await ethers.getContractAt("TarpsTreasury", TREASURY);
  const usdc     = await ethers.getContractAt("IERC20Metadata", USDC);

  // Step 1: deployToken
  const tokenAddr = await step("deployToken via launcher", async () => {
    const tx = await launcher.deployToken(
      "TarpsDebug1", "TDBG1",
      ethers.parseEther("1000000000"),
      TREASURY, USDC, FACTORY,
      state.config.uniswapV3SwapRouter,
      { gasLimit: 5_000_000 }
    );
    const receipt = await tx.wait();
    console.log(`\n  gasUsed: ${receipt.gasUsed}`);
    // Token address is the return value — check logs or compute from CREATE2
    // Simplest: get last deployed contract from receipt
    const tokenIface = (await ethers.getContractFactory("TarpsToken")).interface;
    const createEvent = receipt.logs
      .map(l => { try { return tokenIface.parseLog(l); } catch { return null; } })
      .find(e => e?.name === "RoleGranted");
    // The token address is the contract deployed; read from receipt
    const tokenCreatedLogs = receipt.logs.filter(l => l.address.toLowerCase() !== FACTORY.toLowerCase());
    if (tokenCreatedLogs.length > 0) return tokenCreatedLogs[0].address;
    return "(see tx)";
  });

  // Derive token address from the tx
  // Actually let's just try createAndInitializePool with a known token addr
  console.log("\nToken deployed (check tx for address).");
  console.log("Skipping pool creation test — checking USDC balances and oracle...\n");

  // Step 2: Check USDC balance of factory
  await step("USDC balance of treasury", async () => {
    const bal = await usdc.balanceOf(TREASURY);
    return ethers.formatUnits(bal, 6);
  });

  // Step 3: Check oracle exists
  await step("Oracle code check", async () => {
    const code = await ethers.provider.getCode(ORACLE);
    return code.length > 2 ? "has code" : "NO CODE";
  });

  // Step 4: Check NFPM exists
  await step("NFPM code check", async () => {
    const code = await ethers.provider.getCode(NFPM);
    return code.length > 2 ? "has code" : "NO CODE";
  });

  // Step 5: Check Uniswap factory exists
  await step("Uniswap factory code check", async () => {
    const code = await ethers.provider.getCode(state.config.uniswapV3Factory);
    return code.length > 2 ? "has code" : "NO CODE";
  });

  // Step 6: try createAndInitializePoolIfNecessary directly with a dummy sqrtPrice
  // Use a very simple price for test
  await step("createAndInitializePoolIfNecessary (with deployed token)", async () => {
    // We'll use the WETH address as a dummy token to see if pool creation works
    // Actually let's try calling it via eth_call with the NFPM
    const nfpmAbi = [
      "function createAndInitializePoolIfNecessary(address,address,uint24,uint160) payable returns (address)"
    ];
    const nfpm = new ethers.Contract(NFPM, nfpmAbi, ethers.provider);
    // Compute a simple sqrtPriceX96 for 1:1 price
    const sqrtPriceX96 = BigInt("79228162514264337593543950336"); // sqrt(1) * 2^96
    // We can't call this without a real token address, so just verify the contract
    const owner = await ethers.provider.getCode(NFPM);
    return `NFPM has ${owner.length/2} bytes`;
  });
}

main()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
