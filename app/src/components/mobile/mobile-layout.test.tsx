import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import { LocaleProvider } from "@/i18n/provider";
import { setLocale } from "@/i18n/store";
import { ViewportProvider } from "@/components/viewport";
import { AppShell } from "@/components/app-shell";
import { openFaucetMenu, openWalletModal } from "@/components/ui";
import { PHANTOM_DEEPLINK_WALLET_NAME } from "@/lib/phantom-deeplink";
import { FEEDS } from "@/lib/feeds";
import { emptyQuotes } from "@/lib/chainlink";
import { formatFixed } from "@/lib/format";
import { currentMarketFeeBps, quoteExitToCollateral, quoteSwapDetail } from "@/lib/quote";
import type { MarketView, UserPosition } from "@/lib/markets";
import type { ToastItem } from "@/lib/types";
import { MobileHomePage } from "@/components/mobile/mobile-home";
import { MobileMarketDetailPage } from "@/components/mobile/mobile-market-detail";

const navState = vi.hoisted(() => ({
  pathname: "/",
  address: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
}));

const NOW = 1_767_225_600;
const MARKET_KEY = new PublicKey(Buffer.alloc(32, 41));

const emptyPosition: UserPosition = {
  yes: 0n,
  no: 0n,
  lpShares: 0n,
  pendingYes: 0n,
  pendingNo: 0n,
  collateral: 0n,
};

const marketState = vi.hoisted(() => ({
  market: null as MarketView | null,
  position: {
    yes: 0n,
    no: 0n,
    lpShares: 0n,
    pendingYes: 0n,
    pendingNo: 0n,
    collateral: 0n,
  } as UserPosition,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navState.pathname,
  useParams: () => ({ address: navState.address }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

const mocks = vi.hoisted(() => ({
  connection: {
    rpcEndpoint: "https://api.devnet.solana.com",
    getEpochInfo: vi.fn().mockResolvedValue({ epoch: 1 }),
  },
  wallet: {
    publicKey: null as PublicKey | null,
    connected: false,
    connecting: false,
    wallet: null as { adapter: { name: string; icon?: string }; readyState: string } | null,
    wallets: [] as Array<{ adapter: { name: string; icon?: string }; readyState: string }>,
    select: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
  },
  settingsCtx: {
    settings: {
      rpcUrl: "https://api.devnet.solana.com",
      cluster: "devnet" as const,
      programId: "11111111111111111111111111111111",
      collateralMint: "11111111111111111111111111111111",
    },
    setSettings: vi.fn(),
  },
  refreshCtx: { nonce: 0, bump: vi.fn() },
  toastsCtx: {
    toasts: [] as ToastItem[],
    push: vi.fn(),
    update: vi.fn(),
    dismiss: vi.fn(),
    clearMarketErrors: vi.fn(),
  },
  guestCtx: {
    hydrated: true,
    mode: "none" as "none" | "sandbox" | "real",
    isReal: false,
    isSandbox: false,
    effectivePublicKey: null as PublicKey | null,
    sandboxPublicKey: null as PublicKey | null,
    balance: null,
    balanceStale: false,
    balanceUpdatedAt: null,
    hasSavedKey: false,
    storageAvailable: true,
    entering: false,
    txPending: false,
    locked: false,
    lastError: null,
    refillNotice: null,
    clearError: vi.fn(),
    enterSandbox: vi.fn().mockResolvedValue(true),
    refillSandbox: vi.fn(),
    resetSandbox: vi.fn(),
    exitSandbox: vi.fn(),
  },
  sandboxTx: { busy: false, runSandbox: vi.fn() },
  program: null as unknown,
  walletBal: {
    data: null,
    loading: false,
    refreshing: false,
    stale: false,
    error: null,
    updatedAt: null,
    refetch: vi.fn(),
  },
}));

const feedsValue = { quotes: emptyQuotes(), ready: true, error: null, retry: vi.fn() };

vi.mock("@solana/wallet-adapter-react", () => ({
  useConnection: () => ({ connection: mocks.connection }),
  useWallet: () => mocks.wallet,
  useAnchorWallet: () => null,
}));

vi.mock("@/components/providers", () => ({
  useSettings: () => mocks.settingsCtx,
  useRefresh: () => mocks.refreshCtx,
  useToasts: () => mocks.toastsCtx,
}));

vi.mock("@/components/guest-session", () => ({
  useGuestSession: () => mocks.guestCtx,
  useSandboxTx: () => mocks.sandboxTx,
  useEffectivePublicKey: () => null,
}));

vi.mock("@/hooks/use-program", () => ({
  useProgram: () => mocks.program,
}));

vi.mock("@/hooks/use-wallet-balance", () => ({
  useWalletBalance: () => mocks.walletBal,
}));

vi.mock("@/hooks/use-now", () => ({
  useNow: () => NOW,
}));

vi.mock("@/hooks/use-feeds", () => ({
  useFeeds: () => feedsValue,
}));

vi.mock("@/hooks/use-market", () => ({
  useMarket: () => ({
    market: marketState.market,
    position: marketState.position,
    positionLoading: false,
    positionFetching: false,
    positionError: false,
    positionStale: false,
    loading: false,
    refreshing: false,
    updatedAt: NOW * 1000,
    isStaleError: false,
    error: null,
    reloadPosition: vi.fn(),
    reload: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-markets", () => ({
  useMarketsPage: () => ({
    markets: [],
    total: 0,
    hasMore: false,
    indexedAt: NOW,
    loading: false,
    refreshing: false,
    updatedAt: NOW * 1000,
    isStaleError: false,
    error: null,
    reload: vi.fn(),
  }),
  useMarketPhaseTime: () => NOW,
  useVisibleVaults: () => (market: MarketView) => market.vault,
}));

vi.mock("@/components/demo-video", () => ({
  DemoVideo: () => <div data-testid="demo-video" />,
}));

vi.mock("@/components/market-visuals", () => ({
  PriceChartCard: () => <div data-testid="mock-chart">Chart</div>,
  LiquidityCard: () => <div data-testid="mock-liq">Liquidity</div>,
}));

function makeLiveMarket(): MarketView {
  const feed = FEEDS[0];
  return {
    address: MARKET_KEY,
    pdas: {
      market: MARKET_KEY,
      marketBump: 255,
      snapshot: MARKET_KEY,
      yesMint: MARKET_KEY,
      noMint: MARKET_KEY,
      collateralVault: MARKET_KEY,
      yesPool: MARKET_KEY,
      noPool: MARKET_KEY,
    },
    title: "BTC/USD above 95,000 in 15m?",
    id: Array.from({ length: 16 }, () => 41),
    creator: MARKET_KEY,
    collateralMint: MARKET_KEY,
    yesMint: MARKET_KEY,
    noMint: MARKET_KEY,
    status: "open",
    winner: null,
    expiry: NOW + 600,
    endTs: NOW + 600,
    startTs: NOW - 300,
    finishTs: 0,
    bump: 255,
    yesPool: 0n,
    noPool: 0n,
    reserveYes: 100_000_000n,
    reserveNo: 100_000_000n,
    vault: 200_000_000n,
    totalLpShares: 100_000_000n,
    lZero: 0n,
    lastAccrualTs: NOW,
    yesPrice: 0.62,
    noPrice: 0.38,
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
    decimals: 6,
    feeBps: 50,
    ocr2State: new PublicKey(feed.state),
    threshold: 95_000_00000000n,
    priceDecimals: 8,
    settledPrice: 0n,
    settledPublishTime: 0,
    settleAbove: true,
    feedKey: feed.key,
    feedSymbol: feed.symbol,
    tokenProgram: MARKET_KEY,
  };
}

function mockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  const mql = {
    get matches() {
      return matches;
    },
    media: "(max-width: 767px)",
    addEventListener: (_ev: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_ev: string, fn: () => void) => listeners.delete(fn),
    addListener: (fn: () => void) => listeners.add(fn),
    removeListener: (fn: () => void) => listeners.delete(fn),
  };
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation(() => mql),
  });
  return {
    setMatches(next: boolean) {
      matches = next;
      listeners.forEach((fn) => fn());
    },
  };
}

describe("Independent mobile layout & shell", () => {
  afterEach(() => {
    cleanup();
    setLocale("en");
    navState.pathname = "/";
    marketState.market = null;
    marketState.position = { ...emptyPosition };
    mocks.wallet.publicKey = null;
    mocks.wallet.connected = false;
    mocks.wallet.connecting = false;
    mocks.wallet.wallet = null;
    mocks.wallet.wallets = [];
    mocks.wallet.select.mockReset();
    mocks.wallet.connect.mockReset().mockResolvedValue(undefined);
    mocks.toastsCtx.toasts = [];
    mocks.guestCtx.mode = "none";
    mocks.guestCtx.isReal = false;
    mocks.guestCtx.isSandbox = false;
    mocks.guestCtx.effectivePublicKey = null;
    mocks.guestCtx.sandboxPublicKey = null;
    mocks.sandboxTx.runSandbox.mockReset();
    mocks.program = null;
    delete document.documentElement.dataset.viewport;
    delete document.documentElement.dataset.mobileSheetOpen;
    document.documentElement.style.removeProperty("--m-sheet-h");
  });

  it("renders untouched desktop shell when viewport is desktop, and mobile shell with bottom nav on mobile", () => {
    mockMatchMedia(false);
    const { rerender } = render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={false}>
          <AppShell>
            <div>Body content</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );
    expect(screen.queryByTestId("mobile-bottom-nav")).toBeNull();
    expect(document.documentElement.dataset.viewport).toBe("desktop");

    cleanup();
    mockMatchMedia(true);
    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Body content</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );
    expect(screen.getByTestId("mobile-bottom-nav")).toBeInTheDocument();
    expect(document.documentElement.dataset.viewport).toBe("mobile");
    void rerender;
  });

  it("hides bottom tab nav on market detail routes so the sticky trade bar owns the bottom edge", () => {
    navState.pathname = "/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
    mockMatchMedia(true);
    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Detail page</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );
    expect(screen.queryByTestId("mobile-bottom-nav")).toBeNull();
    expect(screen.getByTestId("mobile-menu-btn")).toBeInTheDocument();
  });

  it("opens mobile wallet, faucet, and menu bottom sheets seamlessly", async () => {
    const user = userEvent.setup();
    mockMatchMedia(true);
    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Home</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    await user.click(screen.getByTestId("mobile-menu-btn"));
    expect(screen.getByTestId("mobile-menu-sheet")).toBeInTheDocument();

    act(() => openWalletModal());
    expect(screen.getByTestId("mobile-wallet-sheet")).toBeInTheDocument();

    act(() => openFaucetMenu());
    expect(screen.getByTestId("mobile-faucet-sheet")).toBeInTheDocument();

    // Dismiss open sheets so global modal/faucet flags reset cleanly for subsequent tests
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("mobile-faucet-sheet")).toBeNull();
    expect(screen.queryByTestId("mobile-wallet-sheet")).toBeNull();
    expect(screen.queryByTestId("mobile-menu-sheet")).toBeNull();
  });

  it("switches live between desktop and mobile when media query changes", () => {
    const mm = mockMatchMedia(false);
    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={false}>
          <AppShell>
            <div>Content</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );
    expect(screen.queryByTestId("mobile-bottom-nav")).toBeNull();

    act(() => mm.setMatches(true));
    expect(screen.getByTestId("mobile-bottom-nav")).toBeInTheDocument();

    act(() => mm.setMatches(false));
    expect(screen.queryByTestId("mobile-bottom-nav")).toBeNull();
  });

  it("renders sticky Buy YES / Buy NO / LP bar on mobile market detail and opens trade sheet", async () => {
    const user = userEvent.setup();
    marketState.market = makeLiveMarket();
    mockMatchMedia(true);

    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <MobileMarketDetailPage />
        </ViewportProvider>
      </LocaleProvider>
    );

    expect(screen.getByTestId("mobile-detail-action-bar")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-buy-yes-cta")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-buy-no-cta")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-lp-cta")).toBeInTheDocument();

    await user.click(screen.getByTestId("mobile-buy-no-cta"));
    expect(screen.getByTestId("mobile-trade-sheet")).toBeInTheDocument();
  });

  it("hides mobile topbar brand wordmark during intro flight until handoff at 2040ms and keeps intro curtain above topbar border", () => {
    const mobileCss = readFileSync(path.resolve(process.cwd(), "src/app/mobile.css"), "utf8");
    expect(mobileCss).toContain("html.intro-wait .m-topbar .header-brand .brand-word");
    expect(mobileCss).toMatch(
      /html\.intro-full \.m-topbar \.header-brand \.brand-word\s*\{[^}]*2040ms backwards/
    );
    expect(mobileCss).toMatch(
      /html\.intro-full \.m-topbar \.header-brand svg\s*\{[^}]*1920ms backwards/
    );

    // Regression guard: mobile-home-page root must NOT carry `fade-in` (opacity animation
    // creates a stacking context that traps `.intro-curtain` (z:55) below `.m-topbar` (z:40),
    // exposing the topbar bottom border line above the opening "Veritas" wordmark).
    const mobileHomeSrc = readFileSync(
      path.resolve(process.cwd(), "src/components/mobile/mobile-home.tsx"),
      "utf8"
    );
    expect(mobileHomeSrc).toMatch(
      /className="relative stack-6"\s+data-testid="mobile-home-page"/
    );
    expect(mobileHomeSrc).not.toMatch(
      /className="[^"]*fade-in[^"]*"\s+data-testid="mobile-home-page"/
    );
  });

  it("connects via select() for a new MWA wallet and calls connect() when retrying an already-selected wallet", async () => {
    const user = userEvent.setup();
    const mwaWallet = {
      adapter: { name: "Mobile Wallet Adapter", icon: "" },
      readyState: "Loadable",
    };
    mocks.wallet.wallets = [mwaWallet];
    mocks.wallet.wallet = null;
    mockMatchMedia(true);

    const { rerender } = render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Home</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    act(() => openWalletModal());
    expect(screen.getByTestId("mobile-wallet-sheet")).toBeInTheDocument();
    expect(document.documentElement.dataset.mobileSheetOpen).toBe("true");

    await user.click(screen.getByRole("button", { name: /Mobile Wallet Adapter/i }));
    expect(mocks.wallet.select).toHaveBeenCalledWith("Mobile Wallet Adapter");
    expect(mocks.wallet.connect).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mobile-wallet-sheet")).toBeNull();
    expect(document.documentElement.dataset.mobileSheetOpen).toBeUndefined();

    // Simulate MWA still selected in wallet-adapter state after a cancelled connect attempt
    mocks.wallet.select.mockReset();
    mocks.wallet.wallet = mwaWallet;
    rerender(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Home</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    act(() => openWalletModal());
    await user.click(screen.getByRole("button", { name: /Mobile Wallet Adapter/i }));
    expect(mocks.wallet.connect).toHaveBeenCalledTimes(1);
    expect(mocks.wallet.select).not.toHaveBeenCalled();
  });

  it("auto-closes mobile settle sheet on market tx confirmation and stays open on pending/error/other-market toasts", async () => {
    const user = userEvent.setup();
    const settledMarket: MarketView = {
      ...makeLiveMarket(),
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 580,
    };
    marketState.market = settledMarket;
    marketState.position = { ...emptyPosition, yes: 10_000_000n };
    mockMatchMedia(true);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const wrap = (node: ReactNode) => (
      <QueryClientProvider client={qc}>
        <LocaleProvider>
          <ViewportProvider initialIsMobile={true}>{node}</ViewportProvider>
        </LocaleProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(wrap(<MobileMarketDetailPage />));

    // Open the bottom settle/redeem sheet from the sticky bottom action bar
    const collectBtn = screen
      .getByTestId("mobile-detail-action-bar")
      .querySelector("button");
    expect(collectBtn).not.toBeNull();
    await user.click(collectBtn!);
    expect(screen.getByTestId("mobile-settle-sheet")).toBeInTheDocument();
    expect(document.documentElement.dataset.mobileSheetOpen).toBe("true");

    // In-progress (info) toast must NOT close the sheet
    mocks.toastsCtx.toasts = [
      {
        id: 101,
        kind: "info",
        title: "Collect winnings",
        marketAddress: MARKET_KEY.toBase58(),
        action: "redeem",
      },
    ];
    rerender(wrap(<MobileMarketDetailPage />));
    expect(screen.getByTestId("mobile-settle-sheet")).toBeInTheDocument();

    // Error toast must NOT close the sheet
    mocks.toastsCtx.toasts = [
      {
        id: 102,
        kind: "err",
        title: "Collect winnings failed",
        marketAddress: MARKET_KEY.toBase58(),
        action: "redeem",
      },
    ];
    rerender(wrap(<MobileMarketDetailPage />));
    expect(screen.getByTestId("mobile-settle-sheet")).toBeInTheDocument();

    // Confirmed toast for an unrelated market must NOT close this sheet
    mocks.toastsCtx.toasts = [
      {
        id: 103,
        kind: "ok",
        title: "Other market confirmed",
        marketAddress: "11111111111111111111111111111111",
        action: "redeem",
      },
    ];
    rerender(wrap(<MobileMarketDetailPage />));
    expect(screen.getByTestId("mobile-settle-sheet")).toBeInTheDocument();

    // Confirmed toast for THIS market auto-closes the sheet cleanly
    mocks.toastsCtx.toasts = [
      {
        id: 101,
        kind: "ok",
        title: "Collect winnings · Confirmed",
        detail: "View transaction",
        href: "https://explorer.solana.com/tx/abc?cluster=devnet",
        marketAddress: MARKET_KEY.toBase58(),
        action: "redeem",
      },
    ];
    rerender(wrap(<MobileMarketDetailPage />));
    expect(screen.queryByTestId("mobile-settle-sheet")).toBeNull();
    expect(document.documentElement.dataset.mobileSheetOpen).toBeUndefined();

    // Re-opening the sheet while that same confirmed toast is still visible does NOT re-close it
    await user.click(collectBtn!);
    expect(screen.getByTestId("mobile-settle-sheet")).toBeInTheDocument();
  });

  it("docks mobile toasts near the bottom action zone and floats above open sheets in mobile.css", () => {
    const mobileCss = readFileSync(path.resolve(process.cwd(), "src/app/mobile.css"), "utf8");
    expect(mobileCss).toMatch(/\.m-toast-viewport\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*calc\(/);
    expect(mobileCss).toContain(".m-toast-viewport.m-toast-detail");
    expect(mobileCss).toContain('html[data-mobile-sheet-open="true"] .m-toast-viewport');
  });

  it("exposes Create your own market CTA on mobile homepage across none, sandbox, and real modes", () => {
    mockMatchMedia(true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const mode of ["none", "sandbox", "real"] as const) {
      mocks.guestCtx.mode = mode;
      const { unmount } = render(
        <QueryClientProvider client={qc}>
          <LocaleProvider>
            <ViewportProvider initialIsMobile={true}>
              <MobileHomePage />
            </ViewportProvider>
          </LocaleProvider>
        </QueryClientProvider>
      );
      const cta = screen.getByTestId("mobile-home-create-cta");
      expect(cta).toHaveAttribute("href", "/create");
      expect(cta).toHaveTextContent("Create your own market");
      unmount();
    }
  });

  it("supports one-click copy market link and renders RulingEvidence on resolved mobile detail page", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    mocks.toastsCtx.push.mockReset();

    const settledMarket: MarketView = {
      ...makeLiveMarket(),
      status: "resolved",
      winner: "yes",
      expiry: NOW - 120,
      endTs: NOW - 120,
      finishTs: NOW - 110,
      settledPrice: 96_000_00000000n,
      settledPublishTime: NOW - 118,
    };
    marketState.market = settledMarket;
    mockMatchMedia(true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <LocaleProvider>
          <ViewportProvider initialIsMobile={true}>
            <MobileMarketDetailPage />
          </ViewportProvider>
        </LocaleProvider>
      </QueryClientProvider>
    );

    const copyBtn = screen.getByTestId("copy-market-link");
    expect(copyBtn).toHaveTextContent("Copy link");
    fireEvent.click(copyBtn);

    const expectedUrl = `${window.location.origin}/markets/${MARKET_KEY.toBase58()}`;
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedUrl));
    await waitFor(() => expect(copyBtn).toHaveTextContent("Link copied"));
    expect(mocks.toastsCtx.push).toHaveBeenCalledWith("info", "Link copied", expectedUrl);
    expect(screen.getByTestId("ruling-evidence")).toBeInTheDocument();
  });

  it("stacks MobileWalletSheet above trade sheets, lifts MWA loading spinner above sheets, and preserves stored wallet selection on connect button tap", async () => {
    const user = userEvent.setup();
    const mobileCss = readFileSync(path.resolve(process.cwd(), "src/app/mobile.css"), "utf8");
    expect(mobileCss).toMatch(/mobile-wallet-adapter-loading-spinner\s*\{[^}]*z-index:\s*90;/);

    mocks.wallet.wallet = { adapter: { name: "Mobile Wallet Adapter" }, readyState: "Loadable" };
    mocks.wallet.connected = false;
    mocks.wallet.connecting = false;
    mockMatchMedia(true);

    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Home</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    await user.click(screen.getByTestId("mobile-connect-btn"));
    expect(mocks.wallet.select).not.toHaveBeenCalledWith(null);
    const walletSheet = screen.getByTestId("mobile-wallet-sheet");
    expect(walletSheet.className).toContain("z-[75]");
    expect(walletSheet.className).not.toContain("z-[70]");

    await user.keyboard("{Escape}");
  });

  it("shows Connect wallet first in unconnected mobile Trade/LP drawers, then returns to real submit once connected", async () => {
    const user = userEvent.setup();
    const userPk = new PublicKey(Buffer.alloc(32, 9));
    marketState.market = makeLiveMarket();
    marketState.position = { ...emptyPosition, collateral: 25_000_000n };
    mocks.program = {};
    mockMatchMedia(true);

    const { rerender } = render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <MobileMarketDetailPage />
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    // 1. Unconnected Trade drawer -> primary button is "Connect wallet" and opens MobileWalletSheet on top
    await user.click(screen.getByTestId("mobile-buy-yes-cta"));
    const tradeSubmit = screen.getByTestId("mobile-trade-submit");
    expect(tradeSubmit).toBeEnabled();
    expect(tradeSubmit).toHaveTextContent("Connect wallet");

    await user.click(tradeSubmit);
    expect(screen.getByTestId("mobile-wallet-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-trade-sheet")).toBeInTheDocument();

    // Close wallet sheet only -> trade sheet stays open
    await user.click(screen.getByTestId("mobile-wallet-sheet"));
    expect(screen.queryByTestId("mobile-wallet-sheet")).toBeNull();
    expect(screen.getByTestId("mobile-trade-sheet")).toBeInTheDocument();

    // 2. Unconnected LP drawer -> primary button is also "Connect wallet"
    await user.click(screen.getByTestId("mobile-sheet-desk-lp"));
    const lpSubmit = screen.getByTestId("mobile-lp-submit");
    expect(lpSubmit).toBeEnabled();
    expect(lpSubmit).toHaveTextContent("Connect wallet");

    // 3. Simulate wallet connection completing -> returns cleanly to real submit action inside open drawer
    mocks.wallet.publicKey = userPk;
    mocks.wallet.connected = true;
    mocks.guestCtx.mode = "real";
    mocks.guestCtx.isReal = true;
    mocks.guestCtx.effectivePublicKey = userPk;

    rerender(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <MobileMarketDetailPage />
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    expect(screen.getByTestId("mobile-trade-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-lp-submit")).toHaveTextContent("Add liquidity");

    await user.click(screen.getByTestId("mobile-sheet-desk-trade"));
    expect(screen.getByTestId("mobile-trade-submit")).toHaveTextContent("Buy YES");
  });

  it("wires mobile Sell and Swap tabs from position banner with desktop-identical quotes and sandbox rules", async () => {
    const user = userEvent.setup();
    const userPk = new PublicKey(Buffer.alloc(32, 11));
    const liveMarket = makeLiveMarket();
    marketState.market = liveMarket;
    marketState.position = { ...emptyPosition, collateral: 20_000_000n, yes: 6_000_000n, no: 3_000_000n };
    mocks.program = {};
    mocks.guestCtx.mode = "sandbox";
    mocks.guestCtx.isSandbox = true;
    mocks.guestCtx.effectivePublicKey = userPk;
    mocks.guestCtx.sandboxPublicKey = userPk;
    mockMatchMedia(true);

    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <MobileMarketDetailPage />
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    // 1. Position banner exposes direct Sell & Swap shortcuts for held shares
    expect(screen.getByTestId("mobile-position-sell-cta")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-position-swap-cta")).toBeInTheDocument();

    // 2. Tap Sell -> opens mobile trade sheet directly on Sell YES with exact quoteExitToCollateral output
    await user.click(screen.getByTestId("mobile-position-sell-cta"));
    const sheet = screen.getByTestId("mobile-trade-sheet");
    const liveFeeBps = currentMarketFeeBps(liveMarket, NOW);
    const expectedSell = quoteExitToCollateral(
      liveMarket.reserveYes,
      liveMarket.reserveNo,
      2_000_000n,
      "yes",
      undefined,
      liveFeeBps
    );
    expect(sheet.textContent).toContain(formatFixed(expectedSell.collateralOut, liveMarket.decimals, 2));
    // Sandbox allows Sell (exit_to_collateral)
    expect(screen.getByTestId("mobile-trade-submit")).toBeEnabled();
    expect(screen.getByTestId("mobile-trade-submit")).toHaveTextContent("Sell YES");

    // 3. Switch to Swap inside drawer -> Sandbox disables Swap (sandboxSwapBlocked) and guides to real wallet
    await user.click(within(sheet).getByRole("button", { name: /^Swap$/i }));
    const expectedSwap = quoteSwapDetail(
      liveMarket.reserveYes,
      liveMarket.reserveNo,
      2_000_000n,
      undefined,
      liveFeeBps
    );
    expect(sheet.textContent).toContain(formatFixed(expectedSwap.amountOut, liveMarket.decimals, 2));
    expect(within(sheet).getByRole("button", { name: "Swap to YES" })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Swap to NO" })).toBeInTheDocument();
    expect(screen.getByTestId("mobile-trade-submit")).toHaveTextContent("Connect real wallet to swap");

    // Close sheet and verify Position Banner Swap shortcut opens Swap targeting opposite side (Swap to NO for YES holder)
    await user.click(sheet);
    expect(screen.queryByTestId("mobile-trade-sheet")).toBeNull();
    await user.click(screen.getByTestId("mobile-position-swap-cta"));
    expect(screen.getByTestId("mobile-trade-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-trade-submit")).toHaveTextContent("Connect real wallet to swap");
  });

  it("shows localized Phantom（深度链接） entry in MobileWalletSheet when stored session exists and restores locally on click", async () => {
    const user = userEvent.setup();
    setLocale("zh");
    mockMatchMedia(true);
    mocks.wallet.wallets = [
      { adapter: { name: "Mobile Wallet Adapter" }, readyState: "Loadable" },
      { adapter: { name: PHANTOM_DEEPLINK_WALLET_NAME }, readyState: "Loadable" },
    ];
    mocks.wallet.wallet = { adapter: { name: PHANTOM_DEEPLINK_WALLET_NAME }, readyState: "Loadable" };

    render(
      <LocaleProvider>
        <ViewportProvider initialIsMobile={true}>
          <AppShell>
            <div>Body</div>
          </AppShell>
        </ViewportProvider>
      </LocaleProvider>
    );

    await user.click(screen.getByTestId("mobile-connect-btn"));
    const walletSheet = screen.getByTestId("mobile-wallet-sheet");
    expect(walletSheet).toHaveTextContent("Mobile Wallet Adapter");
    const deeplinkBtn = within(walletSheet).getByRole("button", { name: /Phantom（深度链接）/ });
    expect(deeplinkBtn).toBeInTheDocument();

    // When already selected after refresh, tapping restores locally via connect() without select/redirect
    await user.click(deeplinkBtn);
    expect(mocks.wallet.connect).toHaveBeenCalledTimes(1);
    expect(mocks.wallet.select).not.toHaveBeenCalled();
  });

  it("shows iOS Safari Phantom/Solflare browse deeplink guidance in MobileWalletSheet when no wallet is available", async () => {
    const user = userEvent.setup();
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    });

    try {
      setLocale("zh");
      mockMatchMedia(true);
      mocks.wallet.wallets = [];

      const { rerender } = render(
        <LocaleProvider>
          <ViewportProvider initialIsMobile={true}>
            <AppShell>
              <div>Body</div>
            </AppShell>
          </ViewportProvider>
        </LocaleProvider>
      );

      await user.click(screen.getByTestId("mobile-connect-btn"));
      const walletSheet = screen.getByTestId("mobile-wallet-sheet");
      const guidance = within(walletSheet).getByTestId("ios-no-wallet-guidance");
      expect(guidance).toHaveTextContent("请在 Phantom / Solflare 应用中打开本站");
      expect(within(guidance).getByTestId("ios-open-in-phantom-link")).toHaveAttribute(
        "href",
        `https://phantom.app/ul/browse/${encodeURIComponent(window.location.href)}?ref=https://veritas.zephyr110.com`
      );
      expect(within(guidance).getByTestId("ios-open-in-solflare-link")).toHaveAttribute(
        "href",
        `https://solflare.com/ul/v1/browse/${encodeURIComponent(window.location.href)}?ref=${encodeURIComponent("https://veritas.zephyr110.com")}`
      );

      // Once inside a wallet in-app browser (provider installed), show the wallet list instead of guidance
      mocks.wallet.wallets = [{ adapter: { name: "Phantom" }, readyState: "Installed" }];
      rerender(
        <LocaleProvider>
          <ViewportProvider initialIsMobile={true}>
            <AppShell>
              <div>Body</div>
            </AppShell>
          </ViewportProvider>
        </LocaleProvider>
      );
      expect(within(screen.getByTestId("mobile-wallet-sheet")).queryByTestId("ios-no-wallet-guidance")).toBeNull();
      expect(
        within(screen.getByTestId("mobile-wallet-sheet")).getByRole("button", { name: /Phantom/i })
      ).toBeInTheDocument();

      await user.keyboard("{Escape}");
    } finally {
      if (origUa) Object.defineProperty(window.navigator, "userAgent", origUa);
    }
  });

  it("displays combined USDT + SOL claim copy and handles daily_sol_cap in MobileFaucetSheet", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: "daily_sol_cap" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);

    try {
      mocks.wallet.publicKey = PublicKey.default;
      mocks.wallet.connected = true;
      mockMatchMedia(true);

      render(
        <LocaleProvider>
          <ViewportProvider initialIsMobile={true}>
            <AppShell>
              <div>Body</div>
            </AppShell>
          </ViewportProvider>
        </LocaleProvider>
      );

      act(() => openFaucetMenu());
      const sheet = screen.getByTestId("mobile-faucet-sheet");
      const claimBtn = within(sheet).getByRole("button", {
        name: /Claim 100 USDT \+ up to 0\.04 SOL/i,
      });
      await user.click(claimBtn);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(within(sheet).getByText(/Daily SOL cap reached — retry tomorrow/i)).toBeInTheDocument();

      await user.click(within(sheet).getByRole("button", { name: /Daily SOL cap reached/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(within(sheet).getByText(/Sent — check your wallet/i)).toBeInTheDocument();

      await user.keyboard("{Escape}");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
