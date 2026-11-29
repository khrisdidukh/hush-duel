import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ZeroAddress } from "ethers";

import {
  Account,
  BOT,
  EXPLORER,
  LOCAL,
  friendlyError,
  publicDecrypt,
  reader,
  readProvider,
  short,
  userDecrypt,
  writer,
  encryptTier,
} from "./chain";
import { log } from "./log";
import { deduce, replay, roundPrize, tierOfValue, TIERS, ROUNDS } from "../../shared/rules";
import { Card, RoundTrack, RoundView, Seal, Steps } from "./ui";

export const STATUS = ["None", "Open", "Active", "Revealing", "Finished", "Forfeited", "Cancelled"] as const;

export interface GameView {
  id: number;
  players: [string, string];
  vsBot: boolean;
  status: (typeof STATUS)[number];
  round: number;
  movedMask: number;
  peekMask: number;
  winner: number;
  finalScore: [number, number];
  createdAt: number;
  lastActionAt: number;
}

export async function loadGame(id: number): Promise<GameView> {
  const g = await reader.getGame(id);
  return {
    id,
    players: [g.players[0], g.players[1]],
    vsBot: g.vsBot,
    status: STATUS[Number(g.status)],
    round: Number(g.round),
    movedMask: Number(g.movedMask),
    peekMask: Number(g.peekMask),
    winner: Number(g.winner),
    finalScore: [Number(g.finalScore[0]), Number(g.finalScore[1])],
    createdAt: Number(g.createdAt),
    lastActionAt: Number(g.lastActionAt),
  };
}

interface Secrets {
  hand: number[] | null;
  played: (number | null)[]; // my played value per round (null = not yet)
  outcomes: (0 | 1 | 2 | null)[];
  peek: number | null;
}

interface Revealed {
  hands: [number[], number[]];
  played: [number[], number[]];
}

const PLAY_STEPS_BOT = [
  "Encrypt your card in the browser",
  "Seal it on-chain; the bot answers under encryption",
  "Decrypt the result, for you only",
];
const PLAY_STEPS_PVP = [
  "Encrypt your card in the browser",
  "Seal it on-chain (the round resolves when both cards are in)",
  "Decrypt the result, for you only",
];

export function Game({ id, account, onHome }: { id: number; account: Account | null; onHome: () => void }) {
  const [g, setG] = useState<GameView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sec, setSec] = useState<Secrets>({
    hand: null,
    played: Array(5).fill(null),
    outcomes: Array(5).fill(null),
    peek: null,
  });
  const [selected, setSelected] = useState<number | null>(null);
  const [peekMode, setPeekMode] = useState(false);
  const [busy, setBusy] = useState<{ steps: string[]; active: number; error?: string | null } | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [secretsError, setSecretsError] = useState<string | null>(null);
  const secretsReq = useRef(0);

  const me = account?.address.toLowerCase();
  const seat = g && me ? (g.players[0].toLowerCase() === me ? 0 : g.players[1].toLowerCase() === me ? 1 : null) : null;
  const opp = seat === null ? null : 1 - seat;

  // ---------------------------------------------------------------- public state polling
  const refresh = useCallback(async () => {
    try {
      setG(await loadGame(id));
      setLoadError(null);
    } catch (e) {
      setLoadError(friendlyError(e));
    }
  }, [id]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
  }, [refresh]);

  // ---------------------------------------------------------------- private state (user decryption)
  const secretsKey = g ? `${g.status}|${g.round}|${g.movedMask}|${g.peekMask}|${seat}|${me}` : "";
  const loadSecrets = useCallback(async () => {
    if (!g || seat === null || !account || g.status === "Open" || g.status === "Cancelled") return;
    const req = ++secretsReq.current;
    try {
      const [hand, played, outcomes, peekH] = await Promise.all([
        reader.getHand(id, seat),
        reader.getPlayed(id, seat),
        reader.getOutcomes(id),
        reader.getPeek(id, seat),
      ]);
      const playedCount = Math.min(5, g.round + ((g.movedMask >> seat) & 1));
      const wanted: string[] = [...hand, ...played.slice(0, playedCount), ...outcomes.slice(0, g.round)];
      if ((g.peekMask >> seat) & 1) wanted.push(peekH);
      const clear = await userDecrypt(account, wanted, "your cards and results");
      if (req !== secretsReq.current) return; // a newer request superseded this one
      setSec({
        hand: hand.map((h: string) => clear[h]),
        played: Array.from({ length: 5 }, (_, r) => (r < playedCount ? clear[played[r]] : null)),
        outcomes: Array.from({ length: 5 }, (_, r) => (r < g.round ? (clear[outcomes[r]] as 0 | 1 | 2) : null)),
        peek: (g.peekMask >> seat) & 1 ? clear[peekH] : null,
      });
      setSecretsError(null);
    } catch (e) {
      if (req === secretsReq.current) setSecretsError(friendlyError(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secretsKey, account]);

  useEffect(() => {
    loadSecrets();
  }, [loadSecrets]);

  // ---------------------------------------------------------------- public reveal after the duel
  useEffect(() => {
    if (!g || revealed) return;
    if (g.status !== "Finished" && g.status !== "Revealing") return;
    (async () => {
      try {
        const handles: string[] = [];
        for (const s of [0, 1]) handles.push(...(await reader.getHand(id, s)), ...(await reader.getPlayed(id, s)));
        const { values } = await publicDecrypt(handles);
        const v = (i: number) => handles.slice(i * 5, i * 5 + 5).map((h) => values[h]);
        const hands: [number[], number[]] = [v(0), v(2)];
        const played: [number[], number[]] = [v(1), v(3)];
        setRevealed({ hands, played });
        log({ kind: "fhe", text: "Publicly decrypted every card of the finished duel" });
      } catch (e) {
        log({ kind: "error", text: `Public reveal not ready yet: ${friendlyError(e)}` });
      }
    })();
  }, [g?.status, id, revealed]);

  // ---------------------------------------------------------------- derived
  const outcomesForMe = useMemo(() => {
    if (seat === null) return [];
    const out: ("win" | "loss" | "tie")[] = [];
    for (let r = 0; r < (g?.round ?? 0); r++) {
      const o = sec.outcomes[r];
      if (o === null || o === undefined) break;
      out.push(o === 0 ? "tie" : o === seat + 1 ? "win" : "loss");
    }
    return out;
  }, [sec.outcomes, seat, g?.round]);

  const rounds: RoundView[] = useMemo(() => {
    let carry = 0;
    return Array.from({ length: ROUNDS }, (_, r) => {
      const pot = carry + roundPrize(r);
      const result = outcomesForMe[r] ?? null;
      if (result === "tie") carry = pot;
      else if (result) carry = 0;
      return { result, pot: result || r === outcomesForMe.length ? pot : roundPrize(r) };
    });
  }, [outcomesForMe]);

  const myScore = rounds.reduce((a, r) => a + (r.result === "win" ? r.pot : 0), 0);
  const theirScore = rounds.reduce((a, r) => a + (r.result === "loss" ? r.pot : 0), 0);

  const usedTiers = new Set(sec.played.filter((v): v is number => !!v).map(tierOfValue));
  const myPlays = sec.played.slice(0, outcomesForMe.length).map((v) => v ?? 0);
  const deduction = useMemo(
    () => deduce({ myPlays, outcomesForMe, peeked: sec.peek ? { value: sec.peek } : null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [outcomesForMe.join(","), myPlays.join(","), sec.peek],
  );

  const iMoved = g && seat !== null ? ((g.movedMask >> seat) & 1) === 1 : false;
  const theyMoved = g && opp !== null ? ((g.movedMask >> opp) & 1) === 1 : false;
  const peekUsed = g && seat !== null ? ((g.peekMask >> seat) & 1) === 1 : false;
  const canAct = !!account && g?.status === "Active" && seat !== null && !iMoved && !busy;

  // ---------------------------------------------------------------- actions
  async function run(steps: string[], fn: (step: (i: number) => void) => Promise<void>) {
    setBusy({ steps, active: 0 });
    try {
      await fn((i) => setBusy({ steps, active: i }));
      setBusy(null);
    } catch (e) {
      const msg = friendlyError(e);
      log({ kind: "error", text: msg });
      setBusy((b) => (b ? { ...b, error: msg } : null));
    }
  }

  async function waitTx(p: Promise<any>, text: string) {
    const tx = await p;
    log({ kind: "tx", text, hash: tx.hash });
    const rc = await tx.wait();
    // Public RPCs are load-balanced: wait until the read node has the block, so the next read is fresh.
    for (let i = 0; i < 15 && (await readProvider.getBlockNumber()) < rc.blockNumber; i++)
      await new Promise((r) => setTimeout(r, 1500));
    return rc;
  }

  function playSelected() {
    if (!account || selected === null || !g) return;
    const tier = selected;
    const steps = g.vsBot ? PLAY_STEPS_BOT : PLAY_STEPS_PVP;
    run(steps, async (step) => {
      const enc = await encryptTier(account, tier);
      step(1);
      await waitTx(writer(account).playCard(id, enc.handle, enc.proof), `Sealed card played in round ${g.round + 1}`);
      setSelected(null);
      const fresh = await loadGame(id);
      setG(fresh);
      if (fresh.round === g.round) return; // PvP: the round resolves when the opponent plays
      step(steps.length - 1);
      const outs = await reader.getOutcomes(id);
      await userDecrypt(account, [outs[g.round]], "the round result");
    });
  }

  function doPeek(tier: number) {
    if (!account || !g) return;
    setPeekMode(false);
    run(
      ["Encrypt which card to peek at", "Ask the contract for a private look", "Decrypt it, for you only"],
      async (step) => {
        const enc = await encryptTier(account, tier);
        step(1);
        await waitTx(writer(account).peek(id, enc.handle, enc.proof), "Peeked at one hidden card");
        step(2);
        setG(await loadGame(id));
      },
    );
  }

  function finalize() {
    if (!account) return;
    run(
      ["Publicly decrypt both scores with a KMS proof", "Verify the proof on-chain and record the winner"],
      async (step) => {
        const scores = await reader.getScores(id);
        const { values, proof } = await publicDecrypt([scores[0], scores[1]]);
        log({ kind: "fhe", text: `Scores decrypted publicly: ${values[scores[0]]} to ${values[scores[1]]}` });
        step(1);
        await waitTx(
          writer(account).finalize(id, values[scores[0]], values[scores[1]], proof),
          "Final scores verified on-chain",
        );
        setG(await loadGame(id));
      },
    );
  }

  function join() {
    if (!account) return;
    run(["Deal your hidden hand with on-chain randomness"], async () => {
      await waitTx(writer(account).joinGame(id), `Joined duel #${id}`);
      setG(await loadGame(id));
    });
  }

  function claim() {
    if (!account) return;
    run(["Claim the duel"], async () => {
      await waitTx(writer(account).claimTimeout(id), "Claimed the duel after a timeout");
      setG(await loadGame(id));
    });
  }

  function cancel() {
    if (!account) return;
    run(["Cancel the open duel"], async () => {
      await waitTx(writer(account).cancelGame(id), "Cancelled the open duel");
      setG(await loadGame(id));
    });
  }

  // ---------------------------------------------------------------- render
  if (loadError && !g)
    return (
      <div className="panel">
        Could not load duel #{id}: {loadError}
      </div>
    );
  if (!g) return <div className="panel loading">Loading duel #{id}…</div>;
  if (g.status === "None") return <div className="panel">Duel #{id} does not exist yet.</div>;

  const oppName = g.vsBot
    ? "The bot"
    : g.players[opp ?? 1] === ZeroAddress
      ? "Waiting for an opponent"
      : short(g.players[opp ?? 1]);
  const shareUrl = `${location.origin}${location.pathname}#/duel/${id}`;
  const timedOut = !g.vsBot && iMoved && !theyMoved && Date.now() / 1000 > g.lastActionAt + 30 * 60;

  if (g.status === "Open") {
    const mine = seat === 0;
    const invited = g.players[1] !== ZeroAddress ? g.players[1] : null;
    return (
      <section className="panel open-duel">
        <Seal size={64} />
        <h2>Duel #{id} is waiting for a second player</h2>
        {mine ? (
          <>
            <p>Send this link to your opponent. Their hand is dealt, encrypted, the moment they join.</p>
            <div className="share">
              <input readOnly value={shareUrl} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" />
              <button type="button" onClick={() => navigator.clipboard?.writeText(shareUrl)}>
                Copy link
              </button>
            </div>
            <button type="button" className="ghost" onClick={cancel} disabled={!!busy}>
              Cancel this duel
            </button>
          </>
        ) : (
          <>
            <p>
              {short(g.players[0])} challenged {invited ? short(invited) : "anyone"} to a duel.
            </p>
            {account ? (
              <button type="button" className="primary" onClick={join} disabled={!!busy}>
                Join and get my hidden hand
              </button>
            ) : (
              <p>Connect a wallet or start a session key above to join.</p>
            )}
          </>
        )}
        {busy && <Steps {...busy} />}
      </section>
    );
  }

  const over = g.status === "Revealing" || g.status === "Finished" || g.status === "Forfeited";
  const myHand = sec.hand;

  return (
    <section className="table">
      <header className="table-head">
        <button type="button" className="ghost back" onClick={onHome}>
          All duels
        </button>
        <h2>
          Duel #{id}{" "}
          <span className="vs">{seat === null ? "spectating" : `you vs ${g.vsBot ? "the bot" : oppName}`}</span>
        </h2>
        <div className="score" aria-label="Score">
          <span className="score-me">
            {seat === null ? (g.status === "Finished" ? g.finalScore[0] : "?") : myScore}
          </span>
          <span className="score-sep">:</span>
          <span className="score-them">
            {seat === null ? (g.status === "Finished" ? g.finalScore[1] : "?") : theirScore}
          </span>
        </div>
      </header>

      {/* Opponent row */}
      <div className="row opp-row">
        <div className="row-label">
          <strong>{oppName}</strong>
          <span>
            {g.status === "Active" && !g.vsBot && (theyMoved ? "has played a sealed card" : "is choosing a card")}
            {g.status === "Active" && g.vsBot && "plays from a secret plan"}
            {g.peekMask && opp !== null && (g.peekMask >> opp) & 1 ? "; has peeked at one of your cards" : ""}
          </span>
        </div>
        <div className="cards">
          {Array.from({ length: TIERS }, (_, t) => {
            const b = deduction.tiers[t];
            const revealedValue =
              revealed && opp !== null ? revealed.hands[opp][t] : revealed ? revealed.hands[1][t] : null;
            const peeked = sec.peek && tierOfValue(sec.peek) === t ? sec.peek : null;
            const value = revealedValue ?? peeked ?? (seat !== null ? b.known : null);
            const clickable = peekMode && !busy;
            return (
              <Card
                key={t}
                tier={t}
                sealed={!revealedValue}
                value={value}
                pStill={seat !== null && !over ? b.pStillInHand : undefined}
                pHigh={seat !== null && !over && !value ? b.pHigh : undefined}
                spent={seat !== null && !over && b.pStillInHand === 0}
                stamp={
                  peeked && !revealedValue
                    ? "you peeked"
                    : b.known && !peeked && !revealedValue && seat !== null
                      ? "deduced"
                      : undefined
                }
                onClick={clickable ? () => doPeek(t) : undefined}
              />
            );
          })}
        </div>
      </div>

      <RoundTrack rounds={rounds} current={over ? -1 : g.round} />

      {/* My row */}
      <div className="row my-row">
        <div className="row-label">
          <strong>{seat === null ? short(g.players[0]) : "Your hand"}</strong>
          <span>
            {seat === null
              ? revealed
                ? "revealed after the duel"
                : "sealed: only the owner can decrypt"
              : "decrypted in your browser; nobody else can see these values"}
          </span>
        </div>
        <div className="cards">
          {Array.from({ length: TIERS }, (_, t) => {
            const spectatorValue = revealed ? revealed.hands[seat ?? 0][t] : null;
            const value = seat === null ? spectatorValue : (myHand?.[t] ?? null);
            const spent = usedTiers.has(t);
            return (
              <Card
                key={t}
                tier={t}
                sealed={seat === null ? !spectatorValue : !myHand}
                value={value}
                spent={spent}
                selected={selected === t}
                disabled={!canAct || spent || peekMode || !myHand}
                onClick={seat !== null && !over ? () => setSelected(t) : undefined}
              />
            );
          })}
        </div>
      </div>

      {/* Action bar */}
      <div className="actions">
        {secretsError && seat !== null && (
          <p className="warn">
            Could not decrypt your cards: {secretsError}{" "}
            <button type="button" className="link" onClick={() => loadSecrets()}>
              Try again
            </button>
          </p>
        )}
        {!account && <p>Connect a wallet or start a session key to play.</p>}
        {g.status === "Active" && seat !== null && (
          <>
            {iMoved && !busy && (
              <p className="hint">Your card is sealed. Waiting for {oppName.toLowerCase()} to play.</p>
            )}
            {!iMoved && !busy && (
              <p className="hint">
                {peekMode
                  ? "Pick one of their cards. Which one stays encrypted, even from them."
                  : selected === null
                    ? `Round ${g.round + 1} of 5 is worth ${rounds[g.round]?.pot ?? g.round + 1}. Pick a card.`
                    : `Play your ${myHand?.[selected]} face down? Only "who won" will come back.`}
              </p>
            )}
            <div className="buttons">
              <button
                type="button"
                className="primary"
                onClick={playSelected}
                disabled={!canAct || selected === null || peekMode}
              >
                Play face down
              </button>
              <button
                type="button"
                className={peekMode ? "secondary is-on" : "secondary"}
                onClick={() => setPeekMode((m) => !m)}
                disabled={!canAct && !peekMode ? true : peekUsed || !!busy}
                title="Once per duel: privately look at one opponent card"
              >
                {peekUsed ? "Peek used" : peekMode ? "Cancel peek" : "Peek once"}
              </button>
              {timedOut && (
                <button type="button" className="ghost" onClick={claim} disabled={!!busy}>
                  Claim the duel (opponent timed out)
                </button>
              )}
            </div>
          </>
        )}
        {g.status === "Revealing" && (
          <div className="end">
            <p>
              All five rounds are played. The scores are still ciphertexts; the contract has marked them publicly
              decryptable. Reveal them with a KMS proof the contract checks on-chain.
            </p>
            <button type="button" className="primary" onClick={finalize} disabled={!account || !!busy}>
              Reveal and verify the result
            </button>
          </div>
        )}
        {busy && <Steps {...busy} />}
      </div>

      {(g.status === "Finished" || g.status === "Forfeited") && <Verdict g={g} seat={seat} revealed={revealed} />}
    </section>
  );
}

function Verdict({ g, seat, revealed }: { g: GameView; seat: number | null; revealed: Revealed | null }) {
  const draw = g.winner === 2;
  const youWon = seat !== null && g.winner === seat;
  const headline =
    g.status === "Forfeited"
      ? seat === null
        ? `${short(g.players[g.winner])} won on time`
        : youWon
          ? "You won: your opponent ran out of time"
          : "You lost on time"
      : draw
        ? "A draw"
        : seat === null
          ? `${g.winner === 1 && g.vsBot ? "The bot" : short(g.players[g.winner])} wins`
          : youWon
            ? "You win the duel"
            : g.vsBot
              ? "The bot wins this one"
              : "Your opponent wins";
  const names = [seat === 0 ? "You" : short(g.players[0]), g.vsBot ? "Bot" : seat === 1 ? "You" : short(g.players[1])];
  return (
    <section className={`verdict ${youWon ? "is-win" : draw ? "is-draw" : "is-loss"}`}>
      <h3>{headline}</h3>
      {g.status === "Finished" && (
        <p className="final">
          {names[0]} {g.finalScore[0]} : {g.finalScore[1]} {names[1]}
        </p>
      )}
      {revealed ? (
        <>
          <table className="replay">
            <caption>Every sealed card, now public</caption>
            <thead>
              <tr>
                <th scope="col">Round</th>
                <th scope="col">{names[0]}</th>
                <th scope="col">{names[1]}</th>
                <th scope="col">Pot</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                const ref = replay(revealed.played[0], revealed.played[1]);
                return revealed.played[0].map((a, r) => (
                  <tr key={r}>
                    <td>{r + 1}</td>
                    <td className={ref.outcomes[r] === 1 ? "won" : ""}>{a || "void"}</td>
                    <td className={ref.outcomes[r] === 2 ? "won" : ""}>{revealed.played[1][r] || "void"}</td>
                    <td>{ref.pots[r]}</td>
                  </tr>
                ));
              })()}
            </tbody>
          </table>
          <ul className="checks">
            <li className="ok">
              Hands were dealt by on-chain encrypted randomness and never changed: every card above is the public
              decryption of the same ciphertext that was dealt.
            </li>
            {g.status === "Finished" &&
              (() => {
                const ref = replay(revealed.played[0], revealed.played[1]);
                const ok = ref.scores[0] === g.finalScore[0] && ref.scores[1] === g.finalScore[1];
                return (
                  <li className={ok ? "ok" : "bad"}>
                    {ok
                      ? "Replaying the revealed cards gives exactly the score the contract verified with the KMS signatures."
                      : "Replay does not match the recorded score."}
                  </li>
                );
              })()}
            <li className="ok">
              Round results were only ever decryptable by the two players. Nobody else learned them before the end.
            </li>
          </ul>
        </>
      ) : (
        <p className="hint">Decrypting the full record publicly…</p>
      )}
      {!LOCAL && (
        <p className="small">
          Contract activity:{" "}
          <a href={`${EXPLORER}/address/${reader.target}`} target="_blank" rel="noreferrer">
            view on Etherscan
          </a>
        </p>
      )}
    </section>
  );
}

export { BOT };
