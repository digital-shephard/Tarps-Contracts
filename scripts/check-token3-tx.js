const { ethers } = require('ethers');
require('dotenv').config();
const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL || 'https://mainnet.base.org');

async function main() {
  const txHash = '0x08cba3b2a5aff0c725568ba89b7ffdedd888a3fdc211e2849d68c8dc5c52a8d8';
  const rcpt = await provider.getTransactionReceipt(txHash);
  if (!rcpt) { console.log('TX not found on chain'); return; }
  console.log('Status:', rcpt.status, '(1=success, 0=reverted)');
  console.log('GasUsed:', rcpt.gasUsed.toString());
  console.log('Block:', rcpt.blockNumber);

  const TOKEN_CREATED_TOPIC = ethers.id('TokenCreated(address,address,address,string,string,uint256,uint256)');
  const createdLog = rcpt.logs.find(l => l.topics[0] === TOKEN_CREATED_TOPIC);
  if (createdLog) {
    const iface = new ethers.Interface([
      'event TokenCreated(address indexed token, address indexed perpEngine, address pool, string name, string symbol, uint256 supply, uint256 seedAmount)'
    ]);
    const parsed = iface.parseLog(createdLog);
    console.log('TOKEN3:     ', parsed.args.token);
    console.log('PerpEngine3:', parsed.args.perpEngine);
    console.log('Pool3:      ', parsed.args.pool);
    console.log('Name:       ', parsed.args.name);
    console.log('SeedAmount: ', ethers.formatUnits(parsed.args.seedAmount, 6), 'USDC');
  } else {
    console.log('No TokenCreated event found in tx logs');
    console.log('Total logs:', rcpt.logs.length);
  }
}
main().catch(console.error);
