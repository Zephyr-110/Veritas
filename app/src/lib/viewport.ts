export const MOBILE_MAX_WIDTH = 767;
export const MOBILE_MEDIA_QUERY = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

const PHONE_UA_RE =
  /Android.*Mobile|iPhone|iPod|Windows Phone|IEMobile|BlackBerry|Opera Mini|Mobile Safari/i;
const TABLET_UA_RE = /iPad|Tablet|PlayBook|Silk/i;

/**
 * Determines whether a request comes from a phone-class mobile device.
 * Tablets (e.g. iPad) intentionally stay on the desktop/tablet layout,
 * while client-side `matchMedia("(max-width: 767px)")` remains the live
 * source of truth after hydration.
 */
export function isMobileUserAgent(
  userAgent: string | null | undefined,
  secChUaMobile?: string | null
): boolean {
  if (secChUaMobile?.trim() === "?1") return true;
  if (!userAgent) return false;
  if (TABLET_UA_RE.test(userAgent)) return false;
  return PHONE_UA_RE.test(userAgent);
}

/**
 * Returns true for market detail routes (`/markets/<address>`) where the
 * mobile shell replaces the 4-tab bottom navigation bar with a dedicated
 * sticky trade / settlement action bar.
 */
export function isMarketDetailPathname(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return /^\/markets\/[^/]+\/?$/.test(pathname);
}
