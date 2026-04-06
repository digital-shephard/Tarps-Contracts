// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITarpsBetting {
    // Bet struct definition for external use
    struct Bet {
        address token;
        address user;
        uint256 targetPrice;
        bool isLong;
        uint256 startTime;
        uint256 endTime;
        uint256 amount;
        uint256 multiplier;
        uint256 potentialPayout;
        bool settled;
        bool won;
    }
    
    function registerToken(address token, address pool, address perpEngine) external;
    
    function placeBet(
        address token,
        uint256 targetPrice,
        bool isLong,
        uint256 blocksUntilWindow, // Blocks until window starts (UI converts from seconds)
        uint256 amount
    ) external returns (uint256 betId);
    
    function settleBet(uint256 betId) external;
    
    function settleBets(uint256[] calldata betIds) external;
    
    function refundBet(uint256 betId) external;
    
    function refundBets(uint256[] calldata betIds) external;
    
    function isTokenRegistered(address token) external view returns (bool);
    
    function totalOpenInterest(address token) external view returns (uint256);
    
    // Bet queries
    function getBet(uint256 betId) external view returns (Bet memory);
    
    function getBets(uint256[] calldata betIds) external view returns (Bet[] memory);
    
    // Pagination-based queries (linked list)
    function getUserBets(address user, uint256 startFromBetId, uint256 maxResults) 
        external view returns (uint256[] memory betIds, uint256 nextBetId);
    
    function getTokenBets(address token, uint256 startFromBetId, uint256 maxResults) 
        external view returns (uint256[] memory betIds, uint256 nextBetId);
    
    function getUnsettledBets(address token, uint256 maxResults) 
        external view returns (uint256[] memory betIds);
    
    // Constants
    function MULTIPLIER_SCALE() external view returns (uint256);
    function MIN_MULTIPLIER() external view returns (uint256);
    function MAX_BATCH_SIZE() external view returns (uint256);
    function WINDOW_DURATION() external view returns (uint256);
    function BLOCK_TIME() external view returns (uint256);
    
    // Configurable limits
    function minBetAmount() external view returns (uint256);
    function maxBetAmount() external view returns (uint256);
    function maxPotentialPayout() external view returns (uint256);
    function maxBlocksUntilWindow() external view returns (uint256);
    function batchSettlementBounty() external view returns (uint256);
    function refundBounty() external view returns (uint256);
    
    function getRiskState(address token) external view returns (
        uint256 lpValue,
        uint256 currentOI,
        uint256 maxRisk,
        uint256 availableBudget,
        uint256 utilizationBps
    );
    
    function previewMultiplier(
        address token,
        uint256 targetPrice,
        uint256 blocksUntilWindow, // Blocks until window starts
        uint256 amount
    ) external view returns (
        uint256 multiplier,
        uint256 potentialPayout,
        bool isRiskCapped
    );
    
    function previewMultiplierBatch(
        address token,
        uint256[] calldata targetPrices,
        uint256 blocksUntilWindow, // Blocks until window starts
        uint256 amount
    ) external view returns (
        uint256[] memory multipliers,
        uint256 currentPrice
    );
    
    function getGridData(
        address token,
        uint256[] calldata percentageLevels,
        uint256 blocksUntilWindow, // Blocks until window starts
        uint256 amount
    ) external view returns (
        uint256 currentPrice,
        uint256[] memory longTargets,
        uint256[] memory longMultipliers,
        uint256[] memory shortTargets,
        uint256[] memory shortMultipliers
    );
    
    // Admin functions
    function setGlobalPause(bool paused) external;
    function setTokenPause(address token, bool paused) external;
    function setBetLimits(uint256 minBetAmount, uint256 maxBetAmount, uint256 maxPotentialPayout) external;
    function setBounties(uint256 batchSettlementBounty, uint256 refundBounty) external;
    function setMaxBlocksUntilWindow(uint256 maxBlocksUntilWindow) external;
    function updateTokenPerpEngine(address token, address newPerpEngine) external;
    
    // State
    function globalPaused() external view returns (bool);
    function tokenPaused(address token) external view returns (bool);
    function totalActiveCollateral() external view returns (uint256);
}
