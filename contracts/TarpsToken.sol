// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "./interfaces/ITarpsTreasury.sol";
import "./interfaces/ITarpsPriceOracle.sol";
import "./interfaces/IUniswapV2.sol";

/**
 * @title TarpsToken
 * @notice Meme token with asymmetric taxes and diamond hand rewards.
 *         Pairs with USDC on Uniswap V2 (fee-on-transfer compatible via
 *         swapExactTokensForTokensSupportingFeeOnTransferTokens).
 * @dev Tax Stage 0: 1% Buy / 20% Sell  →  Stage 1: 5% Buy / 5% Sell (at $10k TVL)
 */
contract TarpsToken is ERC20, AccessControl {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    ITarpsTreasury public immutable treasury;
    address public uniswapV2Pair;
    address public immutable usdc;
    address public immutable swapRouter; // Uniswap V2 Router02

    uint8 public taxStage; // 0 = 1%/20%, 1 = 5%/5%
    bool private poolSet;

    // Tax rates in basis points
    uint256 public constant STAGE0_BUY_TAX  = 100;  // 1%
    uint256 public constant STAGE0_SELL_TAX = 2000; // 20%
    uint256 public constant STAGE1_BUY_TAX  = 500;  // 5%
    uint256 public constant STAGE1_SELL_TAX = 500;  // 5%
    uint256 public constant BASIS_POINTS    = 10000;

    mapping(address => bool) public isTaxExempt;

    uint256 public collectedTaxes;
    uint256 public constant TAX_SWAP_THRESHOLD = 1000 * 10**18; // Swap when 1000 tokens accumulated

    // Pool volume tracking
    uint256 public totalVolumeUsdc; // Cumulative USDC volume (6 decimals)
    uint256 public buyCount;
    uint256 public sellCount;

    // TVL thresholds for dynamic swap slippage (USDC 6-dec)
    uint256 public constant SLIPPAGE_THRESHOLD_LOW  = 1_000 * 1e6;  // < $1k  → 50% tolerance
    uint256 public constant SLIPPAGE_THRESHOLD_HIGH = 10_000 * 1e6; // < $10k → 10%, else 5%

    bool private inSwap;

    event PoolSwap(bool indexed isBuy, uint256 tokenAmount, uint256 usdcAmount, uint160 sqrtPriceX96, uint256 timestamp);
    event TaxStageUpdated(uint8 newStage);
    event TaxesSwapped(uint256 tokenAmount, uint256 usdcAmount);
    event TaxSwapDeferred(uint256 tokenAmount);
    event TaxExemptionSet(address indexed account, bool exempt);

    modifier lockSwap() {
        inSwap = true;
        _;
        inSwap = false;
    }

    constructor(
        string memory name,
        string memory symbol,
        uint256 initialSupply,
        address _treasury,
        address _uniswapV2Pair,
        address _usdc,
        address _swapRouter
    ) ERC20(name, symbol) {
        require(_treasury != address(0), "Invalid treasury");
        require(_usdc != address(0), "Invalid USDC");
        require(_swapRouter != address(0), "Invalid swap router");

        treasury = ITarpsTreasury(_treasury);
        uniswapV2Pair = _uniswapV2Pair;
        usdc = _usdc;
        swapRouter = _swapRouter;
        poolSet = _uniswapV2Pair != address(0);

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);

        _mint(msg.sender, initialSupply);

        isTaxExempt[msg.sender]   = true;
        isTaxExempt[address(this)] = true;
        isTaxExempt[_treasury]    = true;
    }

    /**
     * @notice Set the Uniswap V2 pair address (can only be called once).
     */
    function setPoolAddress(address _pair) external onlyRole(ADMIN_ROLE) {
        require(!poolSet, "Pool already set");
        require(_pair != address(0), "Invalid pair");
        uniswapV2Pair = _pair;
        poolSet = true;
    }

    /**
     * @notice Override _update to implement tax logic and reward tracking.
     * @dev For V2, both buy and sell taxes are applied normally (amount - taxAmount
     *      transferred to recipient). Uniswap V2's
     *      swapExactTokensForTokensSupportingFeeOnTransferTokens checks the actual
     *      balance delta rather than exact amounts, so fee-on-transfer works correctly.
     */
    function _update(address from, address to, uint256 amount) internal virtual override {
        // Skip tax on mint/burn or during internal swap
        if (from == address(0) || to == address(0) || inSwap) {
            super._update(from, to, amount);
            return;
        }

        uint256 taxAmount = 0;
        bool isBuy  = from == uniswapV2Pair;
        bool isSell = to   == uniswapV2Pair;

        bool shouldTax = (isBuy  && !isTaxExempt[to])
                      || (isSell && !isTaxExempt[from]);

        if (shouldTax) {
            uint256 taxRate = _getTaxRate(isBuy);
            taxAmount = (amount * taxRate) / BASIS_POINTS;
            if (taxAmount > 0) {
                super._update(from, address(this), taxAmount);
                collectedTaxes += taxAmount;
            }
        }

        // Flag seller for rewards tracking
        if (isSell && from != address(this) && !isTaxExempt[from]) {
            treasury.flagAsSold(from, address(this));
        }

        // Transfer net amount. For V2 both buys and sells use (amount - taxAmount):
        //   sell → pair receives (amount - taxAmount), V2 router accounts for the delta.
        //   buy  → user receives (amount - taxAmount) as normal output-side tax.
        uint256 transferAmount = amount - taxAmount;
        super._update(from, to, transferAmount);

        // Update reward shares
        if (uniswapV2Pair != address(0)) {
            if (!isTaxExempt[from] && from != uniswapV2Pair) {
                treasury.updateShares(from, address(this), balanceOf(from));
            }
            if (!isTaxExempt[to] && to != uniswapV2Pair) {
                treasury.updateShares(to, address(this), balanceOf(to));
            }
        }

        // Don't auto-swap during AMM interactions. Swapping taxes while a buy/sell
        // is still moving through the pair can consume the in-flight swap input and
        // break the user's trade. Manual swap remains available for forced drains.
        if (collectedTaxes >= TAX_SWAP_THRESHOLD && !inSwap && !isBuy && !isSell) {
            _swapTaxesForUSDC();
        }

        // Track volume using V2 reserve-based spot price
        if ((isBuy || isSell) && uniswapV2Pair != address(0)) {
            uint256 swapTokenAmount = transferAmount; // what actually moved through the pair
            try IUniswapV2Pair(uniswapV2Pair).getReserves() returns (uint112 r0, uint112 r1, uint32) {
                if (r0 > 0 && r1 > 0) {
                    uint256 usdcAmount;
                    if (address(this) < usdc) {
                        // this is token0, USDC is token1
                        usdcAmount = swapTokenAmount * uint256(r1) / uint256(r0);
                    } else {
                        // USDC is token0, this is token1
                        usdcAmount = swapTokenAmount * uint256(r0) / uint256(r1);
                    }
                    totalVolumeUsdc += usdcAmount;
                    if (isBuy) { buyCount++; } else { sellCount++; }
                    // sqrtPriceX96 = 0 for V2 (field kept for event ABI compatibility)
                    emit PoolSwap(isBuy, swapTokenAmount, usdcAmount, 0, block.timestamp);
                }
            } catch {}
        }
    }

    function _getTaxRate(bool isBuy) internal view returns (uint256) {
        if (taxStage == 0) {
            return isBuy ? STAGE0_BUY_TAX : STAGE0_SELL_TAX;
        } else {
            return isBuy ? STAGE1_BUY_TAX : STAGE1_SELL_TAX;
        }
    }

    /**
     * @notice Swap accumulated tax tokens for USDC via Uniswap V2, send to treasury.
     * @dev Uses swapExactTokensForTokensSupportingFeeOnTransferTokens which handles
     *      fee-on-transfer tokens natively (checks balance delta instead of exact amounts).
     */
    function _swapTaxesForUSDC() internal lockSwap {
        uint256 tokenAmount = collectedTaxes;
        if (tokenAmount == 0 || uniswapV2Pair == address(0)) return;
        collectedTaxes = 0;

        _approve(address(this), swapRouter, tokenAmount);

        address[] memory path = new address[](2);
        path[0] = address(this);
        path[1] = usdc;

        uint256 minOut = _computeMinOut(tokenAmount);
        uint256 balanceBefore = IERC20(usdc).balanceOf(address(this));

        try IUniswapV2Router02(swapRouter).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            tokenAmount,
            minOut,
            path,
            address(this),
            block.timestamp
        ) {
            uint256 usdcAmount = IERC20(usdc).balanceOf(address(this)) - balanceBefore;
            if (usdcAmount > 0) {
                IERC20(usdc).approve(address(treasury), usdcAmount);
                treasury.distributeFees(address(this), usdcAmount);
            }
            emit TaxesSwapped(tokenAmount, usdcAmount);
        } catch {
            // Swap failed — restore taxes and reset approval, try next sell
            collectedTaxes = tokenAmount;
            _approve(address(this), swapRouter, 0);
            emit TaxSwapDeferred(tokenAmount);
        }
    }

    /**
     * @notice Compute minimum acceptable USDC output for a tax swap.
     * @dev Uses V2 reserves for spot price estimate + dynamic slippage tolerance.
     */
    function _computeMinOut(uint256 tokenAmount) internal view returns (uint256) {
        if (uniswapV2Pair == address(0)) return 0;
        try IUniswapV2Pair(uniswapV2Pair).getReserves() returns (uint112 r0, uint112 r1, uint32) {
            if (r0 == 0 || r1 == 0) return 0;

            uint256 expectedOut;
            uint256 poolUsdc;
            if (address(this) < usdc) {
                // this = token0, USDC = token1
                expectedOut = tokenAmount * uint256(r1) / uint256(r0);
                poolUsdc = uint256(r1);
            } else {
                // USDC = token0, this = token1
                expectedOut = tokenAmount * uint256(r0) / uint256(r1);
                poolUsdc = uint256(r0);
            }

            uint256 slippageBps;
            if (poolUsdc < SLIPPAGE_THRESHOLD_LOW) {
                slippageBps = 5000; // 50% — thin pool
            } else if (poolUsdc < SLIPPAGE_THRESHOLD_HIGH) {
                slippageBps = 1000; // 10% — growing pool
            } else {
                slippageBps = 500;  //  5% — mature pool
            }

            return expectedOut * (10000 - slippageBps) / 10000;
        } catch {
            return 0;
        }
    }

    /**
     * @notice Manual tax swap trigger (admin only).
     */
    function swapTaxesManually() external onlyRole(ADMIN_ROLE) {
        require(collectedTaxes > 0, "No taxes to swap");
        _swapTaxesForUSDC();
    }

    /**
     * @notice Set tax stage (called by Registry when TVL threshold reached).
     */
    function setTaxStage(uint8 _stage) external onlyRole(ADMIN_ROLE) {
        require(_stage <= 1, "Invalid stage");
        taxStage = _stage;
        emit TaxStageUpdated(_stage);
    }

    /**
     * @notice Set tax exemption for an address.
     */
    function setTaxExempt(address account, bool exempt) external onlyRole(ADMIN_ROLE) {
        isTaxExempt[account] = exempt;
        emit TaxExemptionSet(account, exempt);
    }

    /**
     * @notice Get current tax rates.
     */
    function getCurrentTaxRates() external view returns (uint256 buyTax, uint256 sellTax) {
        if (taxStage == 0) {
            return (STAGE0_BUY_TAX, STAGE0_SELL_TAX);
        } else {
            return (STAGE1_BUY_TAX, STAGE1_SELL_TAX);
        }
    }
}
