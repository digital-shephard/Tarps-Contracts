const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const V2_ROUTER = "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24";

const BETTING_ABI = [
  "function isTokenRegistered(address) view returns (bool)",
  "function tokenPool(address) view returns (address)",
  "function tokenPerpEngine(address) view returns (address)",
  "function tokenLastBetId(address) view returns (uint256)",
  "function minBetAmount() view returns (uint256)",
  "function maxBetAmount() view returns (uint256)",
  "function minDelayBeforeWindow() view returns (uint256)",
  "function windowDuration() view returns (uint256)",
  "function previewMultiplier(address,uint256,uint256,uint256) view returns (uint256,uint256,bool)",
  "function placeBet(address,uint256,bool,uint256,uint256,uint256) returns (uint256)",
  "function settleBet(uint256) external",
  "function bets(uint256) view returns (address token,address user,uint256 targetPrice,bool isLong,uint256 startTime,uint256 endTime,uint256 amount,uint256 multiplier,uint256 potentialPayout,bool settled,bool won)",
];

const ORACLE_ABI = [
  "function getTWAP(address) view returns (uint256)",
];

const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function collectedTaxes() view returns (uint256)",
  "function buyCount() view returns (uint256)",
  "function sellCount() view returns (uint256)",
];

const PERP_ABI = [
  "function availableLiquidity() view returns (uint256)",
  "function getTotalBacking() view returns (uint256)",
];

const TREASURY_ABI = [
  "function totalFeesCollected(address) view returns (uint256)",
];

const USDC_ABI = [
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];

const V2_ROUTER_ABI = [
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint amountIn,uint amountOutMin,address[] calldata path,address to,uint deadline) external",
];

const LIVE_TX_OPTS = {
  type: 0,
  gasPrice: 1_000_000_000n,
};

function fmt6(v) {
  return ethers.formatUnits(v, 6);
}

function fmt18(v) {
  return ethers.formatUnits(v, 18);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const state = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", `state-${hre.network.name}.json`), "utf8")
  );

  const tokenAddr = state.testTokens?.dump?.token;
  if (!tokenAddr) throw new Error("DUMP token not found in state-base.json");

  const bettingAddr = state.steps.deployBetting?.address || state.steps.deployBettingProxy?.address;
  const oracleAddr = state.steps.deployPriceOracle?.address || state.steps.deployOracle?.address;
  const treasuryAddr = state.steps.deployTreasury.address;

  const [deployer] = await ethers.getSigners();
  const liveProvider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL || "https://mainnet.base.org");
  const liveWallet = new ethers.Wallet(process.env.PRIVATE_KEY, liveProvider);

  const betting = new ethers.Contract(bettingAddr, BETTING_ABI, deployer);
  const bettingWrite = new ethers.Contract(bettingAddr, BETTING_ABI, liveWallet);
  const oracle = new ethers.Contract(oracleAddr, ORACLE_ABI, deployer);
  const perp = new ethers.Contract(state.testTokens.dump.perpEngine, PERP_ABI, deployer);
  const treasury = new ethers.Contract(treasuryAddr, TREASURY_ABI, deployer);
  const usdc = new ethers.Contract(USDC, USDC_ABI, deployer);

  const token = new ethers.Contract(tokenAddr, TOKEN_ABI, liveWallet);
  const usdcWallet = new ethers.Contract(USDC, USDC_ABI, liveWallet);
  const router = new ethers.Contract(V2_ROUTER, V2_ROUTER_ABI, liveWallet);

  console.log(`Network:  ${hre.network.name}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`DUMP:     ${tokenAddr}`);

  const [registered, poolAddr, perpAddr, minBet, maxBet] = await Promise.all([
    betting.isTokenRegistered(tokenAddr),
    betting.tokenPool(tokenAddr),
    betting.tokenPerpEngine(tokenAddr),
    betting.minBetAmount(),
    betting.maxBetAmount(),
  ]);

  if (!registered) throw new Error("DUMP is not registered in TarpsBetting");

  console.log(`Pool:     ${poolAddr}`);
  console.log(`Perp:     ${perpAddr}`);
  console.log(`minBet:   ${fmt6(minBet)} USDC`);
  console.log(`maxBet:   ${fmt6(maxBet)} USDC`);

  const betAmount = minBet > 1_000n ? minBet : 1_000n;
  const usdcBal = await usdc.balanceOf(deployer.address);
  if (usdcBal < betAmount) {
    throw new Error(`Insufficient USDC for bet. Have ${fmt6(usdcBal)}, need ${fmt6(betAmount)}`);
  }

  const currentPrice = await oracle.getTWAP(poolAddr);
  const targetPrice = currentPrice * 105n / 100n; // long +5%

  const minDelay = await betting.minDelayBeforeWindow();
  const windowDuration = await betting.windowDuration();
  const preview = await betting.previewMultiplier(tokenAddr, targetPrice, minDelay + 15n, betAmount);

  console.log(`price:    ${fmt18(currentPrice)} WAD`);
  console.log(`target:   ${fmt18(targetPrice)} WAD`);
  console.log(`preview:  ${Number(preview[0]) / 10000}x, payout ${fmt6(preview[1])} USDC, riskCapped=${preview[2]}`);

  let betId;
  const existingBetId = await betting.tokenLastBetId(tokenAddr);
  if (existingBetId > 0n) {
    const existingBet = await betting.bets(existingBetId);
    if (existingBet.user.toLowerCase() === deployer.address.toLowerCase() && !existingBet.settled) {
      betId = existingBetId;
      console.log(`\n[1/3] Reusing existing unsettled bet ${betId}...`);
      console.log(
        `  window:  ${new Date(Number(existingBet.startTime) * 1000).toISOString()} -> ${new Date(Number(existingBet.endTime) * 1000).toISOString()}`
      );
    }
  }

  if (!betId) {
    console.log("\n[1/3] Approve and place bet...");
    const usdcAllowance = await usdc.allowance(deployer.address, bettingAddr);
    if (usdcAllowance < betAmount) {
      const approveTx = await usdcWallet.approve(bettingAddr, betAmount, {
        ...LIVE_TX_OPTS,
        gasLimit: 120_000n,
      });
      await approveTx.wait();
      console.log(`  approve: ${approveTx.hash}`);
    } else {
      console.log(`  approve: skipped (allowance ${fmt6(usdcAllowance)} USDC)`);
    }

    const block = await ethers.provider.getBlock("latest");
    const startTs = BigInt(block.timestamp) + minDelay + 12n;
    const endTs = startTs + windowDuration;
    console.log(`  window:  ${new Date(Number(startTs) * 1000).toISOString()} -> ${new Date(Number(endTs) * 1000).toISOString()}`);

    const placeTx = await bettingWrite.placeBet(tokenAddr, targetPrice, true, startTs, betAmount, 10001n, {
      ...LIVE_TX_OPTS,
      gasLimit: 800_000n,
    });
    await placeTx.wait();
    console.log(`  place:   ${placeTx.hash}`);

    betId = await betting.tokenLastBetId(tokenAddr);
    console.log(`  betId:    ${betId}`);
  } else {
    console.log("  approve: skipped (bet already placed)");
  }

  const activeBet = await betting.bets(betId);
  const seedFundBefore = BigInt(await ethers.provider.getStorage(treasuryAddr, 3));
  const treasuryFeesBefore = await treasury.totalFeesCollected(tokenAddr);
  const perpAvailBefore = await perp.availableLiquidity();
  const perpBackingBefore = await perp.getTotalBacking();
  const taxesBefore = await token.collectedTaxes();

  let waitMs = (Number(activeBet.endTime) - Number((await ethers.provider.getBlock("latest")).timestamp) + 2) * 1000;
  if (waitMs > 0) {
    console.log(`\n[2/3] Waiting ${Math.ceil(waitMs / 1000)}s for settlement window...`);
    await sleep(waitMs);
  }

  // Force the long bet to lose by selling some DUMP after the window closes.
  const dumpBal = await token.balanceOf(deployer.address);
  if (dumpBal === 0n) throw new Error("No DUMP balance available to force settlement direction");
  const forceSellAmount = dumpBal / 20n; // 5% of wallet balance
  if (forceSellAmount === 0n) throw new Error("DUMP balance too small to force price move");

  console.log("\n[3/3] Dumping token to force loss, then settling...");
  const dumpAllowance = await token.allowance(deployer.address, V2_ROUTER);
  if (dumpAllowance < forceSellAmount) {
    const approveDumpTx = await token.approve(V2_ROUTER, forceSellAmount, {
      ...LIVE_TX_OPTS,
      gasLimit: 250_000n,
    });
    await approveDumpTx.wait();
    console.log(`  approve dump: ${approveDumpTx.hash}`);
  } else {
    console.log(`  approve dump: skipped (${fmt18(dumpAllowance)} DUMP allowance)`);
  }

  const sellDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 600);
  const sellTx = await router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
    forceSellAmount,
    0n,
    [tokenAddr, USDC],
    deployer.address,
    sellDeadline,
    { ...LIVE_TX_OPTS, gasLimit: 1_000_000n }
  );
  await sellTx.wait();
  console.log(`  force sell:    ${sellTx.hash}`);

  const settleTx = await bettingWrite.settleBet(betId, {
    ...LIVE_TX_OPTS,
    gasLimit: 900_000n,
  });
  await settleTx.wait();
  console.log(`  settle:        ${settleTx.hash}`);

  const bet = await betting.bets(betId);
  const seedFundAfter = BigInt(await ethers.provider.getStorage(treasuryAddr, 3));
  const treasuryFeesAfter = await treasury.totalFeesCollected(tokenAddr);
  const perpAvailAfter = await perp.availableLiquidity();
  const perpBackingAfter = await perp.getTotalBacking();
  const taxesAfter = await token.collectedTaxes();

  console.log("\nResult");
  console.log(`  settled:       ${bet.settled}`);
  console.log(`  won:           ${bet.won}`);
  console.log(`  amount:        ${fmt6(bet.amount)} USDC`);
  console.log(`  multiplier:    ${Number(bet.multiplier) / 10000}x`);
  console.log(`  potential:     ${fmt6(bet.potentialPayout)} USDC`);

  console.log("\nAccounting deltas");
  console.log(`  treasury fees: ${fmt6(treasuryFeesAfter - treasuryFeesBefore)} USDC`);
  console.log(`  seedFund:      ${fmt6(seedFundAfter - seedFundBefore)} USDC`);
  console.log(`  perp avail:    ${fmt6(perpAvailAfter - perpAvailBefore)} USDC`);
  console.log(`  perp backing:  ${fmt6(perpBackingAfter - perpBackingBefore)} USDC`);
  console.log(`  token taxes:   ${fmt18(taxesAfter - taxesBefore)} DUMP`);

  if (!bet.settled) throw new Error("Bet did not settle");
  if (bet.won) throw new Error("Forced-loss test unexpectedly won");
}

main().catch((err) => {
  console.error("\nFailed:", err);
  process.exit(1);
});
