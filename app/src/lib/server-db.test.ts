// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  DEFAULT_PROGRAM_ID,
  MARKET_ACCOUNT_SIZE_V2,
  MARKET_DISCRIMINATOR,
  MARKET_SNAPSHOT_DISCRIMINATOR,
} from "@/lib/constants";
import { FEEDS } from "@/lib/feeds";

const fetchRulingSpy = vi.hoisted(() => vi.fn());
const findPushSpy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ruling-evidence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ruling-evidence")>();
  return {
    ...actual,
    fetchRuling: fetchRulingSpy,
    findPushSignatures: findPushSpy,
  };
});

import {
  backfillExpiredV1Markets,
  backfillLegacyV1Claimable,
  classifyWalletPositionRow,
  clearEvidenceHealStateForTests,
  closeServerDb,
  deriveIndexedMarketStatus,
  getServerDb,
  healSettlementEvidenceOnDemand,
  queryMarketsPage,
  querySettlementEvidence,
  queryWalletPositionsGrouped,
  queryWalletPositionsPage,
  syncWalletPositionsOnDemand,
  upsertSettlementEvidence,
} from "@/lib/server-db";
import { GET as getMarketsApi } from "@/app/api/markets/route";
import { GET as getEvidenceApi } from "@/app/api/evidence/[address]/route";
import { GET as getPositionsApi } from "@/app/api/positions/route";

function tempDbPath(name: string): string {
  return path.join(
    os.tmpdir(),
    `veritas-server-db-${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
  );
}

function cleanupDb(filePath: string) {
  closeServerDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = filePath + suffix;
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore transient file lock
      }
    }
  }
}

function seedMarkets(dbPath: string, totalRows: number, nowSec: number) {
  const db = getServerDb(dbPath);
  const insert = db.prepare(`
    INSERT INTO markets (
      address, program_id, id_hex, bump, creator, title, feed_key, feed_symbol,
      ocr2_state, collateral_mint, token_program, decimals, yes_mint, no_mint,
      opened_at, start_ts, expiry, end_ts, finish_ts, duration_sec, duration_bucket,
      status, winner, threshold, price_decimals, settle_above, settled_price,
      settled_publish_time, fee_bps, l_zero, last_accrual_ts, cum_yes_per_share,
      cum_no_per_share, reserve_yes, reserve_no, total_lp_shares, yes_pool,
      no_pool, vault, yes_price, no_price, updated_at
    ) VALUES (
      @address, @program_id, @id_hex, 254, @creator, @title, 'btc', 'BTC/USD',
      @ocr2_state, @collateral_mint, @token_program, 6, @yes_mint, @no_mint,
      @opened_at, @opened_at, @expiry, @expiry, @finish_ts, @duration_sec, @duration_bucket,
      @status, @winner, '9500000000000', 8, 1, @settled_price,
      @settled_publish_time, 30, '0', 0, '0',
      '0', '150000000', '150000000', '150000000', '150000000',
      '150000000', '152000000', 0.5, 0.5, @updated_at
    )
  `);
  const creator = Keypair.generate().publicKey.toBase58();
  const collateralMint = Keypair.generate().publicKey.toBase58();
  const buckets = [
    { sec: 120, bucket: "2m", title: "BTC/USD at or above opening price in 2 min?" },
    { sec: 900, bucket: "15m", title: "BTC/USD at or above opening price in 15 min?" },
    { sec: 86_400, bucket: "24h", title: "BTC/USD at or above opening price in 24 hours?" },
  ];
  const addresses: string[] = [];

  const run = db.transaction(() => {
    for (let i = 0; i < totalRows; i += 1) {
      const addr = Keypair.generate().publicKey.toBase58();
      addresses.push(addr);
      const isLive = i < 12;
      const spec = buckets[i % buckets.length];
      const expiry = isLive ? nowSec + (i + 1) * 60 : nowSec - (i + 1) * 60;
      insert.run({
        address: addr,
        program_id: DEFAULT_PROGRAM_ID,
        id_hex: i.toString(16).padStart(32, "0"),
        creator,
        title: spec.title,
        ocr2_state: FEEDS[0].state,
        collateral_mint: collateralMint,
        token_program: TOKEN_PROGRAM_ID.toBase58(),
        yes_mint: Keypair.generate().publicKey.toBase58(),
        no_mint: Keypair.generate().publicKey.toBase58(),
        opened_at: expiry - spec.sec,
        expiry,
        finish_ts: isLive ? 0 : expiry + 4,
        duration_sec: spec.sec,
        duration_bucket: spec.bucket,
        status: isLive ? "open" : "resolved",
        winner: isLive ? null : i % 2 === 0 ? "yes" : "no",
        settled_price: isLive ? "0" : "9600000000000",
        settled_publish_time: isLive ? 0 : expiry + 1,
        updated_at: nowSec,
      });
    }
  });
  run();
  return addresses;
}

describe("server-db & API routes", () => {
  let dbPath = "";
  const prevEnv = process.env.VERITAS_DB_PATH;
  const prevSyncEnv = process.env.VERITAS_DISABLE_ON_DEMAND_SYNC;

  beforeEach(() => {
    dbPath = tempDbPath("suite");
    process.env.VERITAS_DB_PATH = dbPath;
    process.env.VERITAS_DISABLE_ON_DEMAND_SYNC = "1";
    clearEvidenceHealStateForTests();
    fetchRulingSpy.mockReset();
    findPushSpy.mockReset();
  });

  afterEach(() => {
    clearEvidenceHealStateForTests();
    cleanupDb(dbPath);
    if (prevEnv === undefined) delete process.env.VERITAS_DB_PATH;
    else process.env.VERITAS_DB_PATH = prevEnv;
    if (prevSyncEnv === undefined) delete process.env.VERITAS_DISABLE_ON_DEMAND_SYNC;
    else process.env.VERITAS_DISABLE_ON_DEMAND_SYNC = prevSyncEnv;
  });

  it("applies WAL + memory-capped pragmas and uses indexes on paginated queries", () => {
    const nowSec = 1_800_000_000;
    seedMarkets(dbPath, 550, nowSec);
    const db = getServerDb(dbPath);

    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("cache_size", { simple: true })).toBe(-8000);
    expect(db.pragma("mmap_size", { simple: true })).toBe(0);

    const livePage = queryMarketsPage({
      programId: DEFAULT_PROGRAM_ID,
      section: "live",
      duration: "all",
      page: 1,
      pageSize: 20,
      nowSec,
      dbPath,
    });
    expect(livePage.items).toHaveLength(12);
    expect(livePage.total).toBe(12);
    expect(livePage.hasMore).toBe(false);
    expect(livePage.items[0].expiry).toBeLessThan(livePage.items[1].expiry);

    const endedPage1 = queryMarketsPage({
      programId: DEFAULT_PROGRAM_ID,
      section: "ended",
      duration: "all",
      page: 1,
      pageSize: 30,
      nowSec,
      dbPath,
    });
    expect(endedPage1.items).toHaveLength(30);
    expect(endedPage1.total).toBe(538);
    expect(endedPage1.hasMore).toBe(true);
    expect(endedPage1.items[0].expiry).toBeGreaterThan(endedPage1.items[1].expiry);

    const ended15m = queryMarketsPage({
      programId: DEFAULT_PROGRAM_ID,
      section: "ended",
      duration: "15m",
      page: 1,
      pageSize: 15,
      nowSec,
      dbPath,
    });
    expect(ended15m.items).toHaveLength(15);
    expect(ended15m.items.every((m) => m.durationBucket === "15m")).toBe(true);

    const planLive = db
      .prepare<unknown[], { detail: string }>(
        "EXPLAIN QUERY PLAN SELECT * FROM markets WHERE program_id = ? AND status = 'open' AND expiry > ? ORDER BY expiry ASC LIMIT 20 OFFSET 0"
      )
      .all(DEFAULT_PROGRAM_ID, nowSec)
      .map((r) => r.detail)
      .join(" ");
    expect(planLive).toMatch(/USING INDEX idx_markets_status_expiry/);

    const planEndedCount = db
      .prepare<unknown[], { detail: string }>(
        "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM markets WHERE program_id = ? AND status != 'open'"
      )
      .all(DEFAULT_PROGRAM_ID)
      .map((r) => r.detail)
      .join(" ");
    expect(planEndedCount).toMatch(/USING (COVERING )?INDEX idx_markets_/);
  });

  it("partitions live, unsettled (expired + open), and ended markets mutually exclusively", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addresses = seedMarkets(dbPath, 18, nowSec);
    const db = getServerDb(dbPath);
    // Mark two markets as expired while still open (awaiting / voidable)
    const expiredOpenA = addresses[12];
    const expiredOpenB = addresses[13];
    db.prepare(
      "UPDATE markets SET status = 'open', winner = NULL, settled_price = '0', settled_publish_time = 0, finish_ts = 0 WHERE address IN (?, ?)"
    ).run(expiredOpenA, expiredOpenB);

    const live = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", nowSec, pageSize: 50, dbPath });
    const unsettled = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "unsettled", nowSec, pageSize: 50, dbPath });
    const ended = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "ended", nowSec, pageSize: 50, dbPath });
    const all = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "all", nowSec, pageSize: 50, dbPath });

    expect(live.total).toBe(12);
    expect(unsettled.total).toBe(2);
    expect(ended.total).toBe(4);
    expect(live.total + unsettled.total + ended.total).toBe(all.total);

    const liveIds = new Set(live.items.map((m) => m.address));
    const unsettledIds = new Set(unsettled.items.map((m) => m.address));
    const endedIds = new Set(ended.items.map((m) => m.address));
    expect(unsettledIds.has(expiredOpenA)).toBe(true);
    expect(unsettledIds.has(expiredOpenB)).toBe(true);
    for (const id of unsettledIds) {
      expect(liveIds.has(id)).toBe(false);
      expect(endedIds.has(id)).toBe(false);
    }

    const res = await getMarketsApi(
      new Request(`http://localhost/api/markets?programId=${DEFAULT_PROGRAM_ID}&section=unsettled&page=1&pageSize=30`)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items.map((m: { address: string }) => m.address).sort()).toEqual(
      [expiredOpenA, expiredOpenB].sort()
    );
  });

  it("queries settlement_evidence and paginated wallet_positions + API handlers", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addresses = seedMarkets(dbPath, 50, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey.toBase58();
    const resolvedMarket = addresses[12];

    db.prepare(`
      INSERT INTO settlement_evidence (
        market_address, program_id, feed_address, snapshot_address,
        resolve_signature, resolve_tx_url, settled_price, price_decimals,
        winner, status, pre_epoch, pre_round, pre_counter, pre_price,
        pre_timestamp, pre_push_signature, pre_push_tx_url,
        post_epoch, post_round, post_counter, post_price,
        post_timestamp, post_push_signature, post_push_tx_url,
        missing_count, created_at
      ) VALUES (
        ?, ?, ?, ?,
        'resolve-sig', 'https://explorer.solana.com/tx/resolve-sig?cluster=devnet', '9600000000000', 8,
        'yes', 'resolved', 100, 1, 10, '9490000000000',
        1799999990, 'push-pre', 'https://explorer.solana.com/tx/push-pre?cluster=devnet',
        100, 2, 11, '9600000000000',
        1799999993, 'push-post', 'https://explorer.solana.com/tx/push-post?cluster=devnet',
        0, ?
      )
    `).run(
      resolvedMarket,
      DEFAULT_PROGRAM_ID,
      FEEDS[0].feed,
      Keypair.generate().publicKey.toBase58(),
      nowSec
    );

    const evidence = querySettlementEvidence(resolvedMarket, DEFAULT_PROGRAM_ID, dbPath);
    expect(evidence?.resolveSignature).toBe("resolve-sig");
    expect(evidence?.missingCount).toBe(0);

    // Seed 35 wallet positions (only i === 12 is claimable; other resolved markets hold losing side)
    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?, ?, '25000000', ?)
    `);
    const tx = db.transaction(() => {
      for (let i = 0; i < 35; i += 1) {
        const isClaimable = i === 12;
        const isResolved = i >= 12;
        const holdYes = isClaimable || !isResolved || i % 2 === 1;
        insertPos.run(
          wallet,
          addresses[i],
          DEFAULT_PROGRAM_ID,
          holdYes ? "2000000" : "0",
          holdYes ? "0" : "2000000",
          isClaimable ? "5000000" : "0",
          isClaimable ? "10000" : "0",
          isClaimable ? "2000000" : "0",
          isClaimable ? 1 : 0,
          nowSec
        );
      }
    });
    tx();

    const posPage = queryWalletPositionsPage({
      wallet,
      programId: DEFAULT_PROGRAM_ID,
      page: 1,
      pageSize: 30,
      dbPath,
    });
    expect(posPage.items).toHaveLength(30);
    expect(posPage.total).toBe(35);
    expect(posPage.hasMore).toBe(true);
    expect(posPage.items[0].canClaim).toBe(true);
    expect(posPage.summary.totalMarkets).toBe(35);
    expect(posPage.summary.claimCount).toBe(1);
    expect(posPage.summary.lpUnclaimed).toBe(true);

    // Exercise the 3 Next.js API Route handlers directly
    const mkRes = await getMarketsApi(
      new Request(`http://localhost/api/markets?programId=${DEFAULT_PROGRAM_ID}&section=ended&page=1&pageSize=10`)
    );
    expect(mkRes.status).toBe(200);
    const mkJson = await mkRes.json();
    expect(mkJson.items).toHaveLength(10);
    expect(mkJson.source).toBe("sqlite");

    const evRes = await getEvidenceApi(
      new Request(`http://localhost/api/evidence/${resolvedMarket}?programId=${DEFAULT_PROGRAM_ID}`),
      { params: Promise.resolve({ address: resolvedMarket }) }
    );
    expect(evRes.status).toBe(200);
    const evJson = await evRes.json();
    expect(evJson.found).toBe(true);
    expect(evJson.evidence.resolveSignature).toBe("resolve-sig");

    const posRes = await getPositionsApi(
      new Request(`http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&page=2&pageSize=30`)
    );
    expect(posRes.status).toBe(200);
    const posJson = await posRes.json();
    expect(posJson.items).toHaveLength(5);
    expect(posJson.hasMore).toBe(false);
  });

  it("self-heals partial settlement evidence with fill-only writeback, zero-RPC fast path, dedup, and honest fallback", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addresses = seedMarkets(dbPath, 20, nowSec);
    const marketMissingCounters = addresses[12];
    const marketMissingPushes = addresses[13];
    const marketUnwitnessed = addresses[14];
    const snapshotAddr = Keypair.generate().publicKey.toBase58();

    const encodeSnapshot = (
      entries: Array<{ epoch: number; round: number; counter: number; price: bigint; ts: bigint }>
    ) => {
      const buf = Buffer.alloc(12 + entries.length * 33 + 1);
      Buffer.from(MARKET_SNAPSHOT_DISCRIMINATOR).copy(buf, 0);
      buf.writeUInt32LE(entries.length, 8);
      let off = 12;
      for (const e of entries) {
        buf.writeUInt32LE(e.epoch, off); off += 4;
        buf.writeUInt8(e.round, off); off += 1;
        buf.writeUInt32LE(e.counter, off); off += 4;
        buf.writeBigUInt64LE(e.price & ((1n << 64n) - 1n), off);
        buf.writeBigInt64LE(e.price >> 64n, off + 8);
        off += 16;
        buf.writeBigInt64LE(e.ts, off); off += 8;
      }
      buf.writeUInt8(255, off);
      return buf;
    };

    // 1) Partial row: has push signatures, missing counters + missingCount
    upsertSettlementEvidence(
      {
        marketAddress: marketMissingCounters,
        programId: DEFAULT_PROGRAM_ID,
        feedAddress: FEEDS[0].feed,
        snapshotAddress: snapshotAddr,
        resolveSignature: "original-resolve-sig",
        resolveTxUrl: "https://explorer.solana.com/tx/original-resolve-sig?cluster=devnet",
        settledPrice: "9600000000000",
        priceDecimals: 8,
        winner: "yes",
        status: "resolved",
        preEpoch: 100,
        preRound: 1,
        preCounter: null,
        prePrice: "9490000000000",
        preTimestamp: 1_799_999_990,
        prePushSignature: "orig-push-pre",
        prePushTxUrl: "https://explorer.solana.com/tx/orig-push-pre?cluster=devnet",
        postEpoch: 100,
        postRound: 3,
        postCounter: null,
        postPrice: "9600000000000",
        postTimestamp: 1_799_999_993,
        postPushSignature: "orig-push-post",
        postPushTxUrl: "https://explorer.solana.com/tx/orig-push-post?cluster=devnet",
        missingCount: null,
        createdAt: nowSec,
      },
      dbPath
    );

    const getAccountInfoMock = vi.fn(async () => ({
      data: encodeSnapshot([
        { epoch: 100, round: 1, counter: 500, price: 9_490_000_000_000n, ts: 1_799_999_990n },
        { epoch: 100, round: 3, counter: 502, price: 9_600_000_000_000n, ts: 1_799_999_993n },
      ]),
    }));
    const conn = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getAccountInfo: getAccountInfoMock,
    } as unknown as Connection;

    const first = await healSettlementEvidenceOnDemand({
      marketAddress: marketMissingCounters,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
      connectionOverride: conn,
    });
    expect(first.found).toBe(true);
    expect(first.complete).toBe(true);
    expect(first.healed).toBe(true);
    expect(first.evidence?.preCounter).toBe(500);
    expect(first.evidence?.postCounter).toBe(502);
    expect(first.evidence?.missingCount).toBe(1);
    expect(first.evidence?.resolveSignature).toBe("original-resolve-sig");
    expect(getAccountInfoMock).toHaveBeenCalledTimes(1);

    // 2) Second read on complete row uses SQLite fast-path with ZERO RPC calls
    getAccountInfoMock.mockClear();
    const second = await healSettlementEvidenceOnDemand({
      marketAddress: marketMissingCounters,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
      connectionOverride: conn,
    });
    expect(second.complete).toBe(true);
    expect(second.healed).toBe(false);
    expect(getAccountInfoMock).not.toHaveBeenCalled();

    // 3) Partial row missing push signatures + concurrent deduplication + fill-only preservation
    upsertSettlementEvidence(
      {
        marketAddress: marketMissingPushes,
        programId: DEFAULT_PROGRAM_ID,
        feedAddress: FEEDS[0].feed,
        snapshotAddress: snapshotAddr,
        resolveSignature: "keep-existing-resolve",
        resolveTxUrl: "https://explorer.solana.com/tx/keep-existing-resolve?cluster=devnet",
        settledPrice: "9600000000000",
        priceDecimals: 8,
        winner: "yes",
        status: "resolved",
        preEpoch: 101,
        preRound: 3,
        preCounter: null,
        prePrice: "9490000000000",
        preTimestamp: 1_799_999_990,
        prePushSignature: null,
        prePushTxUrl: null,
        postEpoch: 101,
        postRound: 4,
        postCounter: null,
        postPrice: "9600000000000",
        postTimestamp: 1_799_999_993,
        postPushSignature: "keep-existing-post-push",
        postPushTxUrl: "https://explorer.solana.com/tx/keep-existing-post-push?cluster=devnet",
        missingCount: null,
        createdAt: nowSec,
      },
      dbPath
    );

    const digest = Buffer.alloc(32, 2);
    fetchRulingSpy.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        pre: { configDigest: digest, epoch: 101, round: 3, observationsTimestamp: 1_799_999_990, median: 9_490_000_000_000n, observerCount: 4, raw: Buffer.alloc(288) },
        post: { configDigest: digest, epoch: 101, round: 4, observationsTimestamp: 1_799_999_993, median: 9_600_000_000_000n, observerCount: 4, raw: Buffer.alloc(288) },
        signature: "should-not-overwrite-resolve",
      };
    });
    findPushSpy.mockResolvedValue({ pre: "healed-push-pre", post: "should-not-overwrite-post" });
    const conn2 = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getAccountInfo: vi.fn(async () => ({
        data: encodeSnapshot([
          { epoch: 101, round: 3, counter: 600, price: 9_490_000_000_000n, ts: 1_799_999_990n },
          { epoch: 101, round: 4, counter: 602, price: 9_600_000_000_000n, ts: 1_799_999_993n },
        ]),
      })),
    } as unknown as Connection;

    const [c1, c2] = await Promise.all([
      healSettlementEvidenceOnDemand({
        marketAddress: marketMissingPushes,
        programId: DEFAULT_PROGRAM_ID,
        dbPath,
        connectionOverride: conn2,
      }),
      healSettlementEvidenceOnDemand({
        marketAddress: marketMissingPushes,
        programId: DEFAULT_PROGRAM_ID,
        dbPath,
        connectionOverride: conn2,
      }),
    ]);
    expect(fetchRulingSpy).toHaveBeenCalledTimes(1);
    expect(findPushSpy).toHaveBeenCalledTimes(1);
    expect(c1.evidence?.resolveSignature).toBe("keep-existing-resolve");
    expect(c1.evidence?.prePushSignature).toBe("healed-push-pre");
    expect(c1.evidence?.postPushSignature).toBe("keep-existing-post-push");
    expect(c1.evidence?.preCounter).toBe(600);
    expect(c1.evidence?.postCounter).toBe(602);
    expect(c1.evidence?.missingCount).toBe(1);
    expect(c2.evidence).toEqual(c1.evidence);

    // 4) Non-adjacent unwitnessed snapshot / RPC error degrades honestly without fabricating counters
    upsertSettlementEvidence(
      {
        marketAddress: marketUnwitnessed,
        programId: DEFAULT_PROGRAM_ID,
        feedAddress: FEEDS[0].feed,
        snapshotAddress: snapshotAddr,
        resolveSignature: "unwitnessed-resolve",
        resolveTxUrl: "https://explorer.solana.com/tx/unwitnessed-resolve?cluster=devnet",
        settledPrice: "9600000000000",
        priceDecimals: 8,
        winner: "yes",
        status: "resolved",
        preEpoch: 102,
        preRound: 1,
        preCounter: null,
        prePrice: "9490000000000",
        preTimestamp: 1_799_999_990,
        prePushSignature: "unw-pre",
        prePushTxUrl: "https://explorer.solana.com/tx/unw-pre?cluster=devnet",
        postEpoch: 102,
        postRound: 3,
        postCounter: null,
        postPrice: "9600000000000",
        postTimestamp: 1_799_999_993,
        postPushSignature: "unw-post",
        postPushTxUrl: "https://explorer.solana.com/tx/unw-post?cluster=devnet",
        missingCount: null,
        createdAt: nowSec,
      },
      dbPath
    );
    const connEmpty = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getAccountInfo: vi.fn(async () => null),
    } as unknown as Connection;
    const unw = await healSettlementEvidenceOnDemand({
      marketAddress: marketUnwitnessed,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
      connectionOverride: connEmpty,
    });
    expect(unw.found).toBe(true);
    expect(unw.complete).toBe(false);
    expect(unw.healed).toBe(false);
    expect(unw.evidence?.preCounter).toBeNull();
    expect(unw.evidence?.missingCount).toBeNull();

    // 5) Layer 1 adjacent resolved market without snapshot counters is complete with ZERO RPC calls
    const marketAdjacent = addresses[15];
    upsertSettlementEvidence(
      {
        marketAddress: marketAdjacent,
        programId: DEFAULT_PROGRAM_ID,
        feedAddress: FEEDS[0].feed,
        snapshotAddress: snapshotAddr,
        resolveSignature: "adjacent-resolve",
        resolveTxUrl: "https://explorer.solana.com/tx/adjacent-resolve?cluster=devnet",
        settledPrice: "9600000000000",
        priceDecimals: 8,
        winner: "yes",
        status: "resolved",
        preEpoch: 102,
        preRound: 3,
        preCounter: null,
        prePrice: "9490000000000",
        preTimestamp: 1_799_999_990,
        prePushSignature: "adj-pre",
        prePushTxUrl: "https://explorer.solana.com/tx/adj-pre?cluster=devnet",
        postEpoch: 102,
        postRound: 4,
        postCounter: null,
        postPrice: "9600000000000",
        postTimestamp: 1_799_999_993,
        postPushSignature: "adj-post",
        postPushTxUrl: "https://explorer.solana.com/tx/adj-post?cluster=devnet",
        missingCount: null,
        createdAt: nowSec,
      },
      dbPath
    );
    const getAccSpy = vi.fn(async () => null);
    const adj = await healSettlementEvidenceOnDemand({
      marketAddress: marketAdjacent,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
      connectionOverride: {
        rpcEndpoint: "https://api.devnet.solana.com",
        getAccountInfo: getAccSpy,
      } as unknown as Connection,
    });
    expect(adj.found).toBe(true);
    expect(adj.complete).toBe(true);
    expect(adj.healed).toBe(false);
    expect(getAccSpy).not.toHaveBeenCalled();

    // 6) User-created market still marked 'open' in SQLite heals immediately once resolved on-chain
    const freshOpenAddr = addresses[0];
    const freshRow = getServerDb(dbPath)
      .prepare("SELECT id_hex FROM markets WHERE address = ?")
      .get(freshOpenAddr) as { id_hex: string };
    const idBytes = Buffer.from(freshRow.id_hex, "hex");
    const encodeV2Market = (statusByte: number) => {
      const buf = Buffer.alloc(MARKET_ACCOUNT_SIZE_V2);
      Buffer.from(MARKET_DISCRIMINATOR).copy(buf, 0);
      let off = 8;
      buf.writeBigUInt64LE(BigInt(nowSec - 10), off); off += 8; // expiry
      off += 32; // creator
      idBytes.copy(buf, off, 0, 16); off += 16; // id
      buf.writeUInt8(254, off); off += 1; // bump
      off += 32; // yesMint
      off += 32; // noMint
      buf.writeUInt8(statusByte, off); off += 1; // status (0=open, 1=resolved)
      off += 32; // collateralMint
      if (statusByte === 1) {
        buf.writeUInt8(1, off); off += 1; // Some
        buf.writeUInt8(0, off); off += 1; // Yes
      } else {
        buf.writeUInt8(0, off); off += 1; // None
      }
      buf.writeUInt8(253, off); off += 1; // marketCollateralBump
      off += 64; // prediction
      buf.writeBigUInt64LE(BigInt(statusByte === 1 ? nowSec - 5 : 0), off); off += 8; // finishTs
      off += 16; // lZero
      off += 8; // lastAccrualTs
      off += 16; // cumYesPerShare
      off += 16; // cumNoPerShare
      off += 16; // reserveYes
      off += 16; // reserveNo
      off += 16; // totalLpShares
      buf.writeBigInt64LE(BigInt(nowSec - 310), off); off += 8; // startTs
      buf.writeBigInt64LE(BigInt(nowSec - 10), off); off += 8; // endTs
      new PublicKey(FEEDS[0].state).toBuffer().copy(buf, off); off += 32; // ocr2State
      buf.writeBigInt64LE(9_500_000_000_000n, off); off += 8; // threshold
      buf.writeUInt8(8, off); off += 1; // priceDecimals
      buf.writeUInt8(1, off); off += 1; // settleAbove
      buf.writeBigInt64LE(statusByte === 1 ? 9_610_000_000_000n : 0n, off); off += 8; // settledPrice
      buf.writeBigInt64LE(statusByte === 1 ? BigInt(nowSec - 8) : 0n, off); // settledPublishTime
      return buf;
    };

    const pid = new PublicKey(DEFAULT_PROGRAM_ID);
    const freshDigest = Buffer.alloc(32, 3);
    fetchRulingSpy.mockReset().mockResolvedValue({
      pre: {
        configDigest: freshDigest,
        epoch: 103,
        round: 5,
        observationsTimestamp: nowSec - 12,
        median: 9_495_000_000_000n,
        observerCount: 4,
        raw: Buffer.alloc(288),
      },
      post: {
        configDigest: freshDigest,
        epoch: 103,
        round: 6,
        observationsTimestamp: nowSec - 8,
        median: 9_610_000_000_000n,
        observerCount: 4,
        raw: Buffer.alloc(288),
      },
      signature: "fresh-user-market-resolve-sig",
    });
    findPushSpy.mockReset().mockResolvedValue({
      pre: "fresh-pre-push-sig",
      post: "fresh-post-push-sig",
    });
    const freshConn = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getAccountInfo: vi.fn(async (pk: PublicKey) => {
        if (pk.toBase58() === freshOpenAddr) {
          return { owner: pid, data: encodeV2Market(1) };
        }
        return null;
      }),
    } as unknown as Connection;

    const freshHealed = await healSettlementEvidenceOnDemand({
      marketAddress: freshOpenAddr,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
      connectionOverride: freshConn,
    });
    expect(freshHealed.found).toBe(true);
    expect(freshHealed.complete).toBe(true);
    expect(freshHealed.healed).toBe(true);
    expect(freshHealed.evidence?.resolveSignature).toBe("fresh-user-market-resolve-sig");
    expect(freshHealed.evidence?.prePushSignature).toBe("fresh-pre-push-sig");
    expect(freshHealed.evidence?.postPushSignature).toBe("fresh-post-push-sig");
  });

  it("filters losing and voided shares out of summary sumYes/sumNo and applies per-mint floor on void claimTotal", () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 16, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey.toBase58();

    // addresses[0]: open; addresses[12]: resolved yes; addresses[13]: resolved no; addresses[14]: staleBurn
    const openAddr = addresses[0];
    const resolvedYesAddr = addresses[12];
    const resolvedNoAddr = addresses[13];
    const voidAddr = addresses[14];
    db.prepare("UPDATE markets SET status = 'staleBurn', winner = NULL WHERE address = ?").run(voidAddr);

    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, ?, ?, '0', '0', '0', '0', 0, '0', ?)
    `);
    insertPos.run(wallet, openAddr, DEFAULT_PROGRAM_ID, "4000000", "1000000", nowSec);
    // Winning YES (3) + losing NO (5) -> only YES counts in sumYes, claimable = 3
    insertPos.run(wallet, resolvedYesAddr, DEFAULT_PROGRAM_ID, "3000000", "5000000", nowSec);
    // Losing YES (8) + winning NO (2) -> only NO counts in sumNo, claimable = 2
    insertPos.run(wallet, resolvedNoAddr, DEFAULT_PROGRAM_ID, "8000000", "2000000", nowSec);
    // Voided double-odd: yes=2_000_001, no=2_000_001 -> excluded from sumYes/sumNo, claimable = 1_000_000 + 1_000_000 = 2_000_000
    insertPos.run(wallet, voidAddr, DEFAULT_PROGRAM_ID, "2000001", "2000001", nowSec);

    const page = queryWalletPositionsPage({ wallet, programId: DEFAULT_PROGRAM_ID, dbPath });
    expect(page.summary.totalMarkets).toBe(4);
    expect(page.summary.sumYes).toBe(7); // 4 (open) + 3 (resolved yes win)
    expect(page.summary.sumNo).toBe(3); // 1 (open) + 2 (resolved no win)
    expect(page.summary.claimCount).toBe(3);
    expect(page.summary.claimTotal).toBe(7); // 3 + 2 + 2
  });

  it("allows 1.5s post-tx forceRefresh retry while coalescing sub-second duplicate force refreshes", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_400);
      const wallet = Keypair.generate().publicKey.toBase58();
      const getTokenAccountsByOwner = vi.fn(async () => ({ value: [] }));
      const getProgramAccounts = vi.fn(async () => []);
      const fakeConn = {
        rpcEndpoint: "https://api.devnet.solana.com",
        getTokenAccountsByOwner,
        getProgramAccounts,
      } as unknown as Connection;

      await syncWalletPositionsOnDemand({
        wallet,
        programId: DEFAULT_PROGRAM_ID,
        forceRefresh: true,
        dbPath,
        connectionOverride: fakeConn,
      });
      expect(getProgramAccounts).toHaveBeenCalledTimes(1);

      // Duplicate within 500ms is blocked by the 1s cooldown
      vi.advanceTimersByTime(500);
      await syncWalletPositionsOnDemand({
        wallet,
        programId: DEFAULT_PROGRAM_ID,
        forceRefresh: true,
        dbPath,
        connectionOverride: fakeConn,
      });
      expect(getProgramAccounts).toHaveBeenCalledTimes(1);

      // 1500ms retry (1000ms later, total 1500ms) succeeds even across integer-second boundary
      vi.advanceTimersByTime(1000);
      await syncWalletPositionsOnDemand({
        wallet,
        programId: DEFAULT_PROGRAM_ID,
        forceRefresh: true,
        dbPath,
        connectionOverride: fakeConn,
      });
      expect(getProgramAccounts).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backfills only past-48h open v1 markets to windowBurn, keeps in-window v1 and past-48h v2 open, and excludes backfilled voids from claim summary", () => {
    const endTs = 1_800_000_000;
    const atEdge = endTs + 172_800;
    const pastWindow = atEdge + 1;

    // Pure status derivation checks
    expect(deriveIndexedMarketStatus({ status: "open", startTs: null, endTs }, atEdge)).toBe("open");
    expect(deriveIndexedMarketStatus({ status: "open", startTs: null, endTs }, pastWindow)).toBe("windowBurn");
    expect(deriveIndexedMarketStatus({ status: "open", startTs: endTs - 900, endTs }, pastWindow)).toBe("open");

    const addresses = seedMarkets(dbPath, 3, endTs);
    const db = getServerDb(dbPath);
    const v1InWindow = addresses[0];
    const v1PastWindow = addresses[1];
    const v2PastWindow = addresses[2];

    // Configure exact v1/v2 rows
    db.prepare(
      "UPDATE markets SET status = 'open', winner = NULL, finish_ts = 0, start_ts = NULL, expiry = ?, end_ts = ? WHERE address = ?"
    ).run(pastWindow - 1000, pastWindow - 1000, v1InWindow);
    db.prepare(
      "UPDATE markets SET status = 'open', winner = NULL, finish_ts = 0, start_ts = NULL, expiry = ?, end_ts = ? WHERE address = ?"
    ).run(endTs, endTs, v1PastWindow);
    db.prepare(
      "UPDATE markets SET status = 'open', winner = NULL, finish_ts = 0, start_ts = ?, expiry = ?, end_ts = ? WHERE address = ?"
    ).run(endTs - 900, endTs, endTs, v2PastWindow);

    const changed = backfillExpiredV1Markets({ programId: DEFAULT_PROGRAM_ID, nowSec: pastWindow, dbPath });
    expect(changed).toBe(1);

    const statusOf = (addr: string) =>
      (db.prepare("SELECT status FROM markets WHERE address = ?").get(addr) as { status: string }).status;
    expect(statusOf(v1InWindow)).toBe("open");
    expect(statusOf(v1PastWindow)).toBe("windowBurn");
    expect(statusOf(v2PastWindow)).toBe("open");

    // Wallet holding YES/NO/LP on the backfilled v1 market (finish_ts=0) must NOT show claimable funds
    const wallet = Keypair.generate().publicKey.toBase58();
    db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, '4000000', '2000000', '5000000', '0', '0', '0', 0, '0', ?)
    `).run(wallet, v1PastWindow, DEFAULT_PROGRAM_ID, pastWindow);

    const posPage = queryWalletPositionsPage({ wallet, programId: DEFAULT_PROGRAM_ID, dbPath });
    expect(posPage.summary.claimCount).toBe(0);
    expect(posPage.summary.claimTotal).toBe(0);
    expect(posPage.summary.lpUnclaimed).toBe(false);
  });

  it("emits real dynamic feeBps for v2 markets (15m=123, 24h=79 at midpoint) and preserves stored feeBps for v1", () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 3, nowSec);
    const db = getServerDb(dbPath);
    const [m15m, m24h, mV1] = addresses;

    // 15m v2 market at exact midpoint: startTs = now - 450, endTs = now + 450 -> 123 bps
    db.prepare(
      "UPDATE markets SET status = 'open', start_ts = ?, expiry = ?, end_ts = ?, fee_bps = 0 WHERE address = ?"
    ).run(nowSec - 450, nowSec + 450, nowSec + 450, m15m);
    // 24h v2 market at exact midpoint: startTs = now - 43200, endTs = now + 43200 -> 79 bps
    db.prepare(
      "UPDATE markets SET status = 'open', start_ts = ?, expiry = ?, end_ts = ?, fee_bps = 0 WHERE address = ?"
    ).run(nowSec - 43_200, nowSec + 43_200, nowSec + 43_200, m24h);
    // v1 legacy market (start_ts NULL): keeps stored fee_bps = 30
    db.prepare(
      "UPDATE markets SET status = 'open', start_ts = NULL, expiry = ?, end_ts = ?, fee_bps = 30 WHERE address = ?"
    ).run(nowSec + 450, nowSec + 450, mV1);

    const page = queryMarketsPage({
      programId: DEFAULT_PROGRAM_ID,
      section: "live",
      duration: "all",
      page: 1,
      pageSize: 10,
      nowSec,
      dbPath,
    });
    const byAddr = new Map(page.items.map((m) => [m.address, m]));
    expect(byAddr.get(m15m)?.feeBps).toBe(123);
    expect(byAddr.get(m24h)?.feeBps).toBe(79);
    expect(byAddr.get(mV1)?.feeBps).toBe(30);
  });

  it("backfills custom-duration markets into 'other' bucket so bucket totals sum to total count", () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 5, nowSec);
    const db = getServerDb(dbPath);

    // 2m, 15m, 24h, plus two custom-duration markets initially stored with duration_bucket = NULL
    db.prepare("UPDATE markets SET status = 'open', expiry = ?, end_ts = ?, title = ?, duration_bucket = '2m' WHERE address = ?")
      .run(nowSec + 100, nowSec + 100, "BTC/USD at or above opening price in 2 min?", addresses[0]);
    db.prepare("UPDATE markets SET status = 'open', expiry = ?, end_ts = ?, title = ?, duration_bucket = '15m' WHERE address = ?")
      .run(nowSec + 200, nowSec + 200, "ETH/USD at or above opening price in 15 min?", addresses[1]);
    db.prepare("UPDATE markets SET status = 'open', expiry = ?, end_ts = ?, title = ?, duration_bucket = '24h' WHERE address = ?")
      .run(nowSec + 300, nowSec + 300, "SOL/USD at or above opening price in 24 hours?", addresses[2]);
    db.prepare("UPDATE markets SET status = 'open', expiry = ?, end_ts = ?, title = ?, duration_bucket = NULL WHERE address = ?")
      .run(nowSec + 400, nowSec + 400, "LINK/USD above 20 in 1 hour?", addresses[3]);
    db.prepare("UPDATE markets SET status = 'open', expiry = ?, end_ts = ?, title = ?, duration_bucket = NULL WHERE address = ?")
      .run(nowSec + 500, nowSec + 500, "BTC/USD above 95,000 in 10 min?", addresses[4]);

    const all = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", duration: "all", nowSec, dbPath });
    const b2m = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", duration: "2m", nowSec, dbPath });
    const b15m = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", duration: "15m", nowSec, dbPath });
    const b24h = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", duration: "24h", nowSec, dbPath });
    const bOther = queryMarketsPage({ programId: DEFAULT_PROGRAM_ID, section: "live", duration: "other", nowSec, dbPath });

    expect(all.total).toBe(5);
    expect(b2m.total).toBe(1);
    expect(b15m.total).toBe(1);
    expect(b24h.total).toBe(1);
    expect(bOther.total).toBe(2);
    expect(b2m.total + b15m.total + b24h.total + bOther.total).toBe(all.total);
    expect(bOther.items.every((m) => m.durationBucket === "other")).toBe(true);
  });

  it("values open LP pending by market yes_price in summary.sumPending while preserving resolved and voided rules", () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 16, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey.toBase58();

    const openBalanced = addresses[0]; // open, default yes_price = 0.5
    const openSkewed = addresses[1]; // open, update yes_price = 0.8
    const resolvedYes = addresses[12]; // resolved, winner = 'yes'
    const voided = addresses[14]; // update to staleBurn

    db.prepare("UPDATE markets SET yes_price = 0.8, no_price = 0.2 WHERE address = ?").run(openSkewed);
    db.prepare("UPDATE markets SET status = 'staleBurn', winner = NULL WHERE address = ?").run(voided);

    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, '0', '0', '5000000', ?, ?, '0', 0, '0', ?)
    `);
    // Equal 50 YES + 50 NO at P=0.5 -> 50 USDT (half of raw sum 100)
    insertPos.run(wallet, openBalanced, DEFAULT_PROGRAM_ID, "50000000", "50000000", nowSec);
    // Pure 10 YES at P=0.8 -> 8 USDT
    insertPos.run(wallet, openSkewed, DEFAULT_PROGRAM_ID, "10000000", "0", nowSec);
    // Resolved YES winner -> 4 YES counts, 6 NO ignored -> 4 USDT
    insertPos.run(wallet, resolvedYes, DEFAULT_PROGRAM_ID, "4000000", "6000000", nowSec);
    // Voided -> 4/2 + 6/2 = 5 USDT
    insertPos.run(wallet, voided, DEFAULT_PROGRAM_ID, "4000000", "6000000", nowSec);

    const page = queryWalletPositionsPage({ wallet, programId: DEFAULT_PROGRAM_ID, dbPath });
    expect(page.summary.sumPending).toBeCloseTo(67, 4);
  });

  it("gates settled legacy v1 markets (start_ts NULL) to claimable=0 while preserving v2 claimable and idempotent backfill", async () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 16, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey;
    const walletStr = wallet.toBase58();

    const v1ResolvedAddr = addresses[12]; // resolved, winner = 'yes'
    const v2ResolvedAddr = addresses[14]; // resolved, winner = 'yes'
    const v1VoidedAddr = addresses[15]; // convert to on-chain staleBurn v1

    db.prepare("UPDATE markets SET start_ts = NULL WHERE address = ?").run(v1ResolvedAddr);
    db.prepare(
      "UPDATE markets SET start_ts = NULL, status = 'staleBurn', winner = NULL, finish_ts = ? WHERE address = ?"
    ).run(nowSec - 120, v1VoidedAddr);

    // 1. Pre-existing poisoned v1 rows (can_claim=1, claimable_amount>0) + healthy v2 row
    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, ?, '0', ?, '0', '0', ?, ?, '0', ?)
    `);
    insertPos.run(walletStr, v1ResolvedAddr, DEFAULT_PROGRAM_ID, "9720000", "0", "9720000", 1, nowSec);
    insertPos.run(walletStr, v1VoidedAddr, DEFAULT_PROGRAM_ID, "4000000", "2000000", "2000000", 1, nowSec);
    insertPos.run(walletStr, v2ResolvedAddr, DEFAULT_PROGRAM_ID, "5000000", "0", "5000000", 1, nowSec);

    const countV1Claimable = () =>
      (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM wallet_positions wp
             INNER JOIN markets m ON m.address = wp.market_address
             WHERE wp.can_claim = 1 AND (m.start_ts IS NULL OR m.start_ts <= 0)`
          )
          .get() as { cnt: number }
      ).cnt;

    expect(countV1Claimable()).toBe(2);

    // First backfill zeroes both v1 rows, leaves v2 untouched
    const firstChanged = backfillLegacyV1Claimable({ programId: DEFAULT_PROGRAM_ID, nowSec, dbPath });
    expect(firstChanged).toBe(2);
    expect(countV1Claimable()).toBe(0);

    // Second backfill is strictly idempotent (0 rows changed)
    const secondChanged = backfillLegacyV1Claimable({ programId: DEFAULT_PROGRAM_ID, nowSec, dbPath });
    expect(secondChanged).toBe(0);

    const v1Row = db
      .prepare("SELECT claimable_amount, can_claim FROM wallet_positions WHERE wallet = ? AND market_address = ?")
      .get(walletStr, v1ResolvedAddr) as { claimable_amount: string; can_claim: number };
    expect(v1Row).toEqual({ claimable_amount: "0", can_claim: 0 });

    const v2Row = db
      .prepare("SELECT claimable_amount, can_claim FROM wallet_positions WHERE wallet = ? AND market_address = ?")
      .get(walletStr, v2ResolvedAddr) as { claimable_amount: string; can_claim: number };
    expect(v2Row).toEqual({ claimable_amount: "5000000", can_claim: 1 });

    // Summary excludes v1 settled/voided markets (both token claimable and LP) and counts only v2
    const page = queryWalletPositionsPage({ wallet: walletStr, programId: DEFAULT_PROGRAM_ID, dbPath });
    expect(page.summary.claimCount).toBe(1);
    expect(page.summary.claimTotal).toBe(5);
    expect(page.summary.lpUnclaimed).toBe(false);

    // 2. Sync path (syncWalletPositionsOnDemand) writes can_claim=0 for v1 and can_claim=1 for v2
    const v1Mints = db
      .prepare("SELECT yes_mint FROM markets WHERE address = ?")
      .get(v1ResolvedAddr) as { yes_mint: string };
    const v2Mints = db
      .prepare("SELECT yes_mint FROM markets WHERE address = ?")
      .get(v2ResolvedAddr) as { yes_mint: string };

    const makeSplTokenData = (mintStr: string, amount: bigint) => {
      const data = Buffer.alloc(165);
      new PublicKey(mintStr).toBuffer().copy(data, 0);
      wallet.toBuffer().copy(data, 32);
      data.writeBigUInt64LE(amount, 64);
      data.writeUInt8(1, 108); // AccountState.Initialized
      return data;
    };

    const fakeConn = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getTokenAccountsByOwner: vi.fn(async () => ({
        value: [
          {
            pubkey: Keypair.generate().publicKey,
            account: {
              owner: TOKEN_PROGRAM_ID,
              lamports: 2_039_280,
              executable: false,
              rentEpoch: 0,
              data: makeSplTokenData(v1Mints.yes_mint, 9_720_000n),
            },
          },
          {
            pubkey: Keypair.generate().publicKey,
            account: {
              owner: TOKEN_PROGRAM_ID,
              lamports: 2_039_280,
              executable: false,
              rentEpoch: 0,
              data: makeSplTokenData(v2Mints.yes_mint, 5_000_000n),
            },
          },
        ],
      })),
      getProgramAccounts: vi.fn(async () => []),
    } as unknown as Connection;

    delete process.env.VERITAS_DISABLE_ON_DEMAND_SYNC;
    await syncWalletPositionsOnDemand({
      wallet: walletStr,
      programId: DEFAULT_PROGRAM_ID,
      forceRefresh: true,
      dbPath,
      connectionOverride: fakeConn,
    });

    const syncedV1 = db
      .prepare("SELECT claimable_amount, can_claim FROM wallet_positions WHERE wallet = ? AND market_address = ?")
      .get(walletStr, v1ResolvedAddr) as { claimable_amount: string; can_claim: number };
    const syncedV2 = db
      .prepare("SELECT claimable_amount, can_claim FROM wallet_positions WHERE wallet = ? AND market_address = ?")
      .get(walletStr, v2ResolvedAddr) as { claimable_amount: string; can_claim: number };

    expect(syncedV1).toEqual({ claimable_amount: "0", can_claim: 0 });
    expect(syncedV2).toEqual({ claimable_amount: "5000000", can_claim: 1 });
  });

  it("classifies wallet positions into open, claimable, settled, and lpPending while keeping settled v1 out of claimable", () => {
    const nowSec = 1_800_000_000;

    // Pure classification matrix across all 4 server-side groups + P1 v1 guard
    expect(
      classifyWalletPositionRow(
        {
          status: "open",
          winner: null,
          startTs: nowSec - 300,
          endTs: nowSec + 600,
          finishTs: 0,
          yes: 2_000_000n,
          no: 0n,
          lpShares: 0n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: "open", lpPending: false, canClaim: false });

    expect(
      classifyWalletPositionRow(
        {
          status: "resolved",
          winner: "yes",
          startTs: nowSec - 1_800,
          endTs: nowSec - 900,
          finishTs: nowSec - 890,
          yes: 4_000_000n,
          no: 0n,
          lpShares: 0n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: "claimable", lpPending: false, canClaim: true, claimable: 4_000_000n });

    // P1 regression guard: v1 settled market (startTs null) NEVER enters claimable
    expect(
      classifyWalletPositionRow(
        {
          status: "resolved",
          winner: "yes",
          startTs: null,
          endTs: nowSec - 900,
          finishTs: nowSec - 890,
          yes: 9_720_000n,
          no: 0n,
          lpShares: 0n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: "settled", lpPending: false, canClaim: false, claimable: 0n, isLegacyV1: true });

    // Already-claimed finalized row (0 bet, 0 LP) still belongs in settled
    expect(
      classifyWalletPositionRow(
        {
          status: "resolved",
          winner: "yes",
          startTs: nowSec - 1_800,
          endTs: nowSec - 900,
          finishTs: nowSec - 890,
          yes: 0n,
          no: 0n,
          lpShares: 0n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: "settled", lpPending: false, canClaim: false });

    // Derived backfilled v1 void (finishTs=0) -> settled, never claimable
    expect(
      classifyWalletPositionRow(
        {
          status: "open",
          winner: null,
          startTs: null,
          endTs: nowSec - 200_000,
          finishTs: 0,
          yes: 5_000_000n,
          no: 5_000_000n,
          lpShares: 0n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({
      status: "windowBurn",
      betGroup: "settled",
      canClaim: false,
      claimable: 0n,
      isBackfilledVoid: true,
    });

    // Dual membership: open market with both bet + LP enters BOTH open and lpPending
    expect(
      classifyWalletPositionRow(
        {
          status: "open",
          winner: null,
          startTs: nowSec - 300,
          endTs: nowSec + 600,
          finishTs: 0,
          yes: 1_000_000n,
          no: 0n,
          lpShares: 5_000_000n,
          pendingYes: 0n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: "open", lpPending: true });

    // LP-only row (no yes/no bet shares) enters lpPending only, not bet groups
    expect(
      classifyWalletPositionRow(
        {
          status: "resolved",
          winner: "yes",
          startTs: nowSec - 1_800,
          endTs: nowSec - 900,
          finishTs: nowSec - 890,
          yes: 0n,
          no: 0n,
          lpShares: 5_000_000n,
          pendingYes: 250_000n,
          pendingNo: 0n,
        },
        nowSec
      )
    ).toMatchObject({ betGroup: null, lpPending: true });

    // End-to-end DB check via queryWalletPositionsGrouped
    const addresses = seedMarkets(dbPath, 20, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey.toBase58();

    const openBetAndLp = addresses[0]; // open
    const v2ClaimableYes = addresses[12]; // resolved, winner = yes
    const v2SettledLost = addresses[13]; // resolved, winner = no (will hold YES -> lost)
    const v1SettledPoisoned = addresses[14]; // resolved, winner = yes -> set start_ts = NULL
    const v2VoidClaimable = addresses[15]; // set staleBurn + finish_ts > 0
    const v2LpOnlyResolved = addresses[16]; // resolved, winner = yes -> lpShares only

    db.prepare("UPDATE markets SET start_ts = NULL WHERE address = ?").run(v1SettledPoisoned);
    db.prepare(
      "UPDATE markets SET status = 'staleBurn', winner = NULL, finish_ts = ? WHERE address = ?"
    ).run(nowSec - 100, v2VoidClaimable);

    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0', ?)
    `);
    insertPos.run(wallet, openBetAndLp, DEFAULT_PROGRAM_ID, "3000000", "0", "4000000", "100000", "0", "0", 0, nowSec);
    insertPos.run(wallet, v2ClaimableYes, DEFAULT_PROGRAM_ID, "5000000", "0", "0", "0", "0", "5000000", 1, nowSec);
    insertPos.run(wallet, v2SettledLost, DEFAULT_PROGRAM_ID, "2000000", "0", "0", "0", "0", "0", 0, nowSec);
    // Deliberately pre-poisoned v1 settled row with can_claim=1
    insertPos.run(wallet, v1SettledPoisoned, DEFAULT_PROGRAM_ID, "9720000", "0", "0", "0", "0", "9720000", 1, nowSec);
    insertPos.run(wallet, v2VoidClaimable, DEFAULT_PROGRAM_ID, "4000000", "2000000", "0", "0", "0", "3000000", 1, nowSec);
    insertPos.run(wallet, v2LpOnlyResolved, DEFAULT_PROGRAM_ID, "0", "0", "6000000", "0", "500000", "0", 1, nowSec);

    const grouped = queryWalletPositionsGrouped({
      wallet,
      programId: DEFAULT_PROGRAM_ID,
      pageSize: 10,
      nowSec,
      dbPath,
    });

    expect(grouped.groups.open.items.map((i) => i.market.address)).toEqual([openBetAndLp]);
    expect(grouped.groups.claimable.items.map((i) => i.market.address).sort()).toEqual(
      [v2ClaimableYes, v2VoidClaimable].sort()
    );
    expect(grouped.groups.settled.items.map((i) => i.market.address).sort()).toEqual(
      [v2SettledLost, v1SettledPoisoned].sort()
    );
    expect(grouped.groups.lpPending.items.map((i) => i.market.address).sort()).toEqual(
      [openBetAndLp, v2LpOnlyResolved].sort()
    );

    // P1 guarantee: v1 row never appears in claimable and has claimableAmount='0', canClaim=false
    const v1Item = grouped.groups.settled.items.find((i) => i.market.address === v1SettledPoisoned);
    expect(v1Item).toBeDefined();
    expect(v1Item?.canClaim).toBe(false);
    expect(v1Item?.claimableAmount).toBe("0");
    expect(grouped.summary.claimCount).toBe(2);
    expect(grouped.summary.claimTotal).toBe(8); // 5 + 3, excludes v1 9.72
    expect(grouped.summary.lpUnclaimed).toBe(true);
    expect(grouped.summary.sumOpenEst).toBeCloseTo(1.5, 4); // 3 YES * 0.5
  });

  it("supports independent server-side per-group pagination on /api/positions?grouped=1 while preserving flat mode", async () => {
    const nowSec = 1_800_000_000;
    const addresses = seedMarkets(dbPath, 30, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey.toBase58();

    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '0', '0', ?, ?, '0', ?)
    `);

    const tx = db.transaction(() => {
      // 3 open bets (2 of which also have LP)
      for (let i = 0; i < 3; i += 1) {
        insertPos.run(
          wallet,
          addresses[i],
          DEFAULT_PROGRAM_ID,
          "1000000",
          "0",
          i < 2 ? "2000000" : "0",
          "0",
          0,
          nowSec
        );
      }
      // 1 claimable (i = 12, resolved winner = yes -> hold YES)
      insertPos.run(wallet, addresses[12], DEFAULT_PROGRAM_ID, "5000000", "0", "0", "5000000", 1, nowSec);
      // 12 settled (i = 13..24 -> hold losing side so claimable=0)
      for (let i = 13; i < 25; i += 1) {
        const winnerIsYes = i % 2 === 0;
        insertPos.run(
          wallet,
          addresses[i],
          DEFAULT_PROGRAM_ID,
          winnerIsYes ? "0" : "1000000",
          winnerIsYes ? "1000000" : "0",
          "0",
          "0",
          0,
          nowSec
        );
      }
    });
    tx();

    // Grouped page 1 (default pageSize = 10)
    const res1 = await getPositionsApi(
      new Request(`http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&grouped=1`)
    );
    expect(res1.status).toBe(200);
    const json1 = await res1.json();
    expect(json1.groups.open.total).toBe(3);
    expect(json1.groups.open.items).toHaveLength(3);
    expect(json1.groups.open.totalPages).toBe(1);
    expect(json1.groups.claimable.total).toBe(1);
    expect(json1.groups.lpPending.total).toBe(2);
    expect(json1.groups.settled.total).toBe(12);
    expect(json1.groups.settled.page).toBe(1);
    expect(json1.groups.settled.totalPages).toBe(2);
    expect(json1.groups.settled.hasMore).toBe(true);
    expect(json1.groups.settled.items).toHaveLength(10);
    // Intra-group ordering preserved (expiry DESC)
    expect(json1.groups.settled.items[0].market.expiry).toBeGreaterThan(
      json1.groups.settled.items[1].market.expiry
    );

    // Flip only settledPage=2 while open stays at page 1
    const res2 = await getPositionsApi(
      new Request(
        `http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&grouped=1&settledPage=2&openPage=1`
      )
    );
    expect(res2.status).toBe(200);
    const json2 = await res2.json();
    expect(json2.groups.settled.page).toBe(2);
    expect(json2.groups.settled.items).toHaveLength(2);
    expect(json2.groups.settled.hasMore).toBe(false);
    expect(json2.groups.open.page).toBe(1);
    expect(json2.groups.open.items).toHaveLength(3);

    const p1Ids = new Set(json1.groups.settled.items.map((x: { market: { address: string } }) => x.market.address));
    const p2Ids = json2.groups.settled.items.map((x: { market: { address: string } }) => x.market.address);
    for (const id of p2Ids) {
      expect(p1Ids.has(id)).toBe(false);
    }

    // Out-of-range page clamps cleanly to last page
    const resClamp = await getPositionsApi(
      new Request(
        `http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&grouped=1&settledPage=99`
      )
    );
    expect(resClamp.status).toBe(200);
    const jsonClamp = await resClamp.json();
    expect(jsonClamp.groups.settled.page).toBe(2);
    expect(jsonClamp.groups.settled.items).toHaveLength(2);

    // Malformed page param rejected with 400
    const resBad = await getPositionsApi(
      new Request(
        `http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&grouped=1&settledPage=abc`
      )
    );
    expect(resBad.status).toBe(400);

    // Flat mode (without grouped param) remains backwards compatible
    const resFlat = await getPositionsApi(
      new Request(
        `http://localhost/api/positions?wallet=${wallet}&programId=${DEFAULT_PROGRAM_ID}&page=1&pageSize=10`
      )
    );
    expect(resFlat.status).toBe(200);
    const jsonFlat = await resFlat.json();
    expect(jsonFlat.groups).toBeUndefined();
    expect(jsonFlat.items).toHaveLength(10);
    expect(jsonFlat.total).toBe(16);
    expect(jsonFlat.hasMore).toBe(true);
  });

  it("问题二：syncWalletPositionsOnDemand 在有在途同步时优先等待其落库，并发请求不会绕过在途任务读到旧的 2 条待领取", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addresses = seedMarkets(dbPath, 16, nowSec);
    const db = getServerDb(dbPath);
    const wallet = Keypair.generate().publicKey;
    const walletStr = wallet.toBase58();

    // Two resolved YES-winner markets (addresses[12] and addresses[14])
    const marketA = addresses[12];
    const marketB = addresses[14];
    const insertPos = db.prepare(`
      INSERT INTO wallet_positions (
        wallet, market_address, program_id, yes_amount, no_amount, lp_shares,
        pending_yes, pending_no, claimable_amount, can_claim, collateral_amount, updated_at
      ) VALUES (?, ?, ?, '5000000', '0', '0', '0', '0', '5000000', 1, '0', ?)
    `);
    insertPos.run(walletStr, marketA, DEFAULT_PROGRAM_ID, nowSec - 5);
    insertPos.run(walletStr, marketB, DEFAULT_PROGRAM_ID, nowSec - 5);
    db.prepare(
      "INSERT INTO wallet_sync_state (wallet, program_id, synced_at) VALUES (?, ?, ?)"
    ).run(walletStr, DEFAULT_PROGRAM_ID, nowSec - 5);

    const bMint = (
      db.prepare("SELECT yes_mint FROM markets WHERE address = ?").get(marketB) as { yes_mint: string }
    ).yes_mint;
    const makeSplData = (mintStr: string, amount: bigint) => {
      const data = Buffer.alloc(165);
      new PublicKey(mintStr).toBuffer().copy(data, 0);
      wallet.toBuffer().copy(data, 32);
      data.writeBigUInt64LE(amount, 64);
      data.writeUInt8(1, 108);
      return data;
    };

    // Market A was just redeemed on-chain -> RPC returns only Market B (1 claimable)
    let releaseRpc!: () => void;
    const rpcGate = new Promise<void>((resolve) => {
      releaseRpc = resolve;
    });
    const getProgramAccounts = vi.fn(async () => {
      await rpcGate;
      return [];
    });
    const fakeConn = {
      rpcEndpoint: "https://api.devnet.solana.com",
      getTokenAccountsByOwner: vi.fn(async () => ({
        value: [
          {
            pubkey: Keypair.generate().publicKey,
            account: {
              owner: TOKEN_PROGRAM_ID,
              lamports: 2_039_280,
              executable: false,
              rentEpoch: 0,
              data: makeSplData(bMint, 5_000_000n),
            },
          },
        ],
      })),
      getProgramAccounts,
    } as unknown as Connection;

    delete process.env.VERITAS_DISABLE_ON_DEMAND_SYNC;

    // Request 1 starts forceRefresh sync (in-flight)
    const p1 = syncWalletPositionsOnDemand({
      wallet: walletStr,
      programId: DEFAULT_PROGRAM_ID,
      forceRefresh: true,
      dbPath,
      connectionOverride: fakeConn,
    });

    // While p1 is still in-flight, p2 (within 30s TTL) and p3 (within 1s cooldown) arrive
    let p2ResolvedEarly = false;
    let p3ResolvedEarly = false;
    const p2 = syncWalletPositionsOnDemand({
      wallet: walletStr,
      programId: DEFAULT_PROGRAM_ID,
      forceRefresh: false,
      dbPath,
      connectionOverride: fakeConn,
    }).then((r) => {
      p2ResolvedEarly = true;
      return r;
    });
    const p3 = syncWalletPositionsOnDemand({
      wallet: walletStr,
      programId: DEFAULT_PROGRAM_ID,
      forceRefresh: true,
      dbPath,
      connectionOverride: fakeConn,
    }).then((r) => {
      p3ResolvedEarly = true;
      return r;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(p2ResolvedEarly).toBe(false);
    expect(p3ResolvedEarly).toBe(false);

    // Release RPC -> all three resolve together after DB commits the true 1-claimable state
    releaseRpc();
    await Promise.all([p1, p2, p3]);
    expect(getProgramAccounts).toHaveBeenCalledTimes(1);

    const grouped = queryWalletPositionsGrouped({
      wallet: walletStr,
      programId: DEFAULT_PROGRAM_ID,
      dbPath,
    });
    expect(grouped.groups.claimable.total).toBe(1);
    expect(grouped.groups.claimable.items[0].market.address).toBe(marketB);
  });
});
