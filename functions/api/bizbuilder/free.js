// functions/api/bizbuilder/free.js
// POST /api/bizbuilder/free — FREE_MODE capture gate for the full build.
// Body: { email, consent, idea, audience, price_point }
//   (intake may also arrive nested under .intake or .params)
//
// Validates email + consent, screens ALL user text for injection patterns
// (user content is data only), enforces per-IP / per-email / global daily
// caps counted in bizbuilder_free_claims, records the capture in
// subscribers_global (brand 'bizbuilder'), then creates a free order in
// bizbuilder_orders (status 'paid', synthetic negative payment_id — no
// Stripe payment exists) in the exact shape generate.js reads:
// inputs_json = {"inputs": {...}}. bizbuilder_orders.payment_id is a plain
// NOT NULL integer with a UNIQUE index and no FK to billing_payments
// (verified 2026-12-02), and generate.js reads the order row directly —
// no billing_payments row needed (same pattern as the PrepGuide flip).
// Returns the order's access token; the client lands on
// success.html?token=<redacted>&free=1 and drives /api/bizbuilder/generate
// exactly like a paid order. Paid checkout stays intact behind FREE_MODE.
import { FREE_MODE, LIMITS, looksLikeInjection, json, sha256Hex, clientIp, validEmail, randomToken } from "./_lib/free.js";
import { cleanText } from "./_lib/inputs.js";

export async function onRequestPost({ request, env }) {
  if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 404);
  const db = env && env.LEADS_DB;
  if (!db || typeof db.prepare !== "function") return json({ ok: false, error: "db_unavailable" }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }
  body = body && typeof body === "object" ? body : {};

  const email = String(body.email || "").trim().toLowerCase();
  const consent = body.consent === true;

  const intakeRaw = (body.intake && typeof body.intake === "object" && body.intake)
    || (body.params && typeof body.params === "object" && body.params)
    || body;
  const idea = cleanText(intakeRaw.idea, 600);
  const audience = cleanText(intakeRaw.audience, 300);
  const price_point = cleanText(intakeRaw.price_point, 120);

  // Injection screen first: canned probes are rejected inert, before any
  // validation oracle or DB write. Every free-text surface is screened.
  if (looksLikeInjection(email) || looksLikeInjection(idea) || looksLikeInjection(audience) || looksLikeInjection(price_point)) {
    return json({ ok: false, error: "input_rejected" }, 400);
  }
  if (!validEmail(email)) return json({ ok: false, error: "invalid_email" }, 400);
  if (!consent) return json({ ok: false, error: "consent_required" }, 400);
  if (!idea || !audience || !price_point) return json({ ok: false, error: "missing_intake" }, 400);

  const intake = { idea, audience, price_point };

  const ipHash = await sha256Hex(clientIp(request));
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const since = dayStart.toISOString();

  const counts = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM bizbuilder_free_claims WHERE email=? AND claimed_at>=?) AS email_n,
       (SELECT COUNT(*) FROM bizbuilder_free_claims WHERE ip=? AND claimed_at>=?) AS ip_n,
       (SELECT COUNT(*) FROM bizbuilder_free_claims WHERE claimed_at>=?) AS global_n`
  ).bind(email, since, ipHash, since, since).first();

  if ((counts?.email_n ?? 0) >= LIMITS.perEmailPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "per_email_day", limit: "per_email_day", max: LIMITS.perEmailPerDay }, 429);
  }
  if ((counts?.ip_n ?? 0) >= LIMITS.perIpPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "per_ip_day", limit: "per_ip_day", max: LIMITS.perIpPerDay }, 429);
  }
  if ((counts?.global_n ?? 0) >= LIMITS.globalPerDay) {
    return json({ ok: false, error: "rate_limited", reason: "global_day", limit: "global_day", max: LIMITS.globalPerDay }, 429);
  }

  const token = randomToken();
  // Synthetic, unique, negative payment_id: free orders carry no payment.
  const paymentId = -(Math.floor(Date.now() / 1000) * 100000 + Math.floor(Math.random() * 100000));

  await db.batch([
    db.prepare(`INSERT INTO bizbuilder_free_claims (brand, ip, email) VALUES ('bizbuilder-free', ?, ?)`).bind(ipHash, email),
    db.prepare(
      `INSERT INTO subscribers_global (email, brand, status) VALUES (?, 'bizbuilder', 'subscribed')
       ON CONFLICT(email, brand) DO UPDATE SET status='subscribed', unsubscribed=0, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`
    ).bind(email),
    db.prepare(
      `INSERT INTO bizbuilder_orders (payment_id, product_id, email, inputs_json, status, access_token)
       VALUES (?, 'bizbuilder-plan', ?, ?, 'paid', ?)`
    ).bind(paymentId, email, JSON.stringify({ inputs: intake }), token),
  ]);

  return json({
    ok: true,
    free: true,
    token,
    success_url: `/success.html?token=<redacted>&free=1`,
  });
}

export async function onRequest(context) {
  if (context.request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  return onRequestPost(context);
}
