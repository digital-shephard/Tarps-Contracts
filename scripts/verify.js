const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function verify(address, contract, constructorArguments) {
  try {
    await hre.run("verify:verify", { address, contract, constructorArguments });
    console.log("  ✓ verified");
  } catch (e) {
    if (e.message.toLowerCase().includes("already verified")) {
      console.log("  ✓ already verified");
    } else {
      console.error(`  ✗ ${e.message}`);
    }
  }
}

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);

  if (!fs.existsSync(statePath)) {
    throw new Error(`No deployment state for network "${networkName}"\nExpected: ${statePath}`);
  }

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const { config, steps: s, deployer } = state;

  console.log(`\nVerifying contracts on ${networkName}...`);
  console.log(`Deployer: ${deployer}\n`);

  // ── Implementations & standalone contracts (no constructor args) ────────────

  console.log(`TarpsPriceOracle          ${s.deployOracle.address}`);
  await verify(s.deployOracle.address, "contracts/TarpsPriceOracle.sol:TarpsPriceOracle", []);

  console.log(`\nTarpsTreasury (impl)      ${s.deployTreasury.implAddress}`);
  await verify(s.deployTreasury.implAddress, "contracts/TarpsTreasury.sol:TarpsTreasury", []);

  console.log(`\nTarpsBetting (impl)       ${s.deployBettingImpl.address}`);
  await verify(s.deployBettingImpl.address, "contracts/TarpsBetting.sol:TarpsBetting", []);

  console.log(`\nTarpsBettingFactory       ${s.deployBettingFactory.address}`);
  await verify(s.deployBettingFactory.address, "contracts/TarpsBettingFactory.sol:TarpsBettingFactory", []);

  console.log(`\nTarpsLauncher             ${s.deployLauncher.address}`);
  await verify(s.deployLauncher.address, "contracts/TarpsLauncher.sol:TarpsLauncher", []);

  console.log(`\nTarpsTokenFactory (impl)  ${s.deployTokenFactory.implAddress}`);
  await verify(s.deployTokenFactory.implAddress, "contracts/TarpsTokenFactory.sol:TarpsTokenFactory", []);

  console.log(`\nTarpsRegistry (impl)      ${s.deployRegistry.implAddress}`);
  await verify(s.deployRegistry.implAddress, "contracts/TarpsRegistry.sol:TarpsRegistry", []);

  // ── Proxy contracts (TarpsBettingProxy wrapping each UUPS impl) ────────────
  // Must pass (implAddress, initData) — hardhat-etherscan ABI-encodes these as
  // the constructor args appended to the proxy bytecode for on-chain matching.

  const TreasuryF      = await ethers.getContractFactory("TarpsTreasury");
  const TokenFactoryF  = await ethers.getContractFactory("TarpsTokenFactory");
  const RegistryF      = await ethers.getContractFactory("TarpsRegistry");
  const BettingF       = await ethers.getContractFactory("TarpsBetting");

  const treasuryInitData = TreasuryF.interface.encodeFunctionData("initialize", [
    config.usdc,
    config.platformTreasury,
    config.tarpsToken,
  ]);

  const tokenFactoryInitData = TokenFactoryF.interface.encodeFunctionData("initialize", [
    s.deployTreasury.address,
    s.deployOracle.address,
    config.usdc,
    config.uniswapV3Factory,
    config.uniswapV3PositionManager,
    config.uniswapV3SwapRouter,
    deployer,                       // projectAdmin
    s.deployLauncher.address,
  ]);

  const registryInitData = RegistryF.interface.encodeFunctionData("initialize", [
    s.deployTreasury.address,
    s.deployTokenFactory.address,
    s.deployBettingProxy.address,
  ]);

  // TarpsBetting proxy was deployed by TarpsBettingFactory using plain ERC1967Proxy
  const bettingInitData = BettingF.interface.encodeFunctionData("initialize", [
    config.usdc,
    s.deployTreasury.address,
    s.deployOracle.address,
  ]);

  console.log(`\nTarpsTreasury (proxy)     ${s.deployTreasury.address}`);
  await verify(
    s.deployTreasury.address,
    "contracts/TarpsBettingProxy.sol:TarpsBettingProxy",
    [s.deployTreasury.implAddress, treasuryInitData]
  );

  console.log(`\nTarpsTokenFactory (proxy) ${s.deployTokenFactory.address}`);
  await verify(
    s.deployTokenFactory.address,
    "contracts/TarpsBettingProxy.sol:TarpsBettingProxy",
    [s.deployTokenFactory.implAddress, tokenFactoryInitData]
  );

  console.log(`\nTarpsRegistry (proxy)     ${s.deployRegistry.address}`);
  await verify(
    s.deployRegistry.address,
    "contracts/TarpsBettingProxy.sol:TarpsBettingProxy",
    [s.deployRegistry.implAddress, registryInitData]
  );

  // TarpsBetting proxy was deployed as a plain ERC1967Proxy inside TarpsBettingFactory
  console.log(`\nTarpsBetting (proxy)      ${s.deployBettingProxy.address}`);
  await verify(
    s.deployBettingProxy.address,
    "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
    [s.deployBettingImpl.address, bettingInitData]
  );

  console.log("\nVerification complete.");
  console.log("\nNext step: visit each proxy on Basescan and click");
  console.log('"More Options" → "Is this a proxy?" to link the implementation.');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
