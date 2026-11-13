// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Hush Duel
/// @notice A five-round card duel where nobody ever sees the cards: not the opponent, not the
///         chain, not the server (there is none). Hands are dealt with on-chain encrypted
///         randomness, moves are encrypted, every round is resolved homomorphically, and each
///         player only learns *who* won a round, never *which card* beat them. Everything is
///         publicly decrypted and verified on-chain only once the duel is over.
/// @dev    Rules
///         - Each hand has one card per tier. Tier t (0..4) holds either 2t+1 or 2t+2, decided by
///           an encrypted coin flip, so hands are always balanced but never fully known.
///         - Round r (0..4) is worth r+1 points. Both players play one card face down.
///           The higher card takes the pot. A tie carries the pot to the next round.
///         - Playing a card you already used (or an invalid tier) silently plays a 0.
///           The contract cannot revert on encrypted conditions, so the rule is enforced with FHE.
///         - Once per duel a player may "peek": the contract grants them, and only them,
///           decryption rights on one opponent card picked with an *encrypted* tier index,
///           so even the opponent does not learn which card was seen.
///         - Solo mode: a bot whose hand and whole play plan are generated and stored encrypted.
///
///         This project is not audited, endorsed or operated by Zama. Use at your own risk.
contract HushDuel is ZamaEthereumConfig {
    // ------------------------------------------------------------------------------------------
    // Constants
    // ------------------------------------------------------------------------------------------

    uint8 public constant TIERS = 5;
    uint8 public constant ROUNDS = 5;
    /// @notice Sentinel address used as the second seat of a solo game.
    address public constant BOT = address(0xB0B);
    /// @notice How long a PvP player may stall before the opponent who already moved can claim the win.
    uint64 public constant MOVE_TIMEOUT = 30 minutes;
    /// @notice Bot plan: per-tier bias added to a random 0..15 key. Higher tiers tend to be kept
    ///         for later (more valuable) rounds, but the order stays secret and random.
    uint8 internal constant BOT_TIER_BIAS = 3;

    uint8 internal constant NO_WINNER = 255;
    uint8 internal constant DRAW = 2;

    // ------------------------------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------------------------------

    enum Status {
        None,
        Open, // waiting for an opponent
        Active, // rounds being played
        Revealing, // all rounds played, scores marked publicly decryptable, waiting for proof
        Finished, // scores verified on-chain with the KMS proof
        Forfeited, // a player timed out
        Cancelled // creator cancelled before anyone joined
    }

    struct Game {
        address[2] players; // seat 0 = creator, seat 1 = opponent or BOT
        bool vsBot;
        Status status;
        uint8 round; // current round index (0..4), 5 once all rounds are resolved
        uint8 movedMask; // bit s set when seat s already played in the current round
        uint8 peekMask; // bit s set when seat s already used its peek
        uint8 winner; // 0 or 1 = seat, 2 = draw, 255 = none yet
        uint8[2] finalScore; // clear scores, set by finalize()
        uint64 createdAt;
        uint64 lastActionAt;
    }

    /// @dev All encrypted state of a game. Never readable in clear by anyone without an ACL grant.
    struct Secrets {
        euint8[5][2] hand; // card value per seat and tier
        ebool[5][2] used; // has seat s already played tier t (players only; the bot follows a plan)
        euint8[5][2] played; // card value played per seat and round (0 = invalid / replayed card)
        euint8[5] outcome; // per round: 0 tie, 1 seat 0 won, 2 seat 1 won
        euint8[2] score; // running encrypted score per seat
        euint8 carry; // encrypted pot carried over by ties
        euint8[2] peek; // the opponent card value each seat peeked at (if any)
    }

    struct Stats {
        uint32 wins;
        uint32 losses;
        uint32 draws;
        uint32 botWins;
        uint32 botLosses;
        uint32 botDraws;
    }

    // ------------------------------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------------------------------

    uint256 public gameCount;
    mapping(uint256 gameId => Game game) private _games;
    mapping(uint256 gameId => Secrets secrets) private _secrets;
    mapping(address player => uint256[] gameIds) private _gamesOf;
    mapping(address player => Stats record) public stats;
    address[] private _players;
    mapping(address player => bool seen) private _known;

    // ------------------------------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------------------------------

    event GameCreated(uint256 indexed gameId, address indexed creator, address indexed invited, bool vsBot);
    event GameJoined(uint256 indexed gameId, address indexed opponent);
    event CardPlayed(uint256 indexed gameId, uint8 indexed seat, uint8 round);
    event RoundResolved(uint256 indexed gameId, uint8 round);
    event Peeked(uint256 indexed gameId, uint8 indexed seat);
    event RevealReady(uint256 indexed gameId, bytes32 score0Handle, bytes32 score1Handle);
    event GameFinished(uint256 indexed gameId, uint8 winner, uint8 score0, uint8 score1);
    event GameForfeited(uint256 indexed gameId, uint8 winner);
    event GameCancelled(uint256 indexed gameId);

    // ------------------------------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------------------------------

    error WrongStatus(Status expected, Status actual);
    error NotAPlayer();
    error NotInvited();
    error CannotPlaySelf();
    error AlreadyMoved();
    error PeekAlreadyUsed();
    error TimeoutNotReached();
    error NothingToClaim();
    error NotCreator();
    error InvalidOpponent();

    // ------------------------------------------------------------------------------------------
    // Game creation
    // ------------------------------------------------------------------------------------------

    /// @notice Start a solo duel against the encrypted bot. Deals both hands and the bot's secret plan.
    function startBotGame() external returns (uint256 gameId) {
        gameId = _newGame(msg.sender, BOT, true);
        Game storage g = _games[gameId];
        Secrets storage s = _secrets[gameId];

        _dealHand(s, 0, msg.sender);
        _dealHand(s, 1, BOT);
        _planBot(s);
        _initScores(s, g);

        g.status = Status.Active;
        g.lastActionAt = uint64(block.timestamp);
        emit GameCreated(gameId, msg.sender, BOT, true);
    }

    /// @notice Open a PvP duel. Pass address(0) for an open invite anyone can join.
    function createGame(address invited) external returns (uint256 gameId) {
        if (invited == msg.sender) revert CannotPlaySelf();
        if (invited == BOT) revert InvalidOpponent();
        gameId = _newGame(msg.sender, invited, false);
        _dealHand(_secrets[gameId], 0, msg.sender);
        _games[gameId].status = Status.Open;
        emit GameCreated(gameId, msg.sender, invited, false);
    }

    /// @notice Join an open (or personally addressed) PvP duel. Deals your secret hand.
    function joinGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Open);
        if (g.players[0] == msg.sender) revert CannotPlaySelf();
        if (g.players[1] != address(0) && g.players[1] != msg.sender) revert NotInvited();

        g.players[1] = msg.sender;
        _track(msg.sender, gameId);

        Secrets storage s = _secrets[gameId];
        _dealHand(s, 1, msg.sender);
        _initScores(s, g);

        g.status = Status.Active;
        g.lastActionAt = uint64(block.timestamp);
        emit GameJoined(gameId, msg.sender);
    }

    /// @notice The creator may cancel an open game nobody joined yet.
    function cancelGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Open);
        if (g.players[0] != msg.sender) revert NotCreator();
        g.status = Status.Cancelled;
        emit GameCancelled(gameId);
    }

    // ------------------------------------------------------------------------------------------
    // Playing
    // ------------------------------------------------------------------------------------------

    /// @notice Play one card face down, identified by its encrypted tier index (0..4).
    /// @dev The tier stays encrypted: observers cannot tell which card was played, and the
    ///      contract enforces "each card once" homomorphically (a replayed card counts as 0).
    function playCard(uint256 gameId, externalEuint8 encTier, bytes calldata inputProof) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Active);
        uint8 seat = _seatOf(g, msg.sender);
        if (g.movedMask & (uint8(1) << seat) != 0) revert AlreadyMoved();

        Secrets storage s = _secrets[gameId];
        euint8 tier = FHE.fromExternal(encTier, inputProof);
        euint8 zero = FHE.asEuint8(0);

        euint8 value = zero;
        ebool replay = FHE.asEbool(false);
        for (uint8 t = 0; t < TIERS; ++t) {
            ebool hit = FHE.eq(tier, t);
            value = FHE.select(hit, s.hand[seat][t], value);
            replay = FHE.or(replay, FHE.and(hit, s.used[seat][t]));
            ebool nowUsed = FHE.or(s.used[seat][t], hit);
            FHE.allowThis(nowUsed);
            s.used[seat][t] = nowUsed;
        }
        value = FHE.select(replay, zero, value);

        uint8 r = g.round;
        s.played[seat][r] = value;
        FHE.allowThis(value);
        FHE.allow(value, msg.sender);

        g.movedMask |= uint8(1) << seat;
        g.lastActionAt = uint64(block.timestamp);
        emit CardPlayed(gameId, seat, r);

        if (g.vsBot || g.movedMask == 3) {
            _resolveRound(gameId, g, s);
        }
    }

    /// @notice Once per duel: secretly look at one opponent card. The tier is encrypted, so the
    ///         opponent only learns that you peeked, not what you saw.
    function peek(uint256 gameId, externalEuint8 encTier, bytes calldata inputProof) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Active);
        uint8 seat = _seatOf(g, msg.sender);
        if (g.peekMask & (uint8(1) << seat) != 0) revert PeekAlreadyUsed();

        Secrets storage s = _secrets[gameId];
        euint8 tier = FHE.fromExternal(encTier, inputProof);
        uint8 other = 1 - seat;

        euint8 seen = FHE.asEuint8(0);
        for (uint8 t = 0; t < TIERS; ++t) {
            seen = FHE.select(FHE.eq(tier, t), s.hand[other][t], seen);
        }
        FHE.allowThis(seen);
        FHE.allow(seen, msg.sender);
        s.peek[seat] = seen;

        g.peekMask |= uint8(1) << seat;
        emit Peeked(gameId, seat);
    }

    /// @notice Submit the KMS-signed public decryption of both final scores. Anyone may call it.
    /// @param clearScore0 decrypted score of seat 0
    /// @param clearScore1 decrypted score of seat 1
    /// @param decryptionProof proof returned by the relayer `publicDecrypt` for [score0, score1]
    function finalize(uint256 gameId, uint8 clearScore0, uint8 clearScore1, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Revealing);
        Secrets storage s = _secrets[gameId];

        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(s.score[0]);
        handles[1] = FHE.toBytes32(s.score[1]);
        FHE.checkSignatures(handles, abi.encode(clearScore0, clearScore1), decryptionProof);

        g.finalScore = [clearScore0, clearScore1];
        uint8 w = clearScore0 > clearScore1 ? 0 : (clearScore1 > clearScore0 ? 1 : DRAW);
        g.winner = w;
        g.status = Status.Finished;
        _recordResult(g, w);
        emit GameFinished(gameId, w, clearScore0, clearScore1);
    }

    /// @notice PvP only: if you already played this round and your opponent stalls for longer
    ///         than MOVE_TIMEOUT, claim the duel.
    function claimTimeout(uint256 gameId) external {
        Game storage g = _games[gameId];
        _requireStatus(g, Status.Active);
        if (g.vsBot) revert NothingToClaim();
        uint8 seat = _seatOf(g, msg.sender);
        uint8 mine = uint8(1) << seat;
        if (g.movedMask != mine) revert NothingToClaim();
        if (block.timestamp <= g.lastActionAt + MOVE_TIMEOUT) revert TimeoutNotReached();

        g.status = Status.Forfeited;
        g.winner = seat;
        _recordResult(g, seat);
        emit GameForfeited(gameId, seat);
    }

    // ------------------------------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------------------------------

    function getGame(uint256 gameId) external view returns (Game memory) {
        return _games[gameId];
    }

    /// @notice Encrypted hand handles of a seat. Only the owner can user-decrypt them during play;
    ///         they become publicly decryptable once the duel is over.
    function getHand(uint256 gameId, uint8 seat) external view returns (euint8[5] memory) {
        return _secrets[gameId].hand[seat];
    }

    function getPlayed(uint256 gameId, uint8 seat) external view returns (euint8[5] memory) {
        return _secrets[gameId].played[seat];
    }

    /// @notice Encrypted round outcomes (0 tie, 1 seat 0, 2 seat 1). Decryptable by the two players only.
    function getOutcomes(uint256 gameId) external view returns (euint8[5] memory) {
        return _secrets[gameId].outcome;
    }

    function getScores(uint256 gameId) external view returns (euint8[2] memory) {
        return _secrets[gameId].score;
    }

    function getPeek(uint256 gameId, uint8 seat) external view returns (euint8) {
        return _secrets[gameId].peek[seat];
    }

    function gamesOf(address player) external view returns (uint256[] memory) {
        return _gamesOf[player];
    }

    function playerCount() external view returns (uint256) {
        return _players.length;
    }

    function playersPage(uint256 offset, uint256 limit) external view returns (address[] memory page) {
        uint256 n = _players.length;
        if (offset >= n) return new address[](0);
        uint256 end = offset + limit > n ? n : offset + limit;
        page = new address[](end - offset);
        for (uint256 i = offset; i < end; ++i) page[i - offset] = _players[i];
    }

    // ------------------------------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------------------------------

    function _newGame(address creator, address opponent, bool vsBot) internal returns (uint256 gameId) {
        gameId = ++gameCount;
        Game storage g = _games[gameId];
        g.players = [creator, opponent];
        g.vsBot = vsBot;
        g.winner = NO_WINNER;
        g.createdAt = uint64(block.timestamp);
        _track(creator, gameId);
    }

    function _track(address player, uint256 gameId) internal {
        _gamesOf[player].push(gameId);
        if (!_known[player]) {
            _known[player] = true;
            _players.push(player);
        }
    }

    /// @dev One encrypted coin flip per tier: tier t becomes 2t+1 or 2t+2.
    function _dealHand(Secrets storage s, uint8 seat, address owner) internal {
        ebool unused = FHE.asEbool(false);
        for (uint8 t = 0; t < TIERS; ++t) {
            euint8 card = FHE.add(FHE.asEuint8(FHE.randEbool()), 2 * t + 1);
            FHE.allowThis(card);
            if (owner != BOT) FHE.allow(card, owner);
            s.hand[seat][t] = card;
            if (owner != BOT) {
                FHE.allowThis(unused);
                s.used[seat][t] = unused;
            }
        }
    }

    /// @dev Builds the bot's secret play order fully under encryption.
    ///      key_t = (rand(0..15) + BIAS*t) * 8 + t   (distinct, fits in 8 bits)
    ///      rank_t = #{u : key_u < key_t}            (a permutation of 0..4)
    ///      bot plays in round r the card whose rank is r.
    function _planBot(Secrets storage s) internal {
        euint8[5] memory key;
        euint8[5] memory rank;
        euint8 zero = FHE.asEuint8(0);
        for (uint8 t = 0; t < TIERS; ++t) {
            euint8 k = FHE.add(FHE.randEuint8(16), BOT_TIER_BIAS * t);
            key[t] = FHE.add(FHE.shl(k, 3), t);
            rank[t] = zero;
        }
        for (uint8 a = 0; a < TIERS; ++a) {
            for (uint8 b = a + 1; b < TIERS; ++b) {
                ebool aFirst = FHE.lt(key[a], key[b]);
                rank[b] = FHE.add(rank[b], FHE.asEuint8(aFirst));
                rank[a] = FHE.add(rank[a], FHE.asEuint8(FHE.not(aFirst)));
            }
        }
        for (uint8 r = 0; r < ROUNDS; ++r) {
            euint8 v = zero;
            for (uint8 t = 0; t < TIERS; ++t) {
                v = FHE.select(FHE.eq(rank[t], r), s.hand[1][t], v);
            }
            FHE.allowThis(v);
            s.played[1][r] = v;
        }
    }

    function _initScores(Secrets storage s, Game storage g) internal {
        euint8 zero = FHE.asEuint8(0);
        FHE.allowThis(zero);
        _allowPlayers(zero, g);
        s.score[0] = zero;
        s.score[1] = zero;
        s.carry = zero;
    }

    /// @dev Encrypted round resolution. Only "who won" is shared, and only with the two players.
    function _resolveRound(uint256 gameId, Game storage g, Secrets storage s) internal {
        uint8 r = g.round;
        euint8 a = s.played[0][r];
        euint8 b = s.played[1][r];
        euint8 zero = FHE.asEuint8(0);

        ebool aWins = FHE.gt(a, b);
        ebool bWins = FHE.gt(b, a);
        euint8 pot = FHE.add(s.carry, r + 1);

        euint8 score0 = FHE.add(s.score[0], FHE.select(aWins, pot, zero));
        euint8 score1 = FHE.add(s.score[1], FHE.select(bWins, pot, zero));
        euint8 carry = FHE.select(FHE.or(aWins, bWins), zero, pot);
        euint8 outcome = FHE.select(aWins, FHE.asEuint8(1), FHE.select(bWins, FHE.asEuint8(2), zero));

        FHE.allowThis(score0);
        FHE.allowThis(score1);
        FHE.allowThis(carry);
        FHE.allowThis(outcome);
        _allowPlayers(score0, g);
        _allowPlayers(score1, g);
        _allowPlayers(outcome, g);

        s.score[0] = score0;
        s.score[1] = score1;
        s.carry = carry;
        s.outcome[r] = outcome;

        g.round = r + 1;
        g.movedMask = 0;
        emit RoundResolved(gameId, r);

        if (g.round == ROUNDS) _beginReveal(gameId, g, s);
    }

    /// @dev The duel is over: everything becomes publicly decryptable so anyone can verify it.
    function _beginReveal(uint256 gameId, Game storage g, Secrets storage s) internal {
        g.status = Status.Revealing;
        FHE.makePubliclyDecryptable(s.score[0]);
        FHE.makePubliclyDecryptable(s.score[1]);
        for (uint8 seat = 0; seat < 2; ++seat) {
            for (uint8 i = 0; i < 5; ++i) {
                FHE.makePubliclyDecryptable(s.hand[seat][i]);
                FHE.makePubliclyDecryptable(s.played[seat][i]);
            }
        }
        emit RevealReady(gameId, FHE.toBytes32(s.score[0]), FHE.toBytes32(s.score[1]));
    }

    function _allowPlayers(euint8 v, Game storage g) internal {
        FHE.allow(v, g.players[0]);
        if (!g.vsBot) FHE.allow(v, g.players[1]);
    }

    function _recordResult(Game storage g, uint8 w) internal {
        address p0 = g.players[0];
        if (g.vsBot) {
            if (w == 0) ++stats[p0].botWins;
            else if (w == 1) ++stats[p0].botLosses;
            else ++stats[p0].botDraws;
            return;
        }
        address p1 = g.players[1];
        if (w == DRAW) {
            ++stats[p0].draws;
            ++stats[p1].draws;
        } else {
            address winner = g.players[w];
            address loser = g.players[1 - w];
            ++stats[winner].wins;
            ++stats[loser].losses;
        }
    }

    function _seatOf(Game storage g, address who) internal view returns (uint8) {
        if (g.players[0] == who) return 0;
        if (g.players[1] == who && !g.vsBot) return 1;
        revert NotAPlayer();
    }

    function _requireStatus(Game storage g, Status expected) internal view {
        if (g.status != expected) revert WrongStatus(expected, g.status);
    }
}
