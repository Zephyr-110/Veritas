import { describe, it, expect, vi, afterEach } from "vitest";
import type { ReactNode } from "react";
import { act, fireEvent, render, screen, cleanup, waitFor } from "@testing-library/react";
import { PublicKey } from "@solana/web3.js";
import { FEEDS } from "@/lib/feeds";
import { emptyQuotes } from "@/lib/chainlink";
import type { MarketView, UserPosition } from "@/lib/markets";
import { LocaleProvider } from "@/i18n/provider";
import { setLocale } from "@/i18n/store";

const NOW = 1_767_225_600;
const MARKET_KEY = new PublicKey(Buffer.alloc(32, 31));

function makeExpiredMarket(): MarketView {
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
    title: "BTC/USD at or above opening price in 2 min?",
    id: Array.from({ length: 16 }, () => 31),
    creator: MARKET_KEY,
    collateralMint: MARKET_KEY,
    yesMint: MARKET_KEY,
    noMint: MARKET_KEY,
    status: "open",
    winner: null,
    expiry: NOW - 30,
    endTs: NOW - 30,
    finishTs: 0,
    bump: 255,
    yesPool: 0n,
    noPool: 0n,
    vault: 150_000_000n,
    decimals: 6,
    tokenProgram: PublicKey.default,
    yesPrice: 0.5,
    noPrice: 0.5,
    reserveYes: 150_000_000n,
    reserveNo: 150_000_000n,
    totalLpShares: 150_000_000n,
    ocr2State: new PublicKey(FEEDS[0].state),
    feedKey: "btc",
    feedSymbol: "BTC/USD",
    priceDecimals: 8,
    threshold: 5_992_444_000_000n,
    settleAbove: true,
    settledPrice: 0n,
    settledPublishTime: 0,
    feeBps: 50,
    lastAccrualTs: NOW - 60,
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
  };
}

const emptyPos: UserPosition = {
  collateral: 0n,
  yes: 0n,
  no: 0n,
  lpShares: 0n,
  pendingYes: 0n,
  pendingNo: 0n,
};

vi.mock("next/navigation", () => ({
  useParams: () => ({ address: MARKET_KEY.toBase58() }),
  usePathname: () => `/markets/${MARKET_KEY.toBase58()}`,
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));

let currentMarket: MarketView = makeExpiredMarket();
let currentPosition: UserPosition = emptyPos;
let currentWallet: PublicKey | null = null;

vi.mock("@/hooks/use-market", () => ({
  useMarket: () => ({
    market: currentMarket,
    position: currentPosition,
    positionStale: false,
    loading: false,
    refreshing: false,
    updatedAt: NOW * 1000,
    isStaleError: false,
    error: null,
    reload: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-now", () => ({
  useNow: () => NOW,
}));

let currentQuotes = emptyQuotes();

vi.mock("@/hooks/use-feeds", () => ({
  useFeeds: () => ({ quotes: currentQuotes, ready: true }),
}));

vi.mock("@/components/guest-session", () => ({
  useGuestSession: () => ({ effectivePublicKey: currentWallet, isSandbox: false }),
}));

const toastPush = vi.hoisted(() => vi.fn());

vi.mock("@/components/providers", () => ({
  useSettings: () => ({
    settings: {
      rpcUrl: "https://api.devnet.solana.com",
      cluster: "devnet",
      programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
      collateralMint: "CtiAxpKmXtK2bupa59GN6GPYXQiPPYUfSqnY1pgMD7QG",
    },
  }),
  useToasts: () => ({ push: toastPush, clearMarketErrors: vi.fn() }),
}));

vi.mock("@/components/market-visuals", () => ({
  LiquidityCard: () => null,
  PriceChartCard: () => null,
}));

vi.mock("@/components/settle-desk", () => ({
  SettleDesk: () => null,
}));

vi.mock("@/components/trade-desk", () => ({
  TradeDesk: () => <div data-testid="mock-trade-desk">TradeDesk</div>,
}));

vi.mock("@/components/lp-desk", () => ({
  LpDesk: () => <div data-testid="mock-lp-desk">LpDesk</div>,
}));

vi.mock("@/components/ruling-evidence", () => ({
  RulingEvidence: () => <div data-testid="mock-ruling-evidence">RulingEvidence</div>,
}));

const { default: MarketDetailPage } = await import("./page");

afterEach(() => {
  cleanup();
  setLocale("en");
  currentMarket = makeExpiredMarket();
  currentPosition = emptyPos;
  currentWallet = null;
  currentQuotes = emptyQuotes();
});

describe("MarketDetailPage StatusBand settlement rule wrapping", () => {
  it("renders full settlement rule without single-line truncation in both EN and ZH", () => {
    const { container, rerender } = render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );

    const bandGrid = container.querySelector(".band-grid")!;
    expect(bandGrid).not.toBeNull();
    const enRule = screen.getAllByText("YES redeems 1:1 if print ≥ 59,924.44")[0];
    const bandRuleCell = bandGrid.querySelector(".whitespace-normal.break-words");
    expect(bandRuleCell).not.toBeNull();
    expect(bandRuleCell!.className).not.toContain("truncate");
    expect(bandRuleCell!.textContent).toContain("YES redeems 1:1 if print ≥ 59,924.44");
    expect(enRule).toBeInTheDocument();

    act(() => {
      setLocale("zh");
    });
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(bandRuleCell!.textContent).toContain("读数 ≥ 59,924.44，YES 按 1:1 兑付");
  });

  it("shows legacy v1 note only when startTs is absent and status is open (hides on v2 open and v1 finalized)", () => {
    // 1. Legacy v1 open -> shown in EN and ZH
    currentMarket = { ...makeExpiredMarket(), startTs: undefined, status: "open" };
    const { rerender } = render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.getByTestId("legacy-market-note")).toHaveTextContent(
      "Created under the previous program version — the current program cannot settle this market. It will be marked void once the 48-hour resolve window ends."
    );
    act(() => {
      setLocale("zh");
    });
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.getByTestId("legacy-market-note")).toHaveTextContent(
      "该市场由上一版程序创建，当前程序无法为其结算；48 小时裁决窗口结束后将标记为作废。"
    );

    // 2. v2 open (has startTs) -> hidden
    currentMarket = { ...makeExpiredMarket(), startTs: NOW - 150, status: "open" };
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByTestId("legacy-market-note")).toBeNull();

    // 3. Legacy v1 finalized -> hidden
    currentMarket = { ...makeExpiredMarket(), startTs: undefined, status: "windowBurn" };
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByTestId("legacy-market-note")).toBeNull();
  });

  it("disables trade desk on legacy v1 live market while keeping trade desk interactive on v2 live market", () => {
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: undefined,
      status: "open",
      expiry: NOW + 600,
      endTs: NOW + 600,
    };
    const { rerender } = render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.getByTestId("legacy-trade-disabled")).toBeInTheDocument();
    expect(screen.queryByTestId("mock-trade-desk")).toBeNull();

    // Normal v2 live market renders interactive trade desk
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: NOW - 300,
      status: "open",
      expiry: NOW + 600,
      endTs: NOW + 600,
    };
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByTestId("legacy-trade-disabled")).toBeNull();
    expect(screen.getByTestId("mock-trade-desk")).toBeInTheDocument();
  });

  it("never contradicts 'At the target' with 'NO favored' when raw spot is slightly below threshold but displays identical to 2 decimals", () => {
    // Threshold = 59924.44, raw spot = 59924.438 (both display 59,924.44, raw delta = -0.002 < 0)
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: NOW - 300,
      status: "open",
      expiry: NOW + 600,
      endTs: NOW + 600,
      threshold: 5_992_444_000_000n,
      priceDecimals: 8,
      settleAbove: true,
    };
    const baseQuotes = emptyQuotes();
    currentQuotes = {
      ...baseQuotes,
      btc: {
        ...baseQuotes.btc,
        price: 59924.438,
        publishTime: Math.floor(Date.now() / 1000) - 2,
        receivedAt: Date.now(),
        available: true,
      },
    };

    const { rerender } = render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByText("At the target")).toBeNull();
    expect(screen.getByText(/NO favored/)).toBeInTheDocument();
    expect(screen.getByText(/-0\.002/)).toBeInTheDocument();

    act(() => {
      setLocale("zh");
    });
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByText("正卡在判定价格上")).toBeNull();
    expect(screen.getByText(/NO 占先/)).toBeInTheDocument();
    expect(screen.getByText(/低于 0\.002/)).toBeInTheDocument();
  });

  it("shows legacyNote and hides Redeemable/LP withdraw on settled v1 positions while keeping v2 and derived voided markets intact", () => {
    currentWallet = new PublicKey(Buffer.alloc(32, 9));
    currentPosition = { ...emptyPos, yes: 9_720_000n, lpShares: 1_000_000n };

    // 1. Settled legacy v1 market with winning position
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: undefined,
      status: "resolved",
      winner: "yes",
      finishTs: NOW - 20,
    };
    const { rerender } = render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.getByTestId("legacy-claim-disabled")).toHaveTextContent(
      "Created under the previous program version — the current program cannot settle this market."
    );
    expect(screen.getByTestId("legacy-position-note")).toBeInTheDocument();
    expect(screen.queryByTestId("mock-lp-desk")).toBeNull();
    expect(screen.queryByText(/Redeemable/)).toBeNull();

    // 2. Derived backfilled void (windowBurn, finishTs=0) keeps existing gate without false Redeemable
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: undefined,
      status: "windowBurn",
      winner: null,
      finishTs: 0,
    };
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByTestId("legacy-claim-disabled")).toBeNull();
    expect(screen.queryByTestId("mock-lp-desk")).toBeNull();
    expect(screen.queryByText(/Redeemable/)).toBeNull();

    // 3. Settled v2 market keeps Redeemable and LP withdraw intact
    currentMarket = {
      ...makeExpiredMarket(),
      startTs: NOW - 150,
      status: "resolved",
      winner: "yes",
      finishTs: NOW - 20,
    };
    rerender(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );
    expect(screen.queryByTestId("legacy-claim-disabled")).toBeNull();
    expect(screen.queryByTestId("legacy-position-note")).toBeNull();
    expect(screen.getByTestId("mock-lp-desk")).toBeInTheDocument();
    expect(screen.getAllByText(/Redeemable/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("mock-ruling-evidence")).toBeInTheDocument();
  });

  it("copies the canonical market URL in one click and updates button + toast state", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    toastPush.mockReset();

    render(
      <LocaleProvider>
        <MarketDetailPage />
      </LocaleProvider>
    );

    const copyBtn = screen.getByTestId("copy-market-link");
    expect(copyBtn).toHaveTextContent("Copy link");

    fireEvent.click(copyBtn);

    const expectedUrl = `${window.location.origin}/markets/${MARKET_KEY.toBase58()}`;
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedUrl));
    await waitFor(() => expect(copyBtn).toHaveTextContent("Link copied"));
    expect(toastPush).toHaveBeenCalledWith("info", "Link copied", expectedUrl);
  });
});
