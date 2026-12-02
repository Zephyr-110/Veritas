import type { Adapter } from "@solana/wallet-adapter-base";
import {
  SolanaMobileWalletAdapter,
  createDefaultAddressSelector,
  createDefaultAuthorizationResultCache,
  createDefaultWalletNotFoundHandler,
} from "@solana-mobile/wallet-adapter-mobile";
import type { ClusterName } from "@/lib/types";

export const VERITAS_MWA_IDENTITY = {
  name: "Veritas",
  uri: "https://veritas.zephyr110.com",
  icon: "/favicon.svg",
} as const;

export type MwaChain = "solana:devnet" | "solana:testnet" | "solana:mainnet";

type LoopbackRequestInit = RequestInit & {
  targetAddressSpace?: "loopback" | "local" | "public";
};

type PatchedFetch = typeof fetch & {
  [LOOPBACK_FETCH_PATCHED]?: true;
};

const LOOPBACK_FETCH_PATCHED = Symbol("veritas.mwaLoopbackFetch");
const LOOPBACK_WS_PROBE_PORT = 49152;
const LOOPBACK_WS_PROBE_TIMEOUT_MS = 1500;

const ANDROID_WEBVIEW_RE =
  /(WebView|Version\/.+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+)|; wv\).+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+))/i;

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

async function queryLoopbackPermissionState(): Promise<PermissionState | null> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) return null;
  try {
    const status = await navigator.permissions.query({
      name: "loopback-network" as PermissionName,
    });
    return status.state;
  } catch {
    return null;
  }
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
 * device") prompt. `@solana-mobile/wallet-standard-mobile@0.7.1`'s "Continue to Allow"
 * button calls bare `fetch("http://localhost")` inside `try {} catch {}`, which fails
 * silently without showing Chrome's prompt.
 *
 * This probe runs synchronously on the first call (preserving user activation),
 * starting with `127.0.0.1` + `targetAddressSpace: "loopback"` (immune to DNS/VPN
 * Fake-IP), and only falls back further if `loopback-network` is still `"prompt"`.
 */
export async function probeAndroidLoopbackPermission(
  origFetch: typeof fetch
): Promise<Response> {
  let lastError: unknown;

  // Step 1 (synchronous in user gesture): IP literal + official Chrome 150+ hint
  try {
    return await origFetch("http://127.0.0.1", {
      targetAddressSpace: "loopback",
    } as LoopbackRequestInit);
  } catch (err) {
    lastError = err;
  }

  if ((await queryLoopbackPermissionState()) !== "prompt") {
    throw lastError;
  }

  // Step 2: hostname + official Chrome 150+ hint
  try {
    return await origFetch("http://localhost", {
      targetAddressSpace: "loopback",
    } as LoopbackRequestInit);
  } catch (err) {
    lastError = err;
  }

  if ((await queryLoopbackPermissionState()) !== "prompt") {
    throw lastError;
  }

  // Step 3: WebSocket probe on an ephemeral MWA-range port (triggers LNA directly)
  await probeLoopbackWebSocket(`ws://127.0.0.1:${LOOPBACK_WS_PROBE_PORT}/solana-wallet`);

  if ((await queryLoopbackPermissionState()) !== "prompt") {
    throw lastError;
  }

  // Step 4: legacy bare localhost fetch for pre-145 Chromium builds
  return await origFetch("http://localhost");
}

/**
 * Android-only shim upgrading `@solana-mobile/wallet-standard-mobile`'s bare
 * `fetch("http://localhost")` permission probe for Chrome 150-158 compatibility.
 * Never installed on desktop, iOS, WebViews, or SSR; passes every other fetch untouched.
 */
export function installAndroidLoopbackFetchCompat(
  userAgent?: string | null
): (() => void) | null {
  if (typeof window === "undefined" || typeof window.fetch !== "function") return null;
  const ua = userAgent !== undefined ? userAgent : window.navigator?.userAgent ?? "";
  if (!isAndroidBrowser(ua)) return null;

  const currentFetch = window.fetch as PatchedFetch;
  if (currentFetch[LOOPBACK_FETCH_PATCHED]) return null;

  const origFetch = currentFetch.bind(window);
  const wrappedFetch: PatchedFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (input === "http://localhost" && init === undefined) {
      return probeAndroidLoopbackPermission(origFetch);
    }
    return origFetch(input, init);
  };
  wrappedFetch[LOOPBACK_FETCH_PATCHED] = true;
  window.fetch = wrappedFetch;

  return () => {
    if (window.fetch === wrappedFetch) {
      window.fetch = currentFetch;
    }
  };
}

export function createAndroidWallets(
  cluster: ClusterName,
  userAgent?: string | null
): Adapter[] {
  if (typeof window === "undefined") return [];
  const ua = userAgent !== undefined ? userAgent : window.navigator?.userAgent ?? "";
  if (!isAndroidBrowser(ua)) return [];
  if (userAgent === undefined) {
    installAndroidLoopbackFetchCompat(ua);
  }
  return [
    new SolanaMobileWalletAdapter({
      addressSelector: createDefaultAddressSelector(),
      appIdentity: { ...VERITAS_MWA_IDENTITY },
      authorizationResultCache: createDefaultAuthorizationResultCache(),
      chain: mwaChainForCluster(cluster),
      onWalletNotFound: createDefaultWalletNotFoundHandler(),
    }),
  ];
}
