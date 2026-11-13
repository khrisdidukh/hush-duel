// Small presentational pieces: cards, the wax seal, the round track.
import React from "react";

import { roundPrize, tierValues } from "../../shared/rules";

export function Seal({ size = 44, label = "H" }: { size?: number; label?: string }) {
  // An irregular wax blob with a pressed monogram: the visual stand-in for a ciphertext.
  return (
    <svg className="seal" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path
        d="M32 3c5 0 7 4 11 5s9-1 11 3 0 8 2 12 6 6 5 11-6 6-7 10 1 9-3 12-9 0-13 2-6 6-11 6-7-4-11-5-9 1-11-3 0-8-2-12-6-6-5-11 6-6 7-10-1-9 3-12 9 0 13-2 6-6 11-6z"
        fill="var(--wax)"
      />
      <circle cx="32" cy="32" r="17" fill="none" stroke="var(--wax-light)" strokeWidth="2" />
      <text x="32" y="40" textAnchor="middle" fontSize="22" fontWeight="700" fill="var(--wax-light)">
        {label}
      </text>
    </svg>
  );
}

export interface CardProps {
  tier: number;
  value?: number | null; // known value (own card, peeked, deduced or revealed)
  sealed?: boolean; // show as encrypted
  spent?: boolean;
  selected?: boolean;
  onClick?: () => void;
  disabled?: boolean;
  note?: React.ReactNode;
  stamp?: string;
  pStill?: number; // opponent card: probability still in hand
  pHigh?: number;
}

export function Card(p: CardProps) {
  const [lo, hi] = tierValues(p.tier);
  const cls = [
    "card",
    p.sealed ? "is-sealed" : "is-open",
    p.spent ? "is-spent" : "",
    p.selected ? "is-selected" : "",
    p.onClick && !p.disabled ? "is-clickable" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const body = (
    <>
      <span className="card-tier">tier {p.tier + 1}</span>
      {p.value ? (
        <span className="card-value">{p.value}</span>
      ) : (
        <span className="card-range">
          {lo}
          <small>or</small>
          {hi}
        </span>
      )}
      {p.sealed && !p.value && <Seal size={38} />}
      {p.pHigh !== undefined && !p.value && (
        <span className="card-odds" title="Chance this card is the high one, from what you have seen">
          {Math.round(p.pHigh * 100)}% it is {hi}
        </span>
      )}
      {p.pStill !== undefined && (
        <span className="meter" title="Chance your opponent still holds this card">
          <span style={{ width: `${Math.round(p.pStill * 100)}%` }} />
        </span>
      )}
      {p.stamp && <span className="card-stamp">{p.stamp}</span>}
      {p.note && <span className="card-note">{p.note}</span>}
    </>
  );
  if (p.onClick)
    return (
      <button type="button" className={cls} onClick={p.onClick} disabled={p.disabled} aria-pressed={p.selected}>
        {body}
      </button>
    );
  return <div className={cls}>{body}</div>;
}

export type RoundView = { result: "win" | "loss" | "tie" | null; pot: number };

export function RoundTrack({ rounds, current }: { rounds: RoundView[]; current: number }) {
  return (
    <ol className="track" aria-label="Rounds">
      {rounds.map((r, i) => (
        <li
          key={i}
          className={["track-slot", i === current ? "is-current" : "", r.result ? `is-${r.result}` : ""].join(" ")}
        >
          <span className="track-round">Round {i + 1}</span>
          <span className="track-pot">
            {r.pot}
            <small>{r.pot === 1 ? "pt" : "pts"}</small>
          </span>
          <span className="track-result">
            {r.result === "win" && `You took ${r.pot}`}
            {r.result === "loss" && `They took ${r.pot}`}
            {r.result === "tie" && (i < 4 ? `Tie, ${r.pot} carry on` : "Tie, pot lost")}
            {!r.result && (i === current ? "Now" : `${roundPrize(i)} at stake`)}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function Steps({ steps, active, error }: { steps: string[]; active: number; error?: string | null }) {
  return (
    <ol className="steps" aria-live="polite">
      {steps.map((s, i) => (
        <li key={s} className={i < active ? "done" : i === active ? (error ? "failed" : "active") : "todo"}>
          {s}
        </li>
      ))}
      {error && <li className="steps-error">{error}</li>}
    </ol>
  );
}
