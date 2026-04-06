const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsPerpEngine (Liquidity Pool)", function () {
  let perpEngine;
  let token;
  let usdc;
  let treasury;
  let oracle;
  let pool;
  let positionManager;
  let swapRouter;
  let bettingContract;
  let owner, user1, user2;

  const INITIAL_LIQUIDITY = ethers.parseUnits("10000", 6); // $10k

  beforeEach(async function () {
    [owner, user1, user2, bettingContract] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock token
    token = await MockERC20.deploy("TestToken", "TEST", 18);
    await token.waitForDeployment();

    // Deploy mock pool
    const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
    pool = await MockPool.deploy(
      await token.getAddress(),
      await usdc.getAddress(),
      10000 // 1% fee tier
    );
    await pool.waitForDeployment();
    await pool.initialize(79228162514264337593543950336n);

    // Deploy mock position manager
    const MockNonfungiblePositionManager = await ethers.getContractFactory("MockNonfungiblePositionManager");
    positionManager = await MockNonfungiblePositionManager.deploy();
    await positionManager.waitForDeployment();

    // Deploy mock swap router
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();
    
    // Fund swap router with USDC for swaps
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

    // Deploy perp engine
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

    // Setup mock position manager to return valid position for this engine
    await positionManager.setOwnerOf(1, await perpEngine.getAddress());
    await positionManager.setPosition(
      1,
      await token.getAddress(),
      await usdc.getAddress(),
      10000, // fee
      ethers.parseUnits("1000", 18) // liquidity
    );

    // Setup
    await usdc.mint(user1.address, ethers.parseUnits("100000", 6));
    await usdc.mint(user2.address, ethers.parseUnits("100000", 6));
    await usdc.mint(bettingContract.address, ethers.parseUnits("100000", 6));
    
    // Add initial liquidity to the engine
    await usdc.mint(await perpEngine.getAddress(), INITIAL_LIQUIDITY);

    await usdc.connect(user1).approve(await perpEngine.getAddress(), ethers.MaxUint256);
    await usdc.connect(user2).approve(await perpEngine.getAddress(), ethers.MaxUint256);
    await usdc.connect(bettingContract).approve(await perpEngine.getAddress(), ethers.MaxUint256);
  });

  describe("Deployment & Initialization", function () {
    it("Should set correct token address", async function () {
      expect(await perpEngine.token()).to.equal(await token.getAddress());
    });

    it("Should set correct USDC address", async function () {
      expect(await perpEngine.usdc()).to.equal(await usdc.getAddress());
    });

    it("Should set correct treasury address", async function () {
      expect(await perpEngine.treasury()).to.equal(await treasury.getAddress());
    });

    it("Should set correct oracle address", async function () {
      expect(await perpEngine.oracle()).to.equal(await oracle.getAddress());
    });

    it("Should set correct pool address", async function () {
      expect(await perpEngine.pool()).to.equal(await pool.getAddress());
    });

    it("Should set correct position manager address", async function () {
      expect(await perpEngine.positionManager()).to.equal(await positionManager.getAddress());
    });

    it("Should set correct swap router address", async function () {
      expect(await perpEngine.swapRouter()).to.equal(await swapRouter.getAddress());
    });

    it("Should start with no LP token ID set", async function () {
      expect(await perpEngine.lpTokenIdSet()).to.be.false;
    });

    it("Should start unpaused", async function () {
      expect(await perpEngine.paused()).to.be.false;
    });

    it("Should grant admin role to deployer", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await perpEngine.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should revert on zero address in constructor", async function () {
      const TarpsPerpEngine = await ethers.getContractFactory("TarpsPerpEngine");
      
      await expect(TarpsPerpEngine.deploy(
        ethers.ZeroAddress,
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        await pool.getAddress(),
        await positionManager.getAddress(),
        await swapRouter.getAddress()
      )).to.be.revertedWithCustomError(perpEngine, "InvalidAddress");
    });
  });

  describe("LP Token Management", function () {
    it("Should allow admin to set LP token ID with valid ownership", async function () {
      await expect(perpEngine.setLPTokenId(1))
        .to.emit(perpEngine, "LPTokenIdSet")
        .withArgs(1, await pool.getAddress());

      expect(await perpEngine.lpTokenId()).to.equal(1);
      expect(await perpEngine.lpTokenIdSet()).to.be.true;
    });

    it("Should not allow setting LP token ID twice", async function () {
      await perpEngine.setLPTokenId(1);

      await expect(perpEngine.setLPTokenId(2))
        .to.be.revertedWithCustomError(perpEngine, "LPTokenAlreadySet");
    });

    it("Should revert if caller doesn't own the LP NFT", async function () {
      // Set owner to someone else
      await positionManager.setOwnerOf(1, user1.address);

      await expect(perpEngine.setLPTokenId(1))
        .to.be.revertedWithCustomError(perpEngine, "NotLPOwner");
    });

    it("Should revert if LP NFT is for wrong pool", async function () {
      // Create position with different tokens
      const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
      const otherToken = await MockERC20.deploy("Other", "OTH", 18);
      
      await positionManager.setPosition(
        2,
        await otherToken.getAddress(),
        await usdc.getAddress(),
        3000, // different fee
        ethers.parseUnits("1000", 18)
      );
      await positionManager.setOwnerOf(2, await perpEngine.getAddress());

      await expect(perpEngine.setLPTokenId(2))
        .to.be.revertedWithCustomError(perpEngine, "WrongPool");
    });

    it("Should only allow admin to set LP token ID", async function () {
      await expect(perpEngine.connect(user1).setLPTokenId(1))
        .to.be.reverted;
    });
  });

  describe("Betting Integration", function () {
    beforeEach(async function () {
      // Set up LP token
      await perpEngine.setLPTokenId(1);
      
      // Grant betting role
      await perpEngine.grantBettingRole(bettingContract.address);
      
      // Set high compound threshold to prevent auto-compounding during tests
      await perpEngine.setCompoundThreshold(ethers.parseUnits("1000000", 6)); // $1M
      
      // Add available liquidity via receiveBetLoss
      const BETTING_ROLE = await perpEngine.BETTING_ROLE();
      await perpEngine.grantRole(BETTING_ROLE, owner.address);
      
      await usdc.mint(owner.address, INITIAL_LIQUIDITY);
      await usdc.approve(await perpEngine.getAddress(), INITIAL_LIQUIDITY);
      await perpEngine.receiveBetLoss(INITIAL_LIQUIDITY);
    });

    describe("payoutBetProfit", function () {
      it("Should payout to winner from available liquidity", async function () {
        const payoutAmount = ethers.parseUnits("100", 6);
        const balanceBefore = await usdc.balanceOf(user1.address);
        
        await perpEngine.connect(bettingContract).payoutBetProfit(user1.address, payoutAmount);
        
        const balanceAfter = await usdc.balanceOf(user1.address);
        expect(balanceAfter - balanceBefore).to.equal(payoutAmount);
      });

      it("Should emit BetPayout event", async function () {
        const payoutAmount = ethers.parseUnits("100", 6);
        
        await expect(perpEngine.connect(bettingContract).payoutBetProfit(user1.address, payoutAmount))
          .to.emit(perpEngine, "BetPayout")
          .withArgs(user1.address, payoutAmount);
      });

      it("Should decrease available liquidity", async function () {
        const payoutAmount = ethers.parseUnits("100", 6);
        const liquidityBefore = await perpEngine.availableLiquidity();
        
        await perpEngine.connect(bettingContract).payoutBetProfit(user1.address, payoutAmount);
        
        const liquidityAfter = await perpEngine.availableLiquidity();
        expect(liquidityBefore - liquidityAfter).to.equal(payoutAmount);
      });

      it("Should revert with zero amount", async function () {
        await expect(perpEngine.connect(bettingContract).payoutBetProfit(user1.address, 0))
          .to.be.revertedWithCustomError(perpEngine, "InvalidAmount");
      });

      it("Should revert with zero address", async function () {
        await expect(perpEngine.connect(bettingContract).payoutBetProfit(ethers.ZeroAddress, 100))
          .to.be.revertedWithCustomError(perpEngine, "InvalidAddress");
      });

      it("Should only allow BETTING_ROLE", async function () {
        await expect(perpEngine.connect(user1).payoutBetProfit(user2.address, 100))
          .to.be.reverted;
      });

      it("Should revert when paused", async function () {
        await perpEngine.setPaused(true);
        
        await expect(perpEngine.connect(bettingContract).payoutBetProfit(user1.address, 100))
          .to.be.revertedWithCustomError(perpEngine, "ContractPaused");
      });
    });

    describe("receiveBetLoss", function () {
      it("Should receive loss and increase liquidity", async function () {
        const lossAmount = ethers.parseUnits("500", 6);
        const liquidityBefore = await perpEngine.availableLiquidity();
        
        await perpEngine.connect(bettingContract).receiveBetLoss(lossAmount);
        
        const liquidityAfter = await perpEngine.availableLiquidity();
        expect(liquidityAfter - liquidityBefore).to.equal(lossAmount);
      });

      it("Should emit BetProfitReceived event", async function () {
        const lossAmount = ethers.parseUnits("500", 6);
        
        await expect(perpEngine.connect(bettingContract).receiveBetLoss(lossAmount))
          .to.emit(perpEngine, "BetProfitReceived")
          .withArgs(lossAmount);
      });

      it("Should transfer USDC from caller", async function () {
        const lossAmount = ethers.parseUnits("500", 6);
        const balanceBefore = await usdc.balanceOf(bettingContract.address);
        
        await perpEngine.connect(bettingContract).receiveBetLoss(lossAmount);
        
        const balanceAfter = await usdc.balanceOf(bettingContract.address);
        expect(balanceBefore - balanceAfter).to.equal(lossAmount);
      });

      it("Should revert with zero amount", async function () {
        await expect(perpEngine.connect(bettingContract).receiveBetLoss(0))
          .to.be.revertedWithCustomError(perpEngine, "InvalidAmount");
      });

      it("Should only allow BETTING_ROLE", async function () {
        await expect(perpEngine.connect(user1).receiveBetLoss(100))
          .to.be.reverted;
      });

      it("Should revert when paused", async function () {
        await perpEngine.setPaused(true);
        
        await expect(perpEngine.connect(bettingContract).receiveBetLoss(100))
          .to.be.revertedWithCustomError(perpEngine, "ContractPaused");
      });
    });
  });

  describe("Total Backing", function () {
    beforeEach(async function () {
      await perpEngine.setLPTokenId(1);
      await perpEngine.grantBettingRole(bettingContract.address);
      // Set high compound threshold to prevent auto-compounding
      await perpEngine.setCompoundThreshold(ethers.parseUnits("1000000", 6));
    });

    it("Should return available liquidity when LP value is 0", async function () {
      // Add some available liquidity
      const BETTING_ROLE = await perpEngine.BETTING_ROLE();
      await perpEngine.grantRole(BETTING_ROLE, owner.address);
      
      const lossAmount = ethers.parseUnits("1000", 6);
      await usdc.mint(owner.address, lossAmount);
      await usdc.approve(await perpEngine.getAddress(), lossAmount);
      await perpEngine.receiveBetLoss(lossAmount);
      
      const backing = await perpEngine.getTotalBacking();
      expect(backing).to.be.gte(lossAmount);
    });

    it("Should include both LP value and available liquidity", async function () {
      // Update LP value first
      await perpEngine.updateLPValue();
      
      const cachedLPValue = await perpEngine.cachedLPValue();
      const availableLiquidity = await perpEngine.availableLiquidity();
      const totalBacking = await perpEngine.getTotalBacking();
      
      expect(totalBacking).to.equal(cachedLPValue + availableLiquidity);
    });
  });

  describe("LP Value Updates", function () {
    beforeEach(async function () {
      await perpEngine.setLPTokenId(1);
    });

    it("Should update LP value", async function () {
      await expect(perpEngine.updateLPValue())
        .to.emit(perpEngine, "LPValueUpdated");
    });

    it("Should track last update timestamp", async function () {
      await perpEngine.updateLPValue();
      
      const lastUpdate = await perpEngine.lastLPValueUpdate();
      const blockTime = (await ethers.provider.getBlock("latest")).timestamp;
      
      expect(lastUpdate).to.be.closeTo(blockTime, 5);
    });

    it("Should report staleness correctly", async function () {
      await perpEngine.updateLPValue();
      
      // Should not be stale immediately
      expect(await perpEngine.isLPValueStale()).to.be.false;
      
      // Fast forward past staleness threshold (1 hour)
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine");
      
      expect(await perpEngine.isLPValueStale()).to.be.true;
    });

    it("Anyone can trigger LP value update", async function () {
      await expect(perpEngine.connect(user1).updateLPValue())
        .to.not.be.reverted;
    });
  });

  describe("Admin Functions", function () {
    describe("grantBettingRole", function () {
      it("Should grant betting role", async function () {
        await perpEngine.grantBettingRole(user1.address);
        
        const BETTING_ROLE = await perpEngine.BETTING_ROLE();
        expect(await perpEngine.hasRole(BETTING_ROLE, user1.address)).to.be.true;
      });

      it("Should revert on zero address", async function () {
        await expect(perpEngine.grantBettingRole(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(perpEngine, "InvalidAddress");
      });

      it("Should only allow admin", async function () {
        await expect(perpEngine.connect(user1).grantBettingRole(user2.address))
          .to.be.reverted;
      });
    });

    describe("revokeBettingRole", function () {
      it("Should revoke betting role", async function () {
        await perpEngine.grantBettingRole(user1.address);
        await perpEngine.revokeBettingRole(user1.address);
        
        const BETTING_ROLE = await perpEngine.BETTING_ROLE();
        expect(await perpEngine.hasRole(BETTING_ROLE, user1.address)).to.be.false;
      });
    });

    describe("setMaxSlippage", function () {
      it("Should update slippage", async function () {
        await expect(perpEngine.setMaxSlippage(300))
          .to.emit(perpEngine, "SlippageUpdated")
          .withArgs(300);
        
        expect(await perpEngine.maxSlippageBps()).to.equal(300);
      });

      it("Should reject slippage > 10%", async function () {
        await expect(perpEngine.setMaxSlippage(1001))
          .to.be.revertedWith("Slippage too high");
      });

      it("Should only allow admin", async function () {
        await expect(perpEngine.connect(user1).setMaxSlippage(300))
          .to.be.reverted;
      });
    });

    describe("setCompoundThreshold", function () {
      it("Should update compound threshold", async function () {
        const newThreshold = ethers.parseUnits("5000", 6);
        
        await expect(perpEngine.setCompoundThreshold(newThreshold))
          .to.emit(perpEngine, "CompoundThresholdUpdated")
          .withArgs(newThreshold);
        
        expect(await perpEngine.compoundThreshold()).to.equal(newThreshold);
      });
    });

    describe("setPaused", function () {
      it("Should pause contract", async function () {
        await expect(perpEngine.setPaused(true))
          .to.emit(perpEngine, "Paused")
          .withArgs(true);
        
        expect(await perpEngine.paused()).to.be.true;
      });

      it("Should unpause contract", async function () {
        await perpEngine.setPaused(true);
        await perpEngine.setPaused(false);
        
        expect(await perpEngine.paused()).to.be.false;
      });
    });

    describe("emergencyWithdraw", function () {
      beforeEach(async function () {
        await perpEngine.setLPTokenId(1);
        await perpEngine.grantBettingRole(bettingContract.address);
        
        // Set high compound threshold to prevent auto-compounding
        await perpEngine.setCompoundThreshold(ethers.parseUnits("1000000", 6));
        
        // Add liquidity
        const BETTING_ROLE = await perpEngine.BETTING_ROLE();
        await perpEngine.grantRole(BETTING_ROLE, owner.address);
        
        const amount = ethers.parseUnits("5000", 6);
        await usdc.mint(owner.address, amount);
        await usdc.approve(await perpEngine.getAddress(), amount);
        await perpEngine.receiveBetLoss(amount);
      });

      it("Should withdraw all available liquidity", async function () {
        const liquidityBefore = await perpEngine.availableLiquidity();
        const balanceBefore = await usdc.balanceOf(user1.address);
        
        await perpEngine.emergencyWithdraw(user1.address);
        
        const liquidityAfter = await perpEngine.availableLiquidity();
        const balanceAfter = await usdc.balanceOf(user1.address);
        
        expect(liquidityAfter).to.equal(0);
        expect(balanceAfter - balanceBefore).to.equal(liquidityBefore);
      });

      it("Should emit EmergencyWithdraw event", async function () {
        const liquidity = await perpEngine.availableLiquidity();
        
        await expect(perpEngine.emergencyWithdraw(user1.address))
          .to.emit(perpEngine, "EmergencyWithdraw")
          .withArgs(user1.address, liquidity);
      });

      it("Should revert on zero address", async function () {
        await expect(perpEngine.emergencyWithdraw(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(perpEngine, "InvalidAddress");
      });

      it("Should only allow admin", async function () {
        await expect(perpEngine.connect(user1).emergencyWithdraw(user1.address))
          .to.be.reverted;
      });
    });

    describe("rescueTokens", function () {
      it("Should rescue non-USDC tokens", async function () {
        const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
        const randomToken = await MockERC20.deploy("Random", "RND", 18);
        
        const amount = ethers.parseUnits("100", 18);
        await randomToken.mint(await perpEngine.getAddress(), amount);
        
        await perpEngine.rescueTokens(await randomToken.getAddress(), amount, user1.address);
        
        expect(await randomToken.balanceOf(user1.address)).to.equal(amount);
      });

      it("Should not allow rescuing USDC", async function () {
        await expect(perpEngine.rescueTokens(await usdc.getAddress(), 100, user1.address))
          .to.be.revertedWith("Cannot rescue USDC");
      });

      it("Should not allow rescuing the token", async function () {
        await expect(perpEngine.rescueTokens(await token.getAddress(), 100, user1.address))
          .to.be.revertedWith("Cannot rescue token");
      });
    });
  });

  describe("View Functions", function () {
    beforeEach(async function () {
      await perpEngine.setLPTokenId(1);
    });

    it("Should return correct state", async function () {
      const [
        availableLiquidity,
        cachedLPValue,
        totalBacking,
        lastUpdate,
        paused,
        lpSet
      ] = await perpEngine.getState();
      
      expect(lpSet).to.be.true;
      expect(paused).to.be.false;
    });

    it("Should return LP liquidity", async function () {
      const liquidity = await perpEngine.getLPLiquidity();
      // Mock returns 1000e18
      expect(liquidity).to.equal(ethers.parseUnits("1000", 18));
    });
  });

  describe("Access Control", function () {
    it("Should have correct ADMIN_ROLE", async function () {
      const ADMIN_ROLE = await perpEngine.ADMIN_ROLE();
      expect(await perpEngine.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should have correct BETTING_ROLE constant", async function () {
      const BETTING_ROLE = await perpEngine.BETTING_ROLE();
      expect(BETTING_ROLE).to.equal(ethers.keccak256(ethers.toUtf8Bytes("BETTING_ROLE")));
    });

    it("Should allow granting and revoking roles", async function () {
      const BETTING_ROLE = await perpEngine.BETTING_ROLE();
      
      await perpEngine.grantRole(BETTING_ROLE, user1.address);
      expect(await perpEngine.hasRole(BETTING_ROLE, user1.address)).to.be.true;
      
      await perpEngine.revokeRole(BETTING_ROLE, user1.address);
      expect(await perpEngine.hasRole(BETTING_ROLE, user1.address)).to.be.false;
    });
  });
});
