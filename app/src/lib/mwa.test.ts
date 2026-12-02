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
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36";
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

describe("Android Mobile Wallet Adapter (MWA) helpers", () => {
  afterEach(() => {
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

  it("never patches window.fetch on desktop, iOS, or Android WebView", () => {
    const origFetch = window.fetch;
    expect(installAndroidLoopbackFetchCompat(DESKTOP_CHROME_UA)).toBeNull();
    expect(installAndroidLoopbackFetchCompat(IOS_SAFARI_UA)).toBeNull();
    expect(installAndroidLoopbackFetchCompat(ANDROID_WEBVIEW_UA)).toBeNull();
    expect(window.fetch).toBe(origFetch);
  });

  it("upgrades bare http://localhost loopback probe with targetAddressSpace on Android Chrome while passing other fetches through", async () => {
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

    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: mockFetch,
    });
    Object.defineProperty(navigator, "permissions", {
      writable: true,
      configurable: true,
      value: {
        query: vi.fn(async () => ({ state: permState })),
      },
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

  it("falls back through localhost hint, WebSocket probe on port 49152, and legacy bare fetch if permission stays prompt", async () => {
    const origPermissions = navigator.permissions;
    const origWs = globalThis.WebSocket;
    const fetchCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const wsUrls: string[] = [];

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
      await expect(probeAndroidLoopbackPermission(mockFetch as unknown as typeof fetch)).rejects.toThrow(
        "Failed to fetch"
      );
      expect(fetchCalls).toEqual([
        { input: "http://127.0.0.1", init: { targetAddressSpace: "loopback" } },
        { input: "http://localhost", init: { targetAddressSpace: "loopback" } },
        { input: "http://localhost", init: undefined },
      ]);
      expect(wsUrls).toEqual(["ws://127.0.0.1:49152/solana-wallet"]);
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
});
