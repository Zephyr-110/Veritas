import { SendTransactionError } from "@solana/web3.js";
import { hasKey, t } from "@/i18n/store";

export class ConfirmedTransactionError extends Error {
  constructor() {
    super("errors.txFailed");
  }
}

export function isBlockhashExpiredError(err: unknown): boolean {
  return parseTxError(err) === "errors.blockhash";
}

export function isSubmissionRejection(err: unknown) {
  return err instanceof ConfirmedTransactionError || err instanceof SendTransactionError;
}

const ERRORS: Record<number, string> = {
  6000: "errors.notOpen",
  6001: "errors.cannotRedeem",
  6002: "errors.cannotMerge",
  6003: "errors.expired",
  6004: "errors.notExpired",
  6005: "errors.invalidAmount",
  6006: "errors.notEnoughTokens",
  6007: "errors.emptyPool",
  6008: "errors.slippage",
  6009: "errors.lpZero",
  6010: "errors.wrongMint",
  6011: "errors.onlyWinner",
  6012: "errors.invalidPrice",
  6013: "errors.invalidLiquidity",
  6014: "errors.math",
  6015: "errors.invalidDuration",
  6016: "errors.invalidBudget",
  6017: "errors.notFirstPrint",
  6018: "errors.outsideWindow",
  6019: "errors.noCreator",
  6020: "errors.noArriveFinishTs",
  6021: "errors.marketIsOpen",
  6022: "errors.invalidOracleInput",
  6023: "errors.oracleDigestMismatch",
  6024: "errors.wrongNumberOfSignatures",
  6025: "errors.invalidOracleSignature",
  6026: "errors.unauthorizedOracleSigner",
  6027: "errors.duplicateOracleSigner",
  6028: "errors.wrongOracleState",
  6029: "errors.badFeedAccount",
  6030: "errors.feedNotAllowed",
  6031: "errors.snapshotFull",
  6032: "errors.snapshotOutOfWindow",
  6033: "errors.snapshotStale",
  6034: "errors.unableCompleteCheckout",
  6035: "errors.unsupportedDecimals",
};

const FRAMEWORK_ERRORS: Record<number, string> = {
  2012: "errors.wrongMint",
  3012: "errors.ataMissing",
};

function readErrText(err: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (!err || typeof err !== "object" || depth > 6) return String(err ?? "");
  if (seen.has(err)) return "";
  seen.add(err);
  const anyErr = err as {
    name?: string;
    code?: unknown;
    message?: string;
    logs?: string[];
    transactionLogs?: string[];
    transactionMessage?: string;
    error?: unknown;
    cause?: unknown;
  };
  const codeText =
    typeof anyErr.code === "string" || typeof anyErr.code === "number"
      ? `code=${String(anyErr.code)}`
      : "";
  const logs = Array.isArray(anyErr.logs)
    ? anyErr.logs.join("\n")
    : Array.isArray(anyErr.transactionLogs)
      ? anyErr.transactionLogs.join("\n")
      : "";
  const nestedParts: string[] = [];
  if (anyErr.error && anyErr.error !== err) {
    nestedParts.push(readErrText(anyErr.error, depth + 1, seen));
  }
  if (anyErr.cause && anyErr.cause !== err && anyErr.cause !== anyErr.error) {
    nestedParts.push(readErrText(anyErr.cause, depth + 1, seen));
  }
  return `${anyErr.name ?? ""}\n${codeText}\n${anyErr.message ?? ""}\n${anyErr.transactionMessage ?? ""}\n${logs}\n${nestedParts.join("\n")}\n${String(err)}`;
}

export function parseTxError(err: unknown): string {
  const text = readErrText(err);

  const named = text.match(/Error Code: ([A-Za-z0-9_]+)\. Error Number: (\d+)/);
  if (named) {
    const code = Number(named[2]);
    if (ERRORS[code]) return ERRORS[code];
    if (FRAMEWORK_ERRORS[code]) return FRAMEWORK_ERRORS[code];
  }

  const hex = text.match(/custom program error: 0x([0-9a-fA-F]+)/);
  if (hex) {
    const code = parseInt(hex[1], 16);
    if (ERRORS[code]) return ERRORS[code];
  }

  const dec = text.match(/custom program error: (\d+)/);
  if (dec) {
    const code = Number(dec[1]);
    if (ERRORS[code]) return ERRORS[code];
  }

  if (/errors\.[a-zA-Z0-9]+/.test(text)) {
    const key = text.match(/errors\.[a-zA-Z0-9]+/)?.[0];
    if (key && hasKey(key)) return key;
  }

  if (/Transfer: insufficient lamports|insufficient lamports|AccountNotFound|Attempt to debit an account but found no record of a prior credit/i.test(text)) {
    return "errors.noSol";
  }
  if (/Error:\s*insufficient funds/i.test(text)) return "errors.notEnoughTokens";
  if (/insufficient funds/i.test(text)) return "errors.insufficient";
  if (/Account does not exist|could not find account/i.test(text)) return "errors.accountMissing";
  if (/Invalid public key|Non-base58|Invalid address/i.test(text)) return "errors.badAddress";
  if (/Blockhash not found|TransactionExpiredBlockheightExceededError|block height exceeded/i.test(text)) {
    return "errors.blockhash";
  }
  if (/ERROR_WALLET_NOT_LAUNCHED|MwaWalletNotLaunchedError/i.test(text)) {
    return "errors.walletNotLaunched";
  }
  if (/ERROR_REAUTH_CLEARED|MwaReauthClearedError/i.test(text)) {
    return "errors.walletReauthFailed";
  }
  if (/Wallet connection cancelled|Connection cancelled|ERROR_ASSOCIATION_CANCELLED/i.test(text)) {
    return "errors.walletCancelled";
  }
  if (/authorization request declined|authorization failed|ERROR_AUTHORIZATION_FAILED|CancellationException/i.test(text)) {
    return "errors.walletAuthRejected";
  }
  if (/Local Network Access permission|ERROR_LOOPBACK_ACCESS_BLOCKED/i.test(text)) {
    return "errors.walletLoopbackBlocked";
  }
  if (/Failed to connect to the wallet websocket|Timed out waiting for the wallet to connect|ERROR_SESSION_TIMEOUT/i.test(text)) {
    return "errors.walletSessionTimeout";
  }
  if (/wallet session (?:closed|dropped|was closed|encountered a transport error|ended)|ERROR_SESSION_CLOSED/i.test(text)) {
    return "errors.walletSessionClosed";
  }
  if (/Found no installed wallet|ERROR_WALLET_NOT_FOUND/i.test(text)) {
    return "errors.walletNotFound";
  }
  if (/incompatible with mobile wallet adapter|secure context|ERROR_BROWSER_NOT_SUPPORTED|ERROR_SECURE_CONTEXT_REQUIRED/i.test(text)) {
    return "errors.walletUnsupported";
  }
  if (/User rejected|rejected the request/i.test(text)) return "errors.rejected";
  if (/401|403|api[- ]?key|forbidden|unauthorized/i.test(text)) return "errors.rpcAuth";
  if (/429|rate limit|too many requests/i.test(text)) return "errors.rpcRate";
  if (/failed to fetch|Failed to fetch|ECONNREFUSED|network|ERR_NAME_NOT_RESOLVED/i.test(text)) return "errors.rpc";
  if (/Connect a wallet first|WalletNotConnected|WalletNotReady|WalletNotSelected/i.test(text)) return "errors.connectWallet";
  if (/No instructions to send/i.test(text)) return "errors.noIxs";
  if (/Collateral mint not found/i.test(text)) return "errors.mintNotFound";
  if (/WalletSignTransactionError|WalletSendTransactionError|Unexpected error/i.test(text)) return "errors.walletSign";

  return "errors.txFailed";
}

export type RawTxErrorSummary = {
  name: string;
  message: string;
  classifiedAs: string;
  logs?: string[];
  cause?: { name: string; message: string };
};

const loggedTxErrors = new WeakSet<object>();

export function describeRawTxError(err: unknown): RawTxErrorSummary {
  const anyErr =
    err && typeof err === "object"
      ? (err as {
          name?: unknown;
          message?: unknown;
          logs?: unknown;
          transactionLogs?: unknown;
          error?: unknown;
          cause?: unknown;
        })
      : null;
  const name =
    anyErr && typeof anyErr.name === "string" && anyErr.name
      ? anyErr.name
      : err instanceof Error
        ? err.name
        : typeof err;
  const message =
    anyErr && typeof anyErr.message === "string" ? anyErr.message : String(err ?? "");
  const rawLogs = Array.isArray(anyErr?.logs)
    ? anyErr.logs.map(String)
    : Array.isArray(anyErr?.transactionLogs)
      ? anyErr.transactionLogs.map(String)
      : undefined;
  const nested =
    anyErr?.error && anyErr.error !== err
      ? anyErr.error
      : anyErr?.cause && anyErr.cause !== err
        ? anyErr.cause
        : undefined;
  const nestedObj =
    nested && typeof nested === "object"
      ? (nested as { name?: unknown; message?: unknown })
      : null;
  const cause =
    nested !== undefined
      ? {
          name:
            nestedObj && typeof nestedObj.name === "string" && nestedObj.name
              ? nestedObj.name
              : typeof nested,
          message:
            nestedObj && typeof nestedObj.message === "string"
              ? nestedObj.message
              : String(nested),
        }
      : undefined;
  return {
    name,
    message,
    classifiedAs: parseTxError(err),
    ...(rawLogs ? { logs: rawLogs } : {}),
    ...(cause ? { cause } : {}),
  };
}

export function logTxError(context: string, err: unknown): void {
  if (err && typeof err === "object") {
    loggedTxErrors.add(err);
  }
  console.error(`[veritas-tx] ${context}`, describeRawTxError(err), err);
}

export function logTxErrorOnce(context: string, err: unknown): void {
  if (err && typeof err === "object" && loggedTxErrors.has(err)) {
    return;
  }
  logTxError(context, err);
}

const WALLET_SIGNING_ERROR_KEYS = new Set([
  "errors.walletSign",
  "errors.walletNotLaunched",
  "errors.walletReauthFailed",
  "errors.walletAuthRejected",
  "errors.walletSessionClosed",
  "errors.walletSessionTimeout",
  "errors.walletLoopbackBlocked",
  "errors.walletNotFound",
  "errors.walletUnsupported",
  "errors.walletCancelled",
  "errors.rejected",
]);

export function isWalletSigningFailure(err: unknown): boolean {
  const key = parseTxError(err);
  if (WALLET_SIGNING_ERROR_KEYS.has(key)) return true;
  const chain = extractErrorCauseChain(err);
  return chain.some((node) =>
    /WalletSignTransaction|WalletSendTransaction|SolanaMobileWalletAdapter|Mwa|PhantomDeeplink/i.test(
      node.name
    )
  );
}

export type RawErrorChainNode = {
  name: string;
  code?: string | number;
  message: string;
};

export function extractErrorCauseChain(err: unknown, maxDepth = 8): RawErrorChainNode[] {
  const chain: RawErrorChainNode[] = [];
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number) => {
    if (node === undefined || node === null || depth > maxDepth) return;
    if (typeof node !== "object") {
      chain.push({ name: typeof node, message: String(node) });
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);

    const anyErr = node as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      jsonRpcMessageId?: unknown;
      error?: unknown;
      cause?: unknown;
    };
    const name =
      typeof anyErr.name === "string" && anyErr.name
        ? anyErr.name
        : node instanceof Error
          ? node.name
          : "Error";
    const code =
      typeof anyErr.code === "string" || typeof anyErr.code === "number"
        ? anyErr.code
        : undefined;
    const message = typeof anyErr.message === "string" ? anyErr.message : String(node);
    chain.push({ name, ...(code !== undefined ? { code } : {}), message });

    const nextCandidates: unknown[] = [];
    if (anyErr.error && anyErr.error !== node) nextCandidates.push(anyErr.error);
    if (anyErr.cause && anyErr.cause !== node && anyErr.cause !== anyErr.error) {
      nextCandidates.push(anyErr.cause);
    }
    for (const next of nextCandidates) {
      walk(next, depth + 1);
    }
  };

  walk(err, 0);
  return chain;
}

export function formatRawSigningError(err: unknown): string {
  const chain = extractErrorCauseChain(err);
  if (chain.length === 0) return "";

  const parts: string[] = [];
  for (let i = 0; i < chain.length; i += 1) {
    const node = chain[i];
    const label = node.code !== undefined ? `${node.name}(code=${node.code})` : node.name;
    const formatted = node.message ? `${label}: ${node.message}` : label;
    // Drop redundant middle generic `Error` wrappers that add no new name/code/message
    if (
      i > 0 &&
      node.name === "Error" &&
      node.code === undefined &&
      chain.some(
        (other, idx) =>
          idx !== i &&
          other.message === node.message &&
          (other.name !== "Error" || other.code !== undefined)
      )
    ) {
      continue;
    }
    if (!parts.includes(formatted)) {
      parts.push(formatted);
    }
  }

  const normalized = parts.join(" <- ").replace(/\s+/g, " ").trim();
  return normalized.length > 520 ? `${normalized.slice(0, 517)}...` : normalized;
}

/**
 * Formats a toast detail string for transaction failures.
 * For wallet/signing failures, always appends raw error diagnostics (`name`, `message`, `cause`)
 * alongside the localized message so mobile/MWA issues are never masked behind generic copy.
 */
export function formatSigningErrorDetail(
  err: unknown,
  translate: (key: string) => string = t
): string {
  const key = parseTxError(err);
  if (!isWalletSigningFailure(err)) {
    return key;
  }
  const localized = hasKey(key) ? translate(key) : translate("errors.txFailed");
  const raw = formatRawSigningError(err);
  return raw ? `${localized} [${raw}]` : localized;
}

/**
 * Formats a toast detail string for wallet adapter / connection failures with the same
 * raw error chain disclosure (`name`, `code`, `message`, `cause`) as signing failures.
 */
export function formatWalletErrorDetail(
  err: unknown,
  translate: (key: string) => string = t
): string | undefined {
  const key = parseTxError(err);
  const raw = formatRawSigningError(err);
  if (key === "errors.txFailed") {
    return raw ? `[${raw}]` : undefined;
  }
  const localized = hasKey(key) ? translate(key) : translate("errors.txFailed");
  return raw ? `${localized} [${raw}]` : localized;
}

export function localizeError(raw: string | null | undefined): string {
  if (!raw) return t("errors.txFailed");
  if (hasKey(raw)) return t(raw);
  return t("errors.txFailed");
}
