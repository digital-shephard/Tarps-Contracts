# Tarps.fun Protocol - Tap Trading Implementation Plan

## 🎯 Overview
Evolution from simple binary options to a "Tap Trading" model where users predict if price will hit a specific target within a specific future time window.

## 🏗️ Core Architecture Changes

### 1. Bet Logic (On-Chain)
- **No Grid Storage**: The contract does not store "grid cells". It processes precise parameters (`targetPrice`, `startTime`) sent by the UI.
- **Timestamp-Based Timing**: Time windows are stored as timestamps for Uniswap V3 oracle compatibility.
  - Standard Window: 30 seconds.
- **Binary Outcome**: 
  - **Win**: Settlement TWAP >= Target (Long) or <= Target (Short).
  - **Loss**: Condition not met.

### 2. Data Structures
```solidity
struct Bet {
    address token;
    address user;
    uint256 targetPrice;      // Specific price target
    bool isLong;              // true = price >= target
    uint256 startTime;        // Window start timestamp
    uint256 endTime;          // Window end timestamp (start + 30)
    uint256 amount;           // Bet size
    uint256 multiplier;       // Locked at placement
    uint256 potentialPayout;  // For risk tracking
    bool settled;
    bool won;
}
```

## 🛡️ Risk Management (The "10% Rule")

### Open Interest & Multiplier Capping
- **Constraint**: The pool must never risk more than **10%** of total liquidity on active, unsettled bets.
- **Soft Cap Mechanism**: 
  - Instead of rejecting large bets, the contract **compresses the multiplier**.
  - `Available Risk Budget` = `(LP Backing * 10%) - Current Open Interest`.
  - If `(BetAmount * CalcMulti) > AvailableBudget`:
    - `NewMulti` = `AvailableBudget / BetAmount`.
  - Multiplier can go as low as ~1.01x if the pool is saturated.

## 💰 Liquidity Integration

### LP-Backed Model
- **No separate betting pool**: `TarpsBetting` does NOT hold its own liquidity.
- **Backed by PerpEngine**: Each token's `TarpsPerpEngine` holds the LP NFT and `availableLiquidity`.
- **Flow**:
  - **Place Bet**: User sends USDC to `TarpsBetting` (held as collateral).
  - **Win**: `TarpsBetting` returns collateral to user + `TarpsPerpEngine.payoutBetProfit()` sends profit.
  - **Loss**: `TarpsBetting` sends collateral (minus 2% fee) to `TarpsPerpEngine.receiveBetLoss()`.

### Fee Distribution
- **On Loss**: 2% platform fee to Treasury, remaining 98% to PerpEngine (LP).
- **On Win**: No fee deducted from winnings.

## 💡 Settlement System

### Uniswap V3 "Time Machine"
- **Historical TWAP**: Contract uses Uniswap V3 `observe()` to fetch the TWAP for the *exact* past window (`startTime` to `endTime`).
- **Prerequisite**: Factory calls `pool.increaseObservationCardinalityNext(2000)` (~1 hour buffer on active pools) to ensure history is saved.

### Keeper Infrastructure
- **Batch Settlement**: `settleBets(uint256[] ids)` allows settling multiple bets in one tx.
- **Non-Reverting**: Settlement loop skips invalid/unready bets rather than reverting the whole batch.

## ✅ Implementation Checklist

### 1. `TarpsTokenFactory.sol`
- [x] Update `createToken` to call `pool.increaseObservationCardinalityNext(2000)`.
- [x] Grant `BETTING_ROLE` to betting engine on new PerpEngine.
- [x] Update `registerToken` call to include `perpEngine` address.

### 2. `TarpsPerpEngine.sol`
- [x] Add `BETTING_ROLE` for betting contract access.
- [x] Add `payoutBetProfit(user, amount)` - pays winning profit from LP.
- [x] Add `receiveBetLoss(amount)` - receives losing bet funds into LP.

### 3. `TarpsBetting.sol`
- [x] **Structs**: Update `Bet` to use `targetPrice`, `startTime`, `endTime`.
- [x] **State**: Add `tokenPerpEngine` mapping for each token.
- [x] **Math**: Implement `calculateMultiplierWithRisk` with "Soft Cap" logic.
- [x] **Execution**: Update `placeBet` to use new parameters and risk logic.
- [x] **Settlement**: 
  - [x] Implement `observe` logic for specific windows.
  - [x] Add `settleBets` batch function.
  - [x] Integrate with PerpEngine for payouts/losses.
- [x] **Cleanup**: Remove old enums and deprecated functions.

### 4. `ITarpsBetting.sol`
- [x] Update interface to reflect new function signatures.

### 5. Frontend (Reference)
- Calculates "Grid" prices and times.
- Calls contract to preview multiplier for user.
- Submits `placeBet` with specific target/block parameters.

## 📊 Contract Interactions

```
User                    TarpsBetting              TarpsPerpEngine           Treasury
  |                          |                          |                      |
  |-- placeBet(USDC) ------->|                          |                      |
  |                          |-- getTotalBacking() ---->|                      |
  |                          |<-- lpValue --------------|                      |
  |                          |                          |                      |
  |                    [calculates multiplier]          |                      |
  |                    [stores bet, tracks OI]          |                      |
  |                          |                          |                      |
  |                          |                          |                      |
  |                    [SETTLEMENT - WIN]               |                      |
  |<-- USDC (collateral) ----|                          |                      |
  |                          |-- payoutBetProfit() ---->|                      |
  |<-- USDC (profit) --------|--------------------------|                      |
  |                          |                          |                      |
  |                    [SETTLEMENT - LOSS]              |                      |
  |                          |-- distributeFees() ----------------------------->|
  |                          |-- receiveBetLoss() ----->|                      |
  |                          |                    [LP grows]                   |
```
