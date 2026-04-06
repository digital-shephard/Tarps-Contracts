// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "./interfaces/ITarpsTreasury.sol";
import "./interfaces/ITarpsPriceOracle.sol";
import "./interfaces/IUniswapV2.sol";

// Interface for Perp Engine to handle payouts/losses
interface ITarpsPerpEngine {
    function getTotalBacking() external view returns (uint256);
    function payoutBetProfit(address user, uint256 amount) external;
    function receiveBetLoss(uint256 amount) external;
}

/**
 * @title TarpsBetting
 * @notice Tap Trading - Price Target Betting with Risk Management
 * @dev Supports betting on specific price targets within 30s windows.
 *      Uses "Soft Cap" risk management to throttle multipliers based on pool utilization.
 */
contract TarpsBetting is 
    AccessControlUpgradeable, 
    ReentrancyGuardUpgradeable, 
    UUPSUpgradeable 
{
    using SafeERC20 for IERC20;
    
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    
    IERC20 public usdc;
    ITarpsTreasury public treasury;
    ITarpsPriceOracle public oracle;
    
    // Token registration
    mapping(address => bool) public isTokenRegistered;
    mapping(address => address) public tokenPool; // token => Uniswap V2 pair address
    mapping(address => address) public tokenPerpEngine; // token => PerpEngine address
    
    // Risk Management
    mapping(address => uint256) public totalOpenInterest;  // Total potential payouts active
    
    // Constants
    uint256 public constant BASIS_POINTS = 10000;
    uint256 public constant PLATFORM_FEE = 200; // 2%
    uint256 public constant MAX_RISK_RATIO = 1000; // 10% of liquidity can be at risk
    
    // Configurable timing parameters
    uint256 public windowDuration = 30; // 30 seconds default
    uint256 public refundTimeout = 24 hours; // Time after which failed bets can be refunded
    uint256 public minDelayBeforeWindow = 10; // Minimum 10 seconds delay before window starts (anti-frontrun)
    uint256 public maxDelayBeforeWindow = 600; // Maximum 10 minutes in the future
    
    // Multiplier calculation constants (named for clarity)
    uint256 public constant DISTANCE_WEIGHT_NUMERATOR = 130; // 1.3x distance weight
    uint256 public constant DISTANCE_WEIGHT_DENOMINATOR = 100;
    uint256 public constant TIME_WEIGHT_NUMERATOR = 70; // 0.7x time weight
    uint256 public constant TIME_WEIGHT_DENOMINATOR = 100;
    uint256 public constant MULTIPLIER_DIVISOR = 100;
    
    // TVL-based multiplier caps (in MULTIPLIER_SCALE: 20000 = 2x, 100000 = 10x, 500000 = 50x)
    uint256 public constant TVL_TIER1_THRESHOLD = 1000 * 10**6; // $1k
    uint256 public constant TVL_TIER2_THRESHOLD = 10000 * 10**6; // $10k
    uint256 public constant MULTIPLIER_CAP_TIER0 = 20000; // 2x for < $1k TVL
    uint256 public constant MULTIPLIER_CAP_TIER1 = 100000; // 10x for < $10k TVL
    uint256 public constant MULTIPLIER_CAP_TIER2 = 500000; // 50x for >= $10k TVL
    
    // Configurable keeper bounties
    uint256 public settlementBountyPer5; // Bounty per 5 settled bets (default 0.1 USDC)
    uint256 public refundBounty; // Keeper fee for refunds (default 0.05 USDC)
    
    // Pause state
    bool public globalPaused;
    mapping(address => bool) public tokenPaused;

    struct Bet {
        address token;          // Token being bet on
        address user;
        uint256 targetPrice;    // Specific price target
        bool isLong;            // true = price >= target, false = price <= target
        uint256 startTime;      // Window start timestamp (direct timestamp)
        uint256 endTime;        // Window end timestamp (start + windowDuration)
        uint256 amount;         // Bet amount in USDC
        uint256 multiplier;     // Multiplier (scaled by MULTIPLIER_SCALE, 10000 = 1.0x)
        uint256 potentialPayout;// Amount * Multiplier
        bool settled;
        bool won;
    }
    
    mapping(uint256 => Bet) public bets;
    uint256 public betCounter;
    
    
    // Efficient bet tracking (no unbounded arrays)
    mapping(address => uint256) public userBetCount;      // user -> total bets placed
    mapping(address => uint256) public userFirstBetId;    // user -> their first bet ID (0 if none)
    mapping(address => uint256) public userLastBetId;     // user -> their most recent bet ID
    mapping(uint256 => uint256) public userNextBetId;     // betId -> next betId by same user (linked list)
    
    mapping(address => uint256) public tokenBetCount;     // token -> total bets
    mapping(address => uint256) public tokenFirstBetId;   // token -> first bet ID
    mapping(address => uint256) public tokenLastBetId;    // token -> most recent bet ID
    mapping(uint256 => uint256) public tokenNextBetId;    // betId -> next betId for same token
    
    // Unsettled bets linked list (for efficient keeper queries)
    mapping(address => uint256) public unsettledFirstBetId;  // token -> first unsettled bet ID
    mapping(address => uint256) public unsettledLastBetId;   // token -> last unsettled bet ID
    mapping(uint256 => uint256) public unsettledNextBetId;   // betId -> next unsettled betId
    mapping(uint256 => uint256) public unsettledPrevBetId;   // betId -> prev unsettled betId (for removal)
    mapping(address => uint256) public unsettledBetCount;    // token -> count of unsettled bets
    
    // Total active collateral (for rescueTokens safety)
    uint256 public totalActiveCollateral;
    
    // Linked list integrity tracking
    mapping(uint256 => bool) public isInUnsettledList;
    
    // Minimum cardinality required for TWAP queries
    uint256 public minCardinality = 100;
    
    // Limits (all configurable)
    uint256 public minBetAmount;
    uint256 public maxBetAmount;
    uint256 public maxPotentialPayout; // Maximum potential payout per bet
    
    // Batch operation limits
    uint256 public constant MAX_BATCH_SIZE = 100;
    
    // Multiplier scaling: 10000 = 1.0x, 20000 = 2.0x, 10001 = 1.0001x
    uint256 public constant MULTIPLIER_SCALE = 10000;
    uint256 public constant MIN_MULTIPLIER = 10001; // 1.0001x floor when pool saturated
    
    event BetPlaced(
        uint256 indexed betId,
        address indexed token,
        address indexed user,
        uint256 targetPrice,
        bool isLong,
        uint256 startTime,
        uint256 endTime,
        uint256 amount,
        uint256 multiplier
    );
    
    event BetSettled(
        uint256 indexed betId,
        address indexed token,
        address indexed user,
        bool won,
        uint256 payout
    );
    
    event BetRefunded(
        uint256 indexed betId,
        address indexed user,
        uint256 amount,
        uint256 keeperFee
    );
    
    event BatchSettled(
        address indexed keeper,
        uint256 settledCount,
        uint256 bountyPaid
    );
    
    event TokenRegistered(address indexed token, address indexed pool, address indexed perpEngine);
    event GlobalPauseToggled(bool paused);
    event TokenPauseToggled(address indexed token, bool paused);
    event BetLimitsUpdated(uint256 minBetAmount, uint256 maxBetAmount, uint256 maxPotentialPayout);
    event PerpEngineUpdated(address indexed token, address indexed oldEngine, address indexed newEngine);
    event BountyUpdated(uint256 settlementBountyPer5, uint256 refundBounty);
    event MinDelayUpdated(uint256 minDelayBeforeWindow);
    event MaxDelayUpdated(uint256 maxDelayBeforeWindow);
    event WindowDurationUpdated(uint256 windowDuration);
    event RefundTimeoutUpdated(uint256 refundTimeout);
    event MinCardinalityUpdated(uint256 minCardinality);
    event OracleUpdated(address indexed newOracle);
    event KeeperBountyFailed(address indexed keeper, uint256 amount);
    event PayoutFailed(uint256 indexed betId, address indexed user, uint256 amount);
    
    // Accounting anomaly events (should never fire in normal operation)
    event AccountingAnomaly(string indexed anomalyType, address indexed token, uint256 expected, uint256 actual);
    
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }
    
    function initialize(
        address _usdc,
        address _treasury,
        address _oracle
    ) public initializer {
        require(_usdc != address(0), "Invalid USDC");
        require(_treasury != address(0), "Invalid treasury");
        require(_oracle != address(0), "Invalid oracle");
        
        __AccessControl_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();
        
        usdc = IERC20(_usdc);
        treasury = ITarpsTreasury(_treasury);
        oracle = ITarpsPriceOracle(_oracle);
        
        minBetAmount = 1 * 10**6; // $1 USDC
        maxBetAmount = 10 * 10**6; // $10 USDC default (configurable)
        maxPotentialPayout = 50000 * 10**6; // $50k max payout per bet

        // Betting window defaults
        windowDuration = 30; // 30 seconds
        minDelayBeforeWindow = 10; // 10 seconds anti-frontrun delay
        maxDelayBeforeWindow = 600; // 10 minutes max scheduling ahead
        minCardinality = 100; // Minimum TWAP observation slots

        // Keeper bounties
        settlementBountyPer5 = 100000; // 0.1 USDC per 5 settled bets
        refundBounty = 50000; // 0.05 USDC for refunds
        
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
        _grantRole(UPGRADER_ROLE, msg.sender);
    }
    
    /**
     * @notice Register a new token for betting
     */
    function registerToken(address token, address pool, address perpEngine) external onlyRole(ADMIN_ROLE) {
        require(token != address(0), "Invalid token");
        require(pool != address(0), "Invalid pool");
        require(perpEngine != address(0), "Invalid perp engine");
        require(!isTokenRegistered[token], "Already registered");

        // Verify token is in the pair (IUniswapV2Pair has same token0/token1 interface)
        address token0 = IUniswapV2Pair(pool).token0();
        address token1 = IUniswapV2Pair(pool).token1();
        require(token == token0 || token == token1, "Token not in pool");
        
        isTokenRegistered[token] = true;
        tokenPool[token] = pool;
        tokenPerpEngine[token] = perpEngine;
        
        emit TokenRegistered(token, pool, perpEngine);
    }
    
    
    /**
     * @notice Place a tap trading bet
     * @param token Token to bet on
     * @param targetPrice Price target (scaled, usually 18 decimals or matching oracle)
     * @param isLong True for long (price >= target), false for short (price <= target)
     * @param startTimestamp Unix timestamp when the betting window should start
     * @param amount Bet amount in USDC
     * @param minMultiplier Minimum acceptable multiplier (slippage protection, in MULTIPLIER_SCALE)
     */
    function placeBet(
        address token,
        uint256 targetPrice,
        bool isLong,
        uint256 startTimestamp,
        uint256 amount,
        uint256 minMultiplier
    ) external nonReentrant returns (uint256 betId) {
        require(!globalPaused, "Betting globally paused");
        require(!tokenPaused[token], "Token betting paused");
        require(isTokenRegistered[token], "Token not registered");
        require(amount >= minBetAmount && amount <= maxBetAmount, "Invalid bet amount");
        require(targetPrice > 0, "Invalid target price");
        require(startTimestamp >= block.timestamp + minDelayBeforeWindow, "Window too soon");
        require(startTimestamp <= block.timestamp + maxDelayBeforeWindow, "Window too far in future");
        
        address pool = tokenPool[token];

        uint256 currentPrice = oracle.getTWAP(pool);
        require(currentPrice > 0, "Invalid price");
        
        // Directional validation: long target must be above current, short target must be below
        if (isLong) {
            require(targetPrice > currentPrice, "Long target must be above current price");
        } else {
            require(targetPrice < currentPrice, "Short target must be below current price");
        }

        // Basic validation: Target must be at least 0.5% away to prevent sniping exact current price
        uint256 minDiff = (currentPrice * 5) / 1000;
        uint256 priceDiff = targetPrice > currentPrice
            ? targetPrice - currentPrice
            : currentPrice - targetPrice;
        require(priceDiff >= minDiff, "Target too close");
        
        // Get LP Value from Perp Engine for Risk Calc
        address engine = tokenPerpEngine[token];
        uint256 lpValue = ITarpsPerpEngine(engine).getTotalBacking();
        
        // Calculate time until window in seconds for multiplier calculation
        uint256 secondsUntilWindow = startTimestamp - block.timestamp;
        
        // Calculate Multiplier & Apply Risk Cap
        uint256 multiplier = _calculateMultiplierWithRisk(
            token,
            amount,
            currentPrice,
            targetPrice,
            secondsUntilWindow,
            lpValue
        );
        
        // Slippage protection - ensure multiplier meets user's minimum
        require(multiplier >= minMultiplier, "Multiplier below minimum");
        
        // Calculate potential payout
        uint256 potentialPayout = (amount * multiplier) / MULTIPLIER_SCALE;
        require(potentialPayout <= maxPotentialPayout, "Payout exceeds max");
        
        // Transfer bet amount to THIS contract (held as collateral)
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        
        // Track collateral and Open Interest
        totalActiveCollateral += amount;
        totalOpenInterest[token] += potentialPayout;
        
        // Set Window using direct timestamps (no block time estimation drift)
        uint256 startTime = startTimestamp;
        uint256 endTime = startTime + windowDuration;
        
        betId = ++betCounter; // Start from 1, not 0
        bets[betId] = Bet({
            token: token,
            user: msg.sender,
            targetPrice: targetPrice,
            isLong: isLong,
            startTime: startTime,
            endTime: endTime,
            amount: amount,
            multiplier: multiplier,
            potentialPayout: potentialPayout,
            settled: false,
            won: false
        });
        
        // Update user linked list
        if (userFirstBetId[msg.sender] == 0) {
            userFirstBetId[msg.sender] = betId;
        } else {
            userNextBetId[userLastBetId[msg.sender]] = betId;
        }
        userLastBetId[msg.sender] = betId;
        userBetCount[msg.sender]++;
        
        // Update token linked list
        if (tokenFirstBetId[token] == 0) {
            tokenFirstBetId[token] = betId;
        } else {
            tokenNextBetId[tokenLastBetId[token]] = betId;
        }
        tokenLastBetId[token] = betId;
        tokenBetCount[token]++;
        
        // Add to unsettled bets linked list (doubly-linked for O(1) removal)
        if (unsettledFirstBetId[token] == 0) {
            unsettledFirstBetId[token] = betId;
        } else {
            unsettledNextBetId[unsettledLastBetId[token]] = betId;
            unsettledPrevBetId[betId] = unsettledLastBetId[token];
        }
        unsettledLastBetId[token] = betId;
        unsettledBetCount[token]++;
        isInUnsettledList[betId] = true;
        
        emit BetPlaced(betId, token, msg.sender, targetPrice, isLong, startTime, endTime, amount, multiplier);
        
        return betId;
    }
    
    /**
     * @notice Settle a single bet (self-settlement for users)
     * @dev No bounty paid for single settlements - use settleBets for keeper rewards
     */
    function settleBet(uint256 betId) external nonReentrant {
        Bet memory bet = bets[betId];
        require(!bet.settled, "Already settled");
        require(block.timestamp >= bet.endTime, "Too early");
        _settleBetInternal(betId);
    }
    
    /**
     * @notice Batch settle bets - method for keepers to earn bounties
     * @dev Bounty paid per 5 settled bets (0.1 USDC per 5)
     */
    function settleBets(uint256[] calldata betIds) external nonReentrant {
        require(betIds.length > 0 && betIds.length <= MAX_BATCH_SIZE, "Invalid batch size");
        
        uint256 settledCount = 0;
        for (uint256 i = 0; i < betIds.length; i++) {
            if (_canSettle(betIds[i])) {
                _settleBetInternal(betIds[i]);
                settledCount++;
            }
        }
        
        // Pay bounty per 5 settled bets
        if (settledCount >= 5 && settlementBountyPer5 > 0) {
            uint256 bountyMultiple = settledCount / 5;
            uint256 totalBounty = bountyMultiple * settlementBountyPer5;
            try treasury.payKeeperBounty(msg.sender, totalBounty) {
                emit BatchSettled(msg.sender, settledCount, totalBounty);
            } catch {
                emit KeeperBountyFailed(msg.sender, totalBounty);
                emit BatchSettled(msg.sender, settledCount, 0);
            }
        } else if (settledCount > 0) {
            emit BatchSettled(msg.sender, settledCount, 0);
        }
    }
    
    /**
     * @notice Internal settlement logic
     * @param betId The bet ID to settle
     */
    function _settleBetInternal(uint256 betId) internal {
        Bet storage bet = bets[betId];
        
        if (bet.settled || block.timestamp < bet.endTime) return;
        
        address pool = tokenPool[bet.token];
        address engine = tokenPerpEngine[bet.token];
        
        // Get settlement price from V2 pair reserves at settlement time
        uint256 settlementPrice = _getHistoricalTWAP(pool, bet.token, bet.startTime, bet.endTime);
        
        if (settlementPrice == 0) return; // Oracle failure - can be refunded after timeout
        
        // Determine Win/Loss
        bool won = false;
        if (bet.isLong && settlementPrice >= bet.targetPrice) {
            won = true;
        } else if (!bet.isLong && settlementPrice <= bet.targetPrice) {
            won = true;
        }
        
        // Update state FIRST (before any external calls or transfers)
        bet.settled = true;
        bet.won = won;
        
        // Reduce accounting before transfers
        _reduceOpenInterest(bet.token, bet.potentialPayout);
        _reduceActiveCollateral(bet.amount);
        
        // Remove from unsettled linked list
        _removeFromUnsettledList(bet.token, betId);
        
        // Cache values for transfers (state already updated)
        address user = bet.user;
        address token = bet.token;
        uint256 amount = bet.amount;
        uint256 potentialPayout = bet.potentialPayout;
        
        uint256 payout = 0;
        
        if (won) {
            // WIN: User gets Bet Amount + Full Profit
            
            // 1. Send Bet Amount back to user (from this contract)
            usdc.safeTransfer(user, amount);
            
            // 2. Request Full Profit from Perp Engine to user (non-blocking)
            uint256 totalProfit = potentialPayout - amount;
            if (totalProfit > 0) {
                try ITarpsPerpEngine(engine).payoutBetProfit(user, totalProfit) {
                    payout = potentialPayout;
                } catch {
                    // Payout failed (likely insufficient liquidity) - emit event for manual resolution
                    emit PayoutFailed(betId, user, totalProfit);
                    payout = amount; // User at least gets their bet back
                }
            } else {
                payout = potentialPayout;
            }
            
        } else {
            // LOSS: Bet Amount goes to LP (minus fee)
            
            // 1. Calculate Fee
            uint256 fee = (amount * PLATFORM_FEE) / BASIS_POINTS;
            
            // 2. Distribute Fee to Treasury (forceApprove handles reset internally)
            if (fee > 0) {
                usdc.forceApprove(address(treasury), fee);
                treasury.distributeFees(token, fee);
            }
            
            // 3. Send remainder to Perp Engine (Profit for LP)
            uint256 lpProfit = amount - fee;
            if (lpProfit > 0) {
                usdc.forceApprove(engine, lpProfit);
                ITarpsPerpEngine(engine).receiveBetLoss(lpProfit);
            }
        }
        
        emit BetSettled(betId, token, user, won, payout);
    }
    
    /**
     * @notice Refund a bet that failed to settle (oracle failure)
     * @dev Can be called after refundTimeout if settlement keeps failing
     * @param betId The bet ID to refund
     */
    function refundBet(uint256 betId) external nonReentrant {
        Bet storage bet = bets[betId];
        
        require(!bet.settled, "Already settled");
        require(bet.amount > 0, "Invalid bet");
        require(block.timestamp >= bet.endTime + refundTimeout, "Too early for refund");
        
        // Try settlement one more time
        address pool = tokenPool[bet.token];
        uint256 settlementPrice = _getHistoricalTWAP(pool, bet.token, bet.startTime, bet.endTime);

        // Only allow refund if price is unavailable
        require(settlementPrice == 0, "Settlement possible, call settleBet instead");
        
        bet.settled = true;
        
        // Reduce Open Interest and Active Collateral
        _reduceOpenInterest(bet.token, bet.potentialPayout);
        _reduceActiveCollateral(bet.amount);
        
        // Remove from unsettled list
        _removeFromUnsettledList(bet.token, betId);
        
        // Calculate refund (minus keeper fee)
        uint256 keeperFee = bet.amount > refundBounty ? refundBounty : bet.amount / 10;
        uint256 refundAmount = bet.amount - keeperFee;
        
        // Pay keeper
        if (keeperFee > 0) {
            usdc.safeTransfer(msg.sender, keeperFee);
        }
        
        // Refund user
        if (refundAmount > 0) {
            usdc.safeTransfer(bet.user, refundAmount);
        }
        
        emit BetRefunded(betId, bet.user, refundAmount, keeperFee);
    }
    
    /**
     * @notice Batch refund multiple bets
     */
    function refundBets(uint256[] calldata betIds) external nonReentrant {
        require(betIds.length <= MAX_BATCH_SIZE, "Batch too large");
        
        for (uint256 i = 0; i < betIds.length; i++) {
            Bet storage bet = bets[betIds[i]];
            if (!bet.settled && 
                bet.amount > 0 && 
                block.timestamp >= bet.endTime + refundTimeout) {
                
                address pool = tokenPool[bet.token];
                uint256 settlementPrice = _getHistoricalTWAP(pool, bet.token, bet.startTime, bet.endTime);
                
                if (settlementPrice == 0) {
                    bet.settled = true;
                    _reduceOpenInterest(bet.token, bet.potentialPayout);
                    _reduceActiveCollateral(bet.amount);
                    _removeFromUnsettledList(bet.token, betIds[i]);
                    
                    uint256 keeperFee = bet.amount > refundBounty ? refundBounty : bet.amount / 10;
                    uint256 refundAmount = bet.amount - keeperFee;
                    
                    if (keeperFee > 0) usdc.safeTransfer(msg.sender, keeperFee);
                    if (refundAmount > 0) usdc.safeTransfer(bet.user, refundAmount);
                    
                    emit BetRefunded(betIds[i], bet.user, refundAmount, keeperFee);
                }
            }
        }
    }
    
    /**
     * @notice Helper to safely reduce open interest
     * @dev Emits AccountingAnomaly if underflow would occur (should never happen)
     */
    function _reduceOpenInterest(address token, uint256 amount) internal {
        if (totalOpenInterest[token] >= amount) {
            totalOpenInterest[token] -= amount;
        } else {
            emit AccountingAnomaly("OpenInterest", token, amount, totalOpenInterest[token]);
            totalOpenInterest[token] = 0;
        }
    }
    
    /**
     * @notice Helper to safely reduce active collateral
     * @dev Emits AccountingAnomaly if underflow would occur (should never happen)
     */
    function _reduceActiveCollateral(uint256 amount) internal {
        if (totalActiveCollateral >= amount) {
            totalActiveCollateral -= amount;
        } else {
            emit AccountingAnomaly("ActiveCollateral", address(0), amount, totalActiveCollateral);
            totalActiveCollateral = 0;
        }
    }
    
    /**
     * @notice Remove a bet from the unsettled linked list (O(1) operation)
     * @dev Uses explicit tracking to prevent double-removal and corruption
     */
    function _removeFromUnsettledList(address token, uint256 betId) internal {
        // Use explicit tracking to validate bet is in list
        if (!isInUnsettledList[betId]) {
            // Bet not in list - double-settlement attempt or already removed
            emit AccountingAnomaly("LinkedListRemoval", token, betId, 0);
            return;
        }
        
        uint256 prevId = unsettledPrevBetId[betId];
        uint256 nextId = unsettledNextBetId[betId];
        
        if (prevId != 0) {
            unsettledNextBetId[prevId] = nextId;
        } else {
            // This was the first item
            unsettledFirstBetId[token] = nextId;
        }
        
        if (nextId != 0) {
            unsettledPrevBetId[nextId] = prevId;
        } else {
            // This was the last item
            unsettledLastBetId[token] = prevId;
        }
        
        // Clean up
        delete unsettledPrevBetId[betId];
        delete unsettledNextBetId[betId];
        isInUnsettledList[betId] = false;
        
        if (unsettledBetCount[token] > 0) {
            unsettledBetCount[token]--;
        }
    }
    
    /**
     * @notice Get settlement price from V2 pair reserves at the time of settlement.
     * @dev Uses Uniswap V2 spot price (reserve ratio). Settlement must happen after
     *      bet.endTime. For legacy V3 bets (pair has no getReserves), returns 0 so
     *      those bets can be refunded after the refundTimeout.
     *
     *      Price formula (token 18-dec / USDC 6-dec):
     *        if token is token0: price_wad = r1 * 1e30 / r0
     *        if token is token1: price_wad = r0 * 1e30 / r1
     *      where 1e30 = 1e18 (WAD) * 1e12 (18-6 decimal normalizer).
     *
     * @param pool    V2 pair address
     * @param token   Meme token address (used to determine price direction)
     * @param startTime  Bet window start (unused in V2, kept for signature compat)
     * @param endTime    Bet window end — settlement only allowed after this
     */
    function _getHistoricalTWAP(
        address pool,
        address token,
        uint256 startTime,
        uint256 endTime
    ) internal view returns (uint256) {
        if (block.timestamp <= endTime) return 0; // Too early to settle
        if (startTime >= endTime)       return 0; // Invalid window

        try IUniswapV2Pair(pool).getReserves() returns (uint112 r0, uint112 r1, uint32) {
            if (r0 == 0 || r1 == 0) return 0;

            address token0 = IUniswapV2Pair(pool).token0();
            if (token0 == token) {
                // token is token0 (18 dec), USDC is token1 (6 dec)
                // price_wad = r1 * 1e30 / r0
                return uint256(r1) * 1e30 / uint256(r0);
            } else {
                // USDC is token0 (6 dec), token is token1 (18 dec)
                // price_wad = r0 * 1e30 / r1
                return uint256(r0) * 1e30 / uint256(r1);
            }
        } catch {
            // Not a V2 pair (e.g. legacy V3 pool) — return 0 so bet becomes refundable
            return 0;
        }
    }

    /**
     * @notice Calculate Multiplier with Risk Soft Cap
     * @dev Returns multiplier scaled by MULTIPLIER_SCALE (10000 = 1.0x)
     * @param token Token address for risk calculation
     * @param amount Bet amount
     * @param currentPrice Current TWAP price
     * @param targetPrice Target price for the bet
     * @param secondsUntilWindow Seconds until window starts
     * @param lpValue Total LP backing value
     */
    function _calculateMultiplierWithRisk(
        address token,
        uint256 amount,
        uint256 currentPrice,
        uint256 targetPrice,
        uint256 secondsUntilWindow,
        uint256 lpValue
    ) internal view returns (uint256) {
        // 1. Calculate Math-Based Multiplier (already in MULTIPLIER_SCALE)
        uint256 mathMultiplier = _calculateMathMultiplier(currentPrice, targetPrice, secondsUntilWindow, lpValue);
        
        // 2. Calculate Risk-Based Cap
        // Max Risk = 10% of Liquidity (from Engine)
        uint256 maxGlobalRisk = (lpValue * MAX_RISK_RATIO) / BASIS_POINTS;
        uint256 currentRisk = totalOpenInterest[token];
        
        uint256 availableRiskBudget = 0;
        if (maxGlobalRisk > currentRisk) {
            availableRiskBudget = maxGlobalRisk - currentRisk;
        }
        
        // Pool completely saturated - return absolute minimum
        if (availableRiskBudget == 0) return MIN_MULTIPLIER; 
        
        // Calculate max payout allowed for this bet (in MULTIPLIER_SCALE)
        uint256 riskCapMultiplier = (availableRiskBudget * MULTIPLIER_SCALE) / amount;
        
        // 3. Take minimum of math multiplier and risk cap
        uint256 finalMulti = mathMultiplier < riskCapMultiplier ? mathMultiplier : riskCapMultiplier;
        
        // Floor at MIN_MULTIPLIER (1.0001x)
        if (finalMulti < MIN_MULTIPLIER) return MIN_MULTIPLIER;
        
        return finalMulti;
    }
    
    /**
     * @notice Calculate math-based multiplier
     * @dev Returns multiplier in MULTIPLIER_SCALE (10000 = 1.0x, 20000 = 2.0x)
     * @param currentPrice Current TWAP price
     * @param targetPrice Target price for the bet
     * @param secondsUntilWindow Seconds until window starts
     * @param lpValue Total LP backing value
     */
    function _calculateMathMultiplier(
        uint256 currentPrice, 
        uint256 targetPrice, 
        uint256 secondsUntilWindow,
        uint256 lpValue
    ) internal pure returns (uint256) {
        uint256 priceDiff = targetPrice > currentPrice 
            ? targetPrice - currentPrice 
            : currentPrice - targetPrice;
            
        if (currentPrice == 0) return MULTIPLIER_CAP_TIER0; // 2x fallback
        
        // Distance as percentage (scaled by 10000 for precision)
        // e.g., 1% move = 100, 5% move = 500
        uint256 distanceBps = (priceDiff * BASIS_POINTS) / currentPrice;
        
        // Convert seconds to minutes for time factor
        uint256 timeMinutes = secondsUntilWindow / 60;
        if (timeMinutes == 0) timeMinutes = 1;
        
        // Base formula: Higher distance = higher multiplier, more time = lower multiplier
        // Multiplier = BASE + (distance_factor / time_factor)
        // Use higher precision intermediate to minimize truncation
        uint256 distanceFactor = (distanceBps * DISTANCE_WEIGHT_NUMERATOR) / DISTANCE_WEIGHT_DENOMINATOR;
        uint256 timeFactor = (timeMinutes * TIME_WEIGHT_NUMERATOR) / TIME_WEIGHT_DENOMINATOR;
        if (timeFactor == 0) timeFactor = 1;
        
        // Raw multiplier in MULTIPLIER_SCALE - multiply before divide to preserve precision
        uint256 rawMultiplier = MULTIPLIER_SCALE + (distanceFactor * MULTIPLIER_SCALE / timeFactor) / MULTIPLIER_DIVISOR;
        
        // TVL-based caps using named constants
        uint256 tvlCap = MULTIPLIER_CAP_TIER2; // 50x default for >= $10k
        if (lpValue < TVL_TIER1_THRESHOLD) {
            tvlCap = MULTIPLIER_CAP_TIER0; // 2x for < $1k
        } else if (lpValue < TVL_TIER2_THRESHOLD) {
            tvlCap = MULTIPLIER_CAP_TIER1; // 10x for < $10k
        }
        
        return rawMultiplier > tvlCap ? tvlCap : rawMultiplier;
    }
    
    function _canSettle(uint256 betId) internal view returns (bool) {
        Bet memory bet = bets[betId];
        return bet.amount > 0 && !bet.settled && block.timestamp >= bet.endTime; 
    }
    
    // ============================================
    // UI HELPER FUNCTIONS (View Only)
    // ============================================
    
    /**
     * @notice Get current risk state for a token (for UI display)
     * @param token The token address
     * @return lpValue Total LP backing
     * @return currentOI Current open interest (potential payouts)
     * @return maxRisk Maximum allowed risk (10% of LP)
     * @return availableBudget Remaining risk budget
     * @return utilizationBps Utilization as basis points (0-10000)
     */
    function getRiskState(address token) external view returns (
        uint256 lpValue,
        uint256 currentOI,
        uint256 maxRisk,
        uint256 availableBudget,
        uint256 utilizationBps
    ) {
        require(isTokenRegistered[token], "Token not registered");
        
        address engine = tokenPerpEngine[token];
        lpValue = ITarpsPerpEngine(engine).getTotalBacking();
        currentOI = totalOpenInterest[token];
        maxRisk = (lpValue * MAX_RISK_RATIO) / BASIS_POINTS;
        availableBudget = maxRisk > currentOI ? maxRisk - currentOI : 0;
        utilizationBps = maxRisk > 0 ? (currentOI * BASIS_POINTS) / maxRisk : 0;
    }
    
    /**
     * @notice Preview multiplier for a single bet (for UI)
     * @param token Token address
     * @param targetPrice Target price for the bet
     * @param secondsUntilWindow Seconds until window starts
     * @param amount Bet amount in USDC
     * @return multiplier The multiplier (scaled by MULTIPLIER_SCALE, 10000 = 1.0x)
     * @return potentialPayout The potential payout in USDC
     * @return isRiskCapped True if multiplier was compressed due to risk limits
     */
    function previewMultiplier(
        address token,
        uint256 targetPrice,
        uint256 secondsUntilWindow,
        uint256 amount
    ) external view returns (
        uint256 multiplier,
        uint256 potentialPayout,
        bool isRiskCapped
    ) {
        require(isTokenRegistered[token], "Token not registered");
        require(amount > 0, "Invalid amount");
        
        address pool = tokenPool[token];
        address engine = tokenPerpEngine[token];
        
        uint256 currentPrice = oracle.getTWAP(pool);
        uint256 lpValue = ITarpsPerpEngine(engine).getTotalBacking();
        
        // Calculate math multiplier (uncapped by risk)
        uint256 mathMultiplier = _calculateMathMultiplier(currentPrice, targetPrice, secondsUntilWindow, lpValue);
        
        // Calculate risk cap
        uint256 maxGlobalRisk = (lpValue * MAX_RISK_RATIO) / BASIS_POINTS;
        uint256 currentRisk = totalOpenInterest[token];
        uint256 availableRiskBudget = maxGlobalRisk > currentRisk ? maxGlobalRisk - currentRisk : 0;
        
        uint256 riskCapMultiplier = availableRiskBudget > 0 
            ? (availableRiskBudget * MULTIPLIER_SCALE) / amount 
            : MIN_MULTIPLIER;
        
        // Final multiplier
        multiplier = mathMultiplier < riskCapMultiplier ? mathMultiplier : riskCapMultiplier;
        if (multiplier < MIN_MULTIPLIER) multiplier = MIN_MULTIPLIER;
        
        isRiskCapped = multiplier < mathMultiplier;
        potentialPayout = (amount * multiplier) / MULTIPLIER_SCALE;
    }
    
    /**
     * @notice Batch calculate multipliers for multiple price targets (for UI grid)
     * @param token Token address
     * @param targetPrices Array of target prices
     * @param secondsUntilWindow Seconds until window starts (same for all)
     * @param amount Bet amount in USDC (same for all)
     * @return multipliers Array of multipliers (scaled by MULTIPLIER_SCALE)
     * @return currentPrice The current TWAP price
     */
    function previewMultiplierBatch(
        address token,
        uint256[] calldata targetPrices,
        uint256 secondsUntilWindow,
        uint256 amount
    ) external view returns (
        uint256[] memory multipliers,
        uint256 currentPrice
    ) {
        require(targetPrices.length <= MAX_BATCH_SIZE, "Too many targets");
        require(isTokenRegistered[token], "Token not registered");
        require(amount > 0, "Invalid amount");
        
        address pool = tokenPool[token];
        address engine = tokenPerpEngine[token];
        
        currentPrice = oracle.getTWAP(pool);
        uint256 lpValue = ITarpsPerpEngine(engine).getTotalBacking();
        
        // Pre-calculate risk cap (same for all targets in this batch)
        uint256 maxGlobalRisk = (lpValue * MAX_RISK_RATIO) / BASIS_POINTS;
        uint256 currentRisk = totalOpenInterest[token];
        uint256 availableRiskBudget = maxGlobalRisk > currentRisk ? maxGlobalRisk - currentRisk : 0;
        uint256 riskCapMultiplier = availableRiskBudget > 0 
            ? (availableRiskBudget * MULTIPLIER_SCALE) / amount 
            : MIN_MULTIPLIER;
        
        multipliers = new uint256[](targetPrices.length);
        
        for (uint256 i = 0; i < targetPrices.length; i++) {
            uint256 mathMultiplier = _calculateMathMultiplier(
                currentPrice, 
                targetPrices[i], 
                secondsUntilWindow, 
                lpValue
            );
            
            uint256 finalMulti = mathMultiplier < riskCapMultiplier ? mathMultiplier : riskCapMultiplier;
            multipliers[i] = finalMulti < MIN_MULTIPLIER ? MIN_MULTIPLIER : finalMulti;
        }
    }
    
    /**
     * @notice Get grid data for UI - prices at different percentage levels from current
     * @param token Token address
     * @param percentageLevels Array of percentage levels (in basis points, e.g., 50 = 0.5%, 100 = 1%)
     * @param secondsUntilWindow Seconds until window starts
     * @param amount Bet amount in USDC
     * @return currentPrice Current TWAP price
     * @return longTargets Target prices for longs (above current)
     * @return longMultipliers Multipliers for long targets
     * @return shortTargets Target prices for shorts (below current)
     * @return shortMultipliers Multipliers for short targets
     */
    function getGridData(
        address token,
        uint256[] calldata percentageLevels,
        uint256 secondsUntilWindow,
        uint256 amount
    ) external view returns (
        uint256 currentPrice,
        uint256[] memory longTargets,
        uint256[] memory longMultipliers,
        uint256[] memory shortTargets,
        uint256[] memory shortMultipliers
    ) {
        require(percentageLevels.length <= MAX_BATCH_SIZE, "Too many levels");
        require(isTokenRegistered[token], "Token not registered");
        require(amount > 0, "Invalid amount");
        
        address pool = tokenPool[token];
        address engine = tokenPerpEngine[token];
        
        currentPrice = oracle.getTWAP(pool);
        uint256 lpValue = ITarpsPerpEngine(engine).getTotalBacking();
        
        // Pre-calculate risk cap
        uint256 maxGlobalRisk = (lpValue * MAX_RISK_RATIO) / BASIS_POINTS;
        uint256 currentRisk = totalOpenInterest[token];
        uint256 availableRiskBudget = maxGlobalRisk > currentRisk ? maxGlobalRisk - currentRisk : 0;
        uint256 riskCapMultiplier = availableRiskBudget > 0 
            ? (availableRiskBudget * MULTIPLIER_SCALE) / amount 
            : MIN_MULTIPLIER;
        
        uint256 len = percentageLevels.length;
        longTargets = new uint256[](len);
        longMultipliers = new uint256[](len);
        shortTargets = new uint256[](len);
        shortMultipliers = new uint256[](len);
        
        for (uint256 i = 0; i < len; i++) {
            // Long targets (above current price)
            longTargets[i] = currentPrice + (currentPrice * percentageLevels[i]) / BASIS_POINTS;
            uint256 longMath = _calculateMathMultiplier(currentPrice, longTargets[i], secondsUntilWindow, lpValue);
            uint256 longFinal = longMath < riskCapMultiplier ? longMath : riskCapMultiplier;
            longMultipliers[i] = longFinal < MIN_MULTIPLIER ? MIN_MULTIPLIER : longFinal;
            
            // Short targets (below current price)
            shortTargets[i] = currentPrice - (currentPrice * percentageLevels[i]) / BASIS_POINTS;
            uint256 shortMath = _calculateMathMultiplier(currentPrice, shortTargets[i], secondsUntilWindow, lpValue);
            uint256 shortFinal = shortMath < riskCapMultiplier ? shortMath : riskCapMultiplier;
            shortMultipliers[i] = shortFinal < MIN_MULTIPLIER ? MIN_MULTIPLIER : shortFinal;
        }
    }
    
    // ============================================
    // QUERY HELPERS (for linked list traversal)
    // ============================================
    
    /**
     * @notice Get user's bets with pagination (using linked list)
     * @param user User address
     * @param startFromBetId Start from this bet ID (0 = start from first)
     * @param maxResults Maximum number of results to return
     * @return betIds Array of bet IDs
     * @return nextBetId The next bet ID to continue pagination (0 if done)
     */
    function getUserBets(
        address user, 
        uint256 startFromBetId, 
        uint256 maxResults
    ) external view returns (uint256[] memory betIds, uint256 nextBetId) {
        require(maxResults <= MAX_BATCH_SIZE, "Max results too large");
        
        uint256 count = userBetCount[user];
        if (count == 0 || maxResults == 0) {
            return (new uint256[](0), 0);
        }
        
        // Determine starting point with validation
        uint256 currentId;
        if (startFromBetId == 0) {
            currentId = userFirstBetId[user];
        } else {
            // Validate that startFromBetId belongs to this user
            require(bets[startFromBetId].user == user, "Bet not owned by user");
            currentId = startFromBetId;
        }
        
        if (currentId == 0) {
            return (new uint256[](0), 0);
        }
        
        // Count how many we can return (linked list only contains this user's bets)
        uint256 resultCount = 0;
        uint256 tempId = currentId;
        while (tempId != 0 && resultCount < maxResults) {
            resultCount++;
            tempId = userNextBetId[tempId];
        }
        
        // Build result array
        betIds = new uint256[](resultCount);
        uint256 idx = 0;
        
        while (currentId != 0 && idx < maxResults) {
            betIds[idx] = currentId;
            idx++;
            nextBetId = userNextBetId[currentId];
            currentId = nextBetId;
        }
        
        return (betIds, nextBetId);
    }
    
    /**
     * @notice Get token's bets with pagination
     */
    function getTokenBets(
        address token, 
        uint256 startFromBetId, 
        uint256 maxResults
    ) external view returns (uint256[] memory betIds, uint256 nextBetId) {
        require(maxResults <= MAX_BATCH_SIZE, "Max results too large");
        
        uint256 count = tokenBetCount[token];
        if (count == 0 || maxResults == 0) {
            return (new uint256[](0), 0);
        }
        
        // Determine starting point with validation
        uint256 currentId;
        if (startFromBetId == 0) {
            currentId = tokenFirstBetId[token];
        } else {
            // Validate that startFromBetId belongs to this token
            require(bets[startFromBetId].token == token, "Bet not for this token");
            currentId = startFromBetId;
        }
        
        if (currentId == 0) {
            return (new uint256[](0), 0);
        }
        
        // Count results
        uint256 resultCount = 0;
        uint256 tempId = currentId;
        while (tempId != 0 && resultCount < maxResults) {
            resultCount++;
            tempId = tokenNextBetId[tempId];
        }
        
        // Build result
        betIds = new uint256[](resultCount);
        uint256 idx = 0;
        
        while (currentId != 0 && idx < maxResults) {
            betIds[idx] = currentId;
            idx++;
            nextBetId = tokenNextBetId[currentId];
            currentId = nextBetId;
        }
        
        return (betIds, nextBetId);
    }
    
    /**
     * @notice Get unsettled bets for a token (for keepers) - O(n) where n = unsettled count
     * @param token Token address
     * @param maxResults Maximum results to return
     * @return betIds Array of unsettled bet IDs ready for settlement
     */
    function getUnsettledBets(
        address token,
        uint256 maxResults
    ) external view returns (uint256[] memory betIds) {
        require(maxResults <= MAX_BATCH_SIZE, "Max results too large");
        
        uint256[] memory tempIds = new uint256[](maxResults);
        uint256 count = 0;
        
        // Use the efficient unsettled linked list
        uint256 currentId = unsettledFirstBetId[token];
        while (currentId != 0 && count < maxResults) {
            Bet memory bet = bets[currentId];
            // Only include bets ready for settlement (window ended)
            if (block.timestamp >= bet.endTime) {
                tempIds[count] = currentId;
                count++;
            }
            currentId = unsettledNextBetId[currentId];
        }
        
        // Trim array to actual size
        betIds = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            betIds[i] = tempIds[i];
        }
    }
    
    // ============================================
    // ADMIN FUNCTIONS
    // ============================================
    
    /**
     * @notice Toggle global pause
     */
    function setGlobalPause(bool paused) external onlyRole(ADMIN_ROLE) {
        globalPaused = paused;
        emit GlobalPauseToggled(paused);
    }
    
    /**
     * @notice Toggle pause for a specific token
     */
    function setTokenPause(address token, bool paused) external onlyRole(ADMIN_ROLE) {
        tokenPaused[token] = paused;
        emit TokenPauseToggled(token, paused);
    }
    
    /**
     * @notice Update bet limits
     * @param _minBetAmount Minimum bet amount in USDC
     * @param _maxBetAmount Maximum bet amount in USDC
     * @param _maxPotentialPayout Maximum potential payout per bet
     */
    function setBetLimits(
        uint256 _minBetAmount, 
        uint256 _maxBetAmount,
        uint256 _maxPotentialPayout
    ) external onlyRole(ADMIN_ROLE) {
        require(_minBetAmount > 0, "Min must be > 0");
        require(_maxBetAmount >= _minBetAmount, "Max must be >= min");
        require(_maxPotentialPayout > 0, "Max payout must be > 0");
        
        minBetAmount = _minBetAmount;
        maxBetAmount = _maxBetAmount;
        maxPotentialPayout = _maxPotentialPayout;
        
        emit BetLimitsUpdated(_minBetAmount, _maxBetAmount, _maxPotentialPayout);
    }
    
    /**
     * @notice Update keeper bounty amounts
     * @param _settlementBountyPer5 Bounty per 5 settled bets
     * @param _refundBounty Bounty for refund operations
     */
    function setBounties(uint256 _settlementBountyPer5, uint256 _refundBounty) external onlyRole(ADMIN_ROLE) {
        settlementBountyPer5 = _settlementBountyPer5;
        refundBounty = _refundBounty;
        emit BountyUpdated(_settlementBountyPer5, _refundBounty);
    }
    
    /**
     * @notice Update maximum delay before window start
     * @param _maxDelay Maximum seconds in future for window start
     */
    function setMaxDelayBeforeWindow(uint256 _maxDelay) external onlyRole(ADMIN_ROLE) {
        require(_maxDelay > minDelayBeforeWindow, "Must be > minDelayBeforeWindow");
        require(_maxDelay <= 1 hours, "Max delay cannot exceed 1 hour");
        maxDelayBeforeWindow = _maxDelay;
        emit MaxDelayUpdated(_maxDelay);
    }
    
    /**
     * @notice Update minimum delay before window start (anti-frontrun)
     * @param _minDelay Minimum seconds before window can start
     */
    function setMinDelayBeforeWindow(uint256 _minDelay) external onlyRole(ADMIN_ROLE) {
        require(_minDelay >= 5, "Min delay must be >= 5 seconds");
        require(_minDelay < maxDelayBeforeWindow, "Must be < maxDelayBeforeWindow");
        minDelayBeforeWindow = _minDelay;
        emit MinDelayUpdated(_minDelay);
    }
    
    /**
     * @notice Update window duration
     * @param _windowDuration Duration of betting window in seconds
     */
    function setWindowDuration(uint256 _windowDuration) external onlyRole(ADMIN_ROLE) {
        require(_windowDuration >= 10 && _windowDuration <= 300, "Window must be 10-300 seconds");
        windowDuration = _windowDuration;
        emit WindowDurationUpdated(_windowDuration);
    }
    
    /**
     * @notice Update refund timeout
     * @param _refundTimeout Time after bet end before refund is allowed
     */
    function setRefundTimeout(uint256 _refundTimeout) external onlyRole(ADMIN_ROLE) {
        require(_refundTimeout >= 1 hours && _refundTimeout <= 7 days, "Timeout must be 1 hour to 7 days");
        refundTimeout = _refundTimeout;
        emit RefundTimeoutUpdated(_refundTimeout);
    }
    
    /**
     * @notice Update minimum cardinality required for token registration
     * @param _minCardinality Minimum observation cardinality for TWAP
     */
    function setMinCardinality(uint256 _minCardinality) external onlyRole(ADMIN_ROLE) {
        require(_minCardinality >= 10 && _minCardinality <= 1000, "Cardinality must be 10-1000");
        minCardinality = _minCardinality;
        emit MinCardinalityUpdated(_minCardinality);
    }

    /**
     * @notice Update the price oracle address
     * @param _oracle New oracle address
     */
    function setOracle(address _oracle) external onlyRole(ADMIN_ROLE) {
        require(_oracle != address(0), "Invalid oracle");
        oracle = ITarpsPriceOracle(_oracle);
        emit OracleUpdated(_oracle);
    }
    
    /**
     * @notice Update token's perp engine (emergency only)
     */
    function updateTokenPerpEngine(address token, address newPerpEngine) external onlyRole(ADMIN_ROLE) {
        require(isTokenRegistered[token], "Token not registered");
        require(newPerpEngine != address(0), "Invalid engine");
        
        address oldEngine = tokenPerpEngine[token];
        tokenPerpEngine[token] = newPerpEngine;
        
        emit PerpEngineUpdated(token, oldEngine, newPerpEngine);
    }
    
    /**
     * @notice Rescue stuck tokens (emergency only)
     * @dev Should only be used if tokens are accidentally sent to contract
     */
    function rescueTokens(address tokenAddress, uint256 amount) external onlyRole(ADMIN_ROLE) {
        // Cannot rescue USDC that's backing active bets
        if (tokenAddress == address(usdc)) {
            uint256 balance = usdc.balanceOf(address(this));
            require(balance >= totalActiveCollateral, "Balance inconsistency");
            uint256 rescuable = balance - totalActiveCollateral;
            require(amount <= rescuable, "Cannot rescue active bet funds");
        }
        IERC20(tokenAddress).safeTransfer(msg.sender, amount);
    }
    
    // ============================================
    // VIEW HELPERS
    // ============================================
    
    /**
     * @notice Get full bet details by ID
     * @param betId The bet ID
     * @return bet The full bet struct
     */
    function getBet(uint256 betId) external view returns (Bet memory) {
        return bets[betId];
    }
    
    /**
     * @notice Get multiple bets at once
     * @param betIds Array of bet IDs
     * @return betList Array of bet structs
     */
    function getBets(uint256[] calldata betIds) external view returns (Bet[] memory betList) {
        betList = new Bet[](betIds.length);
        for (uint256 i = 0; i < betIds.length; i++) {
            betList[i] = bets[betIds[i]];
        }
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
