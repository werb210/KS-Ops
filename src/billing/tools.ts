// KS_OPS_BILLING_TOOLS_v1 (Todd 2026-12-01, HubSpot parity) - staff billing tools for Keystone licensees:
//   * dunning: the past-due reminder now carries a direct link to pay the open invoice (Stripe's hosted invoice
//     page), and staff can fetch that link or send the reminder now from the licensee page;
//   * pause / resume billing: Stripe stops collecting (pause_collection: void) while the licensee keeps its service,
//     optionally until a resume date, when the daily job resumes it;
//   * MRR report: what paying licensees bring in each month, by plan, with new and lost this month and a daily trend.
import type { Q } from "../db.js";
import type { Deps } from "../deps.js";
import { bodies, sendQuietly } from "../lib/email.js";
import { mrrOf, type LicenseeRow } from "../licensees/repo.js";
import type { StripeLike } from "./stripeClient.js";

/** A licensee whose subscription pays real money (same rule as the dashboard) and whose billing is not paused. */
export function isPaying(l: Pick<LicenseeRow, "status" | "stripe_subscription_id"> & { test_brokerage?: boolean; billing_paused_at?: Date | string | null }): boolean {
  return (l.status === "active" || l.status === "past_due") && Boolean(l.stripe_subscription_id) && !l.test_brokerage && !l.billing_paused_at;
}

/** The link to pay the licensee's oldest open invoice, or null when there is none (or Stripe is not set up). */
export async function payLink(stripe: StripeLike | null, l: Pick<LicenseeRow, "stripe_customer_id">): Promise<string | null> {
  if (!stripe || !l.stripe_customer_id) return null;
  const r = await stripe.invoices.list({ customer: l.stripe_customer_id, status: "open", limit: 10 });
  const open = (r?.data ?? []).filter((i) => i.hosted_invoice_url).sort((a, b) => Number(a.created ?? 0) - Number(b.created ?? 0));
  return open[0]?.hosted_invoice_url ?? null;
}

type ReminderRow = { id: string; company_name: string; contact_name: string; contact_email: string; stripe_customer_id: string | null; past_due_since: Date | null };

export async function sendPaymentReminder(deps: Pick<Deps, "mailer" | "stripe">, l: ReminderRow): Promise<{ sent: boolean; link: string | null }> {
  let link: string | null = null;
  try { link = await payLink(deps.stripe(), l); } catch (err) { console.warn("[billing] pay link", (err as Error).message); }
  const days = l.past_due_since ? Math.max(1, Math.floor((Date.now() - new Date(l.past_due_since).getTime()) / 86_400_000)) : null;
  const sent = await sendQuietly(
    deps.mailer,
    {
      to: [l.contact_email],
      subject: `${l.company_name}: your Keystone payment did not go through`,
      ...bodies([
        `Hi ${l.contact_name},`,
        `We could not collect your latest Keystone payment${days ? ` (open for ${days} day${days === 1 ? "" : "s"})` : ""}. Your team can keep working for now, but please update your card or pay the open invoice soon so your service is not interrupted.`,
        link ? `Pay the invoice or update your card here:\n${link}` : `You can pay using the link in the invoice email from Stripe, or reply to this email and we will send a new link.`,
      ]),
    },
    "past-due reminder",
  );
  return { sent, link };
}

/** Stops Stripe collecting for the licensee's subscription. resumeOn (YYYY-MM-DD) makes the daily job resume it. */
export async function pauseBilling(stripe: StripeLike, db: Q, l: LicenseeRow, reason: string | null, resumeOn: string | null): Promise<void> {
  if (!l.stripe_subscription_id) throw Object.assign(new Error("no_subscription"), { code: "no_subscription" });
  await stripe.subscriptions.update(l.stripe_subscription_id, { pause_collection: { behavior: "void" } }, { idempotencyKey: `pause-${l.id}-${Date.now()}` });
  await db.query(
    `UPDATE licensees SET billing_paused_at = now(), billing_pause_reason = $2, billing_resume_on = $3::date, updated_at = now() WHERE id = $1`,
    [l.id, reason, resumeOn],
  );
}

export async function resumeBilling(stripe: StripeLike, db: Q, l: LicenseeRow): Promise<void> {
  if (l.stripe_subscription_id) {
    await stripe.subscriptions.update(l.stripe_subscription_id, { pause_collection: "" }, { idempotencyKey: `resume-${l.id}-${Date.now()}` });
  }
  await db.query(
    `UPDATE licensees SET billing_paused_at = NULL, billing_pause_reason = NULL, billing_resume_on = NULL, updated_at = now() WHERE id = $1`,
    [l.id],
  );
}

/** Daily: resumes billing whose resume date has come. */
export async function resumeDueBilling(deps: Pick<Deps, "db" | "stripe">): Promise<number> {
  const stripe = deps.stripe();
  if (!stripe) return 0;
  const r = await deps.db.query(`SELECT * FROM licensees WHERE billing_paused_at IS NOT NULL AND billing_resume_on IS NOT NULL AND billing_resume_on <= current_date`);
  let n = 0;
  for (const l of r.rows as LicenseeRow[]) {
    try { await resumeBilling(stripe, deps.db, l); n += 1; } catch (err) { console.warn("[billing] auto-resume", l.id, (err as Error).message); }
  }
  return n;
}

const cents = (dollarsValue: number) => Math.round(dollarsValue * 100);

/** Daily: today's MRR snapshot (kept once per day). */
export async function snapshotMrr(deps: Pick<Deps, "db" | "now">): Promise<void> {
  const r = await deps.db.query(`SELECT * FROM licensees`);
  let total = 0;
  let paying = 0;
  const byPlan: Record<string, number> = {};
  for (const l of r.rows as any[]) {
    if (!isPaying(l)) continue;
    const c = cents(mrrOf(l));
    total += c; paying += 1; byPlan[l.plan] = (byPlan[l.plan] ?? 0) + c;
  }
  await deps.db.query(
    `INSERT INTO mrr_snapshots (day, mrr_cents, paying, by_plan) VALUES ($1::date, $2, $3, $4::jsonb)
     ON CONFLICT (day) DO UPDATE SET mrr_cents = EXCLUDED.mrr_cents, paying = EXCLUDED.paying, by_plan = EXCLUDED.by_plan`,
    [deps.now().toISOString().slice(0, 10), total, paying, JSON.stringify(byPlan)],
  );
}

export type MrrReport = {
  currency: "CAD";
  mrr: number;
  arr: number;
  paying: number;
  by_plan: Array<{ plan: string; licensees: number; mrr: number }>;
  new_this_month: Array<{ id: string; company_name: string; mrr: number }>;
  lost_this_month: Array<{ id: string; company_name: string; mrr: number }>;
  paused: Array<{ id: string; company_name: string; mrr: number; resume_on: string | null }>;
  past_due: Array<{ id: string; company_name: string; mrr: number; since: string | null }>;
  trend: Array<{ day: string; mrr: number; paying: number }>;
};

export async function mrrReport(deps: Pick<Deps, "db" | "now">): Promise<MrrReport> {
  const now = deps.now();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [ls, snaps] = await Promise.all([
    deps.db.query(`SELECT * FROM licensees`),
    deps.db.query(`SELECT day::text AS day, mrr_cents, paying FROM mrr_snapshots WHERE day >= current_date - 365 ORDER BY day`),
  ]);
  const rows = ls.rows as any[];
  const byPlan = new Map<string, { licensees: number; cents: number }>();
  let total = 0;
  let paying = 0;
  const out: MrrReport = { currency: "CAD", mrr: 0, arr: 0, paying: 0, by_plan: [], new_this_month: [], lost_this_month: [], paused: [], past_due: [], trend: [] };
  for (const l of rows) {
    const m = Math.round(mrrOf(l) * 100) / 100;
    if (isPaying(l)) {
      total += cents(m); paying += 1;
      const p = byPlan.get(l.plan) ?? { licensees: 0, cents: 0 };
      p.licensees += 1; p.cents += cents(m); byPlan.set(l.plan, p);
      if (new Date(l.created_at) >= monthStart) out.new_this_month.push({ id: l.id, company_name: l.company_name, mrr: m });
      if (l.status === "past_due") out.past_due.push({ id: l.id, company_name: l.company_name, mrr: m, since: l.past_due_since ? new Date(l.past_due_since).toISOString() : null });
    }
    if (l.billing_paused_at && l.stripe_subscription_id && !l.test_brokerage && l.status !== "cancelled") {
      out.paused.push({ id: l.id, company_name: l.company_name, mrr: m, resume_on: l.billing_resume_on ? String(l.billing_resume_on instanceof Date ? l.billing_resume_on.toISOString().slice(0, 10) : l.billing_resume_on).slice(0, 10) : null });
    }
    if (l.status === "cancelled" && l.cancelled_at && new Date(l.cancelled_at) >= monthStart && l.stripe_subscription_id && !l.test_brokerage) {
      out.lost_this_month.push({ id: l.id, company_name: l.company_name, mrr: m });
    }
  }
  out.mrr = total / 100;
  out.arr = Math.round(total * 12) / 100;
  out.paying = paying;
  out.by_plan = [...byPlan.entries()].map(([plan, v]) => ({ plan, licensees: v.licensees, mrr: v.cents / 100 })).sort((a, b) => b.mrr - a.mrr);
  out.trend = (snaps.rows as any[]).map((s) => ({ day: s.day, mrr: Number(s.mrr_cents) / 100, paying: s.paying }));
  return out;
}
