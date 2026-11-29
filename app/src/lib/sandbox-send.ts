import { ConfirmedTransactionError, isBlockhashExpiredError, logTxError } from "./errors";
import { confirmSignatureWithPolling, verifyExpiredAndUnlanded } from "./send";
import {
  Connection,
  Keypair,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

export type SandboxTxStage =
  | { stage: "signing" }
  | { stage: "retrying"; reasonKey: "errors.blockhashRetryingSandbox" }
  | { stage: "broadcasted"; signature: string }
  | { stage: "confirmed"; signature: string };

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

export async function sendSandboxIxs(
  connection: Connection,
  keypair: Keypair,
  ixs: TransactionInstruction[],
  opts?: {
    onStage?: (stage: SandboxTxStage) => void;
    maxBlockhashRetries?: number;
    pollIntervalMs?: number;
  }
): Promise<string> {
  if (!ixs.length) throw new Error("errors.noIxs");
  const maxRetries = Math.max(0, opts?.maxBlockhashRetries ?? 1);

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const timings: Record<string, number> = { attempt };
    const tStart = Date.now();
    opts?.onStage?.({ stage: "signing" });

    let latest: { blockhash: string; lastValidBlockHeight: number };
    if (typeof connection.simulateTransaction === "function") {
      const tSimBh = Date.now();
      const simLatest = await connection.getLatestBlockhash("confirmed");
      timings.simBlockhashMs = Date.now() - tSimBh;

      const simTx = new Transaction();
      simTx.feePayer = keypair.publicKey;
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
    tx.feePayer = keypair.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.add(...ixs);
    tx.sign(keypair);

    let sig: string;
    const tSend = Date.now();
    try {
      sig = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3,
      });
      timings.sendMs = Date.now() - tSend;
    } catch (sendErr) {
      timings.sendMs = Date.now() - tSend;
      timings.totalMs = Date.now() - tStart;
      if (isBlockhashExpiredError(sendErr) && attempt < maxRetries) {
        logTxError(`sandbox.sendRawTransaction.blockhashRetry(${JSON.stringify(timings)})`, sendErr);
        opts?.onStage?.({ stage: "retrying", reasonKey: "errors.blockhashRetryingSandbox" });
        continue;
      }
      logTxError(`sandbox.sendRawTransaction(${JSON.stringify(timings)})`, sendErr);
      throw sendErr;
    }

    opts?.onStage?.({ stage: "broadcasted", signature: sig });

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
      opts?.onStage?.({ stage: "confirmed", signature: sig });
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
        opts?.onStage?.({ stage: "confirmed", signature: sig });
        return sig;
      }
      if (outcome === "failed") {
        const failedErr = new ConfirmedTransactionError();
        logTxError(`sandbox.confirmTransaction.failed(${JSON.stringify(timings)})`, failedErr);
        throw failedErr;
      }
      if (outcome === "expired_unlanded" && attempt < maxRetries) {
        logTxError(`sandbox.confirmTransaction.blockhashRetry(${JSON.stringify(timings)})`, confirmErr);
        opts?.onStage?.({ stage: "retrying", reasonKey: "errors.blockhashRetryingSandbox" });
        continue;
      }
      logTxError(`sandbox.confirmTransaction(${JSON.stringify(timings)})`, confirmErr);
      throw confirmErr;
    }
  }

  throw new Error("errors.blockhash");
}
