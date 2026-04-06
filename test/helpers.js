const { ethers } = require("hardhat");

/**
 * Deploy a UUPS upgradeable contract through an ERC1967 proxy.
 * @param {string} contractName - Hardhat artifact name
 * @param {any[]} initArgs - Arguments for the initialize() function
 * @returns contract instance attached to the proxy address
 */
async function deployProxy(contractName, initArgs = []) {
    const Impl = await ethers.getContractFactory(contractName);
    const impl = await Impl.deploy();
    await impl.waitForDeployment();

    const ERC1967Proxy = await ethers.getContractFactory(
        "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy"
    );
    const initData = impl.interface.encodeFunctionData("initialize", initArgs);
    const proxy = await ERC1967Proxy.deploy(await impl.getAddress(), initData);
    await proxy.waitForDeployment();

    return Impl.attach(await proxy.getAddress());
}

module.exports = { deployProxy };
