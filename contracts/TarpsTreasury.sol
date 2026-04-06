// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/**
 * @title TarpsTreasury
 * @notice The Global Ledger & Reward Hub - Manages all fee distribution and holder rewards
 * @dev Fee Distribution: 40% Platform Treasury, 40% Holder Rewards, 15% Seed Contributors, 5% $TARPS Buyback
 */
contract TarpsTreasury is AccessControlUpgradeable, ReentrancyGuardUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant DISTRIBUTOR_ROLE = keccak256("DISTRIBUTOR_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    
    IERC20 public usdc;
    
    // Fee split percentages (basis points)
    uint256 public constant PLATFORM_SHARE = 2000;   // 20% dev wallet
    uint256 public constant SEED_FUND_SHARE = 6500;  // 65% seed fund (funds token launches)
    uint256 public constant HOLDER_SHARE = 1000;     // 10% holder rewards
    uint256 public constant TARPS_SHARE = 500;       // 5% buyback
    uint256 public constant BASIS_POINTS = 10000;

    address public platformTreasury;
    address public tarpsToken;

    // Dedicated seed fund balance — used exclusively for token launch liquidity
    uint256 public seedFund;
    
    // Reward accounting per token
    mapping(address => uint256) public rewardPerShare; // token => accumulated reward per share
    mapping(address => uint256) public totalShares; // token => total shares for reward calculation
    mapping(address => mapping(address => uint256)) public userRewardDebt; // token => user => debt
    mapping(address => mapping(address => uint256)) public userShares; // token => user => shares
    mapping(address => mapping(address => bool)) public hasSold; // token => user => sold flag
    
    // Total fees collected per token
    mapping(address => uint256) public totalFeesCollected;
    
    event FeesDistributed(
        address indexed token,
        uint256 total,
        uint256 platform,
        uint256 seedFundAmount,
        uint256 holders,
        uint256 tarps
    );
    event SeedFundDeposited(address indexed depositor, uint256 amount);
    event UserFlaggedAsSold(address indexed token, address indexed user);
    event RewardsClaimed(address indexed user, address indexed token, uint256 amount);
    event SharesUpdated(address indexed token, address indexed user, uint256 shares);
    
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() { _disableInitializers(); }

    function initialize(
        address _usdc,
        address _platformTreasury,
        address _tarpsToken
    ) public initializer {
        __AccessControl_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        require(_usdc != address(0), "Invalid USDC");
        require(_platformTreasury != address(0), "Invalid platform treasury");

        usdc = IERC20(_usdc);
        platformTreasury = _platformTreasury;
        tarpsToken = _tarpsToken;

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
        _grantRole(UPGRADER_ROLE, msg.sender);
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
    
    /**
     * @notice Distribute fees according to the 40/40/15/5 split
     * @param token The token generating the fees
     * @param amount Total fee amount in USDC
     */
    function distributeFees(address token, uint256 amount) external onlyRole(DISTRIBUTOR_ROLE) {
        require(amount > 0, "No fees to distribute");
        
        uint256 platformAmount  = (amount * PLATFORM_SHARE)   / BASIS_POINTS;
        uint256 seedFundAmount  = (amount * SEED_FUND_SHARE)  / BASIS_POINTS;
        uint256 holderAmount    = (amount * HOLDER_SHARE)     / BASIS_POINTS;
        uint256 tarpsAmount     = amount - platformAmount - seedFundAmount - holderAmount;

        // 20% → dev wallet (direct transfer)
        usdc.safeTransferFrom(msg.sender, platformTreasury, platformAmount);

        // 65% → seed fund (stays in contract, tracked separately)
        usdc.safeTransferFrom(msg.sender, address(this), seedFundAmount);
        seedFund += seedFundAmount;

        // 10% → holder rewards (stays in contract, distributed per share)
        usdc.safeTransferFrom(msg.sender, address(this), holderAmount);
        if (totalShares[token] > 0) {
            rewardPerShare[token] += (holderAmount * 1e18) / totalShares[token];
        }

        // 5% → TARPS buyback (direct transfer, or fold into platform if not set)
        if (tarpsToken != address(0)) {
            usdc.safeTransferFrom(msg.sender, tarpsToken, tarpsAmount);
        } else {
            usdc.safeTransferFrom(msg.sender, platformTreasury, tarpsAmount);
        }

        totalFeesCollected[token] += amount;

        emit FeesDistributed(token, amount, platformAmount, seedFundAmount, holderAmount, tarpsAmount);
    }
    
    /**
     * @notice Flag a user as having sold, permanently disqualifying them from rewards for this token
     * @param user The user who sold
     * @param token The token they sold
     */
    function flagAsSold(address user, address token) external onlyRole(DISTRIBUTOR_ROLE) {
        if (!hasSold[token][user]) {
            hasSold[token][user] = true;
            
            // Remove their shares from the pool
            uint256 shares = userShares[token][user];
            if (shares > 0) {
                totalShares[token] -= shares;
                userShares[token][user] = 0;
            }
            
            emit UserFlaggedAsSold(token, user);
        }
    }
    
    /**
     * @notice Update user's share count (called when balance changes)
     * @param user The user
     * @param token The token
     * @param newBalance The user's new token balance
     */
    function updateShares(address user, address token, uint256 newBalance) external onlyRole(DISTRIBUTOR_ROLE) {
        if (hasSold[token][user]) {
            return; // User has sold, no rewards
        }
        
        uint256 currentShares = userShares[token][user];
        
        // Claim pending rewards before updating shares
        if (currentShares > 0) {
            uint256 pending = _getPendingRewards(token, user);
            if (pending > 0) {
                userRewardDebt[token][user] += pending;
            }
        }
        
        // Update shares
        totalShares[token] = totalShares[token] - currentShares + newBalance;
        userShares[token][user] = newBalance;
        userRewardDebt[token][user] = (newBalance * rewardPerShare[token]) / 1e18;
        
        emit SharesUpdated(token, user, newBalance);
    }
    
    /**
     * @notice Claim pending rewards for multiple tokens
     * @param tokens Array of token addresses to claim rewards from
     */
    function claimRewards(address[] calldata tokens) external nonReentrant {
        uint256 totalReward = 0;
        
        for (uint256 i = 0; i < tokens.length; i++) {
            address token = tokens[i];
            if (hasSold[token][msg.sender]) continue;
            
            uint256 pending = _getPendingRewards(token, msg.sender);
            if (pending > 0) {
                totalReward += pending;
                userRewardDebt[token][msg.sender] = (userShares[token][msg.sender] * rewardPerShare[token]) / 1e18;
                emit RewardsClaimed(msg.sender, token, pending);
            }
        }
        
        if (totalReward > 0) {
            usdc.safeTransfer(msg.sender, totalReward);
        }
    }
    
    /**
     * @notice Get pending rewards for a user for a specific token
     */
    function getPendingRewards(address user, address token) external view returns (uint256) {
        return _getPendingRewards(token, user);
    }
    
    /**
     * @notice Internal function to calculate pending rewards
     */
    function _getPendingRewards(address token, address user) internal view returns (uint256) {
        if (hasSold[token][user]) return 0;
        
        uint256 shares = userShares[token][user];
        if (shares == 0) return 0;
        
        uint256 accumulated = (shares * rewardPerShare[token]) / 1e18;
        uint256 debt = userRewardDebt[token][user];
        
        return accumulated > debt ? accumulated - debt : 0;
    }
    
    /**
     * @notice Admin functions
     */
    function setPlatformTreasury(address _platformTreasury) external onlyRole(ADMIN_ROLE) {
        require(_platformTreasury != address(0), "Invalid address");
        platformTreasury = _platformTreasury;
    }
    
    function setTarpsToken(address _tarpsToken) external onlyRole(ADMIN_ROLE) {
        tarpsToken = _tarpsToken;
    }
    
    /**
     * @notice Grant distributor role (for tokens and perp engines)
     */
    function grantDistributorRole(address account) external onlyRole(ADMIN_ROLE) {
        _grantRole(DISTRIBUTOR_ROLE, account);
    }

    /**
     * @notice Deposit USDC into the seed fund (callable by anyone)
     */
    function depositSeedFund(uint256 amount) external {
        require(amount > 0, "Invalid amount");
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        seedFund += amount;
        emit SeedFundDeposited(msg.sender, amount);
    }

    /**
     * @notice Withdraw from seed fund for token launch liquidity (only factory/distributors)
     */
    function withdrawUSDC(address to, uint256 amount) external onlyRole(DISTRIBUTOR_ROLE) {
        require(seedFund >= amount, "Insufficient seed fund");
        seedFund -= amount;
        usdc.safeTransfer(to, amount);
    }
    
    /**
     * @notice Pay keeper bounty for settling bets (protocol expense)
     * @dev Called by betting contract to reward keepers who settle winning bets
     * @param keeper The keeper address to pay
     * @param amount The bounty amount
     */
    function payKeeperBounty(address keeper, uint256 amount) external onlyRole(DISTRIBUTOR_ROLE) {
        require(keeper != address(0), "Invalid keeper");
        require(amount > 0, "Invalid amount");
        usdc.safeTransfer(keeper, amount);
    }
}


