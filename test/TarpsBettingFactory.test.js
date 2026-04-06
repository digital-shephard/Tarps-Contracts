const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("TarpsBettingFactory", function () {
  let factory;
  let bettingImpl;
  let usdc;
  let treasury;
  let oracle;
  let owner, admin, user1;

  beforeEach(async function () {
    [owner, admin, user1] = await ethers.getSigners();

    // Deploy mock USDC
    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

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

    // Deploy TarpsBetting implementation
    const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
    bettingImpl = await TarpsBetting.deploy();
    await bettingImpl.waitForDeployment();

    // Deploy factory
    const TarpsBettingFactory = await ethers.getContractFactory("TarpsBettingFactory");
    factory = await TarpsBettingFactory.deploy();
    await factory.waitForDeployment();
  });

  describe("Deployment", function () {
    it("Should set deployer as owner", async function () {
      expect(await factory.owner()).to.equal(owner.address);
    });

    it("Should have correct role constants", async function () {
      expect(await factory.DEFAULT_ADMIN_ROLE()).to.equal(ethers.ZeroHash);
      expect(await factory.ADMIN_ROLE()).to.equal(ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE")));
      expect(await factory.UPGRADER_ROLE()).to.equal(ethers.keccak256(ethers.toUtf8Bytes("UPGRADER_ROLE")));
    });
  });

  describe("Implementation Approval", function () {
    it("Should allow owner to approve implementation", async function () {
      await expect(factory.approveImplementation(await bettingImpl.getAddress()))
        .to.emit(factory, "ImplementationApproved")
        .withArgs(await bettingImpl.getAddress());

      expect(await factory.approvedImplementations(await bettingImpl.getAddress())).to.be.true;
    });

    it("Should not allow non-owner to approve implementation", async function () {
      await expect(
        factory.connect(user1).approveImplementation(await bettingImpl.getAddress())
      ).to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
    });

    it("Should not allow zero address implementation", async function () {
      await expect(
        factory.approveImplementation(ethers.ZeroAddress)
      ).to.be.revertedWith("Invalid implementation");
    });

    it("Should not allow EOA as implementation", async function () {
      await expect(
        factory.approveImplementation(user1.address)
      ).to.be.revertedWith("Implementation not a contract");
    });

    it("Should not allow double approval", async function () {
      await factory.approveImplementation(await bettingImpl.getAddress());
      
      await expect(
        factory.approveImplementation(await bettingImpl.getAddress())
      ).to.be.revertedWith("Already approved");
    });

    it("Should allow owner to revoke implementation", async function () {
      await factory.approveImplementation(await bettingImpl.getAddress());
      
      await expect(factory.revokeImplementation(await bettingImpl.getAddress()))
        .to.emit(factory, "ImplementationRevoked")
        .withArgs(await bettingImpl.getAddress());

      expect(await factory.approvedImplementations(await bettingImpl.getAddress())).to.be.false;
    });

    it("Should not allow non-owner to revoke implementation", async function () {
      await factory.approveImplementation(await bettingImpl.getAddress());
      
      await expect(
        factory.connect(user1).revokeImplementation(await bettingImpl.getAddress())
      ).to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
    });

    it("Should not allow revoking non-approved implementation", async function () {
      await expect(
        factory.revokeImplementation(await bettingImpl.getAddress())
      ).to.be.revertedWith("Not approved");
    });
  });

  describe("Betting Deployment", function () {
    beforeEach(async function () {
      // Approve implementation for deployment tests
      await factory.approveImplementation(await bettingImpl.getAddress());
    });

    it("Should deploy proxy successfully", async function () {
      const tx = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        admin.address
      );

      const receipt = await tx.wait();
      const event = receipt.logs.find(
        log => log.fragment && log.fragment.name === "BettingDeployed"
      );
      
      expect(event).to.not.be.undefined;
      expect(event.args.implementation).to.equal(await bettingImpl.getAddress());
      expect(event.args.admin).to.equal(admin.address);
    });

    it("Should initialize proxy with correct parameters", async function () {
      const tx = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        admin.address
      );

      const receipt = await tx.wait();
      const event = receipt.logs.find(
        log => log.fragment && log.fragment.name === "BettingDeployed"
      );
      const proxyAddress = event.args.proxy;

      // Attach to proxy as TarpsBetting
      const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
      const betting = TarpsBetting.attach(proxyAddress);

      expect(await betting.usdc()).to.equal(await usdc.getAddress());
      expect(await betting.treasury()).to.equal(await treasury.getAddress());
      expect(await betting.oracle()).to.equal(await oracle.getAddress());
    });

    it("Should transfer admin roles to specified admin", async function () {
      const tx = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        admin.address
      );

      const receipt = await tx.wait();
      const event = receipt.logs.find(
        log => log.fragment && log.fragment.name === "BettingDeployed"
      );
      const proxyAddress = event.args.proxy;

      const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
      const betting = TarpsBetting.attach(proxyAddress);

      const DEFAULT_ADMIN_ROLE = await factory.DEFAULT_ADMIN_ROLE();
      const ADMIN_ROLE = await factory.ADMIN_ROLE();
      const UPGRADER_ROLE = await factory.UPGRADER_ROLE();

      // Admin should have all roles
      expect(await betting.hasRole(DEFAULT_ADMIN_ROLE, admin.address)).to.be.true;
      expect(await betting.hasRole(ADMIN_ROLE, admin.address)).to.be.true;
      expect(await betting.hasRole(UPGRADER_ROLE, admin.address)).to.be.true;
    });

    it("Should renounce factory roles after deployment", async function () {
      const tx = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        admin.address
      );

      const receipt = await tx.wait();
      const event = receipt.logs.find(
        log => log.fragment && log.fragment.name === "BettingDeployed"
      );
      const proxyAddress = event.args.proxy;

      const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
      const betting = TarpsBetting.attach(proxyAddress);

      const DEFAULT_ADMIN_ROLE = await factory.DEFAULT_ADMIN_ROLE();
      const ADMIN_ROLE = await factory.ADMIN_ROLE();
      const UPGRADER_ROLE = await factory.UPGRADER_ROLE();

      // Factory should NOT have any roles
      expect(await betting.hasRole(DEFAULT_ADMIN_ROLE, await factory.getAddress())).to.be.false;
      expect(await betting.hasRole(ADMIN_ROLE, await factory.getAddress())).to.be.false;
      expect(await betting.hasRole(UPGRADER_ROLE, await factory.getAddress())).to.be.false;
    });

    it("Should not allow non-owner to deploy", async function () {
      await expect(
        factory.connect(user1).deployBetting(
          await bettingImpl.getAddress(),
          await usdc.getAddress(),
          await treasury.getAddress(),
          await oracle.getAddress(),
          admin.address
        )
      ).to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
    });

    it("Should not allow unapproved implementation", async function () {
      // Deploy another implementation (not approved)
      const TarpsBetting = await ethers.getContractFactory("TarpsBetting");
      const unapprovedImpl = await TarpsBetting.deploy();
      await unapprovedImpl.waitForDeployment();

      await expect(
        factory.deployBetting(
          await unapprovedImpl.getAddress(),
          await usdc.getAddress(),
          await treasury.getAddress(),
          await oracle.getAddress(),
          admin.address
        )
      ).to.be.revertedWith("Implementation not approved");
    });

    it("Should not allow zero address USDC", async function () {
      await expect(
        factory.deployBetting(
          await bettingImpl.getAddress(),
          ethers.ZeroAddress,
          await treasury.getAddress(),
          await oracle.getAddress(),
          admin.address
        )
      ).to.be.revertedWith("Invalid USDC");
    });

    it("Should not allow zero address treasury", async function () {
      await expect(
        factory.deployBetting(
          await bettingImpl.getAddress(),
          await usdc.getAddress(),
          ethers.ZeroAddress,
          await oracle.getAddress(),
          admin.address
        )
      ).to.be.revertedWith("Invalid treasury");
    });

    it("Should not allow zero address oracle", async function () {
      await expect(
        factory.deployBetting(
          await bettingImpl.getAddress(),
          await usdc.getAddress(),
          await treasury.getAddress(),
          ethers.ZeroAddress,
          admin.address
        )
      ).to.be.revertedWith("Invalid oracle");
    });

    it("Should not allow zero address admin", async function () {
      await expect(
        factory.deployBetting(
          await bettingImpl.getAddress(),
          await usdc.getAddress(),
          await treasury.getAddress(),
          await oracle.getAddress(),
          ethers.ZeroAddress
        )
      ).to.be.revertedWith("Invalid admin");
    });

    it("Should allow multiple deployments", async function () {
      // First deployment
      const tx1 = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        admin.address
      );
      const receipt1 = await tx1.wait();
      const event1 = receipt1.logs.find(log => log.fragment && log.fragment.name === "BettingDeployed");
      const proxy1 = event1.args.proxy;

      // Second deployment
      const tx2 = await factory.deployBetting(
        await bettingImpl.getAddress(),
        await usdc.getAddress(),
        await treasury.getAddress(),
        await oracle.getAddress(),
        user1.address  // Different admin
      );
      const receipt2 = await tx2.wait();
      const event2 = receipt2.logs.find(log => log.fragment && log.fragment.name === "BettingDeployed");
      const proxy2 = event2.args.proxy;

      // Proxies should be different
      expect(proxy1).to.not.equal(proxy2);
    });

    it("Should not allow deployment after implementation is revoked", async function () {
      // Revoke the implementation
      await factory.revokeImplementation(await bettingImpl.getAddress());

      await expect(
        factory.deployBetting(
          await bettingImpl.getAddress(),
          await usdc.getAddress(),
          await treasury.getAddress(),
          await oracle.getAddress(),
          admin.address
        )
      ).to.be.revertedWith("Implementation not approved");
    });
  });

  describe("Ownership Transfer", function () {
    it("Should allow owner to transfer ownership", async function () {
      await factory.transferOwnership(user1.address);
      expect(await factory.owner()).to.equal(user1.address);
    });

    it("Should allow new owner to approve implementations", async function () {
      await factory.transferOwnership(user1.address);
      
      await expect(
        factory.connect(user1).approveImplementation(await bettingImpl.getAddress())
      ).to.emit(factory, "ImplementationApproved");
    });

    it("Should prevent old owner from approving after transfer", async function () {
      await factory.transferOwnership(user1.address);
      
      await expect(
        factory.approveImplementation(await bettingImpl.getAddress())
      ).to.be.revertedWithCustomError(factory, "OwnableUnauthorizedAccount");
    });
  });
});

