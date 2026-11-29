// Wallets, contract access and the Zama relayer SDK (encryption + user/public decryption).
import { BrowserProvider, Contract, JsonRpcProvider, Signer, Wallet, ZeroHash, hexlify, parseEther } from "ethers";

import abi from "./abi.json";
import deployment from "./deployment.json";
import { log } from "./log";

declare global {
  interface Window {
    relayerSDK: any; // UMD build of @zama-fhe/relayer-sdk, loaded in index.html
    ethereum?: any;
  }
}

const ENV: Record<string, string | undefined> = (import.meta as any).env ?? {};

/**
 * LOCAL = the app talks to a local `npx hardhat node` running Zama's FHEVM mock (same contract, same FHE calls,
 * mock coprocessor and mock KMS). Used for offline rehearsal, browser tests and screen recordings.
 * The public site is always built for Sepolia.
 */
export const LOCAL = (import.meta as any).env.VITE_NETWORK === "local"; // folded at build time
export const CHAIN_ID = LOCAL ? 31337 : 11155111;
export const NET_LABEL = LOCAL ? "Local FHEVM node (mock)" : "Sepolia testnet";
export const CONTRACT: string = ENV.VITE_CONTRACT || deployment.address;
export const DEPLOY_BLOCK: number = LOCAL ? 0 : deployment.deployBlock;
export const RPC_URL: string =
  ENV.VITE_RPC_URL || (LOCAL ? "http://127.0.0.1:8545" : "https://ethereum-sepolia-rpc.publicnode.com");
export const EXPLORER = LOCAL ? "" : "https://sepolia.etherscan.io";
export const BOT = "0x0000000000000000000000000000000000000B0B";

export const readProvider = new JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
export const reader = new Contract(CONTRACT, abi, readProvider);

export type WalletMode = "injected" | "session";
export interface Account {
  mode: WalletMode;
  address: string;
  signer: Signer;
}

// ---------------------------------------------------------------------------------- wallets

const SESSION_KEY = "hush.sessionKey.v1";

function safeGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function safeSet(k: string, v: string | null) {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: the session just won't persist */
  }
}

/** A throwaway Sepolia key kept in this browser, so moves need no wallet pop-ups. Testnet only. */
export function sessionAccount(): Account {
  let pk = safeGet(SESSION_KEY);
  if (!pk) {
    pk = Wallet.createRandom().privateKey;
    safeSet(SESSION_KEY, pk);
  }
  const w = new Wallet(pk, readProvider);
  return { mode: "session", address: w.address, signer: w };
}

export function hasSessionKey() {
  return !!safeGet(SESSION_KEY);
}

export function forgetSessionKey() {
  safeSet(SESSION_KEY, null);
}

export async function injectedAccount(): Promise<Account> {
  if (!window.ethereum) throw new Error("No browser wallet found. Install MetaMask or use a session key.");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  const hexId = "0x" + CHAIN_ID.toString(16);
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
  } catch (e: any) {
    if (e?.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: hexId,
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: [RPC_URL],
            blockExplorerUrls: [EXPLORER],
          },
        ],
      });
    } else throw e;
  }
  const provider = new BrowserProvider(window.ethereum);
  const signer = await provider.getSigner();
  return { mode: "injected", address: await signer.getAddress(), signer };
}

/** Sends a little Sepolia ETH from the browser wallet to the session key (local mode: from the node's dev account). */
export async function fundSession(to: string, eth = "0.01") {
  if (LOCAL) {
    const dev = await readProvider.getSigner(0);
    const tx = await dev.sendTransaction({ to, value: parseEther("10") });
    log({ kind: "tx", text: "Local node: funded the session key with test ETH", hash: tx.hash });
    await tx.wait();
    return;
  }
  const from = await injectedAccount();
  const tx = await from.signer.sendTransaction({ to, value: parseEther(eth) });
  log({ kind: "tx", text: `Funding session key with ${eth} ETH`, hash: tx.hash });
  await tx.wait();
}

export function writer(acc: Account) {
  return new Contract(CONTRACT, abi, acc.signer);
}

// ---------------------------------------------------------------------------------- FHE

let fhePromise: Promise<any> | null = null;

export function getFhe(): Promise<any> {
  if (!fhePromise) {
    fhePromise = (async () => {
      if (LOCAL) return createLocalMockInstance();
      const sdk = window.relayerSDK;
      if (!sdk) throw new Error("Zama relayer SDK did not load. Check your connection and reload.");
      await sdk.initSDK();
      const inst = await sdk.createInstance({ ...sdk.SepoliaConfig, network: RPC_URL });
      log({ kind: "info", text: "Loaded the network FHE public key from the Zama relayer" });
      return inst;
    })();
    fhePromise.catch(() => (fhePromise = null));
  }
  return fhePromise;
}

/** FHEVM mock instance against a local hardhat node (official @fhevm/mock-utils, as in Zama's react template). */
async function createLocalMockInstance() {
  await window.relayerSDK?.initSDK(); // WASM for the KMS keypair helpers the mock borrows
  const { MockFhevmInstance, contracts } = await import("@fhevm/mock-utils");
  const meta = await readProvider.send("fhevm_relayer_metadata", []);
  const kms = await contracts.KMSVerifier.create(readProvider as any, meta.KMSVerifierAddress);
  const iv = await contracts.InputVerifier.create(readProvider as any, meta.InputVerifierAddress);
  const inst: any = await MockFhevmInstance.create(
    readProvider as any,
    readProvider as any,
    {
      aclContractAddress: meta.ACLAddress,
      chainId: CHAIN_ID,
      gatewayChainId: Number(kms.gatewayChainId),
      inputVerifierContractAddress: meta.InputVerifierAddress,
      kmsContractAddress: meta.KMSVerifierAddress,
      verifyingContractAddressDecryption: kms.gatewayDecryptionAddress,
      verifyingContractAddressInputVerification: iv.gatewayInputVerificationAddress,
    } as any,
    { inputVerifierProperties: iv.inputVerifierProperties, kmsVerifierProperties: kms.kmsVerifierProperties },
  );
  log({ kind: "info", text: "Local mode: FHEVM mock instance connected to the hardhat node" });
  // The mock takes numbers where the relayer SDK accepts strings.
  const createEIP712 = inst.createEIP712.bind(inst);
  const userDecrypt = inst.userDecrypt.bind(inst);
  inst.createEIP712 = (pk: string, addrs: string[], start: any, days: any) =>
    createEIP712(pk, addrs, Number(start), Number(days));
  inst.userDecrypt = (
    h: any,
    sk: string,
    pk: string,
    sig: string,
    addrs: string[],
    user: string,
    start: any,
    days: any,
  ) => userDecrypt(h, sk, pk, sig, addrs, user, Number(start), Number(days));
  return inst;
}

/** Encrypts a card tier (0..4) client-side. Only the ciphertext and its ZK proof leave the browser. */
export async function encryptTier(acc: Account, tier: number) {
  const fhe = await getFhe();
  const input = fhe.createEncryptedInput(CONTRACT, acc.address);
  input.add8(tier);
  const { handles, inputProof } = await input.encrypt();
  const handle = hexlify(handles[0]);
  log({ kind: "fhe", text: `Encrypted your choice in the browser`, handle });
  return { handle, proof: hexlify(inputProof) };
}

interface DecryptAuth {
  publicKey: string;
  privateKey: string;
  signature: string;
  start: string;
  days: string;
}

const authCache = new Map<string, DecryptAuth>();
const authPending = new Map<string, Promise<DecryptAuth>>();

/** One EIP-712 signature authorises user decryption for this contract for a day (never asked twice at once). */
function decryptAuth(acc: Account): Promise<DecryptAuth> {
  const k = acc.address.toLowerCase();
  if (!authPending.has(k)) {
    const p = decryptAuthOnce(acc).finally(() => authPending.delete(k));
    authPending.set(k, p);
  }
  return authPending.get(k)!;
}

async function decryptAuthOnce(acc: Account): Promise<DecryptAuth> {
  const key = `hush.auth.v1.${acc.address}.${CONTRACT}`.toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  const cached = authCache.get(key) ?? (safeGet(key) ? (JSON.parse(safeGet(key)!) as DecryptAuth) : null);
  if (cached && Number(cached.start) + Number(cached.days) * 86400 > now + 300) {
    authCache.set(key, cached);
    return cached;
  }
  const fhe = await getFhe();
  const kp = fhe.generateKeypair();
  const start = String(now - 60);
  const days = "1";
  // relayer-sdk 0.4.x validates these as numbers (strings throw InvalidTypeError).
  const eip712 = fhe.createEIP712(kp.publicKey, [CONTRACT], Number(start), Number(days));
  log({ kind: "info", text: "Sign once to let only you decrypt your cards for 24 h" });
  const signature = await acc.signer.signTypedData(
    eip712.domain,
    { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
    eip712.message,
  );
  const auth = { publicKey: kp.publicKey, privateKey: kp.privateKey, signature, start, days };
  authCache.set(key, auth);
  safeSet(key, JSON.stringify(auth));
  return auth;
}

const clearCache = new Map<string, number>();

/**
 * Public RPCs are load-balanced. The relayer SDK checks ACL grants through the RPC, so a grant made by the
 * transaction we just mined can look missing for a block or two. Retry those (and only those) briefly.
 */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const m = String(e?.message ?? e);
      if (i >= 8 || !/not authorized|not allowed|not initialized|is not publicly decryptable/i.test(m)) throw e;
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
}

// The local mock node cannot serve overlapping decryption requests (it parses coprocessor events in order),
// so in LOCAL mode decryptions run one at a time. The real relayer on Sepolia handles them in parallel.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  if (!LOCAL) return withRetry(fn);
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** User decryption through the KMS: values come back re-encrypted to a key only this browser holds. */
export async function userDecrypt(acc: Account, handles: string[], label: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const todo = [...new Set(handles.filter((h) => h && h !== ZeroHash && !clearCache.has(h)))];
  if (todo.length) {
    const fhe = await getFhe();
    const auth = await decryptAuth(acc);
    const res: any = await serial(() =>
      fhe.userDecrypt(
        todo.map((handle) => ({ handle, contractAddress: CONTRACT })),
        auth.privateKey,
        auth.publicKey,
        auth.signature.replace("0x", ""),
        [CONTRACT],
        acc.address,
        Number(auth.start),
        Number(auth.days),
      ),
    );
    for (const h of todo) clearCache.set(h, Number(res[h]));
    log({
      kind: "fhe",
      text: `Decrypted ${label} for your eyes only (${todo.length} value${todo.length > 1 ? "s" : ""})`,
    });
  }
  for (const h of handles) if (clearCache.has(h)) out[h] = clearCache.get(h)!;
  return out;
}

/** Public decryption: anyone can do it once the contract marked the values publicly decryptable. */
export async function publicDecrypt(handles: string[]) {
  const fhe = await getFhe();
  const res: any = await serial(() => fhe.publicDecrypt(handles));
  const values: Record<string, number> = {};
  for (const h of handles) values[h] = Number(res.clearValues[h]);
  return { values, proof: res.decryptionProof as string };
}

export function short(x: string, n = 4) {
  return x ? `${x.slice(0, 2 + n)}…${x.slice(-n)}` : "";
}

export function friendlyError(e: any): string {
  const name = e?.revert?.name as string | undefined;
  const known: Record<string, string> = {
    AlreadyMoved: "You already played this round. Waiting for your opponent.",
    PeekAlreadyUsed: "You already used your peek in this duel.",
    NotInvited: "This duel was created for a different address.",
    CannotPlaySelf: "You cannot join your own duel. Share the link with a friend.",
    WrongStatus: "The duel moved on. Refreshing.",
    TimeoutNotReached: "Your opponent still has time to move.",
    NotAPlayer: "This account is not seated in this duel.",
  };
  if (name && known[name]) return known[name];
  const m = e?.shortMessage || e?.reason || e?.info?.error?.message || e?.message || String(e);
  if (/insufficient funds/i.test(m)) return "This account has no Sepolia ETH for gas. Fund it, then try again.";
  if (/user rejected|denied/i.test(m)) return "You cancelled the request in your wallet.";
  if (/AlreadyMoved/.test(m)) return "You already played this round. Waiting for your opponent.";
  if (/PeekAlreadyUsed/.test(m)) return "You already used your peek in this duel.";
  return m.length > 220 ? m.slice(0, 220) + "…" : m;
}
