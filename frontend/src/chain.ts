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

export const CHAIN_ID = 11155111;
export const CONTRACT: string = deployment.address;
export const DEPLOY_BLOCK: number = deployment.deployBlock;
export const RPC_URL: string = (import.meta as any).env?.VITE_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const EXPLORER = "https://sepolia.etherscan.io";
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

/** Sends a little Sepolia ETH from the browser wallet to the session key. */
export async function fundSession(to: string, eth = "0.01") {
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
  const eip712 = fhe.createEIP712(kp.publicKey, [CONTRACT], start, days);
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

/** User decryption through the KMS: values come back re-encrypted to a key only this browser holds. */
export async function userDecrypt(acc: Account, handles: string[], label: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const todo = [...new Set(handles.filter((h) => h && h !== ZeroHash && !clearCache.has(h)))];
  if (todo.length) {
    const fhe = await getFhe();
    const auth = await decryptAuth(acc);
    const res = await fhe.userDecrypt(
      todo.map((handle) => ({ handle, contractAddress: CONTRACT })),
      auth.privateKey,
      auth.publicKey,
      auth.signature.replace("0x", ""),
      [CONTRACT],
      acc.address,
      auth.start,
      auth.days,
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
  const res = await fhe.publicDecrypt(handles);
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
