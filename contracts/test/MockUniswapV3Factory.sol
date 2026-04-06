// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MockUniswapV3Factory
 * @notice Mock Uniswap V3 Factory for testing
 */
contract MockUniswapV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public pools;
    
    event PoolCreated(
        address indexed token0,
        address indexed token1,
        uint24 indexed fee,
        int24 tickSpacing,
        address pool
    );
    
    function getPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external view returns (address pool) {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return pools[token0][token1][fee];
    }
    
    function createPool(
        address tokenA,
        address tokenB,
        uint24 fee
    ) external returns (address pool) {
        require(tokenA != tokenB, "Identical tokens");
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0), "Zero address");
        require(pools[token0][token1][fee] == address(0), "Pool exists");
        
        // Deploy mock pool
        pool = address(new MockUniswapV3Pool(token0, token1, fee));
        pools[token0][token1][fee] = pool;
        
        emit PoolCreated(token0, token1, fee, _getTickSpacing(fee), pool);
    }
    
    function _getTickSpacing(uint24 fee) internal pure returns (int24) {
        if (fee == 500) return 10;
        if (fee == 3000) return 60;
        if (fee == 10000) return 200;
        return 60; // default
    }
}

contract MockUniswapV3Pool {
    address public token0;
    address public token1;
    uint24 public fee;
    
    uint160 public sqrtPriceX96;
    int24 public tick;
    uint16 public observationIndex;
    uint16 public observationCardinality;
    uint16 public observationCardinalityNext;
    
    bool public initialized;
    
    // Mock observation data
    int56 public tickCumulative;
    uint32 public lastObservationTime;
    
    constructor(address _token0, address _token1, uint24 _fee) {
        token0 = _token0;
        token1 = _token1;
        fee = _fee;
        observationCardinality = 100; // Default to 100 for testing
        observationCardinalityNext = 100;
        lastObservationTime = uint32(block.timestamp);
    }
    
    // Helper for testing - set observation cardinality
    function setObservationCardinality(uint16 _cardinality) external {
        observationCardinality = _cardinality;
        if (observationCardinalityNext < _cardinality) {
            observationCardinalityNext = _cardinality;
        }
    }
    
    function initialize(uint160 _sqrtPriceX96) external {
        require(!initialized, "Already initialized");
        sqrtPriceX96 = _sqrtPriceX96;
        // Simple tick calculation for testing
        tick = 0; // Simplified for mock
        initialized = true;
    }
    
    function increaseObservationCardinalityNext(uint16 _cardinalityNext) external {
        require(_cardinalityNext > observationCardinalityNext, "Invalid cardinality");
        observationCardinalityNext = _cardinalityNext;
    }
    
    function slot0()
        external
        view
        returns (
            uint160,
            int24,
            uint16,
            uint16,
            uint16,
            uint8,
            bool
        )
    {
        return (
            sqrtPriceX96,
            tick,
            observationIndex,
            observationCardinality,
            observationCardinalityNext,
            0, // feeProtocol
            true // unlocked
        );
    }
    
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        tickCumulatives = new int56[](secondsAgos.length);
        secondsPerLiquidityCumulativeX128s = new uint160[](secondsAgos.length);
        
        uint32 currentTime = uint32(block.timestamp);
        int56 currentTickCumulative = tickCumulative;
        
        // Update current tick cumulative based on time passed since last observation
        if (currentTime > lastObservationTime) {
            currentTickCumulative += int56(tick) * int56(uint56(currentTime - lastObservationTime));
        }
        
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            // Correct mock: return cumulative tick at the target time
            // At T (now), cumulative is currentTickCumulative. 
            // At T - secondsAgos[i], it was currentTickCumulative - (tick * secondsAgos[i])
            tickCumulatives[i] = currentTickCumulative - (int56(tick) * int56(uint56(secondsAgos[i])));
        }
    }
    
    // Helper for testing - set the tick
    function setTick(int24 _tick) external {
        // Update tickCumulative before changing tick
        uint32 currentTime = uint32(block.timestamp);
        if (lastObservationTime < currentTime) {
            int56 timeDelta = int56(uint56(currentTime - lastObservationTime));
            tickCumulative += tick * timeDelta;
            lastObservationTime = currentTime;
        }
        tick = _tick;
    }
    
    // Helper for testing - set sqrtPrice
    function setSqrtPriceX96(uint160 _sqrtPriceX96) external {
        sqrtPriceX96 = _sqrtPriceX96;
    }
}

