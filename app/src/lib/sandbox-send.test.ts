// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { sendSandboxIxs, type SandboxTxStage } from "./sandbox-send";
import { sendIxs, prefetchLatestBlockhash, clearBlockhashCache } from "./send";
import { ConfirmedTransactionError } from "./errors";

function makeDummyIx(pk: PublicKey) {
  return SystemProgram.transfer({
    fromPubkey: pk,
    toPubkey: pk,
    lamports: 1,
  });
}

describe("sendSandboxIxs", () => {
  it("reports signing -> broadcasted -> confirmed stages and passes blockhash + lastValidBlockHeight", async () => {
    const kp = Keypair.generate();
    const stages: SandboxTxStage[] = [];
    const confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 12345,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn().mockResolvedValue("sig-ok-1"),
      confirmTransaction,
    } as unknown as Connection;

    const sig = await sendSandboxIxs(connection, kp, [makeDummyIx(kp.publicKey)], {
      onStage: (s) => stages.push(s),
    });

    expect(sig).toBe("sig-ok-1");
    expect(stages).toEqual([
      { stage: "signing" },
      { stage: "broadcasted", signature: "sig-ok-1" },
      { stage: "confirmed", signature: "sig-ok-1" },
    ]);
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "sig-ok-1",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 12345,
      },
      "confirmed"
    );
  });

  it("retries once with a fresh blockhash on confirmation timeout", async () => {
    const kp = Keypair.generate();
    const stages: SandboxTxStage[] = [];
    const getLatestBlockhash = vi
      .fn()
      .mockResolvedValueOnce({
        blockhash: "11111111111111111111111111111110",
        lastValidBlockHeight: 99,
      })
      .mockResolvedValueOnce({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 100,
      })
      .mockResolvedValueOnce({
        blockhash: "11111111111111111111111111111112",
        lastValidBlockHeight: 199,
      })
      .mockResolvedValueOnce({
        blockhash: "11111111111111111111111111111113",
        lastValidBlockHeight: 200,
      });
    const sendRawTransaction = vi
      .fn()
      .mockResolvedValueOnce("sig-timeout-1")
      .mockResolvedValueOnce("sig-retry-2");
    const confirmTransaction = vi
      .fn()
      .mockRejectedValueOnce(new Error("TransactionExpiredBlockheightExceededError: block height exceeded"))
      .mockResolvedValueOnce({ value: { err: null } });
    const getSignatureStatus = vi.fn().mockResolvedValue({ value: null });

    const connection = {
      getLatestBlockhash,
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction,
      confirmTransaction,
      getSignatureStatus,
    } as unknown as Connection;

    const sig = await sendSandboxIxs(connection, kp, [makeDummyIx(kp.publicKey)], {
      onStage: (s) => stages.push(s),
      maxBlockhashRetries: 1,
    });

    expect(sig).toBe("sig-retry-2");
    expect(getLatestBlockhash).toHaveBeenCalledTimes(4);
    expect(sendRawTransaction).toHaveBeenCalledTimes(2);
    expect(stages).toContainEqual({ stage: "retrying", reasonKey: "errors.blockhashRetryingSandbox" });
    expect(stages[stages.length - 1]).toEqual({ stage: "confirmed", signature: "sig-retry-2" });
  });

  it("recovers without double-sending if confirmation times out after landing on-chain", async () => {
    const kp = Keypair.generate();
    const sendRawTransaction = vi.fn().mockResolvedValue("sig-landed-1");
    const confirmTransaction = vi
      .fn()
      .mockRejectedValue(new Error("TransactionExpiredTimeoutError: timed out"));
    const getSignatureStatus = vi.fn().mockResolvedValue({
      value: { err: null, confirmationStatus: "confirmed" },
    });

    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 100,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction,
      confirmTransaction,
      getSignatureStatus,
    } as unknown as Connection;

    const sig = await sendSandboxIxs(connection, kp, [makeDummyIx(kp.publicKey)]);
    expect(sig).toBe("sig-landed-1");
    expect(sendRawTransaction).toHaveBeenCalledTimes(1);
  });

  it("throws errors.noIxs when instruction list is empty", async () => {
    const kp = Keypair.generate();
    const connection = {} as Connection;
    await expect(sendSandboxIxs(connection, kp, [])).rejects.toThrow("errors.noIxs");
  });

  it("confirms via getSignatureStatuses polling when confirmTransaction hangs (WS dead)", async () => {
    const kp = Keypair.generate();
    const stages: SandboxTxStage[] = [];
    const confirmTransaction = vi.fn().mockImplementation(() => new Promise(() => {}));
    const getSignatureStatuses = vi
      .fn()
      .mockResolvedValueOnce({ value: [null] })
      .mockResolvedValueOnce({ value: [{ err: null, confirmationStatus: "confirmed" }] });

    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn().mockResolvedValue("sig-poll-ok"),
      confirmTransaction,
      getSignatureStatuses,
      getBlockHeight: vi.fn().mockResolvedValue(400),
    } as unknown as Connection;

    const sig = await sendSandboxIxs(connection, kp, [makeDummyIx(kp.publicKey)], {
      onStage: (s) => stages.push(s),
      pollIntervalMs: 50,
    });

    expect(sig).toBe("sig-poll-ok");
    expect(getSignatureStatuses).toHaveBeenCalledTimes(2);
    expect(stages).toEqual([
      { stage: "signing" },
      { stage: "broadcasted", signature: "sig-poll-ok" },
      { stage: "confirmed", signature: "sig-poll-ok" },
    ]);
  });

  it("throws ConfirmedTransactionError when polling observes an on-chain error while WS hangs", async () => {
    const kp = Keypair.generate();
    const confirmTransaction = vi.fn().mockImplementation(() => new Promise(() => {}));
    const getSignatureStatuses = vi.fn().mockResolvedValue({
      value: [{ err: { InstructionError: [0, { Custom: 6000 }] }, confirmationStatus: "confirmed" }],
    });

    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn().mockResolvedValue("sig-poll-err"),
      confirmTransaction,
      getSignatureStatuses,
    } as unknown as Connection;

    await expect(
      sendSandboxIxs(connection, kp, [makeDummyIx(kp.publicKey)], { pollIntervalMs: 50 })
    ).rejects.toBeInstanceOf(ConfirmedTransactionError);
  });

  it("real wallet sendIxs also confirms via getSignatureStatuses polling when confirmTransaction hangs", async () => {
    const kp = Keypair.generate();
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn().mockImplementation(async (tx) => {
        tx.sign(kp);
        return tx;
      }),
      signAllTransactions: vi.fn(),
    };
    const confirmTransaction = vi.fn().mockImplementation(() => new Promise(() => {}));
    const getSignatureStatuses = vi.fn().mockResolvedValue({
      value: [{ err: null, confirmationStatus: "confirmed" }],
    });
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn().mockResolvedValue("sig-wallet-poll-ok"),
      confirmTransaction,
      getSignatureStatuses,
    } as unknown as Connection;

    const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)]);
    expect(sig).toBe("sig-wallet-poll-ok");
    expect(getSignatureStatuses).toHaveBeenCalled();
  });

  it("real wallet sendIxs logs full raw wallet signing error to console and rethrows the exact error", async () => {
    const kp = Keypair.generate();
    const rawErr = Object.assign(new Error("Unexpected error"), {
      name: "WalletSignTransactionError",
      error: new Error("Internal JSON-RPC error."),
    });
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn().mockRejectedValue(rawErr),
      signAllTransactions: vi.fn(),
    };
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn(),
    } as unknown as Connection;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)])).rejects.toBe(rawErr);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith(
        "[veritas-tx] wallet.signTransaction",
        expect.objectContaining({
          name: "WalletSignTransactionError",
          message: "Unexpected error",
          classifiedAs: "errors.walletSign",
          cause: { name: "Error", message: "Internal JSON-RPC error." },
        }),
        rawErr
      );
      expect(connection.sendRawTransaction).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("问题三(a)：sendIxs 模拟通过后重新拉取最新 blockhash 再请求签名，快路径仅签名一次且不弹重试提示", async () => {
    const kp = Keypair.generate();
    const callOrder: string[] = [];
    const signedBlockhashes: Array<string | undefined> = [];
    const onBlockhashRetry = vi.fn();

    const getLatestBlockhash = vi
      .fn()
      .mockImplementationOnce(async () => {
        callOrder.push("bh-sim");
        return { blockhash: "1111111111111111111111111111111A", lastValidBlockHeight: 100 };
      })
      .mockImplementationOnce(async () => {
        callOrder.push("bh-sign");
        return { blockhash: "1111111111111111111111111111111B", lastValidBlockHeight: 150 };
      });
    const simulateTransaction = vi.fn().mockImplementation(async (tx) => {
      callOrder.push(`sim:${tx.recentBlockhash}`);
      return { value: { err: null, logs: [] } };
    });
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn().mockImplementation(async (tx) => {
        callOrder.push(`sign:${tx.recentBlockhash}`);
        signedBlockhashes.push(tx.recentBlockhash);
        tx.sign(kp);
        return tx;
      }),
      signAllTransactions: vi.fn(),
    };
    const sendRawTransaction = vi.fn().mockResolvedValue("sig-fast-ok");
    const confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });

    const connection = {
      getLatestBlockhash,
      simulateTransaction,
      sendRawTransaction,
      confirmTransaction,
    } as unknown as Connection;

    const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)], [], {
      onBlockhashRetry,
    });

    expect(sig).toBe("sig-fast-ok");
    expect(callOrder).toEqual([
      "bh-sim",
      "sim:1111111111111111111111111111111A",
      "bh-sign",
      "sign:1111111111111111111111111111111B",
    ]);
    expect(signedBlockhashes).toEqual(["1111111111111111111111111111111B"]);
    expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    expect(onBlockhashRetry).not.toHaveBeenCalled();
    expect(sendRawTransaction).toHaveBeenCalledWith(expect.any(Buffer), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "sig-fast-ok",
        blockhash: "1111111111111111111111111111111B",
        lastValidBlockHeight: 150,
      },
      "confirmed"
    );
  });

  it("问题三(b)：慢签名导致 sendRawTransaction 报 Blockhash not found 时提示用户并自动换新 blockhash 重试一次成功", async () => {
    const kp = Keypair.generate();
    const events: string[] = [];
    const onBlockhashRetry = vi.fn((info) => {
      events.push(`retry:${info.attempt}:${info.reasonKey}`);
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const getLatestBlockhash = vi
        .fn()
        .mockResolvedValueOnce({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 })
        .mockResolvedValueOnce({ blockhash: "11111111111111111111111111111112", lastValidBlockHeight: 105 })
        .mockResolvedValueOnce({ blockhash: "11111111111111111111111111111113", lastValidBlockHeight: 200 })
        .mockResolvedValueOnce({ blockhash: "11111111111111111111111111111114", lastValidBlockHeight: 205 });

      const wallet = {
        publicKey: kp.publicKey,
        signTransaction: vi.fn().mockImplementation(async (tx) => {
          events.push(`sign:${tx.recentBlockhash}`);
          tx.sign(kp);
          return tx;
        }),
        signAllTransactions: vi.fn(),
      };
      const sendRawTransaction = vi
        .fn()
        .mockRejectedValueOnce(new Error("Transaction simulation failed: Blockhash not found"))
        .mockResolvedValueOnce("sig-retried-ok");
      const confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });

      const connection = {
        getLatestBlockhash,
        simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
        sendRawTransaction,
        confirmTransaction,
      } as unknown as Connection;

      const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)], [], {
        onBlockhashRetry,
      });

      expect(sig).toBe("sig-retried-ok");
      expect(wallet.signTransaction).toHaveBeenCalledTimes(2);
      expect(sendRawTransaction).toHaveBeenCalledTimes(2);
      expect(onBlockhashRetry).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        "sign:11111111111111111111111111111112",
        "retry:1:errors.blockhashRetrying",
        "sign:11111111111111111111111111111114",
      ]);
      // Stage timings logged through existing logTxError channel
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("[veritas-tx] sendRawTransaction.blockhashRetry"),
        expect.objectContaining({ classifiedAs: "errors.blockhash" }),
        expect.any(Error)
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("问题三(b)：确认阶段仅在严格确定过期且未落地时重试一次；可能已落地或未超块高绝不重发", async () => {
    const kp = Keypair.generate();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // Case 1: Blockheight exceeded + status=null + getBlockHeight > lastValidBlockHeight -> safe retry once
      const bh = (seed: number) => new PublicKey(Buffer.alloc(32, seed)).toBase58();
      const wallet1 = {
        publicKey: kp.publicKey,
        signTransaction: vi.fn().mockImplementation(async (tx) => {
          tx.sign(kp);
          return tx;
        }),
        signAllTransactions: vi.fn(),
      };
      const onRetry1 = vi.fn();
      const conn1 = {
        getLatestBlockhash: vi
          .fn()
          .mockResolvedValueOnce({ blockhash: bh(21), lastValidBlockHeight: 100 })
          .mockResolvedValueOnce({ blockhash: bh(22), lastValidBlockHeight: 105 })
          .mockResolvedValueOnce({ blockhash: bh(23), lastValidBlockHeight: 200 })
          .mockResolvedValueOnce({ blockhash: bh(24), lastValidBlockHeight: 205 }),
        simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
        sendRawTransaction: vi
          .fn()
          .mockResolvedValueOnce("sig-expired-1")
          .mockResolvedValueOnce("sig-retry-confirmed"),
        confirmTransaction: vi
          .fn()
          .mockRejectedValueOnce(new Error("TransactionExpiredBlockheightExceededError: block height exceeded"))
          .mockResolvedValueOnce({ value: { err: null } }),
        getSignatureStatuses: vi.fn().mockResolvedValue({ value: [null] }),
        getBlockHeight: vi.fn().mockResolvedValue(120), // > 105
      } as unknown as Connection;

      const sig1 = await sendIxs(conn1, wallet1, [makeDummyIx(kp.publicKey)], [], {
        onBlockhashRetry: onRetry1,
      });
      expect(sig1).toBe("sig-retry-confirmed");
      expect(wallet1.signTransaction).toHaveBeenCalledTimes(2);
      expect(onRetry1).toHaveBeenCalledTimes(1);

      // Case 2: Generic timeout while blockHeight <= lastValidBlockHeight -> NEVER double-send
      const wallet2 = {
        publicKey: kp.publicKey,
        signTransaction: vi.fn().mockImplementation(async (tx) => {
          tx.sign(kp);
          return tx;
        }),
        signAllTransactions: vi.fn(),
      };
      const onRetry2 = vi.fn();
      const sendRaw2 = vi.fn().mockResolvedValue("sig-maybe-landed");
      const conn2 = {
        getLatestBlockhash: vi.fn().mockResolvedValue({
          blockhash: bh(31),
          lastValidBlockHeight: 500,
        }),
        simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
        sendRawTransaction: sendRaw2,
        confirmTransaction: vi
          .fn()
          .mockRejectedValue(new Error("TransactionExpiredTimeoutError: timed out")),
        getSignatureStatuses: vi.fn().mockResolvedValue({ value: [null] }),
        getBlockHeight: vi.fn().mockResolvedValue(450), // <= 500
      } as unknown as Connection;

      await expect(
        sendIxs(conn2, wallet2, [makeDummyIx(kp.publicKey)], [], { onBlockhashRetry: onRetry2 })
      ).rejects.toThrow("TransactionExpiredTimeoutError");
      expect(wallet2.signTransaction).toHaveBeenCalledTimes(1);
      expect(sendRaw2).toHaveBeenCalledTimes(1);
      expect(onRetry2).not.toHaveBeenCalled();

      // Case 3: Confirm threw blockheight exceeded, but status lookup reveals tx ACTUALLY landed -> return original sig, NO retry
      const wallet3 = {
        publicKey: kp.publicKey,
        signTransaction: vi.fn().mockImplementation(async (tx) => {
          tx.sign(kp);
          return tx;
        }),
        signAllTransactions: vi.fn(),
      };
      const onRetry3 = vi.fn();
      const sendRaw3 = vi.fn().mockResolvedValue("sig-already-landed");
      const conn3 = {
        getLatestBlockhash: vi.fn().mockResolvedValue({
          blockhash: bh(41),
          lastValidBlockHeight: 500,
        }),
        simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
        sendRawTransaction: sendRaw3,
        confirmTransaction: vi
          .fn()
          .mockRejectedValue(new Error("TransactionExpiredBlockheightExceededError: block height exceeded")),
        getSignatureStatuses: vi.fn().mockResolvedValue({
          value: [{ err: null, confirmationStatus: "confirmed" }],
        }),
        getBlockHeight: vi.fn().mockResolvedValue(510),
      } as unknown as Connection;

      const sig3 = await sendIxs(conn3, wallet3, [makeDummyIx(kp.publicKey)], [], {
        onBlockhashRetry: onRetry3,
      });
      expect(sig3).toBe("sig-already-landed");
      expect(wallet3.signTransaction).toHaveBeenCalledTimes(1);
      expect(sendRaw3).toHaveBeenCalledTimes(1);
      expect(onRetry3).not.toHaveBeenCalled();

      // Case 4: Sandbox path also NEVER double-sends on ambiguous timeout when blockHeight <= lastValidBlockHeight
      const sendRaw4 = vi.fn().mockResolvedValue("sig-sbx-ambiguous");
      const conn4 = {
        getLatestBlockhash: vi.fn().mockResolvedValue({
          blockhash: bh(51),
          lastValidBlockHeight: 500,
        }),
        simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
        sendRawTransaction: sendRaw4,
        confirmTransaction: vi
          .fn()
          .mockRejectedValue(new Error("TransactionExpiredTimeoutError: timed out")),
        getSignatureStatuses: vi.fn().mockResolvedValue({ value: [null] }),
        getBlockHeight: vi.fn().mockResolvedValue(420),
      } as unknown as Connection;

      await expect(sendSandboxIxs(conn4, kp, [makeDummyIx(kp.publicKey)])).rejects.toThrow(
        "TransactionExpiredTimeoutError"
      );
      expect(sendRaw4).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("real wallet sendIxs falls back to wallet.sendTransaction when signTransaction is unsupported (MWA 2.0 wallets)", async () => {
    const kp = Keypair.generate();
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi
        .fn()
        .mockRejectedValue(new Error("Connected wallet does not support signing transactions")),
      sendTransaction: vi.fn().mockResolvedValue("sig-mwa-sendtx-ok"),
    };
    const sendRawTransaction = vi.fn();
    const confirmTransaction = vi.fn().mockResolvedValue({ value: { err: null } });
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction,
      confirmTransaction,
    } as unknown as Connection;

    const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)]);
    expect(sig).toBe("sig-mwa-sendtx-ok");
    expect(wallet.signTransaction).toHaveBeenCalledTimes(1);
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(confirmTransaction).toHaveBeenCalledWith(
      {
        signature: "sig-mwa-sendtx-ok",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      },
      "confirmed"
    );
  });

  it("real wallet sendIxs works when wallet only exposes sendTransaction (no signTransaction)", async () => {
    const kp = Keypair.generate();
    const wallet = {
      publicKey: kp.publicKey,
      sendTransaction: vi.fn().mockResolvedValue("sig-send-only-ok"),
    };
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn(),
      confirmTransaction: vi.fn().mockResolvedValue({ value: { err: null } }),
    } as unknown as Connection;

    const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)]);
    expect(sig).toBe("sig-send-only-ok");
    expect(wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("real wallet sendIxs times out cleanly with errors.rpc when pre-sign getLatestBlockhash stalls", async () => {
    const kp = Keypair.generate();
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn(),
    };
    const connection = {
      getLatestBlockhash: vi.fn().mockImplementation(() => new Promise(() => {})),
      simulateTransaction: vi.fn(),
      sendRawTransaction: vi.fn(),
      confirmTransaction: vi.fn(),
    } as unknown as Connection;

    await expect(
      sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)], [], { rpcTimeoutMs: 40 })
    ).rejects.toThrow("errors.rpc");
    expect(wallet.signTransaction).not.toHaveBeenCalled();
  });

  it("MWA fast path (preferFastSign) reuses a prefetched blockhash with zero pre-sign RPCs and skips advisory simulation", async () => {
    clearBlockhashCache();
    const kp = Keypair.generate();
    const callOrder: string[] = [];
    const getLatestBlockhash = vi.fn().mockImplementation(async () => {
      callOrder.push("bh");
      return {
        blockhash: "11111111111111111111111111111119",
        lastValidBlockHeight: 777,
      };
    });
    const simulateTransaction = vi.fn().mockImplementation(async () => {
      callOrder.push("sim");
      return { value: { err: null, logs: [] } };
    });
    const connection = {
      rpcEndpoint: "https://mwa-fast-prefetch.test",
      getLatestBlockhash,
      simulateTransaction,
      sendRawTransaction: vi.fn().mockResolvedValue("sig-mwa-fast-1"),
      confirmTransaction: vi.fn().mockResolvedValue({ value: { err: null } }),
    } as unknown as Connection;

    // 1. Warm prefetch while user opens drawer / types amount
    await prefetchLatestBlockhash(connection);
    expect(getLatestBlockhash).toHaveBeenCalledTimes(1);
    callOrder.length = 0;

    // 2. On tap, preferFastSign calls wallet.signTransaction immediately with 0 pre-sign RPCs
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn().mockImplementation(async (tx) => {
        callOrder.push(`sign:${tx.recentBlockhash}`);
        tx.sign(kp);
        return tx;
      }),
    };
    const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)], [], {
      preferFastSign: true,
    });
    expect(sig).toBe("sig-mwa-fast-1");
    expect(callOrder).toEqual(["sign:11111111111111111111111111111119"]);
    expect(getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(simulateTransaction).not.toHaveBeenCalled();
    clearBlockhashCache();
  });

  it("MWA fast path (preferFastSign) cold cache runs at most 1 pre-sign getLatestBlockhash and invalidates on blockhash retry", async () => {
    clearBlockhashCache();
    const kp = Keypair.generate();
    const getLatestBlockhash = vi
      .fn()
      .mockResolvedValueOnce({
        blockhash: "1111111111111111111111111111111A",
        lastValidBlockHeight: 100,
      })
      .mockResolvedValueOnce({
        blockhash: "1111111111111111111111111111111B",
        lastValidBlockHeight: 200,
      });
    const simulateTransaction = vi.fn();
    const sendRawTransaction = vi
      .fn()
      .mockRejectedValueOnce(new Error("Blockhash not found"))
      .mockResolvedValueOnce("sig-mwa-fast-retry-ok");
    const connection = {
      rpcEndpoint: "https://mwa-fast-cold.test",
      getLatestBlockhash,
      simulateTransaction,
      sendRawTransaction,
      confirmTransaction: vi.fn().mockResolvedValue({ value: { err: null } }),
    } as unknown as Connection;

    const signedHashes: Array<string | undefined> = [];
    const wallet = {
      publicKey: kp.publicKey,
      signTransaction: vi.fn().mockImplementation(async (tx) => {
        signedHashes.push(tx.recentBlockhash);
        tx.sign(kp);
        return tx;
      }),
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sig = await sendIxs(connection, wallet, [makeDummyIx(kp.publicKey)], [], {
        preferFastSign: true,
      });
      expect(sig).toBe("sig-mwa-fast-retry-ok");
      expect(getLatestBlockhash).toHaveBeenCalledTimes(2);
      expect(simulateTransaction).not.toHaveBeenCalled();
      expect(signedHashes).toEqual([
        "1111111111111111111111111111111A",
        "1111111111111111111111111111111B",
      ]);
    } finally {
      errSpy.mockRestore();
      clearBlockhashCache();
    }
  });
});
