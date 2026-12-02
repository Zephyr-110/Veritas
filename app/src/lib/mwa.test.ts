// @vitest-environment-options { "url": "https://veritas.zephyr110.com/" }
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SolanaMobileWalletAdapter,
  SolanaMobileWalletAdapterWalletName,
} from "@solana-mobile/wallet-adapter-mobile";
import {
  VERITAS_MWA_IDENTITY,
  createAndroidWallets,
  installAndroidLoopbackFetchCompat,
  isAndroidBrowser,
  isAndroidWebView,
  isSolanaMobileWebShell,
  mwaChainForCluster,
  probeAndroidLoopbackPermission,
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
      "mobile-wallet-adapter-loopback-permission-modal, mobile-wallet-adapter-local-connection-modal, mobile-wallet-adapter-loopback-blocked-modal, mobile-wallet-adapter-loading-spinner, mobile-wallet-adapter-error-modal"
    )
    .forEach((el) => el.remove());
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

  it("uses the Veritas production identity and existing site favicon", () => {
    expect(VERITAS_MWA_IDENTITY).toEqual({
      name: "Veritas",
      uri: "https://veritas.zephyr110.com",
      icon: "/favicon.svg",
    });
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
});
