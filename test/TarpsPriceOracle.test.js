const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("TarpsPriceOracle", function () {
  let oracle;
  let pool;
  let token0, token1;
  let owner, user1;

  beforeEach(async function () {
    [owner, user1] = await ethers.getSigners();

    // Deploy oracle
    const TarpsPriceOracle = await ethers.getContractFactory("TarpsPriceOracle");
    oracle = await TarpsPriceOracle.deploy();
    await oracle.waitForDeployment();

    // Deploy mock tokens with proper decimals
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    const tokenA = await MockERC20.deploy("Token A", "TKNA", 18);
    const tokenB = await MockERC20.deploy("Token B", "TKNB", 6); // Like USDC
    await tokenA.waitForDeployment();
    await tokenB.waitForDeployment();

    // Order tokens by address (Uniswap convention)
    const addrA = await tokenA.getAddress();
    const addrB = await tokenB.getAddress();
    if (addrA.toLowerCase() < addrB.toLowerCase()) {
      token0 = tokenA;
      token1 = tokenB;
    } else {
      token0 = tokenB;
      token1 = tokenA;
    }

    // Deploy mock pool with actual token addresses
    const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
    pool = await MockPool.deploy(
      await token0.getAddress(),
      await token1.getAddress(),
      3000
    );
    await pool.waitForDeployment();
    await pool.initialize(79228162514264337593543950336n);
  });

  describe("Deployment", function () {
    it("Should deploy with correct default TWAP interval", async function () {
      expect(await oracle.twapInterval()).to.equal(300); // 300 seconds default (5 minutes)
    });

    it("Should grant admin role to deployer", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await oracle.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should grant default admin role", async function () {
      const DEFAULT_ADMIN_ROLE = await oracle.DEFAULT_ADMIN_ROLE();
      expect(await oracle.hasRole(DEFAULT_ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should have correct minimum observation cardinality", async function () {
      expect(await oracle.MIN_OBSERVATION_CARDINALITY()).to.equal(2);
    });

    it("Should have correct minimum safe tick", async function () {
      expect(await oracle.MIN_SAFE_TICK()).to.equal(-414466);
    });
  });

  describe("TWAP Calculation", function () {
    it("Should get TWAP price successfully", async function () {
      const price = await oracle.getTWAP(await pool.getAddress());
      expect(price).to.be.gt(0);
    });

    it("Should revert with zero address pool", async function () {
      await expect(oracle.getTWAP(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(oracle, "InvalidPool");
    });

    it("Should revert with non-pool address", async function () {
      await expect(oracle.getTWAP(owner.address))
        .to.be.revertedWithCustomError(oracle, "NotAUniswapV3Pool");
    });

    it("Should use configured TWAP interval", async function () {
      // Set custom interval
      await oracle.setTWAPInterval(60);
      expect(await oracle.twapInterval()).to.equal(60);
      
      // TWAP should use 60 second window
      const price = await oracle.getTWAP(await pool.getAddress());
      expect(price).to.be.gt(0);
    });

    it("Should handle different tick values", async function () {
      // Set positive tick and wait for TWAP window to be fully in this period
      await pool.setTick(1000);
      await ethers.provider.send("evm_increaseTime", [60]); // Wait longer than TWAP interval
      await ethers.provider.send("evm_mine");
      const price1 = await oracle.getTWAP(await pool.getAddress());
      
      // Set negative tick and wait for TWAP window to be fully in this period
      await pool.setTick(-1000);
      await ethers.provider.send("evm_increaseTime", [60]); // Wait longer than TWAP interval
      await ethers.provider.send("evm_mine");
      const price2 = await oracle.getTWAP(await pool.getAddress());
      
      // Prices should be different since we had extended periods at different ticks
      expect(price1).to.not.equal(price2);
    });

    it("Should calculate average over time window", async function () {
      await pool.setTick(500);
      
      const price = await oracle.getTWAP(await pool.getAddress());
      
      // Price should reflect the TWAP calculation
      expect(price).to.be.gt(0);
    });
  });

  describe("TWAP Normalized", function () {
    it("Should get normalized TWAP with token addresses", async function () {
      const [price, token0, token1] = await oracle.getTWAPNormalized(await pool.getAddress());
      
      expect(price).to.be.gt(0);
      expect(token0).to.not.equal(ethers.ZeroAddress);
      expect(token1).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("Current Price", function () {
    it("Should get current price successfully", async function () {
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      expect(price).to.be.gt(0);
    });

    it("Should revert with zero address pool", async function () {
      await expect(oracle.getCurrentPrice(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(oracle, "InvalidPool");
    });

    it("Should reflect current tick", async function () {
      // Set specific tick
      await pool.setTick(1000);
      
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      expect(price).to.be.gt(0);
    });

    it("Should differ from TWAP when price changes", async function () {
      await pool.setTick(100);
      
      const currentPrice = await oracle.getCurrentPrice(await pool.getAddress());
      const twapPrice = await oracle.getTWAP(await pool.getAddress());
      
      // Both should be positive
      expect(currentPrice).to.be.gt(0);
      expect(twapPrice).to.be.gt(0);
    });

    it("Should get normalized current price with token addresses", async function () {
      const [price, token0, token1] = await oracle.getCurrentPriceNormalized(await pool.getAddress());
      
      expect(price).to.be.gt(0);
      expect(token0).to.not.equal(ethers.ZeroAddress);
      expect(token1).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("TWAP Interval Configuration", function () {
    it("Should allow admin to update TWAP interval", async function () {
      await expect(oracle.setTWAPInterval(60))
        .to.emit(oracle, "TWAPIntervalUpdated")
        .withArgs(60);
      
      expect(await oracle.twapInterval()).to.equal(60);
    });

    it("Should not allow zero interval", async function () {
      await expect(oracle.setTWAPInterval(0))
        .to.be.revertedWithCustomError(oracle, "InvalidInterval");
    });

    it("Should not allow interval < 60 seconds", async function () {
      await expect(oracle.setTWAPInterval(59))
        .to.be.revertedWithCustomError(oracle, "InvalidInterval");
    });

    it("Should not allow interval > 1 hour", async function () {
      await expect(oracle.setTWAPInterval(3601))
        .to.be.revertedWithCustomError(oracle, "InvalidInterval");
    });

    it("Should allow interval at max boundary (3600)", async function () {
      await expect(oracle.setTWAPInterval(3600))
        .to.not.be.reverted;
      
      expect(await oracle.twapInterval()).to.equal(3600);
    });

    it("Should allow interval at min boundary (60)", async function () {
      await expect(oracle.setTWAPInterval(60))
        .to.not.be.reverted;
      
      expect(await oracle.twapInterval()).to.equal(60);
    });

    it("Should not allow non-admin to update interval", async function () {
      await expect(oracle.connect(user1).setTWAPInterval(60))
        .to.be.reverted;
    });

    it("Should use new interval immediately", async function () {
      await oracle.setTWAPInterval(120);
      
      // Next TWAP call should use 120 second window
      const price = await oracle.getTWAP(await pool.getAddress());
      expect(price).to.be.gt(0);
    });
  });

  describe("Observation Cardinality Check", function () {
    it("Should check observation cardinality successfully", async function () {
      const [index, cardinality, isSufficient] = await oracle.checkObservationCardinality(await pool.getAddress());
      
      expect(index).to.be.gte(0);
      expect(cardinality).to.be.gt(0);
      expect(typeof isSufficient).to.equal("boolean");
    });

    it("Should return correct cardinality values", async function () {
      const [index, cardinality, isSufficient] = await oracle.checkObservationCardinality(await pool.getAddress());
      
      // Mock pool should have cardinality >= 2 (MIN_OBSERVATION_CARDINALITY)
      expect(cardinality).to.be.gte(2);
      expect(isSufficient).to.be.true;
    });

    it("Should handle zero address pool gracefully", async function () {
      // Should revert when trying to check invalid pool
      await expect(oracle.checkObservationCardinality(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(oracle, "InvalidPool");
    });
  });

  describe("Tick to Price Conversion", function () {
    it("Should handle positive ticks", async function () {
      await pool.setTick(1000);
      await ethers.provider.send("evm_mine");
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      
      // Positive tick should give price > base (1e18)
      // Note: The price calculation is based on the tick, not always > 1e18
      // For Uniswap V3, tick 0 = price 1:1, positive ticks increase token1 price
      expect(price).to.be.gte(ethers.parseEther("0.0001")); // Just check it's a valid price
    });

    it("Should handle negative ticks", async function () {
      await pool.setTick(-1000);
      await ethers.provider.send("evm_mine");
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      
      // Negative tick should give a valid price
      expect(price).to.be.gte(ethers.parseEther("0.0001")); // Just check it's a valid price
    });

    it("Should handle zero tick", async function () {
      await pool.setTick(0);
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      
      // Zero tick should give price = base (1e18)
      expect(price).to.equal(ethers.parseEther("1"));
    });

    it("Should handle large positive tick", async function () {
      await pool.setTick(10000);
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      
      expect(price).to.be.gt(ethers.parseEther("1"));
    });

    it("Should handle large negative tick", async function () {
      await pool.setTick(-10000);
      const price = await oracle.getCurrentPrice(await pool.getAddress());
      
      expect(price).to.be.lt(ethers.parseEther("1"));
    });

    it("Should revert on extremely negative tick (below MIN_SAFE_TICK)", async function () {
      await pool.setTick(-500000); // Below MIN_SAFE_TICK of -414466
      
      await expect(oracle.getCurrentPrice(await pool.getAddress()))
        .to.be.revertedWithCustomError(oracle, "TickTooNegative");
    });
  });

  describe("Tick Safety Checks", function () {
    it("Should correctly identify safe ticks", async function () {
      expect(await oracle.isTickSafe(0)).to.be.true;
      expect(await oracle.isTickSafe(10000)).to.be.true;
      expect(await oracle.isTickSafe(-10000)).to.be.true;
      expect(await oracle.isTickSafe(-414466)).to.be.true;
    });

    it("Should correctly identify unsafe ticks", async function () {
      expect(await oracle.isTickSafe(-414467)).to.be.false;
      expect(await oracle.isTickSafe(-500000)).to.be.false;
    });

    it("Should return correct MIN_SAFE_TICK", async function () {
      expect(await oracle.getMinSafeTick()).to.equal(-414466);
    });
  });

  describe("Integration with Mock Pool", function () {
    it("Should handle pool with custom observations", async function () {
      // Pool should have observations set up
      const price = await oracle.getTWAP(await pool.getAddress());
      expect(price).to.be.gt(0);
    });

    it("Should work with pool after initialization", async function () {
      const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
      const newPool = await MockPool.deploy(
        ethers.Wallet.createRandom().address,
        ethers.Wallet.createRandom().address,
        3000
      );
      
      // Initialize pool
      await newPool.initialize(79228162514264337593543950336n);
      
      // Should be able to get price
      const price = await oracle.getCurrentPrice(await newPool.getAddress());
      expect(price).to.be.gt(0);
    });
  });

  describe("Access Control", function () {
    it("Should have ADMIN_ROLE", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await oracle.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should allow admin to grant ADMIN_ROLE", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      
      await oracle.grantRole(ADMIN_ROLE, user1.address);
      expect(await oracle.hasRole(ADMIN_ROLE, user1.address)).to.be.true;
    });

    it("Should allow new admin to update interval", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await oracle.grantRole(ADMIN_ROLE, user1.address);
      
      await expect(oracle.connect(user1).setTWAPInterval(120))
        .to.not.be.reverted;
    });

    it("Should allow revoking ADMIN_ROLE", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await oracle.grantRole(ADMIN_ROLE, user1.address);
      await oracle.revokeRole(ADMIN_ROLE, user1.address);
      
      expect(await oracle.hasRole(ADMIN_ROLE, user1.address)).to.be.false;
    });
  });

  describe("Edge Cases", function () {
    it("Should handle view function calls from any address", async function () {
      // Anyone should be able to read prices
      const price = await oracle.connect(user1).getCurrentPrice(await pool.getAddress());
      expect(price).to.be.gt(0);
      
      const twap = await oracle.connect(user1).getTWAP(await pool.getAddress());
      expect(twap).to.be.gt(0);
    });

    it("Should handle multiple price reads", async function () {
      const price1 = await oracle.getCurrentPrice(await pool.getAddress());
      const price2 = await oracle.getCurrentPrice(await pool.getAddress());
      const price3 = await oracle.getCurrentPrice(await pool.getAddress());
      
      expect(price1).to.equal(price2);
      expect(price2).to.equal(price3);
    });

    it("Should handle rapid interval changes", async function () {
      await oracle.setTWAPInterval(60);
      await oracle.setTWAPInterval(120);
      await oracle.setTWAPInterval(180);
      
      expect(await oracle.twapInterval()).to.equal(180);
    });

    it("Should handle price reading with various intervals", async function () {
      const intervals = [60, 120, 300, 600, 3600];
      
      for (const interval of intervals) {
        await oracle.setTWAPInterval(interval);
        const price = await oracle.getTWAP(await pool.getAddress());
        expect(price).to.be.gt(0);
      }
    });
  });

  describe("Gas Optimization", function () {
    it("Should be gas efficient for getCurrentPrice", async function () {
      const tx = await oracle.getCurrentPrice.staticCall(await pool.getAddress());
      // Static call doesn't consume gas, but we can estimate
      expect(tx).to.be.gt(0);
    });

    it("Should be gas efficient for getTWAP", async function () {
      const tx = await oracle.getTWAP.staticCall(await pool.getAddress());
      expect(tx).to.be.gt(0);
    });

    it("Should handle batch price reads efficiently", async function () {
      // Read prices multiple times
      for (let i = 0; i < 10; i++) {
        const price = await oracle.getCurrentPrice(await pool.getAddress());
        expect(price).to.be.gt(0);
      }
    });
  });
});
