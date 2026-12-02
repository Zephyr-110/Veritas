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

const LOOPBACK_FETCH_PATCHED = Symbol("veritas.mwaLoopbackFetch");
const LOOPBACK_PERMS_PATCHED = Symbol("veritas.mwaLoopbackPermissions");
const LOOPBACK_WS_PROBE_PORT = 49152;
const LOOPBACK_WS_PROBE_TIMEOUT_MS = 1200;

let activePromptProxy: LoopbackPromptProxy | null = null;
let didUnblockPromptInSession = false;
let loopbackSessionConfirmed = false;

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
  const adapter = new SolanaMobileWalletAdapter({
    addressSelector: createDefaultAddressSelector(),
    appIdentity: { ...VERITAS_MWA_IDENTITY },
    authorizationResultCache: createDefaultAuthorizationResultCache(),
    chain: mwaChainForCluster(cluster),
    onWalletNotFound: createDefaultWalletNotFoundHandler(),
  });
  if (userAgent === undefined) {
    adapter.on("connect", () => {
      if (didUnblockPromptInSession) {
        loopbackSessionConfirmed = true;
      }
    });
  }
  return [adapter];
}
