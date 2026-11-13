import React, { useEffect, useState } from "react";
import { ZeroAddress } from "ethers";

import { Account, BOT, friendlyError, reader, short, writer } from "./chain";
import { GameView, loadGame } from "./Game";
import { log } from "./log";
import { Card, Seal, Steps } from "./ui";

interface Row {
  address: string;
  wins: number;
  losses: number;
  draws: number;
  botWins: number;
  botLosses: number;
  botDraws: number;
}

export function Lobby({ account, go }: { account: Account | null; go: (id: number) => void }) {
  const [busy, setBusy] = useState<{ steps: string[]; active: number; error?: string | null } | null>(null);
  const [mine, setMine] = useState<GameView[]>([]);
  const [open, setOpen] = useState<GameView[]>([]);
  const [board, setBoard] = useState<Row[]>([]);
  const [joinId, setJoinId] = useState("");

  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const count = Number(await reader.gameCount());
        const recent: GameView[] = [];
        for (let i = count; i > Math.max(0, count - 25); i--) recent.push(await loadGame(i));
        if (stop) return;
        setOpen(
          recent.filter(
            (g) =>
              g.status === "Open" &&
              (g.players[1] === ZeroAddress || g.players[1].toLowerCase() === account?.address.toLowerCase()),
          ),
        );
        if (account) {
          const ids: bigint[] = await reader.gamesOf(account.address);
          const last = ids.slice(-8).reverse();
          const gs: GameView[] = [];
          for (const i of last) gs.push(await loadGame(Number(i)));
          if (!stop) setMine(gs);
        }
        const n = Number(await reader.playerCount());
        const addrs: string[] = n ? await reader.playersPage(0, 100) : [];
        const rows: Row[] = [];
        for (const a of addrs) {
          const s = await reader.stats(a);
          rows.push({
            address: a,
            wins: Number(s.wins),
            losses: Number(s.losses),
            draws: Number(s.draws),
            botWins: Number(s.botWins),
            botLosses: Number(s.botLosses),
            botDraws: Number(s.botDraws),
          });
        }
        rows.sort((x, y) => y.wins * 3 + y.botWins - (x.wins * 3 + x.botWins));
        if (!stop)
          setBoard(
            rows.filter((r) => r.wins + r.losses + r.draws + r.botWins + r.botLosses + r.botDraws > 0).slice(0, 10),
          );
      } catch (e) {
        log({ kind: "error", text: `Could not load duels: ${friendlyError(e)}` });
      }
    }
    load();
    const t = setInterval(load, 15000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [account]);

  async function start(kind: "bot" | "friend") {
    if (!account) return;
    const steps =
      kind === "bot"
        ? ["Deal both hands with encrypted on-chain randomness and plan the bot's moves under encryption"]
        : ["Deal your hidden hand and open the duel"];
    setBusy({ steps, active: 0 });
    try {
      const c = writer(account);
      const tx = kind === "bot" ? await c.startBotGame() : await c.createGame(ZeroAddress);
      log({ kind: "tx", text: kind === "bot" ? "New duel against the bot" : "New open duel", hash: tx.hash });
      const rc = await tx.wait();
      const ev = rc.logs
        .map((l: any) => {
          try {
            return c.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((p: any) => p?.name === "GameCreated");
      setBusy(null);
      go(Number(ev.args.gameId));
    } catch (e) {
      const msg = friendlyError(e);
      log({ kind: "error", text: msg });
      setBusy({ steps, active: 0, error: msg });
    }
  }

  return (
    <div className="lobby">
      <section className="hero">
        <div className="hero-fan" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((t) => (
            <div
              key={t}
              className="fan-card"
              style={{ ["--i" as string]: t - 2, zIndex: t === 3 ? 10 : t } as React.CSSProperties}
            >
              <Card tier={t} sealed={t !== 3} value={t === 3 ? 8 : null} />
            </div>
          ))}
        </div>
        <div className="hero-mark">
          <Seal size={92} />
          <h1>Hush</h1>
        </div>
        <p className="lede">
          A card duel where nobody sees the cards. Not your opponent, not the blockchain, not a server. You only ever
          learn who won each round.
        </p>
        <ul className="rules">
          <li>
            You hold five cards, one per tier. Tier 1 is a 1 or a 2, tier 5 is a 9 or a 10. Which one is decided by
            encrypted on-chain randomness.
          </li>
          <li>
            Each round both players play one card face down. The higher card takes the pot: 1 point in round 1, up to 5
            in round 5. A tie carries the pot over.
          </li>
          <li>
            You never see what beat you. Work it out from the results. Once per duel you may peek at one opponent card
            in secret.
          </li>
          <li>At the end every card is revealed and the score is verified on-chain.</li>
        </ul>
        <div className="hero-actions">
          <button type="button" className="primary" disabled={!account || !!busy} onClick={() => start("bot")}>
            Duel the bot
          </button>
          <button type="button" className="secondary" disabled={!account || !!busy} onClick={() => start("friend")}>
            Challenge a friend
          </button>
          <form
            className="join"
            onSubmit={(e) => {
              e.preventDefault();
              const n = parseInt(joinId, 10);
              if (n > 0) go(n);
            }}
          >
            <label htmlFor="join-id">Duel number</label>
            <input
              id="join-id"
              inputMode="numeric"
              value={joinId}
              onChange={(e) => setJoinId(e.target.value.replace(/\D/g, ""))}
              placeholder="12"
            />
            <button type="submit" className="ghost">
              Open
            </button>
          </form>
        </div>
        {!account && <p className="hint">Connect a wallet or start a session key at the top to play on Sepolia.</p>}
        {busy && <Steps {...busy} />}
      </section>

      <section className="lists">
        <div className="list">
          <h2>Your duels</h2>
          {!account && <p className="empty">Connect to see your duels.</p>}
          {account && mine.length === 0 && (
            <p className="empty">No duels yet. Start one against the bot; it takes about a minute.</p>
          )}
          <ul>
            {mine.map((g) => (
              <li key={g.id}>
                <button type="button" className="row-link" onClick={() => go(g.id)}>
                  <span>#{g.id}</span>
                  <span>
                    {g.vsBot
                      ? "vs bot"
                      : `vs ${short(g.players[0].toLowerCase() === account?.address.toLowerCase() ? g.players[1] : g.players[0])}`}
                  </span>
                  <span className={`badge s-${g.status.toLowerCase()}`}>{label(g, account)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="list">
          <h2>Open challenges</h2>
          {open.length === 0 && (
            <p className="empty">Nobody is waiting right now. Open a challenge and share the link.</p>
          )}
          <ul>
            {open.map((g) => (
              <li key={g.id}>
                <button type="button" className="row-link" onClick={() => go(g.id)}>
                  <span>#{g.id}</span>
                  <span>by {short(g.players[0])}</span>
                  <span className="badge s-open">Join</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="list">
          <h2>Leaderboard</h2>
          {board.length === 0 && <p className="empty">No finished duels yet.</p>}
          <table className="board">
            {board.length > 0 && (
              <thead>
                <tr>
                  <th scope="col">Player</th>
                  <th scope="col" title="Wins against people">
                    PvP
                  </th>
                  <th scope="col" title="Wins against the bot">
                    Bot
                  </th>
                </tr>
              </thead>
            )}
            <tbody>
              {board.map((r) => (
                <tr key={r.address} className={r.address.toLowerCase() === account?.address.toLowerCase() ? "me" : ""}>
                  <td>{short(r.address)}</td>
                  <td>
                    {r.wins}–{r.losses}
                    {r.draws ? `–${r.draws}` : ""}
                  </td>
                  <td>
                    {r.botWins}–{r.botLosses}
                    {r.botDraws ? `–${r.botDraws}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function label(g: GameView, account: Account | null) {
  if (g.status === "Finished" || g.status === "Forfeited") {
    if (g.winner === 2) return "Draw";
    const me = account?.address.toLowerCase();
    const won = g.players[g.winner]?.toLowerCase() === me;
    return won ? "Won" : "Lost";
  }
  if (g.status === "Active") return `Round ${g.round + 1}`;
  if (g.status === "Revealing") return "Reveal";
  return g.status;
}

export { BOT };
