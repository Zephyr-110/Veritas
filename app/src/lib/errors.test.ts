import { describe, it, expect, vi, afterEach } from "vitest";
import {
  describeRawTxError,
  extractErrorCauseChain,
  formatRawSigningError,
  formatSigningErrorDetail,
  formatWalletErrorDetail,
  isBlockhashExpiredError,
  isWalletSigningFailure,
  logTxError,
  logTxErrorOnce,
  parseTxError,
  localizeError,
} from "@/lib/errors";
import { setLocale } from "@/i18n/store";

afterEach(() => {
  setLocale("en");
  vi.restoreAllMocks();
});

describe("errors", () => {
  describe("parseTxError", () => {
    it("extracts named Anchor error code", () => {
      const err = {
        name: "Error",
        message: "AnchorError caused by account",
        logs: ["Error Code: NotEnoughTokens. Error Number: 6006."],
      };
      expect(parseTxError(err)).toBe("errors.notEnoughTokens");
    });
    it("extracts custom program error hex", () => {
      expect(parseTxError({ message: "Transaction failed: custom program error: 0x1778" })).toBe(
        "errors.slippage"
      ); // 6008 = 0x1778
    });
    it("extracts custom program error decimal", () => {
      expect(parseTxError({ message: "custom program error: 6006" })).toBe("errors.notEnoughTokens");
    });
    it("maps common RPC/network messages", () => {
      expect(parseTxError({ message: "Account does not exist" })).toBe("errors.accountMissing");
      expect(parseTxError({ message: "wallet rejected the request" })).toBe("errors.rejected");
      expect(parseTxError({ message: "Wallet connection cancelled by user" })).toBe(
        "errors.walletCancelled"
      );
      expect(parseTxError({ message: "authorization request declined" })).toBe(
        "errors.walletAuthRejected"
      );
      expect(parseTxError({ message: "Local Network Access permission denied" })).toBe(
        "errors.walletLoopbackBlocked"
      );
      expect(
        parseTxError({
          message: "Failed to connect to the wallet websocket at ws://localhost:54321/solana-wallet.",
        })
      ).toBe("errors.walletSessionTimeout");
      expect(
        parseTxError({
          message: "The wallet session closed before a response was received.",
        })
      ).toBe("errors.walletSessionClosed");
      expect(
        parseTxError({
          message: "Found no installed wallet that supports the mobile wallet protocol.",
        })
      ).toBe("errors.walletNotFound");
      expect(
        parseTxError({
          message: "The mobile wallet adapter protocol must be used in a secure context (`https`).",
        })
      ).toBe("errors.walletUnsupported");
      expect(parseTxError({ message: "ECONNREFUSED" })).toBe("errors.rpc");
      expect(parseTxError({ message: "429 rate limit" })).toBe("errors.rpcRate");
    });
    it("distinguishes SOL rent shortage, SPL token shortage, ATA missing, and wallet sign errors", () => {
      expect(
        parseTxError({
          message: '{"InstructionError":[1,{"Custom":1}]}',
          logs: ["Transfer: insufficient lamports 650240, need 3480720"],
        })
      ).toBe("errors.noSol");
      expect(parseTxError({ message: "AccountNotFound" })).toBe("errors.noSol");
      expect(
        parseTxError({
          message: "custom program error: 0x1",
          logs: ["Program log: Error: insufficient funds"],
        })
      ).toBe("errors.notEnoughTokens");
      expect(
        parseTxError({
          logs: ["AnchorError caused by account: creator_collateral_ata. Error Code: AccountNotInitialized. Error Number: 3012."],
        })
      ).toBe("errors.ataMissing");
      expect(
        parseTxError({
          name: "WalletSignTransactionError",
          message: "Unexpected error",
        })
      ).toBe("errors.walletSign");
      expect(
        parseTxError({
          name: "WalletSignTransactionError",
          message: "User rejected the request.",
        })
      ).toBe("errors.rejected");
    });
    it("falls back to generic when unknown", () => {
      expect(parseTxError({ message: "some totally random text" })).toBe("errors.txFailed");
    });

    it("classifies BlockhashNotFound and BlockheightExceeded as errors.blockhash without misclassifying generic timeout", () => {
      expect(isBlockhashExpiredError(new Error("Blockhash not found"))).toBe(true);
      expect(
        isBlockhashExpiredError(
          new Error("TransactionExpiredBlockheightExceededError: block height exceeded")
        )
      ).toBe(true);
      expect(isBlockhashExpiredError(new Error("TransactionExpiredTimeoutError: timed out"))).toBe(
        false
      );
      expect(isBlockhashExpiredError(new Error("429 Too Many Requests"))).toBe(false);

      setLocale("en");
      expect(localizeError("errors.blockhashRetrying")).toMatch(/blockhash.*sign/i);
      expect(localizeError("errors.blockhashRetryingSandbox")).toMatch(/blockhash.*retry/i);
      setLocale("zh");
      expect(localizeError("errors.blockhashRetrying")).toContain("区块哈希已过期");
      expect(localizeError("errors.blockhashRetrying")).toContain("签名");
      expect(localizeError("errors.blockhashRetryingSandbox")).toContain("区块哈希已过期");
    });
  });

  describe("localizeError", () => {
    it("has a translation for every anchor error key", () => {
      const keys = [
        "errors.notOpen",
        "errors.cannotRedeem",
        "errors.cannotMerge",
        "errors.expired",
        "errors.notExpired",
        "errors.invalidAmount",
        "errors.notEnoughTokens",
        "errors.emptyPool",
        "errors.slippage",
        "errors.lpZero",
        "errors.wrongMint",
        "errors.onlyWinner",
        "errors.invalidPrice",
        "errors.invalidLiquidity",
        "errors.math",
        "errors.invalidDuration",
        "errors.invalidBudget",
        "errors.notFirstPrint",
        "errors.outsideWindow",
        "errors.noCreator",
        "errors.noArriveFinishTs",
        "errors.marketIsOpen",
        "errors.invalidOracleInput",
        "errors.oracleDigestMismatch",
        "errors.wrongNumberOfSignatures",
        "errors.invalidOracleSignature",
        "errors.unauthorizedOracleSigner",
        "errors.duplicateOracleSigner",
        "errors.wrongOracleState",
        "errors.badFeedAccount",
        "errors.feedNotAllowed",
        "errors.snapshotFull",
        "errors.snapshotOutOfWindow",
        "errors.snapshotStale",
        "errors.unableCompleteCheckout",
        "errors.unsupportedDecimals",
      ];
      for (const k of keys) {
        const v = localizeError(k);
        expect(v).not.toBe(k); // translated to something readable
        expect(v).toBeTruthy();
      }
    });
    it("falls back to generic for null/undefined", () => {
      expect(localizeError(null)).toBeTruthy();
      expect(localizeError(undefined)).toBeTruthy();
    });

    it("walletSign copy honestly describes signing failure + console log + retry without claiming Devnet/SOL causes", () => {
      setLocale("en");
      const en = localizeError("errors.walletSign");
      expect(en).toMatch(/sign/i);
      expect(en).toMatch(/console/i);
      expect(en).toMatch(/try again/i);
      expect(en).not.toMatch(/\b(devnet|SOL|Phantom)\b/i);

      setLocale("zh");
      const zh = localizeError("errors.walletSign");
      expect(zh).toContain("签名");
      expect(zh).toContain("控制台");
      expect(zh).toContain("重试");
      expect(zh).not.toMatch(/Devnet|SOL|Phantom|拒绝/i);
    });
  });

  describe("describeRawTxError & logTxError", () => {
    it("preserves full raw wallet error name, message, and nested cause in console without swallowing classification", () => {
      const inner = new Error("Phantom simulation timeout");
      const rawErr = Object.assign(new Error("Unexpected error"), {
        name: "WalletSignTransactionError",
        error: inner,
      });
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});

      const summary = describeRawTxError(rawErr);
      expect(summary).toEqual({
        name: "WalletSignTransactionError",
        message: "Unexpected error",
        classifiedAs: "errors.walletSign",
        cause: {
          name: "Error",
          message: "Phantom simulation timeout",
        },
      });

      logTxError("wallet.signTransaction", rawErr);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("[veritas-tx] wallet.signTransaction", summary, rawErr);

      // logTxErrorOnce skips duplicate log for the same already-logged error object
      logTxErrorOnce("lpAdd", rawErr);
      expect(spy).toHaveBeenCalledTimes(1);

      // Classification remains untouched
      expect(parseTxError(rawErr)).toBe("errors.walletSign");
    });

    it("surfaces raw name, message, and cause in toast detail for signing failures while keeping non-signing keys intact", () => {
      setLocale("zh");
      const notLaunched = Object.assign(
        new Error("Mobile wallet app did not open (ERROR_WALLET_NOT_LAUNCHED)"),
        {
          name: "MwaWalletNotLaunchedError",
          cause: new Error("Found no installed wallet"),
        }
      );
      expect(parseTxError(notLaunched)).toBe("errors.walletNotLaunched");
      const zhDetail = formatSigningErrorDetail(notLaunched);
      expect(zhDetail).toContain("未能拉起手机钱包应用");
      expect(zhDetail).not.toContain("已在钱包中拒绝");
      expect(zhDetail).toContain("MwaWalletNotLaunchedError");
      expect(zhDetail).toContain("Found no installed wallet");

      const reauthCleared = Object.assign(
        new Error("MWA reauthorization failed (ERROR_REAUTH_CLEARED)"),
        { name: "MwaReauthClearedError" }
      );
      expect(parseTxError(reauthCleared)).toBe("errors.walletReauthFailed");
      expect(formatSigningErrorDetail(reauthCleared)).toContain("MwaReauthClearedError");

      // Non-signing RPC errors keep returning the translation key untouched
      expect(formatSigningErrorDetail(new Error("429 rate limit"))).toBe("errors.rpcRate");
    });

    it("walks multi-level .error and .cause chains with protocol error codes, drops redundant generic wrappers, and guards against cycles", () => {
      setLocale("zh");
      const protocolErr = Object.assign(new Error("auth_token not valid for identity"), {
        name: "SolanaMobileWalletAdapterProtocolError",
        code: -1,
        jsonRpcMessageId: 2,
      });
      // Mirrors wallet-standard-mobile@0.7.1 wrapping protocolErr in generic Error({ cause }),
      // which wallet-adapter-mobile@3.0.1 then wraps in WalletSignTransactionError(msg, err) (.error)
      const stdWrapper = new Error("auth_token not valid for identity", { cause: protocolErr });
      const adapterErr = Object.assign(new Error("auth_token not valid for identity"), {
        name: "WalletSignTransactionError",
        error: stdWrapper,
      });

      const chain = extractErrorCauseChain(adapterErr);
      expect(chain).toEqual([
        { name: "WalletSignTransactionError", message: "auth_token not valid for identity" },
        { name: "Error", message: "auth_token not valid for identity" },
        {
          name: "SolanaMobileWalletAdapterProtocolError",
          code: -1,
          message: "auth_token not valid for identity",
        },
      ]);

      const raw = formatRawSigningError(adapterErr);
      expect(raw).toBe(
        "WalletSignTransactionError: auth_token not valid for identity <- SolanaMobileWalletAdapterProtocolError(code=-1): auth_token not valid for identity"
      );
      expect(isWalletSigningFailure(stdWrapper)).toBe(true);

      const toastDetail = formatSigningErrorDetail(adapterErr);
      expect(toastDetail).toContain("SolanaMobileWalletAdapterProtocolError(code=-1)");
      expect(toastDetail).toContain("auth_token not valid for identity");

      // Self-referential cycle terminates cleanly without stack overflow
      const cyclic: Error & { cause?: unknown } = new Error("cyclic wallet failure");
      cyclic.name = "SolanaMobileWalletAdapterError";
      cyclic.cause = cyclic;
      expect(extractErrorCauseChain(cyclic)).toHaveLength(1);
      expect(formatRawSigningError(cyclic)).toContain("SolanaMobileWalletAdapterError");

      // formatWalletErrorDetail exposes full raw cause chain on connect failures too
      const connErr = Object.assign(new Error("authorization request failed"), {
        name: "WalletConnectionError",
        error: new Error("authorization request failed", { cause: protocolErr }),
      });
      const connDetail = formatWalletErrorDetail(connErr);
      expect(connDetail).toContain("WalletConnectionError");
      expect(connDetail).toContain("SolanaMobileWalletAdapterProtocolError(code=-1)");
      expect(connDetail).toContain("auth_token not valid for identity");

      // Unrecognized wallet connect errors still surface raw details instead of undefined
      const unknownConn = Object.assign(new Error("opaque connect failure"), {
        name: "WalletConnectionError",
      });
      expect(formatWalletErrorDetail(unknownConn)).toBe(
        "[WalletConnectionError: opaque connect failure]"
      );
    });
  });
});
