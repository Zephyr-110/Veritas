"use client";

import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronRight,
  CircleDollarSign,
  ExternalLink,
  Percent,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { CopyText, StableText, cx } from "@/components/ui";
import { DEFAULT_PROGRAM_ID, GITHUB_REPO, ORACLE_CENSUS_URL } from "@/lib/constants";
import { useMarkets } from "@/hooks/use-markets";
import { useNow } from "@/hooks/use-now";
import { LiveCountdown } from "@/components/live";
import { formatYesNo } from "@/lib/format";
import { questionTitle } from "@/lib/display";
import { useLocale, useT } from "@/i18n/provider";

function MobileValueRow({
  icon: Icon,
  titleKey,
  bodyKey,
  extraBodyKey,
}: {
  icon: ComponentType<{ className?: string }>;
  titleKey: string;
  bodyKey: string;
  extraBodyKey?: string;
}) {
  const t = useT();
  return (
    <div className="flex items-start gap-3 p-3.5">
      <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[var(--ink-strong)]">
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1 stack-1">
        <div className="text-sm font-semibold text-[var(--ink-strong)]">{t(titleKey)}</div>
        <p className="text-xs leading-relaxed text-zinc-400">{t(bodyKey)}</p>
        {extraBodyKey ? <p className="text-xs leading-relaxed text-zinc-400">{t(extraBodyKey)}</p> : null}
      </div>
    </div>
  );
}

function MobileDeepItem({
  id,
  titleKey,
  whyKey,
  howKey,
  children,
}: {
  id: string;
  titleKey: string;
  whyKey: string;
  howKey: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const syncHash = () => {
      if (window.location.hash !== `#${id}`) return;
      setOpen(true);
      requestAnimationFrame(() => {
        rootRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, [id]);

  return (
    <div ref={rootRef} id={id} className="surface scroll-mt-16 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
      >
        <span className="text-sm font-medium text-[var(--ink-strong)]">
          <StableText k={titleKey} />
        </span>
        <ChevronDown
          className={cx("h-4 w-4 shrink-0 text-zinc-500 transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </button>
      {open ? (
        <div className="stack-3 border-t border-[var(--hair)] px-4 pb-4 pt-3.5">
          <div className="stack-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-200">
              <StableText k="help.deepWhyLabel" />
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              <StableText k={whyKey} block />
            </p>
          </div>
          <div className="stack-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-200">
              <StableText k="help.deepHowLabel" />
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              <StableText k={howKey} block />
            </p>
          </div>
          {children}
        </div>
      ) : null}
    </div>
  );
}

function MobileLiveNowBanner() {
  const { markets } = useMarkets();
  const now = useNow(1000);
  useLocale();
  const live = markets
    .filter((m) => m.status === "open" && m.expiry > now)
    .sort((a, b) => a.expiry - b.expiry)[0];
  if (!live) return null;

  return (
    <Link
      href={`/markets/${live.address.toBase58()}`}
      className="surface flex items-center justify-between gap-3 p-3.5"
    >
      <div className="min-w-0 stack-1">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--yes)]">
          <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--yes)]" />
          <StableText k="help.liveNow" />
        </span>
        <span className="line-clamp-2 text-sm font-medium text-[var(--ink-strong)]">
          {live.title ? questionTitle(live) : ""}
        </span>
        <span className="num text-xs text-zinc-400">{formatYesNo(live.yesPrice)}</span>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <LiveCountdown expiry={live.expiry} now={now} className="text-sm font-semibold text-white" />
        <ChevronRight className="h-4 w-4 text-zinc-400" aria-hidden />
      </div>
    </Link>
  );
}

export function MobileHelpPage() {
  const t = useT();

  return (
    <div className="stack-5 fade-in" data-testid="mobile-help-page">
      <header className="stack-2">
        <h1 className="m-title">
          <StableText k="help.title" block />
        </h1>
        <p className="text-[13px] leading-relaxed text-zinc-400">{t("help.sub")}</p>
      </header>

      <MobileLiveNowBanner />

      <section className="surface divide-y divide-[var(--hair)]">
        <MobileValueRow icon={CircleDollarSign} titleKey="help.v1Title" bodyKey="help.v1" />
        <MobileValueRow icon={ShieldCheck} titleKey="help.v2Title" bodyKey="help.v2" />
        <MobileValueRow
          icon={Percent}
          titleKey="help.v3Title"
          bodyKey="help.v3"
          extraBodyKey="help.feeAnchors"
        />
      </section>

      <section className="stack-2.5">
        <h2 className="section-title">
          <StableText k="help.quickTitle" />
        </h2>
        <div className="surface divide-y divide-[var(--hair)]">
          {[
            { n: 1, titleKey: "help.q1Title", bodyKey: "help.q1" },
            { n: 2, titleKey: "help.q2Title", bodyKey: "help.q2" },
            { n: 3, titleKey: "help.q3Title", bodyKey: "help.q3" },
          ].map((step) => (
            <div key={step.n} className="flex items-start gap-3 p-3.5">
              <span className="num inline-flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[11px] font-semibold text-[var(--ink-strong)]">
                0{step.n}
              </span>
              <div className="stack-1">
                <div className="text-sm font-medium text-[var(--ink-strong)]">
                  {t(step.titleKey)}
                </div>
                <p className="text-xs leading-relaxed text-zinc-400">{t(step.bodyKey)}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="surface stack-2 border-[var(--warn-line)] bg-[var(--warn-soft)] p-4">
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--warn)]">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          <StableText k="help.riskTitle" />
        </div>
        <p className="text-xs leading-relaxed text-zinc-300">{t("help.risk")}</p>
      </section>

      <section className="stack-2.5">
        <h2 className="section-title">
          <StableText k="help.deepTitle" />
        </h2>
        <MobileDeepItem
          id="permissionless"
          titleKey="help.a0Title"
          whyKey="help.a0"
          howKey="help.a0Sub"
        >
          <p className="text-xs leading-relaxed text-zinc-400">{t("help.a0Fee")}</p>
          <p className="text-xs leading-relaxed text-zinc-400">{t("help.a0BetCu")}</p>
          <p className="text-xs leading-relaxed text-zinc-400">{t("create.rentNote")}</p>
        </MobileDeepItem>

        <MobileDeepItem
          id="settlement"
          titleKey="help.a2Title"
          whyKey="help.a2"
          howKey="help.a2Sub"
        >
          <a href={ORACLE_CENSUS_URL} className="link-accent text-xs">
            <StableText k="help.censusEvidence" />
          </a>
          <div className="stack-2 border border-[var(--hair)] bg-[var(--seg-bg)] p-3 text-xs leading-relaxed text-zinc-300">
            <p>{t("help.a2Tier1")}</p>
            <p>{t("help.a2Tier2")}</p>
            <p>{t("help.a2Tier3")}</p>
          </div>
          <div className="stack-2 border border-[var(--hair)] bg-[var(--seg-bg)] p-3 text-xs leading-relaxed text-zinc-300">
            <p>{t("help.a2Fallback")}</p>
            <pre className="overflow-x-auto border border-[var(--hair)] bg-black/40 px-2.5 py-2 font-mono text-[11px] text-zinc-200">
              <code>node scripts/settle.js &lt;MARKET_PUBKEY&gt;</code>
            </pre>
            <p className="text-[11px] leading-relaxed text-zinc-400">{t("help.a2FallbackNote")}</p>
          </div>
          <div className="stack-1.5 border border-[var(--hair)] bg-[var(--seg-bg)] p-3 text-xs leading-relaxed text-zinc-400">
            <div className="font-medium text-zinc-200">{t("help.exTitle")}</div>
            <p>{t("help.ex1")}</p>
            <p>{t("help.ex2")}</p>
          </div>
        </MobileDeepItem>

        <MobileDeepItem id="pm-amm" titleKey="help.a1Title" whyKey="help.a1" howKey="help.a1Sub" />
      </section>

      <section className="stack-2.5">
        <h2 className="section-title">
          <StableText k="help.dataTitle" />
        </h2>
        <div className="surface stack-2.5 p-4 text-xs leading-relaxed text-zinc-400">
          <p>{t("help.d1")}</p>
          <p>{t("help.d2")}</p>
          <p>{t("help.d3")}</p>
          <p>{t("help.d4")}</p>
        </div>
      </section>

      <section className="stack-2.5">
        <h2 className="section-title">
          <StableText k="help.buildersTitle" />
        </h2>
        <div className="surface divide-y divide-[var(--hair)]">
          <a
            href={GITHUB_REPO}
            target="_blank"
            rel="noreferrer"
            className="flex h-12 items-center justify-between px-4 text-sm text-zinc-200"
          >
            <StableText k="help.github" />
            <ExternalLink className="h-4 w-4 text-zinc-500" aria-hidden />
          </a>
          <div className="flex h-12 items-center justify-between gap-2 px-4 text-sm">
            <span className="text-zinc-200">
              <StableText k="help.program" />
            </span>
            <CopyText value={DEFAULT_PROGRAM_ID} />
          </div>
          <a
            href={`https://explorer.solana.com/address/${DEFAULT_PROGRAM_ID}?cluster=devnet`}
            target="_blank"
            rel="noreferrer"
            className="flex h-12 items-center justify-between px-4 text-sm text-zinc-200"
          >
            <StableText k="help.explorer" />
            <ExternalLink className="h-4 w-4 text-zinc-500" aria-hidden />
          </a>
        </div>
        <p className="text-center text-xs text-zinc-500">{t("help.footnote")}</p>
      </section>
    </div>
  );
}
