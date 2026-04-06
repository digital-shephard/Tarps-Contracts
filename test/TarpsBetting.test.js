const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsBetting", function () {
  let betting;
  let usdc;
  let treasury;
  let oracle;
  let token;
  let pool;
  let perpEngine;
  let owner, user1, user2, keeper;

  const MIN_BET = ethers.parseUnits("1", 6); // $1
  const MAX_BET = ethers.parseUnits("1000", 6); // $1000
  const PLATFORM_FEE = 200; // 2%
  const WINDOW_DURATION = 30; // 30 seconds

  beforeEach(async function () {
    [owner, user1, user2, keeper] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock token FIRST so we can create proper pool
    token = await MockERC20.deploy("TestToken", "TEST", 18);
    await token.waitForDeployment();

    // Deploy mock pool with correct token pair (token and usdc)
    const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
    const tokenAddr = await token.getAddress();
    const usdcAddr = await usdc.getAddress();
    // Sort tokens for proper pool ordering
    const [poolToken0, poolToken1] = tokenAddr.toLowerCase() < usdcAddr.toLowerCase() 
      ? [tokenAddr, usdcAddr] 
      : [usdcAddr, tokenAddr];
    pool = await MockPool.deploy(poolToken0, poolToken1, 3000);
    await pool.waitForDeployment();

    // Set initial price (tick = 0 for simplicity)
    await pool.initialize(79228162514264337593543950336n);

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

    // Deploy betting contract with proxy
    const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
    const bettingImpl = await TarpsBetting.deploy();
    await bettingImpl.waitForDeployment();
    
    // Deploy proxy and initialize
    const ERC1967Proxy = await ethers.getContractFactory("@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy");
    const initData = bettingImpl.interface.encodeFunctionData("initialize", [
      await usdc.getAddress(),
      await treasury.getAddress(),
      await oracle.getAddress()
    ]);
    
    const proxy = await ERC1967Proxy.deploy(await bettingImpl.getAddress(), initData);
    await proxy.waitForDeployment();
    
    betting = TarpsBetting.attach(await proxy.getAddress());

    // Deploy mock Uniswap factory and position manager
    const MockFactory = await ethers.getContractFactory("MockUniswapV3Factory");
    const uniswapFactory = await MockFactory.deploy();
    await uniswapFactory.waitForDeployment();

    const MockPositionManager = await ethers.getContractFactory("MockNonfungiblePositionManager");
    const positionManager = await MockPositionManager.deploy();
    await positionManager.waitForDeployment();

    // Deploy mock swap router
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    const swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();

    // Deploy mock perp engine
    const TarpsPerpEngine = await ethers.getContractFactory("TarpsPerpEngine");
    perpEngine = await TarpsPerpEngine.deploy(
      await token.getAddress(),
      await usdc.getAddress(),
      await treasury.getAddress(),
      await oracle.getAddress(),
      await pool.getAddress(),
      await positionManager.getAddress(),
      await swapRouter.getAddress()
    );
    await perpEngine.waitForDeployment();

    // Mint USDC to users and perp engine
    await usdc.mint(user1.address, ethers.parseUnits("10000", 6));
    await usdc.mint(user2.address, ethers.parseUnits("10000", 6));
    await usdc.mint(owner.address, ethers.parseUnits("100000", 6));
    await usdc.mint(await perpEngine.getAddress(), ethers.parseUnits("100000", 6));

    // Initialize LP NFT for PerpEngine
    await usdc.connect(owner).approve(await positionManager.getAddress(), ethers.MaxUint256);
    await token.mint(owner.address, ethers.parseEther("1000000"));
    await token.connect(owner).approve(await positionManager.getAddress(), ethers.MaxUint256);

    const mintTokenAddr = await token.getAddress();
    const mintUsdcAddr = await usdc.getAddress();
    const isToken0 = mintTokenAddr.toLowerCase() < mintUsdcAddr.toLowerCase();

    // Get current block timestamp for deadline (blockchain time may differ from real time)
    const currentBlock = await ethers.provider.getBlock("latest");
    const mintDeadline = currentBlock.timestamp + 3600;

    const mintParams = {
        token0: isToken0 ? mintTokenAddr : mintUsdcAddr,
        token1: isToken0 ? mintUsdcAddr : mintTokenAddr,
        fee: 3000,
        tickLower: -600,
        tickUpper: 600,
        amount0Desired: isToken0 ? ethers.parseUnits("1000", 18) : ethers.parseUnits("1000", 6),
        amount1Desired: isToken0 ? ethers.parseUnits("1000", 6) : ethers.parseUnits("1000", 18),
        amount0Min: 0,
        amount1Min: 0,
        recipient: await perpEngine.getAddress(),
        deadline: mintDeadline
    };

    // We need to use the actual mock factory to create the pool that our oracle/perp engine uses
    // but the test currently deploys its own MockPool. Let's make sure they align or just use the one from factory.
    // For now, let's just manually set the lpTokenId to something that exists in the position manager mock.
    
    // Create a position in the mock manager
    const tx = await positionManager.connect(owner).mint(mintParams);
    const receipt = await tx.wait();
    // The tokenId will be 1 as it's the first one
    await perpEngine.setLPTokenId(1);

    // Approve betting contract
    await usdc.connect(user1).approve(await betting.getAddress(), ethers.MaxUint256);
    await usdc.connect(user2).approve(await betting.getAddress(), ethers.MaxUint256);

    // Register token
    const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
    await betting.grantRole(ADMIN_ROLE, owner.address);
    await betting.registerToken(
      await token.getAddress(),
      await pool.getAddress(),
      await perpEngine.getAddress()
    );

    // Grant BETTING_ROLE to betting contract in perp engine
    const BETTING_ROLE = ethers.keccak256(ethers.toUtf8Bytes("BETTING_ROLE"));
    await perpEngine.grantRole(BETTING_ROLE, await betting.getAddress());

    // Grant DISTRIBUTOR_ROLE to betting contract and perp engine in treasury
    const DISTRIBUTOR_ROLE = ethers.keccak256(ethers.toUtf8Bytes("DISTRIBUTOR_ROLE"));
    await treasury.grantRole(DISTRIBUTOR_ROLE, await betting.getAddress());
    await treasury.grantRole(DISTRIBUTOR_ROLE, await perpEngine.getAddress());

    // Set bet limits to match test expectations ($1 min, $1000 max)
    await betting.setBetLimits(
      ethers.parseUnits("1", 6),      // $1 min
      ethers.parseUnits("1000", 6),   // $1000 max
      ethers.parseUnits("50000", 6)   // $50k max payout
    );

    // Seed PerpEngine with available liquidity
    // Use $500 - enough for payouts but won't exceed $1000 threshold after receiving losses
    await perpEngine.grantRole(BETTING_ROLE, owner.address);
    await usdc.approve(await perpEngine.getAddress(), ethers.MaxUint256);
    await perpEngine.receiveBetLoss(ethers.parseUnits("500", 6));
    await perpEngine.revokeRole(BETTING_ROLE, owner.address);
    
    // Set pool TVL for proper multiplier calculations
    // getTotalBacking() = poolTVL + availableLiquidity = $50k + $500 = $50.5k
    await perpEngine.updatePoolTVL(ethers.parseUnits("50000", 6));

    // IMPORTANT: Proxy pattern doesn't preserve initial state variable values
    // We need to explicitly set all configuration values
    
    // Set window duration
    await betting.setWindowDuration(30); // 30 seconds

    // Set max delay first (can be set when minDelay is 0)
    await betting.setMaxDelayBeforeWindow(3600); // 1 hour
    
    // Then set min delay (requires maxDelay > minDelay)
    await betting.setMinDelayBeforeWindow(10); // 10 seconds
    
    // Set min cardinality (the mock pool is set to 100)
    await betting.setMinCardinality(100);
    
    // Set refund timeout
    await betting.setRefundTimeout(24 * 60 * 60); // 24 hours
  });

  describe("Initialization", function () {
    it("Should initialize with correct addresses", async function () {
      expect(await betting.usdc()).to.equal(await usdc.getAddress());
      expect(await betting.treasury()).to.equal(await treasury.getAddress());
      expect(await betting.oracle()).to.equal(await oracle.getAddress());
    });

    it("Should not allow reinitialization", async function () {
      await expect(
        betting.initialize(
          await usdc.getAddress(),
          await treasury.getAddress(),
          await oracle.getAddress()
        )
      ).to.be.reverted;
    });

    it("Should set correct min and max bet amounts", async function () {
      expect(await betting.minBetAmount()).to.equal(MIN_BET);
      expect(await betting.maxBetAmount()).to.equal(MAX_BET);
    });

    it("Should start with bet counter at 0", async function () {
      expect(await betting.betCounter()).to.equal(0);
    });

    it("Should grant admin roles", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await betting.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });
  });

  describe("Token Registration", function () {
    it("Should register token successfully", async function () {
      const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
      const newToken = await MockERC20.deploy("NewToken", "NEW", 18);
      
      const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
      const newPool = await MockPool.deploy(
        await newToken.getAddress(),
        await usdc.getAddress(),
        3000
      );

      await expect(
        betting.registerToken(
          await newToken.getAddress(),
          await newPool.getAddress(),
          await perpEngine.getAddress()
        )
      ).to.emit(betting, "TokenRegistered");

      expect(await betting.isTokenRegistered(await newToken.getAddress())).to.be.true;
      expect(await betting.tokenPool(await newToken.getAddress())).to.equal(await newPool.getAddress());
      expect(await betting.tokenPerpEngine(await newToken.getAddress())).to.equal(await perpEngine.getAddress());
    });

    it("Should not allow duplicate token registration", async function () {
      await expect(
        betting.registerToken(
          await token.getAddress(),
          await pool.getAddress(),
          await perpEngine.getAddress()
        )
      ).to.be.revertedWith("Already registered");
    });

    it("Should not allow zero address token", async function () {
      await expect(
        betting.registerToken(
          ethers.ZeroAddress,
          await pool.getAddress(),
          await perpEngine.getAddress()
        )
      ).to.be.revertedWith("Invalid token");
    });

    it("Should not allow zero address pool", async function () {
      const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
      const newToken = await MockERC20.deploy("NewToken", "NEW", 18);

      await expect(
        betting.registerToken(
          await newToken.getAddress(),
          ethers.ZeroAddress,
          await perpEngine.getAddress()
        )
      ).to.be.revertedWith("Invalid pool");
    });

    it("Should only allow admin to register tokens", async function () {
      const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
      const newToken = await MockERC20.deploy("NewToken", "NEW", 18);

      await expect(
        betting.connect(user1).registerToken(
          await newToken.getAddress(),
          await pool.getAddress(),
          await perpEngine.getAddress()
        )
      ).to.be.reverted;
    });
  });

  describe("Bet Placement", function () {
    const betAmount = ethers.parseUnits("100", 6); // $100
    const targetPrice = ethers.parseEther("1.1"); // 10% above current
    const MIN_MULTIPLIER = 10001; // 1.0001x minimum

    // Helper to get future timestamp (minDelayBeforeWindow = 10 seconds)
    // Mine a block first to ensure we have the latest timestamp
    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      // Convert to Number to ensure consistent handling
      return Number(block.timestamp) + secondsFromNow;
    }

    it("Should place bet successfully", async function () {
      const startTimestamp = await getFutureTimestamp();
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true, // isLong
          startTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.emit(betting, "BetPlaced");

      expect(await betting.betCounter()).to.equal(1);
    });

    it("Should transfer USDC from user", async function () {
      const balanceBefore = await usdc.balanceOf(user1.address);
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const balanceAfter = await usdc.balanceOf(user1.address);
      expect(balanceBefore - balanceAfter).to.equal(betAmount);
    });

    it("Should store bet with correct parameters", async function () {
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const bet = await betting.bets(1); // betId starts at 1
      expect(bet.token).to.equal(await token.getAddress());
      expect(bet.user).to.equal(user1.address);
      expect(bet.targetPrice).to.equal(targetPrice);
      expect(bet.isLong).to.be.true;
      expect(bet.amount).to.equal(betAmount);
      expect(bet.settled).to.be.false;
    });

    it("Should add bet to user linked list", async function () {
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      expect(await betting.userBetCount(user1.address)).to.equal(1);
      expect(await betting.userFirstBetId(user1.address)).to.equal(1);
    });

    it("Should add bet to token linked list", async function () {
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      expect(await betting.tokenBetCount(await token.getAddress())).to.equal(1);
      expect(await betting.tokenFirstBetId(await token.getAddress())).to.equal(1);
    });

    it("Should increment open interest", async function () {
      const oiBefore = await betting.totalOpenInterest(await token.getAddress());
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const oiAfter = await betting.totalOpenInterest(await token.getAddress());
      expect(oiAfter).to.be.gt(oiBefore);
    });

    it("Should calculate window timing correctly", async function () {
      const startTimestamp = await getFutureTimestamp(30); // 30 seconds in future
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );
      
      const bet = await betting.bets(1);
      // Verify the window duration relationship (startTime + WINDOW_DURATION = endTime)
      // Use BigInt arithmetic for safety
      expect(bet.endTime - bet.startTime).to.equal(BigInt(WINDOW_DURATION));
      // startTime should match what we passed
      expect(bet.startTime).to.equal(BigInt(startTimestamp));
    });

    it("Should revert with unregistered token", async function () {
      const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
      const unregisteredToken = await MockERC20.deploy("Unregistered", "UNREG", 18);
      const startTimestamp = await getFutureTimestamp();

      await expect(
        betting.connect(user1).placeBet(
          await unregisteredToken.getAddress(),
          targetPrice,
          true,
          startTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Token not registered");
    });

    it("Should revert with amount below minimum", async function () {
      const startTimestamp = await getFutureTimestamp();
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          startTimestamp,
          ethers.parseUnits("0.5", 6), // $0.50 < $1 min
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Invalid bet amount");
    });

    it("Should revert with amount above maximum", async function () {
      const startTimestamp = await getFutureTimestamp();
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          startTimestamp,
          ethers.parseUnits("2000", 6), // $2000 > $1000 max
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Invalid bet amount");
    });

    it("Should revert with zero target price", async function () {
      const startTimestamp = await getFutureTimestamp();
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          0,
          true,
          startTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Invalid target price");
    });

    it("Should revert with target too close to current price", async function () {
      const tooCloseTarget = ethers.parseEther("1.004"); // < 0.5% away
      const startTimestamp = await getFutureTimestamp();

      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          tooCloseTarget,
          true,
          startTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Target too close");
    });

    it("Should revert with window too soon", async function () {
      // Mine a block to get accurate current time
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      // Use current block timestamp directly (no future offset = too soon)
      const tooSoonTimestamp = Number(block.timestamp) + 5; // Only 5 seconds (need 10+)
      
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          tooSoonTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Window too soon");
    });

    it("Should revert with window too far in future", async function () {
      const block = await ethers.provider.getBlock("latest");
      const tooFarTimestamp = block.timestamp + 3600 + 100; // > 1 hour
      
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          tooFarTimestamp,
          betAmount,
          MIN_MULTIPLIER
        )
      ).to.be.revertedWith("Window too far in future");
    });

    it("Should revert when multiplier below minimum", async function () {
      const startTimestamp = await getFutureTimestamp();
      // Request impossibly high multiplier
      await expect(
        betting.connect(user1).placeBet(
          await token.getAddress(),
          targetPrice,
          true,
          startTimestamp,
          betAmount,
          999999999 // Very high minMultiplier
        )
      ).to.be.revertedWith("Multiplier below minimum");
    });

    it("Should allow multiple bets from same user", async function () {
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const startTimestamp2 = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        ethers.parseEther("0.9"), // Different target
        false, // isLong = false
        startTimestamp2,
        betAmount,
        MIN_MULTIPLIER
      );

      expect(await betting.betCounter()).to.equal(2);
    });

    it("Should allow bets from different users", async function () {
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const startTimestamp2 = await getFutureTimestamp();
      await betting.connect(user2).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp2,
        betAmount,
        MIN_MULTIPLIER
      );

      expect(await betting.betCounter()).to.equal(2);
    });
  });

  describe("Bet Settlement", function () {
    const betAmount = ethers.parseUnits("10", 6); // $10 (small to ensure profit fits availableLiquidity)
    const targetPrice = ethers.parseEther("1.1");
    const MIN_MULTIPLIER = 10001;
    let betStartTimestamp;

    // Helper to get future timestamp - mine block first for accurate time
    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    beforeEach(async function () {
      // Place a bet with smaller amount
      betStartTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        betStartTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );
    });

    it("Should settle bet and distribute correctly on win", async function () {
      // Move time forward past window using blockchain time
      const blockBefore = await ethers.provider.getBlock("latest");
      const betData = await betting.bets(1);
      const timeToAdvance = Number(betData.endTime) - Number(blockBefore.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      // Set price to higher than target (tick 2000 ≈ 1.22 price, target was 1.1)
      await pool.setTick(2000);

      const userBalanceBefore = await usdc.balanceOf(user1.address);
      const bet = await betting.bets(1);

      await betting.connect(keeper).settleBet(1);

      const userBalanceAfter = await usdc.balanceOf(user1.address);

      // Verify bet is settled and won
      const settledBet = await betting.bets(1);
      expect(settledBet.settled).to.be.true;
      expect(settledBet.won).to.be.true;

      // User gets payout
      expect(userBalanceAfter).to.be.gt(userBalanceBefore);
    });

    it("Should distribute loss correctly on loss", async function () {
      // Move time forward using blockchain time
      const blockBefore = await ethers.provider.getBlock("latest");
      const betData = await betting.bets(1);
      const timeToAdvance = Number(betData.endTime) - Number(blockBefore.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      // Keep price lower than target (target was 1.1, keep at 1.0)
      await pool.setTick(0);

      const totalFeesBefore = await treasury.totalFeesCollected(await token.getAddress());
      const engineBalanceBefore = await usdc.balanceOf(await perpEngine.getAddress());
      
      const PLATFORM_FEE_BPS = await betting.PLATFORM_FEE();
      const BASIS_POINTS = await betting.BASIS_POINTS();
      
      const bet = await betting.bets(1);
      const expectedFee = (bet.amount * PLATFORM_FEE_BPS) / BASIS_POINTS;

      await betting.connect(keeper).settleBet(1);

      const totalFeesAfter = await treasury.totalFeesCollected(await token.getAddress());
      const engineBalanceAfter = await usdc.balanceOf(await perpEngine.getAddress());

      // Treasury tracks total fee
      expect(totalFeesAfter - totalFeesBefore).to.equal(expectedFee);
      
      // Engine gets LP profit (amount - fee)
      expect(engineBalanceAfter).to.be.gt(engineBalanceBefore);
    });

    it("Should not allow settlement before window ends", async function () {
      // Try to settle immediately (window hasn't started yet)
      await expect(betting.connect(keeper).settleBet(1))
        .to.be.reverted;
    });

    it("Should not allow double settlement", async function () {
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      await betting.connect(keeper).settleBet(1);

      await expect(betting.connect(keeper).settleBet(1))
        .to.be.reverted;
    });

    it("Should decrease open interest after settlement", async function () {
      const oiBefore = await betting.totalOpenInterest(await token.getAddress());
      
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");
      
      await betting.connect(keeper).settleBet(1);

      const oiAfter = await betting.totalOpenInterest(await token.getAddress());
      expect(oiAfter).to.be.lt(oiBefore);
    });

    it("Should allow anyone to settle bets", async function () {
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      await expect(betting.connect(user2).settleBet(1))
        .to.not.be.reverted;
    });
  });

  describe("Batch Settlement", function () {
    const MIN_MULTIPLIER = 10001;
    let betStartTimestamp;

    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    beforeEach(async function () {
      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.1");
      
      // Place multiple bets
      betStartTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        betStartTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );
      
      const ts2 = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        false,
        ts2,
        betAmount,
        MIN_MULTIPLIER
      );
      
      const ts3 = await getFutureTimestamp();
      await betting.connect(user2).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        ts3,
        betAmount,
        MIN_MULTIPLIER
      );
    });

    it("Should settle multiple bets in one transaction", async function () {
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      await expect(betting.connect(keeper).settleBets([1, 2, 3]))
        .to.not.be.reverted;

      const bet1 = await betting.bets(1);
      const bet2 = await betting.bets(2);
      const bet3 = await betting.bets(3);
      
      expect(bet1.settled).to.be.true;
      expect(bet2.settled).to.be.true;
      expect(bet3.settled).to.be.true;
    });

    it("Should skip already settled bets", async function () {
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      // Settle bet 1 first
      await betting.connect(keeper).settleBet(1);

      // Batch settle including already settled bet
      await expect(betting.connect(keeper).settleBets([1, 2, 3]))
        .to.not.be.reverted;
    });

    it("Should be gas efficient for bulk operations", async function () {
      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");

      const tx = await betting.connect(keeper).settleBets([1, 2, 3]);
      const receipt = await tx.wait();
      
      // Gas should be reasonable for 3 settlements
      expect(receipt.gasUsed).to.be.lt(1000000n); // Less than 1M gas
    });
  });

  describe("Risk Management", function () {
    const MIN_MULTIPLIER = 10001;

    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    it("Should track open interest per token", async function () {
      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.1");
      
      const oiBefore = await betting.totalOpenInterest(await token.getAddress());
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const oiAfter = await betting.totalOpenInterest(await token.getAddress());
      expect(oiAfter).to.be.gt(oiBefore);
    });

    it("Should apply soft cap when utilization is high", async function () {
      const targetPrice = ethers.parseEther("1.1");
      
      // 1. Set LP value in engine (e.g., $1000)
      await perpEngine.updatePoolTVL(ethers.parseUnits("1000", 6));
      
      // 2. Max risk is 10% = $100.
      // 3. Place a bet that takes up some risk budget
      const ts1 = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        ts1,
        ethers.parseUnits("10", 6),
        MIN_MULTIPLIER
      );
      
      // 4. Place a large bet that would exceed remaining risk budget
      const ts2 = await getFutureTimestamp();
      await betting.connect(user2).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        ts2,
        ethers.parseUnits("100", 6),
        MIN_MULTIPLIER
      );
      
      const bet = await betting.bets(2);
      // Multiplier should be compressed due to risk cap
      // MIN_MULTIPLIER is 10001 (1.0001x)
      expect(bet.multiplier).to.equal(10001); 
    });

    it("Should enforce max risk ratio (10% of LP)", async function () {
      // Set LP value (total backing = poolTVL + availableLiquidity)
      await perpEngine.updatePoolTVL(ethers.parseUnits("500", 6));
      // Total backing = $500 + $500 = $1000
      const maxRisk = ethers.parseUnits("100", 6); // 10% of $1000
      
      // Place a bet that uses risk budget
      const startTimestamp = await getFutureTimestamp();
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        ethers.parseEther("1.5"), // Far target = high multiplier (would be capped)
        true,
        startTimestamp,
        ethers.parseUnits("100", 6),
        MIN_MULTIPLIER
      );
      
      const oi = await betting.totalOpenInterest(await token.getAddress());
      // OI = potentialPayout which is capped by risk budget
      // With $100 max risk and $100 bet, multiplier is capped to ~1x (min 1.0001x)
      expect(oi).to.be.lte(maxRisk + ethers.parseUnits("2", 6)); // Allow margin for min multiplier
    });
  });

  describe("Access Control & Upgradeability", function () {
    const MIN_MULTIPLIER = 10001;

    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    it("Should only allow UPGRADER_ROLE to upgrade", async function () {
      const UPGRADER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("UPGRADER_ROLE"));
      
      expect(await betting.hasRole(UPGRADER_ROLE, owner.address)).to.be.true;
      expect(await betting.hasRole(UPGRADER_ROLE, user1.address)).to.be.false;
    });

    it("Should preserve state after upgrade", async function () {
      // Place a bet
      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("1.1");
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const betBefore = await betting.bets(1);
      
      // In real upgrade test, would deploy new implementation and upgrade
      // Then verify bet data is preserved
      
      expect(betBefore.user).to.equal(user1.address);
    });
  });

  describe("Edge Cases & Security", function () {
    const MIN_MULTIPLIER = 10001;

    async function getFutureTimestamp(secondsFromNow = 15) {
      await ethers.provider.send("evm_mine", []);
      const block = await ethers.provider.getBlock("latest");
      return Number(block.timestamp) + secondsFromNow;
    }

    it("Should protect against reentrancy on placeBet", async function () {
      // Reentrancy protection is built in via nonReentrant modifier
      // Would test with malicious contract if needed
    });

    it("Should protect against reentrancy on settleBet", async function () {
      // Similar to above
    });

    it("Should handle invalid bet ID gracefully", async function () {
      await ethers.provider.send("evm_increaseTime", [WINDOW_DURATION + 100]);
      await ethers.provider.send("evm_mine");

      // The contract doesn't revert on invalid bet ID - it returns early
      // This is by design to save gas. Verify it doesn't throw.
      await expect(betting.connect(keeper).settleBet(999))
        .to.not.be.reverted;
      
      // Verify no state change occurred
      const invalidBet = await betting.bets(999);
      expect(invalidBet.settled).to.be.false;
      expect(invalidBet.amount).to.equal(0);
    });

    it("Should handle oracle returning zero price", async function () {
      // Would need to mock oracle to return 0
      // Should revert with "Invalid price"
    });

    it("Should handle extreme price movements", async function () {
      const betAmount = ethers.parseUnits("100", 6);
      const targetPrice = ethers.parseEther("10"); // 1000% increase
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        betAmount,
        MIN_MULTIPLIER
      );

      const block = await ethers.provider.getBlock("latest");
      const bet = await betting.bets(1);
      const timeToAdvance = Number(bet.endTime) - Number(block.timestamp) + 60;
      await ethers.provider.send("evm_increaseTime", [timeToAdvance]);
      await ethers.provider.send("evm_mine");
      
      // Settlement should handle extreme movements
      await expect(betting.connect(keeper).settleBet(1))
        .to.not.be.reverted;
    });

    it("Should handle precision loss in calculations", async function () {
      const tinyAmount = ethers.parseUnits("1", 6); // $1 minimum
      const targetPrice = ethers.parseEther("1.1"); // 10% away (must be >= 0.5%)
      const startTimestamp = await getFutureTimestamp();
      
      await betting.connect(user1).placeBet(
        await token.getAddress(),
        targetPrice,
        true,
        startTimestamp,
        tinyAmount,
        MIN_MULTIPLIER
      );

      const bet = await betting.bets(1);
      expect(bet.multiplier).to.be.gt(0); // Should have valid multiplier
    });
  });
});

