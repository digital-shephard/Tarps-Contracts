const hre = require('hardhat');
const { ethers } = hre;
async function main() {
  const betting = await ethers.getContractAt('TarpsBetting', '0xb03528AC018021725cDF4082182dca7D8988D44b');
  const token = '0x8D3aBDc309cE2bE0A31551705901fe048b2ca891';
  const [minBet, maxBet, registered, pool] = await Promise.all([
    betting.minBetAmount(),
    betting.maxBetAmount(),
    betting.isTokenRegistered(token),
    betting.tokenPool(token),
  ]);
  console.log(JSON.stringify({ minBet: minBet.toString(), maxBet: maxBet.toString(), registered, pool }));
}
main().catch((e) => { console.error(e); process.exit(1); });
