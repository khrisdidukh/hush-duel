import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-verify";
import "@typechain/hardhat";
import "hardhat-deploy";
import "hardhat-gas-reporter";
import type { HardhatUserConfig } from "hardhat/config";
import { vars } from "hardhat/config";
import "solidity-coverage";
import * as fs from "fs";
import * as path from "path";

import "./tasks/accounts";
import "./tasks/HushDuel";

// Run 'npx hardhat vars setup' to see the list of variables that need to be set

const MNEMONIC: string = vars.get("MNEMONIC", "test test test test test test test test test test test junk");
// Sepolia: a private key in the gitignored keys/deployer.json (or PRIVATE_KEY env) takes
// precedence over the mnemonic. Never commit keys.
function sepoliaAccounts() {
  if (process.env.PRIVATE_KEY) return [process.env.PRIVATE_KEY];
  const keyFile = path.join(__dirname, "keys", "deployer.json");
  if (fs.existsSync(keyFile)) {
    const accounts = [JSON.parse(fs.readFileSync(keyFile, "utf8")).privateKey as string];
    const player2 = path.join(__dirname, "keys", "player2.json");
    if (fs.existsSync(player2)) accounts.push(JSON.parse(fs.readFileSync(player2, "utf8")).privateKey as string);
    return accounts;
  }
  return { mnemonic: MNEMONIC, path: "m/44'/60'/0'/0/", count: 10 };
}
const SEPOLIA_RPC_URL: string =
  process.env.SEPOLIA_RPC_URL ?? vars.get("SEPOLIA_RPC_URL", "https://ethereum-sepolia-rpc.publicnode.com");

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  namedAccounts: {
    deployer: 0,
  },
  etherscan: {
    apiKey: {
      sepolia: vars.get("ETHERSCAN_API_KEY", ""),
    },
  },
  gasReporter: {
    currency: "USD",
    enabled: process.env.REPORT_GAS ? true : false,
    excludeContracts: [],
  },
  networks: {
    hardhat: {
      accounts: {
        mnemonic: MNEMONIC,
      },
      chainId: 31337,
    },
    anvil: {
      accounts: {
        mnemonic: MNEMONIC,
        path: "m/44'/60'/0'/0/",
        count: 10,
      },
      chainId: 31337,
      url: "http://localhost:8545",
    },
    // `npx hardhat node` (FHEVM mock engine) for the local browser rehearsal. Override the port with LOCAL_NODE_URL.
    localhost: {
      chainId: 31337,
      url: process.env.LOCAL_NODE_URL || "http://127.0.0.1:8545",
    },
    sepolia: {
      accounts: sepoliaAccounts(),
      chainId: 11155111,
      url: SEPOLIA_RPC_URL,
      timeout: 600_000,
      // Sepolia tips are a few wei right now; 0.02 gwei is plenty. Override with SEPOLIA_GAS_PRICE (wei).
      gasPrice: Number(process.env.SEPOLIA_GAS_PRICE ?? 20_000_000),
    },
  },
  paths: {
    artifacts: "./artifacts",
    cache: "./cache",
    sources: "./contracts",
    tests: "./test",
  },
  solidity: {
    version: "0.8.27",
    settings: {
      metadata: {
        // Not including the metadata hash
        // https://github.com/paulrberg/hardhat-template/issues/31
        bytecodeHash: "none",
      },
      // Disable the optimizer when debugging
      // https://hardhat.org/hardhat-network/#solidity-optimizer-support
      optimizer: {
        enabled: true,
        runs: 800,
      },
      evmVersion: "cancun",
    },
  },
  typechain: {
    outDir: "types",
    target: "ethers-v6",
  },
};

export default config;
