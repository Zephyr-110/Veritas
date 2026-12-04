import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import { FEEDS } from "@/lib/feeds";
import { toUi } from "@/lib/format";
import type { PositionGroupKey, WalletPositionsSummaryDto } from "@/lib/market-dto";
import {
  claimableOf,
  isFinalizedStatus,
  isVoidedStatus,
  pendingValueOf,
  type MarketView,
  type UserPosition,
} from "@/lib/markets";
import { resetBalanceVisibilityForTests } from "@/hooks/use-balance-visibility";
import { LocaleProvider } from "@/i18n/provider";

const NOW = 1_767_225_600;
const USER_KEY = new PublicKey(Buffer.alloc(32, 7));
const PROGRAM_KEY = new PublicKey("CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER");

type PositionRow = { market: MarketView; position: UserPosition };

const positionState = vi.hoisted(() => ({
  rows: [] as PositionRow[],
  awaitingPostTxSync: false,
}));

const fetchRedemptions = vi.hoisted(() => vi.fn());

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@solana/wallet-adapter-react", () => ({
  useConnection: () => ({ connection: { rpcEndpoint: "https://api.devnet.solana.com" } }),
}));

vi.mock("@/hooks/use-program", () => ({
  useProgram: () => ({ programId: PROGRAM_KEY }),
}));

function buildSummary(rows: PositionRow[]): WalletPositionsSummaryDto {
  const finalized = rows.filter(
    ({ market }) => isFinalizedStatus(market.status) && market.startTs != null && market.startTs > 0
  );
  const sumOpenEst = rows.reduce((a, { market, position }) => {
    if (market.status !== "open") return a;
    const scale = 10 ** market.decimals;
    return (
      a +
      (Number(position.yes) / scale) * market.yesPrice +
      (Number(position.no) / scale) * market.noPrice
    );
  }, 0);
  return {
    totalMarkets: rows.length,
    sumYes: rows.reduce(
      (a, r) =>
        a +
        (r.market.status === "open" || (r.market.status === "resolved" && r.market.winner === "yes")
          ? Number(toUi(r.position.yes, r.market.decimals, 2))
          : 0),
      0
    ),
    sumNo: rows.reduce(
      (a, r) =>
        a +
        (r.market.status === "open" || (r.market.status === "resolved" && r.market.winner === "no")
          ? Number(toUi(r.position.no, r.market.decimals, 2))
          : 0),
      0
    ),
    sumPending: rows.reduce(
      (a, r) => a + Number(toUi(pendingValueOf(r.market, r.position), r.market.decimals, 4)),
      0
    ),
    sumOpenEst: Number(sumOpenEst.toFixed(4)),
    claimCount: finalized.filter(({ market, position }) => claimableOf(market, position) > 0n).length,
    claimTotal: finalized.reduce(
      (a, { market, position }) => a + Number(toUi(claimableOf(market, position), market.decimals, 2)),
      0
    ),
    lpUnclaimed: finalized.some(
      ({ position }) => position.lpShares > 0n || position.pendingYes > 0n || position.pendingNo > 0n
    ),
  };
}

function buildGroupedMock(
  rows: PositionRow[],
  pageSize = 10,
  pages: Partial<Record<PositionGroupKey, number>> = {}
) {
  const buckets: Record<PositionGroupKey, PositionRow[]> = {
    open: [],
    claimable: [],
    settled: [],
    lpPending: [],
  };
  for (const row of rows) {
    const { market, position } = row;
    const isLegacyV1 = market.startTs == null || market.startTs <= 0;
    const isBackfilledVoid = isVoidedStatus(market.status) && market.finishTs <= 0;
    const finalized = isFinalizedStatus(market.status);
    const hasBet = position.yes > 0n || position.no > 0n;
    const hasLp = position.lpShares > 0n || position.pendingYes > 0n || position.pendingNo > 0n;
    const claimable =
      isLegacyV1 || isBackfilledVoid || !finalized ? 0n : claimableOf(market, position);
    const canClaim = !isLegacyV1 && !isBackfilledVoid && finalized && claimable > 0n;

    if (!finalized) {
      if (hasBet) buckets.open.push(row);
    } else if (canClaim) {
      buckets.claimable.push(row);
    } else if (hasBet || !hasLp) {
      buckets.settled.push(row);
    }
    if (hasLp) buckets.lpPending.push(row);
  }

  const paginate = (items: PositionRow[], reqPage = 1) => {
    const total = items.length;
    const totalPages = total > 0 ? Math.ceil(total / pageSize) : 0;
    const page = totalPages > 0 ? Math.min(Math.max(1, reqPage), totalPages) : 1;
    const offset = (page - 1) * pageSize;
    const sliced = items.slice(offset, offset + pageSize);
    return {
      rows: sliced,
      total,
      page,
      pageSize,
      totalPages,
      hasMore: offset + sliced.length < total,
    };
  };

  const groups = {
    open: paginate(buckets.open, pages.open ?? 1),
    claimable: paginate(buckets.claimable, pages.claimable ?? 1),
    settled: paginate(buckets.settled, pages.settled ?? 1),
    lpPending: paginate(buckets.lpPending, pages.lpPending ?? 1),
  };

  const seen = new Set<string>();
  const allRows: PositionRow[] = [];
  for (const list of [
    groups.open.rows,
    groups.claimable.rows,
    groups.settled.rows,
    groups.lpPending.rows,
  ]) {
    for (const r of list) {
      const addr = r.market.address.toBase58();
      if (!seen.has(addr)) {
        seen.add(addr);
        allRows.push(r);
      }
    }
  }

  return { groups, allRows };
}

vi.mock("@/hooks/use-markets", () => ({
  useWalletPositionsGrouped: (opts?: {
    pageSize?: number;
    pages?: Partial<Record<PositionGroupKey, number>>;
  }) => {
    const { groups, allRows } = buildGroupedMock(
      positionState.rows,
      opts?.pageSize ?? 10,
      opts?.pages ?? {}
    );
    return {
      groups,
      allRows,
      summary: buildSummary(positionState.rows),
      total: positionState.rows.length,
      syncedAt: NOW,
      loading: false,
      awaitingPostTxSync: positionState.awaitingPostTxSync,
      refreshing: false,
      updatedAt: NOW * 1000,
      isStaleError: false,
      error: null,
      reload: vi.fn(),
    };
  },
  useMarketPhaseTime: () => NOW,
}));

vi.mock("@/lib/history", () => ({
  fetchRedemptions,
}));

vi.mock("@/components/guest-session", () => ({
  useGuestSession: () => ({
    effectivePublicKey: USER_KEY,
    isSandbox: false,
    hasSavedKey: false,
    storageAvailable: true,
    entering: false,
    locked: false,
    lastError: null,
    enterSandbox: vi.fn(),
  }),
}));

vi.mock("@/components/providers", () => ({
  useSettings: () => ({
    settings: {
      rpcUrl: "https://api.devnet.solana.com",
      cluster: "devnet",
      programId: PROGRAM_KEY.toBase58(),
      collateralMint: "CtiAxpKmXtK2bupa59GN6GPYXQiPPYUfSqnY1pgMD7QG",
    },
  }),
}));

const walletBalanceMock = vi.hoisted(() => ({
  data: { usdtAtoms: 25_000_000n, usdtDecimals: 6, solLamports: 1_500_000_000 } as {
    usdtAtoms: bigint;
    usdtDecimals: number;
    solLamports: number;
  } | null,
  loading: false,
  error: null as unknown,
  isSandbox: false,
  refetch: vi.fn(),
}));

vi.mock("@/hooks/use-wallet-balance", () => ({
  useWalletBalance: () => ({
    data: walletBalanceMock.data,
    loading: walletBalanceMock.loading,
    refreshing: false,
    stale: false,
    updatedAt: NOW * 1000,
    error: walletBalanceMock.error,
    isSandbox: walletBalanceMock.isSandbox,
    refetch: walletBalanceMock.refetch,
  }),
}));

const feedsMock = vi.hoisted(() => ({
  ready: true,
  quotes: {
    btc: {
      key: "btc",
      price: 75_000,
      publishTime: Math.floor(Date.now() / 1000),
      receivedAt: Date.now(),
      available: true,
    },
  } as Record<string, { key: string; price: number; publishTime: number; receivedAt: number; available: boolean }>,
}));

vi.mock("@/hooks/use-feeds", () => ({
  useFeeds: () => ({
    quotes: feedsMock.quotes,
    ready: feedsMock.ready,
    error: null,
    lastUpdated: NOW,
    lastReceivedAt: Date.now(),
    retry: vi.fn(),
  }),
}));

const { default: MePage } = await import("@/app/me/page");
const { MobileMePage } = await import("@/components/mobile/mobile-me");

function makeMarket(seed: number, overrides: Partial<MarketView> = {}): MarketView {
  const address = new PublicKey(Buffer.alloc(32, seed));
  const key = new PublicKey(Buffer.alloc(32, seed + 20));
  return {
    address,
    pdas: {
      market: address,
      marketBump: 255,
      snapshot: key,
      yesMint: key,
      noMint: key,
      collateralVault: key,
      yesPool: key,
      noPool: key,
    },
    title: `Market ${seed}`,
    id: Array.from({ length: 16 }, () => seed),
    creator: USER_KEY,
    collateralMint: key,
    yesMint: key,
    noMint: key,
    status: "open",
    winner: null,
    expiry: NOW + 600,
    startTs: NOW - 900,
    endTs: NOW + 600,
    finishTs: 0,
    bump: 255,
    yesPool: 0n,
    noPool: 0n,
    vault: 0n,
    decimals: 6,
    tokenProgram: PublicKey.default,
    yesPrice: 0.5,
    noPrice: 0.5,
    reserveYes: 100_000_000n,
    reserveNo: 100_000_000n,
    totalLpShares: 100_000_000n,
    ocr2State: new PublicKey(FEEDS[0].state),
    feedKey: "btc",
    feedSymbol: "BTC/USD",
    priceDecimals: 8,
    threshold: 73_479n * 10n ** 8n,
    settleAbove: true,
    settledPrice: 0n,
    settledPublishTime: 0,
    feeBps: 30,
    lastAccrualTs: 0,
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
    ...overrides,
  };
}

function makePosition(overrides: Partial<UserPosition> = {}): UserPosition {
  return {
    collateral: 0n,
    yes: 0n,
    no: 0n,
    lpShares: 0n,
    pendingYes: 0n,
    pendingNo: 0n,
    ...overrides,
  };
}

function renderMePage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <LocaleProvider>
        <MePage />
      </LocaleProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  positionState.rows = [];
  positionState.awaitingPostTxSync = false;
  fetchRedemptions.mockReset().mockResolvedValue([]);
  window.localStorage.clear();
  resetBalanceVisibilityForTests();
  walletBalanceMock.data = { usdtAtoms: 25_000_000n, usdtDecimals: 6, solLamports: 1_500_000_000 };
  walletBalanceMock.loading = false;
  walletBalanceMock.error = null;
  walletBalanceMock.isSandbox = false;
  walletBalanceMock.refetch.mockReset();
});

afterEach(() => cleanup());

describe("MePage Claim 跳转分流", () => {
  it("按领取类型分别指向 #settle-claim、#lp-withdraw，非 Claim 行不拼锚点", async () => {
    const winnerMarket = makeMarket(1, {
      title: "Winner Claim Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const voidMarket = makeMarket(2, {
      title: "Void Refund Market",
      status: "staleBurn",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const lpOnlyMarket = makeMarket(3, {
      title: "LP Withdraw Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const liveMarket = makeMarket(4, {
      title: "Live Trading Market",
      status: "open",
      expiry: NOW + 600,
      endTs: NOW + 600,
    });
    const loserViewMarket = makeMarket(5, {
      title: "Loser View Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });

    positionState.rows = [
      {
        market: winnerMarket,
        position: makePosition({ yes: 4_000_000n, lpShares: 0n }),
      },
      {
        market: voidMarket,
        position: makePosition({ yes: 4_000_000n, lpShares: 0n }),
      },
      {
        market: lpOnlyMarket,
        position: makePosition({ no: 2_000_000n, lpShares: 5_000_000n }),
      },
      {
        market: liveMarket,
        position: makePosition({ yes: 1_000_000n, lpShares: 2_000_000n }),
      },
      {
        market: loserViewMarket,
        position: makePosition({ no: 2_000_000n, lpShares: 0n }),
      },
    ];

    renderMePage();

    const claimableGroup = await screen.findByTestId("me-group-claimable");
    const openGroup = screen.getByTestId("me-group-open");
    const settledGroup = screen.getByTestId("me-group-settled");
    const lpGroup = screen.getByTestId("me-group-lpPending");

    const winnerLink = within(claimableGroup).getByText("Winner Claim Market").closest("a");
    const voidLink = within(claimableGroup).getByText("Void Refund Market").closest("a");
    const lpLink = within(lpGroup).getByText("LP Withdraw Market").closest("a");
    const lpBetLink = within(settledGroup).getByText("LP Withdraw Market").closest("a");
    const liveLink = within(openGroup).getByText("Live Trading Market").closest("a");
    const liveLpLink = within(lpGroup).getByText("Live Trading Market").closest("a");
    const loserLink = within(settledGroup).getByText("Loser View Market").closest("a");

    await waitFor(() => expect(winnerLink).not.toBeNull());
    expect(winnerLink).toHaveAttribute(
      "href",
      `/markets/${winnerMarket.address.toBase58()}#settle-claim`
    );
    expect(voidLink).toHaveAttribute(
      "href",
      `/markets/${voidMarket.address.toBase58()}#settle-claim`
    );
    expect(lpLink).toHaveAttribute(
      "href",
      `/markets/${lpOnlyMarket.address.toBase58()}#lp-withdraw`
    );
    expect(lpBetLink).toHaveAttribute(
      "href",
      `/markets/${lpOnlyMarket.address.toBase58()}`
    );
    expect(liveLink).toHaveAttribute(
      "href",
      `/markets/${liveMarket.address.toBase58()}`
    );
    expect(liveLpLink).toHaveAttribute(
      "href",
      `/markets/${liveMarket.address.toBase58()}`
    );
    expect(loserLink).toHaveAttribute(
      "href",
      `/markets/${loserViewMarket.address.toBase58()}`
    );
    // LP group renders only LP columns (no YES / NO bet columns)
    const lpGroupHeader = screen.getByTestId("me-group-header-lpPending");
    expect(within(lpGroupHeader).getByText("LP shares")).toBeInTheDocument();
    expect(within(lpGroupHeader).getByText("Maker pending")).toBeInTheDocument();
    expect(within(lpGroup).queryByText("YES")).toBeNull();
    expect(within(lpGroup).queryByText("NO")).toBeNull();

    expect(screen.getByText(/in 2 finalized markets — about 6\.00 USDT/)).toBeInTheDocument();
    expect(within(claimableGroup).getByText("Redeemable 4.00 USDT")).toBeInTheDocument();
    expect(within(claimableGroup).getByText("Redeemable 2.00 USDT")).toBeInTheDocument();
    expect(screen.getByText("Claimable (USDT)")).toBeInTheDocument();
    expect(screen.getAllByText("0.0000").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Pending total")).toBeNull();
  });

  it("未领取横幅在 count=1 时显示单数文案", async () => {
    const winnerMarket = makeMarket(9, {
      title: "Single Unclaimed Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    positionState.rows = [
      {
        market: winnerMarket,
        position: makePosition({ yes: 3_000_000n, lpShares: 0n }),
      },
    ];

    renderMePage();

    await screen.findByText("Single Unclaimed Market");
    expect(screen.getByText(/in 1 finalized market —/)).toBeInTheDocument();
    expect(screen.queryByText(/in 1 finalized markets/)).toBeNull();
  });

  it("兑付记录拉取失败时显示错误态与重试按钮，不伪装成无记录", async () => {
    fetchRedemptions.mockRejectedValue(new Error("429 Too Many Requests"));
    positionState.rows = [
      {
        market: makeMarket(10, { title: "Active Market" }),
        position: makePosition({ yes: 2_000_000n }),
      },
    ];

    renderMePage();

    expect(await screen.findByText("Could not load redemption history from RPC.")).toBeInTheDocument();
    expect(
      screen.getByText("Public RPC may be rate-limited or temporarily unavailable. Please retry in a moment.")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("No redemption signatures in the recent history window.")).toBeNull();
  });

  it("表头合计与持仓行共用列线，展示已输价值0、赢方兑付、进行中领先/胜可得/估值与 LP 占池比例", async () => {
    const lostMarket = makeMarket(11, {
      title: "Lost Side Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const liveMarket = makeMarket(12, {
      title: "Live Lead Market",
      status: "open",
      yesPrice: 0.6,
      noPrice: 0.4,
      totalLpShares: 100_000_000n,
      expiry: NOW + 600,
      endTs: NOW + 600,
    });
    positionState.rows = [
      {
        market: lostMarket,
        position: makePosition({ no: 19_320_000n }),
      },
      {
        market: liveMarket,
        position: makePosition({ yes: 10_000_000n, lpShares: 5_000_000n }),
      },
    ];

    renderMePage();

    await screen.findByText("Lost Side Market");
    const settledHeader = screen.getByTestId("me-group-header-settled");
    const openHeader = screen.getByTestId("me-group-header-open");
    const lpHeader = screen.getByTestId("me-group-header-lpPending");
    const lostRow = within(screen.getByTestId("me-group-settled"))
      .getByText("Lost Side Market")
      .closest("a")!;
    expect(settledHeader.className).toContain("lg:grid-cols-");
    expect(openHeader.className).toContain("lg:grid-cols-");
    expect(lpHeader.className).toContain("lg:grid-cols-");
    expect(lostRow.className).toContain("lg:grid-cols-");

    // Resolved losing share is explicitly marked Lost · Value 0
    expect(screen.getAllByText("Lost · Value 0").length).toBeGreaterThanOrEqual(1);
    // Live position shows leading side, win payout, estimate, and LP pool share %
    expect(screen.getByText("YES ahead")).toBeInTheDocument();
    expect(screen.getByText("Win payout 10.00 USDT")).toBeInTheDocument();
    expect(screen.getByText("Est. ~6.00 USDT")).toBeInTheDocument();
    expect(screen.getByText("5.00% of pool")).toBeInTheDocument();
  });

  it("顶部账户总览显示真实 USDT/SOL 与估值合计，并支持余额隐藏开关", async () => {
    const liveMarket = makeMarket(13, {
      title: "Overview Market",
      status: "open",
      yesPrice: 0.5,
      noPrice: 0.5,
      expiry: NOW + 600,
      endTs: NOW + 600,
    });
    positionState.rows = [
      {
        market: liveMarket,
        position: makePosition({ yes: 10_000_000n }),
      },
    ];

    renderMePage();
    await screen.findByText("Overview Market");

    const overview = screen.getByTestId("me-account-overview");
    expect(overview.textContent).toContain("25.00");
    expect(overview.textContent).toContain("~5.00");
    expect(overview.textContent).toContain("~30.00");
    expect(screen.getByTestId("me-overview-sol-row").textContent).toContain("1.5000 SOL");

    await userEvent.click(screen.getByRole("button", { name: "Hide balances" }));
    expect(overview.textContent).toContain("••••");
    expect(screen.getByTestId("me-overview-sol-row").textContent).toContain("•••• SOL");
  });

  it("开盘市场 LP pending 按当前价格估值并计入顶部 LP pending 与 Total (USDT)", async () => {
    const balancedOpen = makeMarket(14, {
      title: "Balanced Open LP Market",
      status: "open",
      yesPrice: 0.5,
      noPrice: 0.5,
      expiry: NOW + 600,
      endTs: NOW + 600,
    });
    const skewedOpen = makeMarket(15, {
      title: "Skewed Open LP Market",
      status: "open",
      yesPrice: 0.8,
      noPrice: 0.2,
      expiry: NOW + 900,
      endTs: NOW + 900,
    });
    positionState.rows = [
      {
        market: balancedOpen,
        // 10 YES + 10 NO at P=0.5 -> valued at 10.0000 USDT (half of raw 20)
        position: makePosition({ lpShares: 10_000_000n, pendingYes: 10_000_000n, pendingNo: 10_000_000n }),
      },
      {
        market: skewedOpen,
        // 10 YES + 0 NO at P=0.8 -> valued at 8.0000 USDT
        position: makePosition({ lpShares: 5_000_000n, pendingYes: 10_000_000n, pendingNo: 0n }),
      },
    ];

    renderMePage();
    await screen.findByText("Balanced Open LP Market");

    const overview = screen.getByTestId("me-account-overview");
    // Available 25.00 + LP pending (10 + 8 = 18.0000) -> Total 43.00
    expect(overview.textContent).toContain("18.0000");
    expect(overview.textContent).toContain("43.00");
    expect(overview.textContent).not.toContain("28.0000");
    expect(screen.getByText("10.0000")).toBeInTheDocument();
    expect(screen.getByText("8.0000")).toBeInTheDocument();
  });

  it("旧版 v1 已结算持仓显示旧版说明（legacyNote），不显示可兑付、不显示已输价值0、不给领取入口", async () => {
    const v1Settled = makeMarket(16, {
      title: "Legacy V1 ETH Market",
      status: "resolved",
      winner: "yes",
      startTs: undefined,
      expiry: NOW - 1_200,
      endTs: NOW - 1_200,
      finishTs: NOW - 1_195,
    });
    const v2Settled = makeMarket(17, {
      title: "V2 Settled Market",
      status: "resolved",
      winner: "yes",
      startTs: NOW - 1_800,
      expiry: NOW - 900,
      endTs: NOW - 900,
      finishTs: NOW - 895,
    });
    positionState.rows = [
      {
        market: v1Settled,
        position: makePosition({ yes: 9_720_000n, no: 0n }),
      },
      {
        market: v2Settled,
        position: makePosition({ yes: 4_000_000n, no: 0n }),
      },
    ];

    renderMePage();
    await screen.findByText("Legacy V1 ETH Market");

    const settledGroup = screen.getByTestId("me-group-settled");
    const claimableGroup = screen.getByTestId("me-group-claimable");

    const v1Link = within(settledGroup).getByText("Legacy V1 ETH Market").closest("a")!;
    expect(within(claimableGroup).queryByText("Legacy V1 ETH Market")).toBeNull();
    const v2Link = within(claimableGroup).getByText("V2 Settled Market").closest("a")!;

    // v1 settled row: View link (no #settle-claim), shows legacyNote, no Redeemable, no Lost · Value 0
    expect(v1Link).toHaveAttribute("href", `/markets/${v1Settled.address.toBase58()}`);
    expect(v1Link.textContent).toContain(
      "Created under the previous program version — the current program cannot settle this market."
    );
    expect(v1Link.textContent).not.toContain("Redeemable");
    expect(v1Link.textContent).not.toContain("Lost · Value 0");
    expect(v1Link.textContent).not.toContain("Claim");

    // v2 settled row: unchanged Claim link + Redeemable 4.00 USDT
    expect(v2Link).toHaveAttribute("href", `/markets/${v2Settled.address.toBase58()}#settle-claim`);
    expect(v2Link.textContent).toContain("Redeemable 4.00 USDT");

    // Unclaimed banner counts only the 1 v2 market (4.00 USDT), not v1 (9.72 USDT)
    expect(screen.getByText(/in 1 finalized market — about 4\.00 USDT/)).toBeInTheDocument();
  });

  it("持仓正常返回但链上余额读取失败时，账户总览展示明确失败提示与重试按钮", async () => {
    walletBalanceMock.data = null;
    walletBalanceMock.loading = false;
    walletBalanceMock.error = new Error("RPC timeout");
    positionState.rows = [
      {
        market: makeMarket(18, { title: "Indexed Position Market" }),
        position: makePosition({ yes: 5_000_000n }),
      },
    ];

    renderMePage();
    await screen.findByText("Indexed Position Market");

    const errBanner = screen.getByTestId("me-balance-error");
    expect(errBanner).toHaveTextContent("Could not load wallet balance from RPC.");
    await userEvent.click(errBanner.querySelector("button")!);
    expect(walletBalanceMock.refetch).toHaveBeenCalledTimes(1);
  });

  it("空组完全隐藏（标题也不出），全空时保持无持仓空态", async () => {
    // 1. Only Open has 1 item -> Claimable / Settled / Liquidity groups are all hidden
    positionState.rows = [
      {
        market: makeMarket(20, { title: "Only Open Market" }),
        position: makePosition({ yes: 3_000_000n }),
      },
    ];
    const first = renderMePage();
    await screen.findByText("Only Open Market");

    expect(screen.getByTestId("me-group-open")).toBeInTheDocument();
    expect(screen.queryByTestId("me-group-claimable")).toBeNull();
    expect(screen.queryByTestId("me-group-settled")).toBeNull();
    expect(screen.queryByTestId("me-group-lpPending")).toBeNull();
    expect(screen.queryByTestId("me-group-lpHistory")).toBeNull();
    expect(screen.queryByRole("heading", { name: /Claimable/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Settled/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Liquidity/ })).toBeNull();
    first.unmount();

    // 2. All groups empty -> renders me.emptyPositions and zero group sections
    positionState.rows = [];
    renderMePage();
    expect(await screen.findByText("No inventory.")).toBeInTheDocument();
    expect(screen.queryByTestId("me-group-open")).toBeNull();
    expect(screen.queryByTestId("me-group-claimable")).toBeNull();
    expect(screen.queryByTestId("me-group-settled")).toBeNull();
    expect(screen.queryByTestId("me-group-lpPending")).toBeNull();
    expect(screen.queryByTestId("me-group-lpHistory")).toBeNull();
  });

  it("每组独立分页（每页 10 条），翻页只影响本组", async () => {
    const settledRows: PositionRow[] = Array.from({ length: 12 }, (_, i) => ({
      market: makeMarket(30 + i, {
        title: `Settled Market #${i + 1}`,
        status: "resolved",
        winner: "yes",
        expiry: NOW - (i + 1) * 60,
        endTs: NOW - (i + 1) * 60,
        finishTs: NOW - (i + 1) * 60 + 5,
      }),
      position: makePosition({ no: 1_000_000n }),
    }));
    const openRows: PositionRow[] = Array.from({ length: 11 }, (_, i) => ({
      market: makeMarket(60 + i, {
        title: `Open Market #${i + 1}`,
        status: "open",
        expiry: NOW + (i + 1) * 60,
        endTs: NOW + (i + 1) * 60,
      }),
      position: makePosition({ yes: 2_000_000n }),
    }));
    positionState.rows = [...openRows, ...settledRows];

    renderMePage();

    const settledGroup = await screen.findByTestId("me-group-settled");
    const openGroup = screen.getByTestId("me-group-open");

    // Page 1 shows 10 rows per group and Page 1 / 2 indicator
    expect(within(settledGroup).getByText("Settled Market #1")).toBeInTheDocument();
    expect(within(settledGroup).getByText("Settled Market #10")).toBeInTheDocument();
    expect(within(settledGroup).queryByText("Settled Market #11")).toBeNull();
    expect(within(settledGroup).getByText("Page 1 / 2")).toBeInTheDocument();

    expect(within(openGroup).getByText("Open Market #1")).toBeInTheDocument();
    expect(within(openGroup).queryByText("Open Market #11")).toBeNull();
    expect(within(openGroup).getByText("Page 1 / 2")).toBeInTheDocument();

    // Flip only settled to page 2 -> open stays on page 1
    const settledPager = screen.getByTestId("me-pagination-settled");
    await userEvent.click(within(settledPager).getByRole("button", { name: "Next" }));

    expect(within(settledGroup).getByText("Page 2 / 2")).toBeInTheDocument();
    expect(within(settledGroup).getByText("Settled Market #11")).toBeInTheDocument();
    expect(within(settledGroup).getByText("Settled Market #12")).toBeInTheDocument();
    expect(within(settledGroup).queryByText("Settled Market #1")).toBeNull();

    // Open group unaffected
    expect(within(openGroup).getByText("Page 1 / 2")).toBeInTheDocument();
    expect(within(openGroup).getByText("Open Market #1")).toBeInTheDocument();
    expect(within(openGroup).queryByText("Open Market #11")).toBeNull();

    // Flip settled back to page 1
    await userEvent.click(within(settledPager).getByRole("button", { name: "Previous" }));
    expect(within(settledGroup).getByText("Page 1 / 2")).toBeInTheDocument();
    expect(within(settledGroup).getByText("Settled Market #1")).toBeInTheDocument();
  });

  it("流动性 · 已提取组显示总数并支持每页 10 条分页", async () => {
    positionState.rows = [
      {
        market: makeMarket(90, { title: "Live Ref Market" }),
        position: makePosition({ yes: 1_000_000n }),
      },
    ];
    fetchRedemptions.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({
        id: `sig-${i + 1}`,
        signature: `sig-${i + 1}`,
        market: new PublicKey(Buffer.alloc(32, 100 + i)),
        mint: new PublicKey("CtiAxpKmXtK2bupa59GN6GPYXQiPPYUfSqnY1pgMD7QG"),
        title: `History Market #${i + 1}`,
        side: "YES",
        payout: { atoms: 2_000_000n, decimals: 6 },
        when: NOW - i * 60,
      }))
    );

    renderMePage();
    const historyGroup = await screen.findByTestId("me-group-lpHistory");
    expect(within(historyGroup).getByText("Liquidity · History")).toBeInTheDocument();
    expect(within(historyGroup).getByText("12")).toBeInTheDocument();
    expect(within(historyGroup).getByText("History Market #1")).toBeInTheDocument();
    expect(within(historyGroup).queryByText("History Market #11")).toBeNull();

    const historyPager = screen.getByTestId("me-pagination-lpHistory");
    await userEvent.click(within(historyPager).getByRole("button", { name: "Next" }));
    expect(within(historyGroup).getByText("Page 2 / 2")).toBeInTheDocument();
    expect(within(historyGroup).getByText("History Market #11")).toBeInTheDocument();
    expect(within(historyGroup).getByText("History Market #12")).toBeInTheDocument();
    expect(within(historyGroup).queryByText("History Market #1")).toBeNull();
  });

  it("问题二：交易后同步完成前（awaitingPostTxSync=true）显示骨架屏，绝不闪现旧缓存中的 2 条待领取", async () => {
    const staleClaimA = makeMarket(91, {
      title: "Already Claimed 99 Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const realClaimB = makeMarket(92, {
      title: "Remaining Claimable Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 500,
      endTs: NOW - 500,
      finishTs: NOW - 250,
    });
    positionState.rows = [
      { market: staleClaimA, position: makePosition({ yes: 99_000_000n }) },
      { market: realClaimB, position: makePosition({ yes: 5_000_000n }) },
    ];
    positionState.awaitingPostTxSync = true;

    const { rerender } = renderMePage();
    // Stale 2 claimables must NOT flash on screen while post-tx sync is running
    expect(screen.queryByTestId("me-group-claimable")).toBeNull();
    expect(screen.queryByText("Already Claimed 99 Market")).toBeNull();

    // Sync completes with only the true 1 remaining claimable
    positionState.rows = [
      { market: realClaimB, position: makePosition({ yes: 5_000_000n }) },
    ];
    positionState.awaitingPostTxSync = false;
    const nextClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={nextClient}>
        <LocaleProvider>
          <MePage />
        </LocaleProvider>
      </QueryClientProvider>
    );

    const claimableGroup = await screen.findByTestId("me-group-claimable");
    expect(within(claimableGroup).getByText("Remaining Claimable Market")).toBeInTheDocument();
    expect(within(claimableGroup).queryByText("Already Claimed 99 Market")).toBeNull();
    expect(within(claimableGroup).getByText("1")).toBeInTheDocument();
  });

  it("移动端 /me 已结算页签不将已兑付赢家或旧版 v1 赢家误标为已输，仅真实败方显示 Lost · Value 0", async () => {
    const redeemedWinner = makeMarket(93, {
      title: "Redeemed Winner Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const actualLoser = makeMarket(94, {
      title: "Actual Loser Market",
      status: "resolved",
      winner: "yes",
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    const v1Winner = makeMarket(95, {
      title: "Legacy V1 Winner Market",
      status: "resolved",
      winner: "yes",
      startTs: undefined,
      expiry: NOW - 600,
      endTs: NOW - 600,
      finishTs: NOW - 300,
    });
    positionState.rows = [
      { market: redeemedWinner, position: makePosition({ yes: 0n, no: 0n }) },
      { market: actualLoser, position: makePosition({ yes: 0n, no: 5_000_000n }) },
      { market: v1Winner, position: makePosition({ yes: 9_720_000n, no: 0n }) },
    ];

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <LocaleProvider>
          <MobileMePage />
        </LocaleProvider>
      </QueryClientProvider>
    );

    const settledTab = await screen.findByRole("tab", { name: /Settled/i });
    await userEvent.click(settledTab);

    const redeemedCard = (await screen.findByText("Redeemed Winner Market")).closest("a")!;
    const loserCard = screen.getByText("Actual Loser Market").closest("a")!;
    const v1Card = screen.getByText("Legacy V1 Winner Market").closest("a")!;

    expect(redeemedCard.textContent).not.toContain("Lost · Value 0");
    expect(redeemedCard.textContent).toContain("—");
    expect(v1Card.textContent).not.toContain("Lost · Value 0");
    expect(v1Card.textContent).toContain("—");
    expect(loserCard.textContent).toContain("Lost · Value 0");
  });
});
