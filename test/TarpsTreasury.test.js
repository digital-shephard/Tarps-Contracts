const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsTreasury", function () {
  let treasury;
  let usdc;
  let owner;
  let platformTreasury;
  let distributor;
  let user1;
  let user2;

  beforeEach(async function () {
    [owner, platformTreasury, distributor, user1, user2] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy treasury via proxy
    treasury = await deployProxy("TarpsTreasury", [
      await usdc.getAddress(),
      platformTreasury.address,
      ethers.ZeroAddress // tarpsToken not set
    ]);

    // Grant distributor role
    await treasury.grantDistributorRole(distributor.address);

    // Mint USDC to distributor for testing
    await usdc.mint(distributor.address, ethers.parseUnits("10000", 6));
  });

  describe("Deployment", function () {
    it("Should set the correct USDC address", async function () {
      expect(await treasury.usdc()).to.equal(await usdc.getAddress());
    });

    it("Should set the correct platform treasury", async function () {
      expect(await treasury.platformTreasury()).to.equal(platformTreasury.address);
    });

    it("Should have tarps token unset (zero address)", async function () {
      expect(await treasury.tarpsToken()).to.equal(ethers.ZeroAddress);
    });
  });

  describe("Fee Distribution", function () {
    it("Should distribute fees according to 20/65/10/5 split", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;
      const feeAmount = ethers.parseUnits("1000", 6); // $1000

      // Approve treasury to spend USDC
      await usdc.connect(distributor).approve(await treasury.getAddress(), feeAmount);

      const platformBalanceBefore = await usdc.balanceOf(platformTreasury.address);
      const treasuryBalanceBefore = await usdc.balanceOf(await treasury.getAddress());

      // Distribute fees
      await treasury.connect(distributor).distributeFees(tokenAddress, feeAmount);

      const platformBalanceAfter = await usdc.balanceOf(platformTreasury.address);
      const treasuryBalanceAfter = await usdc.balanceOf(await treasury.getAddress());

      // 20% to platform = 200, plus 5% TARPS (since TARPS not set) = 250
      expect(platformBalanceAfter - platformBalanceBefore).to.equal(ethers.parseUnits("250", 6));
      // 65% seed fund + 10% holders = 750 stays in treasury
      expect(treasuryBalanceAfter - treasuryBalanceBefore).to.equal(ethers.parseUnits("750", 6));
      // seedFund should track 65%
      expect(await treasury.seedFund()).to.equal(ethers.parseUnits("650", 6));
    });
  });

  describe("Reward Accounting", function () {
    it("Should flag user as sold and remove their shares", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      // Set initial shares
      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1000);
      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(1000);

      // Flag as sold
      await treasury.connect(distributor).flagAsSold(user1.address, tokenAddress);

      // Check user is flagged and shares removed
      expect(await treasury.hasSold(tokenAddress, user1.address)).to.be.true;
      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(0);
    });

    it("Should not update shares for users who have sold", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      // Flag as sold first
      await treasury.connect(distributor).flagAsSold(user1.address, tokenAddress);

      // Try to update shares
      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1000);

      // Shares should still be 0
      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(0);
    });

    it("Should track multiple users' shares", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1000);
      await treasury.connect(distributor).updateShares(user2.address, tokenAddress, 2000);

      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(1000);
      expect(await treasury.userShares(tokenAddress, user2.address)).to.equal(2000);
    });

    it("Should update existing shares", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1000);
      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(1000);

      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1500);
      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(1500);
    });

    it("Should track shares for multiple tokens", async function () {
      const token1 = ethers.Wallet.createRandom().address;
      const token2 = ethers.Wallet.createRandom().address;

      await treasury.connect(distributor).updateShares(user1.address, token1, 1000);
      await treasury.connect(distributor).updateShares(user1.address, token2, 2000);

      expect(await treasury.userShares(token1, user1.address)).to.equal(1000);
      expect(await treasury.userShares(token2, user1.address)).to.equal(2000);
    });

    it("Should only allow distributor to update shares", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await expect(
        treasury.connect(user1).updateShares(user2.address, tokenAddress, 1000)
      ).to.be.reverted;
    });

    it("Should only allow distributor to flag as sold", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await expect(
        treasury.connect(user1).flagAsSold(user2.address, tokenAddress)
      ).to.be.reverted;
    });
  });

  describe("Fee Split Percentages", function () {
    it("Should have correct platform fee (20%)", async function () {
      expect(await treasury.PLATFORM_SHARE()).to.equal(2000);
    });

    it("Should have correct holder fee (10%)", async function () {
      expect(await treasury.HOLDER_SHARE()).to.equal(1000);
    });

    it("Should have correct seed fund fee (65%)", async function () {
      expect(await treasury.SEED_FUND_SHARE()).to.equal(6500);
    });

    it("Should have correct TARPS fee (5%)", async function () {
      expect(await treasury.TARPS_SHARE()).to.equal(500);
    });

    it("Should have fees sum to 100%", async function () {
      const platformFee = await treasury.PLATFORM_SHARE();
      const holderFee = await treasury.HOLDER_SHARE();
      const seedFee = await treasury.SEED_FUND_SHARE();
      const tarpsFee = await treasury.TARPS_SHARE();

      const total = platformFee + holderFee + seedFee + tarpsFee;
      expect(total).to.equal(10000); // 100% in basis points
    });
  });

  describe("Distributor Role Management", function () {
    it("Should allow admin to grant distributor role", async function () {
      await treasury.grantDistributorRole(user1.address);

      // user1 should now be able to distribute fees
      const tokenAddress = ethers.Wallet.createRandom().address;
      const feeAmount = ethers.parseUnits("100", 6);

      await usdc.mint(user1.address, feeAmount);
      await usdc.connect(user1).approve(await treasury.getAddress(), feeAmount);

      await expect(treasury.connect(user1).distributeFees(tokenAddress, feeAmount))
        .to.not.be.reverted;
    });

    it("Should not allow non-admin to grant distributor role", async function () {
      await expect(treasury.connect(user1).grantDistributorRole(user2.address))
        .to.be.reverted;
    });

    it("Should allow revoking distributor role", async function () {
      await treasury.grantDistributorRole(distributor.address);

      const DISTRIBUTOR_ROLE = ethers.keccak256(ethers.toUtf8Bytes("DISTRIBUTOR_ROLE"));
      await treasury.revokeRole(DISTRIBUTOR_ROLE, distributor.address);

      // distributor should no longer be able to distribute
      await expect(
        treasury.connect(distributor).distributeFees(ethers.Wallet.createRandom().address, 100)
      ).to.be.reverted;
    });
  });

  describe("Edge Cases", function () {
    it("Should handle zero fee distribution", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await expect(treasury.connect(distributor).distributeFees(tokenAddress, 0))
        .to.be.revertedWith("No fees to distribute");
    });

    it("Should handle very large fee amounts", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;
      const largeFee = ethers.parseUnits("1000000", 6); // $1M

      await usdc.mint(distributor.address, largeFee);
      await usdc.connect(distributor).approve(await treasury.getAddress(), largeFee);

      await expect(treasury.connect(distributor).distributeFees(tokenAddress, largeFee))
        .to.not.be.reverted;
    });

    it("Should handle precision in fee splitting", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;
      const oddAmount = ethers.parseUnits("997", 6); // Odd number

      await usdc.mint(distributor.address, oddAmount);
      await usdc.connect(distributor).approve(await treasury.getAddress(), oddAmount);

      await treasury.connect(distributor).distributeFees(tokenAddress, oddAmount);

      // Check that funds were distributed (precision might lead to dust)
      const platformBalance = await usdc.balanceOf(platformTreasury.address);
      expect(platformBalance).to.be.gt(0);
    });

    it("Should handle shares being set to zero", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 1000);
      await treasury.connect(distributor).updateShares(user1.address, tokenAddress, 0);

      expect(await treasury.userShares(tokenAddress, user1.address)).to.equal(0);
    });

    it("Should handle multiple sells for same user", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;

      await treasury.connect(distributor).flagAsSold(user1.address, tokenAddress);

      // Flag again (should not cause issues)
      await expect(treasury.connect(distributor).flagAsSold(user1.address, tokenAddress))
        .to.not.be.reverted;

      expect(await treasury.hasSold(tokenAddress, user1.address)).to.be.true;
    });
  });

  describe("TARPS Token Integration", function () {
    it("Should send TARPS fee to platform when TARPS not set", async function () {
      const tokenAddress = ethers.Wallet.createRandom().address;
      const feeAmount = ethers.parseUnits("1000", 6);

      await usdc.mint(distributor.address, feeAmount);
      await usdc.connect(distributor).approve(await treasury.getAddress(), feeAmount);

      const platformBalanceBefore = await usdc.balanceOf(platformTreasury.address);

      await treasury.connect(distributor).distributeFees(tokenAddress, feeAmount);

      const platformBalanceAfter = await usdc.balanceOf(platformTreasury.address);

      // Platform should receive 20% + 5% (TARPS fee fallback) = 25% = 250 USDC
      const expectedPlatform = ethers.parseUnits("250", 6);
      expect(platformBalanceAfter - platformBalanceBefore).to.equal(expectedPlatform);
    });
  });

  describe("Seed Fund", function () {
    it("Should allow anyone to deposit into seed fund", async function () {
      const amount = ethers.parseUnits("500", 6);
      await usdc.mint(user1.address, amount);
      await usdc.connect(user1).approve(await treasury.getAddress(), amount);

      await expect(treasury.connect(user1).depositSeedFund(amount))
        .to.emit(treasury, "SeedFundDeposited")
        .withArgs(user1.address, amount);

      expect(await treasury.seedFund()).to.equal(amount);
    });

    it("Should allow distributor to withdraw from seed fund", async function () {
      const amount = ethers.parseUnits("500", 6);
      await usdc.mint(user1.address, amount);
      await usdc.connect(user1).approve(await treasury.getAddress(), amount);
      await treasury.connect(user1).depositSeedFund(amount);

      const balBefore = await usdc.balanceOf(user2.address);
      await treasury.connect(distributor).withdrawUSDC(user2.address, amount);
      const balAfter = await usdc.balanceOf(user2.address);

      expect(balAfter - balBefore).to.equal(amount);
      expect(await treasury.seedFund()).to.equal(0);
    });

    it("Should revert withdrawUSDC when seed fund is insufficient", async function () {
      await expect(
        treasury.connect(distributor).withdrawUSDC(user1.address, ethers.parseUnits("100", 6))
      ).to.be.revertedWith("Insufficient seed fund");
    });
  });
});
