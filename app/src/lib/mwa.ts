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

export function createAndroidWallets(
  cluster: ClusterName,
  userAgent?: string | null
): Adapter[] {
  if (typeof window === "undefined") return [];
  const ua = userAgent !== undefined ? userAgent : window.navigator?.userAgent ?? "";
  if (!isAndroidBrowser(ua)) return [];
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
