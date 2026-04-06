// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IMockUniswapV3Pool {
    function initialize(uint160 sqrtPriceX96) external;
}

interface IMockUniswapV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
}

/**
 * @title MockNonfungiblePositionManager
 * @notice Mock Uniswap V3 NFT Position Manager for testing
 */
contract MockNonfungiblePositionManager {
    address public factory;
    uint256 public nextTokenId = 1;

    constructor() {
        // No factory needed for basic tests - can be set later if needed
    }
    
    function setFactory(address _factory) external {
        factory = _factory;
    }

    function createAndInitializePoolIfNecessary(
        address tokenA,
        address tokenB,
        uint24 fee,
        uint160 sqrtPriceX96
    ) external returns (address pool) {
        require(factory != address(0), "Factory not set");
        pool = IMockUniswapV3Factory(factory).getPool(tokenA, tokenB, fee);
        if (pool == address(0)) {
            pool = IMockUniswapV3Factory(factory).createPool(tokenA, tokenB, fee);
            IMockUniswapV3Pool(pool).initialize(sqrtPriceX96);
        }
        return pool;
    }
    
    struct Position {
        uint96 nonce;
        address operator;
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint256 feeGrowthInside0LastX128;
        uint256 feeGrowthInside1LastX128;
        uint128 tokensOwed0;
        uint128 tokensOwed1;
    }
    
    mapping(uint256 => Position) internal _positions;
    mapping(uint256 => address) public ownerOf;
    
    event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    
    // Test helper: Set owner of a token
    function setOwnerOf(uint256 tokenId, address owner) external {
        ownerOf[tokenId] = owner;
    }
    
    // Test helper: Set position data
    function setPosition(
        uint256 tokenId,
        address token0,
        address token1,
        uint24 fee,
        uint128 liquidity
    ) external {
        _positions[tokenId] = Position({
            nonce: 0,
            operator: address(0),
            token0: token0,
            token1: token1,
            fee: fee,
            tickLower: -887220,
            tickUpper: 887220,
            liquidity: liquidity,
            feeGrowthInside0LastX128: 0,
            feeGrowthInside1LastX128: 0,
            tokensOwed0: 0,
            tokensOwed1: 0
        });
    }
    
    // Return position in the full format expected by Uniswap V3
    function positions(uint256 tokenId)
        external
        view
        returns (
            uint96 nonce,
            address operator,
            address token0,
            address token1,
            uint24 fee,
            int24 tickLower,
            int24 tickUpper,
            uint128 liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        )
    {
        Position memory pos = _positions[tokenId];
        return (
            pos.nonce,
            pos.operator,
            pos.token0,
            pos.token1,
            pos.fee,
            pos.tickLower,
            pos.tickUpper,
            pos.liquidity,
            pos.feeGrowthInside0LastX128,
            pos.feeGrowthInside1LastX128,
            pos.tokensOwed0,
            pos.tokensOwed1
        );
    }
    
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }
    
    function mint(MintParams calldata params)
        external
        payable
        returns (
            uint256 tokenId,
            uint128 liquidity,
            uint256 amount0,
            uint256 amount1
        )
    {
        require(params.deadline >= block.timestamp, "Expired");
        require(params.recipient != address(0), "Invalid recipient");
        
        // Transfer tokens from sender
        if (params.amount0Desired > 0) {
            IERC20(params.token0).transferFrom(msg.sender, address(this), params.amount0Desired);
        }
        if (params.amount1Desired > 0) {
            IERC20(params.token1).transferFrom(msg.sender, address(this), params.amount1Desired);
        }
        
        tokenId = nextTokenId++;
        liquidity = uint128(params.amount0Desired + params.amount1Desired); // Simplified
        amount0 = params.amount0Desired;
        amount1 = params.amount1Desired;
        
        _positions[tokenId] = Position({
            nonce: 0,
            operator: address(0),
            token0: params.token0,
            token1: params.token1,
            fee: params.fee,
            tickLower: params.tickLower,
            tickUpper: params.tickUpper,
            liquidity: liquidity,
            feeGrowthInside0LastX128: 0,
            feeGrowthInside1LastX128: 0,
            tokensOwed0: 0,
            tokensOwed1: 0
        });
        
        ownerOf[tokenId] = params.recipient;
        
        return (tokenId, liquidity, amount0, amount1);
    }
    
    struct IncreaseLiquidityParams {
        uint256 tokenId;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }
    
    function increaseLiquidity(IncreaseLiquidityParams calldata params)
        external
        payable
        returns (
            uint128 liquidity,
            uint256 amount0,
            uint256 amount1
        )
    {
        require(params.deadline >= block.timestamp, "Expired");
        
        Position storage position = _positions[params.tokenId];
        
        // Transfer tokens (handle single-sided adds)
        if (params.amount0Desired > 0 && position.token0 != address(0)) {
            IERC20(position.token0).transferFrom(msg.sender, address(this), params.amount0Desired);
        }
        if (params.amount1Desired > 0 && position.token1 != address(0)) {
            IERC20(position.token1).transferFrom(msg.sender, address(this), params.amount1Desired);
        }
        
        liquidity = uint128(params.amount0Desired + params.amount1Desired);
        amount0 = params.amount0Desired;
        amount1 = params.amount1Desired;
        
        position.liquidity += liquidity;
        
        emit IncreaseLiquidity(params.tokenId, liquidity, amount0, amount1);
        
        return (liquidity, amount0, amount1);
    }
    
    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }
    
    function decreaseLiquidity(DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1)
    {
        require(params.deadline >= block.timestamp, "Expired");
        require(_positions[params.tokenId].liquidity >= params.liquidity, "Insufficient liquidity");
        
        Position storage position = _positions[params.tokenId];
        position.liquidity -= params.liquidity;
        
        // Simplified amounts - split liquidity 50/50
        amount0 = uint256(params.liquidity) / 2;
        amount1 = uint256(params.liquidity) / 2;
        
        // Track owed tokens for collect
        position.tokensOwed0 += uint128(amount0);
        position.tokensOwed1 += uint128(amount1);
        
        emit DecreaseLiquidity(params.tokenId, params.liquidity, amount0, amount1);
        
        return (amount0, amount1);
    }
    
    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }
    
    function collect(CollectParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1)
    {
        Position storage position = _positions[params.tokenId];
        
        // Calculate actual amounts to collect
        amount0 = params.amount0Max < position.tokensOwed0 ? params.amount0Max : position.tokensOwed0;
        amount1 = params.amount1Max < position.tokensOwed1 ? params.amount1Max : position.tokensOwed1;
        
        // Clear owed amounts
        if (amount0 > 0) {
            position.tokensOwed0 -= uint128(amount0);
            // Only transfer if we have balance
            if (IERC20(position.token0).balanceOf(address(this)) >= amount0) {
                IERC20(position.token0).transfer(params.recipient, amount0);
            } else {
                amount0 = 0;
            }
        }
        if (amount1 > 0) {
            position.tokensOwed1 -= uint128(amount1);
            if (IERC20(position.token1).balanceOf(address(this)) >= amount1) {
                IERC20(position.token1).transfer(params.recipient, amount1);
            } else {
                amount1 = 0;
            }
        }
        
        return (amount0, amount1);
    }
    
    function safeTransferFrom(
        address from,
        address to,
        uint256 tokenId
    ) external {
        require(ownerOf[tokenId] == from, "Not owner");
        ownerOf[tokenId] = to;
    }
    
    function safeTransferFrom(
        address from,
        address to,
        uint256 tokenId,
        bytes calldata
    ) external {
        require(ownerOf[tokenId] == from, "Not owner");
        ownerOf[tokenId] = to;
    }
}
