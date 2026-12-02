import { describe, it, expect } from "vitest";
import { isMarketDetailPathname, isMobileUserAgent } from "@/lib/viewport";

describe("viewport detection helpers", () => {
  it("detects phone UAs and Client Hints mobile flag", () => {
    expect(
      isMobileUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
      )
    ).toBe(true);
    expect(
      isMobileUserAgent(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
      )
    ).toBe(true);
    expect(isMobileUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "?1")).toBe(true);
  });

  it("keeps desktop and tablet UAs on desktop layout", () => {
    expect(
      isMobileUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      )
    ).toBe(false);
    expect(
      isMobileUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
      )
    ).toBe(false);
    expect(isMobileUserAgent(null, null)).toBe(false);
  });

  it("identifies market detail pathnames accurately", () => {
    expect(isMarketDetailPathname("/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T")).toBe(
      true
    );
    expect(isMarketDetailPathname("/markets/abc123/")).toBe(true);
    expect(isMarketDetailPathname("/markets")).toBe(false);
    expect(isMarketDetailPathname("/")).toBe(false);
    expect(isMarketDetailPathname("/create")).toBe(false);
    expect(isMarketDetailPathname("/me")).toBe(false);
    expect(isMarketDetailPathname("/help")).toBe(false);
  });
});
