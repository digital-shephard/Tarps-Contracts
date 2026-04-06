// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "./interfaces/ITarpsTokenFactory.sol";
import "./interfaces/ITarpsToken.sol";
import "./interfaces/ITarpsPerpEngine.sol";
import "./interfaces/ITarpsTreasury.sol";

/**
 * @title TarpsRegistry
 * @notice The Orchestrator - Manages all tokens, launches, and global state
 */
contract TarpsRegistry is AccessControlUpgradeable, UUPSUpgradeable {
    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    address public treasury;
    address public factory;
    address public bettingEngine; // Shared upgradeable betting engine
    
    struct TokenInfo {
        address tokenAddress;
        address perpEngine;
        string name;
        string symbol;
        uint256 launchTimestamp;
        uint256 tvl;
        bool isActive;
        bool taxConverged; // Track if tax stage 1 has been triggered
        uint256 seedAmount; // USDC seed liquidity used at launch (6 decimals)
    }
    
    TokenInfo[] public tokens;
    // tokenIndex stores index + 1 (0 means not registered)
    mapping(address => uint256) public tokenIndex;
    
    uint256 public launchInterval = 24 hours;
    uint256 public lastLaunchTime;
    uint256 public constant TVL_CONVERGENCE_THRESHOLD = 10_000e6; // $10k USDC
    uint256 public constant DEFAULT_SUPPLY = 1_000_000_000 * 10**18; // 1 billion tokens
    uint256 public activeTokenCount;
    
    event TokenLaunched(
        address indexed token,
        address indexed perpEngine,
        string name,
        string symbol,
        uint256 timestamp,
        uint256 seedAmount
    );
    event TokenDeactivated(address indexed token);
    event TokenReactivated(address indexed token);
    event TVLUpdated(address indexed token, uint256 newTVL);
    event TaxConvergenceTriggered(address indexed token, uint256 tvl);
    event TreasuryUpdated(address newTreasury);
    event FactoryUpdated(address newFactory);
    event BettingEngineUpdated(address newBettingEngine);
    event LaunchIntervalUpdated(uint256 newInterval);
    
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() { _disableInitializers(); }

    function initialize(address _treasury, address _factory, address _bettingEngine) public initializer {
        __AccessControl_init();
        __UUPSUpgradeable_init();

        require(_treasury != address(0), "Invalid treasury");
        require(_factory != address(0), "Invalid factory");
        require(_bettingEngine != address(0), "Invalid betting engine");

        treasury = _treasury;
        factory = _factory;
        bettingEngine = _bettingEngine;
        launchInterval = 24 hours;

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
        _grantRole(KEEPER_ROLE, msg.sender);
        _grantRole(UPGRADER_ROLE, msg.sender);
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
    
    /**
     * @notice Check if a token is registered
     */
    function isRegisteredToken(address token) public view returns (bool) {
        return tokenIndex[token] != 0;
    }
    
    /**
     * @notice Get the actual array index for a token (reverts if not registered)
     */
    function _getTokenIndex(address token) internal view returns (uint256) {
        uint256 idx = tokenIndex[token];
        require(idx != 0, "Token not registered");
        return idx - 1; // Convert from 1-based to 0-based
    }
    
    /**
     * @notice Launch a new daily token with default config (called by Keeper)
     */
    function launchDailyToken() external onlyRole(KEEPER_ROLE) returns (address token, address perpEngine, uint256 seedAmount) {
        // Generate default name/symbol
        uint256 tokenId = tokens.length + 1;
        string memory name = string(abi.encodePacked("TarpsToken", _toString(tokenId)));
        string memory symbol = string(abi.encodePacked("TARPS", _toString(tokenId)));
        
        ITarpsTokenFactory.TokenConfig memory config = ITarpsTokenFactory.TokenConfig({
            name: name,
            symbol: symbol,
            initialSupply: DEFAULT_SUPPLY
        });
        
        return _launchToken(config);
    }

    /**
     * @notice Launch a new token with custom config (called by Keeper/Admin)
     */
    function launchTokenWithConfig(ITarpsTokenFactory.TokenConfig memory config)
        external
        onlyRole(KEEPER_ROLE)
        returns (address token, address perpEngine, uint256 seedAmount)
    {
        require(bytes(config.name).length > 0, "Invalid name");
        require(bytes(config.symbol).length > 0, "Invalid symbol");
        require(config.initialSupply > 0, "Invalid supply");

        return _launchToken(config);
    }

    /**
     * @notice Internal function to launch a token
     */
    function _launchToken(ITarpsTokenFactory.TokenConfig memory config)
        internal
        returns (address token, address perpEngine, uint256 seedAmount)
    {
        require(block.timestamp >= lastLaunchTime + launchInterval, "Too early");

        // Call factory to deploy token and perp engine
        (token, perpEngine, seedAmount) = ITarpsTokenFactory(factory).createToken(config, bettingEngine);

        // Validate return values
        require(token != address(0), "Invalid token address");
        require(perpEngine != address(0), "Invalid perpEngine address");

        // Register the new token
        TokenInfo memory newToken = TokenInfo({
            tokenAddress: token,
            perpEngine: perpEngine,
            name: config.name,
            symbol: config.symbol,
            launchTimestamp: block.timestamp,
            tvl: 0,
            isActive: true,
            taxConverged: false,
            seedAmount: seedAmount
        });

        tokens.push(newToken);
        tokenIndex[token] = tokens.length; // Store index + 1 (1-based)
        activeTokenCount++;
        lastLaunchTime = block.timestamp;

        emit TokenLaunched(token, perpEngine, config.name, config.symbol, block.timestamp, seedAmount);
    }
    
    /**
     * @notice Sync TVL for a token from the perp engine
     * @dev Reads from perp engine's calculated LP value and triggers tax convergence if threshold met
     */
    function syncTVL(address token) external onlyRole(KEEPER_ROLE) {
        uint256 idx = _getTokenIndex(token);
        TokenInfo storage tokenInfo = tokens[idx];
        
        // Trigger LP value recalculation in perp engine
        ITarpsPerpEngine(tokenInfo.perpEngine).updateLPValue();
        
        // Read the new value from perp engine
        uint256 newTVL = ITarpsPerpEngine(tokenInfo.perpEngine).getTotalBacking();
        _updateTVLAndCheckThreshold(token, tokenInfo, newTVL);
    }
    
    /**
     * @notice Manually update TVL for a token (for testing or manual override)
     * @param token Token address
     * @param newTVL New TVL value
     */
    function updateTVL(address token, uint256 newTVL) external onlyRole(KEEPER_ROLE) {
        uint256 idx = _getTokenIndex(token);
        TokenInfo storage tokenInfo = tokens[idx];
        
        _updateTVLAndCheckThreshold(token, tokenInfo, newTVL);
    }
    
    /**
     * @notice Internal function to update TVL and check tax convergence threshold
     */
    function _updateTVLAndCheckThreshold(address token, TokenInfo storage tokenInfo, uint256 newTVL) internal {
        tokenInfo.tvl = newTVL;
        
        // Check if we should trigger tax convergence (only once)
        if (newTVL >= TVL_CONVERGENCE_THRESHOLD && tokenInfo.isActive && !tokenInfo.taxConverged) {
            ITarpsToken(token).setTaxStage(1);
            tokenInfo.taxConverged = true;
            emit TaxConvergenceTriggered(token, newTVL);
        }
        
        emit TVLUpdated(token, newTVL);
    }
    
    /**
     * @notice Deactivate a token
     * @param token Token address to deactivate
     */
    function deactivateToken(address token) external onlyRole(ADMIN_ROLE) {
        uint256 idx = _getTokenIndex(token);
        TokenInfo storage tokenInfo = tokens[idx];
        require(tokenInfo.isActive, "Already inactive");
        
        tokenInfo.isActive = false;
        activeTokenCount--;
        emit TokenDeactivated(token);
    }
    
    /**
     * @notice Reactivate a deactivated token
     * @param token Token address to reactivate
     */
    function reactivateToken(address token) external onlyRole(ADMIN_ROLE) {
        uint256 idx = _getTokenIndex(token);
        TokenInfo storage tokenInfo = tokens[idx];
        require(!tokenInfo.isActive, "Already active");
        
        tokenInfo.isActive = true;
        activeTokenCount++;
        emit TokenReactivated(token);
    }
    
    /**
     * @notice Get all active tokens
     */
    function getActiveTokens() external view returns (TokenInfo[] memory) {
        TokenInfo[] memory activeTokens = new TokenInfo[](activeTokenCount);
        uint256 j = 0;
        for (uint256 i = 0; i < tokens.length && j < activeTokenCount; i++) {
            if (tokens[i].isActive) {
                activeTokens[j] = tokens[i];
                j++;
            }
        }
        
        return activeTokens;
    }
    
    /**
     * @notice Get active tokens with pagination
     * @param offset Starting index
     * @param limit Maximum number of tokens to return
     */
    function getActiveTokensPaginated(uint256 offset, uint256 limit) 
        external 
        view 
        returns (TokenInfo[] memory result, uint256 total) 
    {
        total = activeTokenCount;
        
        if (offset >= total || limit == 0) {
            return (new TokenInfo[](0), total);
        }
        
        uint256 remaining = total - offset;
        uint256 resultSize = remaining < limit ? remaining : limit;
        result = new TokenInfo[](resultSize);
        
        uint256 found = 0;
        uint256 added = 0;
        
        for (uint256 i = 0; i < tokens.length && added < resultSize; i++) {
            if (tokens[i].isActive) {
                if (found >= offset) {
                    result[added] = tokens[i];
                    added++;
                }
                found++;
            }
        }
        
        return (result, total);
    }
    
    /**
     * @notice Get token info by address
     */
    function getTokenInfo(address token) external view returns (TokenInfo memory) {
        uint256 idx = _getTokenIndex(token);
        return tokens[idx];
    }
    
    /**
     * @notice Get total number of launched tokens
     */
    function getTokenCount() external view returns (uint256) {
        return tokens.length;
    }

    /**
     * @notice Get pending rewards for a user across all launched tokens in one call
     * @param user The user address
     * @return tokenAddresses All token addresses
     * @return pendingAmounts Pending USDC reward per token (1e6), index-aligned with tokenAddresses
     * @return total Sum of all pending rewards (1e6 USDC)
     */
    function getAllPendingRewards(address user)
        external
        view
        returns (address[] memory tokenAddresses, uint256[] memory pendingAmounts, uint256 total)
    {
        uint256 len = tokens.length;
        tokenAddresses = new address[](len);
        pendingAmounts = new uint256[](len);

        for (uint256 i = 0; i < len; i++) {
            address token = tokens[i].tokenAddress;
            uint256 pending = ITarpsTreasury(treasury).getPendingRewards(user, token);
            tokenAddresses[i] = token;
            pendingAmounts[i] = pending;
            total += pending;
        }
    }
    
    /**
     * @notice Get the timestamp when next launch is available
     */
    function nextLaunchTime() external view returns (uint256) {
        return lastLaunchTime + launchInterval;
    }
    
    /**
     * @notice Check if a new token can be launched now
     */
    function canLaunch() external view returns (bool) {
        return block.timestamp >= lastLaunchTime + launchInterval;
    }
    
    /**
     * @notice Admin function to update treasury
     */
    function setTreasury(address _treasury) external onlyRole(ADMIN_ROLE) {
        require(_treasury != address(0), "Invalid treasury");
        treasury = _treasury;
        emit TreasuryUpdated(_treasury);
    }
    
    /**
     * @notice Admin function to update factory
     */
    function setFactory(address _factory) external onlyRole(ADMIN_ROLE) {
        require(_factory != address(0), "Invalid factory");
        factory = _factory;
        emit FactoryUpdated(_factory);
    }
    
    /**
     * @notice Admin function to update betting engine
     */
    function setBettingEngine(address _bettingEngine) external onlyRole(ADMIN_ROLE) {
        require(_bettingEngine != address(0), "Invalid betting engine");
        bettingEngine = _bettingEngine;
        emit BettingEngineUpdated(_bettingEngine);
    }
    
    /**
     * @notice Admin function to update launch interval
     * @param _interval New interval in seconds (minimum 1 hour)
     */
    function setLaunchInterval(uint256 _interval) external onlyRole(ADMIN_ROLE) {
        require(_interval >= 1 hours, "Interval too short");
        launchInterval = _interval;
        emit LaunchIntervalUpdated(_interval);
    }

    /**
     * @notice Admin function to override lastLaunchTime (for testing / emergency launches)
     */
    function setLastLaunchTime(uint256 ts) external onlyRole(ADMIN_ROLE) {
        lastLaunchTime = ts;
    }
    
    /**
     * @notice Helper to convert uint to string
     */
    function _toString(uint256 value) internal pure returns (string memory) {
        if (value == 0) {
            return "0";
        }
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + uint256(value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}
