// KS_OPS_BILLING_TOOLS_v1 (Todd 2026-12-01, HubSpot parity) - staff billing tools (src/billing/tools.ts). Mounted under
// /api/ops behind requireStaff.
//   GET  /licensees/:id/billing/pay-link     -> { link } the open invoice's pay page, or null
//   POST /licensees/:id/billing/remind       -> emails the payment reminder (with the pay link) now
//   POST /licensees/:id/billing/pause        { reason?, resume_on? (YYYY-MM-DD) } -> Stripe stops collecting
//   POST /licensees/:id/billing/resume       -> Stripe collects again
//   GET  /reports/mrr                         -> MRR by plan, new / lost this month, paused, past due, daily trend
import { Router } from "express";
import type { Deps } from "../deps.js";
import { actorOf } from "../auth/staff.js";
import { h, UUID_RE } from "../lib/http.js";
import { audit, getLicensee, staffView } from "../licensees/repo.js";
import { mrrReport, pauseBilling, payLink, resumeBilling, sendPaymentReminder } from "../billing/tools.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function opsBillingRouter(deps: Deps): Router {
  const router = Router();
  const load = async (id: string) => (UUID_RE.test(id) ? getLicensee(deps.db, id) : null);
  const notFound = { error: "not_found", message: "That licensee does not exist." };
  const noStripe = { error: "stripe_not_configured", message: "Stripe is not set up on KS-Ops yet." };

  router.get("/licensees/:id/billing/pay-link", h(async (req, res) => {
    const l = await load(req.params.id);
    if (!l) return res.status(404).json(notFound);
    const stripe = deps.stripe();
    if (!stripe) return res.status(503).json(noStripe);
    return res.json({ link: await payLink(stripe, l) });
  }));

  router.post("/licensees/:id/billing/remind", h(async (req, res) => {
    const l = await load(req.params.id);
    if (!l) return res.status(404).json(notFound);
    if (!l.contact_email) return res.status(409).json({ error: "no_email", message: "This licensee has no contact email." });
    const r = await sendPaymentReminder(deps, l);
    await deps.db.query("UPDATE licensees SET past_due_reminder_sent_at = now() WHERE id = $1", [l.id]);
    await audit(deps.db, actorOf(req), "licensee.payment_reminder_sent", l.id, { sent: r.sent, with_link: Boolean(r.link) });
    return res.json({ ok: r.sent, link: r.link });
  }));

  router.post("/licensees/:id/billing/pause", h(async (req, res) => {
    const l = await load(req.params.id);
    if (!l) return res.status(404).json(notFound);
    const stripe = deps.stripe();
    if (!stripe) return res.status(503).json(noStripe);
    if (!l.stripe_subscription_id) return res.status(409).json({ error: "no_subscription", message: "This licensee has no Stripe subscription to pause." });
    const resumeOn = req.body?.resume_on ? String(req.body.resume_on) : null;
    if (resumeOn && (!DATE_RE.test(resumeOn) || resumeOn <= deps.now().toISOString().slice(0, 10))) {
      return res.status(400).json({ errors: { resume_on: "Pick a date after today." } });
    }
    const reason = req.body?.reason ? String(req.body.reason).trim().slice(0, 500) : null;
    await pauseBilling(stripe, deps.db, l, reason, resumeOn);
    await audit(deps.db, actorOf(req), "licensee.billing_paused", l.id, { reason, resume_on: resumeOn });
    return res.json({ ok: true, licensee: staffView((await getLicensee(deps.db, l.id))!) });
  }));

  router.post("/licensees/:id/billing/resume", h(async (req, res) => {
    const l = await load(req.params.id);
    if (!l) return res.status(404).json(notFound);
    const stripe = deps.stripe();
    if (!stripe) return res.status(503).json(noStripe);
    if (!(l as any).billing_paused_at) return res.status(409).json({ error: "not_paused", message: "Billing is not paused." });
    await resumeBilling(stripe, deps.db, l);
    await audit(deps.db, actorOf(req), "licensee.billing_resumed", l.id, null);
    return res.json({ ok: true, licensee: staffView((await getLicensee(deps.db, l.id))!) });
  }));

  router.get("/reports/mrr", h(async (_req, res) => res.json(await mrrReport(deps))));

  return router;
}
