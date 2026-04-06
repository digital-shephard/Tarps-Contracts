// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITarpsTokenFactory {
    struct TokenConfig {
        string name;
        string symbol;
        uint256 initialSupply;
    }
    
    function createToken(TokenConfig memory config, address bettingEngine)
        external
        returns (address token, address perpEngine, uint256 seedAmount);

    function setSeedLiquidityBps(uint256 _bps) external;
}

