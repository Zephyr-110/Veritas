import { readFileSync, writeFileSync } from "fs";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { DEFAULT_COLLATERAL_MINT } from "@/lib/constants";
import { ataOf, fetchMintMeta, unpackAmount } from "@/lib/tokens";
import {
  acquireAddressLock,
  checkDailySolCap,
  extractClientIp,
  recordDailySol,
  releaseAddressLock,
} from "@/lib/sandbox-faucet-guard";
import {
  checkRateLimit,
  recordRateLimit,
  validateFaucetRequest,
} from "@/lib/server-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CLAIM_AMOUNT = 100n;
const ATA_RENT_LAMPORTS = 2_039_280;
const FEE_BUFFER_LAMPORTS = 50_000;
const COOLDOWN_MS = 24 * 60 * 60 * 1000;
const BURST_WINDOW_MS = 60_000;
const BURST_LIMIT = 10;
const DAILY_CAP = 200;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

type ClaimState = Record<string, number>;

function loadState(path: string): ClaimState {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ClaimState;
  } catch {
    return {};
  }
}

export async function POST(req: Request) {
  const keypairPath = process.env.FAUCET_KEYPAIR_PATH;
  if (!keypairPath) {
    return Response.json({ error: "disabled" }, { status: 404 });
  }
  const guard = validateFaucetRequest(req);
  if (!guard.ok) {
    return Response.json({ error: guard.error }, { status: guard.status });
  }

  const ip = extractClientIp(req);
  if (!checkRateLimit("faucet-burst", ip, BURST_LIMIT, BURST_WINDOW_MS)) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }
  recordRateLimit("faucet-burst", ip, BURST_WINDOW_MS);

  let address: string;
  try {
    const body = (await req.json()) as { address?: string };
    address = new PublicKey(String(body.address ?? "").trim()).toBase58();
  } catch {
    return Response.json({ error: "bad_address" }, { status: 400 });
  }

  const ipDailyLimit = envPositiveInt("FAUCET_IP_DAILY_LIMIT", 5);
  if (!checkRateLimit("faucet-ip-day", ip, ipDailyLimit, COOLDOWN_MS)) {
    return Response.json({ error: "ip_limit" }, { status: 429 });
  }

  if (!acquireAddressLock(address)) {
    return Response.json({ error: "locked" }, { status: 429 });
  }
  let keepCooldown = false;
  try {
    const res = await claim(address, keypairPath, ip, ipDailyLimit, () => {
      keepCooldown = true;
    });
    if (res.ok) keepCooldown = true;
    return res;
  } finally {
    releaseAddressLock(address, { keepCooldown });
  }
}

async function claim(
  address: string,
  keypairPath: string,
  ip: string,
  ipDailyLimit: number,
  onTxAttempt: () => void
) {
  const statePath = process.env.FAUCET_STATE_PATH ?? "/tmp/veritas-faucet.json";
  const state = loadState(statePath);
  const now = Date.now();
  const last = state[address] ?? 0;
  if (now - last < COOLDOWN_MS) {
    return Response.json({ error: "cooldown" }, { status: 429 });
  }
  const dailyCap = envPositiveInt("FAUCET_DAILY_CAP", DAILY_CAP);
  const claimedToday = Object.values(state).filter((ts) => now - ts < COOLDOWN_MS).length;
  if (claimedToday >= dailyCap) {
    return Response.json({ error: "daily_cap" }, { status: 429 });
  }
  if (!checkRateLimit("faucet-ip-day", ip, ipDailyLimit, COOLDOWN_MS, now)) {
    return Response.json({ error: "ip_limit" }, { status: 429 });
  }

  const targetSolLamports = Math.round(envNumber("SANDBOX_FAUCET_SOL_AMOUNT", 0.04) * 1e9);
  const dailySolCapLamports = Math.round(envNumber("SANDBOX_FAUCET_DAILY_SOL_CAP", 2) * 1e9);

  let payer: Keypair;
  try {
    const secret = Uint8Array.from(JSON.parse(readFileSync(keypairPath, "utf8")) as number[]);
    payer = Keypair.fromSecretKey(secret);
  } catch {
    return Response.json({ error: "failed" }, { status: 500 });
  }

  const rpc = (
    process.env.FAUCET_RPC_URL ||
    process.env.SOLANA_RPC ||
    process.env.NEXT_PUBLIC_SOLANA_RPC ||
    "https://api.devnet.solana.com"
  ).trim();
  const connection = new Connection(rpc, "confirmed");
  const mint = new PublicKey(DEFAULT_COLLATERAL_MINT);
  const recipient = new PublicKey(address);

  const recordSuccess = (solBudgetSpent: number) => {
    const updated = loadState(statePath);
    updated[address] = Date.now();
    recordRateLimit("faucet-ip-day", ip, COOLDOWN_MS);
    recordDailySol(solBudgetSpent);
    try {
      writeFileSync(statePath, JSON.stringify(updated));
    } catch {
      // state persistence is best-effort; the transfer already happened
    }
  };

  // The public devnet RPC rate-limits this box's IP in bursts; retry the
  // whole flow once. Before the retry, check the previous signature and the
  // destination balance: if the atomic transfer already landed despite the
  // error, do not send twice.
  let baselineUsdt: bigint | null = null;
  let lastSig: string | null = null;
  let lastSolBudget = 0;
  let lastNeedSol = 0;
  let lastUsdtAmount = 0n;
  let lastUsdtDecimals = 6;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (attempt > 0 && lastSig) {
        const st = await connection.getSignatureStatus(lastSig, {
          searchTransactionHistory: true,
        });
        if (
          st.value &&
          st.value.err === null &&
          (st.value.confirmationStatus === "confirmed" ||
            st.value.confirmationStatus === "finalized")
        ) {
          const settledLamports = await connection.getBalance(recipient, "confirmed");
          recordSuccess(lastSolBudget);
          return Response.json({
            ok: true,
            signature: lastSig,
            solLamports: settledLamports,
            solTopUpLamports: lastNeedSol,
            usdtAmount: lastUsdtAmount.toString(),
            usdtDecimals: lastUsdtDecimals,
          });
        }
      }

      const meta = await fetchMintMeta(connection, mint);
      const usdtAmount = CLAIM_AMOUNT * 10n ** BigInt(meta.decimals);
      const destAta = ataOf(mint, recipient, meta.tokenProgram);
      const sourceAta = ataOf(mint, payer.publicKey, meta.tokenProgram);

      const [lamports, destAtaInfo] = await Promise.all([
        connection.getBalance(recipient, "confirmed"),
        connection.getAccountInfo(destAta, "confirmed"),
      ]);
      const usdtAtoms = unpackAmount(destAta, destAtaInfo, meta.tokenProgram);
      const needSol = lamports < targetSolLamports ? targetSolLamports - lamports : 0;
      const needAta = !destAtaInfo;
      const solBudget = needSol + (needAta ? ATA_RENT_LAMPORTS : 0);

      if (baselineUsdt === null) baselineUsdt = usdtAtoms;
      if (attempt > 0 && usdtAtoms >= baselineUsdt + usdtAmount) {
        // previous attempt's atomic transfer landed; fall through to success
        recordSuccess(lastSolBudget);
        return Response.json({
          ok: true,
          signature: lastSig,
          solLamports: lamports,
          solTopUpLamports: lastNeedSol,
          usdtAmount: usdtAmount.toString(),
          usdtDecimals: meta.decimals,
        });
      }

      if (!checkDailySolCap(solBudget, dailySolCapLamports)) {
        return Response.json({ error: "daily_sol_cap" }, { status: 503 });
      }

      const [payerLamports, sourceInfo] = await Promise.all([
        connection.getBalance(payer.publicKey, "confirmed"),
        connection.getAccountInfo(sourceAta, "confirmed"),
      ]);
      if (payerLamports < solBudget + FEE_BUFFER_LAMPORTS) {
        return Response.json({ error: "empty" }, { status: 503 });
      }
      const sourceBalance = unpackAmount(sourceAta, sourceInfo, meta.tokenProgram);
      if (sourceBalance < usdtAmount) {
        return Response.json({ error: "empty" }, { status: 503 });
      }

      const ixs: TransactionInstruction[] = [];
      if (needSol > 0) {
        ixs.push(
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: recipient,
            lamports: needSol,
          })
        );
      }
      if (needAta) {
        ixs.push(
          createAssociatedTokenAccountIdempotentInstruction(
            payer.publicKey,
            destAta,
            recipient,
            mint,
            meta.tokenProgram
          )
        );
      }
      ixs.push(
        createTransferInstruction(
          sourceAta,
          destAta,
          payer.publicKey,
          usdtAmount,
          [],
          meta.tokenProgram
        )
      );

      onTxAttempt();
      lastSolBudget = solBudget;
      lastNeedSol = needSol;
      lastUsdtAmount = usdtAmount;
      lastUsdtDecimals = meta.decimals;

      const latest = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction();
      tx.feePayer = payer.publicKey;
      tx.recentBlockhash = latest.blockhash;
      tx.add(...ixs);
      tx.sign(payer);

      lastSig = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3,
      });
      const conf = await connection.confirmTransaction(
        {
          signature: lastSig,
          blockhash: latest.blockhash,
          lastValidBlockHeight: latest.lastValidBlockHeight,
        },
        "confirmed"
      );
      if (conf.value.err) {
        throw new Error("tx_failed");
      }

      recordSuccess(solBudget);
      return Response.json({
        ok: true,
        signature: lastSig,
        solLamports: lamports + needSol,
        solTopUpLamports: needSol,
        usdtAmount: usdtAmount.toString(),
        usdtDecimals: meta.decimals,
      });
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      return Response.json({ error: "failed" }, { status: 500 });
    }
  }
  return Response.json({ error: "failed" }, { status: 500 });
}
