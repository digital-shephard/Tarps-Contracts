// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/**
 * @title TarpsBettingProxy
 * @notice UUPS Proxy for TarpsBetting - allows upgrades via EIP-1822
 * @dev This proxy will be deployed once and used by all tokens
 */
contract TarpsBettingProxy is ERC1967Proxy {
    constructor(
        address implementation,
        bytes memory _data
    ) ERC1967Proxy(implementation, _data) {}
}







