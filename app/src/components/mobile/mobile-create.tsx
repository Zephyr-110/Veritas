"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import { PublicKey } from "@solana/web3.js";
import { ChevronDown } from "lucide-react";
import {
  COLLATERAL_SYMBOL,
  MIN_CREATE_COLLATERAL,
  MIN_CREATE_SOL_LAMPORTS,
  PREDICTION_BYTES,
} from "@/lib/constants";
import {
  countdown,
  encodePrediction,
  formatFixed,
  formatStamp,
  fromUi,
  randomMarketId,
  toUi,
  utf8Len,
} from "@/lib/format";
import { isQuoteStale } from "@/lib/chainlink";
import { FEEDS, feedByKey, formatFeedPrice, formatThresholdInput, humanToThreshold } from "@/lib/feeds";
import { findMarketPdas } from "@/lib/pdas";
import { ataOf, fetchMintMeta, unpackAmount } from "@/lib/tokens";
import { ixCreateMarket } from "@/lib/instructions";
import { parseTxError } from "@/lib/errors";
import { prefetchLatestBlockhash } from "@/lib/send";
import { useFeeds } from "@/hooks/use-feeds";
import { useNow } from "@/hooks/use-now";
import { useProgram } from "@/hooks/use-program";
import { useRefresh, useSettings, useToasts } from "@/components/providers";
import { AssetBadge } from "@/components/asset-badge";
import { FeatureCard } from "@/components/market-card";
import { PriceAge } from "@/components/price-age";
import {
  Button,
  SegTabs,
  StableText,
  TextInput,
  cx,
  openWalletModal,
  useTx,
} from "@/components/ui";
import { useGuestSession } from "@/components/guest-session";
import { useI18n, useT } from "@/i18n/provider";
import type { FeedKey } from "@/lib/types";

const PRESETS = [
  { id: "5m", key: "create.preset5m" as const, ms: 5 * 60 * 1000 },
  { id: "15m", key: "create.preset15m" as const, ms: 15 * 60 * 1000 },
  { id: "1h", key: "create.preset1h" as const, ms: 60 * 60 * 1000 },
  { id: "4h", key: "create.preset4h" as const, ms: 4 * 60 * 60 * 1000 },
  { id: "1d", key: "create.preset1d" as const, ms: 24 * 60 * 60 * 1000 },
];

const SEED_CHIPS = ["2", "5", "10", "50"];

function defaultExpiry(): Date {
  const next = new Date(Date.now() + 60 * 60 * 1000);
  next.setSeconds(0, 0);
  return next;
}

function buildTitle(
  symbol: string,
  human: string,
  above: boolean,
  expiry: Date,
  locale: string
): string {
  const grouped = /^\d+$/.test(human) ? human.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : human;
  const stamp = formatStamp(expiry);
  if (locale === "zh") {
    return symbol + " " + stamp + " " + (above ? "能站上" : "会跌破") + " " + grouped + " 吗？";
  }
  return symbol + " " + (above ? "above" : "below") + " " + grouped + " at " + stamp + "?";
}

function parseSeed(amount: string): bigint | null {
  try {
    return fromUi(amount, 6);
  } catch {
    return null;
  }
}

function spotInputValue(price: number): string {
  if (price >= 1000) return String(Math.round(price));
  if (price >= 10) return price.toFixed(2).replace(/\.?0+$/, "");
  return price.toFixed(4).replace(/\.?0+$/, "");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function MobileCreatePage() {
  const router = useRouter();
  const program = useProgram();
  const { connection } = useConnection();
  const { publicKey, wallet } = useWallet();
  const isMwaWallet = wallet?.adapter?.name === SolanaMobileWalletAdapterWalletName;
  const { isSandbox, txPending, locked } = useGuestSession();

  useEffect(() => {
    if (!isMwaWallet || !publicKey) return;
    void prefetchLatestBlockhash(connection);
  }, [connection, isMwaWallet, publicKey]);
  const { settings } = useSettings();
  const { nonce } = useRefresh();
  const { busy, run } = useTx();
  const { push } = useToasts();
  const { quotes } = useFeeds();
  const now = useNow(1000);
  const t = useT();
  const { locale } = useI18n();

  const [feedKey, setFeedKey] = useState<FeedKey>("btc");
  const feed = feedByKey(feedKey);
  const [human, setHuman] = useState(feed.defaultHuman);
  const [above, setAbove] = useState(true);
  const [expiry, setExpiry] = useState<Date | null>(null);
  const [preset, setPreset] = useState("1h");
  const [exactOpen, setExactOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [amount, setAmount] = useState("2");
  const [title, setTitle] = useState("");
  const [titleLocked, setTitleLocked] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const userThreshold = useRef(false);
  const lastAutoFeed = useRef<FeedKey | null>(null);

  useEffect(() => {
    setExpiry((prev) => prev ?? defaultExpiry());
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPhantomConfirmed = (ev: Event) => {
      const detail = (ev as CustomEvent<{ redirectPath?: string }>).detail;
      if (detail?.redirectPath) {
        router.push(detail.redirectPath);
      }
    };
    window.addEventListener("veritas:phantom-tx-confirmed", onPhantomConfirmed);
    return () => window.removeEventListener("veritas:phantom-tx-confirmed", onPhantomConfirmed);
  }, [router]);

  const [walletBalance, setWalletBalance] = useState<{ atoms: bigint; decimals: number } | null>(
    null
  );
  const [solLamports, setSolLamports] = useState<number | null>(null);

  useEffect(() => {
    if (!publicKey) {
      setWalletBalance(null);
      setSolLamports(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const lamports = await connection.getBalance(publicKey, "confirmed");
        if (!cancelled) setSolLamports(lamports);
      } catch {
        if (!cancelled) setSolLamports(null);
      }
    })();
    void (async () => {
      try {
        const mint = new PublicKey(settings.collateralMint.trim());
        const meta = await fetchMintMeta(connection, mint);
        const ata = ataOf(mint, publicKey, meta.tokenProgram);
        const info = await connection.getAccountInfo(ata);
        if (!cancelled) {
          setWalletBalance({
            atoms: unpackAmount(ata, info, meta.tokenProgram),
            decimals: meta.decimals,
          });
        }
      } catch {
        if (!cancelled) setWalletBalance(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, publicKey, settings.collateralMint, nonce]);

  const maxAmount = walletBalance
    ? toUi(walletBalance.atoms, walletBalance.decimals, walletBalance.decimals)
    : null;
  const solShort = Boolean(
    publicKey && solLamports !== null && solLamports < MIN_CREATE_SOL_LAMPORTS
  );

  const autoTitle = useMemo(() => {
    const exp = expiry ?? defaultExpiry();
    return buildTitle(t(feed.labelKey), human, above, exp, locale);
  }, [t, feed.labelKey, human, above, expiry, locale]);

  const effectiveTitle = titleLocked ? title : autoTitle;
  const bytes = utf8Len(effectiveTitle);

  const applyPreset = (id: string, ms: number) => {
    setPreset(id);
    const next = new Date(Date.now() + ms);
    next.setSeconds(0, 0);
    setExpiry(next);
  };

  const applyExactParts = (dateStr: string, hourStr: string, minStr: string) => {
    const [y, m, d] = dateStr.split("-").map(Number);
    const next = new Date(y, (m || 1) - 1, d || 1, Number(hourStr), Number(minStr), 0, 0);
    if (Number.isNaN(next.getTime())) return;
    setPreset("custom");
    setExpiry(next);
  };

  const exactDateOptions = useMemo(() => {
    const base = expiry ? new Date(expiry.getTime()) : defaultExpiry();
    const today = now > 0 ? new Date(now * 1000) : new Date(base.getTime());
    today.setHours(0, 0, 0, 0);
    const list: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const d = new Date(today.getTime());
      d.setDate(today.getDate() + i);
      list.push(dateKey(d));
    }
    const cur = dateKey(base);
    if (!list.includes(cur)) list.unshift(cur);
    return list;
  }, [expiry, now]);

  const onFeed = (key: FeedKey) => {
    userThreshold.current = false;
    const nextFeed = feedByKey(key);
    const q = quotes[key];
    const hasSpot = Boolean(q && !isQuoteStale(q) && q.price != null);
    const nextHuman = hasSpot ? spotInputValue(q!.price!) : nextFeed.defaultHuman;
    lastAutoFeed.current = hasSpot ? key : null;
    setFeedKey(key);
    setHuman(nextHuman);
  };

  useEffect(() => {
    if (lastAutoFeed.current === feedKey) return;
    if (userThreshold.current) {
      lastAutoFeed.current = feedKey;
      return;
    }
    const q = quotes[feedKey];
    if (q && !isQuoteStale(q) && q.price != null) {
      setHuman(spotInputValue(q.price));
      lastAutoFeed.current = feedKey;
    }
  }, [feedKey, quotes]);

  const expiryUnix = expiry ? Math.floor(expiry.getTime() / 1000) : 0;
  const seedAtoms = parseSeed(amount);
  const questionErrorKey = !effectiveTitle.trim()
    ? "create.needQuestionBody"
    : bytes > PREDICTION_BYTES
      ? "create.tooLongBody"
      : "";
  const expiryErrorKey = !expiry
    ? ""
    : !Number.isFinite(expiryUnix) || (now > 0 && expiryUnix <= now)
      ? "create.laterBody"
      : "";
  let thresholdErrorKey = "";
  try {
    humanToThreshold(human, feed.decimals);
  } catch {
    thresholdErrorKey = "create.thresholdInvalid";
  }
  const seedErrorKey =
    seedAtoms == null || seedAtoms < MIN_CREATE_COLLATERAL ? "create.needPoolBody" : "";

  const spot = quotes[feedKey];
  const applySpot = () => {
    if (!spot?.available || spot.price == null) return;
    userThreshold.current = false;
    setHuman(spotInputValue(spot.price));
  };

  const displayHuman = useMemo(
    () => formatThresholdInput(human, feed.decimals),
    [human, feed.decimals]
  );

  const submit = async () => {
    if (isSandbox) {
      openWalletModal();
      return;
    }
    setAttempted(true);
    if (
      !expiry ||
      questionErrorKey ||
      expiryErrorKey ||
      thresholdErrorKey ||
      seedErrorKey ||
      solShort
    ) {
      return;
    }
    if (!publicKey) {
      openWalletModal();
      return;
    }
    if (!program) {
      push("err", t("create.createFailed"), t("errors.badAddress"));
      return;
    }
    try {
      const threshold = humanToThreshold(human, feed.decimals);
      const collateralMint = new PublicKey(settings.collateralMint.trim());
      const meta = await fetchMintMeta(connection, collateralMint);
      const collateralAmount = fromUi(amount, meta.decimals);
      if (collateralAmount < MIN_CREATE_COLLATERAL) return;
      const marketId = randomMarketId();
      const pdas = findMarketPdas(program.programId, marketId);
      const marketPath = "/markets/" + pdas.market.toBase58();
      const sig = await run(
        t("tx.createMarket"),
        () =>
          ixCreateMarket(program, {
            creator: publicKey,
            collateralMint,
            ocr2State: new PublicKey(feed.state),
            marketId,
            prediction: encodePrediction(effectiveTitle.trim()),
            expiry: expiryUnix,
            collateralAmount,
            threshold,
            settleAbove: above,
            tokenProgram: meta.tokenProgram,
          }),
        { action: "createMarket", redirectOnConfirmPath: marketPath }
      );
      if (sig) router.push(marketPath);
    } catch (err) {
      push("err", t("create.createFailed"), parseTxError(err));
    }
  };

  const previewThreshold = useMemo(
    () => t(feed.labelKey) + " " + (above ? "≥" : "<") + " " + human,
    [feed.labelKey, above, human, t]
  );

  return (
    <div className="stack-4 fade-in" data-testid="mobile-create-page">
      <h1 className="m-title">
        <StableText k="create.title" />
      </h1>

      <form
        className="stack-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {/* 1. Asset, Direction & Target */}
        <section className="surface stack-4 p-4">
          <div className="stack-2">
            <div className="flex items-center justify-between gap-2">
              <span className="section-title">
                <StableText k="create.feed" />
              </span>
              <span className="text-[11px] text-zinc-500">Chainlink OCR2</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {FEEDS.filter((item) => item.market).map((item) => {
                const q = quotes[item.key];
                const selected = feedKey === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onFeed(item.key)}
                    className={cx(
                      "flex items-center justify-between gap-2 border px-3 py-2.5 text-left transition-colors",
                      selected
                        ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                        : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink)]"
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <AssetBadge feedKey={item.key} symbol={item.symbol} size="sm" />
                      <span className="num truncate text-xs font-semibold">
                        {item.symbol.replace("/USD", "")}
                      </span>
                    </span>
                    {q?.available && q.price != null && !isQuoteStale(q) ? (
                      <span
                        className={cx(
                          "num text-[11px]",
                          selected ? "opacity-80" : "text-zinc-400"
                        )}
                      >
                        {formatFeedPrice(q.price)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="stack-2">
            <span className="section-title">
              <StableText k="create.direction" />
            </span>
            <SegTabs
              value={above ? "above" : "below"}
              onChange={(v) => setAbove(v === "above")}
              options={[
                { value: "above", label: `≥ ${t("common.yes")}` },
                { value: "below", label: `< ${t("common.yes")}` },
              ]}
            />
            <p className="text-xs text-zinc-400">
              <StableText k={above ? "create.directionAbove" : "create.directionBelow"} block />
            </p>
          </div>

          <div className="stack-2">
            <div className="flex items-center justify-between gap-2">
              <span className="section-title">
                <StableText k="create.threshold" />
              </span>
              {spot?.available && spot.price != null ? (
                <button
                  type="button"
                  onClick={applySpot}
                  className="num inline-flex items-center gap-1.5 border border-[var(--hair)] bg-[var(--seg-bg)] px-2.5 py-1 text-[11px] text-zinc-200 active:bg-[var(--seg-thumb)]"
                >
                  <StableText
                    k="create.spotNow"
                    vars={{ price: formatFeedPrice(spot.price) }}
                    align="center"
                  />
                </button>
              ) : null}
            </div>
            <TextInput
              inputMode="decimal"
              value={human}
              onChange={(e) => {
                userThreshold.current = true;
                setHuman(e.target.value);
              }}
              className="num h-12 text-right text-base font-semibold"
            />
            {spot?.available && spot.price != null ? (
              <div className="flex justify-end">
                <PriceAge publishTime={spot.publishTime} className="text-[11px]" />
              </div>
            ) : null}
            {attempted && thresholdErrorKey ? (
              <span className="text-xs text-rose-400">
                <StableText k={thresholdErrorKey} />
              </span>
            ) : null}
          </div>
        </section>

        {/* 2. Expiry */}
        <section className="surface stack-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="section-title">
              <StableText k="create.tradingEnds" />
            </span>
            <button
              type="button"
              className="link-accent text-xs"
              onClick={() => setExactOpen((v) => !v)}
            >
              <StableText k="create.exact" align="end" />
            </button>
          </div>

          <div className="grid grid-cols-5 gap-1.5">
            {PRESETS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => applyPreset(item.id, item.ms)}
                className={cx(
                  "h-10 border px-1 text-xs font-medium transition-colors",
                  preset === item.id
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)]"
                )}
              >
                <StableText k={item.key} align="center" />
              </button>
            ))}
          </div>

          <div className="num text-xs text-zinc-400">
            <StableText
              k="create.endsAt"
              vars={{
                stamp: expiry ? formatStamp(expiry) : "---- -- -- --:--",
                left: expiry && now > 0 ? countdown(expiryUnix, now) : "--:--:--",
              }}
            />
          </div>

          {exactOpen
            ? (() => {
                const base = expiry ?? defaultExpiry();
                const curDate = dateKey(base);
                const curHour = pad2(base.getHours());
                const curMin = pad2(base.getMinutes());
                const selectCls =
                  "num field h-11 w-full border border-zinc-700 px-2 text-base text-white outline-none";
                return (
                  <div className="grid grid-cols-[1.5fr_1fr_1fr] gap-2 pt-1">
                    <select
                      aria-label={t("create.tradingEnds")}
                      value={curDate}
                      onChange={(e) => applyExactParts(e.target.value, curHour, curMin)}
                      className={selectCls}
                    >
                      {exactDateOptions.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={t("create.hour")}
                      value={curHour}
                      onChange={(e) => applyExactParts(curDate, e.target.value, curMin)}
                      className={selectCls}
                    >
                      {Array.from({ length: 24 }, (_, h) => pad2(h)).map((h) => (
                        <option key={h} value={h}>
                          {h} {t("create.hour")}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={t("create.minute")}
                      value={curMin}
                      onChange={(e) => applyExactParts(curDate, curHour, e.target.value)}
                      className={selectCls}
                    >
                      {Array.from({ length: 60 }, (_, m) => pad2(m)).map((m) => (
                        <option key={m} value={m}>
                          {m} {t("create.minute")}
                        </option>
                      ))}
                    </select>
                  </div>
                );
              })()
            : null}

          {attempted && expiryErrorKey ? (
            <span className="text-xs text-rose-400">
              <StableText k={expiryErrorKey} />
            </span>
          ) : null}
        </section>

        {/* 3. Seed Liquidity */}
        <section className="surface stack-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="section-title">
              <StableText k="create.groupSeed" />
            </span>
            {publicKey && walletBalance ? (
              <span className="num text-xs text-zinc-400">
                <StableText
                  k="common.balance"
                  vars={{
                    amount: `${formatFixed(walletBalance.atoms, walletBalance.decimals, 2)} ${COLLATERAL_SYMBOL}`,
                  }}
                  align="end"
                />
              </span>
            ) : null}
          </div>

          <TextInput
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="num h-12 text-right text-base font-semibold"
          />

          <div className="grid grid-cols-5 gap-1.5">
            {SEED_CHIPS.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setAmount(v)}
                className={cx(
                  "num h-9 border text-xs font-medium",
                  amount === v
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)]"
                )}
              >
                {v}
              </button>
            ))}
            <button
              type="button"
              disabled={!maxAmount}
              onClick={() => maxAmount && setAmount(maxAmount)}
              className={cx(
                "h-9 border text-xs font-medium disabled:opacity-40",
                maxAmount != null && amount === maxAmount
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                  : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)]"
              )}
            >
              <StableText k="common.max" align="center" />
            </button>
          </div>

          {(attempted || amount.trim().length > 0) && seedErrorKey ? (
            <span className="text-xs text-rose-400">
              <StableText k={seedErrorKey} vars={{ symbol: COLLATERAL_SYMBOL }} />
            </span>
          ) : (
            <span className="text-xs text-zinc-500">
              <StableText k="create.seedLiveHint" vars={{ symbol: COLLATERAL_SYMBOL }} />
            </span>
          )}
        </section>

        {/* 4. Rule Confirmation & Display Title */}
        <section className="surface stack-3 p-4">
          <div className="border border-[var(--line)] bg-[var(--seg-bg)] p-3 text-sm leading-relaxed text-zinc-200">
            <span className="font-semibold text-[var(--ink-strong)]">{feed.symbol}</span>
            {" · "}
            <StableText
              k="create.sayWhen"
              vars={{ stamp: expiry ? formatStamp(expiry) : "---- -- -- --:--" }}
            />
            {" · "}
            <span className="num text-[var(--ink-strong)]">
              <StableText
                k="create.sayIf"
                vars={{ op: above ? "≥" : "<", threshold: displayHuman }}
              />
            </span>
            {" → "}
            <span className="font-semibold text-[var(--yes)]">
              <StableText k="create.sayThen" />
            </span>
          </div>

          <div className="stack-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-400">
                <StableText k="create.question" />
              </span>
              <span
                className={cx(
                  "num text-[11px]",
                  bytes > PREDICTION_BYTES ? "text-rose-400" : "text-zinc-500"
                )}
              >
                <StableText k="create.byteCount" vars={{ bytes, max: PREDICTION_BYTES }} align="end" />
              </span>
            </div>
            <TextInput
              value={effectiveTitle}
              onChange={(e) => {
                setTitleLocked(true);
                setTitle(e.target.value);
              }}
              placeholder={t("create.placeholder")}
              className="text-base"
            />
            {attempted && questionErrorKey ? (
              <span className="text-xs text-rose-400">
                <StableText k={questionErrorKey} />
              </span>
            ) : (
              <span className="text-xs leading-relaxed text-zinc-500">
                <StableText k="create.titleHint" block />
              </span>
            )}
          </div>
        </section>

        {/* Collapsible Preview & Notes */}
        <div className="surface overflow-hidden">
          <button
            type="button"
            onClick={() => setPreviewOpen((v) => !v)}
            aria-expanded={previewOpen}
            className="flex h-11 w-full items-center justify-between px-4 text-left"
          >
            <span className="section-title">
              <StableText k="mobile.createPreviewToggle" />
            </span>
            <ChevronDown
              className={cx("h-4 w-4 text-zinc-400 transition-transform", previewOpen && "rotate-180")}
              aria-hidden
            />
          </button>
          {previewOpen ? (
            <div className="stack-3 border-t border-[var(--hair)] p-4">
              <FeatureCard
                title={effectiveTitle}
                yesPrice={0.5}
                expiry={expiry && Number.isFinite(expiryUnix) ? expiryUnix : undefined}
                liquidity={t("create.previewSeed", {
                  amount: seedAtoms != null ? formatFixed(seedAtoms, 6, 2) : "0.00",
                  symbol: COLLATERAL_SYMBOL,
                })}
                threshold={previewThreshold}
              />
              <div className="stack-1.5 text-xs leading-relaxed text-zinc-400">
                <p>{t("markets.rule1")}</p>
                <p>{t("markets.rule2")}</p>
                <p>{t("create.rentNote")}</p>
                <p>{t("create.noteFinal")}</p>
              </div>
            </div>
          ) : null}
        </div>

        {solShort && solLamports !== null ? (
          <p className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--no)]">
            <StableText
              k="create.insufficientSol"
              vars={{ sol: (solLamports / 1e9).toFixed(4) }}
              block
            />
          </p>
        ) : null}

        <Button
          type="submit"
          className="h-12 w-full text-sm"
          busy={busy || (isSandbox && locked)}
          disabled={busy || (isSandbox ? locked : solShort)}
          aria-describedby={isSandbox ? "create-sandbox-note" : undefined}
        >
          <StableText
            k={
              busy
                ? "state.confirming"
                : isSandbox
                  ? "create.sandboxSubmit"
                  : !publicKey
                    ? "create.connectFirst"
                    : solShort
                      ? "create.needSolBtn"
                      : "create.submit"
            }
            align="center"
          />
        </Button>

        {isSandbox ? (
          <div id="create-sandbox-note" className="stack-1.5">
            {locked ? (
              <p role="status" className="text-xs leading-relaxed text-[var(--warn)]">
                <StableText
                  k={txPending ? "create.sandboxLockedTx" : "create.sandboxLockedEntering"}
                  block
                />
              </p>
            ) : null}
            <p className="text-xs leading-relaxed text-zinc-400">
              <StableText k="create.sandboxHint" block />
            </p>
          </div>
        ) : !publicKey ? (
          <p className="text-xs leading-relaxed text-zinc-400">
            <StableText k="create.readOnlyHint" />{" "}
            <Link href="/markets" className="link-accent">
              <StableText k="create.readOnlyCta" />
            </Link>
          </p>
        ) : null}
      </form>
    </div>
  );
}
