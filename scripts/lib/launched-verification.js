const fs = require("fs");
const path = require("path");

const TOKEN_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function uniswapV2Pair() view returns (address)",
];

const REGISTRY_ABI = [
  "function getTokenInfo(address) view returns ((address tokenAddress,address perpEngine,string name,string symbol,uint256 launchTimestamp,uint256 tvl,bool isActive,bool taxConverged,uint256 seedAmount))",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStatePath(networkName) {
  return path.join(__dirname, "..", "..", "deployments", `state-${networkName}.json`);
}

function loadState(networkName) {
  const statePath = getStatePath(networkName);
  if (!fs.existsSync(statePath)) {
    throw new Error(`No deployment state found at ${statePath}`);
  }
  return {
    path: statePath,
    state: JSON.parse(fs.readFileSync(statePath, "utf8")),
  };
}

function saveState(statePath, state) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function toSerializable(value) {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(toSerializable);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, innerValue]) => [key, toSerializable(innerValue)])
    );
  }
  return value;
}

function findMatchingTestTokenEntry(state, tokenAddress, launchKey) {
  const entries = Object.entries(state.testTokens || {});
  for (const [key, value] of entries) {
    if (!value) continue;
    if (launchKey && key === launchKey) return key;
    if (value.token && value.token.toLowerCase() === tokenAddress.toLowerCase()) return key;
  }
  return launchKey || null;
}

function normalizeBuildInfoVersions() {
  const buildInfoDir = path.join(__dirname, "..", "..", "artifacts", "build-info");
  if (!fs.existsSync(buildInfoDir)) {
    return;
  }

  for (const fileName of fs.readdirSync(buildInfoDir)) {
    if (!fileName.endsWith(".json")) continue;

    const fullPath = path.join(buildInfoDir, fileName);
    const buildInfo = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    if (typeof buildInfo.solcLongVersion !== "string") continue;

    const normalized = buildInfo.solcLongVersion.replace(".Emscripten.clang", "");
    if (normalized !== buildInfo.solcLongVersion) {
      buildInfo.solcLongVersion = normalized;
      fs.writeFileSync(fullPath, JSON.stringify(buildInfo, null, 2));
    }
  }
}

async function deriveVerificationData(hre, options) {
  const {
    tokenAddress,
    perpEngineAddress,
    launchKey,
  } = options;

  if (!tokenAddress) {
    throw new Error("tokenAddress is required");
  }

  const networkName = hre.network.name;
  const { ethers } = hre;
  const { state } = loadState(networkName);
  const tokenKey = tokenAddress.toLowerCase();
  const stored = state.launchedTokens?.[tokenKey]?.verification;
  if (stored?.token?.constructorArguments && stored?.perpEngine?.constructorArguments) {
    return {
      tokenAddress,
      perpEngineAddress: stored.perpEngine.address,
      pairAddress: state.launchedTokens[tokenKey].pair,
      name: state.launchedTokens[tokenKey].name,
      symbol: state.launchedTokens[tokenKey].symbol,
      tokenVerification: stored.token,
      perpVerification: stored.perpEngine,
      launchKey: findMatchingTestTokenEntry(state, tokenAddress, launchKey),
    };
  }

  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, ethers.provider);
  const registryAddress = state.steps.deployRegistry.address;
  const factoryAddress = state.steps.deployTokenFactory.address;
  const registry = new ethers.Contract(registryAddress, REGISTRY_ABI, ethers.provider);
  const factory = await ethers.getContractAt("TarpsTokenFactory", factoryAddress);

  const [name, symbol, totalSupply, pairAddress, tokenInfo, treasury, usdc, swapRouter, priceOracle] = await Promise.all([
    token.name(),
    token.symbol(),
    token.totalSupply(),
    token.uniswapV2Pair(),
    registry.getTokenInfo(tokenAddress),
    factory.treasury(),
    factory.usdc(),
    factory.uniswapV2Router(),
    factory.priceOracle(),
  ]);

  const resolvedPerpEngine = perpEngineAddress || tokenInfo.perpEngine;
  if (!resolvedPerpEngine || resolvedPerpEngine === ethers.ZeroAddress) {
    throw new Error(`Could not resolve perp engine for token ${tokenAddress}`);
  }

  return {
    tokenAddress,
    perpEngineAddress: resolvedPerpEngine,
    pairAddress,
    name,
    symbol,
    tokenVerification: {
      address: tokenAddress,
      contract: "contracts/TarpsToken.sol:TarpsToken",
      constructorArguments: [
        name,
        symbol,
        totalSupply,
        treasury,
        ethers.ZeroAddress,
        usdc,
        swapRouter,
      ],
    },
    perpVerification: {
      address: resolvedPerpEngine,
      contract: "contracts/TarpsPerpEngine.sol:TarpsPerpEngine",
      constructorArguments: [
        tokenAddress,
        usdc,
        treasury,
        priceOracle,
        pairAddress,
        swapRouter,
      ],
    },
    launchKey: findMatchingTestTokenEntry(state, tokenAddress, launchKey),
  };
}

async function persistLaunchVerificationData(hre, options) {
  const networkName = hre.network.name;
  const { path: statePath, state } = loadState(networkName);
  const data = await deriveVerificationData(hre, options);
  const tokenKey = data.tokenAddress.toLowerCase();

  state.launchedTokens = state.launchedTokens || {};
  state.launchedTokens[tokenKey] = {
    token: data.tokenAddress,
    perpEngine: data.perpEngineAddress,
    pair: data.pairAddress,
    name: data.name,
    symbol: data.symbol,
    verification: toSerializable({
      token: data.tokenVerification,
      perpEngine: data.perpVerification,
      recordedAt: new Date().toISOString(),
    }),
  };

  const entryKey = data.launchKey;
  if (entryKey) {
    state.testTokens = state.testTokens || {};
    state.testTokens[entryKey] = {
      ...(state.testTokens[entryKey] || {}),
      token: data.tokenAddress,
      perpEngine: data.perpEngineAddress,
      pair: data.pairAddress,
      name: data.name,
      symbol: data.symbol,
      verification: state.launchedTokens[tokenKey].verification,
    };
  }

  saveState(statePath, state);
  return data;
}

async function verifyOne(hre, verification, retries, retryDelayMs) {
  let lastError;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await hre.run("verify:verify", {
        address: verification.address,
        contract: verification.contract,
        constructorArguments: verification.constructorArguments,
        noCompile: true,
      });
      return "verified";
    } catch (error) {
      const message = error.message || String(error);
      if (message.toLowerCase().includes("already verified")) {
        return "already verified";
      }

      lastError = error;
      if (attempt < retries) {
        console.log(`  verify retry ${attempt}/${retries - 1} for ${verification.address}: ${message}`);
        await sleep(retryDelayMs);
      }
    }
  }

  throw lastError;
}

async function verifyLaunchedContracts(hre, options = {}) {
  const retries = options.retries ?? 8;
  const retryDelayMs = options.retryDelayMs ?? 15000;
  const data = await persistLaunchVerificationData(hre, options);
  normalizeBuildInfoVersions();

  console.log(`\nVerifying launched token contracts for ${data.name} (${data.symbol})...`);

  console.log(`  TarpsToken      ${data.tokenAddress}`);
  const tokenStatus = await verifyOne(hre, data.tokenVerification, retries, retryDelayMs);
  console.log(`  status:         ${tokenStatus}`);

  console.log(`  TarpsPerpEngine ${data.perpEngineAddress}`);
  const perpStatus = await verifyOne(hre, data.perpVerification, retries, retryDelayMs);
  console.log(`  status:         ${perpStatus}`);

  return {
    ...data,
    tokenStatus,
    perpStatus,
  };
}

module.exports = {
  deriveVerificationData,
  persistLaunchVerificationData,
  verifyLaunchedContracts,
};
