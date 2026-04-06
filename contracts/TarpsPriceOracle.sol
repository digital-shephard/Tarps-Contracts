// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "./interfaces/IUniswapV2.sol";

/**
 * @title TarpsPriceOracle
 * @notice Price oracle wrapping Uniswap V2 pair reserves.
 * @dev Returns spot price as WAD (1e18 = 1.0). Both getTWAP and getCurrentPrice
 *      return the same reserve-based spot price — V2 has no native on-chain TWAP
 *      queryable at arbitrary past timestamps. Historical TWAP for bet settlement
 *      is handled separately in TarpsBetting via cumulative price checkpoints.
 *
 *      Price formula (all Tarps tokens are 18-dec paired with 6-dec USDC):
 *        if meme token is token0: price_wad = reserve1 * 1e30 / reserve0
 *        if meme token is token1: price_wad = reserve0 * 1e30 / reserve1
 *      where 1e30 = 1e18 (WAD) * 1e12 (decimal normalizer for 18-6 dec diff).
 */
contract TarpsPriceOracle is AccessControl {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    address public immutable usdc;

    // Kept for ABI/storage compatibility with previous deployments (unused in V2)
    uint32 public twapInterval = 60;

    error InvalidPool();
    error NotAUniswapV2Pair();

    event TWAPIntervalUpdated(uint32 newInterval);

    constructor(address _usdc) {
        require(_usdc != address(0), "Invalid USDC");
        usdc = _usdc;
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
    }

    /**
     * @notice Get price from a Uniswap V2 pair.
     * @param pair The V2 pair address (token / USDC)
     * @return price USDC per meme token, denominated in WAD (1e18 = $1.00)
     */
    function getTWAP(address pair) external view returns (uint256 price) {
        return _getPairPrice(pair);
    }

    /**
     * @notice Get instantaneous spot price from a Uniswap V2 pair.
     * @param pair The V2 pair address
     * @return price USDC per meme token in WAD
     */
    function getCurrentPrice(address pair) external view returns (uint256 price) {
        return _getPairPrice(pair);
    }

    /**
     * @notice Internal price calculation from V2 reserves.
     * @dev Identifies USDC by comparing token0 address to the stored USDC address.
     *      All Tarps tokens have 18 decimals; USDC has 6 decimals.
     *      Combined WAD + decimal normalizer = 1e18 * 10^(18-6) = 1e30.
     */
    function _getPairPrice(address pair) internal view returns (uint256) {
        if (pair == address(0)) revert InvalidPool();

        uint112 r0;
        uint112 r1;
        try IUniswapV2Pair(pair).getReserves() returns (uint112 _r0, uint112 _r1, uint32) {
            r0 = _r0;
            r1 = _r1;
        } catch {
            revert NotAUniswapV2Pair();
        }

        if (r0 == 0 || r1 == 0) revert InvalidPool();

        address token0 = IUniswapV2Pair(pair).token0();

        if (token0 == usdc) {
            // USDC is token0 (6 dec), meme token is token1 (18 dec)
            // price = (r0 / 1e6) / (r1 / 1e18) * 1e18  [WAD]
            //       = r0 * 1e30 / r1
            return uint256(r0) * 1e30 / uint256(r1);
        } else {
            // Meme token is token0 (18 dec), USDC is token1 (6 dec)
            // price = (r1 / 1e6) / (r0 / 1e18) * 1e18  [WAD]
            //       = r1 * 1e30 / r0
            return uint256(r1) * 1e30 / uint256(r0);
        }
    }

    /**
     * @notice No-op kept for ABI compatibility (V2 uses spot price, not configurable TWAP).
     */
    function setTWAPInterval(uint32 _interval) external onlyRole(ADMIN_ROLE) {
        twapInterval = _interval;
        emit TWAPIntervalUpdated(_interval);
    }

    /**
     * @notice Check if an address is a valid V2 pair with reserves.
     */
    function checkPool(address pair) external view returns (bool valid, uint112 r0, uint112 r1) {
        if (pair == address(0)) return (false, 0, 0);
        try IUniswapV2Pair(pair).getReserves() returns (uint112 _r0, uint112 _r1, uint32) {
            valid = _r0 > 0 && _r1 > 0;
            r0 = _r0;
            r1 = _r1;
        } catch {
            valid = false;
        }
    }
}
