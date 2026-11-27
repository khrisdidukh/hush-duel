import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served from https://khrisdidukh.github.io/hush-duel/
// VITE_NETWORK=local builds the rehearsal variant that talks to a local FHEVM mock node (npx hardhat node).
export default defineConfig({
  base: process.env.VITE_BASE ?? "/hush-duel/",
  plugins: [react()],
  resolve: {
    dedupe: ["ethers"],
    // Only the local build reaches @fhevm/mock-utils; it gets the browser relayer SDK instead of the Node build.
    alias: { "@zama-fhe/relayer-sdk/node": fileURLToPath(new URL("./src/relayer-node-shim.ts", import.meta.url)) },
  },
  build: { target: "es2022", chunkSizeWarningLimit: 1200 },
  server: { fs: { allow: [".."] } }, // shared/rules.ts lives next to the contracts
});
