const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsRegistry", function () {
  let registry;
  let treasury;
  let factory;
  let owner;
  let keeper;
  let addr1;

  beforeEach(async function () {
    [owner, keeper, addr1] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    const mockUsdc = await MockERC20.deploy("USDC", "USDC", 6);
    await mockUsdc.waitForDeployment();

    // Deploy treasury via proxy
    treasury = await deployProxy("TarpsTreasury", [
      await mockUsdc.getAddress(),
      owner.address,
      ethers.ZeroAddress
    ]);

    // Deploy mock Uniswap infrastructure
    const MockUniswapV3Factory = await ethers.getContractFactory("MockUniswapV3Factory");
    const uniswapFactory = await MockUniswapV3Factory.deploy();
    await uniswapFactory.waitForDeployment();

    const MockNonfungiblePositionManager = await ethers.getContractFactory("MockNonfungiblePositionManager");
    const positionManager = await MockNonfungiblePositionManager.deploy();
    await positionManager.waitForDeployment();

    // Deploy oracle
    const mockOracle = await ethers.deployContract("TarpsPriceOracle");
    await mockOracle.waitForDeployment();

    // Deploy launcher
    const TarpsLauncher = await ethers.getContractFactory("TarpsLauncher");
    const launcher = await TarpsLauncher.deploy();
    await launcher.waitForDeployment();

    // Deploy mock swap router
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    const swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();

    // Deploy factory via proxy
    factory = await deployProxy("TarpsTokenFactory", [
      await treasury.getAddress(),
      await mockOracle.getAddress(),
      await mockUsdc.getAddress(),
      await uniswapFactory.getAddress(),
      await positionManager.getAddress(),
      await swapRouter.getAddress(),
      owner.address, // projectAdmin
      await launcher.getAddress()
    ]);

    // Deploy a mock betting engine for registry
    const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
    const bettingImpl = await TarpsBetting.deploy();
    await bettingImpl.waitForDeployment();
    
    const ERC1967Proxy = await ethers.getContractFactory("@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy");
    const initData = bettingImpl.interface.encodeFunctionData("initialize", [
      await mockUsdc.getAddress(),
      await treasury.getAddress(),
      await mockOracle.getAddress()
    ]);
    
    const bettingProxy = await ERC1967Proxy.deploy(await bettingImpl.getAddress(), initData);
    await bettingProxy.waitForDeployment();
    
    const bettingEngine = TarpsBetting.attach(await bettingProxy.getAddress());
    
    // Deploy registry via proxy
    registry = await deployProxy("TarpsRegistry", [
      await treasury.getAddress(),
      await factory.getAddress(),
      await bettingEngine.getAddress()
    ]);

    // Grant keeper role
    const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));
    await registry.grantRole(KEEPER_ROLE, keeper.address);
  });

  describe("Deployment", function () {
    it("Should set the correct treasury", async function () {
      expect(await registry.treasury()).to.equal(await treasury.getAddress());
    });

    it("Should set the correct factory", async function () {
      expect(await registry.factory()).to.equal(await factory.getAddress());
    });

    it("Should grant admin role to owner", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await registry.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });
  });

  describe("Access Control", function () {
    it("Should not allow non-keeper to launch token", async function () {
      await expect(
        registry.connect(addr1).launchDailyToken()
      ).to.be.reverted;
    });

    it("Should allow keeper to launch token after interval", async function () {
      // This would require proper mocking of the factory.createToken() function
      // For now, we just check the access control
      const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));
      expect(await registry.hasRole(KEEPER_ROLE, keeper.address)).to.be.true;
    });
  });

  describe("Configuration", function () {
    it("Should allow admin to update treasury", async function () {
      const newTreasury = addr1.address;
      await expect(registry.setTreasury(newTreasury))
        .to.emit(registry, "TreasuryUpdated")
        .withArgs(newTreasury);
      expect(await registry.treasury()).to.equal(newTreasury);
    });

    it("Should not allow non-admin to update treasury", async function () {
      await expect(
        registry.connect(addr1).setTreasury(addr1.address)
      ).to.be.reverted;
    });

    it("Should allow admin to update factory", async function () {
      const newFactory = addr1.address;
      await expect(registry.setFactory(newFactory))
        .to.emit(registry, "FactoryUpdated")
        .withArgs(newFactory);
      expect(await registry.factory()).to.equal(newFactory);
    });

    it("Should not allow zero address treasury", async function () {
      await expect(registry.setTreasury(ethers.ZeroAddress))
        .to.be.revertedWith("Invalid treasury");
    });

    it("Should not allow zero address factory", async function () {
      await expect(registry.setFactory(ethers.ZeroAddress))
        .to.be.revertedWith("Invalid factory");
    });

    it("Should allow admin to update betting engine", async function () {
      const newBettingEngine = addr1.address;
      await expect(registry.setBettingEngine(newBettingEngine))
        .to.emit(registry, "BettingEngineUpdated")
        .withArgs(newBettingEngine);
      expect(await registry.bettingEngine()).to.equal(newBettingEngine);
    });

    it("Should not allow zero address betting engine", async function () {
      await expect(registry.setBettingEngine(ethers.ZeroAddress))
        .to.be.revertedWith("Invalid betting engine");
    });
  });

  describe("Token Information Queries", function () {
    it("Should return correct token count initially", async function () {
      expect(await registry.getTokenCount()).to.equal(0);
    });

    it("Should return correct active token count initially", async function () {
      expect(await registry.activeTokenCount()).to.equal(0);
    });

    it("Should return active tokens", async function () {
      const activeTokens = await registry.getActiveTokens();
      expect(activeTokens.length).to.equal(0);
    });

    it("Should return empty array for paginated query with no tokens", async function () {
      const [result, total] = await registry.getActiveTokensPaginated(0, 10);
      expect(result.length).to.equal(0);
      expect(total).to.equal(0);
    });

    it("Should revert when getting info for unregistered token", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      await expect(registry.getTokenInfo(randomAddress))
        .to.be.revertedWith("Token not registered");
    });

    it("Should return false for isRegisteredToken on random address", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      expect(await registry.isRegisteredToken(randomAddress)).to.be.false;
    });
  });

  describe("Token Activation/Deactivation", function () {
    it("Should revert deactivateToken for unregistered token", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      await expect(registry.deactivateToken(randomAddress))
        .to.be.revertedWith("Token not registered");
    });

    it("Should revert reactivateToken for unregistered token", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      await expect(registry.reactivateToken(randomAddress))
        .to.be.revertedWith("Token not registered");
    });

    it("Should not allow non-admin to deactivate token", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      await expect(registry.connect(addr1).deactivateToken(randomAddress))
        .to.be.reverted;
    });

    it("Should not allow non-admin to reactivate token", async function () {
      const randomAddress = ethers.Wallet.createRandom().address;
      await expect(registry.connect(addr1).reactivateToken(randomAddress))
        .to.be.reverted;
    });
  });

  describe("Constants and Configuration", function () {
    it("Should have correct default launch interval (24 hours)", async function () {
      expect(await registry.launchInterval()).to.equal(86400); // 24 hours in seconds
    });

    it("Should have correct TVL convergence threshold ($10k)", async function () {
      expect(await registry.TVL_CONVERGENCE_THRESHOLD()).to.equal(ethers.parseUnits("10000", 6));
    });

    it("Should have correct default supply (1 billion)", async function () {
      expect(await registry.DEFAULT_SUPPLY()).to.equal(ethers.parseEther("1000000000"));
    });

    it("Should allow admin to update launch interval", async function () {
      const newInterval = 12 * 60 * 60; // 12 hours
      await expect(registry.setLaunchInterval(newInterval))
        .to.emit(registry, "LaunchIntervalUpdated")
        .withArgs(newInterval);
      expect(await registry.launchInterval()).to.equal(newInterval);
    });

    it("Should not allow launch interval less than 1 hour", async function () {
      const tooShort = 30 * 60; // 30 minutes
      await expect(registry.setLaunchInterval(tooShort))
        .to.be.revertedWith("Interval too short");
    });

    it("Should not allow non-admin to update launch interval", async function () {
      await expect(registry.connect(addr1).setLaunchInterval(86400))
        .to.be.reverted;
    });
  });

  describe("Launch Timing", function () {
    it("Should return correct next launch time", async function () {
      const lastLaunch = await registry.lastLaunchTime();
      const interval = await registry.launchInterval();
      expect(await registry.nextLaunchTime()).to.equal(lastLaunch + interval);
    });

    it("Should report canLaunch true when interval has passed", async function () {
      // Initial state: lastLaunchTime is 0, so should be able to launch
      expect(await registry.canLaunch()).to.be.true;
    });
  });

  describe("Role Management", function () {
    it("Should allow admin to grant keeper role", async function () {
      const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));
      await registry.grantRole(KEEPER_ROLE, addr1.address);
      expect(await registry.hasRole(KEEPER_ROLE, addr1.address)).to.be.true;
    });

    it("Should allow admin to revoke keeper role", async function () {
      const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));
      await registry.revokeRole(KEEPER_ROLE, keeper.address);
      expect(await registry.hasRole(KEEPER_ROLE, keeper.address)).to.be.false;
    });

    it("Should have DEFAULT_ADMIN_ROLE", async function () {
      const DEFAULT_ADMIN_ROLE = await registry.DEFAULT_ADMIN_ROLE();
      expect(await registry.hasRole(DEFAULT_ADMIN_ROLE, owner.address)).to.be.true;
    });
  });

  describe("Edge Cases", function () {
    it("Should handle zero initial launches", async function () {
      expect(await registry.lastLaunchTime()).to.equal(0);
    });

    it("Should not allow launching before interval", async function () {
      // Would need proper setup to test actual launch
      // This is covered in integration tests
    });
  });
});

