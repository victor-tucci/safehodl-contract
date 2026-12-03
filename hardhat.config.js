require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  // defaultNetwork: "localhost",
  defaultNetwork: "tbnb",
  networks: {
    hardhat: {
      // Pinned to cancun so tests exercise the Solidity P-256 fallback by default
      // (newer Hardhat defaults to osaka, which ships the EIP-7951 P-256 precompile).
      // Set RIP7212=1 to enable the P-256 precompile at 0x100, as on chains that support it.
      hardfork: "cancun",
      enableRip7212: process.env.RIP7212 === "1",
    },
    tbnb: {
      url: process.env.RPC_URL,
      accounts: [process.env.PRIVATE_KEY],
    },
  },
  solidity: {
    version: "0.8.21",
    settings: {
      optimizer: {
        enabled: true,
        runs: 1000,
      },
    },
  },
  etherscan: {
    apiKey:process.env.API_KEY
  },
};
