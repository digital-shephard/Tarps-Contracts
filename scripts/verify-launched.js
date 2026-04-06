const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const { verifyLaunchedContracts } = require("./lib/launched-verification");

function resolveTokenAddress(state) {
  if (process.env.TOKEN_ADDRESS) {
    return process.env.TOKEN_ADDRESS;
  }

  if (process.env.STATE_KEY && state.testTokens?.[process.env.STATE_KEY]?.token) {
    return state.testTokens[process.env.STATE_KEY].token;
  }

  if (state.testTokens?.dump?.token) {
    return state.testTokens.dump.token;
  }

  const launched = Object.values(state.launchedTokens || {});
  if (launched.length > 0) {
    return launched[launched.length - 1].token;
  }

  throw new Error("No token address provided. Set TOKEN_ADDRESS or STATE_KEY.");
}

async function main() {
  const networkName = hre.network.name;
  const statePath = path.join(__dirname, "..", "deployments", `state-${networkName}.json`);
  if (!fs.existsSync(statePath)) {
    throw new Error(`No deployment state for network "${networkName}"`);
  }

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const tokenAddress = resolveTokenAddress(state);
  const launchKey = process.env.STATE_KEY || null;
  const perpEngineAddress = launchKey && state.testTokens?.[launchKey]?.perpEngine
    ? state.testTokens[launchKey].perpEngine
    : undefined;

  console.log(`Network: ${networkName}`);
  console.log(`Token:   ${tokenAddress}`);

  await verifyLaunchedContracts(hre, {
    tokenAddress,
    perpEngineAddress,
    launchKey,
    retries: 10,
    retryDelayMs: 15000,
  });
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
