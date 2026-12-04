import { extractClientIp } from "@/lib/sandbox-faucet-guard";
import {
  appendClientDiagRecord,
  isValidClientDiagEvent,
} from "@/lib/client-diag-server";
import {
  checkRateLimit,
  recordRateLimit,
  validateFaucetRequest,
} from "@/lib/server-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BURST_WINDOW_MS = 60_000;
const BURST_LIMIT = 60;
const MAX_BODY_BYTES = 4096;

export async function POST(req: Request) {
  const guard = validateFaucetRequest(req);
  if (!guard.ok) {
    return Response.json({ error: guard.error }, { status: guard.status });
  }

  const ip = extractClientIp(req);
  if (!checkRateLimit("client-diag-burst", ip, BURST_LIMIT, BURST_WINDOW_MS)) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }
  recordRateLimit("client-diag-burst", ip, BURST_WINDOW_MS);

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }

  if (!parsed || typeof parsed !== "object") {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }

  const body = parsed as Record<string, unknown>;
  if (!isValidClientDiagEvent(body.event)) {
    return Response.json({ error: "invalid_event" }, { status: 400 });
  }

  const detail = typeof body.detail === "string" ? body.detail : "";
  const headerUa = req.headers.get("user-agent")?.trim() ?? "";
  const bodyUa = typeof body.ua === "string" ? body.ua : "";
  const ua = headerUa || bodyUa;

  const result = appendClientDiagRecord({
    event: body.event,
    detail,
    ua,
    classifiedAs: typeof body.classifiedAs === "string" ? body.classifiedAs : undefined,
    action: typeof body.action === "string" ? body.action : undefined,
    path: typeof body.path === "string" ? body.path : undefined,
  });

  return Response.json(
    { ok: true, written: result.written },
    { headers: { "Cache-Control": "no-store" } }
  );
}
