// @vitest-environment-options { "url": "https://veritas.zephyr110.com/" }
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SolanaMobileWalletAdapter,
  SolanaMobileWalletAdapterWalletName,
} from "@solana-mobile/wallet-adapter-mobile";
import { Keypair } from "@solana/web3.js";
import type { Adapter } from "@solana/wallet-adapter-base";
import {
  CLIENT_DIAG_ENDPOINT,
  reportClientDiag,
  reportClientDiagOnce,
  scrubDiagSecrets,
} from "./client-diag";
import {
  MWA_AUTH_CACHE_KEY,
  MWA_LOOPBACK_CONFIRMED_KEY,
  MwaReauthClearedError,
  MwaWalletNotLaunchedError,
  VERITAS_MWA_IDENTITY,
  WALLET_NAME_STORAGE_KEY,
  autoConnectMobileWallet,
  buildPhantomBrowseUrl,
  buildSolflareBrowseUrl,
  captureNextMicrotaskErrorCause,
  createAndroidWallets,
  createResilientMwaAuthorizationCache,
  encodeBase58,
  ensureMwaUserActivation,
  extractMwaUriBaseFromError,
  installAndroidLoopbackFetchCompat,
  isAndroidBrowser,
  isAndroidWebView,
  isIosBrowser,
  isKnownOtherMwaWalletUriBase,
  isPhantomMwaReauthRejectedError,
  isPhantomMwaUriBase,
  isSolanaMobileWebShell,
  markUserWalletSelect,
  mwaChainForCluster,
  normalizeCachedMwaAuthorization,
  normalizeMwaSignature,
  probeAndroidLoopbackPermission,
  resolveMwaIdentity,
  runWithMwaTxGuard,
  syncStoredMwaWalletSelection,
  type MwaGuardContext,
} from "./mwa";

const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";
const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";
const SOLANA_WEB_SHELL_UA =
  "Mozilla/5.0 (Linux; Android 14; Saga; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 Solana Mobile Web Shell";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAC_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const IOS_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

function cleanupMwaModals() {
  document
    .querySelectorAll(
      "mobile-wallet-adapter-loopback-permission-modal, mobile-wallet-adapter-local-connection-modal, mobile-wallet-adapter-loopback-blocked-modal, mobile-wallet-adapter-loading-spinner, mobile-wallet-adapter-error-modal, [data-testid='mwa-user-activation-modal'], [data-testid='mwa-relaunch-modal']"
    )
    .forEach((el) => el.remove());
  window.localStorage.removeItem(MWA_AUTH_CACHE_KEY);
  window.localStorage.removeItem(MWA_LOOPBACK_CONFIRMED_KEY);
  window.localStorage.removeItem(WALLET_NAME_STORAGE_KEY);
}

describe("Android Mobile Wallet Adapter (MWA) helpers", () => {
  afterEach(() => {
    cleanupMwaModals();
    vi.restoreAllMocks();
  });

  it("activates only on Android non-WebView browsers and Solana Mobile Web Shell", () => {
    expect(isAndroidBrowser(ANDROID_CHROME_UA)).toBe(true);
    expect(isAndroidBrowser(SOLANA_WEB_SHELL_UA)).toBe(true);
    expect(isSolanaMobileWebShell(SOLANA_WEB_SHELL_UA)).toBe(true);

    expect(isAndroidWebView(ANDROID_WEBVIEW_UA)).toBe(true);
    expect(isAndroidBrowser(ANDROID_WEBVIEW_UA)).toBe(false);
    expect(isAndroidBrowser(DESKTOP_CHROME_UA)).toBe(false);
    expect(isAndroidBrowser(MAC_SAFARI_UA)).toBe(false);
    expect(isAndroidBrowser(IOS_SAFARI_UA)).toBe(false);
    expect(isAndroidBrowser("")).toBe(false);
    expect(isAndroidBrowser(null)).toBe(false);
    expect(isAndroidBrowser(undefined)).toBe(false);
  });

  it("maps Veritas clusters to MWA CAIP-2 chains accurately", () => {
    expect(mwaChainForCluster("devnet")).toBe("solana:devnet");
    expect(mwaChainForCluster("localnet")).toBe("solana:devnet");
    expect(mwaChainForCluster("testnet")).toBe("solana:testnet");
    expect(mwaChainForCluster("mainnet-beta")).toBe("solana:mainnet");
  });

  it("uses the Veritas production identity and existing 512x512 PNG icon", () => {
    expect(VERITAS_MWA_IDENTITY).toEqual({
      name: "Veritas",
      uri: "https://veritas.zephyr110.com",
      icon: "/icon-512.png",
    });

    const png = readFileSync(path.resolve(process.cwd(), "public/icon-512.png"));
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);
  });

  it("returns an empty wallet list on desktop, iOS, and Android WebView (zero desktop change)", () => {
    expect(createAndroidWallets("devnet", DESKTOP_CHROME_UA)).toEqual([]);
    expect(createAndroidWallets("devnet", MAC_SAFARI_UA)).toEqual([]);
    expect(createAndroidWallets("devnet", IOS_SAFARI_UA)).toEqual([]);
    expect(createAndroidWallets("devnet", ANDROID_WEBVIEW_UA)).toEqual([]);
  });

  it("returns a configured SolanaMobileWalletAdapter instance on Android Chrome", () => {
    const wallets = createAndroidWallets("devnet", ANDROID_CHROME_UA);
    expect(wallets).toHaveLength(1);
    expect(wallets[0]).toBeInstanceOf(SolanaMobileWalletAdapter);
    expect(wallets[0].name).toBe(SolanaMobileWalletAdapterWalletName);
  });

  it("never patches window.fetch or navigator.permissions on desktop, iOS, or Android WebView", () => {
    const origFetch = window.fetch;
    const origPermissions = navigator.permissions;
    const origQuery = vi.fn(async () => ({ state: "prompt" as PermissionState }));
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: { query: origQuery },
    });
    try {
      expect(installAndroidLoopbackFetchCompat(DESKTOP_CHROME_UA)).toBeNull();
      expect(installAndroidLoopbackFetchCompat(IOS_SAFARI_UA)).toBeNull();
      expect(installAndroidLoopbackFetchCompat(ANDROID_WEBVIEW_UA)).toBeNull();
      expect(window.fetch).toBe(origFetch);
      expect(navigator.permissions.query).toBe(origQuery);
    } finally {
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
    }
  });

  it("upgrades bare http://localhost loopback probe with targetAddressSpace on Android Chrome while passing other fetches and permissions through", async () => {
    const origFetch = window.fetch;
    const origPermissions = navigator.permissions;
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    let permState: PermissionState = "prompt";

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      if (input === "http://127.0.0.1") {
        // Simulate user approving Chrome 158's loopback-network prompt on Probe 1
        permState = "granted";
        throw new TypeError("Failed to fetch");
      }
      return new Response("ok");
    });

    const otherStatus = { name: "notifications", state: "granted" as PermissionState };
    const origQuery = vi.fn(async (desc: PermissionDescriptor) => {
      if ((desc as { name?: string }).name === "notifications") return otherStatus;
      return { name: "loopback-network", state: permState, onchange: null };
    });

    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: mockFetch,
    });
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: { query: origQuery },
    });

    const restore = installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA);
    expect(restore).not.toBeNull();
    // Idempotent: second install is a no-op
    expect(installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA)).toBeNull();

    try {
      // Unrelated API fetch passes straight through untouched
      await window.fetch("https://veritas.zephyr110.com/api/markets", { method: "GET" });
      expect(calls[0]).toEqual({
        input: "https://veritas.zephyr110.com/api/markets",
        init: { method: "GET" },
      });

      // Unrelated permission queries return the exact underlying PermissionStatus
      const notifStatus = await navigator.permissions.query({ name: "notifications" });
      expect(notifStatus).toBe(otherStatus);

      // Bare SDK probe upgrades to 127.0.0.1 + targetAddressSpace: "loopback" and stops once granted
      await expect(window.fetch("http://localhost")).rejects.toThrow("Failed to fetch");
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({
        input: "http://127.0.0.1",
        init: { targetAddressSpace: "loopback" },
      });
    } finally {
      restore?.();
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
    }
  });

  it("falls back through localhost hint, ephemeral no-cors fetch, WebSocket probe, and legacy fetch, then calls onStalledPrompt if permission stays prompt", async () => {
    const origPermissions = navigator.permissions;
    const origWs = globalThis.WebSocket;
    const fetchCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const wsUrls: string[] = [];
    const onStalledPrompt = vi.fn();

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ input, init });
      throw new TypeError("Failed to fetch");
    });

    class FakeWebSocket {
      private listeners: Record<string, Array<() => void>> = {};
      constructor(url: string) {
        wsUrls.push(url);
        queueMicrotask(() => {
          (this.listeners.error ?? []).forEach((fn) => fn());
        });
      }
      addEventListener(type: string, fn: () => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      close() {
        /* noop */
      }
    }

    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        query: vi.fn(async () => ({ state: "prompt" as PermissionState })),
      },
    });
    Object.defineProperty(globalThis, "WebSocket", {
      writable: true,
      configurable: true,
      value: FakeWebSocket,
    });

    try {
      await expect(
        probeAndroidLoopbackPermission(mockFetch as unknown as typeof fetch, { onStalledPrompt })
      ).rejects.toThrow("Failed to fetch");
      expect(fetchCalls).toEqual([
        { input: "http://127.0.0.1", init: { targetAddressSpace: "loopback" } },
        { input: "http://localhost", init: { targetAddressSpace: "loopback" } },
        {
          input: "http://127.0.0.1:49152/solana-wallet",
          init: { mode: "no-cors", targetAddressSpace: "loopback" },
        },
        { input: "http://localhost", init: undefined },
      ]);
      expect(wsUrls).toEqual(["ws://127.0.0.1:49152/solana-wallet"]);
      expect(onStalledPrompt).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
      Object.defineProperty(globalThis, "WebSocket", {
        writable: true,
        configurable: true,
        value: origWs,
      });
    }
  });

  it("breaks Chrome 158 LoopbackPermissionModal deadlock end-to-end with real SolanaMobileWalletAdapter when no browser prompt appears", async () => {
    const origFetch = window.fetch;
    const origPermissions = navigator.permissions;
    const origWs = globalThis.WebSocket;
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");

    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    class RejectingWebSocket {
      private listeners: Record<string, Array<() => void>> = {};
      constructor() {
        queueMicrotask(() => {
          (this.listeners.error ?? []).forEach((fn) => fn());
        });
      }
      addEventListener(type: string, fn: () => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      close() {
        /* noop */
      }
    }

    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: fetchMock,
    });
    Object.defineProperty(globalThis, "WebSocket", {
      writable: true,
      configurable: true,
      value: RejectingWebSocket,
    });
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        // Simulates Chrome 158 returning "prompt" and NEVER firing onchange on ECONNREFUSED probes
        query: vi.fn(async () => ({
          name: "loopback-network",
          state: "prompt" as PermissionState,
          onchange: null as ((ev: Event) => void) | null,
        })),
      },
    });

    const restore = installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA);
    expect(restore).not.toBeNull();

    try {
      const [adapter] = createAndroidWallets("devnet");
      expect(adapter).toBeInstanceOf(SolanaMobileWalletAdapter);

      const connectPromise = adapter.connect();

      // 1. SDK opens LoopbackPermissionModal ("Allow connections to your wallet")
      const permModal = await waitFor(() =>
        document.querySelector("mobile-wallet-adapter-loopback-permission-modal")
      );
      const continueBtn = await waitFor(() =>
        permModal.shadowRoot?.querySelector<HTMLButtonElement>("button.action")
      );
      expect(continueBtn.textContent).toContain("Continue to Allow");

      // 2. Clicking "Continue to Allow" runs probes and unblocks into LocalConnectionModal
      continueBtn.click();

      const readyModal = await waitFor(() =>
        document.querySelector("mobile-wallet-adapter-local-connection-modal")
      );
      expect(document.querySelector("mobile-wallet-adapter-loopback-permission-modal")).toBeNull();

      const connectWalletBtn = await waitFor(() =>
        readyModal.shadowRoot?.querySelector<HTMLButtonElement>("button.action")
      );
      expect(connectWalletBtn.textContent).toContain("Connect Wallet");

      // 3. Cleanly dismiss the ready modal so connect() rejects with cancellation
      const backdrop = readyModal.shadowRoot?.querySelector<HTMLElement>(".backdrop");
      backdrop?.click();
      await expect(connectPromise).rejects.toThrow(/cancelled/i);
    } finally {
      restore?.();
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
      Object.defineProperty(globalThis, "WebSocket", {
        writable: true,
        configurable: true,
        value: origWs,
      });
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("preserves native Chrome denial flow when browser transitions loopback-network to denied", async () => {
    const origFetch = window.fetch;
    const origPermissions = navigator.permissions;
    const origMatchMedia = window.matchMedia;
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");

    const realStatus = {
      name: "loopback-network",
      state: "prompt" as PermissionState,
      onchange: null as ((ev: Event) => void) | null,
    };

    const fetchMock = vi.fn(async () => {
      // Simulate Chrome native prompt where user clicks "Block"
      realStatus.state = "denied";
      realStatus.onchange?.(new Event("change"));
      throw new TypeError("Failed to fetch");
    });

    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: fetchMock,
    });
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        query: vi.fn(async () => realStatus),
      },
    });

    const restore = installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA);
    expect(restore).not.toBeNull();

    try {
      const [adapter] = createAndroidWallets("devnet");
      const connectPromise = adapter.connect();

      const permModal = await waitFor(() =>
        document.querySelector("mobile-wallet-adapter-loopback-permission-modal")
      );
      const continueBtn = await waitFor(() =>
        permModal.shadowRoot?.querySelector<HTMLButtonElement>("button.action")
      );
      continueBtn.click();

      // Must reject with blocked error and show the red LoopbackBlockedModal, NOT LocalConnectionModal
      await expect(connectPromise).rejects.toThrow(/Local Network Access permission denied/i);
      expect(document.querySelector("mobile-wallet-adapter-local-connection-modal")).toBeNull();
      expect(document.querySelector("mobile-wallet-adapter-loopback-blocked-modal")).not.toBeNull();
    } finally {
      restore?.();
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: origMatchMedia,
      });
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("remembers confirmed loopback session after connect while still honoring browser-level denied", async () => {
    const origFetch = window.fetch;
    const origPermissions = navigator.permissions;
    const origWs = globalThis.WebSocket;
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");

    let realState: PermissionState = "prompt";

    class RejectingWebSocket {
      private listeners: Record<string, Array<() => void>> = {};
      constructor() {
        queueMicrotask(() => {
          (this.listeners.error ?? []).forEach((fn) => fn());
        });
      }
      addEventListener(type: string, fn: () => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      close() {
        /* noop */
      }
    }

    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });
    Object.defineProperty(globalThis, "WebSocket", {
      writable: true,
      configurable: true,
      value: RejectingWebSocket,
    });
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        query: vi.fn(async () => ({
          name: "loopback-network",
          get state() {
            return realState;
          },
          onchange: null as ((ev: Event) => void) | null,
        })),
      },
    });

    const restore = installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA);
    expect(restore).not.toBeNull();

    try {
      const [adapter] = createAndroidWallets("devnet");
      const connectPromise = adapter.connect();

      const permModal = await waitFor(() =>
        document.querySelector("mobile-wallet-adapter-loopback-permission-modal")
      );
      const continueBtn = await waitFor(() =>
        permModal.shadowRoot?.querySelector<HTMLButtonElement>("button.action")
      );
      continueBtn.click();

      const readyModal = await waitFor(() =>
        document.querySelector("mobile-wallet-adapter-local-connection-modal")
      );
      readyModal.shadowRoot?.querySelector<HTMLElement>(".backdrop")?.click();
      await expect(connectPromise).rejects.toThrow(/cancelled/i);

      // Before a real connect event fires, query still reports "prompt"
      const beforeConnect = await navigator.permissions.query({
        name: "loopback-network" as PermissionName,
      });
      expect(beforeConnect.state).toBe("prompt");

      // Once the adapter emits "connect" after unblocking, subsequent transactions skip the deadlocked modal
      adapter.emit("connect", null as never);
      const afterConnect = await navigator.permissions.query({
        name: "loopback-network" as PermissionName,
      });
      expect(afterConnect.state).toBe("granted");

      // Browser-level denial ALWAYS wins over session confirmation
      realState = "denied";
      const afterDeny = await navigator.permissions.query({
        name: "loopback-network" as PermissionName,
      });
      expect(afterDeny.state).toBe("denied");
    } finally {
      restore?.();
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
      Object.defineProperty(globalThis, "WebSocket", {
        writable: true,
        configurable: true,
        value: origWs,
      });
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("restores MWA connection silently across page refresh even with partial capabilities or Buffer-JSON publicKey, and syncs missing walletName", async () => {
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    const kp = Keypair.generate();
    const addr = kp.publicKey.toBase58();

    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });

    try {
      // Simulate a cached authorization with Buffer-JSON publicKey and missing capabilities.features
      window.localStorage.setItem(
        MWA_AUTH_CACHE_KEY,
        JSON.stringify({
          auth_token: "tok-refresh-1",
          accounts: [
            {
              address: addr,
              publicKey: { type: "Buffer", data: Array.from(kp.publicKey.toBytes()) },
            },
          ],
          capabilities: {
            supports_sign_and_send_transactions: true,
          },
        })
      );
      // walletName was missing or cleared earlier
      window.localStorage.removeItem(WALLET_NAME_STORAGE_KEY);

      expect(syncStoredMwaWalletSelection("solana:devnet")).toBe(true);
      expect(window.localStorage.getItem(WALLET_NAME_STORAGE_KEY)).toBe(
        JSON.stringify(SolanaMobileWalletAdapterWalletName)
      );

      const normalized = normalizeCachedMwaAuthorization(
        JSON.parse(window.localStorage.getItem(MWA_AUTH_CACHE_KEY)!),
        "solana:devnet"
      );
      expect(normalized).toBeDefined();
      expect((normalized!.capabilities as { features: string[] }).features).toEqual([
        "solana:signTransactions",
      ]);

      const [adapter] = createAndroidWallets("devnet", ANDROID_CHROME_UA);
      const onConnect = vi.fn();
      adapter.on("connect", onConnect);

      await adapter.autoConnect();

      expect(adapter.connected).toBe(true);
      expect(adapter.publicKey?.toBase58()).toBe(addr);
      expect(onConnect).toHaveBeenCalledTimes(1);
    } finally {
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("never lets persisted loopback flags or cached MWA authorization override real browser prompt/denied state across reloads", async () => {
    const origPermissions = navigator.permissions;
    let realState: PermissionState = "prompt";
    const kp = Keypair.generate();

    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        query: vi.fn(async () => ({
          name: "loopback-network",
          get state() {
            return realState;
          },
          onchange: null as ((ev: Event) => void) | null,
        })),
      },
    });

    // Even if a legacy persisted flag AND a valid cached MWA auth exist, real browser "prompt" must NOT be overridden
    window.localStorage.setItem(MWA_LOOPBACK_CONFIRMED_KEY, "1");
    window.localStorage.setItem(
      MWA_AUTH_CACHE_KEY,
      JSON.stringify({
        auth_token: "tok-cached-1",
        accounts: [{ address: kp.publicKey.toBase58(), publicKey: Array.from(kp.publicKey.toBytes()) }],
        capabilities: { features: ["solana:signTransactions"], supports_sign_and_send_transactions: true },
      })
    );

    const restore = installAndroidLoopbackFetchCompat(ANDROID_CHROME_UA);
    expect(restore).not.toBeNull();
    // Stale persisted flag from older builds is cleaned up immediately
    expect(window.localStorage.getItem(MWA_LOOPBACK_CONFIRMED_KEY)).toBeNull();
    expect(syncStoredMwaWalletSelection("solana:devnet")).toBe(true);

    try {
      const promptStatus = await navigator.permissions.query({
        name: "loopback-network" as PermissionName,
      });
      expect(promptStatus.state).toBe("prompt");

      realState = "denied";
      const deniedStatus = await navigator.permissions.query({
        name: "loopback-network" as PermissionName,
      });
      expect(deniedStatus.state).toBe("denied");
    } finally {
      restore?.();
      Object.defineProperty(navigator, "permissions", {
        writable: true,
        configurable: true,
        value: origPermissions,
      });
    }
  });

  it("resolveMwaIdentity uses the active HTTPS origin while preserving the relative PNG icon URI", () => {
    expect(resolveMwaIdentity()).toEqual({
      name: "Veritas",
      uri: "https://veritas.zephyr110.com",
      icon: "/icon-512.png",
    });
  });

  it("autoConnectMobileWallet keeps desktop & explicit user select immediate, retries mobile WebView bridges, and never throws to wipe walletName", async () => {
    // 1. Desktop returns true immediately
    const desktopAdapter = { name: "Phantom", connected: false, autoConnect: vi.fn(), connect: vi.fn() } as unknown as Adapter;
    expect(await autoConnectMobileWallet(desktopAdapter, { userAgent: DESKTOP_CHROME_UA })).toBe(true);

    // 2. Explicit user selection on mobile returns true so WalletProvider calls adapter.connect()
    markUserWalletSelect();
    expect(await autoConnectMobileWallet(desktopAdapter, { userAgent: ANDROID_CHROME_UA })).toBe(true);

    // 3. Mobile MWA refresh swallows transient errors and returns false so walletName stays intact
    const suppressEvents: boolean[] = [];
    const mwaAdapter = {
      name: SolanaMobileWalletAdapterWalletName,
      connected: false,
      autoConnect: vi.fn().mockRejectedValue(new Error("transient")),
      connect: vi.fn(),
    } as unknown as Adapter;
    expect(
      await autoConnectMobileWallet(mwaAdapter, {
        userAgent: ANDROID_CHROME_UA,
        onSuppressErrorsChange: (v) => suppressEvents.push(v),
      })
    ).toBe(false);
    expect(mwaAdapter.autoConnect).toHaveBeenCalledTimes(1);
    expect(mwaAdapter.connect).not.toHaveBeenCalled();
    expect(suppressEvents).toEqual([true, false]);

    // 4. Mobile wallet in-app WebView retries silent autoConnect then falls back to connect()
    let webviewConnected = false;
    const webviewAdapter = {
      name: "Phantom",
      get connected() {
        return webviewConnected;
      },
      autoConnect: vi.fn().mockRejectedValue(new Error("silent not supported")),
      connect: vi.fn().mockImplementation(async () => {
        webviewConnected = true;
      }),
    } as unknown as Adapter;
    expect(
      await autoConnectMobileWallet(webviewAdapter, {
        userAgent: ANDROID_WEBVIEW_UA,
        retryDelayMs: 5,
      })
    ).toBe(false);
    expect(webviewAdapter.autoConnect).toHaveBeenCalledTimes(2);
    expect(webviewAdapter.connect).toHaveBeenCalledTimes(1);
    expect(webviewAdapter.connected).toBe(true);
  });

  it("runWithMwaTxGuard breaks upstream reauthorization-clear infinite hangs and distinguishes never-launched vs reauth-cleared without falsely blaming user rejection", async () => {
    const aborts = new Set<(errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void>();
    const cache = createResilientMwaAuthorizationCache("solana:devnet", {
      onClear: () => {
        const factory = (ctx: MwaGuardContext) =>
          ctx.didLeavePage
            ? new MwaReauthClearedError("MWA reauth failed (ERROR_REAUTH_CLEARED)")
            : new MwaWalletNotLaunchedError("Wallet never opened (ERROR_WALLET_NOT_LAUNCHED)");
        aborts.forEach((fn) => fn(factory));
      },
    });

    const spinner = document.createElement("mobile-wallet-adapter-loading-spinner");
    document.body.appendChild(spinner);

    // Case 1: Cache clears when page never left -> MwaWalletNotLaunchedError (never walletAuthRejected!)
    const unlaunched = runWithMwaTxGuard(
      () =>
        new Promise<string>(() => {
          void cache.clear();
        }),
      {
        registerAbort: (abort) => {
          aborts.add(abort);
          return () => aborts.delete(abort);
        },
        canRelaunch: () => false,
        opts: { signTimeoutMs: 5000, launchCheckMs: 5000, returnGraceMs: 5000, reauthClearGraceMs: 30 },
      }
    );

    await expect(unlaunched).rejects.toBeInstanceOf(MwaWalletNotLaunchedError);
    expect(document.querySelector("mobile-wallet-adapter-loading-spinner")).toBeNull();

    // Case 2: Page left to wallet (blur) then reauth cleared -> MwaReauthClearedError (never walletAuthRejected!)
    const reauthCleared = runWithMwaTxGuard(() => new Promise<string>(() => {}), {
      registerAbort: (abort) => {
        aborts.add(abort);
        return () => aborts.delete(abort);
      },
      canRelaunch: () => false,
      opts: { signTimeoutMs: 5000, launchCheckMs: 5000, returnGraceMs: 5000, reauthClearGraceMs: 30 },
    });
    window.dispatchEvent(new Event("blur"));
    void cache.clear();
    await expect(reauthCleared).rejects.toBeInstanceOf(MwaReauthClearedError);
  });

  it("runWithMwaTxGuard offers a fresh-gesture relaunch prompt when wallet never opened and succeeds on tap, or rejects cleanly as not-launched on cancel", async () => {
    // 1. Launch timeout with !didLeavePage -> opens relaunch modal -> tapping Open wallet retries and resolves
    let attempt = 0;
    const retryPromise = runWithMwaTxGuard(
      () => {
        attempt += 1;
        if (attempt === 1) return new Promise<string>(() => {});
        return Promise.resolve("signed-after-relaunch");
      },
      {
        registerAbort: () => () => {},
        canRelaunch: () => true,
        opts: { launchCheckMs: 40, signTimeoutMs: 5000, returnGraceMs: 5000 },
      }
    );

    const confirmBtn = await waitFor(() =>
      document.querySelector<HTMLButtonElement>("[data-testid='mwa-relaunch-confirm']")
    );
    confirmBtn.click();
    await expect(retryPromise).resolves.toBe("signed-after-relaunch");
    expect(attempt).toBe(2);

    // 2. Cancelling the relaunch modal rejects with MwaWalletNotLaunchedError (NOT walletAuthRejected)
    const cancelPromise = runWithMwaTxGuard(() => new Promise<string>(() => {}), {
      registerAbort: () => () => {},
      canRelaunch: () => true,
      opts: { launchCheckMs: 40, signTimeoutMs: 5000, returnGraceMs: 5000 },
    });
    const cancelBtn = await waitFor(() =>
      document.querySelector<HTMLButtonElement>("[data-testid='mwa-relaunch-cancel']")
    );
    cancelBtn.click();
    await expect(cancelPromise).rejects.toBeInstanceOf(MwaWalletNotLaunchedError);

    // 3. Visibility-return grace fires after user switches back from wallet with no response
    const returnPromise = runWithMwaTxGuard(() => new Promise<string>(() => {}), {
      registerAbort: () => () => {},
      opts: { launchCheckMs: 5000, signTimeoutMs: 5000, returnGraceMs: 50 },
    });
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await expect(returnPromise).rejects.toThrow("ERROR_SESSION_CLOSED");
  });

  it("ensureMwaUserActivation prompts only when transient user activation expired and resolves/rejects cleanly", async () => {
    const origActivation = Object.getOwnPropertyDescriptor(navigator, "userActivation");

    try {
      // Active gesture -> resolves immediately without rendering modal
      Object.defineProperty(navigator, "userActivation", {
        configurable: true,
        value: { isActive: true },
      });
      await expect(ensureMwaUserActivation()).resolves.toBeUndefined();
      expect(document.querySelector("[data-testid='mwa-user-activation-modal']")).toBeNull();

      // Expired gesture -> renders modal; Confirm resolves
      Object.defineProperty(navigator, "userActivation", {
        configurable: true,
        value: { isActive: false },
      });
      const confirmPromise = ensureMwaUserActivation();
      const confirmBtn = document.querySelector<HTMLButtonElement>(
        "[data-testid='mwa-activation-confirm']"
      );
      expect(confirmBtn).not.toBeNull();
      confirmBtn!.click();
      await expect(confirmPromise).resolves.toBeUndefined();
      expect(document.querySelector("[data-testid='mwa-user-activation-modal']")).toBeNull();

      // Expired gesture -> Cancel rejects with ERROR_ASSOCIATION_CANCELLED
      const cancelPromise = ensureMwaUserActivation();
      const cancelBtn = document.querySelector<HTMLButtonElement>(
        "[data-testid='mwa-activation-cancel']"
      );
      expect(cancelBtn).not.toBeNull();
      cancelBtn!.click();
      await expect(cancelPromise).rejects.toThrow("ERROR_ASSOCIATION_CANCELLED");
    } finally {
      if (origActivation) {
        Object.defineProperty(navigator, "userActivation", origActivation);
      } else {
        delete (navigator as unknown as { userActivation?: unknown }).userActivation;
      }
    }
  });

  it("normalizeMwaSignature converts 64-byte base64 signatures from wallet-adapter-mobile@3.0.1 to canonical base58", () => {
    const rawBytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff);
    const expectedBase58 = encodeBase58(rawBytes);
    const buggyBase64 = Buffer.from(rawBytes).toString("base64");

    expect(buggyBase64.endsWith("=")).toBe(true);
    expect(normalizeMwaSignature(buggyBase64)).toBe(expectedBase58);
    // Already-canonical base58 signatures pass through untouched
    expect(normalizeMwaSignature(expectedBase58)).toBe(expectedBase58);
  });

  it("lets operation's real rejection win over onClear synthetic abort instead of overwriting the raw library error", async () => {
    const aborts = new Set<(errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void>();
    const protocolErr = Object.assign(new Error("authorization request failed"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -1,
    });
    const realWalletErr = Object.assign(new Error("authorization request failed"), {
      name: "WalletSignTransactionError",
      error: new Error("authorization request failed", { cause: protocolErr }),
    });

    const guarded = runWithMwaTxGuard(
      () =>
        new Promise<string>((_, reject) => {
          // Simulate onClear firing synchronously BEFORE the operation rejects asynchronously
          aborts.forEach((fn) =>
            fn(() => new MwaReauthClearedError("synthetic abort (ERROR_REAUTH_CLEARED)"))
          );
          setTimeout(() => reject(realWalletErr), 15);
        }),
      {
        registerAbort: (abort) => {
          aborts.add(abort);
          return () => aborts.delete(abort);
        },
        canRelaunch: () => false,
        opts: {
          signTimeoutMs: 5000,
          launchCheckMs: 5000,
          returnGraceMs: 5000,
          reauthClearGraceMs: 120,
        },
      }
    );

    const caught = await guarded.catch((e) => e);
    expect(caught).toBe(realWalletErr);
    expect(caught).not.toBeInstanceOf(MwaReauthClearedError);
    expect(caught).not.toBeInstanceOf(MwaWalletNotLaunchedError);
  });

  it("captures upstream reauth { cause } synchronously in a single microtask and restores globalThis.Error cleanly", async () => {
    const OrigError = globalThis.Error;
    const protoErr = Object.assign(new Error("auth_token rejected"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -1,
    });
    let captured: unknown;

    captureNextMicrotaskErrorCause((cause) => {
      captured = cause;
    });
    const wrapped = new Error(protoErr.message, { cause: protoErr });

    expect(captured).toBe(protoErr);
    expect(wrapped).toBeInstanceOf(OrigError);
    expect(globalThis.Error).toBe(OrigError);

    // When no { cause } Error is constructed, globalThis.Error still restores in the next microtask
    let missed: unknown;
    captureNextMicrotaskErrorCause((cause) => {
      missed = cause;
    });
    new Error("plain error without cause");
    await Promise.resolve();
    expect(missed).toBeUndefined();
    expect(globalThis.Error).toBe(OrigError);
  });

  it("observes local MWA WebSocket lifecycle passively during unsettled hangs and restores window.WebSocket", async () => {
    const OrigWS = window.WebSocket;
    type Listener = (ev: unknown) => void;
    const createdSockets: Array<{ url: string; emit: (type: string, ev?: unknown) => void }> = [];

    class FakeWS {
      readonly url: string;
      private listeners = new Map<string, Set<Listener>>();
      constructor(url: string | URL) {
        this.url = String(url);
        createdSockets.push({
          url: this.url,
          emit: (type: string, ev: unknown = {}) => {
            this.listeners.get(type)?.forEach((fn) => fn(ev));
          },
        });
      }
      addEventListener(type: string, fn: Listener) {
        const set = this.listeners.get(type) ?? new Set<Listener>();
        set.add(fn);
        this.listeners.set(type, set);
      }
      removeEventListener(type: string, fn: Listener) {
        this.listeners.get(type)?.delete(fn);
      }
      close() {}
    }

    Object.defineProperty(window, "WebSocket", {
      writable: true,
      configurable: true,
      value: FakeWS,
    });

    try {
      const aborts = new Set<(errOrFactory: Error | ((ctx: MwaGuardContext) => Error)) => void>();
      let capturedCtx: MwaGuardContext | null = null;

      const hung = runWithMwaTxGuard(
        () =>
          new Promise<string>(() => {
            // Non-MWA WebSocket must not be counted
            new window.WebSocket("wss://api.devnet.solana.com/");
            // Local MWA WebSocket is observed passively
            new window.WebSocket("ws://localhost:52100/solana-wallet");
            const localSock = createdSockets.find((s) => s.url.includes("/solana-wallet"))!;
            localSock.emit("open");
            localSock.emit("message", { data: new Blob([]) });
            localSock.emit("close", { code: 1000, reason: "normal", wasClean: true });
            aborts.forEach((fn) =>
              fn((ctx) => {
                capturedCtx = ctx;
                return new MwaReauthClearedError("hung after clear (ERROR_REAUTH_CLEARED)");
              })
            );
          }),
        {
          registerAbort: (abort) => {
            aborts.add(abort);
            return () => aborts.delete(abort);
          },
          canRelaunch: () => false,
          opts: {
            observeLocalSocket: true,
            reauthClearGraceMs: 30,
            launchCheckMs: 5000,
            signTimeoutMs: 5000,
            returnGraceMs: 5000,
          },
        }
      );

      await expect(hung).rejects.toBeInstanceOf(MwaReauthClearedError);
      expect(capturedCtx).not.toBeNull();
      expect(capturedCtx!.socketTrace).toEqual({
        attempted: 1,
        opened: 1,
        messagesIn: 1,
        errors: 0,
        lastCloseCode: 1000,
        lastCloseReason: "normal",
        lastCloseClean: true,
      });
      // window.WebSocket is cleanly restored to FakeWS once guard completes
      expect(window.WebSocket).toBe(FakeWS);
    } finally {
      Object.defineProperty(window, "WebSocket", {
        writable: true,
        configurable: true,
        value: OrigWS,
      });
    }
  });

  it("normalizeCachedMwaAuthorization preserves protocol base64 account.address verbatim while deriving exact publicKey bytes", async () => {
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    const kp = Keypair.generate();
    const rawBytes = kp.publicKey.toBytes();
    const base64Addr = Buffer.from(rawBytes).toString("base64");
    const base58Addr = kp.publicKey.toBase58();
    expect(base64Addr).not.toBe(base58Addr);

    // 1. Direct normalization with ONLY base64 protocol address (no publicKey field)
    const normalized = normalizeCachedMwaAuthorization(
      {
        auth_token: "tok-b64-1",
        accounts: [{ address: base64Addr, label: "Main" }],
      },
      "solana:devnet"
    );
    expect(normalized).toBeDefined();
    const accounts = normalized!.accounts as Array<{ address: string; publicKey: Uint8Array }>;
    expect(accounts[0].address).toBe(base64Addr);
    expect(Array.from(accounts[0].publicKey)).toEqual(Array.from(rawBytes));

    // 2. End-to-end cache get + adapter.autoConnect works even when default cache fails base58 decode on base64 address
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });

    try {
      window.localStorage.setItem(
        MWA_AUTH_CACHE_KEY,
        JSON.stringify({
          auth_token: "tok-b64-2",
          accounts: [{ address: base64Addr }],
          capabilities: {
            features: ["solana:signTransactions"],
            supports_sign_and_send_transactions: true,
            supported_transaction_versions: ["legacy", 0],
          },
        })
      );

      const cache = createResilientMwaAuthorizationCache("solana:devnet");
      const cached = (await cache.get()) as unknown as {
        accounts: Array<{ address: string; publicKey: Uint8Array }>;
      };
      expect(cached).toBeDefined();
      expect(cached.accounts[0].address).toBe(base64Addr);
      expect(Array.from(cached.accounts[0].publicKey)).toEqual(Array.from(rawBytes));

      const [adapter] = createAndroidWallets("devnet", ANDROID_CHROME_UA);
      await adapter.autoConnect();
      expect(adapter.connected).toBe(true);
      expect(adapter.publicKey?.toBase58()).toBe(base58Addr);
    } finally {
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("adapter.disconnect() genuinely clears MWA authorization cache from localStorage even if base clear is async or fails", async () => {
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    const kp = Keypair.generate();

    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: ANDROID_CHROME_UA,
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });

    try {
      window.localStorage.setItem(
        MWA_AUTH_CACHE_KEY,
        JSON.stringify({
          auth_token: "tok-disconnect-1",
          accounts: [
            {
              address: kp.publicKey.toBase58(),
              publicKey: Array.from(kp.publicKey.toBytes()),
            },
          ],
          capabilities: {
            features: ["solana:signTransactions"],
            supports_sign_and_send_transactions: true,
            supported_transaction_versions: ["legacy", 0],
          },
        })
      );

      const [adapter] = createAndroidWallets("devnet", ANDROID_CHROME_UA);
      await adapter.autoConnect();
      expect(adapter.connected).toBe(true);
      expect(window.localStorage.getItem(MWA_AUTH_CACHE_KEY)).not.toBeNull();

      await adapter.disconnect();
      expect(adapter.connected).toBe(false);
      expect(window.localStorage.getItem(MWA_AUTH_CACHE_KEY)).toBeNull();

      const freshCache = createResilientMwaAuthorizationCache("solana:devnet");
      expect(await freshCache.get()).toBeUndefined();

      // Even if a custom baseCache.clear() rejects, createResilientMwaAuthorizationCache.clear() still wipes localStorage
      window.localStorage.setItem(MWA_AUTH_CACHE_KEY, JSON.stringify({ auth_token: "stale" }));
      const failingCache = createResilientMwaAuthorizationCache("solana:devnet", {
        baseCache: {
          clear: vi.fn().mockRejectedValue(new Error("base clear failed")),
          get: vi.fn().mockResolvedValue(undefined),
          set: vi.fn().mockResolvedValue(undefined),
        },
      });
      await expect(failingCache.clear()).rejects.toThrow("base clear failed");
      expect(window.localStorage.getItem(MWA_AUTH_CACHE_KEY)).toBeNull();
    } finally {
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    }
  });

  it("reportClientDiag posts fire-and-forget diagnostics without auth_token leaks, deduplicates per error, and never throws", async () => {
    const origFetch = window.fetch;
    const calls: Array<{ url: unknown; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url, init });
      throw new Error("offline");
    });

    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: fetchMock,
    });

    try {
      expect(scrubDiagSecrets('tok=1 auth_token=topsecret123 "auth_token":"abc"')).toBe(
        'tok=1 auth_token=[REDACTED] "auth_token":"[REDACTED]"'
      );

      const err = new Error("connect boom");
      expect(() =>
        reportClientDiagOnce(err, {
          event: "connect_err",
          action: "mwa.connect",
          detail: "WalletConnectionError: failed | tok=1 auth_token=RAW_SECRET",
        })
      ).not.toThrow();
      // Same error object must not fire a second POST
      reportClientDiagOnce(err, {
        event: "connect_err",
        action: "wallet.adapter",
        detail: "duplicate",
      });
      reportClientDiag({
        event: "sign_ok",
        action: "mwa.signTransaction",
        detail: "chain=solana:devnet,tok=1",
      });

      expect(calls).toHaveLength(2);
      expect(calls[0].url).toBe(CLIENT_DIAG_ENDPOINT);
      expect(calls[0].init?.method).toBe("POST");
      expect(calls[0].init?.keepalive).toBe(true);
      const parsed0 = JSON.parse(String(calls[0].init?.body)) as Record<string, string>;
      expect(parsed0.event).toBe("connect_err");
      expect(parsed0.detail).toContain("tok=1");
      expect(parsed0.detail).not.toContain("RAW_SECRET");
      expect(parsed0.detail).toContain("auth_token=[REDACTED]");

      const parsed1 = JSON.parse(String(calls[1].init?.body)) as Record<string, string>;
      expect(parsed1.event).toBe("sign_ok");
    } finally {
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
    }
  });

  it("identifies MWA reauth code=-1 failures unless uriBase explicitly targets another known wallet and builds Phantom browse URLs accurately", () => {
    expect(isPhantomMwaUriBase("https://phantom.app/ul/v1/")).toBe(true);
    expect(isPhantomMwaUriBase("https://www.phantom.app/ul/v1")).toBe(true);
    expect(isPhantomMwaUriBase("https://phantom.com/ul/v1/")).toBe(true);
    expect(isPhantomMwaUriBase("phantom.app")).toBe(true);
    expect(isPhantomMwaUriBase("phantom://v1")).toBe(true);
    expect(isPhantomMwaUriBase("https://solflare.com/ul/v1/")).toBe(false);
    expect(isPhantomMwaUriBase("solflare.com")).toBe(false);
    expect(isPhantomMwaUriBase("https://evilphantom.app/ul/v1/")).toBe(false);
    expect(isPhantomMwaUriBase("none")).toBe(false);
    expect(isPhantomMwaUriBase("")).toBe(false);
    expect(isPhantomMwaUriBase(null)).toBe(false);

    expect(isKnownOtherMwaWalletUriBase("https://solflare.com/ul/v1/")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("https://www.solflare.com/ul/v1")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("solflare.com")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("solflare.com:443")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("solflare://v1")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("https://backpack.app/ul/v1/")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("okx.com")).toBe(true);
    expect(isKnownOtherMwaWalletUriBase("https://evilsolflare.com/ul/v1/")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("https://phantom.app/ul/v1/")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("phantom.app")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("https://unknown-wallet.example/ul/v1/")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("none")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("invalid")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase("")).toBe(false);
    expect(isKnownOtherMwaWalletUriBase(null)).toBe(false);

    const targetUrl = "https://veritas.zephyr110.com/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T?side=yes";
    expect(buildPhantomBrowseUrl(targetUrl)).toBe(
      `https://phantom.app/ul/browse/${encodeURIComponent(targetUrl)}?ref=https://veritas.zephyr110.com`
    );
    expect(buildPhantomBrowseUrl()).toBe(
      `https://phantom.app/ul/browse/${encodeURIComponent("https://veritas.zephyr110.com/")}?ref=https://veritas.zephyr110.com`
    );

    const protoMinusOne = Object.assign(new Error("authorization request failed"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -1,
    });
    const protoMinusTwo = Object.assign(new Error("not signed"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -2,
    });

    // Phantom MWA + MwaReauthClearedError + upstream code=-1 -> TRUE (both via walletUriBase and via diag uriBase=)
    const phantomReauthByProp = new MwaReauthClearedError(
      "reauth failed (elapsed=1500ms,leave=1,hide=1,chain=solana:devnet,uriBase=none) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne, walletUriBase: "https://phantom.app/ul/v1/" }
    );
    expect(extractMwaUriBaseFromError(phantomReauthByProp)).toBe("https://phantom.app/ul/v1/");
    expect(isPhantomMwaReauthRejectedError(phantomReauthByProp)).toBe(true);

    const phantomReauthByDiag = new MwaReauthClearedError(
      "reauth failed (elapsed=1500ms,leave=1,hide=1,chain=solana:devnet,uriBase=phantom.app,tok=1) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne }
    );
    expect(isPhantomMwaReauthRejectedError(phantomReauthByDiag)).toBe(true);

    // Wrapped inside WalletSignTransactionError -> still TRUE
    const wrappedPhantomReauth = Object.assign(new Error("reauth failed"), {
      name: "WalletSignTransactionError",
      error: phantomReauthByDiag,
    });
    expect(isPhantomMwaReauthRejectedError(wrappedPhantomReauth)).toBe(true);

    // Unknown uriBase domain + MwaReauthClearedError + code=-1 -> TRUE (does not exclude unknown wallets)
    const unknownDomainReauth = new MwaReauthClearedError(
      "reauth failed (chain=solana:devnet,uriBase=unknown-wallet.example,tok=1) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne }
    );
    expect(isPhantomMwaReauthRejectedError(unknownDomainReauth)).toBe(true);

    // MwaReauthClearedError WITHOUT code=-1 -> FALSE
    const phantomReauthNoCause = new MwaReauthClearedError(
      "reauth failed (chain=solana:devnet,uriBase=phantom.app,tok=1) (ERROR_REAUTH_CLEARED)",
      { walletUriBase: "https://phantom.app/ul/v1/" }
    );
    expect(isPhantomMwaReauthRejectedError(phantomReauthNoCause)).toBe(false);

    const phantomReauthCodeMinusTwo = new MwaReauthClearedError(
      "reauth failed (chain=solana:devnet,uriBase=phantom.app,tok=1) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusTwo, walletUriBase: "https://phantom.app/ul/v1/" }
    );
    expect(isPhantomMwaReauthRejectedError(phantomReauthCodeMinusTwo)).toBe(false);

    // Other error classes (not MwaReauthClearedError) even with code=-1 -> FALSE
    const notLaunched = new MwaWalletNotLaunchedError(
      "Mobile wallet app did not open (uriBase=phantom.app) (ERROR_WALLET_NOT_LAUNCHED)",
      { cause: protoMinusOne }
    );
    expect(isPhantomMwaReauthRejectedError(notLaunched)).toBe(false);

    const genericSignErr = Object.assign(new Error("User rejected the request."), {
      name: "WalletSignTransactionError",
      cause: protoMinusOne,
    });
    expect(isPhantomMwaReauthRejectedError(genericSignErr, { walletUriBase: "https://phantom.app/ul/v1/" })).toBe(
      false
    );
  });

  it("regression: matches real-device MWA reauth code=-1 error with uriBase=none and no walletUriBase property", () => {
    const protoMinusOne = Object.assign(new Error("authorization request failed"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -1,
    });

    // Exact production shape seen in Android Chrome + Phantom client-diag.jsonl logs:
    // authorization cache never carries wallet_uri_base -> diag has uriBase=none, error has no walletUriBase prop.
    const realDeviceErr = new MwaReauthClearedError(
      "reauth failed (elapsed=1543ms,leave=1,hide=1,chain=solana:devnet,uriBase=none,tok=1,signTx=1,sendTx=1,ws=1/1/2/0/1000:clean) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne }
    );
    expect("walletUriBase" in realDeviceErr).toBe(false);
    expect(extractMwaUriBaseFromError(realDeviceErr)).toBeNull();
    expect(isPhantomMwaReauthRejectedError(realDeviceErr)).toBe(true);

    // Wrapped inside WalletSendTransactionError as emitted by wallet-adapter-react
    const wrappedRealDeviceErr = Object.assign(new Error("reauth failed"), {
      name: "WalletSendTransactionError",
      error: realDeviceErr,
    });
    expect("walletUriBase" in wrappedRealDeviceErr).toBe(false);
    expect(isPhantomMwaReauthRejectedError(wrappedRealDeviceErr)).toBe(true);
  });

  it("regression: returns false when uriBase explicitly identifies Solflare or another known non-Phantom wallet", () => {
    const protoMinusOne = Object.assign(new Error("authorization request failed"), {
      name: "SolanaMobileWalletAdapterProtocolError",
      code: -1,
    });

    // Explicit walletUriBase property pointing to Solflare -> FALSE
    const solflareByProp = new MwaReauthClearedError(
      "reauth failed (chain=solana:devnet,uriBase=solflare.com,tok=1) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne, walletUriBase: "https://solflare.com/ul/v1/" }
    );
    expect(isPhantomMwaReauthRejectedError(solflareByProp)).toBe(false);

    // Diagnostic text only (no walletUriBase property) with uriBase=solflare.com -> FALSE
    const solflareByDiag = new MwaReauthClearedError(
      "reauth failed (elapsed=1512ms,leave=1,hide=1,chain=solana:devnet,uriBase=solflare.com,tok=1) (ERROR_REAUTH_CLEARED)",
      { cause: protoMinusOne }
    );
    expect("walletUriBase" in solflareByDiag).toBe(false);
    expect(isPhantomMwaReauthRejectedError(solflareByDiag)).toBe(false);

    // Explicit Solflare URI scheme or explicit opts override -> FALSE
    expect(
      isPhantomMwaReauthRejectedError(
        new MwaReauthClearedError(
          "reauth failed (chain=solana:devnet,uriBase=solflare://v1,tok=1) (ERROR_REAUTH_CLEARED)",
          { cause: protoMinusOne }
        )
      )
    ).toBe(false);
    expect(
      isPhantomMwaReauthRejectedError(
        new MwaReauthClearedError(
          "reauth failed (chain=solana:devnet,uriBase=none,tok=1) (ERROR_REAUTH_CLEARED)",
          { cause: protoMinusOne }
        ),
        { walletUriBase: "https://solflare.com/ul/v1/" }
      )
    ).toBe(false);
  });

  it("detects iOS / iPadOS browsers cleanly and builds Solflare browse deeplink URLs", () => {
    const ipadClassicUa =
      "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
    const iosChromeUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";

    expect(isIosBrowser(IOS_SAFARI_UA, 5)).toBe(true);
    expect(isIosBrowser(ipadClassicUa, 5)).toBe(true);
    expect(isIosBrowser(iosChromeUa, 5)).toBe(true);
    expect(isIosBrowser(MAC_SAFARI_UA, 5)).toBe(true); // iPadOS desktop-mode Safari

    expect(isIosBrowser(MAC_SAFARI_UA, 0)).toBe(false);
    expect(isIosBrowser(DESKTOP_CHROME_UA, 0)).toBe(false);
    expect(isIosBrowser(ANDROID_CHROME_UA, 5)).toBe(false);
    expect(isIosBrowser(ANDROID_WEBVIEW_UA, 5)).toBe(false);
    expect(isIosBrowser("", 0)).toBe(false);
    expect(isIosBrowser(null, 0)).toBe(false);

    const targetUrl = "https://veritas.zephyr110.com/markets/abc?side=no";
    expect(buildSolflareBrowseUrl(targetUrl)).toBe(
      `https://solflare.com/ul/v1/browse/${encodeURIComponent(targetUrl)}?ref=${encodeURIComponent("https://veritas.zephyr110.com")}`
    );
    expect(buildSolflareBrowseUrl()).toBe(
      `https://solflare.com/ul/v1/browse/${encodeURIComponent("https://veritas.zephyr110.com/")}?ref=${encodeURIComponent("https://veritas.zephyr110.com")}`
    );
  });
});
