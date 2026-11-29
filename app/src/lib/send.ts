import { ConfirmedTransactionError, isBlockhashExpiredError, logTxError } from "./errors";
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { AnchorWalletLike } from "./program";

export type SendIxsOptions = {
  maxBlockhashRetries?: number;
  pollIntervalMs?: number;
  onBlockhashRetry?: (info: { attempt: number; reasonKey: "errors.blockhashRetrying" }) => void;
};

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

async function simulateBeforeSign(connection: Connection, tx: Transaction): Promise<void> {
  if (typeof connection.simulateTransaction !== "function") return;
  let sim: Awaited<ReturnType<Connection["simulateTransaction"]>> | null = null;
  try {
    sim = await connection.simulateTransaction(tx);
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
  wallet: AnchorWalletLike,
  ixs: TransactionInstruction[],
  extraSigners: never[] = [],
  opts?: SendIxsOptions
): Promise<string> {
  void extraSigners;
  if (!ixs.length) throw new Error("errors.noIxs");
  const maxRetries = Math.max(0, opts?.maxBlockhashRetries ?? 1);

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const timings: Record<string, number> = { attempt };
    const tStart = Date.now();

    let latest: { blockhash: string; lastValidBlockHeight: number };
    if (typeof connection.simulateTransaction === "function") {
      const tSimBh = Date.now();
      const simLatest = await connection.getLatestBlockhash("confirmed");
      timings.simBlockhashMs = Date.now() - tSimBh;

      const simTx = new Transaction();
      simTx.feePayer = wallet.publicKey;
      simTx.recentBlockhash = simLatest.blockhash;
      simTx.add(...ixs);

      const tSim = Date.now();
      await simulateBeforeSign(connection, simTx);
      timings.simulateMs = Date.now() - tSim;

      const tSignBh = Date.now();
      latest = await connection.getLatestBlockhash("confirmed");
      timings.signBlockhashMs = Date.now() - tSignBh;
    } else {
      const tSignBh = Date.now();
      latest = await connection.getLatestBlockhash("confirmed");
      timings.signBlockhashMs = Date.now() - tSignBh;
    }

    const tx = new Transaction();
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.add(...ixs);

    let signed: Transaction;
    const tSign = Date.now();
    try {
      signed = await wallet.signTransaction(tx);
      timings.signMs = Date.now() - tSign;
    } catch (err) {
      timings.signMs = Date.now() - tSign;
      logTxError("wallet.signTransaction", err);
      throw err;
    }

    let sig: string;
    const tSend = Date.now();
    try {
      sig = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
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

export function mustWallet(wallet: AnchorWalletLike | null | undefined): AnchorWalletLike {
  if (!wallet?.publicKey || wallet.publicKey.equals(PublicKey.default)) {
    throw new Error("errors.connectWallet");
  }
  return wallet;
}
