import React, { useEffect, useState } from "react";
import { formatEther } from "ethers";

import {
  Account,
  CONTRACT,
  EXPLORER,
  forgetSessionKey,
  friendlyError,
  fundSession,
  getFhe,
  hasSessionKey,
  injectedAccount,
  LOCAL,
  NET_LABEL,
  readProvider,
  sessionAccount,
  short,
} from "./chain";
import { Game } from "./Game";
import { Lobby } from "./Lobby";
import { log, useLog } from "./log";

function useRoute(): [number | null, (id: number | null) => void] {
  const parse = () => {
    const m = location.hash.match(/#\/duel\/(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const [id, setId] = useState(parse);
  useEffect(() => {
    const on = () => setId(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [id, (n) => (location.hash = n ? `#/duel/${n}` : "#/")];
}

export function App() {
  const [account, setAccount] = useState<Account | null>(() => (hasSessionKey() ? sessionAccount() : null));
  const [balance, setBalance] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [route, go] = useRoute();

  useEffect(() => {
    getFhe().catch((e) => log({ kind: "error", text: friendlyError(e) }));
  }, []);

  useEffect(() => {
    if (!account) return setBalance(null);
    let stop = false;
    const load = () =>
      readProvider
        .getBalance(account.address)
        .then((b) => !stop && setBalance(Number(formatEther(b)).toFixed(4)))
        .catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [account]);

  async function connect() {
    setWalletError(null);
    try {
      setAccount(await injectedAccount());
    } catch (e) {
      setWalletError(friendlyError(e));
    }
  }

  async function fund() {
    if (!account) return;
    setWalletError(null);
    try {
      await fundSession(account.address);
    } catch (e) {
      setWalletError(friendlyError(e));
    }
  }

  const lowFunds = balance !== null && Number(balance) < 0.002;

  // Local rehearsal mode: top up the session key from the node's dev account automatically.
  const funding = React.useRef(false);
  useEffect(() => {
    if (!LOCAL || !account || account.mode !== "session" || !lowFunds || funding.current) return;
    funding.current = true;
    fundSession(account.address)
      .then(() => readProvider.getBalance(account.address))
      .then((b) => setBalance(Number(formatEther(b)).toFixed(4)))
      .catch((e) => setWalletError(friendlyError(e)))
      .finally(() => (funding.current = false));
  }, [account, lowFunds]);

  return (
    <div className="app">
      <header className="top">
        <a className="brand" href="#/" onClick={() => go(null)}>
          Hush
        </a>
        <span className="net">{NET_LABEL}</span>
        <div className="wallet">
          {account ? (
            <>
              <span className="who" title={account.address}>
                {account.mode === "session" ? "Session key" : "Wallet"} {short(account.address)}
              </span>
              <span className={lowFunds ? "bal low" : "bal"}>{balance ?? "…"} ETH</span>
              {account.mode === "session" && (
                <>
                  <button type="button" className="ghost" onClick={fund}>
                    Add 0.01 ETH from my wallet
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => navigator.clipboard?.writeText(account.address)}
                    title="Copy the session address, e.g. to paste into a faucet"
                  >
                    Copy address
                  </button>
                </>
              )}
              <button
                type="button"
                className="link"
                onClick={() => {
                  if (account.mode === "session" && confirm("Forget this session key? Any ETH left on it stays there."))
                    forgetSessionKey();
                  setAccount(null);
                }}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <button type="button" className="secondary" onClick={connect}>
                Connect wallet
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => setAccount(sessionAccount())}
                title="A throwaway key kept in this browser. Moves need no pop-ups."
              >
                Use a session key
              </button>
            </>
          )}
        </div>
      </header>
      {walletError && <p className="banner warn">{walletError}</p>}
      {account && lowFunds && !LOCAL && (
        <p className="banner">
          This {account.mode === "session" ? "session key" : "account"} needs a little Sepolia ETH for gas.{" "}
          {account.mode === "session"
            ? "Use “Add 0.01 ETH from my wallet” or a faucet such as "
            : "Get some from a faucet such as "}
          <a href="https://cloud.google.com/application/web3/faucet/ethereum/sepolia" target="_blank" rel="noreferrer">
            Google Cloud
          </a>
          .
        </p>
      )}

      <main className="layout">
        <div className="stage">
          {route ? <Game id={route} account={account} onHome={() => go(null)} /> : <Lobby account={account} go={go} />}
        </div>
        <ChainPanel />
      </main>

      <footer className="foot">
        <p>
          This project is not audited, endorsed or operated by Zama. Use at your own risk. Testnet only; nothing here
          has monetary value and there is nothing to bet.
        </p>
        <p>
          Contract{" "}
          <a href={`${EXPLORER}/address/${CONTRACT}`} target="_blank" rel="noreferrer">
            {short(CONTRACT, 6)}
          </a>{" "}
          on {LOCAL ? "a local FHEVM node" : "Sepolia"}, built on the Zama Protocol (FHEVM).{" "}
          <a href="https://github.com/khrisdidukh/hush-duel" target="_blank" rel="noreferrer">
            Source code
          </a>
        </p>
      </footer>
    </div>
  );
}

function ChainPanel() {
  const entries = useLog();
  return (
    <aside className="chain" aria-label="What the chain sees">
      <h2>What the chain sees</h2>
      <dl className="ledger">
        <div>
          <dt>Your cards</dt>
          <dd>Ciphertexts. Only your key can decrypt them.</dd>
        </div>
        <div>
          <dt>Your move</dt>
          <dd>An encrypted tier number. Not even which card you used.</dd>
        </div>
        <div>
          <dt>Round result</dt>
          <dd>Computed on ciphertexts. Readable by the two players only.</dd>
        </div>
        <div>
          <dt>Peek</dt>
          <dd>An ACL grant on one card, chosen by an encrypted index.</dd>
        </div>
        <div>
          <dt>Final score</dt>
          <dd>Made public at the end, checked on-chain against KMS signatures.</dd>
        </div>
      </dl>
      <h3>Activity</h3>
      {entries.length === 0 && (
        <p className="empty">Your encryptions, transactions and decryptions will show up here.</p>
      )}
      <ol className="activity">
        {entries.map((e) => (
          <li key={e.id} className={`a-${e.kind}`}>
            <time>
              {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
            </time>
            <span>{e.text}</span>
            {e.handle && <code title={e.handle}>ciphertext {short(e.handle, 6)}</code>}
            {e.hash && LOCAL && <code title={e.hash}>tx {short(e.hash, 6)}</code>}
            {e.hash && !LOCAL && (
              <a href={`${EXPLORER}/tx/${e.hash}`} target="_blank" rel="noreferrer">
                tx {short(e.hash, 6)}
              </a>
            )}
          </li>
        ))}
      </ol>
    </aside>
  );
}
