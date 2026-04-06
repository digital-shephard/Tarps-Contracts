// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ITarpsPerpEngine
 * @notice Interface for the Tap Trading liquidity pool
 */
interface ITarpsPerpEngine {
    // Core betting functions
    function getTotalBacking() external view returns (uint256);
    function payoutBetProfit(address user, uint256 amount) external;
    function receiveBetLoss(uint256 amount) external;
    
    // LP management (V2: ERC20 LP token instead of NFT)
    function setLPTokenAddress(address _lpTokenAddress) external;
    function updateLPValue() external;
    function grantBettingRole(address bettingContract) external;

    // Access control
    function ADMIN_ROLE() external view returns (bytes32);
    function DEFAULT_ADMIN_ROLE() external view returns (bytes32);
    function BETTING_ROLE() external view returns (bytes32);
    function grantRole(bytes32 role, address account) external;

    // View functions
    function availableLiquidity() external view returns (uint256);
    function cachedLPValue() external view returns (uint256);
    function lpTokenAddressSet() external view returns (bool);
    function isLPValueStale() external view returns (bool);
}
