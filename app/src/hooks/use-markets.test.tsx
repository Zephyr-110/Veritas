import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { afterEach, describe, it, expect, vi } from "vitest";
import { DEFAULT_PROGRAM_ID } from "@/lib/constants";
import { FEEDS } from "@/lib/feeds";
import type { SerializedMarket, WalletPositionItemDto } from "@/lib/market-dto";
import type { MarketView } from "@/lib/markets";
import {
  markTxRefresh,
  resetTxRefreshStateForTests,
  useMarketsInfinite,
  useMarketsPage,
  useVisibleVaults,
  useWalletPositionsGrouped,
  useWalletPositionsPage,
} from "./use-markets";

const connection = vi.hoisted(() => ({ rpcEndpoint: "test", getMultipleAccountsInfo: vi.fn() }));
vi.mock("@solana/wallet-adapter-react", () => ({ useConnection: () => ({ connection }) }));
vi.mock("@/lib/tokens", async (original) => ({
  ...await original<typeof import("@/lib/tokens")>(),
  unpackAmount: (_key: PublicKey, info: { amount: bigint }) => info.amount,
}));
vi.mock("@/components/providers", () => ({
  useSettings: () => ({
    settings: {
      rpcUrl: "https://api.devnet.solana.com",
      cluster: "devnet",
      programId: DEFAULT_PROGRAM_ID,
      collateralMint: "CtiAxpKmXtK2bupa59GN6GPYXQiPPYUfSqnY1pgMD7QG",
    },
  }),
}));
vi.mock("./use-program", () => ({
  useProgram: () => ({ programId: new PublicKey(DEFAULT_PROGRAM_ID) }),
}));

function makeDto(i: number): SerializedMarket {
  const addr = new PublicKey(new Uint8Array(32).fill(i + 1)).toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  return {
    address: addr,
    programId: DEFAULT_PROGRAM_ID,
    idHex: i.toString(16).padStart(32, "0"),
    bump: 254,
    creator: addr,
    title: "BTC/USD at or above opening price in 15 min?",
    feedKey: "btc",
    feedSymbol: "BTC/USD",
    ocr2State: FEEDS[0].state,
    collateralMint: mint,
    tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    decimals: 6,
    yesMint: mint,
    noMint: mint,
    openedAt: 1_799_999_100,
    expiry: 1_800_000_000 - i * 60,
    endTs: 1_800_000_000 - i * 60,
    finishTs: 0,
    durationSec: 900,
    durationBucket: "15m",
    status: "resolved",
    winner: "yes",
    threshold: "9500000000000",
    priceDecimals: 8,
    settleAbove: true,
    settledPrice: "9600000000000",
    settledPublishTime: 1_800_000_000,
    feeBps: 30,
    lZero: "0",
    lastAccrualTs: 0,
    cumYesPerShare: "0",
    cumNoPerShare: "0",
    reserveYes: "100000000",
    reserveNo: "100000000",
    totalLpShares: "100000000",
    yesPool: "0",
    noPool: "0",
    vault: "50000000",
    yesPrice: 0.5,
    noPrice: 0.5,
    updatedAt: 1_800_000_000,
  };
}

afterEach(() => {
  resetTxRefreshStateForTests();
  vi.unstubAllGlobals();
});

describe("use-markets hooks", () => {
  it("keeps the first page of vault balances visible while loading more history", async () => {
    const markets = Array.from({ length: 31 }, (_, i) => {
      const key = new PublicKey(new Uint8Array(32).fill(i + 1));
      return { address: key, status: "resolved", pdas: { collateralVault: key } } as MarketView;
    });
    connection.getMultipleAccountsInfo.mockImplementation(async (keys: PublicKey[]) =>
      keys.map((key) => ({ amount: BigInt(key.toBytes()[0]) }))
    );
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000 } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, rerender, unmount } = renderHook(
      ({ limit }) => useVisibleVaults(markets.slice(0, limit)),
      { wrapper, initialProps: { limit: 30 } }
    );
    await waitFor(() => expect(result.current(markets[29])).toBe(30n));
    rerender({ limit: 60 });
    expect(result.current(markets[0])).toBe(1n);
    await waitFor(() => expect(result.current(markets[30])).toBe(31n));
    expect(connection.getMultipleAccountsInfo.mock.calls.map(([keys]) => keys.length)).toEqual([30, 1]);
    unmount();
    client.clear();
  });

  it("useMarketsPage and useMarketsInfinite fetch paginated SQLite endpoints", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const page = Number(parsed.searchParams.get("page") || "1");
      const pageSize = Number(parsed.searchParams.get("pageSize") || "30");
      return {
        ok: true,
        json: async () => ({
          items: page === 1 ? [makeDto(0), makeDto(1)] : [makeDto(2)],
          total: 3,
          page,
          pageSize,
          hasMore: page === 1,
          indexedAt: 1_800_000_000,
          source: "sqlite",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const beforeFetch = Date.now();
    const { result: pageHook } = renderHook(
      () => useMarketsPage({ section: "live", duration: "15m", page: 1, pageSize: 2 }),
      { wrapper }
    );
    await waitFor(() => expect(pageHook.current.markets).toHaveLength(2));
    expect(pageHook.current.total).toBe(3);
    expect(pageHook.current.hasMore).toBe(true);
    // Freshness reflects the actual fetch completion timestamp, not static server indexedAt
    expect(pageHook.current.updatedAt).toBeGreaterThanOrEqual(beforeFetch);

    const firstUpdatedAt = pageHook.current.updatedAt!;
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => {
      await pageHook.current.reload();
    });
    await waitFor(() => expect(pageHook.current.updatedAt).toBeGreaterThan(firstUpdatedAt));

    // Failed refetch must NOT advance updatedAt
    const afterSuccessAt = pageHook.current.updatedAt!;
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => {
      await pageHook.current.reload();
    });
    await waitFor(() => expect(pageHook.current.isStaleError).toBe(true));
    expect(pageHook.current.updatedAt).toBe(afterSuccessAt);

    const { result: infHook } = renderHook(
      () => useMarketsInfinite({ section: "ended", duration: "all", pageSize: 2 }),
      { wrapper }
    );
    await waitFor(() => expect(infHook.current.markets).toHaveLength(2));
    expect(infHook.current.updatedAt).toBeGreaterThanOrEqual(beforeFetch);
    await act(async () => {
      await infHook.current.loadMore();
    });
    await waitFor(() => expect(infHook.current.markets).toHaveLength(3));
    expect(infHook.current.hasMore).toBe(false);
    client.clear();
  });

  it("useWalletPositionsPage loads paginated wallet positions and supports force refresh", async () => {
    const posItem: WalletPositionItemDto = {
      market: makeDto(0),
      yes: "3000000",
      no: "0",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "3000000",
      canClaim: true,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [posItem],
        summary: {
          totalMarkets: 1,
          sumYes: 3,
          sumNo: 0,
          sumPending: 0,
          claimCount: 1,
          claimTotal: 3,
          lpUnclaimed: false,
        },
        total: 1,
        page: 1,
        pageSize: 30,
        hasMore: false,
        syncedAt: 1_800_000_000,
        source: "sqlite",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const wallet = Keypair.generate().publicKey.toBase58();

    const { result } = renderHook(
      () =>
        useWalletPositionsPage({
          wallet,
          programId: DEFAULT_PROGRAM_ID,
          rpcUrl: "https://api.devnet.solana.com",
          pageSize: 30,
        }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.summary.claimCount).toBe(1);

    await act(async () => {
      await result.current.reload(true);
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("refresh=1"))).toBe(true);

    fetchMock.mockClear();
    await act(async () => {
      markTxRefresh();
      await client.invalidateQueries({ queryKey: ["positions"], refetchType: "all" });
    });
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("refresh=1"))).toBe(true)
    );
    client.clear();
  });

  it("useWalletPositionsGrouped queries grouped=1 with independent per-group page params", async () => {
    const openItem: WalletPositionItemDto = {
      market: { ...makeDto(0), status: "open", winner: null },
      yes: "2000000",
      no: "0",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "0",
      canClaim: false,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const settledItemP1: WalletPositionItemDto = {
      market: makeDto(1),
      yes: "0",
      no: "1000000",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "0",
      canClaim: false,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const settledItemP2: WalletPositionItemDto = {
      market: makeDto(2),
      yes: "0",
      no: "3000000",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "0",
      canClaim: false,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const settledPage = Number(parsed.searchParams.get("settledPage") || "1");
      return {
        ok: true,
        json: async () => ({
          groups: {
            open: { items: [openItem], total: 1, page: 1, pageSize: 10, totalPages: 1, hasMore: false },
            claimable: { items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, hasMore: false },
            settled: {
              items: settledPage === 2 ? [settledItemP2] : [settledItemP1],
              total: 11,
              page: settledPage,
              pageSize: 10,
              totalPages: 2,
              hasMore: settledPage < 2,
            },
            lpPending: { items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, hasMore: false },
          },
          summary: {
            totalMarkets: 12,
            sumYes: 2,
            sumNo: 0,
            sumPending: 0,
            sumOpenEst: 1,
            claimCount: 0,
            claimTotal: 0,
            lpUnclaimed: false,
          },
          total: 12,
          syncedAt: 1_800_000_000,
          source: "sqlite",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const wallet = Keypair.generate().publicKey.toBase58();

    const { result, rerender } = renderHook(
      ({ settledPage }) =>
        useWalletPositionsGrouped({
          wallet,
          programId: DEFAULT_PROGRAM_ID,
          pageSize: 10,
          pages: { open: 1, claimable: 1, settled: settledPage, lpPending: 1 },
        }),
      { wrapper, initialProps: { settledPage: 1 } }
    );

    await waitFor(() => expect(result.current.groups.open.total).toBe(1));
    expect(result.current.groups.settled.total).toBe(11);
    expect(result.current.groups.settled.rows[0].position.no).toBe(1_000_000n);
    expect(String(fetchMock.mock.calls[0][0])).toContain("grouped=1");
    expect(String(fetchMock.mock.calls[0][0])).toContain("settledPage=1");

    rerender({ settledPage: 2 });
    await waitFor(() => expect(result.current.groups.settled.page).toBe(2));
    expect(result.current.groups.settled.rows[0].position.no).toBe(3_000_000n);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("settledPage=2"))).toBe(true);

    await act(async () => {
      await result.current.reload(true);
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("refresh=1"))).toBe(true);
    client.clear();
  });

  it("问题二：详情页交易在 /me 未挂载时触发 markTxRefresh 后，新挂载 useWalletPositionsGrouped 首次即带 refresh=1 且同步完成前 awaitingPostTxSync=true 不闪现旧 2 条待领取", async () => {
    const claimA: WalletPositionItemDto = {
      market: makeDto(10),
      yes: "99000000",
      no: "0",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "99000000",
      canClaim: true,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const claimB: WalletPositionItemDto = {
      market: makeDto(11),
      yes: "5000000",
      no: "0",
      lpShares: "0",
      pendingYes: "0",
      pendingNo: "0",
      claimableAmount: "5000000",
      canClaim: true,
      collateral: "25000000",
      updatedAt: 1_800_000_000,
    };
    const makeGroupedPayload = (claimables: WalletPositionItemDto[]) => ({
      groups: {
        open: { items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, hasMore: false },
        claimable: {
          items: claimables,
          total: claimables.length,
          page: 1,
          pageSize: 10,
          totalPages: claimables.length > 0 ? 1 : 0,
          hasMore: false,
        },
        settled: { items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, hasMore: false },
        lpPending: { items: [], total: 0, page: 1, pageSize: 10, totalPages: 0, hasMore: false },
      },
      summary: {
        totalMarkets: claimables.length,
        sumYes: 0,
        sumNo: 0,
        sumPending: 0,
        sumOpenEst: 0,
        claimCount: claimables.length,
        claimTotal: claimables.length === 2 ? 104 : 5,
        lpUnclaimed: false,
      },
      total: claimables.length,
      syncedAt: 1_800_000_000,
      source: "sqlite",
    });

    let resolvePostTx!: (res: { ok: boolean; json: () => Promise<unknown> }) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makeGroupedPayload([claimA, claimB]),
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePostTx = resolve;
          })
      )
      .mockResolvedValue({
        ok: true,
        json: async () => makeGroupedPayload([claimB]),
      });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const wallet = Keypair.generate().publicKey.toBase58();

    // 1. Earlier /me visit caches 2 claimables, then user navigates away (unmount)
    const firstVisit = renderHook(
      () => useWalletPositionsGrouped({ wallet, programId: DEFAULT_PROGRAM_ID }),
      { wrapper }
    );
    await waitFor(() => expect(firstVisit.result.current.groups.claimable.total).toBe(2));
    expect(firstVisit.result.current.awaitingPostTxSync).toBe(false);
    firstVisit.unmount();

    // 2. While /me is unmounted, user claims 99 USDT + bets on /markets/[address] -> markTxRefresh(true)
    markTxRefresh(true);

    // 3. User navigates back to /me -> first fetch MUST include refresh=1, and awaitingPostTxSync=true hides stale 2-item cache
    const secondVisit = renderHook(
      () => useWalletPositionsGrouped({ wallet, programId: DEFAULT_PROGRAM_ID }),
      { wrapper }
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(String(fetchMock.mock.calls[1][0])).toContain("refresh=1");
    expect(secondVisit.result.current.awaitingPostTxSync).toBe(true);

    // 4. Post-tx refresh=1 resolves with true 1 claimable -> awaitingPostTxSync flips false, total is 1
    await act(async () => {
      resolvePostTx({
        ok: true,
        json: async () => makeGroupedPayload([claimB]),
      });
    });
    await waitFor(() => expect(secondVisit.result.current.awaitingPostTxSync).toBe(false));
    expect(secondVisit.result.current.groups.claimable.total).toBe(1);

    // 5. Delayed follow-up timer markTxRefresh(false) while mounted sends refresh=1 WITHOUT flashing awaitingPostTxSync
    await act(async () => {
      markTxRefresh(false);
      await client.invalidateQueries({ queryKey: ["positions"], refetchType: "active" });
    });
    expect(secondVisit.result.current.awaitingPostTxSync).toBe(false);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(String(fetchMock.mock.calls[2][0])).toContain("refresh=1");

    secondVisit.unmount();
    client.clear();
  });
});
