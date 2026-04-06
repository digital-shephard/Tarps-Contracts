const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();
const { verifyLaunchedContracts } = require("./lib/launched-verification");

const FUNNY_TOKEN = {
  name: "Sir Dumps-A-Lot",
  symbol: "DUMP",
  initialSupply: ethers.parseEther("1000000000"),
};

const BUY_AMOUNT_USDC = 10_000n; // 0.01 USDC

const TOKEN_ABI = [
  "function uniswapV2Pair() external view returns (address)",
  "function balanceOf(address) external view returns (uint256)",
  "function approve(address,uint256) external returns (bool)",
  "function collectedTaxes() external view returns (uint256)",
  "function buyCount() external view returns (uint256)",
  "function sellCount() external view returns (uint256)",
  "function isTaxExempt(address) external view returns (bool)",
];

const USDC_ABI = [
  "function approve(address,uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];

const V2_ROUTER_ABI = [
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint amountIn,uint amountOutMin,address[] calldata path,address to,uint deadline) external",
];

function fmt6(value) {
  return ethers.formatUnits(value, 6);
}

function fmt18(value) {
  return ethers.formatUnits(value, 18);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const [deployer] = await ethers.getSigners();

  const FACTORY_PROXY = state.steps.deployTokenFactory.address;
  const REGISTRY_PROXY = state.steps.deployRegistry.address;
  const TREASURY_ADDR = state.steps.deployTreasury.address;
  const USDC = state.config.usdc;
  const V2_ROUTER = state.config.uniswapV2Router;

  const factoryProxy = await ethers.getContractAt("TarpsTokenFactory", FACTORY_PROXY);
  const registryProxy = await ethers.getContractAt("TarpsRegistry", REGISTRY_PROXY);
  const usdc = new ethers.Contract(USDC, USDC_ABI, deployer);
  const originalLaunchInterval = await registryProxy.launchInterval();
  const liveProvider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL || "https://mainnet.base.org");
  const liveWallet = new ethers.Wallet(process.env.PRIVATE_KEY, liveProvider);
  const originalLaunchPaused = await factoryProxy.launchPaused();

  let launchIntervalChanged = false;
  let launchPauseChanged = false;

  console.log(`Network:        ${networkName}`);
  console.log(`Deployer:       ${deployer.address}`);
  console.log(`Factory proxy:  ${FACTORY_PROXY}`);
  console.log(`Registry proxy: ${REGISTRY_PROXY}`);
  console.log(`Token:          ${FUNNY_TOKEN.name} (${FUNNY_TOKEN.symbol})`);

  try {
    console.log("\n[1/5] Deploying fresh launcher with latest TarpsToken bytecode...");
    const LauncherF = await ethers.getContractFactory("TarpsLauncher");
    const newLauncher = await LauncherF.deploy();
    await newLauncher.waitForDeployment();
    const newLauncherAddr = await newLauncher.getAddress();
    console.log(`  launcher: ${newLauncherAddr}`);
    console.log(`  tx: ${newLauncher.deploymentTransaction().hash}`);

    const launcher = await ethers.getContractAt("TarpsLauncher", newLauncherAddr);
    const setFactoryTx = await launcher.setFactory(FACTORY_PROXY, { gasLimit: 300_000n });
    await setFactoryTx.wait();
    console.log(`  setFactory tx: ${setFactoryTx.hash}`);

    const setLauncherTx = await factoryProxy.setLauncher(newLauncherAddr, { gasLimit: 300_000n });
    await setLauncherTx.wait();
    console.log(`  factory.setLauncher tx: ${setLauncherTx.hash}`);

    console.log("\n[2/5] Checking launch gate and treasury seed...");
    if (!(await registryProxy.canLaunch())) {
      const setIntervalTx = await registryProxy.setLaunchInterval(3600n, { gasLimit: 300_000n });
      await setIntervalTx.wait();
      launchIntervalChanged = true;
      console.log(`  setLaunchInterval tx: ${setIntervalTx.hash}`);

      const resetTx = await registryProxy.setLastLaunchTime(0n, { gasLimit: 300_000n });
      await resetTx.wait();
      console.log(`  reset lastLaunchTime tx: ${resetTx.hash}`);

      await sleep(4000);
    }

    const canLaunchAfterReset = await registryProxy.canLaunch();
    console.log(`  canLaunch:     ${canLaunchAfterReset}`);
    if (!canLaunchAfterReset) {
      throw new Error("Launch gate still closed after interval reset");
    }

    if (originalLaunchPaused) {
      const unpauseTx = await factoryProxy.setLaunchPause(false, { gasLimit: 300_000n });
      await unpauseTx.wait();
      launchPauseChanged = true;
      console.log(`  setLaunchPause(false) tx: ${unpauseTx.hash}`);
      await sleep(4000);
    }

    const treasuryUsdc = await usdc.balanceOf(TREASURY_ADDR);
    const seedBps = await factoryProxy.seedLiquidityBps();
    const seedAmount = treasuryUsdc * seedBps / 10000n;
    console.log(`  treasury USDC: ${fmt6(treasuryUsdc)}`);
    console.log(`  seed amount:   ${fmt6(seedAmount)} (${seedBps} bps)`);
    if (seedAmount === 0n) {
      throw new Error("Treasury has no USDC to seed launch liquidity");
    }

    console.log(`\n[3/5] Launching ${FUNNY_TOKEN.name}...`);

    const registryIface = (await ethers.getContractFactory("TarpsRegistry")).interface;
    const launchTx = await registryProxy.launchTokenWithConfig(FUNNY_TOKEN);
    const launchRcpt = await launchTx.wait();
    console.log(`  launch tx: ${launchTx.hash}`);

    const tokenLaunchedTopic = ethers.id("TokenLaunched(address,address,string,string,uint256,uint256)");
    const launchedLog = launchRcpt.logs.find((log) => log.topics[0] === tokenLaunchedTopic);
    if (!launchedLog) {
      throw new Error("TokenLaunched event not found");
    }

    const parsed = registryIface.parseLog(launchedLog);
    const tokenAddr = parsed.args.token;
    const perpAddr = parsed.args.perpEngine;
    console.log(`  token:      ${tokenAddr}`);
    console.log(`  perpEngine: ${perpAddr}`);
    console.log(`  seed used:  ${fmt6(parsed.args.seedAmount)} USDC`);

    await verifyLaunchedContracts(hre, {
      tokenAddress: tokenAddr,
      perpEngineAddress: perpAddr,
      launchKey: FUNNY_TOKEN.symbol.toLowerCase(),
      retries: 10,
      retryDelayMs: 15000,
    });

    await sleep(4000);

    const token = new ethers.Contract(tokenAddr, TOKEN_ABI, liveWallet);
    const usdcWallet = new ethers.Contract(USDC, USDC_ABI, liveWallet);
    const v2Router = new ethers.Contract(V2_ROUTER, V2_ROUTER_ABI, liveWallet);
    const pairAddr = await token.uniswapV2Pair();
    console.log(`  pair:       ${pairAddr}`);

    console.log("\n[4/5] Buying through Uniswap V2...");
    const usdcBeforeBuy = await usdcWallet.balanceOf(deployer.address);
    const tokenBeforeBuy = await token.balanceOf(deployer.address);
    const taxesBeforeBuy = await token.collectedTaxes();

    const approveBuyTx = await usdcWallet.approve(V2_ROUTER, BUY_AMOUNT_USDC, {
      type: 0,
      gasLimit: 200_000n,
      gasPrice: 10_000_000n,
    });
    await approveBuyTx.wait();

    const buyPath = [USDC, tokenAddr];
    const buyDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 600);
    const buyTx = await v2Router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
      BUY_AMOUNT_USDC,
      0n,
      buyPath,
      deployer.address,
      buyDeadline,
      { type: 0, gasLimit: 700_000n, gasPrice: 10_000_000n }
    );
    await buyTx.wait();

    const usdcAfterBuy = await usdcWallet.balanceOf(deployer.address);
    const tokenAfterBuy = await token.balanceOf(deployer.address);
    const taxesAfterBuy = await token.collectedTaxes();
    console.log(`  buy tx:         ${buyTx.hash}`);
    console.log(`  USDC spent:     ${fmt6(usdcBeforeBuy - usdcAfterBuy)}`);
    console.log(`  tokens got:     ${fmt18(tokenAfterBuy - tokenBeforeBuy)}`);
    console.log(`  tax delta:      ${fmt18(taxesAfterBuy - taxesBeforeBuy)}`);
    console.log(`  buyCount:       ${await token.buyCount()}`);

    console.log("\n[5/5] Selling back through Uniswap V2...");
    const sellAmount = (await token.balanceOf(deployer.address)) / 2n;
    if (sellAmount === 0n) {
      throw new Error("Buy succeeded but wallet received zero tokens");
    }

    const tokenBeforeSell = await token.balanceOf(deployer.address);
    const usdcBeforeSell = await usdcWallet.balanceOf(deployer.address);
    const taxesBeforeSell = await token.collectedTaxes();

    const approveSellTx = await token.approve(V2_ROUTER, sellAmount, {
      type: 0,
      gasLimit: 200_000n,
      gasPrice: 10_000_000n,
    });
    await approveSellTx.wait();

    const sellPath = [tokenAddr, USDC];
    const sellDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 600);
    const sellTx = await v2Router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
      sellAmount,
      0n,
      sellPath,
      deployer.address,
      sellDeadline,
      { type: 0, gasLimit: 900_000n, gasPrice: 10_000_000n }
    );
    await sellTx.wait();

    const tokenAfterSell = await token.balanceOf(deployer.address);
    const usdcAfterSell = await usdcWallet.balanceOf(deployer.address);
    const taxesAfterSell = await token.collectedTaxes();
    console.log(`  sell tx:        ${sellTx.hash}`);
    console.log(`  token delta:    ${fmt18(tokenBeforeSell - tokenAfterSell)}`);
    console.log(`  USDC received:  ${fmt6(usdcAfterSell - usdcBeforeSell)}`);
    console.log(`  tax delta:      ${fmt18(taxesAfterSell - taxesBeforeSell)}`);
    console.log(`  sellCount:      ${await token.sellCount()}`);
    console.log(`  tax exempt:     ${await token.isTaxExempt(deployer.address)}`);

    state.testTokens = state.testTokens || {};
    state.testTokens.dump = {
      ...(state.testTokens.dump || {}),
      token: tokenAddr,
      perpEngine: perpAddr,
      pair: pairAddr,
      launchTx: launchTx.hash,
      buyTx: buyTx.hash,
      sellTx: sellTx.hash,
    };
    state.steps.deployLauncher.address = newLauncherAddr;
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

    console.log("\nLive Base proof:");
    console.log(`  launch: ${launchTx.hash}`);
    console.log(`  buy:    ${buyTx.hash}`);
    console.log(`  sell:   ${sellTx.hash}`);
    console.log(`  token:  ${tokenAddr}`);
  } finally {
    if (launchPauseChanged) {
      const restorePauseTx = await factoryProxy.setLaunchPause(true, { gasLimit: 300_000n });
      await restorePauseTx.wait();
      console.log(`  restored launchPause tx: ${restorePauseTx.hash}`);
    }
    if (launchIntervalChanged) {
      const restoreTx = await registryProxy.setLaunchInterval(originalLaunchInterval, { gasLimit: 300_000n });
      await restoreTx.wait();
      console.log(`  restored launchInterval tx: ${restoreTx.hash}`);
    }
  }
}

main().catch((err) => {
  console.error("\nFailed:", err);
  process.exit(1);
});
