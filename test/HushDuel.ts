import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { ethers, fhevm, network } from "hardhat";

import { HushDuel, HushDuel__factory } from "../types";
import { deduce, replay } from "../frontend/src/rules";

const Status = { None: 0, Open: 1, Active: 2, Revealing: 3, Finished: 4, Forfeited: 5, Cancelled: 6 };

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  eve: HardhatEthersSigner;
};

describe("HushDuel (FHEVM mock)", function () {
  let signers: Signers;
  let hush: HushDuel;
  let addr: string;

  before(async function () {
    const s = await ethers.getSigners();
    signers = { deployer: s[0], alice: s[1], bob: s[2], eve: s[3] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn("This suite runs on the FHEVM mock only (see HushDuelSepolia.ts)");
      this.skip();
    }
    const factory = (await ethers.getContractFactory("HushDuel")) as HushDuel__factory;
    hush = (await factory.deploy()) as HushDuel;
    addr = await hush.getAddress();
  });

  // ------------------------------------------------------------------ helpers

  const dbg = (h: string) => fhevm.debugger.decryptEuint(FhevmType.euint8, h).then(Number);
  const pub = (h: string) => fhevm.publicDecryptEuint(FhevmType.euint8, h).then(Number);
  // The mock coprocessor must be queried sequentially.
  async function seq(handles: string[], f: (h: string) => Promise<number>) {
    const out: number[] = [];
    for (const h of handles) out.push(await f(h));
    return out;
  }

  async function encTier(player: HardhatEthersSigner, tier: number) {
    return fhevm.createEncryptedInput(addr, player.address).add8(tier).encrypt();
  }

  async function play(gameId: bigint, player: HardhatEthersSigner, tier: number) {
    const enc = await encTier(player, tier);
    const tx = await hush.connect(player).playCard(gameId, enc.handles[0], enc.inputProof);
    return tx.wait();
  }

  async function userHand(gameId: bigint, seat: number, player: HardhatEthersSigner) {
    const handles = await hush.getHand(gameId, seat);
    const out: number[] = [];
    for (const h of handles) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, player)));
    return out;
  }

  async function startBot(player: HardhatEthersSigner) {
    const tx = await hush.connect(player).startBotGame();
    const rc = await tx.wait();
    return { gameId: await hush.gameCount(), gasUsed: rc!.gasUsed };
  }

  async function startPvp(invited = ethers.ZeroAddress) {
    await (await hush.connect(signers.alice).createGame(invited)).wait();
    const gameId = await hush.gameCount();
    await (await hush.connect(signers.bob).joinGame(gameId)).wait();
    return gameId;
  }

  async function finalizeGame(gameId: bigint) {
    const scores = await hush.getScores(gameId);
    const res = await fhevm.publicDecrypt([scores[0], scores[1]]);
    const s0 = Number(res.clearValues[scores[0] as `0x${string}`]);
    const s1 = Number(res.clearValues[scores[1] as `0x${string}`]);
    await (await hush.finalize(gameId, s0, s1, res.decryptionProof)).wait();
    return [s0, s1];
  }

  // ------------------------------------------------------------------ dealing

  it("deals balanced hidden hands: tier t holds 2t+1 or 2t+2, readable by the owner only", async function () {
    const { gameId } = await startBot(signers.alice);
    const hand = await userHand(gameId, 0, signers.alice);
    hand.forEach((v, t) => expect([2 * t + 1, 2 * t + 2]).to.include(v));

    const h0 = (await hush.getHand(gameId, 0))[0];
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, h0, addr, signers.eve)).to.be.rejected;

    // the bot hand is not decryptable by the player during the game
    const bot0 = (await hush.getHand(gameId, 1))[0];
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, bot0, addr, signers.alice)).to.be.rejected;
  });

  it("deals with on-chain randomness: hands vary across games", async function () {
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const { gameId } = await startBot(signers.alice);
      const hand = await seq(await hush.getHand(gameId, 0), dbg);
      seen.add(hand.join(","));
    }
    expect(seen.size).to.be.greaterThan(1);
  });

  it("builds a secret bot plan that plays every bot card exactly once", async function () {
    const orders = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const { gameId } = await startBot(signers.alice);
      const botHand = await seq(await hush.getHand(gameId, 1), dbg);
      const plan = await seq(await hush.getPlayed(gameId, 1), dbg);
      expect([...plan].sort((a, b) => a - b)).to.deep.eq([...botHand].sort((a, b) => a - b));
      orders.add(plan.map((v) => Math.floor((v - 1) / 2)).join(""));
    }
    expect(orders.size).to.be.greaterThan(1);
  });

  // ------------------------------------------------------------------ solo game end-to-end

  it("plays a full solo duel, matches the reference rules, and verifies the result on-chain", async function () {
    const { gameId, gasUsed } = await startBot(signers.alice);
    console.log(`      startBotGame gas: ${gasUsed}`);
    const myHand = await userHand(gameId, 0, signers.alice);
    const order = [2, 0, 4, 1, 3];
    const outcomesSeen: number[] = [];

    for (let r = 0; r < 5; r++) {
      const rc = await play(gameId, signers.alice, order[r]);
      if (r === 0) console.log(`      playCard (vs bot, resolves round) gas: ${rc!.gasUsed}`);
      const o = (await hush.getOutcomes(gameId))[r];
      outcomesSeen.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, o, addr, signers.alice)));
    }

    const g = await hush.getGame(gameId);
    expect(g.status).to.eq(Status.Revealing);
    expect(g.round).to.eq(5);

    // reference replay from the public reveal
    const botHand = await seq(await hush.getHand(gameId, 1), pub);
    const played0 = await seq(await hush.getPlayed(gameId, 0), pub);
    const played1 = await seq(await hush.getPlayed(gameId, 1), pub);
    expect(played0).to.deep.eq(order.map((t) => myHand[t]));
    expect([...played1].sort((a, b) => a - b)).to.deep.eq([...botHand].sort((a, b) => a - b));
    const ref = replay(played0, played1);
    expect(outcomesSeen).to.deep.eq(ref.outcomes);

    const [s0, s1] = await finalizeGame(gameId);
    expect([s0, s1]).to.deep.eq(ref.scores);
    const after = await hush.getGame(gameId);
    expect(after.status).to.eq(Status.Finished);
    expect(after.finalScore.map(Number)).to.deep.eq(ref.scores);
    const expectedWinner = s0 > s1 ? 0 : s1 > s0 ? 1 : 2;
    expect(after.winner).to.eq(expectedWinner);

    const st = await hush.stats(signers.alice.address);
    expect(Number(st.botWins) + Number(st.botLosses) + Number(st.botDraws)).to.eq(1);
  });

  it("the deduction engine stays consistent with the real (hidden) bot hand", async function () {
    const { gameId } = await startBot(signers.alice);
    const myHand = await userHand(gameId, 0, signers.alice);
    const botHand = await seq(await hush.getHand(gameId, 1), dbg);
    const myPlays: number[] = [];
    const outs: ("win" | "loss" | "tie")[] = [];
    for (let r = 0; r < 4; r++) {
      await play(gameId, signers.alice, r);
      myPlays.push(myHand[r]);
      const o = Number(
        await fhevm.userDecryptEuint(FhevmType.euint8, (await hush.getOutcomes(gameId))[r], addr, signers.alice),
      );
      outs.push(o === 1 ? "win" : o === 2 ? "loss" : "tie");
      const d = deduce({ myPlays, outcomesForMe: outs });
      expect(d.worlds).to.be.greaterThan(0);
      // a tier we are *certain* about must match the truth
      d.tiers.forEach((b, t) => {
        if (b.known !== null) expect(b.known).to.eq(botHand[t]);
      });
    }
  });

  it("rejects finalize with forged scores", async function () {
    const { gameId } = await startBot(signers.alice);
    for (let t = 0; t < 5; t++) await play(gameId, signers.alice, t);
    const scores = await hush.getScores(gameId);
    const res = await fhevm.publicDecrypt([scores[0], scores[1]]);
    const s0 = Number(res.clearValues[scores[0] as `0x${string}`]);
    const s1 = Number(res.clearValues[scores[1] as `0x${string}`]);
    await expect(hush.finalize(gameId, s0 + 1, s1, res.decryptionProof)).to.be.reverted;
    await expect(hush.finalize(gameId, s0, s1, res.decryptionProof)).to.emit(hush, "GameFinished");
    await expect(hush.finalize(gameId, s0, s1, res.decryptionProof)).to.be.revertedWithCustomError(hush, "WrongStatus");
  });

  // ------------------------------------------------------------------ encrypted move validation

  it("a replayed card or an invalid tier silently counts as 0", async function () {
    const { gameId } = await startBot(signers.alice);
    const myHand = await userHand(gameId, 0, signers.alice);
    await play(gameId, signers.alice, 3);
    await play(gameId, signers.alice, 3); // replay
    await play(gameId, signers.alice, 7); // out of range
    await play(gameId, signers.alice, 255); // out of range
    await play(gameId, signers.alice, 4);
    const played = await seq(await hush.getPlayed(gameId, 0), dbg);
    expect(played).to.deep.eq([myHand[3], 0, 0, 0, myHand[4]]);
  });

  // ------------------------------------------------------------------ PvP

  it("PvP: open invite, simultaneous hidden moves, outcomes visible to the two players only", async function () {
    const gameId = await startPvp();
    const g = await hush.getGame(gameId);
    expect(g.status).to.eq(Status.Active);
    expect(g.players[1]).to.eq(signers.bob.address);

    const aHand = await userHand(gameId, 0, signers.alice);
    const bHand = await userHand(gameId, 1, signers.bob);
    await expect(userHand(gameId, 1, signers.alice)).to.be.rejected;

    await play(gameId, signers.alice, 4);
    await expect(play(gameId, signers.alice, 3)).to.be.revertedWithCustomError(hush, "AlreadyMoved");
    expect((await hush.getGame(gameId)).round).to.eq(0);
    await play(gameId, signers.bob, 4);
    expect((await hush.getGame(gameId)).round).to.eq(1);

    const o = (await hush.getOutcomes(gameId))[0];
    const oa = await fhevm.userDecryptEuint(FhevmType.euint8, o, addr, signers.alice);
    const ob = await fhevm.userDecryptEuint(FhevmType.euint8, o, addr, signers.bob);
    expect(oa).to.eq(ob);
    const expected = aHand[4] > bHand[4] ? 1 : bHand[4] > aHand[4] ? 2 : 0;
    expect(Number(oa)).to.eq(expected);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, o, addr, signers.eve)).to.be.rejected;

    // the opponent's played card stays hidden from me
    const bobPlayed = (await hush.getPlayed(gameId, 1))[0];
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, bobPlayed, addr, signers.alice)).to.be.rejected;
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint8, bobPlayed, addr, signers.bob))).to.eq(bHand[4]);
  });

  it("PvP: full duel and verified finish updates both players' stats", async function () {
    const gameId = await startPvp();
    const aOrder = [0, 1, 2, 3, 4];
    const bOrder = [4, 3, 2, 1, 0];
    for (let r = 0; r < 5; r++) {
      await play(gameId, signers.bob, bOrder[r]); // order of arrival does not matter
      await play(gameId, signers.alice, aOrder[r]);
    }
    const [s0, s1] = await finalizeGame(gameId);
    const aHand = await seq(await hush.getHand(gameId, 0), dbg);
    const bHand = await seq(await hush.getHand(gameId, 1), dbg);
    const ref = replay(
      aOrder.map((t) => aHand[t]),
      bOrder.map((t) => bHand[t]),
    );
    expect([s0, s1]).to.deep.eq(ref.scores);
    const sa = await hush.stats(signers.alice.address);
    const sb = await hush.stats(signers.bob.address);
    if (s0 > s1) {
      expect(sa.wins).to.eq(1);
      expect(sb.losses).to.eq(1);
    } else if (s1 > s0) {
      expect(sb.wins).to.eq(1);
      expect(sa.losses).to.eq(1);
    } else {
      expect(sa.draws).to.eq(1);
      expect(sb.draws).to.eq(1);
    }
  });

  it("PvP: access rules for invites, outsiders and cancellation", async function () {
    await expect(hush.connect(signers.alice).createGame(signers.alice.address)).to.be.revertedWithCustomError(
      hush,
      "CannotPlaySelf",
    );
    await (await hush.connect(signers.alice).createGame(signers.bob.address)).wait();
    const id = await hush.gameCount();
    await expect(hush.connect(signers.alice).joinGame(id)).to.be.revertedWithCustomError(hush, "CannotPlaySelf");
    await expect(hush.connect(signers.eve).joinGame(id)).to.be.revertedWithCustomError(hush, "NotInvited");
    await expect(hush.connect(signers.bob).cancelGame(id)).to.be.revertedWithCustomError(hush, "NotCreator");
    await (await hush.connect(signers.alice).cancelGame(id)).wait();
    expect((await hush.getGame(id)).status).to.eq(Status.Cancelled);
    await expect(hush.connect(signers.bob).joinGame(id)).to.be.revertedWithCustomError(hush, "WrongStatus");

    const g2 = await startPvp();
    const enc = await encTier(signers.eve, 0);
    await expect(hush.connect(signers.eve).playCard(g2, enc.handles[0], enc.inputProof)).to.be.revertedWithCustomError(
      hush,
      "NotAPlayer",
    );
  });

  it("PvP: a stalling opponent can be timed out", async function () {
    const gameId = await startPvp();
    await play(gameId, signers.alice, 0);
    await expect(hush.connect(signers.bob).claimTimeout(gameId)).to.be.revertedWithCustomError(hush, "NothingToClaim");
    await expect(hush.connect(signers.alice).claimTimeout(gameId)).to.be.revertedWithCustomError(
      hush,
      "TimeoutNotReached",
    );
    await network.provider.send("evm_increaseTime", [31 * 60]);
    await network.provider.send("evm_mine");
    await expect(hush.connect(signers.alice).claimTimeout(gameId)).to.emit(hush, "GameForfeited").withArgs(gameId, 0);
    expect((await hush.stats(signers.alice.address)).wins).to.eq(1);
    expect((await hush.stats(signers.bob.address)).losses).to.eq(1);
  });

  // ------------------------------------------------------------------ peek

  it("peek: grants only the peeker one opponent card, picked by an encrypted tier", async function () {
    const gameId = await startPvp();
    const bHand = await seq(await hush.getHand(gameId, 1), dbg);
    const enc = await encTier(signers.alice, 3);
    await expect(hush.connect(signers.alice).peek(gameId, enc.handles[0], enc.inputProof)).to.emit(hush, "Peeked");
    const h = await hush.getPeek(gameId, 0);
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, signers.alice))).to.eq(bHand[3]);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, h, addr, signers.bob)).to.be.rejected;
    const enc2 = await encTier(signers.alice, 1);
    await expect(
      hush.connect(signers.alice).peek(gameId, enc2.handles[0], enc2.inputProof),
    ).to.be.revertedWithCustomError(hush, "PeekAlreadyUsed");
  });

  it("peek works against the bot too", async function () {
    const { gameId } = await startBot(signers.alice);
    const botHand = await seq(await hush.getHand(gameId, 1), dbg);
    const enc = await encTier(signers.alice, 4);
    await (await hush.connect(signers.alice).peek(gameId, enc.handles[0], enc.inputProof)).wait();
    const h = await hush.getPeek(gameId, 0);
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, signers.alice))).to.eq(botHand[4]);
  });

  it("after the duel every card is publicly decryptable for verification", async function () {
    const { gameId } = await startBot(signers.alice);
    for (let t = 0; t < 5; t++) await play(gameId, signers.alice, t);
    const handles = [
      ...(await hush.getHand(gameId, 0)),
      ...(await hush.getHand(gameId, 1)),
      ...(await hush.getPlayed(gameId, 1)),
    ];
    const res = await fhevm.publicDecrypt(handles);
    expect(Object.keys(res.clearValues).length).to.be.greaterThan(0);
    // outcomes stay private to the players even after the end
    const o = (await hush.getOutcomes(gameId))[0];
    await expect(fhevm.publicDecrypt([o])).to.be.rejected;
  });

  it("reports gas for each entry point", async function () {
    await (await hush.connect(signers.alice).createGame(ethers.ZeroAddress))
      .wait()
      .then((r) => console.log(`      createGame gas: ${r!.gasUsed}`));
    const id = await hush.gameCount();
    await (await hush.connect(signers.bob).joinGame(id))
      .wait()
      .then((r) => console.log(`      joinGame gas: ${r!.gasUsed}`));
    console.log(`      playCard (first mover) gas: ${(await play(id, signers.alice, 0))!.gasUsed}`);
    console.log(`      playCard (second mover, resolves) gas: ${(await play(id, signers.bob, 0))!.gasUsed}`);
    const enc = await encTier(signers.alice, 2);
    const rc = await (await hush.connect(signers.alice).peek(id, enc.handles[0], enc.inputProof)).wait();
    console.log(`      peek gas: ${rc!.gasUsed}`);
  });
});
