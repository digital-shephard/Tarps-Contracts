const { ethers } = require("hardhat");
require("dotenv").config();

const REKT    = "0x232b46082c0226029DCE7A1233D0d65b34fFCdB6";
const BETTING = "0xb03528AC018021725cDF4082182dca7D8988D44b";
const ORACLE  = "0xF603712bd009BfA8957237924B774d3895A4c446";
const USDC    = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const POOL    = "0x07Ef044a5CE9D1A64A7929F2dc6Cf45E00169EAD";

async function main() {
  const [s] = await ethers.getSigners();

  const oracle  = new ethers.Contract(ORACLE,  ["function getTWAP(address) view returns (uint256)"], s);
  const betting = new ethers.Contract(BETTING, [
    "function minBetAmount() view returns (uint256)",
    "function maxBetAmount() view returns (uint256)",
    "function minDelayBeforeWindow() view returns (uint256)",
    "function maxDelayBeforeWindow() view returns (uint256)",
    "function windowDuration() view returns (uint256)",
    "function previewMultiplier(address,uint256,uint256,uint256) view returns (uint256,uint256,bool)",
    "function placeBet(address,uint256,bool,uint256,uint256,uint256) returns (uint256)",
  ], s);
  const usdc = new ethers.Contract(USDC, ["function approve(address,uint256) returns (bool)"], s);

  const [minBet, maxBet, minDelay, maxDelay, winDur, currentPrice] = await Promise.all([
    betting.minBetAmount(),
    betting.maxBetAmount(),
    betting.minDelayBeforeWindow(),
    betting.maxDelayBeforeWindow(),
    betting.windowDuration(),
    oracle.getTWAP(POOL),
  ]);

  console.log(`minBet: ${minBet}  maxBet: ${maxBet}`);
  console.log(`minDelay: ${minDelay}  maxDelay: ${maxDelay}  winDur: ${winDur}`);
  console.log(`currentPrice: ${ethers.formatUnits(currentPrice, 18)}`);

  const BET = 1_000n;
  const targetPrice = currentPrice * 105n / 100n;
  const block = await ethers.provider.getBlock("latest");
  const startTs = BigInt(block.timestamp) + minDelay + 30n;
  console.log(`targetPrice: ${ethers.formatUnits(targetPrice, 18)} (+5%)`);
  console.log(`startTs: ${startTs}  blockTs: ${block.timestamp}  diff: ${startTs - BigInt(block.timestamp)}`);
  console.log(`  startTs - blockTs (${startTs - BigInt(block.timestamp)}) >= minDelay (${minDelay}): ${startTs - BigInt(block.timestamp) >= minDelay}`);
  console.log(`  startTs - blockTs (${startTs - BigInt(block.timestamp)}) <= maxDelay (${maxDelay}): ${startTs - BigInt(block.timestamp) <= maxDelay}`);
  console.log(`  BET (${BET}) >= minBet (${minBet}): ${BET >= minBet}`);
  console.log(`  BET (${BET}) <= maxBet (${maxBet}): ${BET <= maxBet}`);

  // Static call to get revert reason
  console.log("\n→ Static call placeBet...");
  try {
    await betting.placeBet.staticCall(REKT, targetPrice, true, startTs, BET, 1n, { from: s.address });
    console.log("  Static call: OK — should not revert");
  } catch (e) {
    console.error(`  Static call FAILED: ${e.message?.slice(0, 300)}`);
    return;
  }

  // Approve + send
  console.log("\n→ Approving USDC...");
  await (await usdc.approve(BETTING, BET)).wait();

  console.log("→ Sending placeBet...");
  const tx = await s.sendTransaction({
    to: BETTING,
    data: betting.interface.encodeFunctionData("placeBet", [REKT, targetPrice, true, startTs, BET, 1n]),
    gasLimit: 800_000n,
  });
  const r = await tx.wait();
  console.log(`  tx: ${tx.hash}  block: ${r.blockNumber}  status: ${r.status}`);
}

main().catch(e => { console.error("Failed:", e.message); process.exit(1); });
