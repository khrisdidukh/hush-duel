// Pure game rules shared by the contract tests and the web app.
// Mirrors contracts/HushDuel.sol exactly.

export const TIERS = 5;
export const ROUNDS = 5;

/** Tier t (0..4) holds either 2t+1 (low) or 2t+2 (high). */
export function tierValues(t: number): [number, number] {
  return [2 * t + 1, 2 * t + 2];
}

export function tierOfValue(v: number): number {
  return Math.floor((v - 1) / 2);
}

/** Points at stake in round r (0-based): r+1, plus whatever ties carried over. */
export function roundPrize(r: number): number {
  return r + 1;
}

export type Outcome = 0 | 1 | 2; // 0 tie, 1 seat 0 wins, 2 seat 1 wins

export interface Replay {
  outcomes: Outcome[];
  scores: [number, number];
  pots: number[]; // pot contested in each round
  carry: number; // pot left after the last round (lost if the last round ties)
}

/** Replays a duel from the played card values (0 = invalid / replayed card). */
export function replay(played0: number[], played1: number[]): Replay {
  const outcomes: Outcome[] = [];
  const pots: number[] = [];
  const scores: [number, number] = [0, 0];
  let carry = 0;
  const n = Math.min(played0.length, played1.length);
  for (let r = 0; r < n; r++) {
    const pot = carry + roundPrize(r);
    pots.push(pot);
    const a = played0[r];
    const b = played1[r];
    if (a > b) {
      scores[0] += pot;
      carry = 0;
      outcomes.push(1);
    } else if (b > a) {
      scores[1] += pot;
      carry = 0;
      outcomes.push(2);
    } else {
      carry = pot;
      outcomes.push(0);
    }
  }
  return { outcomes, scores, pots, carry };
}

/** Checks that a sequence of plays is legal for a hand: each tier at most once. Returns the effective values. */
export function effectivePlays(hand: number[], tiers: number[]): number[] {
  const used = new Set<number>();
  return tiers.map((t) => {
    if (t < 0 || t >= TIERS || used.has(t)) {
      if (t >= 0 && t < TIERS) used.add(t);
      return 0;
    }
    used.add(t);
    return hand[t];
  });
}

// ---------------------------------------------------------------------------------------------
// Deduction engine: what can the opponent still hold, given only what *I* know?
// ---------------------------------------------------------------------------------------------

export interface Knowledge {
  myPlays: number[]; // my played card values, one per resolved round
  outcomesForMe: ("win" | "loss" | "tie")[]; // from my point of view, one per resolved round
  peeked?: { value: number } | null; // the value I peeked at (tier is implied by the value)
}

export interface TierBelief {
  tier: number;
  pStillInHand: number; // probability the opponent has not played this tier yet
  pHigh: number; // probability this tier is the high variant
  known: number | null; // value if certain
}

export interface Deduction {
  worlds: number; // number of consistent (hand, play-order) worlds
  tiers: TierBelief[];
  /** For each resolved round, probability distribution of the opponent's played tier. */
  rounds: number[][];
}

function permutationsOf(k: number, pool: number[]): number[][] {
  if (k === 0) return [[]];
  const out: number[][] = [];
  pool.forEach((x, i) => {
    const rest = pool.slice(0, i).concat(pool.slice(i + 1));
    for (const p of permutationsOf(k - 1, rest)) out.push([x, ...p]);
  });
  return out;
}

/**
 * Enumerates every opponent hand (32 variants) and every ordered choice of tiers for the
 * rounds played so far, keeps the ones consistent with the outcomes I observed, and
 * returns per-tier beliefs. All worlds are weighted equally (uniform prior).
 * Assumes the opponent never wastes a move on a replayed card.
 */
export function deduce(k: Knowledge): Deduction {
  const n = k.outcomesForMe.length;
  const orders = permutationsOf(n, [0, 1, 2, 3, 4]);
  let worlds = 0;
  const stillCount = new Array(TIERS).fill(0);
  const highCount = new Array(TIERS).fill(0);
  const roundTier = Array.from({ length: n }, () => new Array(TIERS).fill(0));
  for (let mask = 0; mask < 32; mask++) {
    const hand = Array.from({ length: TIERS }, (_, t) => 2 * t + 1 + ((mask >> t) & 1));
    if (k.peeked && k.peeked.value > 0) {
      const t = tierOfValue(k.peeked.value);
      if (hand[t] !== k.peeked.value) continue;
    }
    for (const order of orders) {
      let ok = true;
      for (let r = 0; r < n && ok; r++) {
        const mine = k.myPlays[r];
        const theirs = hand[order[r]];
        const o = mine > theirs ? "win" : mine < theirs ? "loss" : "tie";
        if (o !== k.outcomesForMe[r]) ok = false;
      }
      if (!ok) continue;
      worlds++;
      for (let t = 0; t < TIERS; t++) {
        if (!order.includes(t)) stillCount[t]++;
        if ((mask >> t) & 1) highCount[t]++;
      }
      order.forEach((t, r) => roundTier[r][t]++);
    }
  }
  const tiers: TierBelief[] = Array.from({ length: TIERS }, (_, t) => {
    const pHigh = worlds ? highCount[t] / worlds : 0.5;
    return {
      tier: t,
      pStillInHand: worlds ? stillCount[t] / worlds : 1,
      pHigh,
      known: pHigh === 1 ? 2 * t + 2 : pHigh === 0 && worlds ? 2 * t + 1 : null,
    };
  });
  const rounds = roundTier.map((row) => row.map((c) => (worlds ? c / worlds : 0)));
  return { worlds, tiers, rounds };
}
