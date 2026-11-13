import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { deployments, ethers, fhevm } from "hardhat";

import { HushDuel } from "../types";
import { replay } from "../frontend/src/rules";

/**
 * End-to-end check against the real Zama Protocol on Sepolia:
 * on-chain encrypted randomness, encrypted inputs through the relayer, user decryption
 * through the KMS, public decryption + on-chain proof verification.
 *
 *   npx hardhat deploy --network sepolia
 *   npx hardhat test --network sepolia test/HushDuelSepolia.ts
 */
describe("HushDuel on Sepolia", function () {
  this.timeout(30 * 60 * 1000);

  let hush: HushDuel;
  let addr: string;

  before(async function () {
    if (fhevm.isMock) {
      console.warn("This suite runs on Sepolia only");
      this.skip();
    }
    const d = await deployments.get("HushDuel");
    addr = d.address;
    hush = (await ethers.getContractAt("HushDuel", addr)) as unknown as HushDuel;
  });

  it("plays a full solo duel and verifies the result with the KMS proof", async function () {
    const [player] = await ethers.getSigners();
    const step = (m: string) => console.log(`      [${new Date().toISOString().slice(11, 19)}] ${m}`);

    let tx = await hush.connect(player).startBotGame();
    let rc = await tx.wait();
    const gameId = await hush.gameCount();
    step(`startBotGame #${gameId} tx=${rc!.hash} gas=${rc!.gasUsed}`);

    const handHandles = await hush.getHand(gameId, 0);
    const hand: number[] = [];
    for (const h of handHandles) hand.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, player)));
    step(`my hand (user-decrypted): ${hand.join(" ")}`);
    hand.forEach((v, t) => expect([2 * t + 1, 2 * t + 2]).to.include(v));

    const order = [0, 1, 2, 3, 4];
    for (let r = 0; r < 5; r++) {
      const enc = await fhevm.createEncryptedInput(addr, player.address).add8(order[r]).encrypt();
      tx = await hush.connect(player).playCard(gameId, enc.handles[0], enc.inputProof);
      rc = await tx.wait();
      const o = (await hush.getOutcomes(gameId))[r];
      const out = Number(await fhevm.userDecryptEuint(FhevmType.euint8, o, addr, player));
      step(`round ${r + 1}: played tier ${order[r]} -> outcome ${out} tx=${rc!.hash} gas=${rc!.gasUsed}`);
    }

    const scores = await hush.getScores(gameId);
    const res = await fhevm.publicDecrypt([scores[0], scores[1]]);
    const s0 = Number(res.clearValues[scores[0] as `0x${string}`]);
    const s1 = Number(res.clearValues[scores[1] as `0x${string}`]);
    tx = await hush.finalize(gameId, s0, s1, res.decryptionProof);
    rc = await tx.wait();
    step(`finalize ${s0}-${s1} tx=${rc!.hash}`);

    const bot: number[] = [];
    for (const h of await hush.getPlayed(gameId, 1))
      bot.push(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, h)));
    const ref = replay(
      order.map((t) => hand[t]),
      bot,
    );
    expect([s0, s1]).to.deep.eq(ref.scores);
    expect((await hush.getGame(gameId)).status).to.eq(4);
  });
});
