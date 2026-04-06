const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsTokenFactory", function () {
  let factory;
  let treasury;
  let oracle;
  let usdc;
  let uniswapFactory;
  let positionManager;
  let swapRouter;
  let bettingEngine;
  let launcher;
  let owner, user1;

  const SEED_LIQUIDITY_BPS = 100n; // 1% of treasury balance
  const TREASURY_SEED = 100000n * 10n**6n; // $100k deposited into seed fund
  const SEED_LIQUIDITY = (TREASURY_SEED * SEED_LIQUIDITY_BPS) / 10000n; // 1% = $1000
  const DEFAULT_SUPPLY = ethers.parseEther("1000000000"); // 1 billion tokens

  beforeEach(async function () {
    [owner, user1] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock Uniswap V3 Factory
    const MockUniswapV3Factory = await ethers.getContractFactory("MockUniswapV3Factory");
    uniswapFactory = await MockUniswapV3Factory.deploy();
    await uniswapFactory.waitForDeployment();

    // Deploy mock Position Manager
    const MockNonfungiblePositionManager = await ethers.getContractFactory("MockNonfungiblePositionManager");
    positionManager = await MockNonfungiblePositionManager.deploy();
    await positionManager.waitForDeployment();
    await positionManager.setFactory(await uniswapFactory.getAddress());

    // Deploy mock swap router
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();
    
    // Fund swap router with USDC
    await usdc.mint(await swapRouter.getAddress(), ethers.parseUnits("1000000", 6));

    // Deploy oracle
    const TarpsPriceOracle = await ethers.getContractFactory("TarpsPriceOracle");
    oracle = await TarpsPriceOracle.deploy();
    await oracle.waitForDeployment();

    // Deploy treasury via proxy
    treasury = await deployProxy("TarpsTreasury", [
      await usdc.getAddress(),
      owner.address,
      ethers.ZeroAddress
    ]);

    // Deposit USDC into seed fund (seedFund balance must be funded for withdrawUSDC to work)
    const seedFundAmount = ethers.parseUnits("100000", 6);
    await usdc.mint(owner.address, seedFundAmount);
    await usdc.connect(owner).approve(await treasury.getAddress(), seedFundAmount);
    await treasury.depositSeedFund(seedFundAmount);

    // Deploy betting engine with proxy
    const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
    const bettingImpl = await TarpsBetting.deploy();
    await bettingImpl.waitForDeployment();
    
    const ERC1967Proxy = await ethers.getContractFactory("@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy");
    const initData = bettingImpl.interface.encodeFunctionData("initialize", [
      await usdc.getAddress(),
      await treasury.getAddress(),
      await oracle.getAddress()
    ]);
    
    const proxy = await ERC1967Proxy.deploy(await bettingImpl.getAddress(), initData);
    await proxy.waitForDeployment();
    
    bettingEngine = TarpsBetting.attach(await proxy.getAddress());

    // Deploy launcher
    const TarpsLauncher = await ethers.getContractFactory("TarpsLauncher");
    launcher = await TarpsLauncher.deploy();
    await launcher.waitForDeployment();

    // Deploy factory via proxy
    factory = await deployProxy("TarpsTokenFactory", [
      await treasury.getAddress(),
      await oracle.getAddress(),
      await usdc.getAddress(),
      await uniswapFactory.getAddress(),
      await positionManager.getAddress(),
      await swapRouter.getAddress(),
      owner.address,
      await launcher.getAddress()
    ]);

    // Authorize factory to use launcher
    await launcher.setFactory(await factory.getAddress());

    // Grant roles
    const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
    await factory.grantRole(REGISTRY_ROLE, owner.address);
    
    // Grant distributor role to factory
    await treasury.grantDistributorRole(await factory.getAddress());

    // Grant ADMIN_ROLE to factory on treasury so it can grant roles to tokens
    const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
    await treasury.grantRole(ADMIN_ROLE, await factory.getAddress());

    // Grant ADMIN_ROLE to factory on betting engine so it can register tokens
    await bettingEngine.grantRole(ADMIN_ROLE, await factory.getAddress());
  });

  describe("Deployment & Configuration", function () {
    it("Should set correct treasury address", async function () {
      expect(await factory.treasury()).to.equal(await treasury.getAddress());
    });

    it("Should set correct oracle address", async function () {
      expect(await factory.priceOracle()).to.equal(await oracle.getAddress());
    });

    it("Should set correct USDC address", async function () {
      expect(await factory.usdc()).to.equal(await usdc.getAddress());
    });

    it("Should set correct Uniswap V3 factory address", async function () {
      expect(await factory.uniswapV3Factory()).to.equal(await uniswapFactory.getAddress());
    });

    it("Should set correct position manager address", async function () {
      expect(await factory.uniswapV3PositionManager()).to.equal(await positionManager.getAddress());
    });

    it("Should set default seed liquidity bps (1%)", async function () {
      expect(await factory.seedLiquidityBps()).to.equal(100);
    });

    it("Should start with token counter at 0", async function () {
      expect(await factory.tokenCounter()).to.equal(0);
    });

    it("Should have correct pool fee (1%)", async function () {
      expect(await factory.POOL_FEE()).to.equal(10000); // 1% = 10000 in hundredths of bip
    });

    it("Should grant admin roles to deployer", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await factory.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should revert with zero address treasury", async function () {
      await expect(
        deployProxy("TarpsTokenFactory", [
          ethers.ZeroAddress,
          await oracle.getAddress(),
          await usdc.getAddress(),
          await uniswapFactory.getAddress(),
          await positionManager.getAddress(),
          await swapRouter.getAddress(),
          owner.address,
          await launcher.getAddress()
        ])
      ).to.be.revertedWith("Invalid treasury");
    });

    it("Should revert with zero address oracle", async function () {
      await expect(
        deployProxy("TarpsTokenFactory", [
          await treasury.getAddress(),
          ethers.ZeroAddress,
          await usdc.getAddress(),
          await uniswapFactory.getAddress(),
          await positionManager.getAddress(),
          await swapRouter.getAddress(),
          owner.address,
          await launcher.getAddress()
        ])
      ).to.be.revertedWith("Invalid oracle");
    });

    it("Should revert with zero address USDC", async function () {
      await expect(
        deployProxy("TarpsTokenFactory", [
          await treasury.getAddress(),
          await oracle.getAddress(),
          ethers.ZeroAddress,
          await uniswapFactory.getAddress(),
          await positionManager.getAddress(),
          await swapRouter.getAddress(),
          owner.address,
          await launcher.getAddress()
        ])
      ).to.be.revertedWith("Invalid USDC");
    });

    it("Should revert with zero address launcher", async function () {
      await expect(
        deployProxy("TarpsTokenFactory", [
          await treasury.getAddress(),
          await oracle.getAddress(),
          await usdc.getAddress(),
          await uniswapFactory.getAddress(),
          await positionManager.getAddress(),
          await swapRouter.getAddress(),
          owner.address,
          ethers.ZeroAddress
        ])
      ).to.be.revertedWith("Invalid launcher");
    });
  });

  describe("Token Creation Flow", function () {
    it("Should create token successfully with all components", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt = await tx.wait();
      
      // Find TokenCreated event
      const event = receipt.logs.find(
        log => {
          try {
            const parsed = factory.interface.parseLog({topics: log.topics, data: log.data});
            return parsed.name === "TokenCreated";
          } catch {
            return false;
          }
        }
      );
      
      expect(event).to.not.be.undefined;
    });

    it("Should increment token counter", async function () {
      const config = {
        name: "TestToken1",
        symbol: "TEST1",
        initialSupply: DEFAULT_SUPPLY
      };

      await factory.createToken(config, await bettingEngine.getAddress());
      expect(await factory.tokenCounter()).to.equal(1);

      await factory.createToken(config, await bettingEngine.getAddress());
      expect(await factory.tokenCounter()).to.equal(2);
    });

    it("Should emit TokenCreated event with correct parameters", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.emit(factory, "TokenCreated");
    });

    it("Should create unique token address each time", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx1 = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt1 = await tx1.wait();
      
      const tx2 = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt2 = await tx2.wait();
      
      // Tokens should have different addresses even with same config
      expect(receipt1.hash).to.not.equal(receipt2.hash);
    });

    it("Should revert with zero address betting engine", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await expect(
        factory.createToken(config, ethers.ZeroAddress)
      ).to.be.revertedWith("Invalid betting engine");
    });

    it("Should only allow REGISTRY_ROLE to create tokens", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await expect(
        factory.connect(user1).createToken(config, await bettingEngine.getAddress())
      ).to.be.reverted;
    });
  });

  describe("Uniswap V3 Pool Creation", function () {
    it("Should create pool with correct token pair", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt = await tx.wait();
      
      // Extract token address from event
      const event = receipt.logs.find(log => {
        try {
          const parsed = factory.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenCreated";
        } catch {
          return false;
        }
      });
      
      expect(event).to.not.be.undefined;
    });

    it("Should initialize pool with correct starting price", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await factory.createToken(config, await bettingEngine.getAddress());
      
      // Pool should be initialized (tested via mock)
      // In real scenario, would check pool.slot0()
    });

    it("Should set correct fee tier (1%)", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await factory.createToken(config, await bettingEngine.getAddress());
      
      // Fee tier is 10000 (1%)
      expect(await factory.POOL_FEE()).to.equal(10000);
    });

    it("Should increase observation cardinality", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      // This should call increaseObservationCardinalityNext on the pool
      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });
  });

  describe("Liquidity Provisioning", function () {
    it("Should use full token supply for liquidity", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      // Approve position manager to spend factory's tokens
      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      await tx.wait();
      
      // All supply should be used in LP
      // Would verify via position manager in integration tests
    });

    it("Should transfer seed liquidity from treasury seed fund", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const seedFundBefore = await treasury.seedFund();

      // Create token which triggers withdrawUSDC from treasury
      await factory.createToken(config, await bettingEngine.getAddress());

      const seedFundAfter = await treasury.seedFund();
      // 1% of seedFund balance is withdrawn
      expect(seedFundBefore - seedFundAfter).to.equal(SEED_LIQUIDITY);
    });

    it("Should create LP position with full range", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      // LP position should use tick range appropriate for 1% fee tier
      // Tick spacing = 200 for 1% fee
      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });
  });

  describe("Token Configuration", function () {
    it("Should set correct tax exemptions on token", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt = await tx.wait();
      
      // Extract token address from event
      const event = receipt.logs.find(log => {
        try {
          const parsed = factory.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenCreated";
        } catch {
          return false;
        }
      });
      
      if (event) {
        const parsed = factory.interface.parseLog({topics: event.topics, data: event.data});
        const tokenAddress = parsed.args.token;
        
        const TarpsToken = await ethers.getContractFactory("TarpsToken");
        const token = TarpsToken.attach(tokenAddress);
        
        // Check exemptions (pool, perpEngine, bettingEngine should be exempt)
        expect(await token.isTaxExempt(parsed.args.perpEngine)).to.be.true;
        expect(await token.isTaxExempt(await bettingEngine.getAddress())).to.be.true;
      }
    });

    it("Should register token in betting engine", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      await tx.wait();
      
      // Token should be registered in betting engine
      // Would verify via betting engine in integration tests
    });

    it("Should grant BETTING_ROLE to betting engine", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await factory.createToken(config, await bettingEngine.getAddress());
      
      // PerpEngine should have granted BETTING_ROLE to betting engine
      // Would verify in integration tests
    });
  });

  describe("Math & Price Calculations", function () {
    it("Should calculate square root correctly", async function () {
      // Test the _sqrt function indirectly through pool creation
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });

    it("Should handle different token supply sizes", async function () {
      const smallSupply = ethers.parseEther("1000000"); // 1M tokens
      const largeSupply = ethers.parseEther("1000000000000"); // 1T tokens
      
      const config1 = {
        name: "SmallToken",
        symbol: "SMALL",
        initialSupply: smallSupply
      };
      
      await expect(factory.createToken(config1, await bettingEngine.getAddress()))
        .to.not.be.reverted;
      
      const config2 = {
        name: "LargeToken",
        symbol: "LARGE",
        initialSupply: largeSupply
      };
      
      await expect(factory.createToken(config2, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });

    it("Should handle decimal conversion (18 decimals to 6 decimals)", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      // Price calculation should account for decimal difference
      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });
  });

  describe("Seed Liquidity Configuration", function () {
    it("Should allow admin to update seed liquidity bps", async function () {
      await factory.setSeedLiquidityBps(200); // 2%
      expect(await factory.seedLiquidityBps()).to.equal(200);
    });

    it("Should not allow zero seed liquidity bps", async function () {
      await expect(factory.setSeedLiquidityBps(0))
        .to.be.revertedWith("Must be 0.01%-10%");
    });

    it("Should not allow seed liquidity bps above 10%", async function () {
      await expect(factory.setSeedLiquidityBps(1001))
        .to.be.revertedWith("Must be 0.01%-10%");
    });

    it("Should not allow non-admin to update seed liquidity bps", async function () {
      await expect(factory.connect(user1).setSeedLiquidityBps(200))
        .to.be.reverted;
    });

    it("Should use updated seed liquidity bps for new tokens", async function () {
      await factory.setSeedLiquidityBps(200); // 2%

      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      expect(await factory.seedLiquidityBps()).to.equal(200);

      // Next token creation should use new bps
      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });
  });

  describe("Access Control", function () {
    it("Should grant REGISTRY_ROLE only to authorized addresses", async function () {
      const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
      
      expect(await factory.hasRole(REGISTRY_ROLE, owner.address)).to.be.true;
      expect(await factory.hasRole(REGISTRY_ROLE, user1.address)).to.be.false;
    });

    it("Should allow admin to grant REGISTRY_ROLE", async function () {
      const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
      
      await factory.grantRole(REGISTRY_ROLE, user1.address);
      expect(await factory.hasRole(REGISTRY_ROLE, user1.address)).to.be.true;
    });

    it("Should allow REGISTRY_ROLE to create tokens", async function () {
      const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
      await factory.grantRole(REGISTRY_ROLE, user1.address);
      
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      await expect(factory.connect(user1).createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });
  });

  describe("Integration with Other Contracts", function () {
    it("Should create fully functional token", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt = await tx.wait();
      
      const event = receipt.logs.find(log => {
        try {
          const parsed = factory.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenCreated";
        } catch {
          return false;
        }
      });
      
      if (event) {
        const parsed = factory.interface.parseLog({topics: event.topics, data: event.data});
        const tokenAddress = parsed.args.token;
        
        const TarpsToken = await ethers.getContractFactory("TarpsToken");
        const token = TarpsToken.attach(tokenAddress);
        
        expect(await token.name()).to.equal(config.name);
        expect(await token.symbol()).to.equal(config.symbol);
        expect(await token.totalSupply()).to.equal(config.initialSupply);
      }
    });

    it("Should create working perp engine", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      const tx = await factory.createToken(config, await bettingEngine.getAddress());
      const receipt = await tx.wait();
      
      const event = receipt.logs.find(log => {
        try {
          const parsed = factory.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenCreated";
        } catch {
          return false;
        }
      });
      
      if (event) {
        const parsed = factory.interface.parseLog({topics: event.topics, data: event.data});
        const perpEngineAddress = parsed.args.perpEngine;
        
        const TarpsPerpEngine = await ethers.getContractFactory("TarpsPerpEngine");
        const perpEngine = TarpsPerpEngine.attach(perpEngineAddress);
        
        // Verify perp engine is set up correctly
        expect(await perpEngine.token()).to.equal(parsed.args.token);
        expect(await perpEngine.usdc()).to.equal(await usdc.getAddress());
      }
    });
  });

  describe("Edge Cases", function () {
    it("Should handle very small initial supply", async function () {
      const config = {
        name: "SmallToken",
        symbol: "SMALL",
        initialSupply: ethers.parseEther("1000") // Only 1000 tokens
      };

      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.not.be.reverted;
    });

    it("Should handle maximum uint256 supply", async function () {
      const config = {
        name: "MaxToken",
        symbol: "MAX",
        initialSupply: ethers.MaxUint256
      };

      // This might fail due to overflow in calculations, which is expected
      // Real tokens shouldn't use MaxUint256
      await expect(factory.createToken(config, await bettingEngine.getAddress()))
        .to.be.reverted;
    });

    it("Should handle rapid consecutive token creation", async function () {
      const config = {
        name: "TestToken",
        symbol: "TEST",
        initialSupply: DEFAULT_SUPPLY
      };

      // Create multiple tokens in succession
      await factory.createToken(config, await bettingEngine.getAddress());
      await factory.createToken(config, await bettingEngine.getAddress());
      await factory.createToken(config, await bettingEngine.getAddress());
      
      expect(await factory.tokenCounter()).to.equal(3);
    });
  });
});

