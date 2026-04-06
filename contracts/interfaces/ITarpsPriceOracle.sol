// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITarpsPriceOracle {
    // Custom errors
    error InvalidPool();
    error InvalidInterval();
    error InsufficientCardinality(uint16 current, uint16 required);
    error TickTooNegative(int24 tick, int24 minSafe);
    error PriceCalculationFailed();
    error NotAUniswapV3Pool();
    
    // Events
    event TWAPIntervalUpdated(uint32 newInterval);
    
    /**
     * @notice Get TWAP price for a Uniswap V3 pool (raw, without decimal adjustment)
     * @param pool The Uniswap V3 pool address
     * @return price The TWAP price in WAD (1e18) - represents token1/token0
     */
    function getTWAP(address pool) external view returns (uint256 price);
    
    /**
     * @notice Get TWAP price normalized for token decimals
     * @param pool The Uniswap V3 pool address
     * @return price The TWAP price in WAD, adjusted for token decimal differences
     * @return token0 The token0 address
     * @return token1 The token1 address
     */
    function getTWAPNormalized(address pool) external view returns (
        uint256 price,
        address token0,
        address token1
    );
    
    /**
     * @notice Get instantaneous price from a pool (raw, without decimal adjustment)
     * @param pool The Uniswap V3 pool address
     * @return price The current price in WAD (1e18)
     */
    function getCurrentPrice(address pool) external view returns (uint256 price);
    
    /**
     * @notice Get instantaneous price normalized for token decimals
     * @param pool The Uniswap V3 pool address
     * @return price The current price in WAD, adjusted for token decimal differences
     * @return token0 The token0 address
     * @return token1 The token1 address
     */
    function getCurrentPriceNormalized(address pool) external view returns (
        uint256 price,
        address token0,
        address token1
    );
    
    /**
     * @notice Update TWAP interval
     * @param _interval New interval in seconds (min 60, max 3600)
     */
    function setTWAPInterval(uint32 _interval) external;
    
    /**
     * @notice Check if a pool has sufficient observation cardinality
     * @param pool The pool to check
     * @return observationIndex Current observation index
     * @return observationCardinality Current observation cardinality
     * @return isSufficient Whether cardinality is sufficient for TWAP
     */
    function checkObservationCardinality(address pool) external view returns (
        uint16 observationIndex,
        uint16 observationCardinality,
        bool isSufficient
    );
    
    /**
     * @notice Get the minimum safe tick value that won't cause underflow
     * @return The minimum safe tick
     */
    function getMinSafeTick() external pure returns (int24);
    
    /**
     * @notice Check if a tick value is safe (won't cause underflow)
     * @param tick The tick to check
     * @return Whether the tick is safe
     */
    function isTickSafe(int24 tick) external pure returns (bool);
    
    /**
     * @notice Get the current TWAP interval
     * @return The TWAP interval in seconds
     */
    function twapInterval() external view returns (uint32);
    
    /**
     * @notice Get the minimum required observation cardinality
     * @return The minimum cardinality
     */
    function MIN_OBSERVATION_CARDINALITY() external view returns (uint16);
    
    /**
     * @notice Get the minimum safe tick constant
     * @return The minimum safe tick value
     */
    function MIN_SAFE_TICK() external view returns (int24);
}
