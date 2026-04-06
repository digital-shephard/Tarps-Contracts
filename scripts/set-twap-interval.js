const { ethers } = require("hardhat");
require("dotenv").config();

const ORACLE = "0xF603712bd009BfA8957237924B774d3895A4c446";

async function main() {
  const [signer] = await ethers.getSigners();
  const oracle = new ethers.Contract(ORACLE, [
    "function twapInterval() view returns (uint32)",
    "function setTWAPInterval(uint32) external",
  ], signer);

  const before = await oracle.twapInterval();
  console.log(`twapInterval before: ${before}s`);

  const tx = await oracle.setTWAPInterval(60);
  await tx.wait();
  console.log(`tx: ${tx.hash}`);

  const after = await oracle.twapInterval();
  console.log(`twapInterval after:  ${after}s`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
