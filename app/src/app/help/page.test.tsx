import { describe, it, expect, vi, afterEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { LocaleProvider } from "@/i18n/provider";
import { setLocale } from "@/i18n/store";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/use-markets", () => ({
  useMarkets: () => ({ markets: [] }),
}));

vi.mock("@/hooks/use-now", () => ({
  useNow: () => 0,
}));

vi.mock("@/components/providers", () => ({
  useToasts: () => ({ push: vi.fn() }),
}));

import HelpPage from "./page";

afterEach(() => {
  cleanup();
  setLocale("en");
});

describe("HelpPage low-threshold Solana fee breakdown", () => {
  it("renders the Solana fee comparison paragraph at the end of 01 · Low threshold", () => {
    render(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );

    const toggle = screen.getByRole("button", { name: /01 · Low threshold/i });
    fireEvent.click(toggle);

    expect(
      screen.getByText(
        "Short-duration markets on crypto prices. Anyone can open one, anyone can trade. Settlement is decided jointly by the last signed report before expiry and the first one after it, with the ruling price taken from the first report after expiry — no intermediary decides the outcome."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(/When a balance runs low, it is topped up to 0\.04 SOL and 30 test USDT \(enough to place orders and redeem\)\./)
    ).toBeInTheDocument();
    expect(screen.getByText(/1,000,001 micro-units/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "A threshold this low is only practical on Solana. Creating a market, seeding it and settling it together cost a fraction of a cent in transaction fees, so a pool of this size remains economical. At EVM gas prices, the transaction fees for the same operations would consume a substantial share of a 1 USDT pool."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Placing a bet (user_bet_on) consumes roughly 250,000–280,000 compute units per transaction, measured on devnet (roughly 275,000–315,000 CU on a new wallet's first bet when associated token accounts are created), and single-side early exit (exit_to_collateral) measures roughly 246,000 CU."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Creating a market also requires roughly 0.014 SOL of account rent, locked until the market's accounts are burned 30 days after it finalises."
      )
    ).toBeInTheDocument();
  });

  it("renders verbatim ZH account rent and bet CU disclosures in the creation/cost section", () => {
    setLocale("zh");
    render(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );

    const toggle = screen.getByRole("button", { name: /01 · 门槛低/i });
    fireEvent.click(toggle);

    expect(
      screen.getByText(
        "下单（user_bet_on）每笔交易消耗约 250,000–280,000 计算单元（devnet 实测）；新钱包首次下单需另建代币账户，整笔约 275,000–315,000 计算单元；单边提前卖出（exit_to_collateral）实测约 246,000 计算单元。"
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "创建市场另需约 0.014 SOL 的账户租金，锁定至市场完结 30 天后烧毁账户时回收。"
      )
    ).toBeInTheDocument();
  });

  it("renders verbatim EN and ZH fee anchor disclosures (1.23% / 0.79%) in the fee section", () => {
    const { rerender } = render(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );

    expect(
      screen.getByText(
        "Measured halfway through a market's life, the fee is about 1.23% on a 15-minute market and about 0.79% on a 24-hour market. Every market starts at 0.50% and reaches the 3.00% cap only in its final stretch."
      )
    ).toBeInTheDocument();

    setLocale("zh");
    rerender(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );
    expect(
      screen.getByText(
        "以盘面寿命过半时计，15 分钟盘的费率约为 1.23%，24 小时盘约为 0.79%。所有盘都从 0.50% 起步，只在最后阶段触及 3.00% 上限。"
      )
    ).toBeInTheDocument();
  });

  it("renders updated Tier 3 and fallback settlement copy without lossless claim or mismatched button names", () => {
    const { rerender } = render(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: /02 · No dispute window/i }));
    expect(
      screen.getByText(/either by submitting the settlement directly on the market page \(where your browser extracts the OCR2 signatures straight from the RPC with zero backend dependency\)/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/clicking "Settle now"/)).toBeNull();

    setLocale("zh");
    rerender(
      <LocaleProvider>
        <HelpPage />
      </LocaleProvider>
    );
    expect(screen.getByText(/自动转入作废并按每枚 0\.5 USDT 退回。/)).toBeInTheDocument();
    expect(screen.queryByText(/无损退回/)).toBeNull();
    expect(
      screen.getByText(/您既可以在该市场页面直接提交结算（由浏览器直连 RPC 提取 OCR2 签名上链，不依赖任何后端）/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/直接点击「立即结算」/)).toBeNull();
  });
});
