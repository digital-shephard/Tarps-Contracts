# Tarps.fun Protocol - Smart Contracts

A daily-launch meme token platform featuring asymmetric taxes, LP-backed isolated perpetuals, tap trading, and diamond hand rewards.

## 🎯 Overview

Tarps.fun launches new meme tokens daily with unique features:
- **Daily Launches**: Automated token deployment every 24 hours at 00:00 UTC
- **Asymmetric Taxes**: 1% Buy / 20% Sell (shifts to 5%/5% at $10k TVL)
- **Isolated Perps**: Leverage trading (up to 50x) backed by each token's LP position
- **Tap Trading**: Price target betting with 30-second windows, settled via Uniswap V3 historical TWAP
- **Diamond Hand Rewards**: 40% of platform fees distributed to holders who never sold

---

## 🏗️ Architecture

### Core Contracts

1. **TarpsRegistry.sol** - The Orchestrator
   - Manages all tokens and launches
   - Triggers daily token creation via Keeper
   - Tracks TVL for tax convergence
   - Stores shared betting engine address

2. **TarpsTreasury.sol** - The Global Ledger & Reward Hub
   - Central USDC vault
   - Fee distribution (40/40/15/5 split)
   - Diamond hand reward accounting
   - Per-token reward tracking

3. **TarpsToken.sol** - The Meme Token
   - ERC20 with transfer hooks
   - Asymmetric tax mechanism (Stage 0: 1%/20% → Stage 1: 5%/5%)
   - Automatic seller flagging
   - Tax collection and swap to USDC

4. **TarpsTokenFactory.sol** - The Forge
   - Deploys token + perp engine per launch
   - Creates isolated Uniswap V3 pools
   - Seeds initial liquidity ($350 USDC)
   - Transfers LP NFT to PerpEngine
   - Configures observation cardinality for historical TWAP

5. **TarpsPerpEngine.sol** - LP-Backed Isolated Leverage
   - **Holds the LP NFT** as backing collateral
   - Manages liquidity (add/remove from LP)
   - Liquidity-based max leverage (2x/10x/50x)
   - Long/short positions
   - Winners paid from LP, losers strengthen LP
   - Liquidations with bounties
   - Funding rates
   - Provides `payoutBetProfit()` and `receiveBetLoss()` for betting integration

6. **TarpsBetting.sol** - Tap Trading (Upgradeable via UUPS)
   - **Shared across all tokens** (one contract, not per-token)
   - Price target betting with 30-second windows
   - Historical TWAP-based settlement using Uniswap V3 `observe()`
   - Dynamic multipliers with "10% Rule" risk management
   - Soft cap mechanism (compresses multipliers instead of rejecting bets)
   - Upgradeable via EIP-1822 proxy

7. **TarpsPriceOracle.sol** - TWAP Wrapper
   - Wraps Uniswap V3 observe()
   - Configurable interval (default: 30s)
   - Used for perp and betting settlements

### Architectural Highlights

#### 🔒 Complete Isolation Per Token
```
Token A → UniswapV3Pool_A → LP NFT #123 → PerpEngine_A (holds NFT)
Token B → UniswapV3Pool_B → LP NFT #456 → PerpEngine_B (holds NFT)
Token C → UniswapV3Pool_C → LP NFT #789 → PerpEngine_C (holds NFT)
```

Each token has:
- Its own Uniswap V3 pool (Token/USDC)
- Its own LP NFT held by its PerpEngine
- Its own isolated perp trading
- Shares the same upgradeable betting engine

#### 💰 LP-Backed Perp Model

**Each PerpEngine holds its token's LP NFT as collateral:**

```
User opens 10x Long with $100:
  → $100 USDC → PerpEngine
  → Added to availableLiquidity

User wins $50:
  → Needs $150 total ($100 + $50 profit)
  → Paid from availableLiquidity
  → If not enough, decrease LP position

User loses $30:
  → Gets back $70
  → PerpEngine keeps $30
  → Strengthens LP position
```

**Benefits:**
- LP earns trading fees while backing perps
- Losing perp traders grow the LP
- More LP value → more perp capacity
- True isolation per token

#### 🎮 Tap Trading - Price Target Betting

**How It Works:**
- Users bet on whether price will hit a specific target within a 30-second window
- Bet parameters: `targetPrice`, `isLong` (true = price >= target), `blocksUntilWindow`
- Settlement uses Uniswap V3 historical TWAP via `observe()` for the exact window
- Dynamic multipliers based on price distance and time until window
- **10% Risk Rule**: Pool never risks more than 10% of LP value on active bets
- **Soft Cap**: Instead of rejecting bets, multipliers compress when risk budget is low

**Bet Flow:**
```
1. User calls placeBet(token, targetPrice, isLong, blocksUntilWindow, amount)
2. Contract calculates multiplier with risk management
3. USDC transferred to betting contract (held as collateral)
4. Bet stored with startTime/endTime (30s window)
5. Open interest tracked per token

Settlement (after endTime):
- Fetch historical TWAP for exact window [startTime, endTime]
- Compare settlement price to targetPrice
- Win: Return collateral + profit from PerpEngine
- Loss: Send 98% to PerpEngine, 2% to Treasury
```

**Risk Management:**
- `Available Risk Budget = (LP Backing × 10%) - Current Open Interest`
- If bet would exceed budget, multiplier is compressed: `NewMulti = AvailableBudget / BetAmount`
- Multiplier can go as low as ~1.01x if pool is saturated
- Prevents over-leveraging while still allowing bets

#### 🎮 Shared Upgradeable Betting Engine

**One betting contract for all tokens:**
- Deployed once as UUPS proxy
- Tokens register their pools and perp engines
- ~40% gas savings vs per-token deployment
- Upgradeable for improvements
- Identical betting rules across all tokens

---

## 📊 Key Features

### Fee Distribution (40/40/15/5)

All platform fees split as:
- **40%** Platform Treasury (Protocol Growth)
- **40%** Diamond Hand Holders (per token)
- **15%** Seed Contributors
- **5%** $TARPS Buyback/Burn

### Tax Mechanism

**Stage 0 (Initial):**
- Buy Tax: 1%
- Sell Tax: 20%

**Stage 1 (After $10k TVL):**
- Buy Tax: 5%
- Sell Tax: 5%

### Leverage Limits (Based on LP Value)

- **< $1k LP**: Max 2x leverage
- **< $10k LP**: Max 10x leverage
- **> $10k LP**: Max 50x leverage

### Tap Trading Limits

- **Min Bet**: $1 USDC
- **Max Bet**: $1,000 USDC
- **Window Duration**: 30 seconds
- **Max Window Delay**: ~10 minutes (300 blocks)
- **Risk Limit**: 10% of LP value per token

### Diamond Hand Rewards

Users earn 40% of fees from a token IF they **never sold** that token. Selling any amount permanently disqualifies them for that token's rewards.

### Token Launch Configuration

**Default Launch:**
```solidity
registry.launchDailyToken() // Auto-generates name/symbol
```

**Custom Launch:**
```solidity
TokenConfig memory config = TokenConfig({
    name: "PumpkinTrump",
    symbol: "PTRUMP",
    initialSupply: 1_000_000_000 * 10**18
});
registry.launchTokenWithConfig(config)
```

---

## 🚀 Setup & Deployment

### Prerequisites

- Node.js >= 16
- npm or yarn

### Installation

```bash
npm install
```

### Configuration

1. Copy environment template:
```bash
cp .env.example .env
```

2. Fill in your `.env`:
```bash
PRIVATE_KEY=your_private_key_here (no 0x prefix)
BASE_RPC_URL=https://mainnet.base.org
BASESCAN_API_KEY=your_basescan_api_key

# Base Mainnet addresses
USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
UNISWAP_V3_FACTORY=0x33128a8fC17869897dcE68Ed026d694621f6FDfD
UNISWAP_V3_POSITION_MANAGER=0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1

SEED_CONTRIBUTOR_ADDRESS=0x...
TARPS_TOKEN_ADDRESS=0x0000000000000000000000000000000000000000
```

### Compilation

```bash
npm run compile
```

### Deployment

**Local Testnet:**
```bash
# Terminal 1
npx hardhat node

# Terminal 2
npm run deploy:local
```

**Base Sepolia Testnet:**
```bash
npm run deploy:base-sepolia
```

**Base Mainnet:**
```bash
npm run deploy:base
```

### Deployment Order

1. TarpsPriceOracle
2. TarpsTreasury
3. TarpsBetting (Implementation)
4. TarpsBettingProxy (UUPS Proxy)
5. TarpsTokenFactory
6. TarpsRegistry (with betting engine address)

### Post-Deployment

1. **Verify contracts:**
```bash
# Update scripts/verify.js with deployed addresses
npx hardhat run scripts/verify.js --network base
```

2. **Test token launch:**
```bash
$env:REGISTRY_ADDRESS="0x..."
npx hardhat run scripts/test-launch.js --network base
```

3. **Set up Keeper:**
   - Configure keeper bot to call `Registry.launchDailyToken()` every 24h
   - Options: Chainlink Automation or custom keeper

---

## 🔄 Key Logic Flows

### Daily Launch Flow

1. Keeper calls `Registry.launchDailyToken()`
2. Factory deploys `TarpsToken` and `TarpsPerpEngine`
3. Factory creates Uniswap V3 pool
4. Factory calls `pool.increaseObservationCardinalityNext(2000)` for historical TWAP
5. Factory adds $350 initial liquidity → Receives LP NFT
6. **LP NFT transferred to PerpEngine** (backs all perp trades)
7. Token registered in shared betting engine (with pool and perp engine addresses)
8. Registry adds token to "Live" state

### Perp Trading Flow

**Opening Position:**
```
1. User deposits $100 collateral + fee
2. PerpEngine stores in availableLiquidity
3. Position created: { size: $1000, leverage: 10x }
4. Open interest tracked
```

**Closing - Winner:**
```
1. Calculate PnL: +$50 profit
2. Payout: $150 total
3. Pay from availableLiquidity (or decrease LP if needed)
4. LP position reduced if liquidity removed
```

**Closing - Loser:**
```
1. Calculate PnL: -$30 loss
2. Payout: $70 to user
3. PerpEngine keeps: $30
4. availableLiquidity += $30
5. Later, add to LP position (strengthens backing)
```

### Tap Trading Flow

**Placing a Bet:**
```
1. User calls placeBet(token, targetPrice, isLong, blocksUntilWindow, amount)
2. Contract validates token is registered
3. Gets current TWAP from oracle
4. Validates target price is at least 0.5% away from current price
5. Gets LP value from PerpEngine
6. Calculates multiplier with risk management:
   - Math multiplier based on price distance and time
   - Risk cap multiplier based on available risk budget (10% rule)
   - Takes minimum of both
7. Transfers USDC from user (held as collateral)
8. Calculates startTime/endTime (30s window)
9. Stores bet and tracks open interest
```

**Settling a Bet:**
```
1. Keeper calls settleBets([betId1, betId2, ...])
2. For each bet:
   - Checks if endTime has passed
   - Fetches historical TWAP for exact window [startTime, endTime]
   - Uses Uniswap V3 observe() with calculated secondsAgos
   - Compares settlement price to targetPrice
   - If won (Long: settlement >= target, Short: settlement <= target):
     * Return collateral to user
     * Call PerpEngine.payoutBetProfit(user, profit)
   - If lost:
     * Calculate 2% platform fee
     * Send fee to Treasury
     * Call PerpEngine.receiveBetLoss(remaining 98%)
   - Reduce open interest
```

### Diamond Hand Reward Flow

1. User buys `$PTRUMP` → Recorded in Treasury
2. Fees flow in → 40% to holder rewards pool
3. User's share calculated based on balance
4. If user sells → `Treasury.flagAsSold()` → Permanently disqualified
5. Diamond hands claim rewards: `Treasury.claimRewards([tokens])`

### Tax Convergence Flow

1. Factory creates pool with $350 liquidity
2. Trading volume grows TVL
3. Registry monitors: `updateTVL(token, newTVL)`
4. If TVL ≥ $10k → `Token.setTaxStage(1)`
5. Taxes shift from 1%/20% to 5%/5%

---

## 🧪 Testing

```bash
npm test
```

**Test files:**
- `test/TarpsRegistry.test.js`
- `test/TarpsTreasury.test.js`
- `test/TarpsBetting.test.js`
- `test/TarpsPerpEngine.test.js`
- `test/TarpsToken.test.js`
- `test/TarpsTokenFactory.test.js`
- `test/TarpsPriceOracle.test.js`
- `test/Integration.test.js`

---

## ⚙️ Scripts

- `scripts/deploy.js` - Main deployment script
- `scripts/verify.js` - Verify contracts on Basescan
- `scripts/test-launch.js` - Test launching a daily token

---

## 🔐 Security Considerations

⚠️ **These contracts are NOT audited and are for demonstration purposes.**

**Before mainnet deployment:**

1. ✅ Complete professional security audit
2. ✅ Implement full Uniswap V3 integration (pool creation, liquidity management)
3. ✅ Add comprehensive test coverage
4. ✅ Implement emergency pause mechanisms
5. ✅ Add circuit breakers
6. ✅ Test extensively on Base Sepolia
7. ✅ Set up monitoring and alerts

**Current Status:**
- ✅ All contracts compile successfully
- ✅ Tap Trading implementation with historical TWAP settlement
- ✅ Risk management with 10% rule and soft cap
- ✅ LP-backed betting model integrated with PerpEngine
- ⚠️ Needs comprehensive testing
- ⚠️ Requires security audit

---

## 📈 Technical Details

### Where Assets Live

| Asset | Location | Owner | Purpose |
|-------|----------|-------|---------|
| LP NFT | PerpEngine | PerpEngine | Backs perp trades and betting |
| Liquidity (USDC+Token) | Uniswap V3 Pool | Pool Contract | Trading liquidity |
| Available Liquidity | PerpEngine | PerpEngine | Immediate payouts |
| Bet Collateral | TarpsBetting | TarpsBetting | Held until settlement |
| Tax Tokens | TarpsToken | Contract | Before swap |
| Tax USDC | TarpsTreasury | Treasury | After distribution |

### Tap Trading Risk Management

```
Max Risk Per Token = LP Value × 10%

Example:
- LP Value: $10,000
- Max Risk: $1,000
- Current Open Interest: $600
- Available Risk Budget: $400

If user bets $100 with calculated multiplier 5x:
- Potential Payout: $500
- Risk Cap Multiplier: $400 / $100 = 4x
- Final Multiplier: min(5x, 4x) = 4x
```

### Utilization Limits

```
Max Open Interest = LP Value × 80% (Perps)

Max Betting Risk = LP Value × 10% (Tap Trading)

Example:
- LP Value: $10,000
- Available: $2,000
- Total Backing: $12,000
- Max Perp Open Interest: $9,600
- Max Betting Risk: $1,000
```

Prevents over-leveraging the LP position.

### Gas Optimization

**Per Token Launch:**
- Before: ~2.5M gas (Token + Perp + Betting per token)
- After: ~1.5M gas (Token + Perp only, shared betting)
- **Savings: ~40%**

---

## 📚 Contract Interfaces

### ITarpsTokenFactory
```solidity
struct TokenConfig {
    string name;
    string symbol;
    uint256 initialSupply;
}

function createToken(TokenConfig memory config, address bettingEngine) 
    external returns (address token, address perpEngine);
```

### ITarpsBetting
```solidity
function registerToken(address token, address pool, address perpEngine) external;
function placeBet(
    address token,
    uint256 targetPrice,
    bool isLong,
    uint256 blocksUntilWindow,
    uint256 amount
) external returns (uint256 betId);
function settleBets(uint256[] calldata betIds) external;
```

### ITarpsPerpEngine
```solidity
function getTotalBacking() external view returns (uint256);
function payoutBetProfit(address user, uint256 amount) external;
function receiveBetLoss(uint256 amount) external;
```

---

## 🎯 Changelog

### Version 2.0.0 - Tap Trading Implementation

**Major Changes:**
1. ✅ Price target betting with 30-second windows
2. ✅ Historical TWAP settlement using Uniswap V3 `observe()`
3. ✅ 10% risk rule with soft cap mechanism
4. ✅ LP-backed betting model (no separate betting pool)
5. ✅ Integration with PerpEngine for payouts/losses
6. ✅ Batch settlement function for keepers
7. ✅ Observation cardinality configuration in factory

**Breaking Changes:**
- `placeBet()` now uses `targetPrice` and `blocksUntilWindow` instead of `direction` and `duration`
- Betting contract requires perp engine addresses for each token
- Settlement uses historical TWAP instead of current price

### Version 1.1.0 - Architecture Improvements

**Major Changes:**
1. ✅ Customizable token configuration (name/symbol/supply)
2. ✅ Shared upgradeable betting engine (UUPS/EIP-1822)
3. ✅ LP-backed perp model (PerpEngine holds LP NFT)
4. ✅ Improved isolation and gas efficiency

---

## 📝 License

MIT

---

## 🤝 Support

For questions and support:
- Review this documentation
- Check contract comments
- Test on Base Sepolia first
- Open GitHub issues

---

## ⚠️ Important Notes

### LP NFT Management
- **Each PerpEngine holds ONE LP NFT**
- LP NFT represents liquidity in Uniswap pool
- PerpEngine can increase/decrease liquidity
- Winners paid from LP, losers strengthen LP
- LP backs both perp trading and tap trading

### Upgradeable Betting
- Betting engine uses UUPS proxy pattern
- Can upgrade logic without redeploying
- All tokens share the same betting contract
- Massive gas savings at scale

### Historical TWAP Settlement
- Uses Uniswap V3 `observe()` for exact time windows
- Requires observation cardinality >= 2000 (configured in factory)
- Provides ~1 hour buffer for historical data
- Settlement fails gracefully if observations unavailable

### Price Oracle vs Router
- **Price Oracle**: Reads TWAP prices (for settlements)
- **Uniswap Router**: Executes swaps (for tax conversion)
- Both needed but serve different purposes

---

**Built for Base • Powered by Uniswap V3 • Upgradeable via UUPS**
