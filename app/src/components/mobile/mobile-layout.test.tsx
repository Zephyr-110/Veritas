import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PublicKey } from "@solana/web3.js";
import { LocaleProvider } from "@/i18n/provider";
import { ViewportProvider } from "@/components/viewport";
import { AppShell } from "@/components/app-shell";
import { openFaucetMenu, openWalletModal } from "@/components/ui";
import { FEEDS } from "@/lib/feeds";
import { emptyQuotes } from "@/lib/chainlink";
import type { MarketView, UserPosition } from "@/lib/markets";
import { MobileMarketDetailPage } from "@/components/mobile/mobile-market-detail";

const navState = vi.hoisted(() => ({
  pathname: "/",
  address: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
}));

const NOW = 1_767_225_600;
const MARKET_KEY = new PublicKey(Buffer.alloc(32, 41));

const marketState = vi.hoisted(() => ({
  market: null as MarketView | null,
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
    publicKey: null,
    connected: false,
    connecting: false,
    wallet: null,
    wallets: [],
    select: vi.fn(),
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
    toasts: [],
    push: vi.fn(),
    update: vi.fn(),
    dismiss: vi.fn(),
    clearMarketErrors: vi.fn(),
  },
  guestCtx: {
    hydrated: true,
    mode: "none" as const,
    isReal: false,
    isSandbox: false,
    effectivePublicKey: null,
    sandboxPublicKey: null,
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
  useProgram: () => null,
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
    position: {
      yes: 0n,
      no: 0n,
      lpShares: 0n,
      pendingYes: 0n,
      pendingNo: 0n,
      collateral: 0n,
    } satisfies UserPosition,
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
    navState.pathname = "/";
    marketState.market = null;
    delete document.documentElement.dataset.viewport;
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

  it("hides mobile topbar brand wordmark during intro flight until handoff at 2040ms", () => {
    const mobileCss = readFileSync(path.resolve(process.cwd(), "src/app/mobile.css"), "utf8");
    expect(mobileCss).toContain("html.intro-wait .m-topbar .header-brand .brand-word");
    expect(mobileCss).toMatch(
      /html\.intro-full \.m-topbar \.header-brand \.brand-word\s*\{[^}]*2040ms backwards/
    );
    expect(mobileCss).toMatch(
      /html\.intro-full \.m-topbar \.header-brand svg\s*\{[^}]*1920ms backwards/
    );
  });
});
