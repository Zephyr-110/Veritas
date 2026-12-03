"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useMarketPhaseTime, useMarketsPage } from "@/hooks/use-markets";
import { releaseIntroWhenDone } from "@/lib/intro";
import {
  listSection,
  marketKind,
  pickSandboxQuickMarket,
} from "@/lib/display";
import { localizeError } from "@/lib/errors";
import { ORACLE_CENSUS_URL } from "@/lib/constants";
import { DemoVideo } from "@/components/demo-video";
import { HomeIntroStage } from "@/components/home-intro-stage";
import { MarketCard } from "@/components/market-card";
import { Button, DataFreshness, StableText, cx } from "@/components/ui";
import { useGuestSession } from "@/components/guest-session";
import { useLocale, useT } from "@/i18n/provider";
import { tPair } from "@/i18n/store";
import { MobileMarketList } from "./mobile-market-card";
import { MobilePriceStrip } from "./mobile-price-strip";

export function MobileHomePage() {
  const {
    hydrated,
    mode,
    effectivePublicKey: publicKey,
    hasSavedKey,
    entering,
    locked,
    lastError,
    enterSandbox,
  } = useGuestSession();
  const liveQuery = useMarketsPage({ section: "live", duration: "all", page: 1, pageSize: 20 });
  const endedQuery = useMarketsPage({ section: "ended", duration: "all", page: 1, pageSize: 12 });
  const now = useMarketPhaseTime(liveQuery.markets);
  const t = useT();
  const locale = useLocale();
  const rootRef = useRef<HTMLDivElement>(null);
  const [settleExpanded, setSettleExpanded] = useState(false);
  const mountedNow = now > 0;

  useEffect(() => {
    return releaseIntroWhenDone(rootRef.current);
  }, []);

  const live = useMemo(
    () =>
      mountedNow
        ? liveQuery.markets
            .filter((market) => marketKind(market, now) === "live")
            .sort((a, b) => a.expiry - b.expiry)
        : [],
    [liveQuery.markets, mountedNow, now]
  );

  const sandboxQuickTarget = useMemo(
    () =>
      mode === "sandbox" && mountedNow && !liveQuery.isStaleError && !liveQuery.error
        ? pickSandboxQuickMarket(live, now)
        : null,
    [live, liveQuery.error, liveQuery.isStaleError, mode, mountedNow, now]
  );

  const preview = useMemo(
    () =>
      mountedNow
        ? endedQuery.markets
            .filter((market) => listSection(marketKind(market, now)) === "ended")
            .sort((a, b) => b.expiry - a.expiry)
            .slice(0, 10)
        : [],
    [endedQuery.markets, mountedNow, now]
  );

  const refreshing = liveQuery.refreshing || endedQuery.refreshing;
  const updatedAt = liveQuery.updatedAt ?? endedQuery.updatedAt;
  const isStaleError = liveQuery.isStaleError || endedQuery.isStaleError;
  const error = liveQuery.error ?? endedQuery.error;
  const reload = async () => {
    await Promise.all([liveQuery.reload(), endedQuery.reload()]);
  };

  const feesLead = tPair("home.howFeesLead", undefined, locale);
  const feesHelp = tPair("home.howHelp", undefined, locale);
  const feesTail = tPair("home.howFeesTail", undefined, locale);

  return (
    <div ref={rootRef} className="relative stack-6" data-testid="mobile-home-page">
      <HomeIntroStage />

      {/* Hero section — punchy above-the-fold for mobile */}
      <section className="stack-4 pt-1">
        <div id="masthead" className="masthead">
          <div className="intro-badge flex items-center gap-2 text-[11px] font-medium tracking-[0.1em] text-zinc-400">
            <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--yes)]" />
            <StableText k="home.badge" />
          </div>
          <h1 className="mt-3">
            <span className="line-mask">
              <span className="line-inner m-hero-title">
                <StableText k="home.titleA" align="start" />
              </span>
            </span>
            <span className="line-mask">
              <span className="line-inner m-hero-title">
                <StableText k="home.titleB" align="start" />
              </span>
            </span>
          </h1>
        </div>

        <p className="intro-sub text-[14px] leading-relaxed text-[var(--ink-2)]">
          {t("home.subtitle")}
        </p>

        <div className="intro-cta stack-2">
          <Link href="/markets" className="block">
            <Button type="button" className="h-11 w-full text-sm">
              <StableText k="home.cta" align="center" />
            </Button>
          </Link>

          <Link href="/create" data-testid="mobile-home-create-cta" className="block">
            <Button type="button" tone="secondary" className="h-10 w-full px-3 text-xs">
              <StableText k="home.createCta" align="center" />
            </Button>
          </Link>

          {mode === "none" ? (
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                tone="secondary"
                className="h-10 w-full px-3 text-xs"
                busy={entering}
                disabled={locked}
                onClick={() => void enterSandbox()}
              >
                <StableText
                  k={hasSavedKey ? "sandbox.resumeShort" : "sandbox.enterShort"}
                  align="center"
                />
              </Button>
              <Link href="#how" className="block">
                <Button type="button" tone="secondary" className="h-10 w-full px-3 text-xs">
                  <StableText k="home.howCta" align="center" />
                </Button>
              </Link>
            </div>
          ) : mode === "sandbox" && sandboxQuickTarget ? (
            <div className="grid grid-cols-2 gap-2">
              <Link
                href={`/markets/${sandboxQuickTarget.address.toBase58()}`}
                data-testid="mobile-home-quick-jump"
                className="block"
              >
                <Button type="button" tone="secondary" className="h-10 w-full px-2.5 text-xs">
                  <StableText k="sandbox.quickJumpLive" align="center" />
                </Button>
              </Link>
              <Link href="#how" className="block">
                <Button type="button" tone="secondary" className="h-10 w-full px-3 text-xs">
                  <StableText k="home.howCta" align="center" />
                </Button>
              </Link>
            </div>
          ) : (
            <Link href="#how" className="block">
              <Button type="button" tone="secondary" className="h-10 w-full px-3 text-xs">
                <StableText k="home.howCta" align="center" />
              </Button>
            </Link>
          )}

          {mode === "none" && lastError ? (
            <p
              role="alert"
              className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--no)]"
            >
              {lastError}
            </p>
          ) : null}
        </div>
      </section>

      {/* Live Oracle Price Strip */}
      <MobilePriceStrip />

      {/* Live This Round */}
      <section className="stack-3">
        <div className="intro-live-head flex items-center justify-between gap-2">
          <h2 className="home-kicker flex items-center gap-1.5">
            <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--yes)]" />
            <StableText k="home.live" />
          </h2>
          <DataFreshness
            updatedAt={updatedAt}
            refreshing={refreshing}
            staleError={isStaleError}
            onRefresh={() => void reload()}
          />
        </div>

        <div className="intro-live-body">
          {error && !live.length ? (
            <div className="surface stack-3 p-4 text-sm text-zinc-400">
              <span>{t("markets.loadError", { error: localizeError(error) })}</span>
              <Button
                type="button"
                tone="secondary"
                className="h-9 w-full text-xs"
                onClick={() => void reload()}
              >
                <StableText k="common.tryAgain" align="center" />
              </Button>
            </div>
          ) : liveQuery.loading && !liveQuery.markets.length ? (
            <div className="stack-2.5">
              {[0, 1, 2].map((i) => (
                <div key={i} className="surface stack-2.5 p-3.5">
                  <div className="sk h-4 w-32" />
                  <div className="sk h-5 w-4/5" />
                  <div className="grid grid-cols-2 gap-2">
                    <div className="sk h-10 w-full" />
                    <div className="sk h-10 w-full" />
                  </div>
                </div>
              ))}
            </div>
          ) : live.length ? (
            <div className="stack-2.5">
              {hydrated && !publicKey ? (
                <p className="text-[11px] leading-relaxed text-zinc-400">
                  {t("mobile.liveTapeHint")}
                </p>
              ) : null}
              <MobileMarketList markets={live} useIndexedVault />
            </div>
          ) : (
            <div className="surface stack-3 p-4">
              <p className="text-sm text-zinc-400">
                <StableText k="home.emptyLive" />
              </p>
              <div className="grid grid-cols-2 gap-2">
                {hydrated && !publicKey ? (
                  <Link href="/markets#sim-preview">
                    <Button type="button" tone="primary" className="h-9 w-full px-2 text-xs">
                      <StableText k="home.simCta" align="center" />
                    </Button>
                  </Link>
                ) : null}
                <Link href="/create" className={hydrated && !publicKey ? undefined : "col-span-2"}>
                  <Button type="button" tone="secondary" className="h-9 w-full px-2 text-xs">
                    <StableText k="markets.emptyCta" align="center" />
                  </Button>
                </Link>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Finished Markets Horizontal Carousel */}
      <section className="stack-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="home-kicker">
            <StableText k="home.finished" />
          </h2>
          {endedQuery.total > 0 ? (
            <Link
              href="/markets?tape=history"
              className="inline-flex items-center gap-0.5 text-xs text-zinc-400 active:text-white"
            >
              <StableText k="markets.history" align="end" />
              <ChevronRight className="h-3.5 w-3.5" aria-hidden />
            </Link>
          ) : null}
        </div>

        {endedQuery.loading && !endedQuery.markets.length ? (
          <div className="m-scroll-x gap-2.5">
            {[0, 1].map((i) => (
              <div key={i} className="surface h-40 w-[16.5rem] shrink-0 p-4 stack-3">
                <div className="sk h-4 w-3/4" />
                <div className="sk h-4 w-1/2" />
                <div className="sk h-4 w-full" />
              </div>
            ))}
          </div>
        ) : preview.length ? (
          <div className="m-scroll-x gap-2.5 snap-x snap-mandatory">
            {preview.map((market) => (
              <div key={market.address.toBase58()} className="w-[16.5rem] shrink-0 snap-start">
                <MarketCard market={market} vault={market.vault} />
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-zinc-500">
            <StableText k="home.emptyFinished" />
          </p>
        )}
      </section>

      {/* 3-Layer Settlement Explainer (compact accordion on mobile) */}
      <section className="surface overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--hair)] px-3.5 py-2.5">
          <span className="home-kicker flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
            <StableText k="home.settleKicker" />
          </span>
          <Link href="/help#settlement" className="link-accent text-[11px]">
            <StableText k="home.whyMore" />
          </Link>
        </div>

        <div className="stack-1 border-b border-[var(--hair)] bg-[var(--seg-bg)] px-3.5 py-2.5 text-xs">
          <a href={ORACLE_CENSUS_URL} className="link-accent">
            <StableText k="home.settleCensusLabel" />
          </a>
          <span className="num text-[11px] font-medium text-[var(--ink-strong)]">
            {t("home.settleCensusValue")}
          </span>
        </div>

        <div className="divide-y divide-[var(--hair)]">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
            <span className="text-zinc-500">{t("home.settleGuard1Label")}</span>
            <span className="text-right font-medium text-[var(--yes)]">{t("home.settleGuard1Val")}</span>
          </div>
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
            <span className="text-zinc-500">{t("home.settleGuard2Label")}</span>
            <span className="text-right font-medium text-[var(--warn)]">{t("home.settleGuard2Val")}</span>
          </div>
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
            <span className="text-zinc-500">{t("home.settleGuard3Label")}</span>
            <span className="text-right font-medium text-zinc-300">{t("home.settleGuard3Val")}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setSettleExpanded((v) => !v)}
          aria-expanded={settleExpanded}
          className="flex h-10 w-full items-center justify-between border-t border-[var(--hair)] bg-[var(--seg-bg)] px-3.5 text-xs font-medium text-zinc-300"
        >
          <span>{t("help.deepTitle")}</span>
          <ChevronDown
            className={cx("h-4 w-4 transition-transform", settleExpanded && "rotate-180")}
            aria-hidden
          />
        </button>

        {settleExpanded ? (
          <div className="divide-y divide-[var(--hair)] border-t border-[var(--hair)]">
            <div className="stack-1 px-3.5 py-3">
              <span className="num text-[10px] font-medium tracking-wider text-[var(--yes)]">
                {t("home.settleNode1Tag")}
              </span>
              <div className="text-sm font-medium text-[var(--ink-strong)]">
                {t("home.settleNode1Title")}
              </div>
              <p className="text-xs leading-relaxed text-zinc-400">{t("home.settleNode1Sub")}</p>
            </div>
            <div className="stack-1 px-3.5 py-3">
              <span className="num text-[10px] font-medium tracking-wider text-zinc-400">
                {t("home.settleNode2Tag")}
              </span>
              <div className="text-sm font-medium text-[var(--ink-strong)]">
                {t("home.settleNode2Title")}
              </div>
              <p className="text-xs leading-relaxed text-zinc-400">{t("home.settleNode2Sub")}</p>
            </div>
            <div className="stack-1 px-3.5 py-3">
              <span className="num text-[10px] font-medium tracking-wider text-zinc-500">
                {t("home.settleNode3Tag")}
              </span>
              <div className="text-sm font-medium text-[var(--ink-strong)]">
                {t("home.settleNode3Title")}
              </div>
              <p className="text-xs leading-relaxed text-zinc-400">{t("home.settleNode3Sub")}</p>
            </div>
          </div>
        ) : null}
      </section>

      <DemoVideo />

      {/* Why Veritas */}
      <section className="stack-2.5">
        {[
          { title: "home.why1Title", body: "home.why1", href: "/help#permissionless" },
          { title: "home.why2Title", body: "home.why2", href: "/help#settlement" },
          { title: "home.why3Title", body: "home.why3", href: "/help#pm-amm" },
        ].map((item) => (
          <div key={item.href} className="surface stack-1.5 p-4">
            <div className="font-display text-[19px] font-semibold text-[var(--ink-strong)]">
              {t(item.title)}
            </div>
            <p className="text-[13px] leading-relaxed text-[var(--ink-2)]">{t(item.body)}</p>
            <Link href={item.href} className="link-accent self-start pt-1 text-xs">
              {t("home.whyMore")}
            </Link>
          </div>
        ))}
      </section>

      {/* How It Works */}
      <section id="how" className="scroll-mt-16 stack-3">
        <h2 className="home-kicker">
          <StableText k="home.how" />
        </h2>
        <div className="surface divide-y divide-[var(--hair)]">
          {(["home.how1", "home.how2", "home.how3"] as const).map((key, idx) => (
            <div key={key} className="flex items-start gap-3 p-3.5">
              <span className="num inline-flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[11px] font-semibold text-[var(--ink-strong)]">
                0{idx + 1}
              </span>
              <p className="text-[13px] leading-relaxed text-[var(--ink-soft)]">{t(key)}</p>
            </div>
          ))}
        </div>
        <p className="text-xs leading-relaxed text-zinc-500">
          {feesLead.active}
          <Link href="/help" className="link-accent">
            {feesHelp.active}
          </Link>
          {feesTail.active}
        </p>
      </section>
    </div>
  );
}
