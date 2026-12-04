import { readFileSync } from "node:fs";
import path from "node:path";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ReactNode } from "react";
import { act, render, screen, cleanup, waitFor } from "@testing-library/react";
import { Keypair } from "@solana/web3.js";
import { QueryClient } from "@tanstack/react-query";
import { markTxRefresh } from "@/hooks/use-markets";

const navMock = vi.hoisted(() => ({
  pathname: "/markets",
  lastWallets: [] as unknown[],
  lastAutoConnect: null as unknown,
  lastOnError: null as ((err: { name?: string; message?: string }) => void) | null,
  connectionRenders: 0,
  connectionConfigs: [] as unknown[],
  connection: {
    rpcEndpoint: "https://api.devnet.solana.com",
    sendRawTransaction: vi.fn(),
    getSignatureStatuses: vi.fn(),
    getBlockHeight: vi.fn(),
  },
  walletState: {
    publicKey: null as unknown,
    connected: false,
    connecting: false,
    wallet: null as unknown,
    wallets: [] as Array<{ adapter: { name: string }; readyState: string }>,
    select: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navMock.pathname,
}));

vi.mock("@solana/wallet-adapter-react", () => ({
  ConnectionProvider: ({
    children,
    config,
  }: {
    children: ReactNode;
    config?: unknown;
  }) => {
    navMock.connectionRenders += 1;
    navMock.connectionConfigs.push(config);
    return <>{children}</>;
  },
  WalletProvider: ({
    children,
    wallets,
    autoConnect,
    onError,
  }: {
    children: ReactNode;
    wallets: unknown[];
    autoConnect?: unknown;
    onError?: (err: { name?: string; message?: string }) => void;
  }) => {
    navMock.lastWallets = wallets;
    navMock.lastAutoConnect = autoConnect ?? null;
    navMock.lastOnError = onError ?? null;
    navMock.walletState.wallets = (wallets as Array<{ name: string; readyState?: string }>).map(
      (adapter) => ({ adapter, readyState: adapter.readyState ?? "Loadable" })
    );
    return <>{children}</>;
  },
  useConnection: () => ({ connection: navMock.connection }),
  useWallet: () => navMock.walletState,
}));

import { STORAGE_KEY } from "@/lib/constants";
import { setLocale } from "@/i18n/store";
import {
  PHANTOM_DEEPLINK_WALLET_NAME,
  clearPhantomDeeplinkStorage,
  generatePhantomDappKeypair,
  readPhantomDeeplinkSession,
  savePendingPhantomAction,
  savePhantomDeeplinkKeypair,
  setPhantomDeeplinkNavigator,
} from "@/lib/phantom-deeplink";
const { Providers, LEGACY_DEFAULT_RPC, loadSettings, useRefresh, useToasts, MAX_ERR_TOAST_MS } =
  await import("@/components/providers");

afterEach(() => {
  cleanup();
  setLocale("en");
  clearPhantomDeeplinkStorage();
  setPhantomDeeplinkNavigator(null);
  window.history.replaceState(null, "", "/");
  navMock.pathname = "/markets";
  navMock.lastWallets = [];
  navMock.lastAutoConnect = null;
  navMock.lastOnError = null;
  navMock.connectionRenders = 0;
  navMock.connectionConfigs = [];
  navMock.connection.sendRawTransaction.mockReset();
  navMock.connection.getSignatureStatuses.mockReset();
  navMock.connection.getBlockHeight.mockReset();
  navMock.walletState.publicKey = null;
  navMock.walletState.connected = false;
  navMock.walletState.connecting = false;
  navMock.walletState.wallet = null;
  navMock.walletState.wallets = [];
  navMock.walletState.select.mockReset();
  navMock.walletState.connect.mockReset().mockResolvedValue(undefined);
  vi.restoreAllMocks();
});

function Probe() {
  const { nonce, bump } = useRefresh();
  return (
    <button type="button" onClick={bump}>
      nonce:{nonce}
    </button>
  );
}

describe("Providers refresh invalidation", () => {
  it("bump() increments nonce and invalidates markets, market, positions, and redemptions across all mounted/cached queries", async () => {
    const spy = vi
      .spyOn(QueryClient.prototype, "invalidateQueries")
      .mockResolvedValue(undefined);

    render(
      <Providers>
        <Probe />
      </Providers>
    );

    const btn = screen.getByRole("button", { name: "nonce:0" });
    await act(async () => {
      btn.click();
    });

    expect(screen.getByRole("button", { name: "nonce:1" })).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith({ queryKey: ["markets"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["market"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["position"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["positions"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["redemptions"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["sandbox-balance"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["wallet-balance"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["ruling-db"], refetchType: "all" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["ruling"], refetchType: "all" });
    expect(typeof markTxRefresh).toBe("function");
  });

  it("schedules follow-up position & balance invalidations after confirmation to cover Devnet RPC lag", async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(QueryClient.prototype, "invalidateQueries")
      .mockResolvedValue(undefined);

    render(
      <Providers>
        <Probe />
      </Providers>
    );

    const btn = screen.getByRole("button", { name: "nonce:0" });
    await act(async () => {
      btn.click();
    });

    const initialCalls = spy.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(spy.mock.calls.length).toBeGreaterThan(initialCalls);

    const midCalls = spy.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(spy.mock.calls.length).toBeGreaterThan(midCalls);
    vi.useRealTimers();
  });
});

function ToastProbe() {
  const { push, clearMarketErrors } = useToasts();
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          push("err", "Submit settlement failed", "errors.notOpen", undefined, {
            marketAddress: "MKT_A",
            action: "resolve",
            sticky: true,
          })
        }
      >
        push-err-a
      </button>
      <button
        type="button"
        onClick={() =>
          push("err", "Other market failed", "errors.txFailed", undefined, {
            marketAddress: "MKT_B",
            action: "resolve",
          })
        }
      >
        push-err-b
      </button>
      <button
        type="button"
        onClick={() =>
          push("ok", "Submit settlement", "Confirmed", undefined, {
            marketAddress: "MKT_A",
            action: "resolve",
          })
        }
      >
        push-ok-a
      </button>
      <button type="button" onClick={() => clearMarketErrors("MKT_A")}>
        clear-a
      </button>
    </div>
  );
}

describe("Toast lifecycle for market-bound errors", () => {
  it("clears market-bound error toasts when market status changes, without clearing other markets", async () => {
    render(
      <Providers>
        <ToastProbe />
      </Providers>
    );

    await act(async () => {
      screen.getByRole("button", { name: "push-err-a" }).click();
      screen.getByRole("button", { name: "push-err-b" }).click();
    });
    expect(screen.getByText("Submit settlement failed")).toBeInTheDocument();
    expect(screen.getByText("Other market failed")).toBeInTheDocument();

    await act(async () => {
      screen.getByRole("button", { name: "clear-a" }).click();
    });
    expect(screen.queryByText("Submit settlement failed")).toBeNull();
    expect(screen.getByText("Other market failed")).toBeInTheDocument();
  });

  it("clears pending market error toast when the same action succeeds", async () => {
    render(
      <Providers>
        <ToastProbe />
      </Providers>
    );

    await act(async () => {
      screen.getByRole("button", { name: "push-err-a" }).click();
    });
    expect(screen.getByText("Submit settlement failed")).toBeInTheDocument();

    await act(async () => {
      screen.getByRole("button", { name: "push-ok-a" }).click();
    });
    expect(screen.queryByText("Submit settlement failed")).toBeNull();
    expect(screen.getByText("Submit settlement")).toBeInTheDocument();
  });

  it("auto-dismisses error toasts within bounded lifetime even if sticky=true, and preserves manual dismiss", async () => {
    vi.useFakeTimers();
    render(
      <Providers>
        <ToastProbe />
      </Providers>
    );

    await act(async () => {
      screen.getByRole("button", { name: "push-err-a" }).click();
    });
    expect(screen.getByText("Submit settlement failed")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAX_ERR_TOAST_MS);
    });
    expect(screen.queryByText("Submit settlement failed")).toBeNull();

    // Manual dismiss still works immediately
    await act(async () => {
      screen.getByRole("button", { name: "push-err-b" }).click();
    });
    const alertBtn = screen.getByText("Other market failed").closest("button")!;
    await act(async () => {
      alertBtn.click();
    });
    expect(screen.queryByText("Other market failed")).toBeNull();
    vi.useRealTimers();
  });
});

describe("Settings legacy default RPC migration", () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it("uses build DEFAULT_RPC for fresh visitors without stored settings", () => {
    window.localStorage.clear();
    const buildRpc = "https://devnet-relay.veritas.example";
    const loaded = loadSettings(buildRpc);
    expect(loaded.rpcUrl).toBe(buildRpc);
  });

  it("migrates stored legacy default RPC (https://api.devnet.solana.com) to current build DEFAULT_RPC and persists", () => {
    const buildRpc = "https://devnet-relay.veritas.example";
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        rpcUrl: LEGACY_DEFAULT_RPC,
        cluster: "devnet",
      })
    );
    const loaded = loadSettings(buildRpc);
    expect(loaded.rpcUrl).toBe(buildRpc);
    const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}") as {
      rpcUrl?: string;
    };
    expect(persisted.rpcUrl).toBe(buildRpc);

    // Trailing slash variant is also migrated
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        rpcUrl: `${LEGACY_DEFAULT_RPC}/`,
        cluster: "devnet",
      })
    );
    expect(loadSettings(buildRpc).rpcUrl).toBe(buildRpc);
  });

  it("preserves custom user-configured RPC URLs untouched", () => {
    const buildRpc = "https://devnet-relay.veritas.example";
    const customRpc = "https://my-private-helius.example/?api-key=secret";
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        rpcUrl: customRpc,
        cluster: "devnet",
      })
    );
    const loaded = loadSettings(buildRpc);
    expect(loaded.rpcUrl).toBe(customRpc);
  });
});

describe("ToastViewport and desktop wallet isolation", () => {
  it("keeps desktop toast viewport fixed at bottom-5 right-5 and passes empty wallets on non-Android", () => {
    render(
      <Providers initialIsMobile={false}>
        <div>Desktop</div>
      </Providers>
    );
    const viewport = screen.getByTestId("desktop-toast-viewport");
    expect(viewport.className).toContain("bottom-5");
    expect(viewport.className).toContain("right-5");
    expect(viewport.className).not.toContain("m-toast-viewport");
    expect(navMock.lastWallets).toEqual([]);
  });

  it("applies mobile snackbar classes and detail-route modifier on /markets/[address]", () => {
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: true,
        media: "(max-width: 767px)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });

    try {
      navMock.pathname = "/markets";
      const { rerender } = render(
        <Providers initialIsMobile={true}>
          <div>Mobile markets</div>
        </Providers>
      );
      let viewport = screen.getByTestId("mobile-toast-viewport");
      expect(viewport.className).toContain("m-toast-viewport");
      expect(viewport.className).not.toContain("m-toast-detail");

      navMock.pathname = "/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
      rerender(
        <Providers initialIsMobile={true}>
          <div>Mobile detail</div>
        </Providers>
      );
      viewport = screen.getByTestId("mobile-toast-viewport");
      expect(viewport.className).toContain("m-toast-viewport");
      expect(viewport.className).toContain("m-toast-detail");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: origMatchMedia,
      });
    }
  });

  it("renders wallet connect errors in the active language while surfacing raw error/cause details like signing failures", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origFetch = window.fetch;
    const diagCalls: Array<{ url: unknown; body: string }> = [];
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        diagCalls.push({ url, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });
    window.localStorage.setItem("veritas.locale", "zh");
    setLocale("zh");

    try {
      render(
        <Providers initialIsMobile={false}>
          <div>Wallet error locale test</div>
        </Providers>
      );

      expect(navMock.lastOnError).not.toBeNull();

      // 1. Known MWA error -> localized Chinese title + localized detail + raw error diagnostics
      await act(async () => {
        navMock.lastOnError?.({
          name: "WalletConnectionError",
          message: "The wallet session closed before a response was received.",
        });
      });
      let alerts = screen.getAllByRole("alert");
      expect(alerts[0]).toHaveTextContent("钱包错误。请重连后重试。");
      expect(alerts[0]).toHaveTextContent("与钱包的连接已中断，请重新发起连接或签名。");
      expect(alerts[0]).toHaveTextContent(
        "[WalletConnectionError: The wallet session closed before a response was received.]"
      );

      // 2. Unrecognized connect error with nested protocol cause -> Chinese title + full raw cause chain
      const protoCause = Object.assign(new Error("authorization request failed"), {
        name: "SolanaMobileWalletAdapterProtocolError",
        code: -1,
      });
      await act(async () => {
        navMock.lastOnError?.(
          Object.assign(new Error("Some internal English adapter failure 0x99"), {
            name: "WalletConnectionError",
            error: new Error("authorization request failed", { cause: protoCause }),
          })
        );
      });
      alerts = screen.getAllByRole("alert");
      expect(alerts[1]).toHaveTextContent("钱包错误。请重连后重试。");
      expect(alerts[1]).toHaveTextContent("WalletConnectionError");
      expect(alerts[1]).toHaveTextContent("SolanaMobileWalletAdapterProtocolError(code=-1)");
      expect(alerts[1]).toHaveTextContent("authorization request failed");
      expect(consoleSpy).toHaveBeenCalled();

      // 3. Switch to English -> English title + English detail + raw error (no Chinese)
      await act(async () => {
        setLocale("en");
      });
      await act(async () => {
        navMock.lastOnError?.({
          name: "WalletConnectionError",
          message: "authorization request declined",
        });
      });
      alerts = screen.getAllByRole("alert");
      const enAlert = alerts[alerts.length - 1];
      expect(enAlert).toHaveTextContent("Wallet error. Reconnect and retry.");
      expect(enAlert).toHaveTextContent("Wallet authorization was declined.");
      expect(enAlert).toHaveTextContent("[WalletConnectionError: authorization request declined]");
      expect(enAlert.textContent).not.toMatch(/[\u4e00-\u9fff]/);

      // Fire-and-forget client-diag POSTs recorded the connect_err events
      await act(async () => {
        await Promise.resolve();
      });
      const diagPosts = diagCalls.filter((c) => c.url === "/api/client-diag");
      expect(diagPosts.length).toBeGreaterThanOrEqual(3);
      expect(diagPosts[1].body).toContain("SolanaMobileWalletAdapterProtocolError(code=-1)");
    } finally {
      window.localStorage.removeItem("veritas.locale");
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
    }
  });

  it("keeps ConnectionProvider stable across toast push/dismiss, bump(), and locale switches, without importing wallet-adapter-react-ui", async () => {
    function ComboProbe() {
      const { push, dismiss } = useToasts();
      const { bump } = useRefresh();
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              const id = push("info", "Hello toast");
              dismiss(id);
            }}
          >
            toast-cycle
          </button>
          <button type="button" onClick={bump}>
            bump-now
          </button>
        </div>
      );
    }

    render(
      <Providers>
        <ComboProbe />
      </Providers>
    );

    const rendersAfterMount = navMock.connectionRenders;
    const initialConfig = navMock.connectionConfigs[navMock.connectionConfigs.length - 1];
    expect(initialConfig).toEqual({ commitment: "confirmed" });

    // Toast push/dismiss and bump() must NOT re-render ConnectionProvider or replace config
    await act(async () => {
      screen.getByRole("button", { name: "toast-cycle" }).click();
      screen.getByRole("button", { name: "bump-now" }).click();
    });
    expect(navMock.connectionRenders).toBe(rendersAfterMount);

    // Even when locale switches and SettingsInner re-renders, config keeps strict referential identity
    await act(async () => {
      setLocale("zh");
    });
    for (const cfg of navMock.connectionConfigs) {
      expect(cfg).toBe(initialConfig);
    }

    // Regression guard: unused @solana/wallet-adapter-react-ui (and its Google Fonts CSS @import) is absent
    const providersSrc = readFileSync(
      path.resolve(process.cwd(), "src/components/providers.tsx"),
      "utf8"
    );
    expect(providersSrc).not.toContain("@solana/wallet-adapter-react-ui");
    expect(typeof navMock.lastAutoConnect).toBe("function");
    expect(rendersAfterMount).toBe(1);
  });

  it("renders MWA reauth recovery guidance with factual bilingual title, three recovery options, and raw error while leaving regular error toasts untouched", async () => {
    const browseUrl =
      "https://phantom.app/ul/browse/https%3A%2F%2Fveritas.zephyr110.com%2Fmarkets%2Fabc?ref=https://veritas.zephyr110.com";
    const rawDetail =
      "钱包会话已过期或签名前重授权失败，请重新连接后重试。 [MwaReauthClearedError(code=ERROR_REAUTH_CLEARED): reauth failed (uriBase=none) <- SolanaMobileWalletAdapterProtocolError(code=-1): authorization request failed]";

    function RecoveryProbe() {
      const { push } = useToasts();
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              push("err", "买入 YES失败", rawDetail, undefined, {
                marketAddress: "MKT_PHANTOM",
                action: "bet",
                recovery: {
                  kind: "phantom-mwa-reauth",
                  browseUrl,
                },
              })
            }
          >
            push-phantom-recovery
          </button>
          <button
            type="button"
            onClick={() => push("err", "普通错误", "errors.rejected")}
          >
            push-normal-err
          </button>
        </div>
      );
    }

    setLocale("zh");
    render(
      <Providers initialIsMobile={true}>
        <RecoveryProbe />
      </Providers>
    );

    await act(async () => {
      screen.getByRole("button", { name: "push-phantom-recovery" }).click();
    });

    const card = screen.getByTestId("phantom-mwa-reauth-guidance");
    expect(screen.getByTestId("mwa-reauth-guidance-title")).toHaveTextContent("钱包拒绝了会话续签");
    expect(screen.getByTestId("mwa-reauth-guidance-options")).toHaveTextContent("可尝试以下方式继续：");
    expect(card).toHaveTextContent("买入 YES失败");
    const openLink = screen.getByTestId("phantom-open-in-app-link");
    expect(openLink).toHaveTextContent("在 Phantom 中打开本站");
    expect(openLink).toHaveAttribute("href", browseUrl);
    const deeplinkBtn = screen.getByTestId("phantom-deeplink-connect-btn");
    expect(deeplinkBtn).toHaveTextContent("改用深度链接连接 Phantom");
    expect(screen.getByTestId("phantom-solflare-hint")).toHaveTextContent(
      "也可改用 Solflare 连接（已实测可正常签名）。"
    );
    expect(screen.getByTestId("phantom-reauth-raw-error")).toHaveTextContent(
      "SolanaMobileWalletAdapterProtocolError(code=-1): authorization request failed"
    );

    // Switching to English keeps factual wallet-neutral title & option copy consistent
    await act(async () => {
      setLocale("en");
    });
    expect(screen.getByTestId("mwa-reauth-guidance-title")).toHaveTextContent(
      "Wallet rejected session renewal"
    );
    expect(screen.getByTestId("mwa-reauth-guidance-options")).toHaveTextContent(
      "Try one of the following options to continue:"
    );
    expect(openLink).toHaveTextContent("Open this site in Phantom");
    expect(deeplinkBtn).toHaveTextContent("Connect Phantom via Deep Link");
    expect(screen.getByTestId("phantom-solflare-hint")).toHaveTextContent(
      "You can also connect with Solflare instead (verified working for signing)."
    );

    // Clicking "Connect Phantom via Deep Link" initiates deeplink connect redirect with explicit cluster=devnet
    const navigated: string[] = [];
    setPhantomDeeplinkNavigator((u) => navigated.push(u));
    await act(async () => {
      deeplinkBtn.click();
    });
    expect(navigated).toHaveLength(1);
    const connectUrl = new URL(navigated[0]);
    expect(connectUrl.origin + connectUrl.pathname).toBe("https://phantom.app/ul/v1/connect");
    expect(connectUrl.searchParams.get("cluster")).toBe("devnet");
    expect(connectUrl.searchParams.get("app_url")).toBe("https://veritas.zephyr110.com");
    expect(screen.queryByTestId("phantom-mwa-reauth-guidance")).toBeNull();

    // Regular error toast remains pure error without guidance controls
    await act(async () => {
      screen.getByRole("button", { name: "push-normal-err" }).click();
    });
    expect(screen.queryByTestId("phantom-mwa-reauth-guidance")).toBeNull();
    expect(screen.queryByTestId("phantom-open-in-app-link")).toBeNull();
    expect(screen.queryByTestId("phantom-deeplink-connect-btn")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("普通错误");
  });

  it("handles Phantom deeplink connect, signTransaction broadcast+confirm, broadcast/expiry failures, -32601 stop-loss, and user rejection callbacks cleanly", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    const origFetch = window.fetch;
    const diagPosts: string[] = [];
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    });
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (url === "/api/client-diag") {
          diagPosts.push(String(init?.body ?? ""));
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });

    const encryptFromPhantom = (
      payload: Record<string, unknown>,
      phantomSecret: Uint8Array,
      dappPubBase58: string
    ) => {
      const shared = nacl.box.before(Uint8Array.from(bs58.decode(dappPubBase58)), phantomSecret);
      const nonce = nacl.randomBytes(nacl.box.nonceLength);
      const box = nacl.box.after(
        Uint8Array.from(new TextEncoder().encode(JSON.stringify(payload))),
        nonce,
        shared
      );
      return { nonce: bs58.encode(nonce), data: bs58.encode(box) };
    };

    try {
      window.localStorage.setItem("veritas.locale", "zh");
      setLocale("zh");
      const dappKp = generatePhantomDappKeypair();
      savePhantomDeeplinkKeypair(dappKp);
      const phantomKp = nacl.box.keyPair();
      const phantomPubBase58 = bs58.encode(phantomKp.publicKey);
      const walletKp = Keypair.generate();

      // 1. Connect callback -> decrypts { public_key, session }, strips URL params, activates adapter, logs connect_ok via=deeplink
      savePendingPhantomAction({
        version: 1,
        kind: "connect",
        id: "c1",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/markets/MKT1",
      });
      const encConnect = encryptFromPhantom(
        { public_key: walletKp.publicKey.toBase58(), session: "tok-sess-1" },
        phantomKp.secretKey,
        dappKp.publicKey
      );
      window.history.replaceState(
        null,
        "",
        `/markets/MKT1?side=yes&phantom_encryption_public_key=${encodeURIComponent(phantomPubBase58)}&nonce=${encodeURIComponent(encConnect.nonce)}&data=${encodeURIComponent(encConnect.data)}`
      );

      const { unmount: unmount1 } = render(
        <Providers initialIsMobile={true}>
          <div>Connect CB</div>
        </Providers>
      );

      await waitFor(() => expect(readPhantomDeeplinkSession()?.publicKey).toBe(walletKp.publicKey.toBase58()));
      expect(window.location.search).toBe("?side=yes");
      await waitFor(() =>
        expect(navMock.walletState.select).toHaveBeenCalledWith(PHANTOM_DEEPLINK_WALLET_NAME)
      );
      expect(screen.getByText("已通过 Phantom 深度链接连接")).toBeInTheDocument();
      expect(diagPosts.some((b) => b.includes("connect_ok") && b.includes("via=deeplink"))).toBe(true);
      expect(diagPosts.every((b) => !b.includes("tok-sess-1"))).toBe(true);
      unmount1();

      // 2. signTransaction success callback -> decrypts { transaction }, broadcasts via sendRawTransaction, polls confirmation, shows ok toast with Explorer link, dispatches create redirect, logs sign_ok via=deeplink
      diagPosts.length = 0;
      const fakeSig = bs58.encode(nacl.randomBytes(64));
      const signedWireBytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
      const signedTxBase58 = bs58.encode(signedWireBytes);
      savePendingPhantomAction({
        version: 1,
        kind: "signTransaction",
        id: "s1",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/create",
        label: "创建市场",
        action: "createMarket",
        redirectOnConfirmPath: "/markets/NEW_MARKET",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
        walletPublicKey: walletKp.publicKey.toBase58(),
      });
      navMock.connection.sendRawTransaction.mockResolvedValue(fakeSig);
      navMock.connection.getSignatureStatuses.mockResolvedValue({
        value: [{ err: null, confirmationStatus: "confirmed" }],
      });
      navMock.connection.getBlockHeight.mockResolvedValue(450);

      const encSign = encryptFromPhantom({ transaction: signedTxBase58 }, phantomKp.secretKey, dappKp.publicKey);
      window.history.replaceState(
        null,
        "",
        `/create?nonce=${encodeURIComponent(encSign.nonce)}&data=${encodeURIComponent(encSign.data)}`
      );

      const confirmedEvents: Array<{ redirectPath?: string; signature?: string }> = [];
      const onConfirmed = (ev: Event) => {
        confirmedEvents.push((ev as CustomEvent<{ redirectPath?: string; signature?: string }>).detail);
      };
      window.addEventListener("veritas:phantom-tx-confirmed", onConfirmed);

      const { unmount: unmount2 } = render(
        <Providers initialIsMobile={true}>
          <div>Sign OK CB</div>
        </Providers>
      );

      expect(window.location.search).toBe("");
      await waitFor(() => expect(screen.getByRole("link", { name: "查看交易" })).toBeInTheDocument());
      expect(navMock.connection.sendRawTransaction).toHaveBeenCalledTimes(1);
      expect(Array.from(navMock.connection.sendRawTransaction.mock.calls[0][0] as Uint8Array)).toEqual(
        Array.from(signedWireBytes)
      );
      expect(navMock.connection.sendRawTransaction.mock.calls[0][1]).toEqual({
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      expect(navMock.connection.getSignatureStatuses).toHaveBeenCalledWith([fakeSig], {
        searchTransactionHistory: true,
      });
      expect(screen.getByRole("link", { name: "查看交易" })).toHaveAttribute(
        "href",
        expect.stringContaining(fakeSig)
      );
      expect(confirmedEvents).toEqual([{ redirectPath: "/markets/NEW_MARKET", signature: fakeSig }]);
      expect(diagPosts.some((b) => b.includes("sign_ok") && b.includes("via=deeplink"))).toBe(true);
      window.removeEventListener("veritas:phantom-tx-confirmed", onConfirmed);
      unmount2();

      // 3. signTransaction user rejection (errorCode=4001) -> cleans URL, does not broadcast, shows error toast, logs sign_err via=deeplink, never fakes success
      diagPosts.length = 0;
      navMock.connection.sendRawTransaction.mockReset();
      savePendingPhantomAction({
        version: 1,
        kind: "signTransaction",
        id: "s2",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/markets/MKT1",
        label: "买入 YES",
        action: "bet",
        marketAddress: "MKT1",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
        walletPublicKey: walletKp.publicKey.toBase58(),
      });
      window.history.replaceState(
        null,
        "",
        "/markets/MKT1?errorCode=4001&errorMessage=User+rejected+the+request."
      );

      const { unmount: unmount3 } = render(
        <Providers initialIsMobile={true}>
          <div>Sign Reject CB</div>
        </Providers>
      );

      expect(window.location.search).toBe("");
      const rejectAlert = await screen.findByRole("alert");
      expect(rejectAlert).toHaveTextContent("买入 YES失败");
      expect(rejectAlert).toHaveTextContent("已在钱包中拒绝签名");
      expect(rejectAlert).toHaveTextContent("PhantomDeeplinkError(code=4001)");
      expect(navMock.connection.sendRawTransaction).not.toHaveBeenCalled();
      expect(diagPosts.some((b) => b.includes("sign_err") && b.includes("via=deeplink"))).toBe(true);
      unmount3();

      // 4. signTransaction rejected with -32601 -> faithfully logs sign_err with via=deeplink and -32601 without auto-retrying another method
      diagPosts.length = 0;
      navMock.connection.sendRawTransaction.mockReset();
      const navigatedOnStopLoss: string[] = [];
      setPhantomDeeplinkNavigator((u) => navigatedOnStopLoss.push(u));
      savePendingPhantomAction({
        version: 1,
        kind: "signTransaction",
        id: "s2b",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/markets/MKT1",
        label: "买入 YES",
        action: "bet",
        marketAddress: "MKT1",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
        walletPublicKey: walletKp.publicKey.toBase58(),
      });
      window.history.replaceState(
        null,
        "",
        "/markets/MKT1?errorCode=-32601&errorMessage=This+method+is+not+supported"
      );

      const { unmount: unmount3b } = render(
        <Providers initialIsMobile={true}>
          <div>Sign Unsupported CB</div>
        </Providers>
      );

      expect(window.location.search).toBe("");
      const unsupportedAlert = await screen.findByRole("alert");
      expect(unsupportedAlert).toHaveTextContent("买入 YES失败");
      expect(unsupportedAlert).toHaveTextContent("PhantomDeeplinkError(code=-32601)");
      expect(unsupportedAlert).toHaveTextContent("This method is not supported");
      expect(navMock.connection.sendRawTransaction).not.toHaveBeenCalled();
      expect(navigatedOnStopLoss).toEqual([]);
      expect(
        diagPosts.some(
          (b) =>
            b.includes("sign_err") &&
            b.includes("via=deeplink") &&
            b.includes("code=-32601") &&
            b.includes("This method is not supported")
        )
      ).toBe(true);
      setPhantomDeeplinkNavigator(null);
      unmount3b();

      // 5. signTransaction RPC broadcast failure (e.g. Blockhash not found) -> reports failure, never fakes success, logs sign_err via=deeplink
      diagPosts.length = 0;
      navMock.connection.sendRawTransaction.mockReset().mockRejectedValue(new Error("Blockhash not found"));
      savePendingPhantomAction({
        version: 1,
        kind: "signTransaction",
        id: "s2c",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/markets/MKT1",
        label: "买入 NO",
        action: "bet",
        marketAddress: "MKT1",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
        walletPublicKey: walletKp.publicKey.toBase58(),
      });
      const encBroadcastFail = encryptFromPhantom(
        { transaction: signedTxBase58 },
        phantomKp.secretKey,
        dappKp.publicKey
      );
      window.history.replaceState(
        null,
        "",
        `/markets/MKT1?nonce=${encodeURIComponent(encBroadcastFail.nonce)}&data=${encodeURIComponent(encBroadcastFail.data)}`
      );

      const { unmount: unmount3c } = render(
        <Providers initialIsMobile={true}>
          <div>Broadcast Fail CB</div>
        </Providers>
      );

      const broadcastErrAlert = await screen.findByRole("alert");
      expect(broadcastErrAlert).toHaveTextContent("买入 NO失败");
      expect(broadcastErrAlert).toHaveTextContent("区块哈希已过期");
      expect(diagPosts.some((b) => b.includes("sign_err") && b.includes("via=deeplink"))).toBe(true);
      unmount3c();

      // 6. signTransaction confirmation expired blockhash -> shows retryable blockhash failure, logs sign_err via=deeplink
      diagPosts.length = 0;
      navMock.connection.sendRawTransaction.mockReset().mockResolvedValue(fakeSig);
      savePendingPhantomAction({
        version: 1,
        kind: "signTransaction",
        id: "s3",
        cluster: "devnet",
        createdAt: Date.now(),
        returnUrl: "http://localhost:3000/markets/MKT1",
        label: "卖出 YES",
        action: "exit",
        marketAddress: "MKT1",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
        walletPublicKey: walletKp.publicKey.toBase58(),
      });
      navMock.connection.getSignatureStatuses.mockResolvedValue({ value: [null] });
      navMock.connection.getBlockHeight.mockResolvedValue(505);
      const encExpired = encryptFromPhantom({ transaction: signedTxBase58 }, phantomKp.secretKey, dappKp.publicKey);
      window.history.replaceState(
        null,
        "",
        `/markets/MKT1?nonce=${encodeURIComponent(encExpired.nonce)}&data=${encodeURIComponent(encExpired.data)}`
      );

      const { unmount: unmount4 } = render(
        <Providers initialIsMobile={true}>
          <div>Sign Expired CB</div>
        </Providers>
      );

      const expAlert = await screen.findByRole("alert");
      expect(expAlert).toHaveTextContent("卖出 YES失败");
      expect(expAlert).toHaveTextContent("区块哈希已过期");
      expect(diagPosts.some((b) => b.includes("sign_err") && b.includes("via=deeplink"))).toBe(true);
      expect(consoleSpy).toHaveBeenCalled();
      unmount4();
    } finally {
      window.localStorage.removeItem("veritas.locale");
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
    }
  });
});
