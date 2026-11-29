import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { deployments, ethers, fhevm } from "hardhat";

import { HushDuel } from "../types";
import { replay } from "../shared/rules";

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

    // Public RPCs are load-balanced and a read right after a receipt can hit a node one block behind,
    // so take ids from events and poll until a value written by the last tx is visible.
    const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
      for (let i = 0; i < 60; i++) {
        const v = await read();
        if (ok(v)) return v;
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error("RPC did not catch up");
    };
    const set = (h: string) => h !== ethers.ZeroHash;
    // The relayer SDK checks the ACL through the same RPC, so a fresh grant can look missing for a block.
    const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let i = 0; ; i++) {
        try {
          return await fn();
        } catch (e) {
          if (i >= 10 || !/not authorized|not allowed|not initialized/i.test(String(e))) throw e;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    };
    const userDec = (h: string) => retry(() => fhevm.userDecryptEuint(FhevmType.euint8, h, addr, player));

    let tx = await hush.connect(player).startBotGame();
    let rc = await tx.wait();
    const created = rc!.logs.map((l) => hush.interface.parseLog(l)).find((p) => p?.name === "GameCreated");
    const gameId = created!.args.gameId as bigint;
    step(`startBotGame #${gameId} tx=${rc!.hash} gas=${rc!.gasUsed}`);

    const handHandles = await until(
      () => hush.getHand(gameId, 0),
      (hs) => hs.every(set),
    );
    const hand: number[] = [];
    for (const h of handHandles) hand.push(Number(await userDec(h)));
    step(`my hand (user-decrypted): ${hand.join(" ")}`);
    hand.forEach((v, t) => expect([2 * t + 1, 2 * t + 2]).to.include(v));

    // Peek once at the bot's top-tier card. The tier index is encrypted, so nobody learns which card was seen.
    const peekTier = 4;
    const pe = await fhevm.createEncryptedInput(addr, player.address).add8(peekTier).encrypt();
    tx = await hush.connect(player).peek(gameId, pe.handles[0], pe.inputProof);
    rc = await tx.wait();
    const peeked = Number(await userDec(await until(() => hush.getPeek(gameId, 0), set)));
    step(`peek at bot tier ${peekTier} -> ${peeked} tx=${rc!.hash} gas=${rc!.gasUsed}`);
    expect([2 * peekTier + 1, 2 * peekTier + 2]).to.include(peeked);

    const order = [0, 1, 2, 3, 4];
    for (let r = 0; r < 5; r++) {
      const enc = await fhevm.createEncryptedInput(addr, player.address).add8(order[r]).encrypt();
      tx = await hush.connect(player).playCard(gameId, enc.handles[0], enc.inputProof);
      rc = await tx.wait();
      const o = (
        await until(
          () => hush.getOutcomes(gameId),
          (os) => set(os[r]),
        )
      )[r];
      const out = Number(await userDec(o));
      step(`round ${r + 1}: played tier ${order[r]} -> outcome ${out} tx=${rc!.hash} gas=${rc!.gasUsed}`);
    }

    await until(
      () => hush.getGame(gameId),
      (g) => Number(g.status) === 3,
    );
    const scores = await hush.getScores(gameId);
    const res = await retry(() => fhevm.publicDecrypt([scores[0], scores[1]]));
    const s0 = Number(res.clearValues[scores[0] as `0x${string}`]);
    const s1 = Number(res.clearValues[scores[1] as `0x${string}`]);
    tx = await hush.finalize(gameId, s0, s1, res.decryptionProof);
    rc = await tx.wait();
    step(`finalize ${s0}-${s1} tx=${rc!.hash}`);

    const bot: number[] = [];
    for (const h of await hush.getPlayed(gameId, 1))
      bot.push(Number(await retry(() => fhevm.publicDecryptEuint(FhevmType.euint8, h))));
    const ref = replay(
      order.map((t) => hand[t]),
      bot,
    );
    step(`bot cards revealed: ${bot.join(" ")}; reference replay ${ref.scores.join("-")}`);
    expect([s0, s1]).to.deep.eq(ref.scores);
    // The peeked value is exactly the bot's card of that tier.
    expect(bot.filter((v) => v === 2 * peekTier + 1 || v === 2 * peekTier + 2)).to.deep.eq([peeked]);
    expect(
      (
        await until(
          () => hush.getGame(gameId),
          (g) => Number(g.status) === 4,
        )
      ).status,
    ).to.eq(4);
  });
});
