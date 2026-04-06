// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MockSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut) {
        // Simple 1:1 swap simulation for testing (ignoring fees and prices)
        // In reality, USDC has 6 decimals and tokens usually have 18.
        // We'll just return some USDC.
        
        IERC20(params.tokenIn).transferFrom(msg.sender, address(this), params.amountIn);
        
        // For testing purposes, we'll return 1/10^12 of the amount if tokenIn is 18 decimals and tokenOut is 6
        // But for simplicity in tests, let's just return a fixed amount or a scaled amount
        amountOut = params.amountIn / 1e12; 
        if (amountOut == 0 && params.amountIn > 0) amountOut = 1; // Minimum 1 unit
        
        IERC20(params.tokenOut).transfer(params.recipient, amountOut);
        
        return amountOut;
    }
}






