# Hush

**A card duel where nobody sees the cards.** Not your opponent, not the blockchain, not a server. You only ever learn
_who_ won each round, never _which card_ beat you. Everything is revealed and verified on-chain once the duel is over.

Built on the [Zama Protocol](https://docs.zama.org/protocol) (FHEVM) and deployed on Sepolia.

- Play: https://khrisdidukh.github.io/hush-duel/
- Contract (Sepolia):
  [`0x173acb5a1E6C9749dA646843d9FA7B07Ad641a3E`](https://sepolia.etherscan.io/address/0x173acb5a1E6C9749dA646843d9FA7B07Ad641a3E)
- Verified duel on Sepolia: [duel #3, below](#proof-on-sepolia)
- Demo video: VIDEO_LINK

> This project is not audited, endorsed or operated by Zama. Use at your own risk. Testnet only: there are no stakes, no
> bets and no tokens for sale. It is a game of skill and deduction.

---

## The game in 60 seconds

|               |                                                                                                                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Your hand** | Five cards, one per tier. Tier 1 is a **1 or 2**, tier 2 a **3 or 4** … tier 5 a **9 or 10**. Which one you got is an encrypted coin flip made on-chain. Hands are always balanced, but never fully known.                                               |
| **A round**   | Both players play one card face down. The higher card takes the pot. Round 1 is worth 1 point, round 5 is worth 5. A tie carries the pot to the next round.                                                                                              |
| **The twist** | You never see the card that beat you. You only learn _win, loss or tie_. From that you deduce what your opponent has left. The app does the bookkeeping: each hidden opponent card shows the odds it is still in their hand and that it is the high one. |
| **Peek**      | Once per duel you may secretly look at one opponent card. Which card you looked at is itself encrypted, so your opponent only knows _that_ you peeked.                                                                                                   |
| **The end**   | All cards become public, the scores are decrypted with a KMS proof that the contract verifies, and anyone can replay the duel.                                                                                                                           |

Solo mode puts you against a bot whose hand **and whole play plan** are generated and stored encrypted. Two-player mode
works with an invite link.

## Why this game cannot exist on a transparent chain

Remove encryption and the game is gone:

- **Public state:** every card is readable from storage. The duel becomes a lookup.
- **Commit-reveal:** a round can only be resolved by revealing both cards, so you would learn exactly what your opponent
  spent. The deduction half of the game disappears, and a player who is losing can simply refuse to reveal.
- **Trusted server:** someone sees every hand and can cheat or leak.

With FHE the contract compares two cards it cannot read, keeps a score it cannot read, and hands each player the right
to decrypt exactly the values that concern them. The bot even _chooses its moves_ under encryption.

## What stays encrypted, and who can decrypt it

| Value                                | Type                                                   | Who can decrypt during the duel | After the duel                   |
| ------------------------------------ | ------------------------------------------------------ | ------------------------------- | -------------------------------- |
| Your 5 cards                         | `euint8[5]`                                            | you (ACL `FHE.allow`)           | public                           |
| The card you play                    | input `externalEuint8` (a tier index) → `euint8` value | you                             | public                           |
| Which card the bot plays each round  | `euint8[5]` plan                                       | nobody                          | public                           |
| Which cards you already used         | `ebool[5]`                                             | nobody (contract only)          | stays private                    |
| Round result (tie / seat 1 / seat 2) | `euint8`                                               | the two players                 | stays private to them            |
| Running scores and the carried pot   | `euint8`                                               | the two players                 | scores public, verified on-chain |
| Your peek                            | `euint8`                                               | you only                        | stays private                    |

Public: who is seated, whether a player has already moved this round, whether a player has used their peek, and the
final verified result.

## How FHE is used (contract walkthrough)

All logic is in [`contracts/HushDuel.sol`](contracts/HushDuel.sol).

1. **Dealing with encrypted randomness.** `_dealHand` draws `FHE.randEbool()` per tier and computes
   `card = asEuint8(bit) + 2t + 1`. No one, including the contract, the coprocessors or the block producer, learns the
   hand. The owner gets `FHE.allow(card, owner)` and decrypts it in the browser.
2. **Sealed moves.** A player encrypts the _tier index_ (0..4) in the browser with the relayer SDK and sends it with its
   ZK input proof. `playCard` selects the card value with five `FHE.eq` + `FHE.select`, so observers cannot even tell
   which tier was used.
3. **Rules enforced on ciphertexts.** A contract cannot `revert` on an encrypted condition, so "each card once" is
   enforced homomorphically: an encrypted `used` flag per card, and a replayed or out-of-range tier silently plays a 0.
4. **Encrypted resolution.** `_resolveRound` runs `FHE.gt` both ways, adds the pot with `FHE.select`, carries ties with
   `FHE.select`, and encodes the result as `0/1/2`. Only the two players are allowed to decrypt it.
5. **A bot that thinks in ciphertext.** `_planBot` gives each bot card an encrypted random key
   (`randEuint8(16) + 3·tier`, made unique with a shift), ranks the keys with ten `FHE.lt` comparisons and turns the
   ranks into a secret play order. The bot keeps strong cards for big rounds _on average_, but its order is random and
   unknown even to the deployer.
6. **Private peek through the ACL.** `peek` selects one opponent card by an encrypted index and grants
   `FHE.allow(seen, msg.sender)`: a decryption right, not a broadcast.
7. **Verifiable reveal.** After round 5, `_beginReveal` calls `FHE.makePubliclyDecryptable` on the scores and every
   card. Anyone fetches the cleartexts and a KMS decryption proof via `publicDecrypt` and calls `finalize`, which checks
   it with `FHE.checkSignatures` before recording the winner and updating the leaderboard. The web app then publicly
   decrypts every card and replays the duel to show that the verified score follows from the hands that were dealt.

### Fairness

The only chance in the game is the deal (and the bot's order). Both use FHEVM's on-chain encrypted PRF (`FHE.randEbool`,
`FHE.randEuint8(16)`, power-of-two bound, so no modulo bias). The randomness is created inside the `startBotGame` /
`createGame` / `joinGame` transaction, before any move, and the resulting ciphertext handles never change. At the end
every handle is publicly decrypted, so players can check that the cards they fought with are the ones dealt in that
transaction. Hands are balanced by construction: the two hands differ by at most one point per tier.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React app] -- encrypt tier --> SDK[Zama relayer SDK<br/>WASM]
    SDK -- user decrypt<br/>EIP-712 signed --> UI
  end
  UI -- playCard(handle, proof) --> C[HushDuel.sol<br/>Sepolia]
  C -- FHE ops --> COP[Zama coprocessors]
  SDK <--> R[Zama relayer] <--> KMS[Zama KMS]
  UI -- finalize(scores, KMS proof) --> C
```

- **No backend.** The app is a static site, built and published to GitHub Pages by `.github/workflows/pages.yml` on
  every push to `main`. Everything else is the contract plus Zama's public relayer.
- **Session key option.** Players can play with a throwaway testnet key kept in the browser, so moves need no wallet
  pop-ups, or with MetaMask. One EIP-712 signature authorises user decryption for 24 hours.
- **"What the chain sees" panel.** A live log next to the table shows each local encryption (with its ciphertext
  handle), each transaction, and each private or public decryption.

### Cost per action (FHE operations)

| Function                    | FHE operations                                                                          | Gas (mock, approx.) | Gas on Sepolia (measured) |
| --------------------------- | --------------------------------------------------------------------------------------- | ------------------- | ------------------------- |
| `startBotGame`              | 2 hands (10 random bits) + encrypted bot plan (10 `lt`, 25 `eq`, 25 `select`) ≈ 160 ops | ~3.0 M              | 8.2 M                     |
| `createGame` / `joinGame`   | one hand ≈ 16 ops                                                                       | ~0.9 M              | not measured yet          |
| `playCard` (first mover)    | 5 `eq`, 6 `select`, 10 bool ops                                                         | ~0.7 M              | not measured yet          |
| `playCard` (resolves round) | + 2 `gt`, 5 `select`, 3 `add`                                                           | ~1.1 M              | 2.9 M (vs bot)            |
| `peek`                      | 5 `eq`, 5 `select`                                                                      | ~0.35 M             | 0.8 M                     |

The real FHEVM executor on Sepolia charges more gas per operation than the mock. The last round also makes the scores
publicly decryptable (5.5 M). At current Sepolia fees a full solo duel costs well under 0.001 test ETH.

All transactions stay well under the 20 M HCU per-transaction limit.

## Proof on Sepolia

Played on 29 Nov 2026 with `npm run play:sepolia` (real Zama coprocessors, relayer and threshold KMS; no mocks).
Contract
[`0x173acb5a1E6C9749dA646843d9FA7B07Ad641a3E`](https://sepolia.etherscan.io/address/0x173acb5a1E6C9749dA646843d9FA7B07Ad641a3E),
deployed in block 12235193.

| Step                                                       | Transaction                                                                                                             | Gas    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| Deploy `HushDuel`                                          | [0x2223b651…8dd785](https://sepolia.etherscan.io/tx/0x2223b651331c8de68450be84ada338b9e10faa4a19813dc8fae39ba7858dd785) | 21.2 M |
| `startBotGame` (duel #3: both hands + encrypted bot plan)  | [0x0b4c01aa…832f18](https://sepolia.etherscan.io/tx/0x0b4c01aa20587026c54bab6d5e772b93619242c1f98762aa92c8dcf169832f18) | 8.2 M  |
| `peek` at bot tier 5 (encrypted index), user-decrypted: 9  | [0xa9b967e0…0cd6ac](https://sepolia.etherscan.io/tx/0xa9b967e0d9d461acbf1b7a1f52a58654c2c90cbfc960415213051a51390cd6ac) | 0.80 M |
| `playCard` round 1 (lost)                                  | [0x827b42e9…136012](https://sepolia.etherscan.io/tx/0x827b42e9b03acf32ae3fef4076dc37f789f0f0601474c1767fdfaa973c136012) | 2.9 M  |
| `playCard` round 2 (lost)                                  | [0x4248cb7d…7e7317](https://sepolia.etherscan.io/tx/0x4248cb7d52432e7001123091b34419a0725e78b460f020f1f85fa0c6bb7e7317) | 2.9 M  |
| `playCard` round 3 (won)                                   | [0x17512b95…1ed747](https://sepolia.etherscan.io/tx/0x17512b950dddbb6f031375d5396e53b6b9e8f4b480851490b9b404935d1ed747) | 2.9 M  |
| `playCard` round 4 (won)                                   | [0xa682b244…a4798e](https://sepolia.etherscan.io/tx/0xa682b2446884edae4cb20bd5f7bfd3a149d07101c6bc8b85b537132a6da4798e) | 2.9 M  |
| `playCard` round 5 (won, scores made publicly decryptable) | [0x72ae5ea6…73fe58](https://sepolia.etherscan.io/tx/0x72ae5ea668b811d57692301cefc804e20088cc4202adc5cdf83034b74f73fe58) | 5.5 M  |
| `finalize(12, 3, KMS proof)`: proof checked on-chain       | [0x2c291a48…a10005](https://sepolia.etherscan.io/tx/0x2c291a4827eac1d7c5ad1c5e26b2c8946c8fa829bdc864e51e47054591a10005) | 0.61 M |

What the script checked: the player's hand, user-decrypted through the KMS, was `1 3 5 8 10` (one card per tier); the
peek returned exactly the bot's tier-5 card; after the reveal the bot's cards were publicly decrypted as `4 6 1 7 9`,
and replaying both sides with the reference rules (`shared/rules.ts`) gives `12 : 3`, the same score the contract
accepted with the KMS proof. Duels #1 and #2 on the same contract were aborted test runs (a public RPC node lagged a
block behind; the script now waits for fresh state).

Duel #5 was then played in the public web app in a real browser (Playwright, `npm run e2e:sepolia`): a session key, five
sealed rounds and a peek against the encrypted bot, reveal, final `9 : 6` verified on-chain
([finalize tx](https://sepolia.etherscan.io/tx/0x1f67683efbaf9e9081e1ed964cab6b06122aa6be05707585005bb93696518072)). All
five checks passed: Sepolia network, score verified on-chain, replay matches, private peek, zero page errors. That run
is the demo video; `scripts/edit-demo.py` fast-forwards the spans where the app waits for Sepolia (marked on screen) and
writes English subtitles.

## Repository layout

```
contracts/HushDuel.sol        the game (FHEVM Solidity, @fhevm/solidity)
test/HushDuel.ts              15 tests on the FHEVM mock (rules, ACL, randomness, reveal, PvP, timeouts, peek)
test/HushDuelSepolia.ts       end-to-end duel on Sepolia through the real relayer and KMS
e2e/local-duel.cjs            browser end-to-end test (Playwright) against a local FHEVM mock node
deploy/deploy.ts              hardhat-deploy script
frontend/                     React + Vite app (static, GitHub Pages)
shared/rules.ts               pure rules + deduction engine shared by tests and app
frontend/src/chain.ts         wallets, relayer SDK: encrypt, user decrypt, public decrypt
scripts/export-frontend.js    copies ABI and Sepolia address into the app after compile
```

Based on the official [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (`@fhevm/solidity`
0.11.1, `@fhevm/hardhat-plugin` 0.4.2). The web app uses `@zama-fhe/relayer-sdk` 0.4.5 from Zama's CDN.

## Run it

Requirements: Node 20+ (22 recommended).

```bash
npm install
npm run compile
npm test                       # 15 tests on the FHEVM mock
```

Sepolia:

```bash
# put a funded testnet key in keys/deployer.json  ({"privateKey":"0x..."}) - this folder is gitignored
# or export PRIVATE_KEY=0x...   Optional: export SEPOLIA_RPC_URL=...
npx hardhat deploy --network sepolia
npm run compile                # also copies the new address into frontend/src/deployment.json
npm run play:sepolia           # plays a full duel against the bot on Sepolia and verifies the result
```

### Local rehearsal (no testnet ETH needed)

The same contract and the same web app also run against a local `hardhat node` with Zama's FHEVM mock engine (mock
coprocessor and mock KMS from `@fhevm/hardhat-plugin`; the browser uses `MockFhevmInstance` from `@fhevm/mock-utils`, as
in Zama's React template). The app shows "Local FHEVM node (mock)" in the header and funds the session key from the
node's dev account.

```bash
npm run node:local             # terminal 1: FHEVM mock node on :8645, deploys HushDuel at 0x5FbDB231…0aa3
npm run app:local              # terminal 2: http://localhost:5179/hush-duel/
npm run e2e:local              # terminal 3: Playwright plays a full duel in the browser and checks the verified result
```

The browser test plays five sealed rounds and a peek against the encrypted bot, reveals, and asserts that the contract
verified the final score, that the public replay of every card gives the same score, and that the page logged no errors.
`REC_DIR=./rec npm run e2e:local` records the run as a 1080p video with captions (that is how the demo footage was
made).

Browser end-to-end on Sepolia (plays in the live site with a funded test key from the gitignored `keys/` folder):

```bash
SESSION_KEY_FILE=keys/session.json npm run e2e:sepolia             # APP_URL=... to test another build
REC_DIR=/tmp/rec SESSION_KEY_FILE=keys/session.json npm run e2e:sepolia   # also records 1080p + timeline.json
python3 scripts/edit-demo.py /tmp/rec/<video>.webm /tmp/rec/timeline.json demo.mp4
```

Web app:

```bash
npm --prefix frontend install
npm --prefix frontend run dev      # http://localhost:5173/hush-duel/
npm --prefix frontend run build    # static files in frontend/dist
```

## How to play (web)

1. Open the app. Choose **Use a session key** (no pop-ups) or **Connect wallet** (MetaMask on Sepolia).
2. A session key needs a little Sepolia ETH: press **Add 0.01 ETH from my wallet** or paste its address into a faucet.
3. **Duel the bot**, or **Challenge a friend** and send the invite link.
4. Pick a card, press **Play face down**. You see only the result of the round. Watch the odds on your opponent's cards
   update. Use **Peek once** when it matters most.
5. After round 5 press **Reveal and verify the result**. The contract checks the KMS proof and records the winner; the
   app replays every card.

## Limits and known trade-offs

- **Latency.** Each move is one Sepolia transaction plus a KMS user decryption, so a round takes roughly 15 to 40
  seconds. A solo duel is about 7 transactions.
- **Small hands.** Tiers keep the deduction readable and the FHE cost low. The ruleset is the point, not the deck size.
- **Leaks by design.** Whether a player has moved, and whether they have peeked, are public. The _outcome_ of each round
  is shared with both players (it has to be), so each player learns as much about the other as the rules allow and
  nothing more.
- **Bot strength.** The bot follows a secret randomized plan biased toward saving high cards. It does not adapt during
  the duel, because adapting would require it to look at outcomes it computes but never decrypts.
- **Timeouts.** In PvP, if your opponent stalls for 30 minutes after you moved, you can claim the duel. A duel where
  neither player moves stays open.
- **Session keys** live in the browser's local storage. They are fine for a testnet game and nothing else.
- **Local mock vs Sepolia.** The local rehearsal uses Zama's mock coprocessor and mock KMS: same contract, same FHE
  calls and ACL rules, but values are not really encrypted there. Real confidentiality comes from the Sepolia deployment
  with Zama's coprocessors and threshold KMS.
- **Not audited.** Experimental code on a testnet.

## License

BSD-3-Clause-Clear, like the Zama template it is based on.
