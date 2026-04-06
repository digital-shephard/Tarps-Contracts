const { ethers } = require("hardhat");
async function main() {
  const [s] = await ethers.getSigners();
  const usdc   = new ethers.Contract("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", ["function approve(address,uint256) returns (bool)"], s);
  const router = new ethers.Contract("0x2626664c2603336E57B271c5C0b26F421741e481", ["function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)"], s);
  await (await usdc.approve("0x2626664c2603336E57B271c5C0b26F421741e481", 1_000n)).wait();
  const tx = await router.exactInputSingle(["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","0x232b46082c0226029DCE7A1233D0d65b34fFCdB6",10000,s.address,1_000n,0n,0n], { gasLimit: 400_000n });
  const r = await tx.wait();
  console.log("tx:", tx.hash, " block:", r.blockNumber);
}
main().catch(e => { console.error(e.message); process.exit(1); });
