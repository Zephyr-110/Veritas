import type { Adapter } from "@solana/wallet-adapter-base";
import {
  SolanaMobileWalletAdapter,
  SolanaMobileWalletAdapterWalletName,
  createDefaultAddressSelector,
  createDefaultAuthorizationResultCache,
  createDefaultWalletNotFoundHandler,
  type AuthorizationResultCache,
} from "@solana-mobile/wallet-adapter-mobile";
import { PublicKey, type Connection, type SendOptions, type Transaction, type VersionedTransaction } from "@solana/web3.js";
import { t } from "@/i18n/store";
import { reportClientDiag, reportClientDiagOnce } from "@/lib/client-diag";
import { extractErrorCauseChain, formatRawSigningError, parseTxError } from "@/lib/errors";
import type { ClusterName } from "@/lib/types";

export const VERITAS_MWA_IDENTITY = {
  name: "Veritas",
  uri: "https://veritas.zephyr110.com",
  icon: "/icon-512.png",
} as const;

export const MWA_AUTH_CACHE_KEY = "SolanaMobileWalletAdapterDefaultAuthorizationCache";
export const MWA_LOOPBACK_CONFIRMED_KEY = "veritas.mwa.loopbackConfirmed.v1";
export const WALLET_NAME_STORAGE_KEY = "walletName";
const PHANTOM_DEEPLINK_ADAPTER_NAME = "Phantom (Deeplink)";

export const MWA_SIGN_TIMEOUT_MS = 60_000;
export const MWA_RETURN_GRACE_MS = 8_000;
export const MWA_LAUNCH_CHECK_MS = 8_000;
export const MWA_REAUTH_CLEAR_GRACE_MS = 1_500;

export type MwaChain = "solana:devnet" | "solana:testnet" | "solana:mainnet";

export type MwaSocketTrace = {
  attempted: number;
  opened: number;
  messagesIn: number;
  errors: number;
  lastCloseCode?: number;
  lastCloseReason?: string;
  lastCloseClean?: boolean;
};

export type MwaGuardContext = {
  didLeavePage: boolean;
  didHidePage: boolean;
  elapsedMs: number;
  socketTrace?: MwaSocketTrace;
};

export class MwaWalletNotLaunchedError extends Error {
  readonly code = "ERROR_WALLET_NOT_LAUNCHED";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MwaWalletNotLaunchedError";
  }
}

export class MwaReauthClearedError extends Error {
  readonly code = "ERROR_REAUTH_CLEARED";
  readonly walletUriBase?: string;
  constructor(message: string, options?: { cause?: unknown; walletUriBase?: string }) {
    super(message, options);
    this.name = "MwaReauthClearedError";
    if (options?.walletUriBase) {
      this.walletUriBase = options.walletUriBase;
    }
  }
}

export function isPhantomMwaUriBase(uriBase?: string | null): boolean {
  if (!uriBase || typeof uriBase !== "string") return false;
  const trimmed = uriBase.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "phantom:") return true;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "phantom.app" ||
      host.endsWith(".phantom.app") ||
      host === "phantom.com" ||
      host.endsWith(".phantom.com")
    );
  } catch {
    const lower = trimmed.toLowerCase();
    return (
      lower === "phantom.app" ||
      lower.endsWith(".phantom.app") ||
      lower === "phantom.com" ||
      lower.endsWith(".phantom.com") ||
      lower.startsWith("phantom:")
    );
  }
}

const KNOWN_OTHER_MWA_WALLET_PROTOCOLS = new Set([
  "solflare:",
  "backpack:",
  "okx:",
  "glow:",
  "trust:",
  "cbwallet:",
  "bitkeep:",
  "exodus:",
  "coin98:",
  "magiceden:",
]);

const KNOWN_OTHER_MWA_WALLET_DOMAINS = [
  "solflare.com",
  "backpack.app",
  "backpack.exchange",
  "okx.com",
  "okex.com",
  "glow.app",
  "trustwallet.com",
  "coinbase.com",
  "bitget.com",
  "bitkeep.com",
  "exodus.com",
  "coin98.com",
  "jup.ag",
  "magiceden.io",
  "solanamobile.com",
] as const;

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isKnownOtherMwaWalletUriBase(uriBase?: string | null): boolean {
  if (!uriBase || typeof uriBase !== "string") return false;
  const trimmed = uriBase.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "invalid") return false;
  if (isPhantomMwaUriBase(trimmed)) return false;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol.toLowerCase();
      if (KNOWN_OTHER_MWA_WALLET_PROTOCOLS.has(protocol)) return true;
      const host = parsed.hostname.toLowerCase();
      return KNOWN_OTHER_MWA_WALLET_DOMAINS.some((domain) => matchesDomain(host, domain));
    } catch {
      return false;
    }
  }

  for (const proto of KNOWN_OTHER_MWA_WALLET_PROTOCOLS) {
    if (lower.startsWith(proto)) return true;
  }

  const bareHost = lower.split(/[/?#:]/, 1)[0];
  if (!bareHost) return false;
  return KNOWN_OTHER_MWA_WALLET_DOMAINS.some((domain) => matchesDomain(bareHost, domain));
}

export function extractMwaUriBaseFromError(err: unknown): string | null {
  const seen = new WeakSet<object>();
  const walkObj = (node: unknown, depth: number): string | null => {
    if (!node || typeof node !== "object" || depth > 8) return null;
    if (seen.has(node)) return null;
    seen.add(node);
    const rec = node as { walletUriBase?: unknown; error?: unknown; cause?: unknown };
    if (typeof rec.walletUriBase === "string" && rec.walletUriBase.trim()) {
      return rec.walletUriBase.trim();
    }
    if (rec.error && rec.error !== node) {
      const hit = walkObj(rec.error, depth + 1);
      if (hit) return hit;
    }
    if (rec.cause && rec.cause !== node && rec.cause !== rec.error) {
      const hit = walkObj(rec.cause, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  const explicit = walkObj(err, 0);
  if (explicit) return explicit;

  const chain = extractErrorCauseChain(err);
  for (const node of chain) {
    const m = node.message.match(/\buriBase=([^\s,)]+)/i);
    if (m && m[1] && m[1] !== "none" && m[1] !== "invalid") {
      return m[1];
    }
  }
  return null;
}

export function isPhantomMwaReauthRejectedError(
  err: unknown,
  opts?: { walletUriBase?: string | null }
): boolean {
  if (!err) return false;
  const chain = extractErrorCauseChain(err);
  const hasReauthCleared =
    err instanceof MwaReauthClearedError ||
    chain.some(
      (node) => node.name === "MwaReauthClearedError" || node.code === "ERROR_REAUTH_CLEARED"
    );
  if (!hasReauthCleared) return false;

  const hasUpstreamMinusOne = chain.some((node) => node.code === -1 || node.code === "-1");
  if (!hasUpstreamMinusOne) return false;

  const uriBase =
    opts && opts.walletUriBase !== undefined
      ? opts.walletUriBase
      : extractMwaUriBaseFromError(err);
  return !isKnownOtherMwaWalletUriBase(uriBase);
}

export function buildPhantomBrowseUrl(
  targetUrl?: string,
  ref: string = VERITAS_MWA_IDENTITY.uri
): string {
  const resolvedUrl =
    targetUrl && targetUrl.trim()
      ? targetUrl.trim()
      : typeof window !== "undefined" && window.location?.href
        ? window.location.href
        : VERITAS_MWA_IDENTITY.uri;
  return `https://phantom.app/ul/browse/${encodeURIComponent(resolvedUrl)}?ref=${ref}`;
}

export function buildSolflareBrowseUrl(
  targetUrl?: string,
  ref: string = VERITAS_MWA_IDENTITY.uri
): string {
  const resolvedUrl =
    targetUrl && targetUrl.trim()
      ? targetUrl.trim()
      : typeof window !== "undefined" && window.location?.href
        ? window.location.href
        : VERITAS_MWA_IDENTITY.uri;
  return `https://solflare.com/ul/v1/browse/${encodeURIComponent(resolvedUrl)}?ref=${encodeURIComponent(ref)}`;
}

export function resolveMwaIdentity(): { name: string; uri: string; icon: string } {
  let uri: string = VERITAS_MWA_IDENTITY.uri;
  if (typeof window !== "undefined" && window.location?.protocol === "https:" && window.location.host) {
    uri = `${window.location.protocol}//${window.location.host}`;
  }
  return {
    name: VERITAS_MWA_IDENTITY.name,
    uri,
    icon: VERITAS_MWA_IDENTITY.icon,
  };
}

type LoopbackRequestInit = RequestInit & {
  targetAddressSpace?: "loopback" | "local" | "public";
};

type PatchedFetch = typeof fetch & {
  [LOOPBACK_FETCH_PATCHED]?: true;
};

type PermissionsQueryFn = Permissions["query"];

type PatchedPermissionsQuery = PermissionsQueryFn & {
  [LOOPBACK_PERMS_PATCHED]?: true;
};

type LoopbackPromptProxy = PermissionStatus & {
  readonly __realStatus: PermissionStatus;
  __overriddenState: PermissionState | null;
  __handler: ((this: PermissionStatus, ev: Event) => unknown) | null;
};

export type LoopbackProbeOptions = {
  queryPermissionState?: () => Promise<PermissionState | null>;
  onStalledPrompt?: () => void;
};

export type MwaTxGuardOptions = {
  signTimeoutMs?: number;
  returnGraceMs?: number;
  launchCheckMs?: number;
  reauthClearGraceMs?: number;
  observeLocalSocket?: boolean;
};

const LOOPBACK_FETCH_PATCHED = Symbol("veritas.mwaLoopbackFetch");
const LOOPBACK_PERMS_PATCHED = Symbol("veritas.mwaLoopbackPermissions");
const LOOPBACK_WS_PROBE_PORT = 49152;
const LOOPBACK_WS_PROBE_TIMEOUT_MS = 1200;

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MWA_BLOCKING_MODAL_SELECTOR =
  "mobile-wallet-adapter-loopback-permission-modal, mobile-wallet-adapter-local-connection-modal, mobile-wallet-adapter-loopback-blocked-modal";

let activePromptProxy: LoopbackPromptProxy | null = null;
let didUnblockPromptInSession = false;
let loopbackSessionConfirmed = false;
let pendingUserWalletSelect = false;

const ANDROID_WEBVIEW_RE =
  /(WebView|Version\/.+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+)|; wv\).+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+))/i;
const MOBILE_UA_RE = /android|iphone|ipad|ipod|mobile/i;

export function markUserWalletSelect(): void {
  pendingUserWalletSelect = true;
}

export function consumeUserWalletSelect(): boolean {
  const was = pendingUserWalletSelect;
  pendingUserWalletSelect = false;
  return was;
}

function getStorageSafe(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function clearLegacyLoopbackConfirmedFlag(): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(MWA_LOOPBACK_CONFIRMED_KEY);
  } catch {
    /* storage unavailable */
  }
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const digits = [0];
  for (let i = 0; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }
  let out = "1".repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

function decodeBase64ToBytes(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const rem = normalized.length % 4;
    if (rem === 1) return null;
    const padded = rem === 0 ? normalized : normalized + "=".repeat(4 - rem);
    if (typeof atob === "function") {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(padded, "base64"));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * `@solana-mobile/wallet-adapter-mobile@3.0.1`'s `sendTransaction` accidentally encodes the
 * 64-byte signature returned by MWA `signAndSendTransaction` as base64 instead of base58.
 * Convert 64-byte base64 signatures to canonical base58 while leaving base58 signatures untouched.
 */
export function normalizeMwaSignature(signature: string): string {
  if (!signature) return signature;
  if (signature.endsWith("=") || /[+/]/.test(signature)) {
    const bytes = decodeBase64ToBytes(signature);
    if (bytes && bytes.length === 64) {
      return encodeBase58(bytes);
    }
  }
  return signature;
}

function clearStoredMwaAuthCache(): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(MWA_AUTH_CACHE_KEY);
  } catch {
    /* storage unavailable */
  }
}

function coercePublicKeyBytes(rawPublicKey: unknown, rawAddress: unknown): Uint8Array | null {
  if (rawPublicKey instanceof Uint8Array && rawPublicKey.length === 32) {
    return rawPublicKey;
  }
  if (Array.isArray(rawPublicKey) && rawPublicKey.length === 32) {
    return Uint8Array.from(rawPublicKey.map((v) => Number(v) & 0xff));
  }
  if (rawPublicKey && typeof rawPublicKey === "object") {
    const record = rawPublicKey as { type?: unknown; data?: unknown } & Record<string, unknown>;
    if (record.type === "Buffer" && Array.isArray(record.data) && record.data.length === 32) {
      return Uint8Array.from(record.data.map((v) => Number(v) & 0xff));
    }
    const ordered: number[] = [];
    let allIndexed = true;
    for (let i = 0; i < 32; i += 1) {
      const val = record[String(i)];
      if (typeof val !== "number") {
        allIndexed = false;
        break;
      }
      ordered.push(val & 0xff);
    }
    if (allIndexed && ordered.length === 32) {
      return Uint8Array.from(ordered);
    }
    const vals = Object.values(record);
    if (vals.length === 32 && vals.every((v) => typeof v === "number")) {
      return Uint8Array.from((vals as number[]).map((v) => v & 0xff));
    }
  }
  if (typeof rawAddress === "string" && rawAddress.length > 0) {
    // Try base64 first when the string carries base64 indicators (`=`, `+`, `/`) so
    // MWA protocol base64 addresses decode directly without mutating the protocol field.
    if (rawAddress.endsWith("=") || /[+/]/.test(rawAddress)) {
      const decoded = decodeBase64ToBytes(rawAddress);
      if (decoded && decoded.length === 32) {
        return decoded;
      }
    }
    try {
      return new PublicKey(rawAddress).toBytes();
    } catch {
      const decoded = decodeBase64ToBytes(rawAddress);
      if (decoded && decoded.length === 32) {
        return decoded;
      }
    }
  }
  return null;
}

/**
 * Normalizes a cached MWA authorization record so `@solana-mobile/wallet-standard-mobile@0.7.1`'s
 * silent `autoConnect` (`#handleWalletCapabilitiesResult`) never throws on missing/partial
 * `capabilities.features` or serialized `publicKey` shapes (which would otherwise cause
 * `WalletProvider` to wipe `localStorage["walletName"]` on page refresh).
 *
 * IMPORTANT: Never overwrites an existing protocol `account.address` encoding (e.g. base64
 * returned by MWA protocol); preserves `account.address` verbatim and only synthesizes a
 * fallback base58 address when `account.address` is absent.
 */
export function normalizeCachedMwaAuthorization(
  raw: unknown,
  defaultChain: MwaChain
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.accounts) || record.accounts.length === 0) return undefined;

  const normalizedAccounts: Array<Record<string, unknown>> = [];
  for (const item of record.accounts) {
    if (!item || typeof item !== "object") continue;
    const acc = item as Record<string, unknown>;
    const pkBytes = coercePublicKeyBytes(acc.publicKey, acc.address);
    if (!pkBytes) continue;
    let base58Addr: string;
    try {
      base58Addr = new PublicKey(pkBytes).toBase58();
    } catch {
      continue;
    }
    const preservedAddress =
      typeof acc.address === "string" && acc.address.length > 0 ? acc.address : base58Addr;
    normalizedAccounts.push({
      ...acc,
      address: preservedAddress,
      publicKey: pkBytes,
      chains: Array.isArray(acc.chains) && acc.chains.length > 0 ? acc.chains : [defaultChain],
      features:
        Array.isArray(acc.features) && acc.features.length > 0
          ? acc.features
          : [
              "solana:signAndSendTransaction",
              "solana:signTransaction",
              "solana:signMessage",
              "solana:signIn",
            ],
    });
  }

  if (normalizedAccounts.length === 0) return undefined;

  const rawCap =
    record.capabilities && typeof record.capabilities === "object"
      ? (record.capabilities as Record<string, unknown>)
      : {};
  const features = Array.isArray(rawCap.features)
    ? rawCap.features.filter((f): f is string => typeof f === "string")
    : ["solana:signTransactions"];
  const supportedVersions =
    Array.isArray(rawCap.supported_transaction_versions) &&
    rawCap.supported_transaction_versions.length > 0
      ? rawCap.supported_transaction_versions
      : ["legacy", 0];
  const supportsSignAndSend =
    typeof rawCap.supports_sign_and_send_transactions === "boolean"
      ? rawCap.supports_sign_and_send_transactions
      : true;

  return {
    ...record,
    accounts: normalizedAccounts,
    chain: typeof record.chain === "string" && record.chain ? record.chain : defaultChain,
    capabilities: {
      ...rawCap,
      features,
      supports_sign_and_send_transactions: supportsSignAndSend,
      supported_transaction_versions: supportedVersions,
    },
  };
}

export function createResilientMwaAuthorizationCache(
  defaultChain: MwaChain,
  opts?: {
    baseCache?: AuthorizationResultCache;
    onClear?: () => void;
    onSet?: (authorizationResult: unknown) => void;
    onGet?: (authorizationResult: unknown) => void;
  }
): AuthorizationResultCache {
  const baseCache = opts?.baseCache ?? createDefaultAuthorizationResultCache();
  return {
    async clear() {
      opts?.onClear?.();
      try {
        await baseCache.clear();
      } finally {
        clearStoredMwaAuthCache();
      }
    },
    async get() {
      let raw: unknown;
      try {
        raw = await baseCache.get();
      } catch {
        raw = undefined;
      }
      if (!raw) {
        const storage = getStorageSafe();
        const stored = storage?.getItem(MWA_AUTH_CACHE_KEY);
        if (stored) {
          try {
            raw = JSON.parse(stored);
          } catch {
            raw = undefined;
          }
        }
      }
      const normalized = normalizeCachedMwaAuthorization(raw, defaultChain) as
        | Awaited<ReturnType<AuthorizationResultCache["get"]>>
        | undefined;
      if (normalized) {
        opts?.onGet?.(normalized);
      }
      return normalized;
    },
    async set(authorizationResult) {
      opts?.onSet?.(authorizationResult);
      await baseCache.set(authorizationResult);
    },
  };
}

/**
 * If a valid MWA authorization is cached in `localStorage` (meaning the user connected and
 * never clicked Disconnect), ensure `localStorage["walletName"]` is also populated before
 * `WalletProvider` initializes `useLocalStorage("walletName", null)`.
 * Never overrides browser-reported loopback permission state.
 */
export function syncStoredMwaWalletSelection(defaultChain: MwaChain): boolean {
  const storage = getStorageSafe();
  if (!storage) return false;
  try {
    const rawAuth = storage.getItem(MWA_AUTH_CACHE_KEY);
    if (!rawAuth) return false;
    const normalized = normalizeCachedMwaAuthorization(JSON.parse(rawAuth), defaultChain);
    if (!normalized) return false;

    const currentName = storage.getItem(WALLET_NAME_STORAGE_KEY);
    if (!currentName || currentName === "null") {
      storage.setItem(WALLET_NAME_STORAGE_KEY, JSON.stringify(SolanaMobileWalletAdapterWalletName));
    }
    return true;
  } catch {
    return false;
  }
}

export function isAndroidWebView(userAgent: string): boolean {
  return ANDROID_WEBVIEW_RE.test(userAgent);
}

export function isSolanaMobileWebShell(userAgent: string): boolean {
  return userAgent.includes("Solana Mobile Web Shell");
}

/**
 * Mobile Wallet Adapter (MWA) is an Android browser protocol.
 * Activate ONLY in Android non-WebView browsers (or Solana Mobile Web Shell)
 * so desktop browsers, iOS browsers, and wallet in-app WebViews stay 100% untouched.
 */
export function isAndroidBrowser(userAgent?: string | null): boolean {
  if (!userAgent) return false;
  if (!/android/i.test(userAgent)) return false;
  return !isAndroidWebView(userAgent) || isSolanaMobileWebShell(userAgent);
}

/**
 * Detects iOS / iPadOS browsers (Safari and WebKit browsers where Solana wallet
 * browser extensions are unavailable and users must open the site inside a wallet
 * app via browse Universal Links).
 */
export function isIosBrowser(
  userAgent?: string | null,
  maxTouchPoints?: number
): boolean {
  const ua =
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== "undefined"
        ? navigator.userAgent
        : "";
  if (!ua) return false;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  const touchPoints =
    maxTouchPoints !== undefined
      ? maxTouchPoints
      : typeof navigator !== "undefined"
        ? navigator.maxTouchPoints ?? 0
        : 0;
  return /Macintosh/i.test(ua) && touchPoints > 1;
}

export function isMobileUserAgentString(userAgent?: string | null): boolean {
  return Boolean(userAgent && MOBILE_UA_RE.test(userAgent));
}

export function mwaChainForCluster(cluster: ClusterName): MwaChain {
  switch (cluster) {
    case "mainnet-beta":
      return "solana:mainnet";
    case "testnet":
      return "solana:testnet";
    case "devnet":
    case "localnet":
    default:
      return "solana:devnet";
  }
}

async function queryLoopbackPermissionState(
  queryFn?: PermissionsQueryFn
): Promise<PermissionState | null> {
  if (typeof navigator === "undefined") return null;
  const query = queryFn ?? navigator.permissions?.query?.bind(navigator.permissions);
  if (!query) return null;
  try {
    const status = await query({
      name: "loopback-network" as PermissionName,
    });
    return status.state;
  } catch {
    return null;
  }
}

function createLoopbackPromptProxy(realStatus: PermissionStatus): LoopbackPromptProxy {
  let overriddenState: PermissionState | null = null;
  let handler: ((this: PermissionStatus, ev: Event) => unknown) | null = null;

  const proxy = {
    get __realStatus() {
      return realStatus;
    },
    get __overriddenState() {
      return overriddenState;
    },
    set __overriddenState(next: PermissionState | null) {
      overriddenState = next;
    },
    get __handler() {
      return handler;
    },
    get name() {
      return realStatus.name;
    },
    get state(): PermissionState {
      if (realStatus.state === "denied") {
        loopbackSessionConfirmed = false;
        return "denied";
      }
      if (realStatus.state !== "prompt") return realStatus.state;
      if (overriddenState !== null) return overriddenState;
      if (loopbackSessionConfirmed) return "granted";
      return realStatus.state;
    },
    get onchange() {
      return handler;
    },
    set onchange(fn: ((this: PermissionStatus, ev: Event) => unknown) | null) {
      handler = fn;
      if (fn) {
        activePromptProxy = proxy;
        realStatus.onchange = (ev: Event) => {
          if (activePromptProxy === proxy) activePromptProxy = null;
          fn.call(proxy, ev);
        };
      } else {
        if (activePromptProxy === proxy) activePromptProxy = null;
        realStatus.onchange = null;
      }
    },
    addEventListener: (...args: Parameters<PermissionStatus["addEventListener"]>) =>
      realStatus.addEventListener?.(...args),
    removeEventListener: (...args: Parameters<PermissionStatus["removeEventListener"]>) =>
      realStatus.removeEventListener?.(...args),
    dispatchEvent: (event: Event) => realStatus.dispatchEvent?.(event) ?? false,
  } as unknown as LoopbackPromptProxy;

  return proxy;
}

function unblockStalledLoopbackPrompt(): void {
  const proxy = activePromptProxy;
  if (!proxy) return;
  if (proxy.__realStatus.state !== "prompt") {
    activePromptProxy = null;
    return;
  }
  const fn = proxy.__handler;
  if (!fn) {
    activePromptProxy = null;
    return;
  }
  didUnblockPromptInSession = true;
  proxy.__overriddenState = "granted";
  activePromptProxy = null;
  const ev = typeof Event !== "undefined" ? new Event("change") : ({ type: "change" } as Event);
  fn.call(proxy, ev);
}

function probeLoopbackWebSocket(url: string): Promise<void> {
  if (typeof WebSocket === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let ws: WebSocket | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* ignore close errors */
      }
      resolve();
    };
    const timer = window.setTimeout(finish, LOOPBACK_WS_PROBE_TIMEOUT_MS);
    try {
      ws = new WebSocket(url);
      ws.addEventListener("open", finish, { once: true });
      ws.addEventListener("error", finish, { once: true });
      ws.addEventListener("close", finish, { once: true });
    } catch {
      finish();
    }
  });
}

/**
 * Chrome 150-158 requires `targetAddressSpace: "loopback"` on HTTPS->HTTP fetches
 * to exempt them from Mixed Content before raising the `loopback-network` ("Apps on
 * device") prompt. In addition, on Chrome 158 Android, probing an unlistened loopback
 * port (TCP ECONNREFUSED) can fail without ever raising a browser prompt, leaving
 * `@solana-mobile/wallet-standard-mobile@0.7.1`'s "Continue to Allow" modal permanently
 * deadlocked waiting for `lnaPermission.onchange`.
 *
 * This probe runs synchronously on the first call (preserving user activation), tries
 * `targetAddressSpace: "loopback"` + WebSocket + legacy probes while real state stays
 * `"prompt"`, and invokes `onStalledPrompt` if every probe finishes with no browser
 * prompt so the SDK can advance to "Ready to connect! -> Connect Wallet" and launch
 * the wallet intent.
 */
export async function probeAndroidLoopbackPermission(
  origFetch: typeof fetch,
  opts: LoopbackProbeOptions = {}
): Promise<Response> {
  const queryState = opts.queryPermissionState ?? (() => queryLoopbackPermissionState());
  let lastError: unknown;

  const tryFetch = async (
    url: string,
    init?: LoopbackRequestInit
  ): Promise<{ done: true; response?: Response } | { done: false }> => {
    let response: Response | undefined;
    try {
      response = init === undefined ? await origFetch(url) : await origFetch(url, init);
    } catch (err) {
      lastError = err;
    }
    if ((await queryState()) !== "prompt") {
      return { done: true, response };
    }
    if (response) {
      opts.onStalledPrompt?.();
      return { done: true, response };
    }
    return { done: false };
  };

  // Step 1 (synchronous in user gesture): IP literal + official Chrome 150+ hint
  const step1 = await tryFetch("http://127.0.0.1", { targetAddressSpace: "loopback" });
  if (step1.done) {
    if (step1.response) return step1.response;
    throw lastError;
  }

  // Step 2: hostname + official Chrome 150+ hint
  const step2 = await tryFetch("http://localhost", { targetAddressSpace: "loopback" });
  if (step2.done) {
    if (step2.response) return step2.response;
    throw lastError;
  }

  // Step 3: ephemeral MWA-range port + no-cors + official Chrome 150+ hint
  const step3 = await tryFetch(`http://127.0.0.1:${LOOPBACK_WS_PROBE_PORT}/solana-wallet`, {
    mode: "no-cors",
    targetAddressSpace: "loopback",
  });
  if (step3.done) {
    if (step3.response) return step3.response;
    throw lastError;
  }

  // Step 4: WebSocket probe on an ephemeral MWA-range port
  await probeLoopbackWebSocket(`ws://127.0.0.1:${LOOPBACK_WS_PROBE_PORT}/solana-wallet`);

  if ((await queryState()) !== "prompt") {
    throw lastError;
  }

  // Step 5: legacy bare localhost fetch for pre-145 Chromium builds
  const step5 = await tryFetch("http://localhost");
  if (step5.done) {
    if (step5.response) return step5.response;
    throw lastError;
  }

  // Every probe completed without Chrome showing a prompt or changing permission state:
  // break the LoopbackPermissionModal deadlock so the user can proceed to Connect Wallet.
  opts.onStalledPrompt?.();
  throw lastError;
}

/**
 * Android-only shim upgrading `@solana-mobile/wallet-standard-mobile`'s bare
 * `fetch("http://localhost")` permission probe and breaking the Chrome 158
 * `LoopbackPermissionModal` deadlock when no browser prompt is shown.
 * Never installed on desktop, iOS, WebViews, or SSR; passes every other fetch and
 * permission query untouched.
 */
export function installAndroidLoopbackFetchCompat(
  userAgent?: string | null
): (() => void) | null {
  if (typeof window === "undefined" || typeof window.fetch !== "function") return null;
  const ua = userAgent !== undefined ? userAgent : window.navigator?.userAgent ?? "";
  if (!isAndroidBrowser(ua)) return null;

  const currentFetch = window.fetch as PatchedFetch;
  if (currentFetch[LOOPBACK_FETCH_PATCHED]) return null;
  clearLegacyLoopbackConfirmedFlag();

  const perms = typeof navigator !== "undefined" ? navigator.permissions : undefined;
  const currentQuery = perms?.query as PatchedPermissionsQuery | undefined;
  let origQueryBound: PermissionsQueryFn | undefined;
  let wrappedQuery: PatchedPermissionsQuery | undefined;

  if (perms && typeof currentQuery === "function" && !currentQuery[LOOPBACK_PERMS_PATCHED]) {
    origQueryBound = currentQuery.bind(perms);
    const bound = origQueryBound;
    wrappedQuery = (async (descriptor: PermissionDescriptor) => {
      const realStatus = await bound(descriptor);
      if ((descriptor as { name?: string } | null | undefined)?.name !== "loopback-network") {
        return realStatus;
      }
      if (realStatus.state === "denied") {
        loopbackSessionConfirmed = false;
        if (activePromptProxy?.__realStatus === realStatus) {
          activePromptProxy = null;
        }
        return realStatus;
      }
      if (realStatus.state !== "prompt") {
        if (activePromptProxy?.__realStatus === realStatus) {
          activePromptProxy = null;
        }
        return realStatus;
      }
      return createLoopbackPromptProxy(realStatus);
    }) as PatchedPermissionsQuery;
    wrappedQuery[LOOPBACK_PERMS_PATCHED] = true;
    try {
      Object.defineProperty(perms, "query", {
        configurable: true,
        writable: true,
        value: wrappedQuery,
      });
    } catch {
      wrappedQuery = undefined;
    }
  }

  const origFetch = currentFetch.bind(window);
  let probeInFlight: Promise<Response> | null = null;
  const wrappedFetch: PatchedFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (input === "http://localhost" && init === undefined) {
      if (!probeInFlight) {
        probeInFlight = probeAndroidLoopbackPermission(origFetch, {
          queryPermissionState: () => queryLoopbackPermissionState(origQueryBound),
          onStalledPrompt: unblockStalledLoopbackPrompt,
        }).finally(() => {
          probeInFlight = null;
        });
      }
      return probeInFlight;
    }
    return origFetch(input, init);
  };
  wrappedFetch[LOOPBACK_FETCH_PATCHED] = true;
  window.fetch = wrappedFetch;

  return () => {
    if (window.fetch === wrappedFetch) {
      window.fetch = currentFetch;
    }
    if (perms && wrappedQuery && perms.query === wrappedQuery && currentQuery) {
      try {
        Object.defineProperty(perms, "query", {
          configurable: true,
          writable: true,
          value: currentQuery,
        });
      } catch {
        /* ignore restore failure on non-configurable test stub */
      }
    }
    activePromptProxy = null;
    didUnblockPromptInSession = false;
    loopbackSessionConfirmed = false;
  };
}

function removeOrphanedMwaSpinners(): void {
  if (typeof document === "undefined") return;
  document.querySelectorAll("mobile-wallet-adapter-loading-spinner").forEach((el) => el.remove());
}

function hasBlockingMwaModalOpen(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector(MWA_BLOCKING_MODAL_SELECTOR) !== null;
}

/**
 * Android Chrome blocks external intent redirects (`solana-wallet:` / `https:` App Links)
 * when transient user activation has expired after multi-second pre-sign RPC round-trips.
 * When `navigator.userActivation.isActive` is explicitly `false`, show a crisp 1-tap
 * confirmation sheet so launching the wallet runs inside a fresh user gesture.
 */
function isUserActivationExpired(): boolean {
  if (typeof navigator === "undefined" || typeof document === "undefined") {
    return false;
  }
  const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } })
    .userActivation;
  return Boolean(activation && activation.isActive === false);
}

export function ensureMwaUserActivation(): Promise<void> {
  if (!isUserActivationExpired()) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const existing = document.querySelector("[data-testid='mwa-user-activation-modal']");
    existing?.remove();

    const backdrop = document.createElement("div");
    backdrop.dataset.testid = "mwa-user-activation-modal";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,0.72);padding:16px;";

    const card = document.createElement("div");
    card.style.cssText =
      "width:100%;max-width:440px;background:var(--float-bg,#121216);border:1px solid var(--line,rgba(255,255,255,0.16));padding:20px;display:flex;flex-direction:column;gap:14px;color:var(--ink-strong,#fff);font-family:inherit;";

    const title = document.createElement("div");
    title.textContent = t("common.confirmWallet");
    title.style.cssText = "font-size:15px;font-weight:600;line-height:1.3;";

    const actions = document.createElement("div");
    actions.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:8px;";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.dataset.testid = "mwa-activation-cancel";
    cancelBtn.textContent = t("common.cancel");
    cancelBtn.style.cssText =
      "height:44px;border:1px solid var(--line,rgba(255,255,255,0.16));background:var(--seg-bg,rgba(255,255,255,0.06));color:var(--ink,#d4d4d8);font-size:14px;font-weight:500;cursor:pointer;";

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.dataset.testid = "mwa-activation-confirm";
    confirmBtn.textContent = t("common.confirmWallet");
    confirmBtn.style.cssText =
      "height:44px;border:1px solid var(--ink-strong,#fff);background:var(--ink-strong,#fff);color:var(--bg,#09090b);font-size:14px;font-weight:600;cursor:pointer;";

    let settled = false;
    const cleanup = () => {
      window.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Wallet connection cancelled by user (ERROR_ASSOCIATION_CANCELLED)"));
    };
    const confirm = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") cancel();
    };

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) cancel();
    });
    cancelBtn.addEventListener("click", cancel);
    confirmBtn.addEventListener("click", confirm);
    window.addEventListener("keydown", onKeyDown);

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    card.appendChild(title);
    card.appendChild(actions);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    confirmBtn.focus();
  });
}

export function promptMwaRelaunch(opts?: {
  title?: string;
  body?: string;
  actionLabel?: string;
  testId?: string;
}): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.reject(
      new MwaWalletNotLaunchedError("Mobile wallet app did not open (ERROR_WALLET_NOT_LAUNCHED)")
    );
  }
  const modalTestId = opts?.testId ?? "mwa-relaunch-modal";

  return new Promise<void>((resolve, reject) => {
    document.querySelector(`[data-testid='${modalTestId}']`)?.remove();

    const backdrop = document.createElement("div");
    backdrop.dataset.testid = modalTestId;
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,0.72);padding:16px;";

    const card = document.createElement("div");
    card.style.cssText =
      "width:100%;max-width:440px;background:var(--float-bg,#121216);border:1px solid var(--line,rgba(255,255,255,0.16));padding:20px;display:flex;flex-direction:column;gap:12px;color:var(--ink-strong,#fff);font-family:inherit;";

    const title = document.createElement("div");
    title.textContent = opts?.title ?? t("mwa.relaunchTitle");
    title.style.cssText = "font-size:15px;font-weight:600;line-height:1.3;";
    card.appendChild(title);

    const bodyText = opts?.body ?? t("mwa.relaunchBody");
    if (bodyText) {
      const body = document.createElement("p");
      body.textContent = bodyText;
      body.style.cssText = "margin:0;font-size:13px;line-height:1.45;color:var(--ink-2,#a1a1aa);";
      card.appendChild(body);
    }

    const actions = document.createElement("div");
    actions.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px;";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.dataset.testid = "mwa-relaunch-cancel";
    cancelBtn.textContent = t("common.cancel");
    cancelBtn.style.cssText =
      "height:44px;border:1px solid var(--line,rgba(255,255,255,0.16));background:var(--seg-bg,rgba(255,255,255,0.06));color:var(--ink,#d4d4d8);font-size:14px;font-weight:500;cursor:pointer;";

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.dataset.testid = "mwa-relaunch-confirm";
    confirmBtn.textContent = opts?.actionLabel ?? t("mwa.relaunchAction");
    confirmBtn.style.cssText =
      "height:44px;border:1px solid var(--ink-strong,#fff);background:var(--ink-strong,#fff);color:var(--bg,#09090b);font-size:14px;font-weight:600;cursor:pointer;";

    let settled = false;
    const cleanup = () => {
      window.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new MwaWalletNotLaunchedError(
          "Mobile wallet app did not open and relaunch was cancelled (ERROR_WALLET_NOT_LAUNCHED)"
        )
      );
    };
    const confirm = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") cancel();
    };

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) cancel();
    });
    cancelBtn.addEventListener("click", cancel);
    confirmBtn.addEventListener("click", confirm);
    window.addEventListener("keydown", onKeyDown);

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    card.appendChild(actions);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    confirmBtn.focus();
  });
}

function isUnsupportedSignTransactionErr(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /does not support signing transactions|signTransaction is not supported/i.test(msg);
}

function isUnlaunchedWalletError(err: unknown): boolean {
  if (err instanceof MwaWalletNotLaunchedError) return true;
  if (err instanceof MwaReauthClearedError) return false;
  if (isUnsupportedSignTransactionErr(err)) return false;
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? "");
  if (/ERROR_ASSOCIATION_CANCELLED|cancelled by user/i.test(msg)) return false;
  return /ERROR_WALLET_NOT_FOUND|ERROR_SESSION_TIMEOUT|ERROR_WALLET_NOT_LAUNCHED|Found no installed wallet|Timed out waiting for the wallet/i.test(
    msg
  );
}

const activeSocketTraces = new Set<MwaSocketTrace>();
let originalWindowWebSocket: typeof WebSocket | null = null;

function isLocalMwaSocketUrl(url: string | URL): boolean {
  const text = typeof url === "string" ? url : url.toString();
  return /^ws:\/\/(?:localhost|127\.0\.0\.1):\d+\/solana-wallet/i.test(text);
}

/**
 * Passive, read-only observer for local MWA loopback WebSockets (`ws://localhost:<port>/solana-wallet`).
 * Does not alter WebSocket construction, protocol, or payloads for any URL; restores the original
 * `window.WebSocket` reference-counted as soon as no MWA tx guard is active.
 */
function acquireLocalMwaSocketObserver(): {
  trace: MwaSocketTrace;
  release: () => void;
} {
  const trace: MwaSocketTrace = {
    attempted: 0,
    opened: 0,
    messagesIn: 0,
    errors: 0,
  };
  if (typeof window === "undefined" || typeof window.WebSocket !== "function") {
    return { trace, release: () => {} };
  }

  activeSocketTraces.add(trace);
  if (!originalWindowWebSocket) {
    const OrigWS = window.WebSocket;
    originalWindowWebSocket = OrigWS;
    const WrappedWS = new Proxy(OrigWS, {
      construct(target, argArray, newTarget) {
        const ws = Reflect.construct(target, argArray, newTarget) as WebSocket;
        const rawUrl = argArray[0] as string | URL | undefined;
        if (rawUrl && isLocalMwaSocketUrl(rawUrl)) {
          activeSocketTraces.forEach((entry) => {
            entry.attempted += 1;
          });
          ws.addEventListener("open", () => {
            activeSocketTraces.forEach((entry) => {
              entry.opened += 1;
            });
          });
          ws.addEventListener("message", () => {
            activeSocketTraces.forEach((entry) => {
              entry.messagesIn += 1;
            });
          });
          ws.addEventListener("error", () => {
            activeSocketTraces.forEach((entry) => {
              entry.errors += 1;
            });
          });
          ws.addEventListener("close", (ev) => {
            const closeEv = ev as CloseEvent;
            activeSocketTraces.forEach((entry) => {
              entry.lastCloseCode = closeEv.code;
              entry.lastCloseReason = closeEv.reason || undefined;
              entry.lastCloseClean = closeEv.wasClean;
            });
          });
        }
        return ws;
      },
    });
    try {
      window.WebSocket = WrappedWS;
    } catch {
      originalWindowWebSocket = null;
    }
  }

  let released = false;
  return {
    trace,
    release: () => {
      if (released) return;
      released = true;
      activeSocketTraces.delete(trace);
      if (activeSocketTraces.size === 0 && originalWindowWebSocket) {
        try {
          window.WebSocket = originalWindowWebSocket;
        } catch {
          /* ignore restore failure on non-writable stub */
        }
        originalWindowWebSocket = null;
      }
    },
  };
}

/**
 * Guards an MWA signing/sending operation against mobile hang and silent-block modes:
 * 1. Real operation rejections ALWAYS win over synthetic cache-clear aborts: when `onClear`
 *    fires, the guard waits `reauthClearGraceMs` so any library rejection (with original
 *    name/message/protocol code/cause chain) surfaces intact. Only if the operation truly
 *    hangs unsettled (upstream `wallet-standard-mobile@0.7.1:1552` `await new Promise(() => {})`)
 *    does the fallback abort settle the promise with socket/session diagnostics.
 * 2. Distinguishes "wallet never opened" (`!didLeavePage` -> offers a fresh-gesture relaunch
 *    button and throws `MwaWalletNotLaunchedError`, never blaming user rejection) from
 *    reauth-cleared hangs (`MwaReauthClearedError`) and real in-wallet rejections.
 * 3. `@solana-mobile/mobile-wallet-adapter-protocol@3.0.2`'s `startScenario` never rejecting
 *    on clean WebSocket close (`wasClean: true`) or when the user swipes away the wallet app
 *    and returns to Chrome without tapping Reject.
 */
export function runWithMwaTxGuard<T>(
  operation: () => Promise<T>,
  hooks: {
    registerAbort: (abort: (errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void) => () => void;
    ensureActivation?: () => Promise<void>;
    promptRelaunch?: () => Promise<void>;
    canRelaunch?: () => boolean;
    opts?: MwaTxGuardOptions;
  }
): Promise<T> {
  const signTimeoutMs = hooks.opts?.signTimeoutMs ?? MWA_SIGN_TIMEOUT_MS;
  const returnGraceMs = hooks.opts?.returnGraceMs ?? MWA_RETURN_GRACE_MS;
  const launchCheckMs = hooks.opts?.launchCheckMs ?? MWA_LAUNCH_CHECK_MS;
  const reauthClearGraceMs = hooks.opts?.reauthClearGraceMs ?? MWA_REAUTH_CLEAR_GRACE_MS;
  const observeLocalSocket = hooks.opts?.observeLocalSocket ?? false;
  const checkActivation = hooks.ensureActivation ?? ensureMwaUserActivation;
  const offerRelaunch = hooks.promptRelaunch ?? promptMwaRelaunch;

  const executeAttempt = (attempt: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      let didLeavePage = false;
      let didHidePage = false;
      let launchElapsedMs = 0;
      let totalElapsedMs = 0;
      const startedAt = Date.now();
      let returnTimer: ReturnType<typeof setTimeout> | undefined;
      let clearGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let tickInterval: ReturnType<typeof setInterval> | undefined;
      let unregisterAbort: (() => void) | null = null;
      const socketObserver = observeLocalSocket ? acquireLocalMwaSocketObserver() : null;

      const clearTimers = () => {
        if (returnTimer !== undefined) {
          clearTimeout(returnTimer);
          returnTimer = undefined;
        }
        if (clearGraceTimer !== undefined) {
          clearTimeout(clearGraceTimer);
          clearGraceTimer = undefined;
        }
        if (tickInterval !== undefined) {
          clearInterval(tickInterval);
          tickInterval = undefined;
        }
      };

      const snapshotContext = (): MwaGuardContext => ({
        didLeavePage,
        didHidePage,
        elapsedMs: Date.now() - startedAt,
        ...(socketObserver ? { socketTrace: { ...socketObserver.trace } } : {}),
      });

      const finish = (outcome: { ok: true; value: T } | { ok: false; err: unknown }) => {
        if (settled) return;
        settled = true;
        clearTimers();
        socketObserver?.release();
        if (unregisterAbort) {
          unregisterAbort();
          unregisterAbort = null;
        }
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("blur", onBlur);
          window.removeEventListener("focus", onFocus);
        }
        if (outcome.ok) {
          resolve(outcome.value);
          return;
        }

        removeOrphanedMwaSpinners();
        const err = outcome.err;

        // If the wallet app never came to the foreground (`!didLeavePage`), distinguish it
        // cleanly from an in-wallet rejection and offer one fresh-gesture relaunch attempt.
        if (!didLeavePage && isUnlaunchedWalletError(err)) {
          const canRetry = attempt === 0 && (hooks.canRelaunch ? hooks.canRelaunch() : true);
          if (canRetry) {
            offerRelaunch()
              .then(() => executeAttempt(attempt + 1))
              .then(resolve, (retryErr) => {
                if (retryErr instanceof MwaWalletNotLaunchedError) {
                  reject(
                    retryErr.cause
                      ? retryErr
                      : new MwaWalletNotLaunchedError(retryErr.message, { cause: err })
                  );
                } else {
                  reject(retryErr);
                }
              });
            return;
          }
          if (err instanceof MwaWalletNotLaunchedError) {
            reject(err);
            return;
          }
          const detail = err instanceof Error ? err.message : String(err ?? "");
          reject(
            new MwaWalletNotLaunchedError(
              `Mobile wallet app did not open (${detail}) (ERROR_WALLET_NOT_LAUNCHED)`,
              { cause: err }
            )
          );
          return;
        }

        reject(err);
      };

      const scheduleReturnGrace = () => {
        if (settled || !didLeavePage || returnTimer !== undefined) return;
        returnTimer = setTimeout(() => {
          returnTimer = undefined;
          if (settled) return;
          if (typeof document !== "undefined" && document.hidden) return;
          if (hasBlockingMwaModalOpen()) return;
          finish({
            ok: false,
            err: new Error(
              "The wallet session closed before a response was received. (ERROR_SESSION_CLOSED)"
            ),
          });
        }, returnGraceMs);
      };

      const onBlur = () => {
        didLeavePage = true;
      };

      const onFocus = () => {
        if (didLeavePage && (typeof document === "undefined" || !document.hidden)) {
          scheduleReturnGrace();
        }
      };

      const onVisibilityChange = () => {
        if (typeof document === "undefined") return;
        if (document.hidden) {
          didLeavePage = true;
          didHidePage = true;
          if (returnTimer !== undefined) {
            clearTimeout(returnTimer);
            returnTimer = undefined;
          }
        } else if (didLeavePage) {
          scheduleReturnGrace();
        }
      };

      // Defer synthetic cache-clear abort by `reauthClearGraceMs` so any real rejection
      // from `operation()` (carrying the library's original error/protocol code) ALWAYS wins.
      unregisterAbort = hooks.registerAbort((errOrFactory) => {
        if (settled || clearGraceTimer !== undefined) return;
        const triggerFallback = () => {
          clearGraceTimer = undefined;
          if (settled) return;
          const err =
            typeof errOrFactory === "function" ? errOrFactory(snapshotContext()) : errOrFactory;
          finish({ ok: false, err });
        };
        if (reauthClearGraceMs <= 0) {
          triggerFallback();
        } else {
          clearGraceTimer = setTimeout(triggerFallback, reauthClearGraceMs);
        }
      });

      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("blur", onBlur);
        window.addEventListener("focus", onFocus);
      }

      const tickMs = Math.min(500, Math.max(50, Math.floor(Math.min(launchCheckMs, signTimeoutMs) / 4)));
      tickInterval = setInterval(() => {
        if (settled) return;
        if (hasBlockingMwaModalOpen()) return;
        totalElapsedMs += tickMs;
        if (!didLeavePage) {
          launchElapsedMs += tickMs;
          if (launchElapsedMs >= launchCheckMs) {
            finish({
              ok: false,
              err: new MwaWalletNotLaunchedError(
                `Mobile wallet app did not open within ${launchCheckMs}ms (ERROR_WALLET_NOT_LAUNCHED)`
              ),
            });
            return;
          }
        }
        if (totalElapsedMs >= signTimeoutMs) {
          finish({
            ok: false,
            err: new Error("Timed out waiting for the wallet to connect (ERROR_SESSION_TIMEOUT)"),
          });
        }
      }, tickMs);

      let opPromise: Promise<T>;
      try {
        opPromise = operation();
      } catch (syncErr) {
        finish({ ok: false, err: syncErr });
        return;
      }

      opPromise.then(
        (value) => finish({ ok: true, value }),
        (err) => finish({ ok: false, err })
      );
    });

  if (!hooks.ensureActivation && !isUserActivationExpired()) {
    return executeAttempt(0);
  }
  return checkActivation().then(() => executeAttempt(0));
}

/**
 * Resilient mobile wallet auto-connect handler for `<WalletProvider autoConnect={...}>`.
 * - Preserves instant desktop & explicit user-selection behavior (`return true`).
 * - On mobile page refresh, retries transient mobile in-app WebView bridge delays and avoids
 *   letting a single silent-connect failure wipe `localStorage["walletName"]`.
 */
export async function autoConnectMobileWallet(
  adapter: Adapter,
  opts?: {
    userAgent?: string | null;
    retryDelayMs?: number;
    onSuppressErrorsChange?: (suppress: boolean) => void;
  }
): Promise<boolean> {
  if (consumeUserWalletSelect()) {
    return true;
  }
  const ua =
    opts?.userAgent !== undefined
      ? opts.userAgent
      : typeof window !== "undefined"
        ? window.navigator?.userAgent ?? ""
        : "";
  if (!isMobileUserAgentString(ua)) {
    return true;
  }

  const retryDelayMs = opts?.retryDelayMs ?? 250;
  opts?.onSuppressErrorsChange?.(true);
  try {
    if (adapter.name === SolanaMobileWalletAdapterWalletName) {
      try {
        await adapter.autoConnect();
      } catch {
        /* Keep walletName intact on transient silent restore failure */
      }
      return false;
    }

    if (adapter.name === PHANTOM_DEEPLINK_ADAPTER_NAME) {
      // Plain page refresh: keep persisted Phantom deep link session ready for 1-tap local
      // restore from the mobile wallet list instead of auto-connecting silently.
      return false;
    }

    // Mobile wallet in-app browser (Phantom / Solflare / OKX / Backpack WebView):
    // 1. Try silent autoConnect immediately.
    try {
      await adapter.autoConnect();
    } catch {
      /* retry below */
    }
    if (adapter.connected) return false;

    // 2. Retry silent autoConnect after a brief tick for native WebView bridge hydration.
    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    if (adapter.connected) return false;
    try {
      await adapter.autoConnect();
    } catch {
      /* fallback below */
    }
    if (adapter.connected) return false;

    // 3. Some mobile wallet WebViews omit `{ silent: true }` support across reloads even
    //    when the origin is already trusted; attempt standard connect once cleanly.
    try {
      await adapter.connect();
    } catch {
      /* swallow cleanly so WalletProvider does not wipe walletName or spam an error toast */
    }
    return false;
  } finally {
    opts?.onSuppressErrorsChange?.(false);
  }
}

function hardenMwaAdapter(
  adapter: SolanaMobileWalletAdapter,
  inFlightAborts: Set<(errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void>,
  setExplicitDisconnect: (active: boolean) => void,
  clearAuthorizationCache: () => Promise<void>,
  getDiagMeta: () => string,
  txGuardOpts?: MwaTxGuardOptions
): void {
  const registerAbort = (
    abort: (errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void
  ) => {
    inFlightAborts.add(abort);
    return () => {
      inFlightAborts.delete(abort);
    };
  };
  const canRelaunch = () => adapter.connected;
  const resolvedGuardOpts: MwaTxGuardOptions = {
    observeLocalSocket: true,
    ...txGuardOpts,
  };

  const origConnect = adapter.connect.bind(adapter);
  adapter.connect = async () => {
    try {
      await origConnect();
      reportClientDiag({
        event: "connect_ok",
        action: "mwa.connect",
        detail: getDiagMeta(),
      });
    } catch (err) {
      const raw = formatRawSigningError(err);
      const meta = getDiagMeta();
      reportClientDiagOnce(err, {
        event: "connect_err",
        action: "mwa.connect",
        classifiedAs: parseTxError(err),
        detail: raw ? `${raw} | ${meta}` : meta,
      });
      throw err;
    }
  };

  const wrapSign = <R>(action: string, run: () => Promise<R>): Promise<R> =>
    run().then(
      (res) => {
        reportClientDiag({
          event: "sign_ok",
          action,
          detail: getDiagMeta(),
        });
        return res;
      },
      (err) => {
        if (!isUnsupportedSignTransactionErr(err)) {
          const raw = formatRawSigningError(err);
          const meta = getDiagMeta();
          reportClientDiagOnce(err, {
            event: "sign_err",
            action,
            classifiedAs: parseTxError(err),
            detail: raw ? `${raw} | ${meta}` : meta,
          });
        }
        throw err;
      }
    );

  const origSignTransaction = adapter.signTransaction.bind(adapter);
  adapter.signTransaction = (<T extends Transaction | VersionedTransaction>(tx: T) =>
    wrapSign("mwa.signTransaction", () =>
      runWithMwaTxGuard(() => origSignTransaction(tx), {
        registerAbort,
        canRelaunch,
        opts: resolvedGuardOpts,
      })
    )) as typeof adapter.signTransaction;

  const origSignAllTransactions = adapter.signAllTransactions.bind(adapter);
  adapter.signAllTransactions = (<T extends Transaction | VersionedTransaction>(txs: T[]) =>
    wrapSign("mwa.signAllTransactions", () =>
      runWithMwaTxGuard(() => origSignAllTransactions(txs), {
        registerAbort,
        canRelaunch,
        opts: resolvedGuardOpts,
      })
    )) as typeof adapter.signAllTransactions;

  const origSendTransaction = adapter.sendTransaction.bind(adapter);
  adapter.sendTransaction = (<T extends Transaction | VersionedTransaction>(
    tx: T,
    connection: Connection,
    options?: SendOptions
  ) =>
    wrapSign("mwa.sendTransaction", () =>
      runWithMwaTxGuard(
        async () => normalizeMwaSignature(await origSendTransaction(tx, connection, options)),
        {
          registerAbort,
          canRelaunch,
          opts: resolvedGuardOpts,
        }
      )
    )) as typeof adapter.sendTransaction;

  const origDisconnect = adapter.disconnect.bind(adapter);
  adapter.disconnect = async () => {
    setExplicitDisconnect(true);
    try {
      await origDisconnect();
    } finally {
      try {
        await clearAuthorizationCache();
      } catch {
        /* ignore cache clear failure */
      }
      clearStoredMwaAuthCache();
      setExplicitDisconnect(false);
    }
  };
}

function summarizeSocketTrace(trace?: MwaSocketTrace): string {
  if (!trace) return "";
  const closePart =
    trace.lastCloseCode !== undefined
      ? `/${trace.lastCloseCode}${trace.lastCloseReason ? `:${trace.lastCloseReason}` : ""}:${trace.lastCloseClean ? "clean" : "drop"}`
      : "";
  return `,ws=${trace.attempted}/${trace.opened}/${trace.messagesIn}/${trace.errors}${closePart}`;
}

/**
 * Upstream `@solana-mobile/wallet-standard-mobile@0.7.1` has a bug in `#performReauthorization`
 * + `#transact`: when reauth catches `e`, line 1500 calls `this.#disconnect()` (synchronously
 * triggering `authorizationCache.clear()` and incrementing `#connectionGeneration`), then line
 * 1501 immediately throws `new Error(getErrorMessage(e), { cause: e })`, which `#transact`
 * line 1552 catches and discards into `await new Promise(() => {})` because the generation
 * changed with `cancelOnDisconnect = false`.
 *
 * This single-microtask passive observer runs ONLY during that exact synchronous turn after
 * `onClear` fires during an active MWA signing guard so the real upstream `cause` (protocol
 * error code + message) is never lost to line 1552's black hole, and restores `globalThis.Error`
 * immediately upon capture or in the very next microtask.
 */
export function captureNextMicrotaskErrorCause(onCaptured: (cause: unknown) => void): void {
  if (typeof globalThis === "undefined" || typeof globalThis.Error !== "function") return;
  const OrigError = globalThis.Error;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    try {
      if (globalThis.Error === WrappedError) {
        globalThis.Error = OrigError;
      }
    } catch {
      /* ignore non-writable Error global */
    }
  };
  const inspectOptions = (options: unknown) => {
    if (
      options &&
      typeof options === "object" &&
      "cause" in options &&
      (options as { cause?: unknown }).cause !== undefined
    ) {
      onCaptured((options as { cause?: unknown }).cause);
      restore();
    }
  };
  const WrappedError: ErrorConstructor = new Proxy(OrigError, {
    construct(target, argArray, newTarget): Error {
      inspectOptions(argArray[1]);
      return Reflect.construct(
        target,
        argArray,
        newTarget === WrappedError ? target : newTarget
      ) as Error;
    },
    apply(target, thisArg, argArray): Error {
      inspectOptions(argArray[1]);
      return Reflect.apply(target, thisArg, argArray) as Error;
    },
  });
  try {
    globalThis.Error = WrappedError;
  } catch {
    return;
  }
  queueMicrotask(restore);
}

export function createAndroidWallets(
  cluster: ClusterName,
  userAgent?: string | null
): Adapter[] {
  if (typeof window === "undefined") return [];
  const ua = userAgent !== undefined ? userAgent : window.navigator?.userAgent ?? "";
  if (!isAndroidBrowser(ua)) return [];
  const chain = mwaChainForCluster(cluster);
  if (userAgent === undefined) {
    installAndroidLoopbackFetchCompat(ua);
    syncStoredMwaWalletSelection(chain);
  }

  const inFlightAborts = new Set<
    (errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void
  >();
  let explicitDisconnectInProgress = false;
  let adapterRef: SolanaMobileWalletAdapter | null = null;
  let lastAuthMeta = `chain=${chain}`;
  let lastWalletUriBase: string | null = null;

  const recordAuthMeta = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const rec = raw as {
      chain?: unknown;
      wallet_uri_base?: unknown;
      auth_token?: unknown;
      capabilities?: { features?: unknown; supports_sign_and_send_transactions?: unknown };
    };
    let uriHost = "none";
    if (typeof rec.wallet_uri_base === "string" && rec.wallet_uri_base.trim()) {
      const trimmedBase = rec.wallet_uri_base.trim();
      lastWalletUriBase = trimmedBase;
      try {
        const parsed = new URL(trimmedBase);
        uriHost =
          parsed.protocol === "http:" || parsed.protocol === "https:"
            ? parsed.host || trimmedBase
            : `${parsed.protocol}//${parsed.host}`;
      } catch {
        uriHost = "invalid";
      }
    } else {
      lastWalletUriBase = null;
    }
    const featList = Array.isArray(rec.capabilities?.features)
      ? rec.capabilities.features.filter((f): f is string => typeof f === "string")
      : [];
    const signTx = featList.includes("solana:signTransactions") ? 1 : 0;
    const sendTx = rec.capabilities?.supports_sign_and_send_transactions ? 1 : 0;
    lastAuthMeta = `chain=${typeof rec.chain === "string" ? rec.chain : chain},uriBase=${uriHost},tok=${rec.auth_token ? 1 : 0},signTx=${signTx},sendTx=${sendTx}`;
  };

  const authorizationResultCache = createResilientMwaAuthorizationCache(chain, {
    onSet: recordAuthMeta,
    onGet: recordAuthMeta,
    onClear: () => {
      if (explicitDisconnectInProgress || inFlightAborts.size === 0) return;
      let capturedCause: unknown;
      captureNextMicrotaskErrorCause((cause) => {
        if (capturedCause === undefined) {
          capturedCause = cause;
        }
      });
      const errFactory = (ctx: MwaGuardContext) => {
        const diag = `elapsed=${ctx.elapsedMs}ms,leave=${ctx.didLeavePage ? 1 : 0},hide=${ctx.didHidePage ? 1 : 0},${lastAuthMeta}${summarizeSocketTrace(ctx.socketTrace)}`;
        const walletConnectedOrReauth =
          ctx.didLeavePage ||
          Boolean(ctx.socketTrace && ctx.socketTrace.opened > 0) ||
          capturedCause !== undefined;
        return walletConnectedOrReauth
          ? new MwaReauthClearedError(
              `reauth failed (${diag}) (ERROR_REAUTH_CLEARED)`,
              {
                ...(capturedCause !== undefined ? { cause: capturedCause } : {}),
                ...(lastWalletUriBase ? { walletUriBase: lastWalletUriBase } : {}),
              }
            )
          : new MwaWalletNotLaunchedError(
              `MWA authorization cache cleared before wallet opened (${diag}) (ERROR_WALLET_NOT_LAUNCHED)`
            );
      };
      const pending = Array.from(inFlightAborts);
      inFlightAborts.clear();
      for (const abort of pending) {
        abort(errFactory);
      }
      queueMicrotask(() => {
        if (adapterRef && !adapterRef.connected) {
          adapterRef.emit("disconnect");
        }
      });
    },
  });

  const appIdentity = resolveMwaIdentity();
  const getDiagMeta = () => `${lastAuthMeta},icon=${appIdentity.icon}`;

  const adapter = new SolanaMobileWalletAdapter({
    addressSelector: createDefaultAddressSelector(),
    appIdentity,
    authorizationResultCache,
    chain,
    onWalletNotFound: createDefaultWalletNotFoundHandler(),
  });
  adapterRef = adapter;

  hardenMwaAdapter(
    adapter,
    inFlightAborts,
    (active) => {
      explicitDisconnectInProgress = active;
      if (active) {
        lastWalletUriBase = null;
      }
    },
    () => authorizationResultCache.clear(),
    getDiagMeta
  );

  if (userAgent === undefined) {
    adapter.on("connect", () => {
      if (didUnblockPromptInSession) {
        loopbackSessionConfirmed = true;
      }
    });
  }
  return [adapter];
}
