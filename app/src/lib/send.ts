import { ConfirmedTransactionError, isBlockhashExpiredError, logTxError } from "./errors";
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  type SendOptions,
} from "@solana/web3.js";
import type { AnchorWalletLike } from "./program";

export const DEFAULT_PRE_SIGN_RPC_TIMEOUT_MS = 15_000;

export type SendWalletLike = {
  publicKey: PublicKey;
  signTransaction?: AnchorWalletLike["signTransaction"];
  signAllTransactions?: AnchorWalletLike["signAllTransactions"];
  sendTransaction?: (
    transaction: Transaction,
    connection: Connection,
    options?: SendOptions
  ) => Promise<string>;
};

export type SendIxsOptions = {
  maxBlockhashRetries?: number;
  pollIntervalMs?: number;
  rpcTimeoutMs?: number;
  onBlockhashRetry?: (info: { attempt: number; reasonKey: "errors.blockhashRetrying" }) => void;
};

function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`RPC ${label} timed out after ${timeoutMs}ms (errors.rpc)`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  });
}

function isUnsupportedSignTransactionError(err: unknown): boolean {
  if (!err) return false;
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  if (typeof err === "object") {
    const anyErr = err as { message?: unknown; error?: unknown; cause?: unknown };
    if (typeof anyErr.message === "string") parts.push(anyErr.message);
    if (anyErr.error instanceof Error) parts.push(anyErr.error.message);
    if (anyErr.cause instanceof Error) parts.push(anyErr.cause.message);
  }
  return /does not support signing transactions|signTransaction is not supported|solana:signTransaction/i.test(
    parts.join(" ")
  );
}

export async function verifyExpiredAndUnlanded(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number,
  confirmErr: unknown
): Promise<"confirmed" | "failed" | "expired_unlanded" | "unknown"> {
  const canPollStatuses = typeof connection.getSignatureStatuses === "function";
  const canPollSingle = typeof connection.getSignatureStatus === "function";
  if (!canPollStatuses && !canPollSingle) {
    return "unknown";
  }

  let status: { err: unknown; confirmationStatus?: string | null } | null = null;
  try {
    if (canPollStatuses) {
      const res = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      status = res?.value?.[0] ?? null;
    } else if (canPollSingle) {
      const res = await connection.getSignatureStatus(signature, {
        searchTransactionHistory: true,
      });
      status = res?.value ?? null;
    }
  } catch {
    return "unknown";
  }

  if (status) {
    if (status.err !== null && status.err !== undefined) {
      return "failed";
    }
    if (
      status.confirmationStatus === "confirmed" ||
      status.confirmationStatus === "finalized"
    ) {
      return "confirmed";
    }
    // e.g. "processed": still in flight on-chain, never double-send.
    return "unknown";
  }

  if (!isBlockhashExpiredError(confirmErr)) {
    return "unknown";
  }

  if (typeof connection.getBlockHeight === "function") {
    try {
      const currentHeight = await connection.getBlockHeight("confirmed");
      if (currentHeight <= lastValidBlockHeight) {
        return "unknown";
      }
    } catch {
      return "unknown";
    }
  }

  return "expired_unlanded";
}

async function simulateBeforeSign(
  connection: Connection,
  tx: Transaction,
  rpcTimeoutMs: number
): Promise<void> {
  if (typeof connection.simulateTransaction !== "function") return;
  let sim: Awaited<ReturnType<Connection["simulateTransaction"]>> | null = null;
  try {
    sim = await withRpcTimeout(
      connection.simulateTransaction(tx),
      rpcTimeoutMs,
      "simulateTransaction"
    );
  } catch {
    return;
  }
  const simErr = sim?.value?.err;
  if (!simErr) return;
  if (simErr === "AccountNotFound") {
    throw new Error("errors.noSol");
  }
  const err = new Error(typeof simErr === "string" ? simErr : JSON.stringify(simErr)) as Error & {
    logs?: string[];
  };
  err.logs = sim.value.logs ?? [];
  throw err;
}

export const CONFIRM_POLL_INTERVAL_MS = 750;

export async function confirmSignatureWithPolling(
  connection: Connection,
  params: {
    signature: string;
    blockhash: string;
    lastValidBlockHeight: number;
  },
  opts?: { pollIntervalMs?: number }
): Promise<void> {
  const pollIntervalMs = Math.max(50, opts?.pollIntervalMs ?? CONFIRM_POLL_INTERVAL_MS);
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const wsPromise = connection.confirmTransaction(params, "confirmed").then((res) => {
    if (res?.value?.err) {
      throw new ConfirmedTransactionError();
    }
  });

  const canPollStatuses = typeof connection.getSignatureStatuses === "function";
  const canPollSingle = typeof connection.getSignatureStatus === "function";
  if (!canPollStatuses && !canPollSingle) {
    return wsPromise;
  }

  const pollPromise = new Promise<void>((resolve, reject) => {
    const check = async () => {
      if (settled) return;
      try {
        let status: { err: unknown; confirmationStatus?: string | null } | null = null;
        if (canPollStatuses) {
          const res = await connection.getSignatureStatuses([params.signature], {
            searchTransactionHistory: true,
          });
          status = res?.value?.[0] ?? null;
        } else if (canPollSingle) {
          const res = await connection.getSignatureStatus(params.signature, {
            searchTransactionHistory: true,
          });
          status = res?.value ?? null;
        }
        if (settled) return;
        if (status) {
          if (status.err !== null && status.err !== undefined) {
            reject(new ConfirmedTransactionError());
            return;
          }
          if (
            status.confirmationStatus === "confirmed" ||
            status.confirmationStatus === "finalized"
          ) {
            resolve();
            return;
          }
        }
        if (typeof connection.getBlockHeight === "function") {
          try {
            const blockHeight = await connection.getBlockHeight("confirmed");
            if (settled) return;
            if (blockHeight > params.lastValidBlockHeight) {
              reject(new Error("TransactionExpiredBlockheightExceededError: block height exceeded"));
              return;
            }
          } catch {
            // transient RPC error; keep polling
          }
        }
      } catch {
        // transient RPC error; keep polling
      }
      if (!settled) {
        timer = setTimeout(() => void check(), pollIntervalMs);
      }
    };

    timer = setTimeout(() => void check(), pollIntervalMs);
  });

  wsPromise.catch(() => {});
  pollPromise.catch(() => {});

  try {
    await Promise.race([wsPromise, pollPromise]);
  } finally {
    cleanup();
  }
}

export async function sendIxs(
  connection: Connection,
  wallet: SendWalletLike,
  ixs: TransactionInstruction[],
  extraSigners: never[] = [],
  opts?: SendIxsOptions
): Promise<string> {
  void extraSigners;
  if (!ixs.length) throw new Error("errors.noIxs");
  const maxRetries = Math.max(0, opts?.maxBlockhashRetries ?? 1);
  const rpcTimeoutMs = opts?.rpcTimeoutMs ?? DEFAULT_PRE_SIGN_RPC_TIMEOUT_MS;
  const sendRpcTimeoutMs = Math.max(rpcTimeoutMs, 20_000);

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const timings: Record<string, number> = { attempt };
    const tStart = Date.now();

    let latest: { blockhash: string; lastValidBlockHeight: number };
    if (typeof connection.simulateTransaction === "function") {
      const tSimBh = Date.now();
      const simLatest = await withRpcTimeout(
        connection.getLatestBlockhash("confirmed"),
        rpcTimeoutMs,
        "getLatestBlockhash"
      );
      timings.simBlockhashMs = Date.now() - tSimBh;

      const simTx = new Transaction();
      simTx.feePayer = wallet.publicKey;
      simTx.recentBlockhash = simLatest.blockhash;
      simTx.add(...ixs);

      const tSim = Date.now();
      await simulateBeforeSign(connection, simTx, rpcTimeoutMs);
      timings.simulateMs = Date.now() - tSim;

      const tSignBh = Date.now();
      latest = await withRpcTimeout(
        connection.getLatestBlockhash("confirmed"),
        rpcTimeoutMs,
        "getLatestBlockhash"
      );
      timings.signBlockhashMs = Date.now() - tSignBh;
    } else {
      const tSignBh = Date.now();
      latest = await withRpcTimeout(
        connection.getLatestBlockhash("confirmed"),
        rpcTimeoutMs,
        "getLatestBlockhash"
      );
      timings.signBlockhashMs = Date.now() - tSignBh;
    }

    const tx = new Transaction();
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.add(...ixs);

    let sig: string;
    let usedWalletSend = false;
    let signed: Transaction | null = null;

    if (typeof wallet.signTransaction === "function") {
      const tSign = Date.now();
      try {
        signed = await wallet.signTransaction(tx);
        timings.signMs = Date.now() - tSign;
      } catch (err) {
        timings.signMs = Date.now() - tSign;
        if (isUnsupportedSignTransactionError(err) && typeof wallet.sendTransaction === "function") {
          usedWalletSend = true;
        } else {
          logTxError("wallet.signTransaction", err);
          throw err;
        }
      }
    } else if (typeof wallet.sendTransaction === "function") {
      usedWalletSend = true;
    } else {
      throw new Error("errors.connectWallet");
    }

    const tSend = Date.now();
    if (usedWalletSend) {
      try {
        sig = await wallet.sendTransaction!(tx, connection, {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
        timings.sendMs = Date.now() - tSend;
      } catch (err) {
        timings.sendMs = Date.now() - tSend;
        timings.totalMs = Date.now() - tStart;
        if (isBlockhashExpiredError(err) && attempt < maxRetries) {
          logTxError(`wallet.sendTransaction.blockhashRetry(${JSON.stringify(timings)})`, err);
          opts?.onBlockhashRetry?.({
            attempt: attempt + 1,
            reasonKey: "errors.blockhashRetrying",
          });
          continue;
        }
        logTxError("wallet.sendTransaction", err);
        throw err;
      }
    } else {
      try {
        sig = await withRpcTimeout(
          connection.sendRawTransaction(signed!.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          }),
          sendRpcTimeoutMs,
          "sendRawTransaction"
        );
        timings.sendMs = Date.now() - tSend;
      } catch (err) {
        timings.sendMs = Date.now() - tSend;
        timings.totalMs = Date.now() - tStart;
        if (isBlockhashExpiredError(err) && attempt < maxRetries) {
          logTxError(`sendRawTransaction.blockhashRetry(${JSON.stringify(timings)})`, err);
          opts?.onBlockhashRetry?.({
            attempt: attempt + 1,
            reasonKey: "errors.blockhashRetrying",
          });
          continue;
        }
        logTxError("sendRawTransaction", err);
        throw err;
      }
    }

    const tConfirm = Date.now();
    try {
      await confirmSignatureWithPolling(
        connection,
        {
          signature: sig,
          blockhash: latest.blockhash,
          lastValidBlockHeight: latest.lastValidBlockHeight,
        },
        { pollIntervalMs: opts?.pollIntervalMs }
      );
      return sig;
    } catch (confirmErr) {
      timings.confirmMs = Date.now() - tConfirm;
      timings.totalMs = Date.now() - tStart;
      const outcome = await verifyExpiredAndUnlanded(
        connection,
        sig,
        latest.lastValidBlockHeight,
        confirmErr
      );
      if (outcome === "confirmed") {
        return sig;
      }
      if (outcome === "failed") {
        const failedErr = new ConfirmedTransactionError();
        logTxError(`confirmTransaction.failed(${JSON.stringify(timings)})`, failedErr);
        throw failedErr;
      }
      if (outcome === "expired_unlanded" && attempt < maxRetries) {
        logTxError(`confirmTransaction.blockhashRetry(${JSON.stringify(timings)})`, confirmErr);
        opts?.onBlockhashRetry?.({
          attempt: attempt + 1,
          reasonKey: "errors.blockhashRetrying",
        });
        continue;
      }
      logTxError(`confirmTransaction(${JSON.stringify(timings)})`, confirmErr);
      throw confirmErr;
    }
  }

  throw new Error("errors.blockhash");
}

export function mustWallet(wallet: SendWalletLike | null | undefined): SendWalletLike {
  if (
    !wallet?.publicKey ||
    wallet.publicKey.equals(PublicKey.default) ||
    (typeof wallet.signTransaction !== "function" && typeof wallet.sendTransaction !== "function")
  ) {
    throw new Error("errors.connectWallet");
  }
  return wallet;
}
