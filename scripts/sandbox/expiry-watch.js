"use strict";

const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const WAKE_SEC = 10;
const WATCH_AFTER_SEC = 60; // Allows time for confirmed transaction history, 429 recovery, and confirmation.
const WATCH_LOOKAHEAD_SEC = 180; // Covers 6-slot grid spacing (150s) across multiple 1-minute keeper ticks.
const WATCH_SPAWN_GRACE_SEC = 25; // Newly expired markets within this grace spawn --watch; older ones use --self-settle.
const WATCH_MAX_WAIT_MS = (WATCH_LOOKAHEAD_SEC + 15) * 1000;
const WATCH_MAX_SLOTS = 4;
const MAX_SETTLE_DELAY = 10; // programs/prediction_market/src/constants.rs

// Shared by cron invocations and settle-all's settle.js. The kernel releases the
// Linux abstract socket / Windows pipe even if a worker dies during a send.
async function tryLock(name) {
  const label = "veritas-" + name;
  const endpoint = process.platform === "linux" ? "\0" + label :
    process.platform === "win32" ? "\\\\.\\pipe\\" + label : path.join(os.tmpdir(), label + ".sock");
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", e => e.code === "EADDRINUSE" ? resolve(null) : reject(e));
    server.listen(endpoint, () => resolve(() => server.close()));
  });
}

// Guard @solana/web3.js's rpc-websockets client against infinite reconnect loops when an RPC
// replies to an intentional close(1000) with code 1001 (Going Away), as Helius devnet does.
function patchConnectionWebSocket(connection) {
  const ws = connection?._rpcWebSocket;
  if (!ws || ws.__veritasPatched) return connection;
  ws.__veritasPatched = true;
  const origConnect = typeof ws.connect === "function" ? ws.connect.bind(ws) : null;
  const origClose = typeof ws.close === "function" ? ws.close.bind(ws) : null;
  if (origConnect) {
    ws.connect = (...args) => {
      if (typeof ws.setAutoReconnect === "function") ws.setAutoReconnect(true);
      else ws.reconnect = true;
      return origConnect(...args);
    };
  }
  if (origClose) {
    ws.close = (code, data) => {
      if (typeof ws.setAutoReconnect === "function") ws.setAutoReconnect(false);
      else ws.reconnect = false;
      if (ws.reconnect_timer_id !== undefined) {
        clearTimeout(ws.reconnect_timer_id);
        ws.reconnect_timer_id = undefined;
      }
      return origClose(code, data);
    };
  }
  return connection;
}

function closeRpcConnection(connection) {
  if (!connection) return;
  if (connection._rpcWebSocketIdleTimeout) {
    clearTimeout(connection._rpcWebSocketIdleTimeout);
    connection._rpcWebSocketIdleTimeout = null;
  }
  if (connection._rpcWebSocketHeartbeat) {
    clearInterval(connection._rpcWebSocketHeartbeat);
    connection._rpcWebSocketHeartbeat = null;
  }
  const ws = connection._rpcWebSocket;
  if (!ws) return;
  try {
    if (typeof ws.setAutoReconnect === "function") ws.setAutoReconnect(false);
    else ws.reconnect = false;
    if (ws.reconnect_timer_id !== undefined) {
      clearTimeout(ws.reconnect_timer_id);
      ws.reconnect_timer_id = undefined;
    }
    if (typeof ws.close === "function") ws.close(1000);
    if (ws.socket && typeof ws.socket.terminate === "function") {
      ws.socket.terminate();
    }
  } catch {
    // ignore cleanup errors on shutdown
  }
}

// Confirm a transaction purely via HTTP polling (getSignatureStatuses + getBlockHeight),
// avoiding @solana/web3.js's confirmTransaction WebSocket lifecycle in short-lived cron scripts.
async function confirmSignatureByPolling(
  connection,
  signature,
  {
    lastValidBlockHeight = null,
    commitment = "confirmed",
    pollIntervalMs = 800,
    timeoutMs = 45_000,
    rawTx = null,
    rebroadcastEveryPolls = 3,
    sleepFn = sleep,
  } = {}
) {
  const deadline = Date.now() + timeoutMs;
  const accepted = commitment === "finalized" ? ["finalized"] : ["confirmed", "finalized"];
  let polls = 0;

  while (Date.now() < deadline) {
    polls += 1;
    try {
      const res = await connection.getSignatureStatuses([signature]);
      const st = res?.value?.[0] || null;
      if (st) {
        if (st.err) {
          throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
        }
        if (accepted.includes(st.confirmationStatus)) {
          return st;
        }
      }
    } catch (err) {
      if (/^Transaction failed:/.test(String(err?.message || ""))) throw err;
    }

    if (lastValidBlockHeight != null && polls % 4 === 0) {
      try {
        const blockHeight = await connection.getBlockHeight(commitment);
        if (blockHeight > lastValidBlockHeight) {
          const finalCheck = await connection
            .getSignatureStatus(signature, { searchTransactionHistory: true })
            .catch(() => null);
          const val = finalCheck?.value;
          if (val) {
            if (val.err) {
              throw new Error(`Transaction failed: ${JSON.stringify(val.err)}`);
            }
            if (accepted.includes(val.confirmationStatus)) {
              return val;
            }
          }
          throw new Error(`Transaction ${signature} expired: block height exceeded`);
        }
      } catch (err) {
        if (/Transaction .* (failed|expired)/.test(String(err?.message || ""))) throw err;
      }
    }

    if (rawTx && rebroadcastEveryPolls > 0 && polls % rebroadcastEveryPolls === 0) {
      await connection
        .sendRawTransaction(rawTx, { skipPreflight: true, maxRetries: 0 })
        .catch(() => {});
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollIntervalMs, remaining));
  }

  throw new Error(`Transaction ${signature} confirmation timed out after ${timeoutMs}ms`);
}

// Detached workers spawned under `flock -n <file>.lock ...` (without `-o`) inherit the
// lockfile fd on Linux and keep the parent's cron lock pinned until the worker exits.
// Closing inherited `.lock` fds (>= 3) immediately decouples child lifetime from parent flock.
function closeInheritedLockFds({
  platform = process.platform,
  procFdDir = "/proc/self/fd",
  readdirSync = fs.readdirSync,
  readlinkSync = fs.readlinkSync,
  closeSync = fs.closeSync,
} = {}) {
  if (platform !== "linux") return [];
  let entries;
  try {
    entries = readdirSync(procFdDir);
  } catch {
    return [];
  }
  const closed = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 3) continue;
    let target;
    try {
      target = String(readlinkSync(path.posix.join(procFdDir, name)) || "");
    } catch {
      continue;
    }
    const cleanTarget = target.replace(/ \(deleted\)$/, "");
    if (!cleanTarget.endsWith(".lock")) continue;
    try {
      closeSync(fd);
      closed.push({ fd, target: cleanTarget });
    } catch {
      // ignore already-closed or inaccessible fd
    }
  }
  return closed;
}

async function watchReports({ endTs, readHead, collect, pick, onPair, log }) {
  const deadline = (endTs + WATCH_AFTER_SEC) * 1000;
  let head, done = false;
  const reports = new Map();
  let lastError;
  const active = () => !done && Date.now() < deadline;
  const headLoop = async () => {
    while (active()) {
      try {
        const next = await readHead();
        if (next.counter !== head?.counter) log(`feed counter=${next.counter} report=${next.id}`);
        head = next;
      } catch (err) { lastError = err; }
      if (active()) await sleep(900);
    }
  };
  const reportLoop = async () => {
    let lastLagCounter;
    while (active()) {
      let rateLimited = false;
      try {
        for (const report of await collect()) reports.set(report.epoch + "/" + report.round, report);
      } catch (err) { lastError = err; rateLimited = /429|rate limit/i.test(err.message); }
      const pair = await pick([...reports.values()]);
      if (
        active() &&
        pair &&
        (pair.adjacent || pair.certified) &&
        pair.post.observationsTimestamp - endTs <= MAX_SETTLE_DELAY
      ) {
        done = true; // Set before the first await in the submission path.
        const track = pair.adjacent ? "adjacent" : "snapshot";
        log(`pair=${pair.pre.epoch}/${pair.pre.round},${pair.post.epoch}/${pair.post.round} ts=${pair.pre.observationsTimestamp},${pair.post.observationsTimestamp} track=${track}`);
        return onPair(pair, deadline);
      }
      const lag = head && !reports.has(head.id);
      if (lag && head.counter !== lastLagCounter) {
        lastLagCounter = head.counter;
        log(`counter=${head.counter} awaiting report body; fast poll`);
      }
      if (active()) await sleep(rateLimited ? 1500 : lag ? 300 : 900);
    }
    log("window ended; global sweep will retry" + (lastError ? " (" + lastError.message + ")" : ""));
  };
  await Promise.all([headLoop(), reportLoop()]);
}

module.exports = {
  WAKE_SEC,
  WATCH_AFTER_SEC,
  WATCH_LOOKAHEAD_SEC,
  WATCH_SPAWN_GRACE_SEC,
  WATCH_MAX_WAIT_MS,
  WATCH_MAX_SLOTS,
  MAX_SETTLE_DELAY,
  tryLock,
  patchConnectionWebSocket,
  closeRpcConnection,
  confirmSignatureByPolling,
  closeInheritedLockFds,
  watchReports,
};
