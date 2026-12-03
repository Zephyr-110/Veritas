"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Keypair } = require("@solana/web3.js");
const {
  armHardTimeout,
  resolveWatchHardTimeoutMs,
  acquireWatchSlot,
  sendAndConfirmResolveTx,
  runWatch,
  findStraddlingReports,
  extractOcr2Instructions,
  formatDurationSec,
  SELF_SETTLE_SLOT_PREFIX,
  WATCH_SLOT_PREFIX,
  DEFAULT_SELF_SETTLE_SLOTS,
  DEFAULT_WATCH_HARD_TIMEOUT_MS,
} = require("./settle");
const { WATCH_AFTER_SEC, WATCH_MAX_SLOTS, tryLock } = require("./sandbox/expiry-watch");
const {
  MAX_SIGNATURE_PAGES,
  fetchRulingForMarket,
  findPushSignaturesForRuling,
} = require("./index-markets");

const SETTLE_PATH = path.resolve(__dirname, "settle.js");

function releaseLock(rel) {
  if (typeof rel !== "function") return Promise.resolve();
  const ret = rel();
  if (ret && typeof ret.once === "function") {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 50);
      timer.unref?.();
      ret.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return Promise.resolve();
}

test("armHardTimeout enforces hard timeouts in both normal and --watch modes and supports disarm", async () => {
  let watchFired = 0;
  const watchLogs = [];
  armHardTimeout({
    isWatch: true,
    timeoutMs: 25,
    log: (m) => watchLogs.push(m),
    onTimeout: () => {
      watchFired += 1;
    },
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(watchFired, 1);
  assert.ok(watchLogs.some((m) => m.includes("[watch] hard timeout exceeded")));

  let disarmedWatchFired = false;
  const disarmWatch = armHardTimeout({
    isWatch: true,
    timeoutMs: 40,
    log: () => {},
    onTimeout: () => {
      disarmedWatchFired = true;
    },
  });
  disarmWatch();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(disarmedWatchFired, false);

  let disarmedFired = false;
  const disarmEarly = armHardTimeout({
    isWatch: false,
    timeoutMs: 40,
    log: () => {},
    onTimeout: () => {
      disarmedFired = true;
    },
  });
  disarmEarly();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(disarmedFired, false);

  let normalFired = 0;
  const normalLogs = [];
  armHardTimeout({
    isWatch: false,
    timeoutMs: 25,
    log: (m) => normalLogs.push(m),
    onTimeout: () => {
      normalFired += 1;
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(normalFired, 1);
  assert.ok(normalLogs.some((m) => m.includes("[settle] hard timeout exceeded")));
});

test("resolveWatchHardTimeoutMs bounds watch lifetime cleanly around endTs + WATCH_AFTER_SEC", () => {
  const nowSec = 1_800_000_000;
  assert.equal(resolveWatchHardTimeoutMs(null, nowSec * 1000), DEFAULT_WATCH_HARD_TIMEOUT_MS);
  // 150s pre-expiry lead -> 150 + WATCH_AFTER_SEC(60) + 45 = 255s
  assert.equal(
    resolveWatchHardTimeoutMs(nowSec + 150, nowSec * 1000),
    (150 + WATCH_AFTER_SEC + 45) * 1000
  );
  // Already past window -> floored at 60s
  assert.equal(resolveWatchHardTimeoutMs(nowSec - 200, nowSec * 1000), 60_000);
  // Far future -> capped at DEFAULT_WATCH_HARD_TIMEOUT_MS
  assert.equal(resolveWatchHardTimeoutMs(nowSec + 900, nowSec * 1000), DEFAULT_WATCH_HARD_TIMEOUT_MS);
});

test("acquireWatchSlot supports WATCH_MAX_SLOTS (4) concurrent expiry watchers", async (t) => {
  assert.equal(WATCH_MAX_SLOTS, 4);
  const held = [];
  t.after(async () => {
    for (const rel of held) await releaseLock(rel);
  });
  for (let i = 0; i < WATCH_MAX_SLOTS; i += 1) {
    const rel = await acquireWatchSlot(WATCH_MAX_SLOTS);
    assert.ok(rel, `expected slot ${WATCH_SLOT_PREFIX}${i}`);
    held.push(rel);
  }
  assert.equal(await acquireWatchSlot(WATCH_MAX_SLOTS), null);
});

test("sendAndConfirmResolveTx confirms via HTTP polling without opening WebSocket confirmTransaction", async () => {
  const { SystemProgram, Transaction } = require("@solana/web3.js");
  const payer = Keypair.generate();
  let sendCount = 0;
  let statusChecks = 0;
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: payer.publicKey,
      lamports: 0,
    })
  );
  const conn = {
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 999,
    }),
    sendRawTransaction: async () => {
      sendCount += 1;
      return "sig-resolve-http";
    },
    confirmTransaction: () => assert.fail("must not call WS confirmTransaction"),
    getSignatureStatuses: async () => {
      statusChecks += 1;
      return { value: [{ err: null, confirmationStatus: "confirmed" }] };
    },
  };
  const sig = await sendAndConfirmResolveTx(conn, tx, payer);
  assert.equal(sig, "sig-resolve-http");
  assert.equal(sendCount, 1);
  assert.equal(statusChecks, 1);
});

test("settle.js --watch exits non-zero when watch hard timeout is exceeded", async (t) => {
  const preloadPath = path.join(os.tmpdir(), `veritas-hang-watch-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(
    preloadPath,
    `globalThis.fetch = () => new Promise(() => {});\n`,
    "utf8"
  );
  t.after(() => {
    if (fs.existsSync(preloadPath)) fs.unlinkSync(preloadPath);
  });

  const marketPk = Keypair.generate().publicKey.toBase58();
  const feedPk = Keypair.generate().publicKey.toBase58();
  const startedAt = Date.now();
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-r", preloadPath, SETTLE_PATH, marketPk, "--watch", feedPk, "--dry-run", "--rpc", "http://127.0.0.1:8899"],
      {
        env: {
          ...process.env,
          SETTLE_WATCH_HARD_TIMEOUT_MS: "250",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });

  assert.notEqual(res.code, 0);
  assert.ok(res.elapsedMs < 5000, `expected quick exit, took ${res.elapsedMs}ms`);
  assert.match(res.stderr + res.stdout, /\[watch\] hard timeout exceeded/);
});

test("runWatch initial fetch captures straddling pair past >4 clutter signatures and resolves via snapshot certification on skipped round", async (t) => {
  const { AnchorProvider, Program, Wallet } = require("@coral-xyz/anchor");
  const { PublicKey } = require("@solana/web3.js");
  const idl = require("../app/src/idl/prediction_market.json");

  const fixturesDir = path.join(__dirname, "..", "programs", "prediction_market", "tests", "fixtures");
  const preRaw = fs.readFileSync(path.join(fixturesDir, "e7190799_r6.bin"));
  const postRaw = fs.readFileSync(path.join(fixturesDir, "e7190800_r2.bin")); // non-adjacent (skipped r1)
  const digest = preRaw.subarray(1, 33);
  const preTs = preRaw.readUInt32BE(1 + 96);
  const postTs = postRaw.readUInt32BE(1 + 96);
  const endTs = postTs; // preTs < endTs <= postTs and postTs - endTs === 0 <= MAX_SETTLE_DELAY

  // Build synthetic OCR2 state (f=1, rMax=6, matching digest)
  const ocr2StateData = Buffer.alloc(6920);
  ocr2StateData.set([216, 146, 107, 94, 104, 75, 182, 177], 0);
  ocr2StateData[272] = 1; // f = 1
  ocr2StateData[273] = 2; // round
  ocr2StateData.writeUInt32LE(7190800, 276); // epoch
  digest.copy(ocr2StateData, 320);
  const offchainCfg = Buffer.from([0x30, 0x06]); // protobuf field 6 varint = 6 (rMax)
  offchainCfg.copy(ocr2StateData, 376);
  ocr2StateData.writeBigUInt64LE(BigInt(offchainCfg.length), 376 + 4096);

  // Build synthetic MarketSnapshot certifying (7190799, 6) -> (7190800, 2) with counter+1
  const snapBuf = Buffer.alloc(12 + 2 * 33 + 1);
  snapBuf.set([107, 32, 221, 188, 130, 114, 104, 28], 0);
  snapBuf.writeUInt32LE(2, 8);
  // entry 0: pre
  snapBuf.writeUInt32LE(7190799, 12);
  snapBuf.writeUInt8(6, 16);
  snapBuf.writeUInt32LE(100, 17);
  snapBuf.writeBigInt64LE(BigInt(preTs), 37);
  // entry 1: post (counter = 101 === 100 + 1)
  snapBuf.writeUInt32LE(7190800, 45);
  snapBuf.writeUInt8(2, 49);
  snapBuf.writeUInt32LE(101, 50);
  snapBuf.writeBigInt64LE(BigInt(postTs), 70);

  const ocr2ProgramId = new PublicKey("cjg3oHmg9uuPsP8D6g29NWvhySJkdYdAo9D25PRbKXJ");
  const makeOcr2Tx = (raw) => ({
    transaction: {
      message: {
        getAccountKeys: () => ({ get: (i) => (i === 0 ? ocr2ProgramId : PublicKey.default) }),
        compiledInstructions: [{ programIdIndex: 0, data: raw }],
      },
    },
    meta: { innerInstructions: [] },
  });
  const emptyTx = {
    transaction: {
      message: {
        getAccountKeys: () => ({ get: () => PublicKey.default }),
        compiledInstructions: [],
      },
    },
    meta: { innerInstructions: [] },
  };

  const marketPk = Keypair.generate().publicKey;
  const feedPk = Keypair.generate().publicKey;
  const ocr2StatePk = Keypair.generate().publicKey;
  const payer = Keypair.generate();
  const programId = new PublicKey(idl.address);
  const [snapshotPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("snapshot"), marketPk.toBuffer()],
    programId
  );

  // Mock Date.now at endTs + 4s so runWatch starts immediately after expiry.
  t.mock.method(Date, "now", () => (endTs + 4) * 1000);

  let requestedInitialLimit = null;
  let submittedSnapshotKey = null;
  let sendCount = 0;

  // 5 non-OCR2 clutter signatures (e.g. take_snapshot) precede pre & post — old limit=4 would miss both!
  const sigList = [
    { signature: "clutter-1", err: null, blockTime: endTs + 3 },
    { signature: "clutter-2", err: null, blockTime: endTs + 3 },
    { signature: "clutter-3", err: null, blockTime: endTs + 2 },
    { signature: "clutter-4", err: null, blockTime: endTs + 2 },
    { signature: "clutter-5", err: null, blockTime: endTs + 1 },
    { signature: "sig-post", err: null, blockTime: postTs },
    { signature: "sig-pre", err: null, blockTime: preTs },
  ];
  const txMap = {
    "sig-pre": makeOcr2Tx(preRaw),
    "sig-post": makeOcr2Tx(postRaw),
  };

  const feedHead = Buffer.alloc(232);
  feedHead.writeUInt32LE(101, 143);

  const connection = {
    getAccountInfo: async (pk) => {
      if (pk.equals(ocr2StatePk)) return { data: ocr2StateData };
      if (pk.equals(snapshotPda)) return { data: snapBuf };
      if (pk.equals(marketPk)) {
        // Return resolved v2 market buffer so confirmation finishes immediately
        const mBuf = Buffer.alloc(415);
        mBuf.set([219, 190, 213, 55, 0, 227, 198, 154], 0);
        mBuf.writeBigUInt64LE(BigInt(endTs), 8);
        mBuf[129] = 1; // status = resolved
        mBuf[162] = 1; // winner = Some(Yes)
        mBuf[163] = 0;
        mBuf.writeBigUInt64LE(BigInt(endTs + 5), 229); // finishTs
        mBuf.writeBigInt64LE(BigInt(endTs - 900), 319); // startTs
        mBuf.writeBigInt64LE(BigInt(endTs), 327); // endTs
        return { data: mBuf };
      }
      return null;
    },
    getMultipleAccountsInfo: async () => [{ data: feedHead }, { data: ocr2StateData }],
    getSignaturesForAddress: async (_addr, opts) => {
      if (!opts.until) {
        requestedInitialLimit = opts.limit;
        return sigList.slice(0, opts.limit);
      }
      return [];
    },
    getTransaction: async (sig) => txMap[sig] || emptyTx,
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 999,
    }),
    sendRawTransaction: async (bytes) => {
      const { Transaction } = require("@solana/web3.js");
      const parsed = Transaction.from(bytes);
      const resolveIx = parsed.instructions.at(-1);
      submittedSnapshotKey = resolveIx.keys[2].pubkey;
      sendCount += 1;
      return "sig-resolved-snap";
    },
    getSignatureStatuses: async () => ({
      value: [{ err: null, confirmationStatus: "confirmed" }],
    }),
  };

  const program = new Program(idl, new AnchorProvider(connection, new Wallet(payer), {}));
  await runWatch(
    connection,
    program,
    payer,
    marketPk,
    { endTs, ocr2State: ocr2StatePk },
    { feed: feedPk, dryRun: false },
    null
  );

  assert.ok(requestedInitialLimit >= 20, `expected expanded initial limit, got ${requestedInitialLimit}`);
  assert.equal(sendCount, 1);
  assert.ok(submittedSnapshotKey && submittedSnapshotKey.equals(snapshotPda), "must pass snapshot PDA for certified pair");
});

test("ordinary settle.js exits non-zero with timeout marker when hard timeout is exceeded", async (t) => {
  const preloadPath = path.join(os.tmpdir(), `veritas-hang-fetch-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(
    preloadPath,
    `globalThis.fetch = () => new Promise(() => {});\n`,
    "utf8"
  );
  t.after(() => {
    if (fs.existsSync(preloadPath)) fs.unlinkSync(preloadPath);
  });

  const marketPk = Keypair.generate().publicKey.toBase58();
  const startedAt = Date.now();
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-r", preloadPath, SETTLE_PATH, marketPk, "--dry-run", "--rpc", "http://127.0.0.1:8899"],
      {
        env: {
          ...process.env,
          SETTLE_HARD_TIMEOUT_MS: "250",
          SETTLE_RPC_TIMEOUT_MS: "10000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });

  assert.notEqual(res.code, 0);
  assert.ok(res.elapsedMs < 5000, `expected quick exit, took ${res.elapsedMs}ms`);
  assert.match(res.stderr + res.stdout, /hard timeout exceeded/);
});

test("settle.js --self-settle exits cleanly without hitting RPC when all slots are held", async (t) => {
  const held = [];
  t.after(async () => {
    for (const rel of held) await releaseLock(rel);
  });
  for (let i = 0; i < DEFAULT_SELF_SETTLE_SLOTS; i += 1) {
    const rel = await tryLock(`${SELF_SETTLE_SLOT_PREFIX}${i}`);
    assert.ok(rel, `expected to acquire ${SELF_SETTLE_SLOT_PREFIX}${i}`);
    held.push(rel);
  }

  const marketPk = Keypair.generate().publicKey.toBase58();
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [SETTLE_PATH, marketPk, "--self-settle", "--rpc", "http://127.0.0.1:1"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /self-settle slots busy/);
});

test("index-markets caps signature pagination at MAX_SIGNATURE_PAGES (20)", async () => {
  assert.equal(MAX_SIGNATURE_PAGES, 20);
  const marketPk = Keypair.generate().publicKey.toBase58();
  const ocr2Pk = Keypair.generate().publicKey.toBase58();
  const feedPk = Keypair.generate().publicKey;
  const finishTs = 1_800_000_000;

  let rulingPages = 0;
  const rulingConn = {
    getSignaturesForAddress: async () => {
      rulingPages += 1;
      return Array.from({ length: 100 }, (_, i) => ({
        signature: `r-${rulingPages}-${i}`,
        err: null,
        blockTime: finishTs + 100,
      }));
    },
  };
  const ruling = await fetchRulingForMarket(rulingConn, Keypair.generate().publicKey, {
    address: marketPk,
    ocr2_state: ocr2Pk,
    finish_ts: finishTs,
    end_ts: finishTs - 5,
    settled_publish_time: finishTs - 2,
    settled_price: "9500000000000",
  });
  assert.equal(ruling, null);
  assert.equal(rulingPages, MAX_SIGNATURE_PAGES);

  let pushPages = 0;
  const pushConn = {
    getSignaturesForAddress: async () => {
      pushPages += 1;
      return Array.from({ length: 250 }, (_, i) => ({
        signature: `p-${pushPages}-${i}`,
        err: null,
        blockTime: finishTs + 200,
      }));
    },
  };
  const pushes = await findPushSignaturesForRuling(pushConn, feedPk, {
    signature: "resolve-sig",
    pre: { observationsTimestamp: finishTs - 10, configDigest: Buffer.alloc(32) },
    post: { observationsTimestamp: finishTs - 2, configDigest: Buffer.alloc(32) },
  });
  assert.deepEqual(pushes, {});
  assert.equal(pushPages, MAX_SIGNATURE_PAGES);
});

function buildSyntheticOcr2State(digest, { f = 1, rMax = 6 } = {}) {
  const buf = Buffer.alloc(6920);
  buf.set([216, 146, 107, 94, 104, 75, 182, 177], 0);
  buf[272] = f;
  digest.copy(buf, 320);
  const offchainCfg = Buffer.from([0x30, rMax]);
  offchainCfg.copy(buf, 376);
  buf.writeBigUInt64LE(BigInt(offchainCfg.length), 376 + 4096);
  return buf;
}

function buildSyntheticTransmit(digest, { epoch, round, ts, median = 100_00000000n, f = 1 }) {
  const raw = Buffer.alloc(1 + 96 + 61 + (f + 1) * 65);
  digest.copy(raw, 1);
  raw.writeUInt32BE(epoch, 1 + 59);
  raw[1 + 63] = round;
  const reportOff = 1 + 96;
  raw.writeUInt32BE(ts, reportOff);
  raw[reportOff + 4] = f + 3;
  raw.writeBigInt64BE(median >> 64n, reportOff + 37);
  raw.writeBigUInt64BE(BigInt.asUintN(64, median), reportOff + 45);
  return raw;
}

function makeRawJsonOcr2Tx(sig, rawBytes, { blockTime, err = null, inner = false } = {}) {
  const { utils } = require("@coral-xyz/anchor");
  const encoded = utils.bytes.bs58.encode(rawBytes);
  const ocr2Pid = "cjg3oHmg9uuPsP8D6g29NWvhySJkdYdAo9D25PRbKXJ";
  return {
    slot: 500_000_000,
    blockTime,
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [ocr2Pid, "11111111111111111111111111111111"],
        instructions: inner ? [] : [{ programIdIndex: 0, accounts: [1], data: encoded }],
      },
    },
    meta: {
      err,
      innerInstructions: inner
        ? [{ index: 0, instructions: [{ programIdIndex: 0, accounts: [1], data: encoded }] }]
        : [],
    },
  };
}

test("findStraddlingReports uses expiry-anchored getTransactionsForAddress across multiple pages for >24h expired markets", async () => {
  const digest = Buffer.alloc(32, 7);
  const ocr2StatePk = Keypair.generate().publicKey;
  const stateData = buildSyntheticOcr2State(digest, { f: 1, rMax: 6 });
  // Market expired 40 hours ago
  const endTs = Math.floor(Date.now() / 1000) - 40 * 3600;
  const preRaw = buildSyntheticTransmit(digest, { epoch: 7200000, round: 6, ts: endTs - 3 });
  const postRaw = buildSyntheticTransmit(digest, { epoch: 7200001, round: 1, ts: endTs + 2 });

  const calls = [];
  const conn = {
    getAccountInfo: async () => ({ data: stateData }),
    getSignaturesForAddress: () => assert.fail("must not fall back to getSignaturesForAddress when anchored lookup succeeds"),
    _rpcRequest: async (method, params) => {
      assert.equal(method, "getTransactionsForAddress");
      const [addr, opts] = params;
      assert.equal(addr, ocr2StatePk.toBase58());
      calls.push(opts);
      // Simulate Helius returning < limit items on page 1 with a paginationToken for page 2
      if (!opts.paginationToken) {
        return {
          result: {
            data: [makeRawJsonOcr2Tx("sig-pre-failed", preRaw, { blockTime: endTs - 2, err: { Custom: 6003 } })],
            paginationToken: "page-2-token",
          },
        };
      }
      return {
        result: {
          data: [
            makeRawJsonOcr2Tx("sig-pre-ok", preRaw, { blockTime: endTs - 2, err: null }),
            makeRawJsonOcr2Tx("sig-post-ok", postRaw, { blockTime: endTs + 3, err: null, inner: true }),
          ],
          paginationToken: null,
        },
      };
    },
  };

  const found = await findStraddlingReports(conn, ocr2StatePk, endTs, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].filters.blockTime.gte, endTs - 30);
  assert.equal(calls[0].filters.blockTime.lte, endTs + 30);
  assert.equal(found.pre.epoch, 7200000);
  assert.equal(found.pre.round, 6);
  assert.equal(found.pre.pushSignature, "sig-pre-ok");
  assert.equal(found.post.epoch, 7200001);
  assert.equal(found.post.round, 1);
  assert.equal(found.post.pushSignature, "sig-post-ok");
  assert.equal(found.adjacent, true);
});

test("findStraddlingReports expands outward to wide anchored window when post report is delayed >120s", async () => {
  const digest = Buffer.alloc(32, 9);
  const ocr2StatePk = Keypair.generate().publicKey;
  const stateData = buildSyntheticOcr2State(digest, { f: 1, rMax: 6 });
  const endTs = Math.floor(Date.now() / 1000) - 30 * 3600;
  const preRaw = buildSyntheticTransmit(digest, { epoch: 7201000, round: 3, ts: endTs - 4 });
  const postRaw = buildSyntheticTransmit(digest, { epoch: 7201000, round: 4, ts: endTs + 300 });

  const windows = [];
  const conn = {
    getAccountInfo: async () => ({ data: stateData }),
    _rpcRequest: async (_method, [, opts]) => {
      const { gte, lte } = opts.filters.blockTime;
      windows.push([gte - endTs, lte - endTs, opts.sortOrder]);
      const txs = [];
      if (gte <= endTs - 4 && lte >= endTs - 4) {
        txs.push(makeRawJsonOcr2Tx("sig-pre", preRaw, { blockTime: endTs - 4 }));
      }
      if (gte <= endTs + 300 && lte >= endTs + 300) {
        txs.push(makeRawJsonOcr2Tx("sig-post", postRaw, { blockTime: endTs + 300 }));
      }
      return { result: { data: txs, paginationToken: null } };
    },
  };

  const found = await findStraddlingReports(conn, ocr2StatePk, endTs, null);
  assert.equal(found.pre.round, 3);
  assert.equal(found.post.round, 4);
  assert.equal(found.post.observationsTimestamp, endTs + 300);
  assert.ok(windows.some(([a, b]) => a === 121 && b === 3600));
});

test("findStraddlingReports reports searched window and nearest pre/post on unwitnessed epoch gap instead of misleading history error", async () => {
  const digest = Buffer.alloc(32, 3);
  const ocr2StatePk = Keypair.generate().publicKey;
  const stateData = buildSyntheticOcr2State(digest, { f: 1, rMax: 6 });
  const endTs = Math.floor(Date.now() / 1000) - 35 * 3600;
  const preRaw = buildSyntheticTransmit(digest, { epoch: 7244008, round: 6, ts: endTs - 2 });
  // Epoch 7244009 skipped completely
  const postRaw = buildSyntheticTransmit(digest, { epoch: 7244010, round: 1, ts: endTs + 9 });

  const conn = {
    getAccountInfo: async () => ({ data: stateData }),
    _rpcRequest: async (_method, [, opts]) => {
      const { gte, lte } = opts.filters.blockTime;
      const txs = [];
      if (gte <= endTs - 2 && lte >= endTs - 2) {
        txs.push(makeRawJsonOcr2Tx("sig-pre", preRaw, { blockTime: endTs - 1 }));
      }
      if (gte <= endTs + 10 && lte >= endTs + 10) {
        txs.push(makeRawJsonOcr2Tx("sig-post", postRaw, { blockTime: endTs + 10 }));
      }
      return { result: { data: txs, paginationToken: null } };
    },
  };

  await assert.rejects(
    () => findStraddlingReports(conn, ocr2StatePk, endTs, { entries: [] }),
    (err) => {
      assert.match(err.message, /searched anchored window/i);
      assert.match(err.message, /4\.0m span/);
      assert.match(err.message, /nearest pre=7244008\/6@-2s, post=7244010\/1@\+9s/);
      assert.doesNotMatch(err.message, /No post-expiry Chainlink OCR2 report found in RPC history/);
      return true;
    }
  );
});

test("findStraddlingReports falls back cleanly on -32601 and reports actual lookback duration when signature scan stops before expiry", async () => {
  const digest = Buffer.alloc(32, 5);
  const ocr2StatePk = Keypair.generate().publicKey;
  const stateData = buildSyntheticOcr2State(digest, { f: 1, rMax: 6 });
  const nowSec = Math.floor(Date.now() / 1000);
  const endTs = nowSec - 30 * 3600; // 30h ago
  let pageCount = 0;

  const conn = {
    getAccountInfo: async () => ({ data: stateData }),
    _rpcRequest: async () => ({ error: { code: -32601, message: "Method not found" } }),
    getSignaturesForAddress: async (_addr, opts) => {
      pageCount += 1;
      const limit = opts.limit || 500;
      // Each page covers ~1000s (so 20 pages cover ~5.56h, never reaching 30h ago)
      const baseTs = nowSec - (pageCount - 1) * 1000;
      return Array.from({ length: limit }, (_, i) => ({
        signature: `sig-${pageCount}-${i}`,
        blockTime: baseTs - Math.floor((i * 1000) / limit),
        err: null,
      }));
    },
  };

  await assert.rejects(
    () => findStraddlingReports(conn, ocr2StatePk, endTs, null),
    (err) => {
      assert.equal(pageCount, 20);
      assert.match(err.message, /20 pages, 10000 signatures/);
      assert.match(err.message, /lookback 5\.6h/);
      assert.match(err.message, /before reaching market expiry/);
      assert.match(err.message, /still 24\.\dh older/);
      assert.doesNotMatch(err.message, /No post-expiry Chainlink OCR2 report found in RPC history/);
      return true;
    }
  );
  assert.equal(formatDurationSec(45), "45s");
  assert.equal(formatDurationSec(600), "10.0m");
  assert.equal(formatDurationSec(19800), "5.5h");
  assert.deepEqual(extractOcr2Instructions(null), []);
});
