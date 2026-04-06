const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployProxy } = require("./helpers");

describe("Uniswap V2 Launch Flow", function () {
  let owner;
  let keeper;
  let buyer;
  let treasury;
  let oracle;
  let betting;
  let factory;
  let registry;
  let usdc;
  let v2Factory;
  let v2Router;

  const FUNNY_TOKEN = {
    name: "Sir Dumps-A-Lot",
    symbol: "DUMP",
    initialSupply: ethers.parseEther("1000000000"),
  };

  beforeEach(async function () {
    [owner, keeper, buyer] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("contracts/test/MockERC20.sol:MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const MockUniswapV2Factory = await ethers.getContractFactory("MockUniswapV2Factory");
    v2Factory = await MockUniswapV2Factory.deploy();
    await v2Factory.waitForDeployment();

    const MockUniswapV2Router = await ethers.getContractFactory("MockUniswapV2Router");
    v2Router = await MockUniswapV2Router.deploy(await v2Factory.getAddress());
    await v2Router.waitForDeployment();

    const TarpsPriceOracle = await ethers.getContractFactory("TarpsPriceOracle");
    oracle = await TarpsPriceOracle.deploy(await usdc.getAddress());
    await oracle.waitForDeployment();

    treasury = await deployProxy("TarpsTreasury", [
      await usdc.getAddress(),
      owner.address,
      ethers.ZeroAddress,
    ]);

    const treasurySeed = ethers.parseUnits("100000", 6);
    await usdc.mint(owner.address, treasurySeed);
    await usdc.connect(owner).approve(await treasury.getAddress(), treasurySeed);
    await treasury.depositSeedFund(treasurySeed);

    await usdc.mint(buyer.address, ethers.parseUnits("1000", 6));

    betting = await deployProxy("TarpsBetting", [
      await usdc.getAddress(),
      await treasury.getAddress(),
      await oracle.getAddress(),
    ]);

    const TarpsLauncher = await ethers.getContractFactory("TarpsLauncher");
    const launcher = await TarpsLauncher.deploy();
    await launcher.waitForDeployment();

    factory = await deployProxy("TarpsTokenFactory", [
      await treasury.getAddress(),
      await oracle.getAddress(),
      await usdc.getAddress(),
      await v2Factory.getAddress(),
      await v2Router.getAddress(),
      owner.address,
      await launcher.getAddress(),
    ]);

    await launcher.setFactory(await factory.getAddress());

    registry = await deployProxy("TarpsRegistry", [
      await treasury.getAddress(),
      await factory.getAddress(),
      await betting.getAddress(),
    ]);

    const ADMIN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ADMIN_ROLE"));
    const REGISTRY_ROLE = ethers.keccak256(ethers.toUtf8Bytes("REGISTRY_ROLE"));
    const KEEPER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("KEEPER_ROLE"));

    await registry.grantRole(KEEPER_ROLE, keeper.address);
    await factory.grantRole(REGISTRY_ROLE, await registry.getAddress());
    await treasury.grantRole(ADMIN_ROLE, await factory.getAddress());
    await treasury.grantDistributorRole(await factory.getAddress());
    await betting.grantRole(ADMIN_ROLE, await factory.getAddress());
  });

  it("launches Sir Dumps-A-Lot and executes buy then sell through Uniswap V2", async function () {
    const launchTx = await registry.connect(keeper).launchTokenWithConfig(FUNNY_TOKEN);
    const launchReceipt = await launchTx.wait();

    const launchedLog = launchReceipt.logs.find((log) => {
      try {
        const parsed = registry.interface.parseLog({ topics: log.topics, data: log.data });
        return parsed.name === "TokenLaunched";
      } catch {
        return false;
      }
    });

    const launchEvent = registry.interface.parseLog({
      topics: launchedLog.topics,
      data: launchedLog.data,
    });

    const tokenAddress = launchEvent.args.token;
    const perpEngineAddress = launchEvent.args.perpEngine;

    const token = await ethers.getContractAt("TarpsToken", tokenAddress);
    const perpEngine = await ethers.getContractAt("TarpsPerpEngine", perpEngineAddress);
    const pairAddress = await token.uniswapV2Pair();
    const pair = await ethers.getContractAt("MockUniswapV2Pair", pairAddress);

    expect(await token.name()).to.equal(FUNNY_TOKEN.name);
    expect(await token.symbol()).to.equal(FUNNY_TOKEN.symbol);
    expect(await betting.isTokenRegistered(tokenAddress)).to.equal(true);
    expect(await betting.tokenPool(tokenAddress)).to.equal(pairAddress);
    expect(await perpEngine.lpTokenAddress()).to.equal(pairAddress);
    expect(await perpEngine.getTotalBacking()).to.be.gt(0);

    const reserves = await pair.getReserves();
    expect(reserves[0]).to.be.gt(0);
    expect(reserves[1]).to.be.gt(0);
    expect(await oracle.getCurrentPrice(pairAddress)).to.be.gt(0);

    const buyAmountUsdc = ethers.parseUnits("100", 6);
    const buyPath = [await usdc.getAddress(), tokenAddress];
    const buyDeadline = (await ethers.provider.getBlock("latest")).timestamp + 300;

    await usdc.connect(buyer).approve(await v2Router.getAddress(), buyAmountUsdc);

    const taxesBeforeBuy = await token.collectedTaxes();
    await v2Router.connect(buyer).swapExactTokensForTokensSupportingFeeOnTransferTokens(
      buyAmountUsdc,
      0,
      buyPath,
      buyer.address,
      buyDeadline
    );

    const buyerTokenBalance = await token.balanceOf(buyer.address);
    expect(buyerTokenBalance).to.be.gt(0);
    expect(await token.buyCount()).to.equal(1);
    expect(await token.collectedTaxes()).to.be.gt(taxesBeforeBuy);
    expect(await treasury.userShares(tokenAddress, buyer.address)).to.equal(buyerTokenBalance);

    const sellAmount = buyerTokenBalance / 2n;
    const sellPath = [tokenAddress, await usdc.getAddress()];
    const sellDeadline = (await ethers.provider.getBlock("latest")).timestamp + 300;

    await token.connect(buyer).approve(await v2Router.getAddress(), sellAmount);

    const buyerUsdcBeforeSell = await usdc.balanceOf(buyer.address);
    const taxesBeforeSell = await token.collectedTaxes();

    await v2Router.connect(buyer).swapExactTokensForTokensSupportingFeeOnTransferTokens(
      sellAmount,
      0,
      sellPath,
      buyer.address,
      sellDeadline
    );

    expect(await usdc.balanceOf(buyer.address)).to.be.gt(buyerUsdcBeforeSell);
    expect(await token.sellCount()).to.equal(1);
    expect(await token.collectedTaxes()).to.be.gt(taxesBeforeSell);
    expect(await treasury.hasSold(tokenAddress, buyer.address)).to.equal(true);
    expect(await treasury.userShares(tokenAddress, buyer.address)).to.equal(0);
  });
});
