/**
 * market-maker-rekt.js
 * Random 0.0001 USDC buys and sells on REKT every 15 seconds.
 * Ctrl+C to stop.
 */
const hre = require("hardhat");
const { ethers } = hre;
require("dotenv").config();

const REKT   = "0x232b46082c0226029DCE7A1233D0d65b34fFCdB6";
const USDC   = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const FEE    = 10000;
const AMOUNT = 100n; // 0.0001 USDC

const USDC_ABI = [
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];
const REKT_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
];

const routerIface = new ethers.Interface(ROUTER_ABI);

async function main() {
  const [signer] = await ethers.getSigners();
  const usdc = new ethers.Contract(USDC, USDC_ABI, signer);
  const rekt = new ethers.Contract(REKT, REKT_ABI, signer);

  console.log(`Signer: ${signer.address}`);
  console.log(`Swapping 0.0001 USDC randomly every 15s. Ctrl+C to stop.\n`);

  let i = 0;
  while (true) {
    i++;
    const isBuy = Math.random() < 0.5;

    try {
      if (isBuy) {
        await (await usdc.approve(ROUTER, AMOUNT)).wait();
        const tx = await signer.sendTransaction({
          to: ROUTER,
          data: routerIface.encodeFunctionData("exactInputSingle", [{
            tokenIn: USDC, tokenOut: REKT, fee: FEE,
            recipient: signer.address, amountIn: AMOUNT,
            amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
          }]),
          gasLimit: 400_000n,
        });
        const r = await tx.wait();
        console.log(`[${i}] BUY  0.0001 USDC → REKT  block:${r.blockNumber}  ${tx.hash}`);
      } else {
        const balance = await rekt.balanceOf(signer.address);
        if (balance === 0n) {
          console.log(`[${i}] SELL skipped — no REKT balance`);
        } else {
          // Sell 0.1% of balance (tiny, non-disruptive)
          const sellAmt = balance / 1000n || 1n;
          await (await rekt.approve(ROUTER, sellAmt)).wait();
          const tx = await signer.sendTransaction({
            to: ROUTER,
            data: routerIface.encodeFunctionData("exactInputSingle", [{
              tokenIn: REKT, tokenOut: USDC, fee: FEE,
              recipient: signer.address, amountIn: sellAmt,
              amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
            }]),
            gasLimit: 400_000n,
          });
          const r = await tx.wait();
          console.log(`[${i}] SELL ${ethers.formatEther(sellAmt)} REKT → USDC  block:${r.blockNumber}  ${tx.hash}`);
        }
      }
    } catch (e) {
      console.error(`[${i}] ERROR: ${e.message?.slice(0, 120)}`);
    }

    await new Promise(r => setTimeout(r, 15_000));
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
