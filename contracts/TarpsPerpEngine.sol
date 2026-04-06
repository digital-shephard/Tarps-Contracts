// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/ITarpsTreasury.sol";
import "./interfaces/ITarpsPriceOracle.sol";
import "./interfaces/IUniswapV2.sol";

/**
 * @title TarpsPerpEngine
 * @notice Liquidity pool backing for Tap Trading (TarpsBetting).
 * @dev Manages a Uniswap V2 LP position and handles payouts/losses from the
 *      betting contract. LP is held as ERC20 LP tokens (not V3 NFT).
 */
contract TarpsPerpEngine is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE   = keccak256("ADMIN_ROLE");
    bytes32 public constant BETTING_ROLE = keccak256("BETTING_ROLE");

    IERC20 public immutable token;
    IERC20 public immutable usdc;
    ITarpsTreasury public immutable treasury;
    ITarpsPriceOracle public immutable oracle;
    address public immutable pool;        // Uniswap V2 pair address
    address public immutable uniswapV2Router;

    // ERC20 LP token (the V2 pair itself is the LP token)
    address public lpTokenAddress;
    bool public lpTokenAddressSet;

    uint256 public availableLiquidity;

    // Cached LP value in USDC (6 decimals), updated periodically
    uint256 public cachedLPValue;
    uint256 public lastLPValueUpdate;
    uint256 public constant LP_VALUE_STALENESS = 1 hours;

    uint256 public maxSlippageBps = 500; // 5% default
    uint256 public constant BASIS_POINTS = 10000;

    uint256 public compoundThreshold = 1000 * 10**6; // $1000 USDC — threshold for auto-compound

    bool public paused;

    event LPTokenAddressSet(address indexed lpToken, address indexed pool);
    event LiquidityAdded(uint256 amount);
    event LiquidityRemoved(uint256 lpBurned, uint256 usdcReceived);
    event BetPayout(address indexed user, uint256 amount);
    event BetProfitReceived(uint256 amount);
    event LPValueUpdated(uint256 newValue);
    event SlippageUpdated(uint256 newSlippageBps);
    event CompoundThresholdUpdated(uint256 newThreshold);
    event Paused(bool isPaused);
    event EmergencyWithdraw(address indexed to, uint256 amount);

    error InvalidAddress();
    error LPTokenAlreadySet();
    error LPTokenNotSet();
    error WrongPool();
    error NotLPOwner();
    error InvalidAmount();
    error InsufficientLiquidity();
    error SlippageExceeded();
    error ContractPaused();

    constructor(
        address _token,
        address _usdc,
        address _treasury,
        address _oracle,
        address _pool,
        address _uniswapV2Router
    ) {
        if (_token          == address(0)) revert InvalidAddress();
        if (_usdc           == address(0)) revert InvalidAddress();
        if (_treasury       == address(0)) revert InvalidAddress();
        if (_oracle         == address(0)) revert InvalidAddress();
        if (_pool           == address(0)) revert InvalidAddress();
        if (_uniswapV2Router == address(0)) revert InvalidAddress();

        token           = IERC20(_token);
        usdc            = IERC20(_usdc);
        treasury        = ITarpsTreasury(_treasury);
        oracle          = ITarpsPriceOracle(_oracle);
        pool            = _pool;
        uniswapV2Router = _uniswapV2Router;

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    // ============================================
    // BETTING CONTRACT INTERFACE
    // ============================================

    function getTotalBacking() public view returns (uint256) {
        return cachedLPValue + availableLiquidity;
    }

    function payoutBetProfit(address user, uint256 amount)
        external onlyRole(BETTING_ROLE) nonReentrant whenNotPaused
    {
        if (amount == 0) revert InvalidAmount();
        if (user == address(0)) revert InvalidAddress();

        if (availableLiquidity >= amount) {
            availableLiquidity -= amount;
            usdc.safeTransfer(user, amount);
        } else {
            uint256 fromAvailable = availableLiquidity;
            uint256 needed = amount - fromAvailable;
            availableLiquidity = 0;

            uint256 fromLP = _withdrawUSDCFromLP(needed);
            uint256 totalPayout = fromAvailable + fromLP;

            if (totalPayout < amount) {
                // Insufficient liquidity — pay what we can
                usdc.safeTransfer(user, totalPayout);
                emit BetPayout(user, totalPayout);
                return;
            }

            usdc.safeTransfer(user, amount);
        }

        emit BetPayout(user, amount);
    }

    function receiveBetLoss(uint256 amount)
        external onlyRole(BETTING_ROLE) nonReentrant whenNotPaused
    {
        if (amount == 0) revert InvalidAmount();

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        availableLiquidity += amount;

        // Auto-compound to LP when threshold reached
        if (availableLiquidity >= compoundThreshold && lpTokenAddressSet) {
            _addLiquidityToLP(availableLiquidity);
        }

        emit BetProfitReceived(amount);
    }

    // ============================================
    // LP MANAGEMENT
    // ============================================

    /**
     * @notice Set the V2 LP token address that backs this engine.
     * @dev Can only be called once. Called by TarpsTokenFactory after adding liquidity.
     *      The LP token address is the V2 pair address itself (ERC20).
     * @param _lpTokenAddress The Uniswap V2 pair address (ERC20 LP token)
     */
    function setLPTokenAddress(address _lpTokenAddress) external onlyRole(ADMIN_ROLE) {
        if (lpTokenAddressSet) revert LPTokenAlreadySet();
        if (_lpTokenAddress == address(0)) revert InvalidAddress();

        // Verify this contract holds some LP tokens
        uint256 balance = IERC20(_lpTokenAddress).balanceOf(address(this));
        if (balance == 0) revert NotLPOwner();

        // Verify the LP token is for the correct pool
        if (_lpTokenAddress != pool) revert WrongPool();

        lpTokenAddress  = _lpTokenAddress;
        lpTokenAddressSet = true;

        _updateLPValue();

        emit LPTokenAddressSet(_lpTokenAddress, pool);
    }

    function updateLPValue() external {
        _updateLPValue();
    }

    /**
     * @notice Manually override cached pool TVL (admin-only).
     */
    function updatePoolTVL(uint256 tvl) external onlyRole(ADMIN_ROLE) {
        cachedLPValue = tvl;
        lastLPValueUpdate = block.timestamp;
        emit LPValueUpdated(tvl);
    }

    /**
     * @notice Update LP value using V2 reserve math.
     * @dev LP value = 2 * USDC_reserve * (our_LP_balance / total_LP_supply)
     *      This is exact for V2 constant-product pools.
     */
    function _updateLPValue() internal {
        if (!lpTokenAddressSet) {
            cachedLPValue = 0;
            lastLPValueUpdate = block.timestamp;
            return;
        }

        uint256 lpBalance     = IERC20(lpTokenAddress).balanceOf(address(this));
        uint256 lpTotalSupply = IERC20(lpTokenAddress).totalSupply();

        if (lpBalance == 0 || lpTotalSupply == 0) {
            cachedLPValue = 0;
        } else {
            try IUniswapV2Pair(pool).getReserves() returns (uint112 r0, uint112 r1, uint32) {
                // Get USDC reserve
                uint256 usdcReserve = address(token) < address(usdc)
                    ? uint256(r1)  // token = token0, USDC = token1
                    : uint256(r0); // USDC = token0, token = token1

                // LP value = 2 * usdcReserve * (lpBalance / lpTotalSupply)
                cachedLPValue = 2 * usdcReserve * lpBalance / lpTotalSupply;
            } catch {
                cachedLPValue = 0;
            }
        }

        lastLPValueUpdate = block.timestamp;
        emit LPValueUpdated(cachedLPValue);
    }

    /**
     * @notice Add available USDC liquidity to the V2 LP.
     * @dev Swaps half of the USDC for token first, then adds both to the pair.
     *      This single-sided-to-double-sided approach has some price impact.
     */
    function addLiquidityToLP(uint256 amount) external onlyRole(ADMIN_ROLE) nonReentrant {
        _addLiquidityToLP(amount);
    }

    function _addLiquidityToLP(uint256 amount) internal {
        if (amount == 0 || amount > availableLiquidity) revert InvalidAmount();
        if (!lpTokenAddressSet) revert LPTokenNotSet();

        availableLiquidity -= amount;

        // Swap half of USDC for token
        uint256 halfUsdc = amount / 2;
        uint256 tokenReceived = _swapUSDCForToken(halfUsdc);

        if (tokenReceived == 0) {
            // Swap failed — return USDC to available liquidity
            availableLiquidity += amount;
            return;
        }

        // Add liquidity with what we have
        uint256 remainingUsdc = amount - halfUsdc;
        usdc.forceApprove(uniswapV2Router, remainingUsdc);
        token.forceApprove(uniswapV2Router, tokenReceived);

        try IUniswapV2Router02(uniswapV2Router).addLiquidity(
            address(token),
            address(usdc),
            tokenReceived,
            remainingUsdc,
            0, // accept any token slippage
            0, // accept any USDC slippage
            address(this),
            block.timestamp
        ) returns (uint256, uint256 usdcUsed, uint256) {
            // Any leftover USDC goes back to available
            if (usdcUsed < remainingUsdc) {
                availableLiquidity += remainingUsdc - usdcUsed;
            }
            _updateLPValue();
            emit LiquidityAdded(amount);
        } catch {
            // addLiquidity failed — restore everything
            availableLiquidity += amount;
        }
    }

    function removeLiquidityFromLP(uint256 lpAmount) external onlyRole(ADMIN_ROLE) nonReentrant returns (uint256 usdcReceived) {
        if (!lpTokenAddressSet) revert LPTokenNotSet();

        usdcReceived = _removeLiquidity(lpAmount);
        availableLiquidity += usdcReceived;
        _updateLPValue();

        emit LiquidityRemoved(lpAmount, usdcReceived);
    }

    /**
     * @notice Withdraw USDC from LP to cover a payout.
     */
    function _withdrawUSDCFromLP(uint256 amountNeeded) internal returns (uint256) {
        if (!lpTokenAddressSet) return 0;

        uint256 lpBalance = IERC20(lpTokenAddress).balanceOf(address(this));
        if (lpBalance == 0) return 0;

        uint256 backing = getTotalBacking();
        if (backing == 0) return 0;

        // Add 10% buffer for price impact
        uint256 adjustedNeeded = (amountNeeded * 110) / 100;
        uint256 lpToRemove = (adjustedNeeded * lpBalance) / backing;
        if (lpToRemove > lpBalance) lpToRemove = lpBalance;

        return _removeLiquidity(lpToRemove);
    }

    /**
     * @notice Burn LP tokens and convert everything to USDC.
     */
    function _removeLiquidity(uint256 lpAmount) internal returns (uint256 usdcReceived) {
        if (lpAmount == 0) return 0;

        IERC20(lpTokenAddress).forceApprove(uniswapV2Router, lpAmount);

        try IUniswapV2Router02(uniswapV2Router).removeLiquidity(
            address(token),
            address(usdc),
            lpAmount,
            0,
            0,
            address(this),
            block.timestamp
        ) returns (uint256 tokenOut, uint256 usdcOut) {
            usdcReceived = usdcOut;
            if (tokenOut > 0) {
                usdcReceived += _swapTokenForUSDC(tokenOut);
            }
        } catch {
            usdcReceived = 0;
        }
    }

    /**
     * @notice Swap token for USDC using V2 fee-on-transfer safe route.
     * @dev Uses balance delta to measure actual output (handles our own sell tax).
     */
    function _swapTokenForUSDC(uint256 amountIn) internal returns (uint256 amountOut) {
        if (amountIn == 0) return 0;

        token.forceApprove(uniswapV2Router, amountIn);

        address[] memory path = new address[](2);
        path[0] = address(token);
        path[1] = address(usdc);

        // Estimate expected output for slippage protection
        uint256 minOut = 0;
        try oracle.getTWAP(pool) returns (uint256 price) {
            if (price > 0) {
                uint256 expectedOut = (amountIn * price) / 1e18; // price is USDC/token in WAD
                // Normalize: expectedOut is in token_18dec units * WAD_18dec, convert to USDC_6dec
                // Actually oracle.getTWAP returns WAD price where 1e18 = 1 USDC
                // amountIn is in token_18dec, price is in USDC_WAD (1e18=1USDC)
                // expectedOut = amountIn (18dec) * price (WAD) / 1e18 ... that gives 18dec USDC
                // Need to convert: USDC_6dec = USDC_18dec / 1e12
                expectedOut = expectedOut / 1e12;
                minOut = expectedOut * (BASIS_POINTS - maxSlippageBps) / BASIS_POINTS;
            }
        } catch {}

        uint256 balanceBefore = usdc.balanceOf(address(this));

        try IUniswapV2Router02(uniswapV2Router).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amountIn,
            minOut,
            path,
            address(this),
            block.timestamp
        ) {
            amountOut = usdc.balanceOf(address(this)) - balanceBefore;
        } catch {
            amountOut = 0;
        }
    }

    /**
     * @notice Swap USDC for token (used when adding single-sided USDC liquidity).
     */
    function _swapUSDCForToken(uint256 usdcIn) internal returns (uint256 tokenOut) {
        if (usdcIn == 0) return 0;

        usdc.forceApprove(uniswapV2Router, usdcIn);

        address[] memory path = new address[](2);
        path[0] = address(usdc);
        path[1] = address(token);

        uint256 balanceBefore = token.balanceOf(address(this));

        try IUniswapV2Router02(uniswapV2Router).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            usdcIn,
            0,
            path,
            address(this),
            block.timestamp
        ) {
            tokenOut = token.balanceOf(address(this)) - balanceBefore;
        } catch {
            tokenOut = 0;
        }
    }

    // ============================================
    // ADMIN FUNCTIONS
    // ============================================

    function grantBettingRole(address bettingContract) external onlyRole(ADMIN_ROLE) {
        if (bettingContract == address(0)) revert InvalidAddress();
        _grantRole(BETTING_ROLE, bettingContract);
    }

    function revokeBettingRole(address bettingContract) external onlyRole(ADMIN_ROLE) {
        _revokeRole(BETTING_ROLE, bettingContract);
    }

    function setMaxSlippage(uint256 newSlippageBps) external onlyRole(ADMIN_ROLE) {
        require(newSlippageBps <= 1000, "Slippage too high");
        maxSlippageBps = newSlippageBps;
        emit SlippageUpdated(newSlippageBps);
    }

    function setCompoundThreshold(uint256 newThreshold) external onlyRole(ADMIN_ROLE) {
        compoundThreshold = newThreshold;
        emit CompoundThresholdUpdated(newThreshold);
    }

    function setPaused(bool _paused) external onlyRole(ADMIN_ROLE) {
        paused = _paused;
        emit Paused(_paused);
    }

    function emergencyWithdraw(address to) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 amount = availableLiquidity;
        availableLiquidity = 0;
        if (amount > 0) {
            usdc.safeTransfer(to, amount);
        }
        emit EmergencyWithdraw(to, amount);
    }

    function rescueTokens(address tokenAddress, uint256 amount, address to) external onlyRole(ADMIN_ROLE) {
        require(tokenAddress != address(usdc),   "Cannot rescue USDC");
        require(tokenAddress != address(token),  "Cannot rescue token");
        require(tokenAddress != lpTokenAddress,  "Cannot rescue LP token");
        if (to == address(0)) revert InvalidAddress();
        IERC20(tokenAddress).safeTransfer(to, amount);
    }

    // ============================================
    // VIEW FUNCTIONS
    // ============================================

    function isLPValueStale() external view returns (bool) {
        return block.timestamp > lastLPValueUpdate + LP_VALUE_STALENESS;
    }

    function getLPLiquidity() external view returns (uint256) {
        if (!lpTokenAddressSet) return 0;
        return IERC20(lpTokenAddress).balanceOf(address(this));
    }

    function getState() external view returns (
        uint256 _availableLiquidity,
        uint256 _cachedLPValue,
        uint256 _totalBacking,
        uint256 _lastUpdate,
        bool    _paused,
        bool    _lpSet
    ) {
        return (
            availableLiquidity,
            cachedLPValue,
            getTotalBacking(),
            lastLPValueUpdate,
            paused,
            lpTokenAddressSet
        );
    }
}
