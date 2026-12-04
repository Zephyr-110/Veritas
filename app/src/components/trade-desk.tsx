"use client";

import { useEffect, useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import { Eye, EyeOff } from "lucide-react";
import { COLLATERAL_SYMBOL, DEFAULT_SLIPPAGE_BPS } from "@/lib/constants";
import { formatCents, formatFixed, fromUi, toUi } from "@/lib/format";
import { money } from "@/lib/display";
import { thresholdToHuman } from "@/lib/feeds";
import {
  applySlippage,
  combinedFeePct,
  currentMarketFeeBps,
  pmAmmAccrue,
  quoteBet,
  quoteExitToCollateral,
  quoteSwapDetail,
} from "@/lib/quote";
import { ixExitToCollateral, ixSwap, ixUserBetOn } from "@/lib/instructions";
import { prefetchLatestBlockhash } from "@/lib/send";
import { marketPhase, type MarketView, type UserPosition } from "@/lib/markets";
import { useProgram } from "@/hooks/use-program";
import { useNow } from "@/hooks/use-now";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { maskAmount, useBalanceVisibility } from "@/hooks/use-balance-visibility";
import { useSettings } from "@/components/providers";
import type { Side } from "@/lib/types";
import { useT } from "@/i18n/provider";
import { Button, Card, Field, Kv, PopNum, SegTabs, StableText, TextInput, openWalletModal, useTx } from "./ui";
import { FaucetClaimButton } from "./faucet-claim";
import { useGuestSession, useSandboxTx } from "./guest-session";

const PRESETS = ["1", "2", "5", "10"];

function formatFeeAmount(atoms: bigint, decimals: number): string {
  const val = Number(atoms) / 10 ** decimals;
  if (!Number.isFinite(val) || val <= 0) return "0";
  if (val >= 1) return val.toFixed(2);
  if (val >= 0.001) return val.toFixed(3);
  const sig = Number(val.toPrecision(3));
  return sig.toFixed(Math.max(decimals, 6)).replace(/\.?0+$/, "");
}

export type TradeDeskTab = "bet" | "sell" | "swap";

export function TradeDesk({
  market,
  position,
  positionLoading = false,
  positionError = false,
  positionStale = false,
  onRetryPosition,
  initialTab,
  onTabChange,
  initialSide,
  frameless = false,
}: {
  market: MarketView;
  position: UserPosition;
  positionLoading?: boolean;
  positionError?: boolean;
  positionStale?: boolean;
  onRetryPosition?: () => void;
  initialTab?: TradeDeskTab;
  onTabChange?: (tab: TradeDeskTab) => void;
  initialSide?: Side;
  frameless?: boolean;
}) {
  const program = useProgram();
  const { connection } = useConnection();
  const { publicKey: realPublicKey, wallet: realWallet } = useWallet();
  const isMwaWallet = realWallet?.adapter?.name === SolanaMobileWalletAdapterWalletName;
  const { isSandbox, effectivePublicKey, enterSandbox, refillSandbox, refillNotice, locked, lastError } =
    useGuestSession();
  const { busy, run } = useTx();
  const { busy: sandboxBusy, runSandbox } = useSandboxTx();
  const { settings } = useSettings();
  const walletBalance = useWalletBalance();
  const { hidden: hideBalances, toggle: toggleBalances } = useBalanceVisibility();
  const now = useNow();
  const t = useT();
  const phase = marketPhase(market, now);
  const sim = !effectivePublicKey;
  const anyBusy = busy || sandboxBusy;
  const matchesSettingsMint =
    market.collateralMint.toBase58() === settings.collateralMint.trim();
  const walletMatchesMarketMint = Boolean(walletBalance.data && matchesSettingsMint);
  const positionLoaded = !positionLoading && !positionError;
  const collateralReady = walletMatchesMarketMint || positionLoaded;
  const collateralLoading =
    !sim && !collateralReady && (positionLoading || (matchesSettingsMint && walletBalance.loading));
  const collateralError = !sim && !collateralReady && !collateralLoading;
  const effectiveCollateral = walletMatchesMarketMint
    ? walletBalance.data!.usdtAtoms
    : position.collateral;
  const effectiveCollateralDecimals = walletMatchesMarketMint
    ? walletBalance.data!.usdtDecimals
    : market.decimals;

  const [tab, setTabState] = useState<TradeDeskTab>(initialTab ?? "bet");
  const [side, setSide] = useState<Side>(initialSide ?? "yes");
  const [amount, setAmount] = useState("2");
  const [slippage, setSlippage] = useState(DEFAULT_SLIPPAGE_BPS);

  const setTab = (next: TradeDeskTab) => {
    setTabState(next);
    onTabChange?.(next);
  };

  useEffect(() => {
    if (initialTab) {
      setTabState(initialTab);
    }
  }, [initialTab]);

  useEffect(() => {
    if (!isMwaWallet || !realPublicKey || !phase.live) return;
    void prefetchLatestBlockhash(connection);
  }, [connection, isMwaWallet, phase.live, realPublicKey, tab, side, amount]);

  useEffect(() => {
    if (initialSide) {
      setSide(initialSide);
      return;
    }
    const q = new URLSearchParams(window.location.search).get("side");
    if (q === "yes" || q === "no") setSide(q);
  }, [initialSide]);

  const parsed = useMemo(() => {
    try {
      return { value: fromUi(amount || "0", market.decimals), invalid: false };
    } catch {
      return { value: 0n, invalid: amount.trim().length > 0 };
    }
  }, [amount, market.decimals]);

  const hasPmAmm = Boolean(market.lZero && market.lZero > 0n);
  const accrued = useMemo(
    () => (hasPmAmm ? pmAmmAccrue(market, now > 0 ? now : market.lastAccrualTs) : null),
    [hasPmAmm, market, now]
  );
  const effYes = accrued ? BigInt(Math.max(1, Math.round(accrued.reserveYes))) : market.reserveYes;
  const effNo = accrued ? BigInt(Math.max(1, Math.round(accrued.reserveNo))) : market.reserveNo;
  const effL = accrued && accrued.lEff > 0 ? accrued.lEff : undefined;

  const liveFeeBps = currentMarketFeeBps(market, now > 0 ? now : market.lastAccrualTs);
  const feeText =
    tab === "bet" || tab === "sell"
      ? t("trade.feeSingleLeg", { leg: (liveFeeBps / 100).toFixed(2) })
      : t("market.feeValue", {
          leg: (liveFeeBps / 100).toFixed(2),
          combined: combinedFeePct(liveFeeBps).toFixed(2),
        });
  let betQuote: { swapOut: bigint; totalOut: bigint; feeIn: bigint; feeOut: bigint } = {
    swapOut: 0n,
    totalOut: 0n,
    feeIn: 0n,
    feeOut: 0n,
  };
  let betQuoteError: string | null = null;
  try {
    betQuote = quoteBet(effYes, effNo, parsed.value, side, effL, liveFeeBps);
  } catch (err) {
    betQuoteError = err instanceof Error ? err.message : "errors.invalidPrice";
  }
  const baseYesPrice = accrued ? accrued.yesPrice : market.yesPrice;
  const clampedYesPrice = Number.isFinite(baseYesPrice) ? Math.min(1, Math.max(0, baseYesPrice)) : 0.5;
  const inLegPrice = side === "yes" ? 1 - clampedYesPrice : clampedYesPrice;
  const outLegPrice = side === "yes" ? clampedYesPrice : 1 - clampedYesPrice;
  const betFeeUsdtAtoms = BigInt(
    Math.max(
      0,
      Math.round(Number(betQuote.feeIn) * inLegPrice + Number(betQuote.feeOut) * outLegPrice)
    )
  );
  const curSideCents = (side === "yes" ? baseYesPrice : 1 - baseYesPrice) * 100;
  const avgCents =
    betQuote.totalOut > 0n && parsed.value > 0n ? (Number(parsed.value) / Number(betQuote.totalOut)) * 100 : null;
  const impactPct = avgCents != null && curSideCents > 0 ? (avgCents / curSideCents - 1) * 100 : null;
  let sellQuote: {
    swapAmount: bigint;
    collateralOut: bigint;
    leftoverIn: bigint;
    feeIn: bigint;
    feeOut: bigint;
  } = {
    swapAmount: 0n,
    collateralOut: 0n,
    leftoverIn: 0n,
    feeIn: 0n,
    feeOut: 0n,
  };
  let sellQuoteError: string | null = null;
  try {
    sellQuote = quoteExitToCollateral(effYes, effNo, parsed.value, side, effL, liveFeeBps);
  } catch (err) {
    sellQuoteError = err instanceof Error ? err.message : "errors.invalidPrice";
  }
  const sellInPrice = side === "yes" ? clampedYesPrice : 1 - clampedYesPrice;
  const sellOutPrice = side === "yes" ? 1 - clampedYesPrice : clampedYesPrice;
  const sellFeeUsdtAtoms = BigInt(
    Math.max(
      0,
      Math.round(Number(sellQuote.feeIn) * sellInPrice + Number(sellQuote.feeOut) * sellOutPrice)
    )
  );
  const sellAvgCents =
    sellQuote.collateralOut > 0n && parsed.value > 0n
      ? (Number(sellQuote.collateralOut) / Number(parsed.value)) * 100
      : null;
  const sellImpactPct =
    sellAvgCents != null && curSideCents > 0 ? (1 - sellAvgCents / curSideCents) * 100 : null;
  let swapQuote: { amountOut: bigint; feeIn: bigint; feeOut: bigint } = {
    amountOut: 0n,
    feeIn: 0n,
    feeOut: 0n,
  };
  let swapQuoteError: string | null = null;
  try {
    swapQuote = quoteSwapDetail(
      side === "yes" ? effYes : effNo,
      side === "yes" ? effNo : effYes,
      parsed.value,
      effL,
      liveFeeBps
    );
  } catch (err) {
    swapQuoteError = err instanceof Error ? err.message : "errors.invalidPrice";
  }
  const swapOut = swapQuote.amountOut;
  const activeQuoteError =
    tab === "bet" ? betQuoteError : tab === "sell" ? sellQuoteError : swapQuoteError;
  const hasSwapFee = swapQuote.feeIn > 0n || swapQuote.feeOut > 0n;
  const showFeeEstimate =
    parsed.value > 0n &&
    !activeQuoteError &&
    (tab === "bet" ? betFeeUsdtAtoms > 0n : tab === "sell" ? sellFeeUsdtAtoms > 0n : hasSwapFee);
  const sideLabel = side === "yes" ? t("common.yes") : t("common.no");
  const otherLabel = side === "yes" ? t("common.no") : t("common.yes");
  const sellBalance =
    tab === "sell"
      ? side === "yes"
        ? position.yes
        : position.no
      : side === "yes"
        ? position.no
        : position.yes;
  const sellBalanceLabel = tab === "sell" ? sideLabel : otherLabel;

  const sandboxSwapBlocked = isSandbox && tab === "swap";
  const tokenBalanceLoading = !sim && !sandboxSwapBlocked && positionLoading;
  const tokenBalanceError = !sim && !sandboxSwapBlocked && !positionLoading && positionError;

  const mobileSimConnectFirst = frameless && sim;

  const disabledReasonKey: { key: string; vars?: Record<string, string | number> } | null = !phase.live
    ? { key: "tradeDisable.ended" }
    : mobileSimConnectFirst
      ? null
      : sandboxSwapBlocked
        ? null
        : parsed.invalid
          ? { key: "tradeDisable.invalid" }
          : parsed.value <= 0n
            ? { key: "tradeDisable.enter" }
            : activeQuoteError
              ? { key: activeQuoteError }
              : tab === "sell" && (sellQuote.swapAmount <= 0n || sellQuote.collateralOut <= 0n)
                ? { key: "tradeDisable.invalid" }
                : sim
                  ? null
                  : tab === "bet" && collateralLoading
                    ? { key: "tradeDisable.balanceLoading" }
                    : tab === "bet" && collateralError
                      ? { key: "tradeDisable.balanceError" }
                      : tab === "bet" && parsed.value > effectiveCollateral
                        ? { key: "tradeDisable.noCollateral", vars: { symbol: COLLATERAL_SYMBOL } }
                        : tab !== "bet" && tokenBalanceLoading
                          ? { key: "tradeDisable.balanceLoading" }
                          : tab !== "bet" && tokenBalanceError
                            ? { key: "tradeDisable.balanceError" }
                            : tab !== "bet" && parsed.value > sellBalance
                              ? { key: "tradeDisable.noShares", vars: { side: sellBalanceLabel } }
                              : !program
                                ? { key: "errors.badAddress" }
                                : null;

  const submit = async () => {
    if (sim || sandboxSwapBlocked) {
      openWalletModal();
      return;
    }
    if (!effectivePublicKey || !program) return;
    if (tab === "bet") {
      const label = side === "yes" ? t("tx.buyYes") : t("tx.buyNo");
      const toastMeta = { marketAddress: market.address.toBase58(), action: "bet" };
      const build = () =>
        ixUserBetOn(program, market, effectivePublicKey, {
          collateralAmount: parsed.value,
          tokenType: side,
          minOut: applySlippage(betQuote.swapOut, slippage),
        });
      if (isSandbox) {
        await runSandbox(label, build, toastMeta);
      } else if (realPublicKey) {
        await run(label, build, toastMeta);
      }
    } else if (tab === "sell") {
      const label = side === "yes" ? t("tx.sellYes") : t("tx.sellNo");
      const toastMeta = { marketAddress: market.address.toBase58(), action: "exit" };
      // Contract `token_type` is the internal swap target side (aligned with swap/user_bet_on):
      // selling YES swaps Yes -> No (tokenType = "no"); selling NO swaps No -> Yes (tokenType = "yes").
      const swapTarget: Side = side === "yes" ? "no" : "yes";
      const minOut = applySlippage(sellQuote.collateralOut, slippage);
      const build = () =>
        ixExitToCollateral(program, market, effectivePublicKey, {
          amountIn: parsed.value,
          swapAmount: sellQuote.swapAmount,
          tokenType: swapTarget,
          minOut: minOut > 0n ? minOut : 1n,
        });
      if (isSandbox) {
        await runSandbox(label, build, toastMeta);
      } else if (realPublicKey) {
        await run(label, build, toastMeta);
      }
    } else if (realPublicKey) {
      await run(
        side === "yes" ? t("tx.switchYes") : t("tx.switchNo"),
        () =>
          ixSwap(program, market, realPublicKey, {
            amountIn: parsed.value,
            tokenType: side,
            minOut: applySlippage(swapOut, slippage),
          }),
        { marketAddress: market.address.toBase58(), action: "swap" }
      );
    }
  };

  const outShares = tab === "bet" ? betQuote.totalOut : tab === "sell" ? sellQuote.collateralOut : swapOut;
  const outSymbol = tab === "sell" ? COLLATERAL_SYMBOL : sideLabel;
  const submitLabelKey = mobileSimConnectFirst
    ? "wallet.connect"
    : sim
      ? tab === "bet"
        ? side === "yes"
          ? "trade.simSubmitBuyYes"
          : "trade.simSubmitBuyNo"
        : tab === "sell"
          ? side === "yes"
            ? "trade.simSubmitSellYes"
            : "trade.simSubmitSellNo"
          : "trade.simSubmitSwap"
      : sandboxSwapBlocked
        ? "trade.sandboxSwapCta"
        : tab === "bet"
          ? side === "yes"
            ? "trade.buyYes"
            : "trade.buyNo"
          : tab === "sell"
            ? side === "yes"
              ? "trade.sellYes"
              : "trade.sellNo"
            : "trade.switch";

  const content = (
    <>
      {sim ? (
        <div className="flex items-start gap-2.5 border border-[var(--line)] bg-[var(--seg-bg)] px-3 py-2 text-xs leading-5 text-zinc-300">
          <span className="shrink-0 border border-[var(--line)] bg-[var(--card-bg)] px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-white">
            <StableText k="trade.simBadge" align="center" />
          </span>
          <div className="min-w-0">
            <StableText k="trade.simBanner" block />
            <button
              type="button"
              disabled={locked}
              onClick={() => void enterSandbox()}
              className="link-accent mt-1 inline-block text-left text-xs font-medium disabled:opacity-50"
            >
              <StableText k="sandbox.tryInline" />
            </button>
            {lastError ? (
              <p
                role="alert"
                className="mt-2 border border-[var(--no)]/45 bg-[var(--no-soft)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--no)]"
              >
                {lastError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      <SegTabs
        value={tab}
        onChange={setTab}
        options={[
          { value: "bet", label: <StableText k="trade.confirm" align="center" /> },
          { value: "sell", label: <StableText k="trade.sell" align="center" /> },
          { value: "swap", label: <StableText k="trade.switch" align="center" /> },
        ]}
      />
      <SegTabs
        value={side}
        onChange={setSide}
        options={[
          {
            value: "yes",
            label: (
              <StableText
                k={
                  tab === "sell"
                    ? "trade.sellYes"
                    : frameless && tab === "swap"
                      ? "trade.switchYes"
                      : "trade.buyYes"
                }
                align="center"
              />
            ),
            color: "var(--yes-soft)",
            activeText: "text-[var(--yes)]",
          },
          {
            value: "no",
            label: (
              <StableText
                k={
                  tab === "sell"
                    ? "trade.sellNo"
                    : frameless && tab === "swap"
                      ? "trade.switchNo"
                      : "trade.buyNo"
                }
                align="center"
              />
            ),
            color: "var(--no-soft)",
            activeText: "text-[var(--no)]",
          },
        ]}
      />
      <p className="-mt-1 text-xs leading-5 text-zinc-500">
        <StableText
          k="trade.gloss"
          vars={{
            side: sideLabel,
            op: (side === "yes") === market.settleAbove ? "≥" : "<",
            price: thresholdToHuman(market.threshold, market.priceDecimals),
          }}
          block
        />
      </p>
      <Field label={<StableText k={tab === "sell" ? "trade.sell" : "trade.youPay"} />}>
        <TextInput
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="font-mono tabular-nums"
        />
      </Field>
      {sim ? null : (
        <div className="-mt-2 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-zinc-500">
          {positionStale ? (
            <span className="border border-[var(--warn)]/40 px-1.5 py-0.5 text-[10px] font-medium text-[var(--warn)]">
              <StableText k="freshness.cachedTag" />
            </span>
          ) : null}
          {tab === "bet" ? (
            collateralLoading ? (
              <span data-testid="trade-balance-loading" className="text-zinc-400">
                <StableText k="common.balanceLoading" align="end" />
              </span>
            ) : collateralError ? (
              <span
                data-testid="trade-balance-error"
                className="inline-flex items-center gap-2 text-[var(--warn)]"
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
              <span
                key={maskAmount(
                  formatFixed(effectiveCollateral, effectiveCollateralDecimals, 2),
                  hideBalances,
                  COLLATERAL_SYMBOL
                )}
                className="pop-num num inline-flex flex-wrap items-center justify-end gap-x-2"
              >
                <StableText
                  k={isSandbox ? "common.testBalance" : "common.balance"}
                  vars={{
                    amount: maskAmount(
                      formatFixed(effectiveCollateral, effectiveCollateralDecimals, 2),
                      hideBalances,
                      COLLATERAL_SYMBOL
                    ),
                  }}
                  align="end"
                />
                {!isSandbox && walletBalance.data ? (
                  <span className="text-zinc-400">
                    · {maskAmount((walletBalance.data.solLamports / 1e9).toFixed(4), hideBalances, "SOL")}
                  </span>
                ) : null}
              </span>
            )
          ) : tokenBalanceLoading ? (
            <span data-testid="trade-balance-loading" className="text-zinc-400">
              <StableText k="common.balanceLoading" align="end" />
            </span>
          ) : tokenBalanceError ? (
            <span
              data-testid="trade-balance-error"
              className="inline-flex items-center gap-2 text-[var(--warn)]"
            >
              <StableText k="common.balanceError" align="end" />
              {onRetryPosition ? (
                <button
                  type="button"
                  onClick={() => onRetryPosition()}
                  className="link-accent underline underline-offset-2"
                >
                  <StableText k="common.retry" />
                </button>
              ) : null}
            </span>
          ) : (
            <span
              key={maskAmount(formatFixed(sellBalance, market.decimals, 2), hideBalances, sellBalanceLabel)}
              className="pop-num num"
            >
              <StableText
                k="common.balance"
                vars={{
                  amount: maskAmount(
                    formatFixed(sellBalance, market.decimals, 2),
                    hideBalances,
                    sellBalanceLabel
                  ),
                }}
                align="end"
              />
            </span>
          )}
          <button
            type="button"
            onClick={toggleBalances}
            aria-label={t(hideBalances ? "common.showBalances" : "common.hideBalances")}
            title={t(hideBalances ? "common.showBalances" : "common.hideBalances")}
            className="inline-flex h-5 w-5 items-center justify-center text-zinc-500 transition-colors hover:text-white"
          >
            {hideBalances ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
          </button>
        </div>
      )}
      {!sim && tab === "bet" && collateralReady && effectiveCollateral === 0n ? (
        <div className="-mt-2 flex justify-end">
          {isSandbox ? (
            <Button
              type="button"
              tone="secondary"
              className="h-8 px-3 text-xs"
              busy={locked}
              disabled={locked}
              onClick={() => void refillSandbox()}
            >
              <StableText k="sandbox.refillBtn" align="center" />
            </Button>
          ) : (
            <FaucetClaimButton className="h-8 px-3 text-xs" />
          )}
        </div>
      ) : null}
      {isSandbox && refillNotice && <p role="status" className="text-xs text-zinc-300"><StableText k={refillNotice} /></p>}
      <div className="cluster-2">
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            className="border border-[var(--hair)] px-3 py-1 text-xs text-zinc-400 transition hover:border-[var(--line)] hover:text-white active:scale-95"
            onClick={() => setAmount(p)}
          >
            {p}
          </button>
        ))}
        {sim || sandboxSwapBlocked ? null : (
          <button
            type="button"
            disabled={
              (tab === "bet" && !collateralReady) ||
              (tab !== "bet" && (tokenBalanceLoading || tokenBalanceError))
            }
            className="border border-[var(--hair)] px-3 py-1 text-xs text-zinc-400 transition hover:border-[var(--line)] hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
            onClick={() =>
              setAmount(
                toUi(
                  tab === "bet" ? effectiveCollateral : sellBalance,
                  tab === "bet" ? effectiveCollateralDecimals : market.decimals,
                  6
                )
              )
            }
          >
            <StableText k="common.max" align="center" />
          </button>
        )}
      </div>
      <div
        className={
          frameless
            ? "stack-2 border border-[var(--hair)] bg-[var(--seg-bg)] p-3 text-sm"
            : "stack-2 text-sm"
        }
      >
        <Kv
          k={<StableText k={sim ? "trade.simYouGet" : "trade.youGet"} />}
          v={<PopNum text={`${formatFixed(outShares, market.decimals, 2)} ${outSymbol}`} />}
        />
        {tab === "bet" && betQuote.totalOut > 0n && parsed.value > 0n ? (
          <Kv
            k={<StableText k={sim ? "trade.simAvgPrice" : "trade.avgPrice"} />}
            v={<PopNum text={formatCents(Number(parsed.value) / Number(betQuote.totalOut))} />}
          />
        ) : tab === "sell" && sellQuote.collateralOut > 0n && parsed.value > 0n ? (
          <Kv
            k={<StableText k={sim ? "trade.simAvgPrice" : "trade.avgPrice"} />}
            v={<PopNum text={formatCents(Number(sellQuote.collateralOut) / Number(parsed.value))} />}
          />
        ) : null}
        {sim && tab !== "sell" && outShares > 0n ? (
          <Kv
            k={<StableText k="trade.simPayout" />}
            v={<PopNum text={money(outShares, market.decimals)} />}
          />
        ) : null}
        <div className="stack-1">
          <Kv
            k={<StableText k="trade.currentFee" />}
            v={<PopNum text={feeText} />}
          />
          {showFeeEstimate ? (
            <div className="num text-right text-xs text-zinc-400" data-testid="trade-fee-estimate">
              {tab === "bet" || tab === "sell" ? (
                <StableText
                  k="trade.feeEstimate"
                  vars={{
                    amount: formatFeeAmount(
                      tab === "bet" ? betFeeUsdtAtoms : sellFeeUsdtAtoms,
                      market.decimals
                    ),
                    symbol: COLLATERAL_SYMBOL,
                  }}
                  align="end"
                />
              ) : swapQuote.feeIn > 0n && swapQuote.feeOut > 0n ? (
                <StableText
                  k="trade.feeEstimateTwoLeg"
                  vars={{
                    inAmount: formatFeeAmount(swapQuote.feeIn, market.decimals),
                    inSymbol: otherLabel,
                    outAmount: formatFeeAmount(swapQuote.feeOut, market.decimals),
                    outSymbol: sideLabel,
                  }}
                  align="end"
                />
              ) : (
                <StableText
                  k="trade.feeEstimate"
                  vars={{
                    amount: formatFeeAmount(
                      swapQuote.feeIn > 0n ? swapQuote.feeIn : swapQuote.feeOut,
                      market.decimals
                    ),
                    symbol: swapQuote.feeIn > 0n ? otherLabel : sideLabel,
                  }}
                  align="end"
                />
              )}
            </div>
          ) : null}
        </div>
        {tab === "sell" ? (
          <p className="text-xs leading-5 text-zinc-500">
            <StableText k="trade.sellHint" vars={{ symbol: COLLATERAL_SYMBOL }} block />
          </p>
        ) : null}
        {tab === "swap" ? (
          <p className="text-xs leading-5 text-zinc-500">
            <StableText k="trade.swapHint" block />
          </p>
        ) : null}
        {tab === "bet" && impactPct != null && impactPct > 10 ? (
          <p className="text-xs leading-5 text-[var(--warn)]">
            <StableText k="trade.impactWarn" vars={{ pct: Math.round(impactPct) }} block />
          </p>
        ) : null}
        {tab === "sell" && sellImpactPct != null && sellImpactPct > 10 ? (
          <p className="text-xs leading-5 text-[var(--warn)]">
            <StableText k="trade.sellImpactWarn" vars={{ pct: Math.round(sellImpactPct) }} block />
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-3">
        <span className="shrink-0 text-xs text-zinc-500">
          <StableText k="trade.slippage" />
        </span>
        <input
          type="range"
          className="min-w-0 flex-1"
          min={50}
          max={500}
          step={50}
          value={slippage}
          onChange={(e) => setSlippage(Number(e.target.value))}
        />
        <span className="num w-11 shrink-0 text-right text-xs text-zinc-300">
          {(slippage / 100).toFixed(1)}%
        </span>
      </div>
      <Button
        type="button"
        data-testid={frameless ? "mobile-trade-submit" : undefined}
        className={frameless ? "h-11 w-full" : undefined}
        busy={anyBusy}
        disabled={anyBusy || (isSandbox && locked) || !!disabledReasonKey}
        onClick={() => void submit()}
      >
        {disabledReasonKey ? (
          <StableText k={disabledReasonKey.key} vars={disabledReasonKey.vars} align="center" />
        ) : (
          <StableText k={submitLabelKey} align="center" />
        )}
      </Button>
    </>
  );

  if (frameless) {
    return <div className="flex flex-col gap-3.5">{content}</div>;
  }

  return <Card className="desk flex flex-col gap-4">{content}</Card>;
}
