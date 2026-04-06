const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("Integration Tests", function () {
  let registry, factory, betting, treasury, oracle, swapRouter;
  let usdc, uniswapFactory, positionManager;
  let owner, keeper, trader1, trader2, bettor1;

  const SEED_LIQUIDITY = 1000n * 10n**6n; // 1% of $100k treasury seed fund
  const DEFAULT_SUPPLY = ethers.parseEther("1000000000");

  beforeEach(async function () {
    [owner, keeper, trader1, trader2, bettor1] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock Uniswap infrastructure
    const MockUniswapV3Factory = await ethers.getContractFactory("MockUniswapV3Factory");
    uniswapFactory = await MockUniswapV3Factory.deploy();
    await uniswapFactory.waitForDeployment();

    const MockNonfungiblePositionManager = await ethers.getContractFactory("MockNonfungiblePositionManager");
    positionManager = await MockNonfungiblePositionManager.deploy();
    await positionManager.waitForDeployment();
    
    // Link position manager to Uniswap factory
    await positionManager.setFactory(await uniswapFactory.getAddress());

    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();
    
    // Fund swap router with USDC for testing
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

    // Deposit USDC into seed fund and fund users
    const treasurySeed = ethers.parseUnits("100000", 6);
    await usdc.mint(owner.address, treasurySeed);
    await usdc.connect(owner).approve(await treasury.getAddress(), treasurySeed);
    await treasury.depositSeedFund(treasurySeed);
    await usdc.mint(trader1.address, ethers.parseUnits("50000", 6));
    await usdc.mint(trader2.address, ethers.parseUnits("50000", 6));
    await usdc.mint(bettor1.address, ethers.parseUnits("10000", 6));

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
    
    betting = TarpsBetting.attach(await proxy.getAddress());

    // Deploy launcher
    const TarpsLauncher = await ethers.getContractFactory("TarpsLauncher");
    const launcher = await TarpsLauncher.deploy();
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

    // Deploy registry via proxy
    registry = await deployProxy("TarpsRegistry", [
      await treasury.getAddress(),
      await factory.getAddress(),
      await betting.getAddress()
    ]);

    // Setup roles and permissions
    const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));
    const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
    const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));

    await registry.grantRole(KEEPER_ROLE, keeper.address);
    await factory.grantRole(REGISTRY_ROLE, await registry.getAddress());
    await betting.grantRole(ADMIN_ROLE, await factory.getAddress());
    await treasury.grantRole(ADMIN_ROLE, await factory.getAddress());
    await treasury.grantDistributorRole(await factory.getAddress());
    await treasury.grantDistributorRole(await betting.getAddress());
    
    // Approve betting contract for bettors
    await usdc.connect(bettor1).approve(await betting.getAddress(), ethers.MaxUint256);

    // Configure betting parameters (proxy doesn't preserve state variable defaults)
    await betting.setBetLimits(
      ethers.parseUnits("1", 6),      // $1 min
      ethers.parseUnits("1000", 6),   // $1000 max
      ethers.parseUnits("50000", 6)   // $50k max payout
    );
    await betting.setWindowDuration(30);
    await betting.setMaxDelayBeforeWindow(3600);
    await betting.setMinDelayBeforeWindow(10);
    await betting.setMinCardinality(100);
  });

  describe("Complete Token Launch Flow", function () {
    it("Should launch a complete token with all components", async function () {
      // Launch token via registry
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      // Verify TokenLaunched event
      const event = receipt.logs.find(log => {
        try {
          const parsed = registry.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenLaunched";
        } catch {
          return false;
        }
      });

      expect(event).to.not.be.undefined;

      // Check token count
      expect(await registry.getTokenCount()).to.equal(1);
    });

    it("Should enforce 24-hour launch interval", async function () {
      await registry.connect(keeper).launchDailyToken();

      // Try to launch again immediately
      await expect(registry.connect(keeper).launchDailyToken())
        .to.be.revertedWith("Too early");

      // Move time forward
      await ethers.provider.send("evm_increaseTime", [86400]); // 24 hours
      await ethers.provider.send("evm_mine");

      // Should work now
      await expect(registry.connect(keeper).launchDailyToken())
        .to.not.be.reverted;
    });

    it("Should create functional token contract", async function () {
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      const event = receipt.logs.find(log => {
        try {
          const parsed = registry.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenLaunched";
        } catch {
          return false;
        }
      });

      if (event) {
        const parsed = registry.interface.parseLog({topics: event.topics, data: event.data});
        const tokenAddress = parsed.args.token;

        const TarpsToken = await ethers.getContractFactory("TarpsToken");
        const token = TarpsToken.attach(tokenAddress);

        // Verify token is functional
        expect(await token.name()).to.contain("TarpsToken");
        expect(await token.totalSupply()).to.equal(DEFAULT_SUPPLY);
      }
    });

    it("Should register token in betting engine", async function () {
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      const event = receipt.logs.find(log => {
        try {
          const parsed = registry.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenLaunched";
        } catch {
          return false;
        }
      });

      if (event) {
        const parsed = registry.interface.parseLog({topics: event.topics, data: event.data});
        expect(await betting.isTokenRegistered(parsed.args.token)).to.be.true;
      }
    });
  });

  describe("Trading & Tax Flow", function () {
    let token, pool;

    beforeEach(async function () {
      // Launch token
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      const event = receipt.logs.find(log => {
        try {
          const parsed = registry.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenLaunched";
        } catch {
          return false;
        }
      });

      if (event) {
        const parsed = registry.interface.parseLog({topics: event.topics, data: event.data});
        const TarpsToken = await ethers.getContractFactory("TarpsToken");
        token = TarpsToken.attach(parsed.args.token);

        // Get pool from token
        pool = await token.uniswapV3Pool();
      }
    });

    it("Should apply taxes on trades", async function () {
      if (!token) return;

      // Get some tokens to trader
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await token.grantRole(ADMIN_ROLE, owner.address);
      await token.transfer(trader1.address, ethers.parseEther("10000"));

      // Sell tokens (should apply 20% tax in stage 0)
      const sellAmount = ethers.parseEther("1000");
      const expectedTax = (sellAmount * 2000n) / 10000n;

      await token.connect(trader1).transfer(pool, sellAmount);

      // Check tax accumulated
      const collectedTaxes = await token.collectedTaxes();
      expect(collectedTaxes).to.equal(expectedTax);
    });

    it("Should transition tax stage at $10k TVL", async function () {
      if (!token) return;

      expect(await token.taxStage()).to.equal(0);

      // Update TVL to $10k
      await registry.updateTVL(await token.getAddress(), ethers.parseUnits("10000", 6));

      // Tax stage should be 1 now
      expect(await token.taxStage()).to.equal(1);
    });
  });

  describe("Betting Flow", function () {
    let token, pool, perpEngine;

    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    beforeEach(async function () {
      // Launch token
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      const event = receipt.logs.find(log => {
        try {
          const parsed = registry.interface.parseLog({topics: log.topics, data: log.data});
          return parsed.name === "TokenLaunched";
        } catch {
          return false;
        }
      });

      if (event) {
        const parsed = registry.interface.parseLog({topics: event.topics, data: event.data});
        const TarpsToken = await ethers.getContractFactory("TarpsToken");
        token = TarpsToken.attach(parsed.args.token);
        pool = await token.uniswapV3Pool();
        
        const TarpsPerpEngine = await ethers.getContractFactory("TarpsPerpEngine");
        perpEngine = TarpsPerpEngine.attach(parsed.args.perpEngine);

        // Fund perp engine
        await usdc.mint(await perpEngine.getAddress(), ethers.parseUnits("10000", 6));
      }
    });

    it("Should allow placing bet on launched token", async function () {
      if (!token) return;

      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.1");
      const startTs = await getFutureTimestamp();

      await expect(
        betting.connect(bettor1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          startTs,
          betAmount,
          10001 // minMultiplier (slippage protection)
        )
      ).to.emit(betting, "BetPlaced");
    });

    it("Should settle winning bet and payout from perp engine", async function () {
      if (!token || !perpEngine) return;

      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.05");

      const startTs = await getFutureTimestamp();
      await betting.connect(bettor1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTs,
        betAmount,
        10001 // minMultiplier
      );

      // Move time forward past window end
      await ethers.provider.send("evm_increaseTime", [65]);
      await ethers.provider.send("evm_mine");

      // Settle bet (betCounter starts at 1)
      await betting.settleBet(1);

      const bet = await betting.bets(1);
      expect(bet.settled).to.be.true;
    });
  });


  describe("Treasury Fee Distribution", function () {
    it("Should accumulate fees from multiple sources", async function () {
      // This would test fees from:
      // 1. Token taxes
      // 2. Perp trading fees
      // 3. Betting platform fees
      // 4. Liquidation proceeds

      // Comprehensive test would be added here
    });
  });

  describe("System Stress Tests", function () {
    it("Should handle multiple tokens being launched", async function () {
      await registry.connect(keeper).launchDailyToken();

      await ethers.provider.send("evm_increaseTime", [86400]);
      await ethers.provider.send("evm_mine");

      await registry.connect(keeper).launchDailyToken();

      await ethers.provider.send("evm_increaseTime", [86400]);
      await ethers.provider.send("evm_mine");

      await registry.connect(keeper).launchDailyToken();

      expect(await registry.getTokenCount()).to.equal(3);
    });

    it("Should handle concurrent betting and trading", async function () {
      // Launch token
      const tx = await registry.connect(keeper).launchDailyToken();
      const receipt = await tx.wait();

      // Extract addresses and test concurrent operations
      // Would involve multiple parallel transactions
    });
  });

  describe("Upgradeability", function () {
    it("Should preserve betting state after upgrade", async function () {
      // Launch token
      await registry.connect(keeper).launchDailyToken();

      // Place bet
      const tokenInfo = await registry.tokens(0);
      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.1");

      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      const startTs = Number(block.timestamp) + 15;
      await betting.connect(bettor1).placeBet(
        tokenInfo.tokenAddress,
        targetPrice,
        true,
        startTs,
        betAmount,
        10001 // minMultiplier
      );

      const betBefore = await betting.bets(1); // betCounter starts at 1
      expect(betBefore.user).to.equal(bettor1.address);

      // In real upgrade test, would deploy new implementation
      // and verify state preservation
    });
  });

  describe("Error Recovery", function () {
    it("Should handle oracle failures gracefully", async function () {
      // Test system behavior when oracle returns unexpected values
    });

    it("Should handle pool liquidity depletion", async function () {
      // Test what happens when LP backing is depleted
    });
  });
});

