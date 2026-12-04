"use client";

import { useEffect, useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import { COLLATERAL_SYMBOL } from "@/lib/constants";
import { formatFixed, fromUi, toUi } from "@/lib/format";
import { combinedFeePct, currentMarketFeeBps, pmAmmAccrue, quoteAddLiquidity, quoteWithdrawLiquidity } from "@/lib/quote";
import { ixAddLiquidity, ixGetLiquidity } from "@/lib/instructions";
import { prefetchLatestBlockhash } from "@/lib/send";
import { accruedPendingOf, isFinalizedStatus, marketPhase, type MarketView, type UserPosition } from "@/lib/markets";
import { useProgram } from "@/hooks/use-program";
import { useNow } from "@/hooks/use-now";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { useSettings } from "@/components/providers";
import { POST_TX_SYNC_TIMEOUT_MS } from "./settle-desk";
import { Button, Card, Chip, PopNum, SegTabs, StableText, TextInput, openWalletModal, useTx } from "./ui";
import { useT } from "@/i18n/provider";
import { useGuestSession } from "./guest-session";

export function LpDesk({
  market,
  position,
  positionLoading = false,
  positionError = false,
  onRetryPosition,
  withdrawOnly = false,
  frameless = false,
}: {
  market: MarketView;
  position: UserPosition;
  positionLoading?: boolean;
  positionError?: boolean;
  onRetryPosition?: () => void;
  withdrawOnly?: boolean;
  frameless?: boolean;
}) {
  const program = useProgram();
  const { connection } = useConnection();
  const { publicKey, wallet } = useWallet();
  const isMwaWallet = wallet?.adapter?.name === SolanaMobileWalletAdapterWalletName;
  const { isSandbox, locked } = useGuestSession();
  const { busy, run } = useTx();
  const { settings } = useSettings();
  const walletBalance = useWalletBalance();
  const now = useNow();
  const t = useT();
  const live = marketPhase(market, now).live;
  const onlyWithdraw = withdrawOnly || isFinalizedStatus(market.status);
  const sim = !publicKey && !isSandbox && !onlyWithdraw;
  const matchesSettingsMint =
    market.collateralMint.toBase58() === settings.collateralMint.trim();
  const walletMatchesMarketMint = Boolean(walletBalance.data && matchesSettingsMint);
  const positionLoaded = !positionLoading && !positionError;
  const collateralReady = walletMatchesMarketMint || positionLoaded;
  const collateralLoading =
    !sim && !isSandbox && !collateralReady && (positionLoading || (matchesSettingsMint && walletBalance.loading));
  const collateralError = !sim && !isSandbox && !collateralReady && !collateralLoading;
  const effectiveCollateral = walletMatchesMarketMint
    ? walletBalance.data!.usdtAtoms
    : position.collateral;
  const effectiveCollateralDecimals = walletMatchesMarketMint
    ? walletBalance.data!.usdtDecimals
    : market.decimals;
  const withdrawLoading = !sim && !isSandbox && positionLoading;
  const withdrawError = !sim && !isSandbox && !positionLoading && positionError;
  const [tab, setTab] = useState<"add" | "withdraw">("add");
  const activeTab = onlyWithdraw ? "withdraw" : tab;
  const [amount, setAmount] = useState("2");

  useEffect(() => {
    if (!isMwaWallet || !publicKey) return;
    void prefetchLatestBlockhash(connection);
  }, [activeTab, amount, connection, isMwaWallet, publicKey]);
  const [withdrawn, setWithdrawn] = useState(false);
  const [withdrawLock, setWithdrawLock] = useState<{ prevShares: bigint; timedOut: boolean } | null>(null);
  const marketAddr = market.address.toBase58();
  const walletAddr = publicKey?.toBase58() ?? "";

  useEffect(() => {
    setWithdrawLock(null);
  }, [marketAddr, walletAddr]);

  useEffect(() => {
    if (withdrawLock && position.lpShares < withdrawLock.prevShares) {
      setWithdrawLock(null);
    }
  }, [position.lpShares, withdrawLock]);

  useEffect(() => {
    if (!withdrawLock || withdrawLock.timedOut) return;
    const timer = window.setTimeout(() => {
      setWithdrawLock((prev) => (prev ? { ...prev, timedOut: true } : prev));
    }, POST_TX_SYNC_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [withdrawLock]);

  const parsed = useMemo(() => {
    try {
      return { value: fromUi(amount || "0", market.decimals), invalid: false };
    } catch {
      return { value: 0n, invalid: true };
    }
  }, [amount, market.decimals]);

  const accrued = useMemo(
    () => (market.status === "open" ? pmAmmAccrue(market, now) : null),
    [market, now]
  );
  const effectiveReserveYes = accrued
    ? BigInt(Math.max(0, Math.floor(accrued.reserveYes)))
    : market.reserveYes;
  const effectiveReserveNo = accrued
    ? BigInt(Math.max(0, Math.floor(accrued.reserveNo)))
    : market.reserveNo;
  const { pendingYes: accruedPendingYes, pendingNo: accruedPendingNo } = accruedPendingOf(
    market,
    position,
    now
  );
  const liveFeeBps = currentMarketFeeBps(market, now > 0 ? now : market.lastAccrualTs);
  const feeText = t("market.feeValue", {
    leg: (liveFeeBps / 100).toFixed(2),
    combined: combinedFeePct(liveFeeBps).toFixed(2),
  });
  const addQuote = quoteAddLiquidity(effectiveReserveYes, effectiveReserveNo, market.totalLpShares, parsed.value);
  const wdQuote = quoteWithdrawLiquidity(
    effectiveReserveYes,
    effectiveReserveNo,
    market.totalLpShares,
    parsed.value,
    accruedPendingYes,
    accruedPendingNo,
    position.lpShares
  );

  const mobileSimConnectFirst = frameless && sim;

  const disabledReasonKey: { key: string; vars?: Record<string, string | number> } | null = isSandbox
    ? activeTab === "add" && !live
      ? { key: "lpDisable.notLive" }
      : null
    : onlyWithdraw && !publicKey
      ? { key: "lpDisable.connect" }
      : mobileSimConnectFirst
        ? activeTab === "add" && !live
          ? { key: "lpDisable.notLive" }
          : null
        : parsed.invalid
          ? { key: "lpDisable.invalid" }
          : parsed.value <= 0n
            ? { key: "lpDisable.enter" }
            : activeTab === "add" && !live
              ? { key: "lpDisable.notLive" }
              : sim
                ? null
                : !publicKey
                  ? { key: "lpDisable.connect" }
                  : activeTab === "add" && collateralLoading
                    ? { key: "lpDisable.balanceLoading" }
                    : activeTab === "add" && collateralError
                      ? { key: "lpDisable.balanceError" }
                      : activeTab === "add" && parsed.value > effectiveCollateral
                        ? { key: "lpDisable.noCollateral", vars: { symbol: COLLATERAL_SYMBOL } }
                        : activeTab === "withdraw" && withdrawLoading
                          ? { key: "lpDisable.balanceLoading" }
                          : activeTab === "withdraw" && withdrawError
                            ? { key: "lpDisable.balanceError" }
                            : activeTab === "withdraw" && parsed.value > position.lpShares
                              ? { key: "lpDisable.noShares" }
                              : !program
                                ? { key: "errors.badAddress" }
                                : null;

  const submit = async () => {
    if (sim || isSandbox) {
      openWalletModal();
      return;
    }
    if (!publicKey || !program) return;
    const marketAddress = market.address.toBase58();
    if (activeTab === "add") {
      await run(t("tx.addPool"), () => ixAddLiquidity(program, market, publicKey, parsed.value), {
        marketAddress,
        action: "lpAdd",
      });
    } else {
      if (withdrawLock) return;
      const prevShares = position.lpShares;
      const sig = await run(
        t("tx.withdrawPool"),
        () => ixGetLiquidity(program, market, publicKey, parsed.value),
        { marketAddress, action: "lpWithdraw" }
      );
      if (sig) {
        setWithdrawn(true);
        setWithdrawLock({ prevShares, timedOut: false });
      }
    }
  };

  const inner = (
    <>
        {onlyWithdraw ? (
          <div className="text-base font-medium text-white">
            <StableText k="lp.finalizedTitle" />
          </div>
        ) : sim ? (
          <div className="flex items-start gap-2.5 border border-[var(--line)] bg-[var(--seg-bg)] px-3 py-2 text-xs leading-5 text-zinc-300">
            <span className="shrink-0 border border-[var(--line)] bg-[var(--card-bg)] px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-white">
              <StableText k="trade.simBadge" align="center" />
            </span>
            <span className="min-w-0">
              <StableText k="lp.simBanner" block />
            </span>
          </div>
        ) : null}
        <div className="stack-1">
          <p className="text-xs leading-5 text-zinc-500">
            <StableText k="lp.subtitle" vars={{ symbol: COLLATERAL_SYMBOL }} block />
          </p>
          <p className="text-xs leading-5 text-zinc-500">
            <StableText k="lp.feeNote" block />
          </p>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
          <span className="text-zinc-500">
            <StableText k="lp.yourShares" />
            <span className="num ml-1.5 text-zinc-100">{formatFixed(position.lpShares, market.decimals, 2)}</span>
          </span>
          <span className="text-zinc-500">
            <StableText k="lp.poolShares" />
            <span className="num ml-1.5 text-zinc-100">{formatFixed(market.totalLpShares, market.decimals, 2)}</span>
          </span>
          <span className="text-zinc-500">
            <StableText k="common.pending" />
            <span className="num ml-1.5 text-zinc-100">
              {formatFixed(accruedPendingYes, market.decimals, 4)} / {formatFixed(accruedPendingNo, market.decimals, 4)}
            </span>
          </span>
          <span className="text-zinc-500">
            <StableText k="lp.currentFee" />
            <span className="num ml-1.5 text-zinc-100">{feeText}</span>
          </span>
        </div>
        {onlyWithdraw ? null : (
          <SegTabs
            value={tab}
            onChange={setTab}
            options={[
              { value: "add", label: <StableText k="lp.add" align="center" /> },
              { value: "withdraw", label: <StableText k="lp.withdraw" align="center" /> },
            ]}
          />
        )}
        {!sim && activeTab === "add" ? (
          <div className="text-right text-xs text-zinc-500">
            {collateralLoading ? (
              <span data-testid="lp-balance-loading" className="text-zinc-400">
                <StableText k="common.balanceLoading" align="end" />
              </span>
            ) : collateralError ? (
              <span
                data-testid="lp-balance-error"
                className="inline-flex items-center justify-end gap-2 text-[var(--warn)]"
              >
                <StableText k="common.balanceError" align="end" />
                <button
                  type="button"
                  onClick={() => {
                    void walletBalance.refetch();
                    onRetryPosition?.();
                  }}
                  className="link-accent underline underline-offset-2"
                >
                  <StableText k="common.retry" />
                </button>
              </span>
            ) : (
              <StableText
                k="common.balance"
                vars={{
                  amount: `${formatFixed(effectiveCollateral, effectiveCollateralDecimals, 2)} ${COLLATERAL_SYMBOL}`,
                }}
                align="end"
              />
            )}
          </div>
        ) : null}
        <TextInput
          inputMode="decimal"
          aria-label={activeTab === "add" ? t("lp.add") : t("lp.withdraw")}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="font-mono tabular-nums"
        />
        {!sim && activeTab === "withdraw" ? (
          <div className="cluster-2">
            <button
              type="button"
              className="border border-[var(--hair)] px-3 py-1 text-xs text-zinc-400 transition hover:border-[var(--line)] hover:text-white active:scale-95"
              onClick={() => setAmount(toUi(position.lpShares, market.decimals, market.decimals))}
            >
              <StableText k="common.max" align="center" />
            </button>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone="yes">
            {t("common.yes")}
            <PopNum text={formatFixed(activeTab === "add" ? addQuote.yesIn : wdQuote.yesOut, market.decimals, 2)} />
          </Chip>
          <Chip tone="no">
            {t("common.no")}
            <PopNum text={formatFixed(activeTab === "add" ? addQuote.noIn : wdQuote.noOut, market.decimals, 2)} />
          </Chip>
        </div>
        {onlyWithdraw ? null : (
          <p className="text-xs leading-5 text-[var(--warn)]">
            <StableText k="lp.riskNote" block />
          </p>
        )}
        <Button
          type="button"
          data-testid={frameless ? "mobile-lp-submit" : undefined}
          className={frameless ? "h-11 w-full" : undefined}
          busy={busy}
          disabled={
            busy ||
            (activeTab === "withdraw" && Boolean(withdrawLock)) ||
            (isSandbox && locked) ||
            !!disabledReasonKey
          }
          onClick={() => void submit()}
        >
          {activeTab === "withdraw" && withdrawLock ? (
            <StableText k="settle.syncingBalance" align="center" />
          ) : disabledReasonKey ? (
            <StableText k={disabledReasonKey.key} vars={disabledReasonKey.vars} align="center" />
          ) : isSandbox ? (
            <StableText k={activeTab === "add" ? "lp.sandboxAddSubmit" : "lp.sandboxWithdrawSubmit"} align="center" />
          ) : mobileSimConnectFirst ? (
            <StableText k="wallet.connect" align="center" />
          ) : sim ? (
            <StableText k="lp.simSubmit" align="center" />
          ) : (
            <StableText k={activeTab === "add" ? "lp.addSubmit" : "lp.withdrawSubmit"} align="center" />
          )}
        </Button>
        {activeTab === "withdraw" && withdrawLock?.timedOut ? (
          <div
            data-testid="lp-withdraw-sync-stale"
            className="flex flex-wrap items-center justify-between gap-2 border border-[var(--warn)]/40 bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]"
          >
            <span>
              <StableText k="settle.syncStaleHint" />
            </span>
            <button
              type="button"
              onClick={() => {
                setWithdrawLock((prev) => (prev ? { ...prev, timedOut: false } : prev));
                onRetryPosition?.();
                void walletBalance.refetch();
              }}
              className="link-accent font-medium underline underline-offset-2"
            >
              <StableText k="settle.syncRefreshAction" />
            </button>
          </div>
        ) : null}
        {isSandbox ? (
          <p className="text-xs leading-5 text-zinc-400">
            <StableText k="lp.sandboxNote" block />
          </p>
        ) : null}
        {withdrawn ? (
          <p className="border border-[var(--yes-line)] bg-[var(--yes-soft)] px-3 py-2 text-xs leading-5 text-[var(--yes)]">
            <StableText k="lp.withdrawnRedeemHint" vars={{ symbol: COLLATERAL_SYMBOL }} block />
          </p>
        ) : null}
    </>
  );

  if (frameless) {
    return (
      <div id="lp-withdraw" className="stack-3.5 scroll-mt-20">
        {inner}
      </div>
    );
  }

  return (
    <div id="lp-withdraw" className="scroll-mt-20">
      <Card className="stack-4">{inner}</Card>
    </div>
  );
}
