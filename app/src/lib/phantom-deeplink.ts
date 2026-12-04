import bs58 from "bs58";
import nacl from "tweetnacl";
import {
  BaseWalletAdapter,
  WalletReadyState,
  type SendTransactionOptions,
  type SupportedTransactionVersions,
  type TransactionOrVersionedTransaction,
  type WalletName,
} from "@solana/wallet-adapter-base";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import {
  PublicKey,
  Transaction,
  type Connection,
  type TransactionInstruction,
  type TransactionSignature,
} from "@solana/web3.js";
import { reportClientDiag } from "@/lib/client-diag";
import { ConfirmedTransactionError } from "@/lib/errors";
import {
  MWA_AUTH_CACHE_KEY,
  VERITAS_MWA_IDENTITY,
  WALLET_NAME_STORAGE_KEY,
} from "@/lib/mwa";
import { CONFIRM_POLL_INTERVAL_MS, DEFAULT_PRE_SIGN_RPC_TIMEOUT_MS } from "@/lib/send";
import type { ClusterName } from "@/lib/types";

export const PHANTOM_UL_V1_BASE = "https://phantom.app/ul/v1/";
export const PHANTOM_DEEPLINK_APP_URL = VERITAS_MWA_IDENTITY.uri;
export const PHANTOM_DEEPLINK_WALLET_NAME = "Phantom (Deeplink)" as WalletName<"Phantom (Deeplink)">;

export const PHANTOM_DEEPLINK_KEYPAIR_KEY = "veritas.phantom.deeplink.keypair.v1";
export const PHANTOM_DEEPLINK_SESSION_KEY = "veritas.phantom.deeplink.session.v1";
export const PHANTOM_DEEPLINK_PENDING_KEY = "veritas.phantom.deeplink.pending.v1";

export const PHANTOM_CALLBACK_PARAM_KEYS = [
  "phantom_encryption_public_key",
  "nonce",
  "data",
  "errorCode",
  "errorMessage",
] as const;

export const PHANTOM_CONFIRM_MAX_WAIT_MS = 60_000;
export const PHANTOM_SEND_RPC_TIMEOUT_MS = 20_000;

export type PhantomDeeplinkCluster = "devnet" | "testnet" | "mainnet-beta";

export type PhantomDappKeypair = {
  publicKey: string;
  secretKey: string;
};

export type PhantomDeeplinkSession = {
  version: 1;
  publicKey: string;
  session: string;
  phantomEncryptionPublicKey: string;
  cluster: PhantomDeeplinkCluster;
  connectedAt: number;
};

export type PhantomDeeplinkPendingAction =
  | {
      version: 1;
      kind: "connect";
      id: string;
      cluster: PhantomDeeplinkCluster;
      createdAt: number;
      returnUrl: string;
    }
  | {
      version: 1;
      kind: "signTransaction";
      id: string;
      cluster: PhantomDeeplinkCluster;
      createdAt: number;
      returnUrl: string;
      label: string;
      action?: string;
      marketAddress?: string;
      redirectOnConfirmPath?: string;
      blockhash: string;
      lastValidBlockHeight: number;
      walletPublicKey: string;
    }
  | {
      version: 1;
      kind: "disconnect";
      id: string;
      cluster: PhantomDeeplinkCluster;
      createdAt: number;
      returnUrl: string;
    };

export type PhantomCallbackParams =
  | {
      kind: "error";
      errorCode: string;
      errorMessage: string;
    }
  | {
      kind: "connect";
      phantomEncryptionPublicKey: string;
      nonce: string;
      data: string;
    }
  | {
      kind: "encrypted";
      nonce: string;
      data: string;
    };

export class PhantomDeeplinkError extends Error {
  readonly code?: string;
  constructor(message: string, options?: { code?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PhantomDeeplinkError";
    if (options?.code !== undefined) {
      this.code = options.code;
    }
  }
}

export class PhantomDeeplinkRedirectError extends Error {
  readonly code = "PHANTOM_DEEPLINK_REDIRECT";
  constructor() {
    super("Redirecting to Phantom");
    this.name = "PhantomDeeplinkRedirectError";
  }
}

const PHANTOM_ICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'><rect width='128' height='128' rx='26' fill='#AB9FF2'/><path d='M104.2 66.2c-2.5 23.1-23.1 40.2-49.7 40.2-21.3 0-34.5-11.4-34.5-26.9 0-27.7 23.8-53.9 56.1-53.9 18.6 0 29.8 12.2 28.1 40.6z' fill='#FFFDF8'/><circle cx='57' cy='60' r='6.5' fill='#1C1917'/><circle cx='78' cy='60' r='6.5' fill='#1C1917'/></svg>";
export const PHANTOM_DEEPLINK_ICON = `data:image/svg+xml;utf8,${encodeURIComponent(PHANTOM_ICON_SVG)}`;

const sessionListeners = new Set<() => void>();
let skipNextLocalConnectDiag = false;
let customNavigator: ((url: string) => void) | null = null;

export function subscribePhantomDeeplinkSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function notifyPhantomDeeplinkSessionChange(): void {
  sessionListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* isolate subscriber errors */
    }
  });
}

export function markSkipNextDeeplinkConnectDiag(): void {
  skipNextLocalConnectDiag = true;
}

function consumeSkipNextDeeplinkConnectDiag(): boolean {
  const was = skipNextLocalConnectDiag;
  skipNextLocalConnectDiag = false;
  return was;
}

export function setPhantomDeeplinkNavigator(fn: ((url: string) => void) | null): void {
  customNavigator = fn;
}

export function navigateToPhantomUrl(url: string, override?: (url: string) => void): void {
  if (override) {
    override(url);
    return;
  }
  if (customNavigator) {
    customNavigator(url);
    return;
  }
  if (typeof window !== "undefined" && window.location) {
    window.location.assign(url);
  }
}

function getStorageSafe(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function phantomClusterForCluster(cluster: ClusterName): PhantomDeeplinkCluster {
  switch (cluster) {
    case "mainnet-beta":
      return "mainnet-beta";
    case "testnet":
      return "testnet";
    case "devnet":
    case "localnet":
    default:
      return "devnet";
  }
}

function toNativeUint8Array(bytes: ArrayLike<number>): Uint8Array {
  return Uint8Array.from(bytes);
}

function decodeBase58Bytes(value: string): Uint8Array {
  return toNativeUint8Array(bs58.decode(value));
}

export function generatePhantomDappKeypair(): PhantomDappKeypair {
  const kp = nacl.box.keyPair();
  return {
    publicKey: bs58.encode(kp.publicKey),
    secretKey: bs58.encode(kp.secretKey),
  };
}

export function readPhantomDeeplinkKeypair(): PhantomDappKeypair | null {
  const storage = getStorageSafe();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PHANTOM_DEEPLINK_KEYPAIR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PhantomDappKeypair>;
    if (typeof parsed.publicKey !== "string" || typeof parsed.secretKey !== "string") {
      return null;
    }
    const pubBytes = decodeBase58Bytes(parsed.publicKey);
    const secBytes = decodeBase58Bytes(parsed.secretKey);
    if (
      pubBytes.length !== nacl.box.publicKeyLength ||
      secBytes.length !== nacl.box.secretKeyLength
    ) {
      return null;
    }
    return {
      publicKey: parsed.publicKey,
      secretKey: parsed.secretKey,
    };
  } catch {
    return null;
  }
}

export function savePhantomDeeplinkKeypair(kp: PhantomDappKeypair): void {
  const storage = getStorageSafe();
  if (!storage) {
    throw new PhantomDeeplinkError("Browser storage is unavailable for Phantom deep link", {
      code: "STORAGE_UNAVAILABLE",
    });
  }
  storage.setItem(PHANTOM_DEEPLINK_KEYPAIR_KEY, JSON.stringify(kp));
}

export function getOrCreatePhantomDeeplinkKeypair(): PhantomDappKeypair {
  const existing = readPhantomDeeplinkKeypair();
  if (existing) return existing;
  const fresh = generatePhantomDappKeypair();
  savePhantomDeeplinkKeypair(fresh);
  return fresh;
}

export function readPhantomDeeplinkSession(): PhantomDeeplinkSession | null {
  const storage = getStorageSafe();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PHANTOM_DEEPLINK_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PhantomDeeplinkSession>;
    if (
      parsed.version !== 1 ||
      typeof parsed.publicKey !== "string" ||
      typeof parsed.session !== "string" ||
      !parsed.session ||
      typeof parsed.phantomEncryptionPublicKey !== "string"
    ) {
      return null;
    }
    // Validate Solana public key & Phantom X25519 public key + local dApp keypair presence
    new PublicKey(parsed.publicKey);
    const phantomPub = decodeBase58Bytes(parsed.phantomEncryptionPublicKey);
    if (phantomPub.length !== nacl.box.publicKeyLength) return null;
    if (!readPhantomDeeplinkKeypair()) return null;
    const cluster: PhantomDeeplinkCluster =
      parsed.cluster === "mainnet-beta" || parsed.cluster === "testnet"
        ? parsed.cluster
        : "devnet";
    return {
      version: 1,
      publicKey: parsed.publicKey,
      session: parsed.session,
      phantomEncryptionPublicKey: parsed.phantomEncryptionPublicKey,
      cluster,
      connectedAt: typeof parsed.connectedAt === "number" ? parsed.connectedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function hasStoredPhantomDeeplinkSession(): boolean {
  return readPhantomDeeplinkSession() !== null;
}

export function savePhantomDeeplinkSession(session: PhantomDeeplinkSession): void {
  const storage = getStorageSafe();
  if (!storage) {
    throw new PhantomDeeplinkError("Browser storage is unavailable for Phantom deep link", {
      code: "STORAGE_UNAVAILABLE",
    });
  }
  storage.setItem(PHANTOM_DEEPLINK_SESSION_KEY, JSON.stringify(session));
  notifyPhantomDeeplinkSessionChange();
}

export function readPendingPhantomAction(): PhantomDeeplinkPendingAction | null {
  const storage = getStorageSafe();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PHANTOM_DEEPLINK_PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PhantomDeeplinkPendingAction>;
    if (parsed.version !== 1 || typeof parsed.kind !== "string" || typeof parsed.id !== "string") {
      return null;
    }
    return parsed as PhantomDeeplinkPendingAction;
  } catch {
    return null;
  }
}

export function savePendingPhantomAction(pending: PhantomDeeplinkPendingAction): void {
  const storage = getStorageSafe();
  if (!storage) {
    throw new PhantomDeeplinkError("Browser storage is unavailable for Phantom deep link", {
      code: "STORAGE_UNAVAILABLE",
    });
  }
  storage.setItem(PHANTOM_DEEPLINK_PENDING_KEY, JSON.stringify(pending));
}

export function clearPendingPhantomAction(): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(PHANTOM_DEEPLINK_PENDING_KEY);
  } catch {
    /* ignore storage errors */
  }
}

export function consumePendingPhantomAction(): PhantomDeeplinkPendingAction | null {
  const pending = readPendingPhantomAction();
  clearPendingPhantomAction();
  return pending;
}

export function clearPhantomDeeplinkStorage(): void {
  const storage = getStorageSafe();
  if (storage) {
    try {
      storage.removeItem(PHANTOM_DEEPLINK_SESSION_KEY);
      storage.removeItem(PHANTOM_DEEPLINK_KEYPAIR_KEY);
      storage.removeItem(PHANTOM_DEEPLINK_PENDING_KEY);
    } catch {
      /* ignore storage errors */
    }
  }
  notifyPhantomDeeplinkSessionChange();
}

export function derivePhantomSharedSecret(
  phantomEncryptionPublicKeyBase58: string,
  dappSecretKeyBase58: string
): Uint8Array {
  const phantomPub = decodeBase58Bytes(phantomEncryptionPublicKeyBase58);
  const dappSec = decodeBase58Bytes(dappSecretKeyBase58);
  if (
    phantomPub.length !== nacl.box.publicKeyLength ||
    dappSec.length !== nacl.box.secretKeyLength
  ) {
    throw new PhantomDeeplinkError("Invalid Phantom encryption key length", {
      code: "INVALID_KEY_LENGTH",
    });
  }
  return toNativeUint8Array(nacl.box.before(phantomPub, dappSec));
}

export function encryptPhantomPayload(
  payload: Record<string, unknown>,
  sharedSecret: Uint8Array,
  nonceOverride?: Uint8Array
): { nonce: string; payload: string } {
  const nonceBytes = toNativeUint8Array(nonceOverride ?? nacl.randomBytes(nacl.box.nonceLength));
  if (nonceBytes.length !== nacl.box.nonceLength) {
    throw new PhantomDeeplinkError("Invalid Phantom encryption nonce length", {
      code: "INVALID_NONCE",
    });
  }
  const plaintext = toNativeUint8Array(new TextEncoder().encode(JSON.stringify(payload)));
  const encrypted = nacl.box.after(plaintext, nonceBytes, toNativeUint8Array(sharedSecret));
  return {
    nonce: bs58.encode(nonceBytes),
    payload: bs58.encode(encrypted),
  };
}

export function decryptPhantomPayload<T>(
  dataBase58: string,
  nonceBase58: string,
  sharedSecret: Uint8Array
): T {
  let dataBytes: Uint8Array;
  let nonceBytes: Uint8Array;
  try {
    dataBytes = decodeBase58Bytes(dataBase58);
    nonceBytes = decodeBase58Bytes(nonceBase58);
  } catch (err) {
    throw new PhantomDeeplinkError("Malformed base58 Phantom callback payload", {
      code: "INVALID_ENCODING",
      cause: err,
    });
  }
  if (nonceBytes.length !== nacl.box.nonceLength) {
    throw new PhantomDeeplinkError("Invalid Phantom callback nonce length", {
      code: "INVALID_NONCE",
    });
  }
  const opened = nacl.box.open.after(dataBytes, nonceBytes, toNativeUint8Array(sharedSecret));
  if (!opened) {
    throw new PhantomDeeplinkError("Unable to decrypt Phantom callback payload", {
      code: "DECRYPT_FAILED",
    });
  }
  try {
    return JSON.parse(new TextDecoder().decode(opened)) as T;
  } catch (err) {
    throw new PhantomDeeplinkError("Malformed JSON in Phantom callback payload", {
      code: "INVALID_JSON",
      cause: err,
    });
  }
}

export function stripPhantomCallbackParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of PHANTOM_CALLBACK_PARAM_KEYS) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function extractPhantomCallbackParams(rawUrl: string): PhantomCallbackParams | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const sp = parsed.searchParams;
  const errorCode = sp.get("errorCode");
  const errorMessage = sp.get("errorMessage");
  if (errorCode !== null || errorMessage !== null) {
    return {
      kind: "error",
      errorCode: errorCode ?? "UNKNOWN",
      errorMessage: errorMessage ?? "Phantom request failed",
    };
  }
  const phantomEncryptionPublicKey = sp.get("phantom_encryption_public_key");
  const nonce = sp.get("nonce");
  const data = sp.get("data");
  if (phantomEncryptionPublicKey && nonce && data) {
    return {
      kind: "connect",
      phantomEncryptionPublicKey,
      nonce,
      data,
    };
  }
  if (nonce && data) {
    return {
      kind: "encrypted",
      nonce,
      data,
    };
  }
  return null;
}

export function hasPhantomCallbackParams(rawUrl?: string): boolean {
  const url =
    rawUrl ??
    (typeof window !== "undefined" && window.location?.href ? window.location.href : "");
  if (!url) return false;
  return extractPhantomCallbackParams(url) !== null;
}

export function buildPhantomConnectUrl(params: {
  dappEncryptionPublicKey: string;
  redirectLink: string;
  cluster: PhantomDeeplinkCluster;
  appUrl?: string;
}): string {
  const sp = new URLSearchParams({
    app_url: params.appUrl ?? PHANTOM_DEEPLINK_APP_URL,
    dapp_encryption_public_key: params.dappEncryptionPublicKey,
    redirect_link: params.redirectLink,
    cluster: params.cluster,
  });
  return `${PHANTOM_UL_V1_BASE}connect?${sp.toString()}`;
}

export function buildPhantomSignTransactionUrl(params: {
  dappEncryptionPublicKey: string;
  redirectLink: string;
  session: string;
  transaction: Transaction;
  sharedSecret: Uint8Array;
  nonceOverride?: Uint8Array;
}): string {
  const serialized = params.transaction.serialize({
    requireAllSignatures: false,
    verifySignatures: false,
  });
  const txBase58 = bs58.encode(serialized);
  const encrypted = encryptPhantomPayload(
    {
      session: params.session,
      transaction: txBase58,
    },
    params.sharedSecret,
    params.nonceOverride
  );
  const sp = new URLSearchParams({
    dapp_encryption_public_key: params.dappEncryptionPublicKey,
    nonce: encrypted.nonce,
    redirect_link: params.redirectLink,
    payload: encrypted.payload,
  });
  return `${PHANTOM_UL_V1_BASE}signTransaction?${sp.toString()}`;
}

export function buildPhantomDisconnectUrl(params: {
  dappEncryptionPublicKey: string;
  redirectLink: string;
  session: string;
  sharedSecret: Uint8Array;
  nonceOverride?: Uint8Array;
}): string {
  const encrypted = encryptPhantomPayload(
    {
      session: params.session,
    },
    params.sharedSecret,
    params.nonceOverride
  );
  const sp = new URLSearchParams({
    dapp_encryption_public_key: params.dappEncryptionPublicKey,
    nonce: encrypted.nonce,
    redirect_link: params.redirectLink,
    payload: encrypted.payload,
  });
  return `${PHANTOM_UL_V1_BASE}disconnect?${sp.toString()}`;
}

export function parsePhantomConnectCallback(
  params: { phantomEncryptionPublicKey: string; nonce: string; data: string },
  dappSecretKeyBase58: string
): { publicKey: string; session: string } {
  const sharedSecret = derivePhantomSharedSecret(
    params.phantomEncryptionPublicKey,
    dappSecretKeyBase58
  );
  const decoded = decryptPhantomPayload<{ public_key?: unknown; session?: unknown }>(
    params.data,
    params.nonce,
    sharedSecret
  );
  if (typeof decoded.public_key !== "string" || !decoded.public_key) {
    throw new PhantomDeeplinkError("Missing public_key in Phantom connect response", {
      code: "INVALID_CONNECT_RESPONSE",
    });
  }
  if (typeof decoded.session !== "string" || !decoded.session) {
    throw new PhantomDeeplinkError("Missing session in Phantom connect response", {
      code: "INVALID_CONNECT_RESPONSE",
    });
  }
  const canonicalPubkey = new PublicKey(decoded.public_key).toBase58();
  return {
    publicKey: canonicalPubkey,
    session: decoded.session,
  };
}

export function parsePhantomSignTransactionCallback(
  params: { nonce: string; data: string },
  phantomEncryptionPublicKeyBase58: string,
  dappSecretKeyBase58: string
): { transaction: string; rawTransaction: Uint8Array } {
  const sharedSecret = derivePhantomSharedSecret(
    phantomEncryptionPublicKeyBase58,
    dappSecretKeyBase58
  );
  const decoded = decryptPhantomPayload<{ transaction?: unknown }>(
    params.data,
    params.nonce,
    sharedSecret
  );
  if (typeof decoded.transaction !== "string" || !decoded.transaction.trim()) {
    throw new PhantomDeeplinkError("Missing transaction in Phantom signTransaction response", {
      code: "INVALID_SIGN_RESPONSE",
    });
  }
  const trimmed = decoded.transaction.trim();
  let rawTransaction: Uint8Array;
  try {
    rawTransaction = decodeBase58Bytes(trimmed);
  } catch (err) {
    throw new PhantomDeeplinkError("Malformed signed transaction in Phantom signTransaction response", {
      code: "INVALID_SIGN_RESPONSE",
      cause: err,
    });
  }
  if (rawTransaction.length === 0) {
    throw new PhantomDeeplinkError("Empty signed transaction in Phantom signTransaction response", {
      code: "INVALID_SIGN_RESPONSE",
    });
  }
  return { transaction: trimmed, rawTransaction };
}

export async function broadcastPhantomDeeplinkTransaction(
  connection: Connection,
  rawTransaction: Uint8Array,
  opts?: { rpcTimeoutMs?: number }
): Promise<string> {
  if (typeof connection.sendRawTransaction !== "function") {
    throw new Error("RPC connection cannot broadcast transaction (errors.rpc)");
  }
  const timeoutMs = opts?.rpcTimeoutMs ?? PHANTOM_SEND_RPC_TIMEOUT_MS;
  const signature = await withTimeout(
    connection.sendRawTransaction(rawTransaction, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    }),
    timeoutMs,
    "sendRawTransaction"
  );
  if (typeof signature !== "string" || !signature.trim()) {
    throw new Error("RPC sendRawTransaction returned an empty signature (errors.rpc)");
  }
  return signature.trim();
}

function generatePendingId(): string {
  return `${Date.now().toString(36)}-${bs58.encode(nacl.randomBytes(6))}`;
}

export function startPhantomDeeplinkConnect(opts: {
  cluster: ClusterName;
  returnUrl?: string;
  appUrl?: string;
  navigate?: (url: string) => void;
}): string {
  const phantomCluster = phantomClusterForCluster(opts.cluster);
  const keypair = generatePhantomDappKeypair();
  savePhantomDeeplinkKeypair(keypair);
  const rawReturn =
    opts.returnUrl ??
    (typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : PHANTOM_DEEPLINK_APP_URL);
  const returnUrl = stripPhantomCallbackParams(rawReturn);

  // Clear stale MWA selection so returning from Phantom connect activates Deeplink cleanly
  const storage = getStorageSafe();
  if (storage) {
    try {
      storage.removeItem(MWA_AUTH_CACHE_KEY);
      const currentName = storage.getItem(WALLET_NAME_STORAGE_KEY);
      if (currentName === JSON.stringify(SolanaMobileWalletAdapterWalletName)) {
        storage.removeItem(WALLET_NAME_STORAGE_KEY);
      }
    } catch {
      /* ignore storage cleanup errors */
    }
  }

  savePendingPhantomAction({
    version: 1,
    kind: "connect",
    id: generatePendingId(),
    cluster: phantomCluster,
    createdAt: Date.now(),
    returnUrl,
  });

  const url = buildPhantomConnectUrl({
    dappEncryptionPublicKey: keypair.publicKey,
    redirectLink: returnUrl,
    cluster: phantomCluster,
    appUrl: opts.appUrl ?? PHANTOM_DEEPLINK_APP_URL,
  });
  navigateToPhantomUrl(url, opts.navigate);
  return url;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`RPC ${label} timed out after ${timeoutMs}ms (errors.rpc)`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  });
}

export async function sendIxsViaPhantomDeeplink(
  connection: Connection,
  walletPublicKey: PublicKey,
  ixs: TransactionInstruction[],
  opts: {
    label: string;
    action?: string;
    marketAddress?: string;
    redirectOnConfirmPath?: string;
    cluster: ClusterName;
    returnUrl?: string;
    rpcTimeoutMs?: number;
    navigate?: (url: string) => void;
  }
): Promise<{ url: string; blockhash: string; lastValidBlockHeight: number }> {
  if (!ixs.length) throw new Error("errors.noIxs");

  const session = readPhantomDeeplinkSession();
  const keypair = readPhantomDeeplinkKeypair();
  if (!session || !keypair) {
    throw new PhantomDeeplinkError("Phantom deep link session is missing — reconnect and retry", {
      code: "ERROR_REAUTH_CLEARED",
    });
  }
  if (session.publicKey !== walletPublicKey.toBase58()) {
    throw new PhantomDeeplinkError("Phantom deep link wallet mismatch — reconnect and retry", {
      code: "ERROR_REAUTH_CLEARED",
    });
  }

  // Always fetch a fresh blockhash right before redirecting to Phantom
  const latest = await withTimeout(
    connection.getLatestBlockhash("confirmed"),
    opts.rpcTimeoutMs ?? DEFAULT_PRE_SIGN_RPC_TIMEOUT_MS,
    "getLatestBlockhash"
  );

  const tx = new Transaction();
  tx.feePayer = walletPublicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.add(...ixs);

  const rawReturn =
    opts.returnUrl ??
    (typeof window !== "undefined" && window.location?.href
      ? window.location.href
      : PHANTOM_DEEPLINK_APP_URL);
  const returnUrl = stripPhantomCallbackParams(rawReturn);
  const sharedSecret = derivePhantomSharedSecret(
    session.phantomEncryptionPublicKey,
    keypair.secretKey
  );
  const url = buildPhantomSignTransactionUrl({
    dappEncryptionPublicKey: keypair.publicKey,
    redirectLink: returnUrl,
    session: session.session,
    transaction: tx,
    sharedSecret,
  });

  savePendingPhantomAction({
    version: 1,
    kind: "signTransaction",
    id: generatePendingId(),
    cluster: phantomClusterForCluster(opts.cluster),
    createdAt: Date.now(),
    returnUrl,
    label: opts.label,
    action: opts.action,
    marketAddress: opts.marketAddress,
    redirectOnConfirmPath: opts.redirectOnConfirmPath,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    walletPublicKey: walletPublicKey.toBase58(),
  });

  navigateToPhantomUrl(url, opts.navigate);
  return {
    url,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

export async function confirmPhantomDeeplinkSignature(
  connection: Connection,
  params: {
    signature: string;
    blockhash?: string;
    lastValidBlockHeight?: number;
  },
  opts?: {
    pollIntervalMs?: number;
    maxWaitMs?: number;
  }
): Promise<void> {
  const pollIntervalMs = Math.max(50, opts?.pollIntervalMs ?? CONFIRM_POLL_INTERVAL_MS);
  const maxWaitMs = Math.max(pollIntervalMs, opts?.maxWaitMs ?? PHANTOM_CONFIRM_MAX_WAIT_MS);
  const startedAt = Date.now();

  const canPollStatuses = typeof connection.getSignatureStatuses === "function";
  const canPollSingle = typeof connection.getSignatureStatus === "function";

  if (!canPollStatuses && !canPollSingle) {
    if (params.blockhash && params.lastValidBlockHeight && typeof connection.confirmTransaction === "function") {
      const res = await connection.confirmTransaction(
        {
          signature: params.signature,
          blockhash: params.blockhash,
          lastValidBlockHeight: params.lastValidBlockHeight,
        },
        "confirmed"
      );
      if (res?.value?.err) {
        throw new ConfirmedTransactionError();
      }
      return;
    }
    throw new Error("RPC connection cannot confirm signature (errors.rpc)");
  }

  const readStatus = async (): Promise<{ err: unknown; confirmationStatus?: string | null } | null> => {
    if (canPollStatuses) {
      const res = await connection.getSignatureStatuses([params.signature], {
        searchTransactionHistory: true,
      });
      return res?.value?.[0] ?? null;
    }
    if (canPollSingle) {
      const res = await connection.getSignatureStatus(params.signature, {
        searchTransactionHistory: true,
      });
      return res?.value ?? null;
    }
    return null;
  };

  while (true) {
    try {
      const status = await readStatus();
      if (status) {
        if (status.err !== null && status.err !== undefined) {
          throw new ConfirmedTransactionError();
        }
        if (
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized"
        ) {
          return;
        }
      }
      if (
        typeof params.lastValidBlockHeight === "number" &&
        params.lastValidBlockHeight > 0 &&
        typeof connection.getBlockHeight === "function"
      ) {
        try {
          const blockHeight = await connection.getBlockHeight("confirmed");
          if (blockHeight > params.lastValidBlockHeight) {
            // Re-check signature status once more in case the tx landed on the exact final valid block
            const finalStatus = await readStatus().catch(() => null);
            if (finalStatus) {
              if (finalStatus.err !== null && finalStatus.err !== undefined) {
                throw new ConfirmedTransactionError();
              }
              if (
                finalStatus.confirmationStatus === "confirmed" ||
                finalStatus.confirmationStatus === "finalized"
              ) {
                return;
              }
            }
            throw new Error("TransactionExpiredBlockheightExceededError: block height exceeded");
          }
        } catch (heightErr) {
          if (
            heightErr instanceof ConfirmedTransactionError ||
            (heightErr instanceof Error &&
              /TransactionExpiredBlockheightExceededError/i.test(heightErr.message))
          ) {
            throw heightErr;
          }
          // Transient RPC getBlockHeight failure; continue polling
        }
      }
    } catch (err) {
      if (
        err instanceof ConfirmedTransactionError ||
        (err instanceof Error && /TransactionExpiredBlockheightExceededError/i.test(err.message))
      ) {
        throw err;
      }
      // Transient RPC status error; continue polling until maxWaitMs
    }

    if (Date.now() - startedAt >= maxWaitMs) {
      throw new Error("TransactionExpiredBlockheightExceededError: confirmation timed out");
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

export function buildPhantomCallbackError(
  errorCode: string,
  errorMessage: string,
  isConnect: boolean
): PhantomDeeplinkError {
  const cleanCode = errorCode.trim();
  const cleanMsg = errorMessage.trim();
  if (cleanCode === "4001") {
    const msg = isConnect
      ? cleanMsg || "authorization request declined"
      : cleanMsg || "User rejected the request.";
    // Ensure classification hits errors.rejected / errors.walletAuthRejected accurately
    const suffix = isConnect
      ? /authorization request declined|User rejected/i.test(msg)
        ? ""
        : " (authorization request declined)"
      : /User rejected|rejected the request/i.test(msg)
        ? ""
        : " (User rejected the request)";
    return new PhantomDeeplinkError(`${msg}${suffix}`, { code: cleanCode });
  }
  return new PhantomDeeplinkError(cleanMsg || "Phantom deep link request failed", {
    code: cleanCode || "UNKNOWN",
  });
}

export class PhantomDeeplinkWalletAdapter extends BaseWalletAdapter<"Phantom (Deeplink)"> {
  name = PHANTOM_DEEPLINK_WALLET_NAME;
  url = "https://phantom.app";
  icon = PHANTOM_DEEPLINK_ICON;
  supportedTransactionVersions: SupportedTransactionVersions = new Set(["legacy"] as const);

  private _cluster: ClusterName;
  private _publicKey: PublicKey | null = null;
  private _connecting = false;
  private _readyState: WalletReadyState;

  constructor(cluster: ClusterName) {
    super();
    this._cluster = cluster;
    this._readyState = hasStoredPhantomDeeplinkSession()
      ? WalletReadyState.Loadable
      : WalletReadyState.Unsupported;
  }

  setCluster(cluster: ClusterName): void {
    this._cluster = cluster;
  }

  get publicKey(): PublicKey | null {
    return this._publicKey;
  }

  get connecting(): boolean {
    return this._connecting;
  }

  get readyState(): WalletReadyState {
    return this._readyState;
  }

  syncReadyState(): void {
    const next = hasStoredPhantomDeeplinkSession()
      ? WalletReadyState.Loadable
      : WalletReadyState.Unsupported;
    if (next !== this._readyState) {
      this._readyState = next;
      this.emit("readyStateChange", next);
    }
  }

  async autoConnect(): Promise<void> {
    await this.connect();
  }

  async connect(): Promise<void> {
    if (this._connecting) return;
    if (this.connected && this._publicKey) return;

    this._connecting = true;
    try {
      const session = readPhantomDeeplinkSession();
      if (!session) {
        startPhantomDeeplinkConnect({ cluster: this._cluster });
        return;
      }
      const pk = new PublicKey(session.publicKey);
      this._publicKey = pk;
      this.syncReadyState();
      this.emit("connect", pk);

      if (!consumeSkipNextDeeplinkConnectDiag()) {
        reportClientDiag({
          event: "connect_ok",
          action: "phantom.deeplink.connect",
          detail: `via=deeplink,cluster=${session.cluster},restored=1`,
        });
      }
    } finally {
      this._connecting = false;
    }
  }

  async disconnect(): Promise<void> {
    // WalletProvider invokes adapter.disconnect() when switching wallets even if this adapter
    // was never connected after a page refresh. Only clear persisted session/key material when
    // disconnecting an active connected session.
    if (!this._publicKey) {
      return;
    }
    this._publicKey = null;
    clearPhantomDeeplinkStorage();
    this._readyState = WalletReadyState.Unsupported;
    this.emit("readyStateChange", this._readyState);
    this.emit("disconnect");
  }

  async sendTransaction(
    transaction: TransactionOrVersionedTransaction<this["supportedTransactionVersions"]>,
    connection: Connection,
    options?: SendTransactionOptions
  ): Promise<TransactionSignature> {
    void options;
    if (!this._publicKey) {
      throw new PhantomDeeplinkError("Connect a wallet first (errors.connectWallet)", {
        code: "NOT_CONNECTED",
      });
    }
    if (!(transaction instanceof Transaction)) {
      throw new PhantomDeeplinkError("Only legacy transactions are supported via Phantom deep link", {
        code: "UNSUPPORTED_TX",
      });
    }
    await sendIxsViaPhantomDeeplink(connection, this._publicKey, transaction.instructions, {
      label: "Transaction",
      cluster: this._cluster,
    });
    throw new PhantomDeeplinkRedirectError();
  }
}
