// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  MintLayout,
  TOKEN_PROGRAM_ID,
  decodeTransferInstruction,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  type AccountInfo,
} from "@solana/web3.js";
import { DEFAULT_COLLATERAL_MINT } from "@/lib/constants";
import { ataOf } from "@/lib/tokens";
import {
  checkDailySolCap,
  recordDailySol,
  resetSandboxFaucetGuardForTests,
} from "@/lib/sandbox-faucet-guard";
import { resetServerSecurityForTests } from "@/lib/server-security";
import { POST } from "./route";

const MINT = new PublicKey(DEFAULT_COLLATERAL_MINT);
const RECENT_BLOCKHASH = "11111111111111111111111111111111";
const ATA_RENT_LAMPORTS = 2_039_280;
const TARGET_SOL_LAMPORTS = 40_000_000; // 0.04 SOL
const DAILY_SOL_CAP_LAMPORTS = 2_000_000_000; // 2 SOL
const CLAIM_USDT_ATOMS = 100_000_000n; // 100 USDT (6 decimals)

function encodeMintAccount(decimals = 6): AccountInfo<Buffer> {
  const data = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 1_000_000_000_000n,
      decimals,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data
  );
  return {
    data,
    executable: false,
    lamports: 1_461_600,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0,
  };
}

function encodeTokenAccount(owner: PublicKey, amount: bigint): AccountInfo<Buffer> {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode(
    {
      mint: MINT,
      owner,
      amount,
      delegateOption: 0,
      delegate: PublicKey.default,
      state: 1,
      isNativeOption: 0,
      isNative: 0n,
      delegatedAmount: 0n,
      closeAuthorityOption: 0,
      closeAuthority: PublicKey.default,
    },
    data
  );
  return {
    data,
    executable: false,
    lamports: ATA_RENT_LAMPORTS,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0,
  };
}

function makeReq(address: string, ip = "203.0.113.50") {
  return new Request("https://veritas.zephyr110.com/api/faucet", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://veritas.zephyr110.com",
      host: "veritas.zephyr110.com",
      "sec-fetch-site": "same-origin",
      "x-real-ip": ip,
    },
    body: JSON.stringify({ address }),
  });
}

describe("POST /api/faucet (combined 100 USDT + SOL gas top-up)", () => {
  const envKeys = [
    "FAUCET_KEYPAIR_PATH",
    "FAUCET_STATE_PATH",
    "FAUCET_RPC_URL",
    "FAUCET_DAILY_CAP",
    "FAUCET_IP_DAILY_LIMIT",
    "SANDBOX_FAUCET_SOL_AMOUNT",
    "SANDBOX_FAUCET_DAILY_SOL_CAP",
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  let tmpDir: string;
  let statePath: string;
  let payer: Keypair;

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "veritas-main-faucet-"));
    payer = Keypair.generate();
    const keypairPath = path.join(tmpDir, "faucet-payer.json");
    writeFileSync(keypairPath, JSON.stringify(Array.from(payer.secretKey)));
    statePath = path.join(tmpDir, "faucet-state.json");
    process.env.FAUCET_KEYPAIR_PATH = keypairPath;
    process.env.FAUCET_STATE_PATH = statePath;
    process.env.FAUCET_RPC_URL = "https://api.devnet.solana.com";
    resetServerSecurityForTests();
    resetSandboxFaucetGuardForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of envKeys) {
      const prev = savedEnv.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockChainState(opts: {
    recipient: PublicKey;
    recipientSol: number;
    recipientUsdt: bigint | null; // null => no ATA yet
    payerSol?: number;
    payerUsdt?: bigint;
    sendRawImpl?: (rawTx: Buffer | Uint8Array | Array<number>) => Promise<string>;
    confirmImpl?: () => Promise<{ context: { slot: number }; value: { err: null | Record<string, unknown> } }>;
    signatureStatusImpl?: () => Promise<{
      context: { slot: number };
      value: {
        slot: number;
        confirmations: number | null;
        err: null | Record<string, unknown>;
        confirmationStatus: "confirmed" | "finalized";
      } | null;
    }>;
  }) {
    const payerAta = ataOf(MINT, payer.publicKey, TOKEN_PROGRAM_ID);
    const destAta = ataOf(MINT, opts.recipient, TOKEN_PROGRAM_ID);
    const payerSol = opts.payerSol ?? 5_000_000_000;
    const payerUsdt = opts.payerUsdt ?? 10_000_000_000n;
    const sentTxs: Transaction[] = [];

    const getBalance = vi
      .spyOn(Connection.prototype, "getBalance")
      .mockImplementation(async (pk: PublicKey) => {
        if (pk.equals(opts.recipient)) return opts.recipientSol;
        if (pk.equals(payer.publicKey)) return payerSol;
        return 0;
      });
    const getAccountInfo = vi
      .spyOn(Connection.prototype, "getAccountInfo")
      .mockImplementation(async (pk: PublicKey) => {
        if (pk.equals(MINT)) return encodeMintAccount(6);
        if (pk.equals(payerAta)) return encodeTokenAccount(payer.publicKey, payerUsdt);
        if (pk.equals(destAta)) {
          return opts.recipientUsdt === null
            ? null
            : encodeTokenAccount(opts.recipient, opts.recipientUsdt);
        }
        return null;
      });
    const getLatestBlockhash = vi
      .spyOn(Connection.prototype, "getLatestBlockhash")
      .mockResolvedValue({
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: 1_000,
      });
    const sendRawTransaction = vi
      .spyOn(Connection.prototype, "sendRawTransaction")
      .mockImplementation(async (rawTx) => {
        sentTxs.push(Transaction.from(Buffer.from(rawTx)));
        if (opts.sendRawImpl) return opts.sendRawImpl(rawTx);
        return "5fakeSigMainFaucet1111111111111111111111111111111111111111111111111111111111111111";
      });
    const confirmTransaction = vi
      .spyOn(Connection.prototype, "confirmTransaction")
      .mockImplementation(async () => {
        if (opts.confirmImpl) return opts.confirmImpl();
        return { context: { slot: 100 }, value: { err: null } };
      });
    const getSignatureStatus = vi
      .spyOn(Connection.prototype, "getSignatureStatus")
      .mockImplementation(async () => {
        if (opts.signatureStatusImpl) return opts.signatureStatusImpl();
        return { context: { slot: 100 }, value: null };
      });

    return {
      payerAta,
      destAta,
      sentTxs,
      getBalance,
      getAccountInfo,
      getLatestBlockhash,
      sendRawTransaction,
      confirmTransaction,
      getSignatureStatus,
    };
  }

  it("(a) tops up a fresh devnet wallet to 0.04 SOL + creates ATA + sends 100 USDT atomically and enforces 24h combined cooldown", async () => {
    const recipient = Keypair.generate().publicKey;
    const mock = mockChainState({
      recipient,
      recipientSol: 0,
      recipientUsdt: null,
    });

    const res = await POST(makeReq(recipient.toBase58()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      solTopUpLamports: number;
      solLamports: number;
      usdtAmount: string;
      usdtDecimals: number;
    };
    expect(body).toMatchObject({
      ok: true,
      solTopUpLamports: TARGET_SOL_LAMPORTS,
      solLamports: TARGET_SOL_LAMPORTS,
      usdtAmount: CLAIM_USDT_ATOMS.toString(),
      usdtDecimals: 6,
    });

    expect(mock.sentTxs).toHaveLength(1);
    const tx = mock.sentTxs[0];
    expect(tx.instructions).toHaveLength(3);

    // 1. SystemProgram transfer of 0.04 SOL
    expect(tx.instructions[0].programId.equals(SystemProgram.programId)).toBe(true);
    const solTransfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
    expect(solTransfer.fromPubkey.equals(payer.publicKey)).toBe(true);
    expect(solTransfer.toPubkey.equals(recipient)).toBe(true);
    expect(solTransfer.lamports).toBe(BigInt(TARGET_SOL_LAMPORTS));

    // 2. Idempotent ATA creation
    expect(tx.instructions[1].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(tx.instructions[1].keys[1].pubkey.equals(mock.destAta)).toBe(true);

    // 3. SPL transfer of 100 USDT
    const splTransfer = decodeTransferInstruction(tx.instructions[2]);
    expect(splTransfer.keys.source.pubkey.equals(mock.payerAta)).toBe(true);
    expect(splTransfer.keys.destination.pubkey.equals(mock.destAta)).toBe(true);
    expect(splTransfer.data.amount).toBe(CLAIM_USDT_ATOMS);

    // Shared daily SOL cap accounted for 0.04 SOL + ATA rent
    const spent = TARGET_SOL_LAMPORTS + ATA_RENT_LAMPORTS;
    expect(checkDailySolCap(DAILY_SOL_CAP_LAMPORTS - spent, DAILY_SOL_CAP_LAMPORTS)).toBe(true);
    expect(checkDailySolCap(DAILY_SOL_CAP_LAMPORTS - spent + 1, DAILY_SOL_CAP_LAMPORTS)).toBe(false);

    // 24h cooldown covers the combined claim: re-claiming immediately returns 429 without sending
    const persisted = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, number>;
    expect(persisted[recipient.toBase58()]).toBeGreaterThan(0);

    // Release 10s address lock by simulating cooldown state check via fresh guard reset while keeping statePath
    resetSandboxFaucetGuardForTests();
    const res2 = await POST(makeReq(recipient.toBase58()));
    expect(res2.status).toBe(429);
    expect(await res2.json()).toEqual({ error: "cooldown" });
    expect(mock.sendRawTransaction).toHaveBeenCalledTimes(1);
  });

  it("tops up only the missing SOL delta for a partially-funded wallet with an existing ATA", async () => {
    const recipient = Keypair.generate().publicKey;
    const mock = mockChainState({
      recipient,
      recipientSol: 15_000_000, // 0.015 SOL
      recipientUsdt: 50_000_000n,
    });

    const res = await POST(makeReq(recipient.toBase58()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { solTopUpLamports: number; solLamports: number };
    expect(body.solTopUpLamports).toBe(25_000_000);
    expect(body.solLamports).toBe(TARGET_SOL_LAMPORTS);

    expect(mock.sentTxs).toHaveLength(1);
    const tx = mock.sentTxs[0];
    expect(tx.instructions).toHaveLength(2);
    const solTransfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
    expect(solTransfer.lamports).toBe(25_000_000n);
    const splTransfer = decodeTransferInstruction(tx.instructions[1]);
    expect(splTransfer.data.amount).toBe(CLAIM_USDT_ATOMS);
  });

  it("(b) sends USDT only and moves zero SOL when the wallet is already at or above 0.04 SOL", async () => {
    const recipient = Keypair.generate().publicKey;
    const mock = mockChainState({
      recipient,
      recipientSol: 75_000_000, // 0.075 SOL (>= 0.04 SOL)
      recipientUsdt: 0n,
    });

    const res = await POST(makeReq(recipient.toBase58()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      solTopUpLamports: number;
      solLamports: number;
      usdtAmount: string;
    };
    expect(body).toMatchObject({
      ok: true,
      solTopUpLamports: 0,
      solLamports: 75_000_000,
      usdtAmount: CLAIM_USDT_ATOMS.toString(),
    });

    expect(mock.sentTxs).toHaveLength(1);
    const tx = mock.sentTxs[0];
    expect(tx.instructions).toHaveLength(1);
    expect(tx.instructions.some((ix) => ix.programId.equals(SystemProgram.programId))).toBe(false);
    const splTransfer = decodeTransferInstruction(tx.instructions[0]);
    expect(splTransfer.data.amount).toBe(CLAIM_USDT_ATOMS);

    // Zero lamports charged to daily SOL cap
    expect(checkDailySolCap(DAILY_SOL_CAP_LAMPORTS, DAILY_SOL_CAP_LAMPORTS)).toBe(true);
  });

  it("(b) counts ATA rent in the SOL budget without moving user SOL when wallet has >=0.04 SOL but no ATA", async () => {
    const recipient = Keypair.generate().publicKey;
    const mock = mockChainState({
      recipient,
      recipientSol: 100_000_000, // 0.1 SOL
      recipientUsdt: null, // missing ATA
    });

    const res = await POST(makeReq(recipient.toBase58()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { solTopUpLamports: number; solLamports: number };
    expect(body.solTopUpLamports).toBe(0);
    expect(body.solLamports).toBe(100_000_000);

    expect(mock.sentTxs).toHaveLength(1);
    const tx = mock.sentTxs[0];
    expect(tx.instructions).toHaveLength(2);
    expect(tx.instructions.some((ix) => ix.programId.equals(SystemProgram.programId))).toBe(false);
    expect(tx.instructions[0].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(decodeTransferInstruction(tx.instructions[1]).data.amount).toBe(CLAIM_USDT_ATOMS);

    // ATA rent was charged against daily SOL cap
    expect(
      checkDailySolCap(DAILY_SOL_CAP_LAMPORTS - ATA_RENT_LAMPORTS, DAILY_SOL_CAP_LAMPORTS)
    ).toBe(true);
    expect(
      checkDailySolCap(DAILY_SOL_CAP_LAMPORTS - ATA_RENT_LAMPORTS + 1, DAILY_SOL_CAP_LAMPORTS)
    ).toBe(false);
  });

  it("(c) enforces the shared 2 SOL/day global cap cleanly before sending, never half-completing a claim", async () => {
    // Simulate 1.97 SOL already disbursed today (e.g. via sandbox or earlier main claims)
    recordDailySol(1_970_000_000);

    const freshWallet = Keypair.generate().publicKey;
    const mockFresh = mockChainState({
      recipient: freshWallet,
      recipientSol: 0,
      recipientUsdt: null,
    });

    const cappedRes = await POST(makeReq(freshWallet.toBase58(), "203.0.113.51"));
    expect(cappedRes.status).toBe(503);
    expect(await cappedRes.json()).toEqual({ error: "daily_sol_cap" });
    expect(mockFresh.sendRawTransaction).not.toHaveBeenCalled();

    // State file was NOT written (user is not burned by a 24h cooldown on a rejected claim)
    expect(() => readFileSync(statePath, "utf8")).toThrow();

    // A wallet needing 0 SOL (already >=0.04 SOL with existing ATA) can still claim USDT
    vi.restoreAllMocks();
    const fundedWallet = Keypair.generate().publicKey;
    const mockFunded = mockChainState({
      recipient: fundedWallet,
      recipientSol: 100_000_000,
      recipientUsdt: 0n,
    });
    const okRes = await POST(makeReq(fundedWallet.toBase58(), "203.0.113.52"));
    expect(okRes.status).toBe(200);
    expect(mockFunded.sendRawTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns 503 empty (matching sandbox) when payer lacks SOL or USDT reserves, without sending", async () => {
    const walletA = Keypair.generate().publicKey;
    const mockLowSol = mockChainState({
      recipient: walletA,
      recipientSol: 0,
      recipientUsdt: null,
      payerSol: 30_000_000, // below 0.04 SOL + ATA rent + fee buffer
      payerUsdt: 10_000_000_000n,
    });

    const lowSolRes = await POST(makeReq(walletA.toBase58(), "203.0.113.60"));
    expect(lowSolRes.status).toBe(503);
    expect(await lowSolRes.json()).toEqual({ error: "empty" });
    expect(mockLowSol.sendRawTransaction).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    const walletB = Keypair.generate().publicKey;
    const mockLowUsdt = mockChainState({
      recipient: walletB,
      recipientSol: 0,
      recipientUsdt: null,
      payerSol: 5_000_000_000,
      payerUsdt: 50_000_000n, // only 50 USDT (< 100 USDT)
    });

    const lowUsdtRes = await POST(makeReq(walletB.toBase58(), "203.0.113.61"));
    expect(lowUsdtRes.status).toBe(503);
    expect(await lowUsdtRes.json()).toEqual({ error: "empty" });
    expect(mockLowUsdt.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("recovers idempotently on retry if attempt 0 landed on-chain despite a confirmation timeout", async () => {
    const recipient = Keypair.generate().publicKey;
    let confirmCalls = 0;
    const mock = mockChainState({
      recipient,
      recipientSol: 0,
      recipientUsdt: null,
      confirmImpl: async () => {
        confirmCalls += 1;
        throw new Error("confirmation timeout");
      },
      signatureStatusImpl: async () => ({
        context: { slot: 105 },
        value: { slot: 105, confirmations: null, err: null, confirmationStatus: "confirmed" },
      }),
    });

    const res = await POST(makeReq(recipient.toBase58(), "203.0.113.70"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; solTopUpLamports: number };
    expect(body.ok).toBe(true);
    expect(body.solTopUpLamports).toBe(TARGET_SOL_LAMPORTS);
    expect(confirmCalls).toBe(1);
    expect(mock.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(mock.getSignatureStatus).toHaveBeenCalledTimes(1);
  });
});
