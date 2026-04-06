// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./TarpsToken.sol";
import "./TarpsPerpEngine.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title TarpsLauncher
 * @notice Helper contract to deploy TarpsToken and TarpsPerpEngine.
 * @dev Exists solely to reduce TarpsTokenFactory's bytecode size. Not upgradeable —
 *      deploy a new launcher and call TarpsTokenFactory.setLauncher() when logic changes.
 *      V2: uses Uniswap V2 Router instead of V3 PositionManager in deployPerpEngine.
 */
contract TarpsLauncher is Ownable {
    address public factory;

    constructor() Ownable(msg.sender) {}

    function setFactory(address _factory) external onlyOwner {
        require(_factory != address(0), "Invalid factory");
        factory = _factory;
    }

    modifier onlyFactory() {
        require(msg.sender == factory || msg.sender == owner(), "Caller is not factory or owner");
        _;
    }

    /**
     * @notice Deploy a new TarpsToken.
     */
    function deployToken(
        string memory name,
        string memory symbol,
        uint256 supply,
        address treasury,
        address usdc,
        address recipient,
        address swapRouter
    ) external onlyFactory returns (address) {
        TarpsToken token = new TarpsToken(name, symbol, supply, treasury, address(0), usdc, swapRouter);

        // Grant roles to the caller (factory)
        token.grantRole(token.DEFAULT_ADMIN_ROLE(), msg.sender);
        token.grantRole(token.ADMIN_ROLE(), msg.sender);

        // Renounce roles from the launcher
        token.renounceRole(token.ADMIN_ROLE(), address(this));
        token.renounceRole(token.DEFAULT_ADMIN_ROLE(), address(this));

        // Transfer initial supply to recipient
        token.transfer(recipient, supply);

        return address(token);
    }

    /**
     * @notice Deploy a new TarpsPerpEngine (V2: uniswapV2Router instead of positionManager).
     */
    function deployPerpEngine(
        address token,
        address usdc,
        address treasury,
        address oracle,
        address pool,
        address uniswapV2Router
    ) external onlyFactory returns (address) {
        TarpsPerpEngine engine = new TarpsPerpEngine(
            token,
            usdc,
            treasury,
            oracle,
            pool,
            uniswapV2Router
        );

        // Grant roles to the caller (factory)
        engine.grantRole(engine.DEFAULT_ADMIN_ROLE(), msg.sender);
        engine.grantRole(engine.ADMIN_ROLE(), msg.sender);

        // Renounce roles from the launcher
        engine.renounceRole(engine.ADMIN_ROLE(), address(this));
        engine.renounceRole(engine.DEFAULT_ADMIN_ROLE(), address(this));

        return address(engine);
    }
}
