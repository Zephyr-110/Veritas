import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SolanaMobileWalletAdapter,
  SolanaMobileWalletAdapterWalletName,
} from "@solana-mobile/wallet-adapter-mobile";
import {
  VERITAS_MWA_IDENTITY,
  createAndroidWallets,
  isAndroidBrowser,
  isAndroidWebView,
  isSolanaMobileWebShell,
  mwaChainForCluster,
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
});
