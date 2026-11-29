import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import type { Connection } from "@solana/web3.js";
import type { FeedKey, FeedQuote } from "@/lib/types";
import { FEEDS } from "@/lib/feeds";
import { isQuoteStale, QUOTE_PUBLISH_STALE_MS, QUOTE_STALE_MS } from "@/lib/chainlink";

const chainlinkMocks = vi.hoisted(() => ({
  fetchFeedQuotes: vi.fn(),
  subscribeFeedQuotes: vi.fn(),
  connection: { rpcEndpoint: "https://mock.devnet.rpc" } as unknown as Connection,
}));

vi.mock("@solana/wallet-adapter-react", () => ({
  useConnection: () => ({
    connection: chainlinkMocks.connection,
  }),
}));

vi.mock("@/lib/chainlink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainlink")>();
  return {
    ...actual,
    fetchFeedQuotes: chainlinkMocks.fetchFeedQuotes,
    subscribeFeedQuotes: chainlinkMocks.subscribeFeedQuotes,
  };
});

const {
  POLL_MS,
  REBUILD_BACKOFF_BASE_MS,
  REBUILD_BACKOFF_MAX_MS,
  WATCHDOG_CHECK_MS,
  rebuildBackoffMs,
  resetFeedsForTests,
  useFeeds,
} = await import("@/hooks/use-feeds");

function makeQuotes(nowMs: number, publishTimeSec: number): Record<FeedKey, FeedQuote> {
  const out = {} as Record<FeedKey, FeedQuote>;
  for (const f of FEEDS) {
    out[f.key] = {
      key: f.key,
      price: 60_000,
      decimals: 8,
      publishTime: publishTimeSec,
      counter: 1,
      available: true,
      receivedAt: nowMs,
    };
  }
  return out;
}

function emptyMockQuotes(): Record<FeedKey, FeedQuote> {
  const out = {} as Record<FeedKey, FeedQuote>;
  for (const f of FEEDS) {
    out[f.key] = {
      key: f.key,
      price: null,
      decimals: 8,
      publishTime: null,
      counter: null,
      available: false,
      receivedAt: null,
    };
  }
  return out;
}

describe("isQuoteStale", () => {
  it("gates on both client receivedAt (>30s) and Chainlink report publishTime (>5m)", () => {
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const quietLive: FeedQuote = {
      key: "btc",
      price: 60_000,
      decimals: 8,
      publishTime: nowSec - 120,
      counter: 10,
      available: true,
      receivedAt: nowMs - 5_000,
    };
    expect(isQuoteStale(quietLive, nowMs)).toBe(false);
    expect(isQuoteStale({ ...quietLive, receivedAt: nowMs - QUOTE_STALE_MS }, nowMs)).toBe(false);
    expect(isQuoteStale({ ...quietLive, receivedAt: nowMs - QUOTE_STALE_MS - 1 }, nowMs)).toBe(true);
    expect(isQuoteStale({ ...quietLive, receivedAt: null }, nowMs)).toBe(true);
    expect(isQuoteStale({ ...quietLive, available: false }, nowMs)).toBe(true);
    // Feed stopped updating (>5m old publishTime) triggers stale gate even when RPC receivedAt is fresh
    expect(
      isQuoteStale({ ...quietLive, publishTime: nowSec - QUOTE_PUBLISH_STALE_MS / 1000, receivedAt: nowMs - 1_000 }, nowMs)
    ).toBe(false);
    expect(
      isQuoteStale({ ...quietLive, publishTime: nowSec - QUOTE_PUBLISH_STALE_MS / 1000 - 1, receivedAt: nowMs - 1_000 }, nowMs)
    ).toBe(true);
    expect(isQuoteStale({ ...quietLive, publishTime: null, receivedAt: nowMs - 1_000 }, nowMs)).toBe(true);
  });
});

describe("useFeeds watchdog & self-healing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    resetFeedsForTests();
    chainlinkMocks.fetchFeedQuotes.mockReset();
    chainlinkMocks.subscribeFeedQuotes.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetFeedsForTests();
    vi.useRealTimers();
  });

  it("forces a poll after 30s without quotes, rebuilds WS+poll if still failing, and clears error on recovery", async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];

    chainlinkMocks.subscribeFeedQuotes.mockImplementation((_conn, onChange) => {
      const unsub = vi.fn();
      unsubs.push(unsub);
      if (unsubs.length === 1) {
        onChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000) - 2));
      }
      return unsub;
    });
    let pollsFail = false;
    chainlinkMocks.fetchFeedQuotes.mockImplementation(async () => {
      if (pollsFail) throw new Error("RPC timeout");
      return emptyMockQuotes();
    });

    let latest!: ReturnType<typeof useFeeds>;
    function Harness() {
      latest = useFeeds();
      return null;
    }
    render(<Harness />);

    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);
    expect(latest.ready).toBe(true);
    expect(latest.error).toBeNull();
    const initialReceived = latest.lastReceivedAt!;
    expect(initialReceived).toBe(Date.now());

    // Stream & poll go silent > 30s
    pollsFail = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTE_STALE_MS + WATCHDOG_CHECK_MS);
    });

    expect(unsubs[0]).toHaveBeenCalledTimes(1);
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(2);
    expect(latest.error).not.toBeNull();

    // Recovery: fresh quotes arrive -> error clears and quote becomes live again
    pollsFail = false;
    chainlinkMocks.fetchFeedQuotes.mockResolvedValue(
      makeQuotes(Date.now(), Math.floor(Date.now() / 1000))
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });

    expect(latest.error).toBeNull();
    expect(latest.lastReceivedAt).toBeGreaterThan(initialReceived);
    expect(isQuoteStale(latest.quotes.btc, Date.now())).toBe(false);
  });

  it("handles WS error/disconnect without silent death, rebuilds subscription, and recovers", async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let emitWsError!: (err: unknown) => void;

    chainlinkMocks.subscribeFeedQuotes.mockImplementation((_conn, onChange, onError) => {
      const unsub = vi.fn();
      unsubs.push(unsub);
      emitWsError = onError;
      onChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
      return unsub;
    });
    chainlinkMocks.fetchFeedQuotes.mockRejectedValueOnce(new Error("poll failed during disconnect"));

    let latest!: ReturnType<typeof useFeeds>;
    function Harness() {
      latest = useFeeds();
      return null;
    }
    render(<Harness />);

    await act(async () => {
      emitWsError(new Error("WebSocket closed"));
      await Promise.resolve();
    });

    expect(unsubs[0]).toHaveBeenCalledTimes(1);
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(2);
    expect(latest.error).toBeNull();
  });

  it("applies exponential backoff (5s -> 10s -> 20s -> 30s cap) during watchdog storms and resets after stable recovery", async () => {
    expect(REBUILD_BACKOFF_BASE_MS).toBe(5_000);
    expect(REBUILD_BACKOFF_MAX_MS).toBe(30_000);
    expect(rebuildBackoffMs(0)).toBe(5_000);
    expect(rebuildBackoffMs(1)).toBe(10_000);
    expect(rebuildBackoffMs(2)).toBe(20_000);
    expect(rebuildBackoffMs(3)).toBe(30_000);
    expect(rebuildBackoffMs(4)).toBe(30_000);

    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let emitOnChange!: (q: Record<FeedKey, FeedQuote>) => void;
    chainlinkMocks.subscribeFeedQuotes.mockImplementation((_conn, onChange) => {
      const unsub = vi.fn();
      unsubs.push(unsub);
      emitOnChange = onChange;
      if (unsubs.length === 1) {
        onChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
      }
      return unsub;
    });
    let pollsFail = true;
    chainlinkMocks.fetchFeedQuotes.mockImplementation(async () => {
      if (pollsFail) throw new Error("RPC unreachable");
      return makeQuotes(Date.now(), Math.floor(Date.now() / 1000));
    });

    function Harness() {
      useFeeds();
      return null;
    }
    render(<Harness />);
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);

    // t = 35s: 1st rebuild (backoff 5s -> next allowed at 40s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTE_STALE_MS + WATCHDOG_CHECK_MS);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(2);

    // t = 40s: 2nd rebuild (backoff 10s -> next allowed at 50s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(3);

    // t = 45s: still inside 10s backoff -> NO rebuild
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(3);

    // t = 50s: 3rd rebuild (backoff 20s -> next allowed at 70s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(4);

    // t = 55s, 60s, 65s: all skipped during 20s backoff
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(4);

    // t = 70s: 4th rebuild (backoff 30s cap -> next allowed at 100s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(5);

    // t = 75s..95s: all skipped during 30s cap
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(5);

    // t = 100s: 5th rebuild (capped at 30s -> next allowed at 130s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(6);

    // Stable recovery: fresh quotes arrive past backoff window -> resets backoff to base
    pollsFail = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      emitOnChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(6);

    // Next outage starts fresh at 5s base backoff (not stuck at 30s)
    pollsFail = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTE_STALE_MS + WATCHDOG_CHECK_MS);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(7);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(8);
  });

  it("throttles repeated WS error storms with exponential backoff instead of rebuilding every 2s", async () => {
    let emitWsError!: (err: unknown) => void;
    chainlinkMocks.subscribeFeedQuotes.mockImplementation((_conn, onChange, onError) => {
      emitWsError = onError;
      if (chainlinkMocks.subscribeFeedQuotes.mock.calls.length === 1) {
        onChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
      }
      return vi.fn();
    });
    chainlinkMocks.fetchFeedQuotes.mockRejectedValue(new Error("network down"));

    function Harness() {
      useFeeds();
      return null;
    }
    render(<Harness />);
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);

    // t = 0: immediate 1st rebuild (sets 5s backoff -> allowed at 5s)
    await act(async () => {
      emitWsError(new Error("WS closed #1"));
      await Promise.resolve();
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(2);

    // t = 2s & t = 4s: storm errors gated -> NO rebuilds
    for (const stepMs of [2_000, 2_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(stepMs);
        emitWsError(new Error("WS storm"));
        await Promise.resolve();
      });
    }
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(2);

    // t = 5s: 2nd rebuild allowed (sets 10s backoff -> allowed at 15s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      emitWsError(new Error("WS closed #2"));
      await Promise.resolve();
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(3);

    // t = 9s & t = 14s: gated during 10s backoff
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      emitWsError(new Error("WS storm"));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      emitWsError(new Error("WS storm"));
      await Promise.resolve();
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(3);

    // t = 15s: 3rd rebuild allowed (sets 20s backoff -> allowed at 35s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      emitWsError(new Error("WS closed #3"));
      await Promise.resolve();
    });
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(4);
  });

  it("never tears down a healthy subscription when quotes arrive or watchdog poll succeeds", async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let emitOnChange!: (q: Record<FeedKey, FeedQuote>) => void;

    chainlinkMocks.subscribeFeedQuotes.mockImplementation((_conn, onChange) => {
      const unsub = vi.fn();
      unsubs.push(unsub);
      emitOnChange = onChange;
      onChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
      return unsub;
    });
    chainlinkMocks.fetchFeedQuotes.mockImplementation(async () =>
      makeQuotes(Date.now(), Math.floor(Date.now() / 1000))
    );

    function Harness() {
      useFeeds();
      return null;
    }
    render(<Harness />);
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);

    // 1. Live WS updates every 20s over 80s -> watchdog never tears down
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
        emitOnChange(makeQuotes(Date.now(), Math.floor(Date.now() / 1000)));
      });
    }
    expect(unsubs[0]).not.toHaveBeenCalled();
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);

    // 2. Quiet for >30s (polls return empty during quiet spell), then watchdog pollOnce returns fresh quotes -> still never tears down
    const quietStart = Date.now();
    chainlinkMocks.fetchFeedQuotes.mockImplementation(async () => {
      if (Date.now() - quietStart <= QUOTE_STALE_MS) {
        return emptyMockQuotes();
      }
      return makeQuotes(Date.now(), Math.floor(Date.now() / 1000));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTE_STALE_MS + WATCHDOG_CHECK_MS);
    });
    expect(unsubs[0]).not.toHaveBeenCalled();
    expect(chainlinkMocks.subscribeFeedQuotes).toHaveBeenCalledTimes(1);
  });
});
