/* eslint-disable @typescript-eslint/no-require-imports */
// Copies the HushDuel ABI (and the Sepolia deployment, if any) into the web app.
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const art = JSON.parse(fs.readFileSync(path.join(root, "artifacts/contracts/HushDuel.sol/HushDuel.json"), "utf8"));
fs.writeFileSync(path.join(root, "frontend/src/abi.json"), JSON.stringify(art.abi, null, 2) + "\n");
const dep = path.join(root, "deployments/sepolia/HushDuel.json");
if (fs.existsSync(dep)) {
  const d = JSON.parse(fs.readFileSync(dep, "utf8"));
  const out = {
    chainId: 11155111,
    address: d.address,
    deployBlock: d.receipt.blockNumber,
    deployTx: d.transactionHash,
  };
  fs.writeFileSync(path.join(root, "frontend/src/deployment.json"), JSON.stringify(out, null, 2) + "\n");
  console.log("deployment:", out.address);
}
console.log("abi exported");
