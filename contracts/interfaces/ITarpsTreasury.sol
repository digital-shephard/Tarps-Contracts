// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITarpsTreasury {
    function distributeFees(address token, uint256 amount) external;
    function flagAsSold(address user, address token) external;
    function updateShares(address user, address token, uint256 newBalance) external;
    function getPendingRewards(address user, address token) external view returns (uint256);
    function claimRewards(address[] calldata tokens) external;
    function withdrawUSDC(address to, uint256 amount) external;
    function grantDistributorRole(address account) external;
    function payKeeperBounty(address keeper, uint256 amount) external;
}


