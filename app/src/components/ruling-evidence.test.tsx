import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PublicKey } from "@solana/web3.js";
import { FEEDS } from "@/lib/feeds";
import type { MarketView } from "@/lib/markets";
import { LocaleProvider } from "@/i18n/provider";

const fetchRuling = vi.hoisted(() => vi.fn());
const findPushSignatures = vi.hoisted(() => vi.fn());
const fetchMarketSnapshot = vi.hoisted(() => vi.fn());

vi.mock("@solana/wallet-adapter-react", () => ({
  useConnection: () => ({ connection: { rpcEndpoint: "https://api.devnet.solana.com" } }),
}));

vi.mock("@/components/providers", () => ({
  useSettings: () => ({
    settings: {
      cluster: "devnet",
      programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
    },
  }),
}));

vi.mock("@/lib/ruling-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ruling-evidence")>();
  return {
    ...actual,
    fetchRuling,
    findPushSignatures,
  };
});

vi.mock("@/lib/markets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/markets")>();
  return {
    ...actual,
    fetchMarketSnapshot,
  };
});

const { RulingEvidence } = await import("@/components/ruling-evidence");

function makeResolvedMarket(): MarketView {
  const key = new PublicKey(Buffer.alloc(32, 8));
  return {
    address: key,
    pdas: {
      market: key,
      marketBump: 255,
      snapshot: new PublicKey(Buffer.alloc(32, 9)),
      yesMint: key,
      noMint: key,
      collateralVault: key,
      yesPool: key,
      noPool: key,
    },
    title: "BTC/USD at or above opening price in 15 min?",
    id: Array.from({ length: 16 }, () => 1),
    creator: key,
    collateralMint: key,
    yesMint: key,
    noMint: key,
    status: "resolved",
    winner: "yes",
    expiry: 1_795_447_823,
    endTs: 1_795_447_823,
    finishTs: 1_795_447_837,
    bump: 255,
    yesPool: 100n,
    noPool: 100n,
    vault: 100n,
    decimals: 6,
    tokenProgram: key,
    yesPrice: 1,
    noPrice: 0,
    reserveYes: 100n,
    reserveNo: 100n,
    totalLpShares: 100n,
    ocr2State: new PublicKey(FEEDS[0].state),
    feedKey: "btc",
    feedSymbol: "BTC/USD",
    priceDecimals: 8,
    threshold: 63_390_00000000n,
    settleAbove: true,
    settledPrice: 63_402_22800000n,
    settledPublishTime: 1_795_447_824,
    feeBps: 30,
    lastAccrualTs: 0,
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
  };
}

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <LocaleProvider>{ui}</LocaleProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  fetchRuling.mockReset();
  findPushSignatures.mockReset();
  fetchMarketSnapshot.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RulingEvidence component", () => {
  it("renders witnessed pre/post evidence lines, bold ruling price, Solana Explorer push links, and zero missing count", async () => {
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    const pre = makeReport(7201555, 2, 1795447821, 6338055208989n);
    const post = makeReport(7201555, 3, 1795447824, 6340222800000n);

    fetchRuling.mockResolvedValue({ pre, post, signature: "resolve-sig-1" });
    findPushSignatures.mockResolvedValue({ pre: "push-pre-sig", post: "push-post-sig" });
    fetchMarketSnapshot.mockResolvedValue({
      bump: 1,
      entries: [
        { epoch: 7201555, round: 2, counter: 41922063, price: pre.median, ts: BigInt(pre.observationsTimestamp) },
        { epoch: 7201555, round: 3, counter: 41922064, price: post.median, ts: BigInt(post.observationsTimestamp) },
      ],
    });

    renderWithQuery(<RulingEvidence market={makeResolvedMarket()} />);

    await waitFor(() => expect(screen.getByText("Missing reports: 0")).toBeInTheDocument());
    expect(
      screen.getByText("The ruling price is the price of the first report after expiry.")
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Transmission" })).toHaveLength(2));
    const preId = screen.getByText(/7201555\/2/);
    const postId = screen.getByText(/7201555\/3/);
    const preCounter = screen.getByText(/41922063/);
    const postCounter = screen.getByText(/41922064/);
    expect(preId.closest("a")).toBeNull();
    expect(postId.closest("a")).toBeNull();
    expect(preCounter.closest("a")).toBeNull();
    expect(postCounter.closest("a")).toBeNull();

    const postPriceEl = screen.getByText("63402.228");
    expect(postPriceEl.tagName).toBe("STRONG");
    expect(postPriceEl.closest("a")).toBeNull();

    const transmissionLinks = screen.getAllByRole("link", { name: "Transmission" });
    expect(transmissionLinks[0]).toHaveAttribute("href", "https://explorer.solana.com/tx/push-pre-sig?cluster=devnet");
    expect(transmissionLinks[1]).toHaveAttribute("href", "https://explorer.solana.com/tx/push-post-sig?cluster=devnet");
    expect(preId.closest("p")?.querySelectorAll("a")).toHaveLength(1);
    expect(postId.closest("p")?.querySelectorAll("a")).toHaveLength(1);

    expect(
      screen.getByText(
        /Snapshot counters establish whether any reports are missing\. Oracle signatures authenticate the report contents\./i
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Resolve transaction" })).toHaveAttribute(
      "href",
      "https://explorer.solana.com/tx/resolve-sig-1?cluster=devnet"
    );
    expect(screen.getAllByRole("link", { name: "Transmission" })).toHaveLength(2);
  });

  it("omits counters and falls back to honest degraded label when snapshot has no witness pair and rounds are not adjacent", async () => {
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    fetchRuling.mockResolvedValue({
      pre: makeReport(7201493, 2, 1795446714, 6298262652904n),
      post: makeReport(7201493, 5, 1795446717, 6298637809946n),
      signature: "resolve-sig-2",
    });
    findPushSignatures.mockResolvedValue({ pre: "push-pre-2", post: "push-post-2" });
    fetchMarketSnapshot.mockResolvedValue(null);

    renderWithQuery(<RulingEvidence market={makeResolvedMarket()} />);

    await waitFor(() => expect(screen.getByText("No witnessed counters")).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Transmission" })).toHaveLength(2));
    expect(screen.getByText(/7201493\/2/).closest("a")).toBeNull();
    expect(screen.getByText(/7201493\/5/).closest("a")).toBeNull();
    expect(screen.queryByText(/Missing reports/i)).toBeNull();
  });

  it("shows positive adjacent-round verification when resolved client fallback has cross-epoch adjacent rounds and no snapshot counters", async () => {
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    fetchRuling.mockResolvedValue({
      pre: makeReport(7201493, 6, 1795446714, 6298262652904n),
      post: makeReport(7201494, 1, 1795446717, 6298637809946n),
      signature: "resolve-sig-rollover",
    });
    findPushSignatures.mockResolvedValue({ pre: "push-pre-roll", post: "push-post-roll" });
    fetchMarketSnapshot.mockResolvedValue(null);

    renderWithQuery(<RulingEvidence market={makeResolvedMarket()} />);

    await waitFor(() =>
      expect(
        screen.getByText("Adjacent rounds verified on-chain — no snapshot fallback needed.")
      ).toBeInTheDocument()
    );
    expect(screen.queryByText("No witnessed counters")).toBeNull();
  });

  it("serves cached settlement evidence from SQLite API without calling on-chain RPC queries", async () => {
    const market = makeResolvedMarket();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          found: true,
          evidence: {
            marketAddress: market.address.toBase58(),
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "db-resolve-sig",
            resolveTxUrl: "https://explorer.solana.com/tx/db-resolve-sig?cluster=devnet",
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 2,
            preCounter: 41922063,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: "db-push-pre",
            prePushTxUrl: "https://explorer.solana.com/tx/db-push-pre?cluster=devnet",
            postEpoch: 7201555,
            postRound: 3,
            postCounter: 41922064,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: "db-push-post",
            postPushTxUrl: "https://explorer.solana.com/tx/db-push-post?cluster=devnet",
            missingCount: 0,
            createdAt: 1795447838,
          },
        }),
      })
    );

    renderWithQuery(<RulingEvidence market={market} />);

    await waitFor(() => expect(screen.getByText("Missing reports: 0")).toBeInTheDocument());
    expect(
      screen.getByText("The ruling price is the price of the first report after expiry.")
    ).toBeInTheDocument();
    expect(screen.getByText("63402.228").tagName).toBe("STRONG");
    expect(screen.getByRole("link", { name: "Resolve transaction" })).toHaveAttribute(
      "href",
      "https://explorer.solana.com/tx/db-resolve-sig?cluster=devnet"
    );
    expect(fetchRuling).not.toHaveBeenCalled();
    expect(fetchMarketSnapshot).not.toHaveBeenCalled();
    expect(findPushSignatures).not.toHaveBeenCalled();
  });

  it("renders positive adjacent-round verification for cached DB row without snapshot counters", async () => {
    const market = makeResolvedMarket();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          found: true,
          complete: true,
          healed: false,
          healError: false,
          evidence: {
            marketAddress: "8CwqNLvqk6tx1cuA735phsNB3ghZZaZ9VUmahfEfq3sZ",
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "db-resolve-adjacent",
            resolveTxUrl: "https://explorer.solana.com/tx/db-resolve-adjacent?cluster=devnet",
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 3,
            preCounter: null,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: "db-push-pre",
            prePushTxUrl: "https://explorer.solana.com/tx/db-push-pre?cluster=devnet",
            postEpoch: 7201555,
            postRound: 4,
            postCounter: null,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: "db-push-post",
            postPushTxUrl: "https://explorer.solana.com/tx/db-push-post?cluster=devnet",
            missingCount: null,
            createdAt: 1795447838,
          },
        }),
      })
    );

    renderWithQuery(<RulingEvidence market={market} />);

    await waitFor(() =>
      expect(
        screen.getByText("Adjacent rounds verified on-chain — no snapshot fallback needed.")
      ).toBeInTheDocument()
    );
    expect(screen.queryByText("No witnessed counters")).toBeNull();
    expect(screen.queryByText(/Missing reports/i)).toBeNull();
    expect(fetchRuling).not.toHaveBeenCalled();
  });

  it("renders honest degraded DB row (unwitnessed counters and non-adjacent rounds) without redundant client RPC calls", async () => {
    const market = makeResolvedMarket();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          found: true,
          complete: false,
          healed: false,
          healError: false,
          evidence: {
            marketAddress: market.address.toBase58(),
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "db-resolve-unw",
            resolveTxUrl: "https://explorer.solana.com/tx/db-resolve-unw?cluster=devnet",
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 2,
            preCounter: null,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: "db-push-pre",
            prePushTxUrl: "https://explorer.solana.com/tx/db-push-pre?cluster=devnet",
            postEpoch: 7201555,
            postRound: 4,
            postCounter: null,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: "db-push-post",
            postPushTxUrl: "https://explorer.solana.com/tx/db-push-post?cluster=devnet",
            missingCount: null,
            createdAt: 1795447838,
          },
        }),
      })
    );

    renderWithQuery(<RulingEvidence market={market} />);

    await waitFor(() => expect(screen.getByText("No witnessed counters")).toBeInTheDocument());
    expect(screen.queryByText(/Missing reports/i)).toBeNull();
    expect(fetchRuling).not.toHaveBeenCalled();
  });

  it("falls back to client-side chain lookup when server healing fails", async () => {
    const market = makeResolvedMarket();
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    const pre = makeReport(7201555, 2, 1795447821, 6338055208989n);
    const post = makeReport(7201555, 3, 1795447824, 6340222800000n);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          found: true,
          complete: false,
          healed: false,
          healError: true,
          evidence: {
            marketAddress: market.address.toBase58(),
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "partial-sig",
            resolveTxUrl: null,
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 2,
            preCounter: null,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: null,
            prePushTxUrl: null,
            postEpoch: 7201555,
            postRound: 3,
            postCounter: null,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: null,
            postPushTxUrl: null,
            missingCount: null,
            createdAt: 1795447838,
          },
        }),
      })
    );
    fetchRuling.mockResolvedValue({ pre, post, signature: "client-resolve-sig" });
    findPushSignatures.mockResolvedValue({ pre: "client-pre", post: "client-post" });
    fetchMarketSnapshot.mockResolvedValue({
      bump: 1,
      entries: [
        { epoch: 7201555, round: 2, counter: 41922063, price: pre.median, ts: BigInt(pre.observationsTimestamp) },
        { epoch: 7201555, round: 3, counter: 41922064, price: post.median, ts: BigInt(post.observationsTimestamp) },
      ],
    });

    renderWithQuery(<RulingEvidence market={market} />);

    await waitFor(() => expect(screen.getByText("Missing reports: 0")).toBeInTheDocument());
    expect(
      screen.getByText("The ruling price is the price of the first report after expiry.")
    ).toBeInTheDocument();
    expect(fetchRuling).toHaveBeenCalledTimes(1);
    expect(fetchMarketSnapshot).toHaveBeenCalledTimes(1);
    expect(findPushSignatures).toHaveBeenCalledTimes(1);
  });

  it("falls back to client RPC when cached DB row is missing push signatures even if healError is false", async () => {
    const market = makeResolvedMarket();
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    const pre = makeReport(7201555, 2, 1795447821, 6338055208989n);
    const post = makeReport(7201555, 3, 1795447824, 6340222800000n);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          found: true,
          complete: false,
          healed: false,
          healError: false,
          evidence: {
            marketAddress: market.address.toBase58(),
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "partial-sig-no-push",
            resolveTxUrl: "https://explorer.solana.com/tx/partial-sig-no-push?cluster=devnet",
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 2,
            preCounter: null,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: null,
            prePushTxUrl: null,
            postEpoch: 7201555,
            postRound: 3,
            postCounter: null,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: "db-post-only",
            postPushTxUrl: "https://explorer.solana.com/tx/db-post-only?cluster=devnet",
            missingCount: null,
            createdAt: 1795447838,
          },
        }),
      })
    );
    fetchRuling.mockResolvedValue({ pre, post, signature: "client-resolve-full" });
    findPushSignatures.mockResolvedValue({ pre: "client-pre-push", post: "client-post-push" });
    fetchMarketSnapshot.mockResolvedValue(null);

    renderWithQuery(<RulingEvidence market={market} />);

    await waitFor(() =>
      expect(screen.getAllByRole("link", { name: "Transmission" })).toHaveLength(2)
    );
    expect(fetchRuling).toHaveBeenCalledTimes(1);
    expect(findPushSignatures).toHaveBeenCalledTimes(1);
  });

  it("re-checks server /api/evidence first on Try again and recovers from cache without re-running client RPC", async () => {
    const market = makeResolvedMarket();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("502 Bad Gateway"))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          found: true,
          complete: true,
          healed: false,
          healError: false,
          evidence: {
            marketAddress: market.address.toBase58(),
            programId: "CYVpaizqcMaoqPfBaMABPAH3xpPaC6iCuWiViXjeHuER",
            feedAddress: FEEDS[0].feed,
            snapshotAddress: market.pdas.snapshot.toBase58(),
            resolveSignature: "db-recovered-sig",
            resolveTxUrl: "https://explorer.solana.com/tx/db-recovered-sig?cluster=devnet",
            settledPrice: "6340222800000",
            priceDecimals: 8,
            winner: "yes",
            status: "resolved",
            preEpoch: 7201555,
            preRound: 2,
            preCounter: 41922063,
            prePrice: "6338055208989",
            preTimestamp: 1795447821,
            prePushSignature: "db-recovered-pre",
            prePushTxUrl: "https://explorer.solana.com/tx/db-recovered-pre?cluster=devnet",
            postEpoch: 7201555,
            postRound: 3,
            postCounter: 41922064,
            postPrice: "6340222800000",
            postTimestamp: 1795447824,
            postPushSignature: "db-recovered-post",
            postPushTxUrl: "https://explorer.solana.com/tx/db-recovered-post?cluster=devnet",
            missingCount: 0,
            createdAt: 1795447838,
          },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);
    fetchRuling.mockRejectedValue(new Error("429 Too Many Requests"));
    fetchMarketSnapshot.mockRejectedValue(new Error("429 Too Many Requests"));

    renderWithQuery(<RulingEvidence market={market} />);

    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchRuling).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);

    await waitFor(() => expect(screen.getByText("Missing reports: 0")).toBeInTheDocument());
    expect(screen.getByRole("link", { name: "Resolve transaction" })).toHaveAttribute(
      "href",
      "https://explorer.solana.com/tx/db-recovered-sig?cluster=devnet"
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Recovered directly from server cache — did NOT fire another failing client RPC call
    expect(fetchRuling).toHaveBeenCalledTimes(1);
  });

  it("falls through to client RPC retry on Try again when server /api/evidence still has no row", async () => {
    const market = makeResolvedMarket();
    const digest = Buffer.alloc(32, 1);
    const makeReport = (epoch: number, round: number, ts: number, median: bigint) => ({
      configDigest: digest,
      epoch,
      round,
      observationsTimestamp: ts,
      median,
      raw: Buffer.alloc(288),
    });
    const pre = makeReport(7201555, 2, 1795447821, 6338055208989n);
    const post = makeReport(7201555, 3, 1795447824, 6340222800000n);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ found: false, evidence: null }),
    });
    vi.stubGlobal("fetch", fetchMock);
    fetchRuling
      .mockRejectedValueOnce(new Error("429 Too Many Requests"))
      .mockResolvedValueOnce({ pre, post, signature: "rpc-retry-sig" });
    findPushSignatures.mockResolvedValue({ pre: "rpc-retry-pre", post: "rpc-retry-post" });
    fetchMarketSnapshot.mockResolvedValue(null);

    renderWithQuery(<RulingEvidence market={market} />);

    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchRuling).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Resolve transaction" })).toHaveAttribute(
        "href",
        "https://explorer.solana.com/tx/rpc-retry-sig?cluster=devnet"
      )
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchRuling).toHaveBeenCalledTimes(2);
  });
});
