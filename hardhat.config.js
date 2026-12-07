require("@nomicfoundation/hardhat-toolbox");

// Compiler settings are REQUIRED as-is: viaIR (ForgeCoin/StakingVault stack depth) + cancun (OZ v5 mcopy).
// Networks are env-gated: export DEPLOYER_KEY, BASE_SEPOLIA_RPC / BASE_RPC, BASESCAN_API_KEY.
const accounts = process.env.DEPLOYER_KEY ? [process.env.DEPLOYER_KEY] : [];

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
      viaIR: true,
    },
  },
  networks: {
    baseSepolia: { url: process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org", chainId: 84532, accounts },
    base: { url: process.env.BASE_RPC || "https://mainnet.base.org", chainId: 8453, accounts },
  },
  etherscan: { apiKey: process.env.BASESCAN_API_KEY || "" },
  // `npm run gas` (scripts/gas-report.js) sets REPORT_GAS=true and writes gas-report.txt.
  // No price feed: gas units only (no CoinMarketCap key / network call).
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    outputFile: process.env.REPORT_GAS === "true" ? "gas-report.txt" : undefined,
    noColors: true,
    excludeContracts: [
      "CupidCoinRevertTarget", "Counter", "MockDream", "BadDreamToken", "GuardCollateralMockERC20",
      "GuardFalseReturnERC20", "GuardMockAggregatorV3", "RouterMockERC20", "StakingVaultFalseReturnERC20",
      "StakingVaultMockERC20", "StakingVaultNoReturnERC20", "StakingVaultReentrantERC20",
      "TokenEconomyRouterFalseReturnERC20",
    ],
  },
  mocha: { timeout: 200000 },
};
