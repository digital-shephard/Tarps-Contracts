// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "./interfaces/ITarpsToken.sol";
import "./interfaces/ITarpsPerpEngine.sol";
import "./interfaces/ITarpsBetting.sol";
import "./interfaces/ITarpsTreasury.sol";
import "./interfaces/IUniswapV2.sol";

interface ITarpsLauncher {
    function deployToken(
        string memory name,
        string memory symbol,
        uint256 supply,
        address treasury,
        address usdc,
        address recipient,
        address swapRouter
    ) external returns (address);

    function deployPerpEngine(
        address token,
        address usdc,
        address treasury,
        address oracle,
        address pool,
        address uniswapV2Router
    ) external returns (address);
}

/**
 * @title TarpsTokenFactory
 * @notice The Forge — deploys new tokens + perp engines with Uniswap V2 pairs.
 * @dev Uses a shared upgradeable betting engine for all tokens.
 */
contract TarpsTokenFactory is AccessControlUpgradeable, UUPSUpgradeable {
    bytes32 public constant ADMIN_ROLE    = keccak256("ADMIN_ROLE");
    bytes32 public constant REGISTRY_ROLE = keccak256("REGISTRY_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    address public treasury;
    address public priceOracle;
    address public usdc;
    address public uniswapV2Factory;
    address public uniswapV2Router;
    address public projectAdmin;
    address public launcher;

    uint256 public tokenCounter;
    uint256 public seedLiquidityBps = 100; // 1% of treasury seed fund per launch

    bool public launchPaused;

    struct TokenConfig {
        string name;
        string symbol;
        uint256 initialSupply;
    }

    event LaunchPauseToggled(bool paused);
    event BettingPauseSet(address indexed bettingEngine, address indexed token, bool globalPause, bool tokenPause);
    event TokenCreated(
        address indexed token,
        address indexed perpEngine,
        address pair,
        string name,
        string symbol,
        uint256 supply,
        uint256 seedAmount
    );
    event TokensRescued(address indexed token, uint256 amount);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() { _disableInitializers(); }

    function initialize(
        address _treasury,
        address _priceOracle,
        address _usdc,
        address _uniswapV2Factory,
        address _uniswapV2Router,
        address _projectAdmin,
        address _launcher
    ) public initializer {
        __AccessControl_init();
        __UUPSUpgradeable_init();

        require(_treasury     != address(0), "Invalid treasury");
        require(_priceOracle  != address(0), "Invalid oracle");
        require(_usdc         != address(0), "Invalid USDC");
        require(_uniswapV2Router != address(0), "Invalid router");
        require(_launcher     != address(0), "Invalid launcher");

        treasury        = _treasury;
        priceOracle     = _priceOracle;
        usdc            = _usdc;
        uniswapV2Factory = _uniswapV2Factory;
        uniswapV2Router  = _uniswapV2Router;
        projectAdmin    = _projectAdmin;
        launcher        = _launcher;
        seedLiquidityBps = 100;

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ADMIN_ROLE, msg.sender);
        _grantRole(UPGRADER_ROLE, msg.sender);
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}

    /**
     * @notice Create a new token with perp engine and Uniswap V2 pair.
     * @param config Token configuration
     * @param bettingEngine Shared betting engine address
     */
    function createToken(TokenConfig memory config, address bettingEngine)
        external
        onlyRole(REGISTRY_ROLE)
        returns (address token, address perpEngine, uint256 seedAmount)
    {
        require(!launchPaused, "Launches paused");
        require(bettingEngine != address(0), "Invalid betting engine");
        tokenCounter++;

        // Seed liquidity: % of treasury's USDC balance
        seedAmount = (IERC20(usdc).balanceOf(treasury) * seedLiquidityBps) / 10000;
        require(seedAmount > 0, "Treasury has no USDC");

        // Deploy token (pool not set yet)
        token = ITarpsLauncher(launcher).deployToken(
            config.name,
            config.symbol,
            config.initialSupply,
            treasury,
            usdc,
            address(this),
            uniswapV2Router
        );

        // Create the V2 pair and get its address
        address pair = _createUniswapV2Pair(token);

        // Deploy perp engine (not upgradeable — new launcher needed when logic changes)
        perpEngine = ITarpsLauncher(launcher).deployPerpEngine(
            token,
            usdc,
            treasury,
            priceOracle,
            pair,
            uniswapV2Router
        );

        ITarpsToken newToken = ITarpsToken(token);
        ITarpsPerpEngine newPerpEngine = ITarpsPerpEngine(perpEngine);

        // Grant BETTING_ROLE to the betting engine
        newPerpEngine.grantRole(newPerpEngine.BETTING_ROLE(), bettingEngine);

        // Grant roles on token
        newToken.grantRole(newToken.DEFAULT_ADMIN_ROLE(), projectAdmin);
        newToken.grantRole(newToken.ADMIN_ROLE(), projectAdmin);
        newToken.grantRole(newToken.ADMIN_ROLE(), address(this));
        newToken.grantRole(newToken.ADMIN_ROLE(), msg.sender); // Registry
        newToken.setTaxExempt(pair,          true);
        newToken.setTaxExempt(perpEngine,    true);
        newToken.setTaxExempt(bettingEngine, true);

        // Grant roles on perp engine
        newPerpEngine.grantRole(newPerpEngine.DEFAULT_ADMIN_ROLE(), projectAdmin);
        newPerpEngine.grantRole(newPerpEngine.ADMIN_ROLE(), projectAdmin);
        newPerpEngine.grantRole(newPerpEngine.ADMIN_ROLE(), msg.sender); // Registry

        // Grant distributor role in treasury
        ITarpsTreasury(treasury).grantDistributorRole(token);
        ITarpsTreasury(treasury).grantDistributorRole(perpEngine);

        // Register token in shared betting engine
        ITarpsBetting(bettingEngine).registerToken(token, pair, perpEngine);

        // Add liquidity and set LP token address on perp engine.
        // NOTE: setPoolAddress is intentionally called AFTER _addLiquidity. If the
        // pair address were set first, the router's transferFrom(factory → pair) would
        // be treated as a taxable sell and withhold tokens, breaking the addLiquidity call.
        uint256 liquidityAmount = (config.initialSupply * 9990) / 10000;
        uint256 adminAmount     = config.initialSupply - liquidityAmount;

        _addLiquidity(token, pair, liquidityAmount, perpEngine, seedAmount);

        // Transfer remaining tokens to project admin (not the pair, so no sell tax)
        if (adminAmount > 0) {
            newToken.transfer(projectAdmin, adminAmount);
        }

        // Activate taxes — pool address live, all future transfers taxed
        newToken.setPoolAddress(pair);

        emit TokenCreated(token, perpEngine, pair, config.name, config.symbol, config.initialSupply, seedAmount);
        return (token, perpEngine, seedAmount);
    }

    /**
     * @notice Create a Uniswap V2 pair for token/USDC.
     */
    function _createUniswapV2Pair(address token) internal returns (address pair) {
        pair = IUniswapV2Factory(uniswapV2Factory).createPair(token, usdc);
        return pair;
    }

    /**
     * @notice Add initial liquidity to V2 pair and set LP token address on PerpEngine.
     * @dev LP tokens go directly to the PerpEngine via the router's `to` parameter.
     */
    function _addLiquidity(
        address token,
        address pair,
        uint256 tokenAmount,
        address perpEngine,
        uint256 seedAmount
    ) internal {
        // Pull seed USDC from treasury
        ITarpsTreasury(treasury).withdrawUSDC(address(this), seedAmount);

        IERC20(token).approve(uniswapV2Router, tokenAmount);
        IERC20(usdc).approve(uniswapV2Router, seedAmount);

        // LP tokens go directly to PerpEngine
        IUniswapV2Router02(uniswapV2Router).addLiquidity(
            token,
            usdc,
            tokenAmount,
            seedAmount,
            0, // amountAMin = 0 (initial liquidity, no reference price)
            0, // amountBMin = 0
            perpEngine,
            block.timestamp
        );

        // Inform PerpEngine which address is its LP token (= the pair itself)
        ITarpsPerpEngine(perpEngine).setLPTokenAddress(pair);
    }

    // ============================================
    // ADMIN SETTERS
    // ============================================

    function setSeedLiquidityBps(uint256 _bps) external onlyRole(ADMIN_ROLE) {
        require(_bps > 0 && _bps <= 1000, "Must be 0.01%-10%");
        seedLiquidityBps = _bps;
    }

    function setLauncher(address _launcher) external onlyRole(ADMIN_ROLE) {
        require(_launcher != address(0), "Invalid launcher");
        launcher = _launcher;
    }

    /**
     * @notice Update Uniswap V2 addresses (used during V2 migration).
     * @dev These overwrite the storage slots previously held by uniswapV3Factory
     *      and uniswapV3PositionManager. Call this right after upgrading the impl.
     */
    function setUniswapV2Addresses(address _v2Factory, address _v2Router) external onlyRole(ADMIN_ROLE) {
        require(_v2Factory != address(0), "Invalid V2 factory");
        require(_v2Router  != address(0), "Invalid V2 router");
        uniswapV2Factory = _v2Factory;
        uniswapV2Router  = _v2Router;
    }

    /**
     * @notice Update the price oracle address.
     */
    function setPriceOracle(address _oracle) external onlyRole(ADMIN_ROLE) {
        require(_oracle != address(0), "Invalid oracle");
        priceOracle = _oracle;
    }

    // ============================================
    // PAUSE CONTROLS
    // ============================================

    function setLaunchPause(bool paused) external onlyRole(ADMIN_ROLE) {
        launchPaused = paused;
        emit LaunchPauseToggled(paused);
    }

    function setBettingGlobalPause(address bettingEngine, bool paused) external onlyRole(ADMIN_ROLE) {
        ITarpsBetting(bettingEngine).setGlobalPause(paused);
        emit BettingPauseSet(bettingEngine, address(0), paused, false);
    }

    function setBettingTokenPause(address bettingEngine, address token, bool paused) external onlyRole(ADMIN_ROLE) {
        ITarpsBetting(bettingEngine).setTokenPause(token, paused);
        emit BettingPauseSet(bettingEngine, token, false, paused);
    }

    function emergencyPauseAll(address bettingEngine) external onlyRole(ADMIN_ROLE) {
        launchPaused = true;
        ITarpsBetting(bettingEngine).setGlobalPause(true);
        emit LaunchPauseToggled(true);
        emit BettingPauseSet(bettingEngine, address(0), true, false);
    }

    function rescueTokens(address token, uint256 amount) external onlyRole(ADMIN_ROLE) {
        if (token == address(0)) {
            (bool success, ) = msg.sender.call{value: amount}("");
            require(success, "ETH transfer failed");
        } else {
            IERC20(token).transfer(msg.sender, amount);
        }
        emit TokensRescued(token, amount);
    }

    receive() external payable {}
}
