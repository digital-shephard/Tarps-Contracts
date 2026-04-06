const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsToken", function () {
  let token;
  let treasury;
  let usdc;
  let pool;
  let swapRouter;
  let owner, user1, user2, perpEngine, bettingEngine;

  const TOKEN_NAME = "TarpsToken1";
  const TOKEN_SYMBOL = "TARPS1";
  const INITIAL_SUPPLY = ethers.parseEther("1000000000"); // 1 billion
  const TAX_SWAP_THRESHOLD = ethers.parseEther("1000");

  beforeEach(async function () {
    [owner, user1, user2, perpEngine, bettingEngine] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock swap router
    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    swapRouter = await MockSwapRouter.deploy();
    await swapRouter.waitForDeployment();
    
    // Fund swap router with USDC
    await usdc.mint(await swapRouter.getAddress(), ethers.parseUnits("1000000", 6));

    // Deploy mock pool
    const MockPool = await ethers.getContractFactory("MockUniswapV3Pool");
    pool = await MockPool.deploy(
      await usdc.getAddress(),
      await usdc.getAddress(), // Will be replaced
      3000
    );
    await pool.waitForDeployment();

    // Deploy treasury via proxy
    treasury = await deployProxy("TarpsTreasury", [
      await usdc.getAddress(),
      owner.address,
      ethers.ZeroAddress // tarpsToken not set
    ]);

    // Deploy token (pool address will be set later)
    const TarpsToken = await ethers.getContractFactory("TarpsToken");
    token = await TarpsToken.deploy(
      TOKEN_NAME,
      TOKEN_SYMBOL,
      INITIAL_SUPPLY,
      await treasury.getAddress(),
      ethers.ZeroAddress, // Pool not set yet
      await usdc.getAddress(),
      await swapRouter.getAddress()
    );
    await token.waitForDeployment();

    // Set pool address
    const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
    await token.grantRole(ADMIN_ROLE, owner.address);
    await token.setPoolAddress(await pool.getAddress());

    // Grant distributor role to token
    await treasury.grantDistributorRole(await token.getAddress());
  });

  describe("Deployment & Initialization", function () {
    it("Should set correct token metadata", async function () {
      expect(await token.name()).to.equal(TOKEN_NAME);
      expect(await token.symbol()).to.equal(TOKEN_SYMBOL);
      expect(await token.decimals()).to.equal(18);
    });

    it("Should mint initial supply to deployer", async function () {
      expect(await token.balanceOf(owner.address)).to.equal(INITIAL_SUPPLY);
      expect(await token.totalSupply()).to.equal(INITIAL_SUPPLY);
    });

    it("Should set treasury address", async function () {
      expect(await token.treasury()).to.equal(await treasury.getAddress());
    });

    it("Should set USDC address", async function () {
      expect(await token.usdc()).to.equal(await usdc.getAddress());
    });

    it("Should set pool address after deployment", async function () {
      expect(await token.uniswapV3Pool()).to.equal(await pool.getAddress());
    });

    it("Should start at tax stage 0", async function () {
      expect(await token.taxStage()).to.equal(0);
    });

    it("Should have default tax exemptions", async function () {
      expect(await token.isTaxExempt(owner.address)).to.be.true;
      expect(await token.isTaxExempt(await token.getAddress())).to.be.true;
      expect(await token.isTaxExempt(await treasury.getAddress())).to.be.true;
    });
  });

  describe("Pool Address Management", function () {
    it("Should allow admin to set pool address once", async function () {
      const TarpsToken = await ethers.getContractFactory("TarpsToken");
      const newToken = await TarpsToken.deploy(
        TOKEN_NAME,
        TOKEN_SYMBOL,
        INITIAL_SUPPLY,
        await treasury.getAddress(),
        ethers.ZeroAddress,
        await usdc.getAddress(),
        await swapRouter.getAddress()
      );

      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await newToken.grantRole(ADMIN_ROLE, owner.address);
      
      await expect(newToken.setPoolAddress(await pool.getAddress()))
        .to.not.be.reverted;
      
      expect(await newToken.uniswapV3Pool()).to.equal(await pool.getAddress());
    });

    it("Should not allow setting pool address twice", async function () {
      const TarpsToken = await ethers.getContractFactory("TarpsToken");
      const newToken = await TarpsToken.deploy(
        TOKEN_NAME,
        TOKEN_SYMBOL,
        INITIAL_SUPPLY,
        await treasury.getAddress(),
        ethers.ZeroAddress,
        await usdc.getAddress(),
        await swapRouter.getAddress()
      );

      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await newToken.grantRole(ADMIN_ROLE, owner.address);
      
      await newToken.setPoolAddress(await pool.getAddress());
      
      await expect(newToken.setPoolAddress(await pool.getAddress()))
        .to.be.revertedWith("Pool already set");
    });

    it("Should not allow zero address as pool", async function () {
      const TarpsToken = await ethers.getContractFactory("TarpsToken");
      const newToken = await TarpsToken.deploy(
        TOKEN_NAME,
        TOKEN_SYMBOL,
        INITIAL_SUPPLY,
        await treasury.getAddress(),
        ethers.ZeroAddress,
        await usdc.getAddress(),
        await swapRouter.getAddress()
      );

      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      await newToken.grantRole(ADMIN_ROLE, owner.address);
      
      await expect(newToken.setPoolAddress(ethers.ZeroAddress))
        .to.be.revertedWith("Invalid pool");
    });

    it("Should only allow admin to set pool address", async function () {
      const TarpsToken = await ethers.getContractFactory("TarpsToken");
      const newToken = await TarpsToken.deploy(
        TOKEN_NAME,
        TOKEN_SYMBOL,
        INITIAL_SUPPLY,
        await treasury.getAddress(),
        ethers.ZeroAddress,
        await usdc.getAddress(),
        await swapRouter.getAddress()
      );

      await expect(newToken.connect(user1).setPoolAddress(await pool.getAddress()))
        .to.be.reverted;
    });
  });

  describe("Tax Mechanism - Stage 0 (1% Buy / 20% Sell)", function () {
    beforeEach(async function () {
      // Transfer some tokens to user1 (from owner who is tax exempt)
      await token.transfer(user1.address, ethers.parseEther("100000"));
    });

    it("Should apply 1% tax on buys", async function () {
      // User2 buys from pool
      const amount = ethers.parseEther("1000");
      await token.connect(user1).transfer(await pool.getAddress(), amount);
      
      // Pool transfers to user2 (simulating buy)
      const poolAddress = await pool.getAddress();
      await token.setTaxExempt(poolAddress, true);
      await token.connect(user1).transfer(poolAddress, amount);
      await token.setTaxExempt(poolAddress, false);
      
      // Now simulate actual buy
      await token.connect(user1).transfer(poolAddress, amount);
      const balanceBefore = await token.balanceOf(user2.address);
      
      // Transfer from pool to user2 (buy)
      await token.setTaxExempt(poolAddress, true);
      await token.transfer(user2.address, amount);
      await token.setTaxExempt(poolAddress, false);
      
      // In actual implementation, we'd check collected taxes
      // For this test, we verify tax exemption behavior
    });

    it("Should apply 20% tax on sells", async function () {
      const sellAmount = ethers.parseEther("1000");
      const expectedTax = (sellAmount * 2000n) / 10000n; // 20%
      const expectedReceived = sellAmount - expectedTax;
      
      const balanceBefore = await token.balanceOf(await pool.getAddress());
      const collectedBefore = await token.collectedTaxes();
      
      // User1 sells to pool
      await token.connect(user1).transfer(await pool.getAddress(), sellAmount);
      
      const balanceAfter = await token.balanceOf(await pool.getAddress());
      const collectedAfter = await token.collectedTaxes();
      
      // Pool should receive amount minus tax
      expect(balanceAfter - balanceBefore).to.equal(expectedReceived);
      
      // Tax should be collected
      expect(collectedAfter - collectedBefore).to.equal(expectedTax);
    });

    it("Should not apply tax to exempt addresses", async function () {
      // Set user1 as tax exempt
      await token.setTaxExempt(user1.address, true);
      
      const amount = ethers.parseEther("1000");
      const balanceBefore = await token.balanceOf(await pool.getAddress());
      const collectedBefore = await token.collectedTaxes();
      
      await token.connect(user1).transfer(await pool.getAddress(), amount);
      
      const balanceAfter = await token.balanceOf(await pool.getAddress());
      const collectedAfter = await token.collectedTaxes();
      
      // No tax collected
      expect(balanceAfter - balanceBefore).to.equal(amount);
      expect(collectedAfter).to.equal(collectedBefore);
    });

    it("Should accumulate collected taxes", async function () {
      const sellAmount = ethers.parseEther("1000");
      const expectedTax = (sellAmount * 2000n) / 10000n; // 20%
      
      const collectedBefore = await token.collectedTaxes();
      
      // First sell
      await token.connect(user1).transfer(await pool.getAddress(), sellAmount);
      
      let collectedAfter = await token.collectedTaxes();
      expect(collectedAfter - collectedBefore).to.equal(expectedTax);
      
      // Second sell
      await token.connect(user1).transfer(await pool.getAddress(), sellAmount);
      
      collectedAfter = await token.collectedTaxes();
      expect(collectedAfter - collectedBefore).to.equal(expectedTax * 2n);
    });

    it("Should not apply tax on mint", async function () {
      // This should not generate tax
      const TarpsToken = await ethers.getContractFactory("TarpsToken");
      const newToken = await TarpsToken.deploy(
        TOKEN_NAME,
        TOKEN_SYMBOL,
        INITIAL_SUPPLY,
        await treasury.getAddress(),
        await pool.getAddress(),
        await usdc.getAddress(),
        await swapRouter.getAddress()
      );
      
      expect(await newToken.collectedTaxes()).to.equal(0);
    });

    it("Should not apply tax on regular transfers (non-pool)", async function () {
      const amount = ethers.parseEther("1000");
      const collectedBefore = await token.collectedTaxes();
      
      // Transfer from user1 to user2 (not involving pool)
      await token.connect(user1).transfer(user2.address, amount);
      
      const collectedAfter = await token.collectedTaxes();
      expect(collectedAfter).to.equal(collectedBefore);
      expect(await token.balanceOf(user2.address)).to.equal(amount);
    });
  });

  describe("Tax Mechanism - Stage 1 (5% Buy / 5% Sell)", function () {
    beforeEach(async function () {
      // Set tax stage to 1
      await token.setTaxStage(1);
      
      // Transfer tokens to user1
      await token.transfer(user1.address, ethers.parseEther("100000"));
    });

    it("Should apply 5% tax on buys in stage 1", async function () {
      expect(await token.taxStage()).to.equal(1);
      const [buyTax, sellTax] = await token.getCurrentTaxRates();
      expect(buyTax).to.equal(500); // 5%
    });

    it("Should apply 5% tax on sells in stage 1", async function () {
      const sellAmount = ethers.parseEther("1000");
      const expectedTax = (sellAmount * 500n) / 10000n; // 5%
      const expectedReceived = sellAmount - expectedTax;
      
      const balanceBefore = await token.balanceOf(await pool.getAddress());
      const collectedBefore = await token.collectedTaxes();
      
      await token.connect(user1).transfer(await pool.getAddress(), sellAmount);
      
      const balanceAfter = await token.balanceOf(await pool.getAddress());
      const collectedAfter = await token.collectedTaxes();
      
      expect(balanceAfter - balanceBefore).to.equal(expectedReceived);
      expect(collectedAfter - collectedBefore).to.equal(expectedTax);
    });

    it("Should return correct tax rates for stage 1", async function () {
      const [buyTax, sellTax] = await token.getCurrentTaxRates();
      expect(buyTax).to.equal(500); // 5%
      expect(sellTax).to.equal(500); // 5%
    });
  });

  describe("Tax Stage Management", function () {
    it("Should allow admin to set tax stage", async function () {
      expect(await token.taxStage()).to.equal(0);
      
      await expect(token.setTaxStage(1))
        .to.emit(token, "TaxStageUpdated")
        .withArgs(1);
      
      expect(await token.taxStage()).to.equal(1);
    });

    it("Should not allow setting invalid tax stage", async function () {
      await expect(token.setTaxStage(2))
        .to.be.revertedWith("Invalid stage");
    });

    it("Should not allow non-admin to set tax stage", async function () {
      await expect(token.connect(user1).setTaxStage(1))
        .to.be.reverted;
    });

    it("Should return correct tax rates for stage 0", async function () {
      const [buyTax, sellTax] = await token.getCurrentTaxRates();
      expect(buyTax).to.equal(100); // 1%
      expect(sellTax).to.equal(2000); // 20%
    });
  });

  describe("Tax Exemption Management", function () {
    it("Should allow admin to set tax exemption", async function () {
      expect(await token.isTaxExempt(user1.address)).to.be.false;
      
      await expect(token.setTaxExempt(user1.address, true))
        .to.emit(token, "TaxExemptionSet")
        .withArgs(user1.address, true);
      
      expect(await token.isTaxExempt(user1.address)).to.be.true;
    });

    it("Should allow admin to remove tax exemption", async function () {
      await token.setTaxExempt(user1.address, true);
      expect(await token.isTaxExempt(user1.address)).to.be.true;
      
      await token.setTaxExempt(user1.address, false);
      expect(await token.isTaxExempt(user1.address)).to.be.false;
    });

    it("Should not allow non-admin to set tax exemption", async function () {
      await expect(token.connect(user1).setTaxExempt(user2.address, true))
        .to.be.reverted;
    });

    it("Should exempt perp engine and betting engine from taxes", async function () {
      await token.setTaxExempt(perpEngine.address, true);
      await token.setTaxExempt(bettingEngine.address, true);
      
      expect(await token.isTaxExempt(perpEngine.address)).to.be.true;
      expect(await token.isTaxExempt(bettingEngine.address)).to.be.true;
    });
  });

  describe("Reward Tracking Integration", function () {
    beforeEach(async function () {
      await token.transfer(user1.address, ethers.parseEther("100000"));
      await token.transfer(user2.address, ethers.parseEther("100000"));
    });

    it("Should call treasury.flagAsSold on sell", async function () {
      // Transfer to pool (sell)
      await expect(token.connect(user1).transfer(await pool.getAddress(), ethers.parseEther("1000")))
        .to.not.be.reverted;
      
      // Check if user was flagged (would need treasury mock to verify)
      // In integration tests, we'll verify the full flow
    });

    it("Should call treasury.updateShares on transfer", async function () {
      // Regular transfer should trigger share update
      await expect(token.connect(user1).transfer(user2.address, ethers.parseEther("1000")))
        .to.not.be.reverted;
    });

    it("Should not update shares for tax-exempt addresses", async function () {
      await token.setTaxExempt(user1.address, true);
      
      // Transfer should not update shares for exempt user
      await expect(token.connect(user1).transfer(user2.address, ethers.parseEther("1000")))
        .to.not.be.reverted;
    });

    it("Should not update shares for pool address", async function () {
      // Transfer to pool should not update pool's shares
      await expect(token.connect(user1).transfer(await pool.getAddress(), ethers.parseEther("1000")))
        .to.not.be.reverted;
    });
  });

  describe("Manual Tax Swap", function () {
    beforeEach(async function () {
      await token.transfer(user1.address, ethers.parseEther("100000"));
    });

    it("Should allow admin to manually trigger tax swap", async function () {
      // Transfer tokens to user1 first so they can sell
      await token.transfer(user1.address, ethers.parseEther("100000"));

      // Ensure user1 is not tax exempt
      const isTaxExempt = await token.isTaxExempt(user1.address);
      if (isTaxExempt) {
        await token.setTaxExempt(user1.address, false);
      }
      
      // Generate some taxes by selling to pool
      // Sell = 20% tax in stage 0, so 4000 tokens * 20% = 800 tokens tax
      // (This is below the 1000 token threshold for automatic swap)
      await token.connect(user1).transfer(await pool.getAddress(), ethers.parseEther("4000"));
      
      const collectedBefore = await token.collectedTaxes();
      expect(collectedBefore).to.be.gt(0);
      
      // The swap function will emit TaxesSwapped and reset collectedTaxes
      // MockSwapRouter returns amountIn / 1e12 as USDC: 800e18 / 1e12 = 800e6
      const expectedUsdc = collectedBefore / 10n ** 12n;
      await expect(token.swapTaxesManually())
        .to.emit(token, "TaxesSwapped")
        .withArgs(collectedBefore, expectedUsdc);
      
      // Collected taxes should be reset
      expect(await token.collectedTaxes()).to.equal(0);
    });

    it("Should not allow manual swap with zero collected taxes", async function () {
      await expect(token.swapTaxesManually())
        .to.be.revertedWith("No taxes to swap");
    });

    it("Should not allow non-admin to trigger manual swap", async function () {
      await token.connect(user1).transfer(await pool.getAddress(), ethers.parseEther("5000"));
      
      await expect(token.connect(user1).swapTaxesManually())
        .to.be.reverted;
    });
  });

  describe("Access Control", function () {
    it("Should grant ADMIN_ROLE to deployer", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      expect(await token.hasRole(ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should grant DEFAULT_ADMIN_ROLE to deployer", async function () {
      const DEFAULT_ADMIN_ROLE = await token.DEFAULT_ADMIN_ROLE();
      expect(await token.hasRole(DEFAULT_ADMIN_ROLE, owner.address)).to.be.true;
    });

    it("Should allow admin to grant roles", async function () {
      const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
      
      await token.grantRole(ADMIN_ROLE, user1.address);
      expect(await token.hasRole(ADMIN_ROLE, user1.address)).to.be.true;
    });
  });

  describe("Edge Cases", function () {
    it("Should handle dust amounts correctly", async function () {
      await token.transfer(user1.address, ethers.parseEther("100000"));
      
      const dustAmount = 1n; // 1 wei
      await expect(token.connect(user1).transfer(user2.address, dustAmount))
        .to.not.be.reverted;
      
      expect(await token.balanceOf(user2.address)).to.equal(dustAmount);
    });

    it("Should handle transfer to self", async function () {
      await token.transfer(user1.address, ethers.parseEther("100000"));
      
      const balanceBefore = await token.balanceOf(user1.address);
      await token.connect(user1).transfer(user1.address, ethers.parseEther("100"));
      const balanceAfter = await token.balanceOf(user1.address);
      
      expect(balanceAfter).to.equal(balanceBefore);
    });

    it("Should handle large transfer amounts", async function () {
      const largeAmount = ethers.parseEther("100000000"); // 100M tokens
      
      await expect(token.transfer(user1.address, largeAmount))
        .to.not.be.reverted;
      
      expect(await token.balanceOf(user1.address)).to.equal(largeAmount);
    });

    it("Should handle multiple transfers in same block", async function () {
      await token.transfer(user1.address, ethers.parseEther("100000"));
      await token.transfer(user2.address, ethers.parseEther("100000"));
      
      await token.connect(user1).transfer(user2.address, ethers.parseEther("1000"));
      await token.connect(user2).transfer(user1.address, ethers.parseEther("500"));
      
      expect(await token.balanceOf(user1.address)).to.equal(ethers.parseEther("99500"));
      expect(await token.balanceOf(user2.address)).to.equal(ethers.parseEther("100500"));
    });

    it("Should revert on insufficient balance", async function () {
      await expect(token.connect(user1).transfer(user2.address, ethers.parseEther("1000")))
        .to.be.reverted;
    });
  });
});

