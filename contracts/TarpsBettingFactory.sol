// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/**
 * @title ITarpsBettingInit
 * @notice Minimal interface for TarpsBetting initialization and role management
 */
interface ITarpsBettingInit {
    function initialize(address usdc, address treasury, address oracle) external;
    function grantRole(bytes32 role, address account) external;
    function renounceRole(bytes32 role, address account) external;
    function DEFAULT_ADMIN_ROLE() external view returns (bytes32);
    function ADMIN_ROLE() external view returns (bytes32);
    function UPGRADER_ROLE() external view returns (bytes32);
}

/**
 * @title TarpsBettingFactory
 * @notice Factory for atomic deployment of TarpsBetting proxy
 * @dev Deploys proxy and initializes in single transaction to prevent front-running
 *      Only owner can deploy, and only with approved implementations
 */
contract TarpsBettingFactory is Ownable {
    // Precomputed role hashes (same as in TarpsBetting)
    bytes32 public constant DEFAULT_ADMIN_ROLE = 0x00;
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    
    // Approved implementations whitelist
    mapping(address => bool) public approvedImplementations;
    
    event BettingDeployed(
        address indexed proxy,
        address indexed implementation,
        address indexed admin
    );
    
    event ImplementationApproved(address indexed implementation);
    event ImplementationRevoked(address indexed implementation);
    
    constructor() Ownable(msg.sender) {}
    
    /**
     * @notice Approve an implementation for use
     * @param implementation Address of the TarpsBetting implementation
     */
    function approveImplementation(address implementation) external onlyOwner {
        require(implementation != address(0), "Invalid implementation");
        require(implementation.code.length > 0, "Implementation not a contract");
        require(!approvedImplementations[implementation], "Already approved");
        
        approvedImplementations[implementation] = true;
        emit ImplementationApproved(implementation);
    }
    
    /**
     * @notice Revoke an implementation approval
     * @param implementation Address of the implementation to revoke
     */
    function revokeImplementation(address implementation) external onlyOwner {
        require(approvedImplementations[implementation], "Not approved");
        
        approvedImplementations[implementation] = false;
        emit ImplementationRevoked(implementation);
    }

    /**
     * @notice Deploy a new TarpsBetting proxy with atomic initialization
     * @param implementation Address of the TarpsBetting implementation (must be approved)
     * @param usdc USDC token address
     * @param treasury TarpsTreasury address
     * @param oracle TarpsPriceOracle address
     * @param admin Address to receive admin roles
     * @return proxy Address of the deployed proxy
     */
    function deployBetting(
        address implementation,
        address usdc,
        address treasury,
        address oracle,
        address admin
    ) external onlyOwner returns (address proxy) {
        require(approvedImplementations[implementation], "Implementation not approved");
        require(usdc != address(0), "Invalid USDC");
        require(treasury != address(0), "Invalid treasury");
        require(oracle != address(0), "Invalid oracle");
        require(admin != address(0), "Invalid admin");

        // Encode initialization call using function selector
        bytes memory initData = abi.encodeWithSelector(
            ITarpsBettingInit.initialize.selector,
            usdc,
            treasury,
            oracle
        );

        // Deploy proxy and initialize atomically
        ERC1967Proxy proxyContract = new ERC1967Proxy(implementation, initData);
        proxy = address(proxyContract);

        // Transfer admin roles to specified admin
        ITarpsBettingInit betting = ITarpsBettingInit(proxy);
        
        // Grant roles to the specified admin
        betting.grantRole(DEFAULT_ADMIN_ROLE, admin);
        betting.grantRole(ADMIN_ROLE, admin);
        betting.grantRole(UPGRADER_ROLE, admin);
        
        // Renounce factory's roles (factory was initial admin from initialize)
        betting.renounceRole(ADMIN_ROLE, address(this));
        betting.renounceRole(UPGRADER_ROLE, address(this));
        betting.renounceRole(DEFAULT_ADMIN_ROLE, address(this));

        emit BettingDeployed(proxy, implementation, admin);
    }
}

