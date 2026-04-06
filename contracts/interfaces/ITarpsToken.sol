// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface ITarpsToken is IERC20 {
    function setTaxStage(uint8 _stage) external;
    function setTaxExempt(address account, bool exempt) external;
    function setPoolAddress(address _pool) external;
    function getCurrentTaxRates() external view returns (uint256 buyTax, uint256 sellTax);
    function ADMIN_ROLE() external view returns (bytes32);
    function DEFAULT_ADMIN_ROLE() external view returns (bytes32);
    function grantRole(bytes32 role, address account) external;
}


