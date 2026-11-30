// Calls from a licensee's KS-server (X-KS-Ops-Key): usage reports, upgrade/storage requests, support tickets (and
// follow-ups on them) and the shared fraud watchlist (opt-in, hashes only - see src/watchlist.ts). Every ticket message
// from the licensee is also queued for BF-Server's Keystone support queue (src/crm/support.ts).
import { Router } from "express";
import { z } from "zod";
import { supportEmail } from "../config.js";
import type { Deps } from "../deps.js";
import { requireLicenseeKey } from "../auth/licenseeKey.js";
import { forwardTicketMessage } from "../crm/support.js";
import { bodies, sendQuietly } from "../lib/email.js";
import { h, parseBody, UUID_RE } from "../lib/http.js";
import { dataPurgeOn, markPurged } from "../licensees/repo.js";
import { brokerInviteMail } from "../onboarding/emails.js"; // KS_OPS_TEAM_INVITE_TIMING_v1
import { businessDetailsSchema, readBusinessDetails, saveBusinessDetails } from "../licensees/businessDetails.js"; // KS_OPS_SETUP_BUSINESS_DETAILS_v1
import { requestTeardownAfterPurge } from "../provisioning/machine.js"; // KS_OPS_AUTO_PROVISION_v1
import { machineDeps } from "../provisioning/index.js";
import { futureGeneratedAt, storeUsageReport, usageReportSchema } from "../sync/usage.js";
import { replaceStaffDirectory, staffDirectorySchema } from "../staffDirectory.js";
import { registerPages } from "../meta/relay.js"; // KS_META_LEAD_ADS_v1
import { checkEntries, checkSchema, networkPepper, optInSchema, replaceReport, reportSchema, setOptIn, withdraw, withdrawSchema } from "../watchlist.js";

const requestSchema = z
  .object({
    // KS_OPS_MARKETING_ADDON - "addon" (the Marketing add-on); KS-server sends "plan" / "plan_and_storage" for upgrades.
    kind: z.enum(["upgrade", "storage", "other", "addon", "plan", "plan_and_storage"]).optional(),
    addon: z.string().max(40).optional(),
    plan: z.string().max(40).optional(),
    requested_plan: z.string().max(40).optional(),
    current_plan: z.string().max(40).optional(),
    extra_storage_blocks: z.coerce.number().int().min(0).max(1000).optional(),
    requested_by: z.string().max(200).optional(),
    message: z.string().max(5000).optional(),
  })
  .passthrough();

const ticketSchema = z
  .object({
    subject: z.string({ error: (iss) => (iss.input === undefined ? "subject is required" : undefined) }).trim().min(1, "subject is required").max(200),
    body: z.string().trim().max(20_000).optional(),
    message: z.string().trim().max(20_000).optional(),
    requester_name: z.string().trim().max(200).optional(),
    requester_email: z.string().trim().max(200).optional(),
    requester_phone: z.string().trim().max(40).optional(),
    priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
  })
  .refine((v) => Boolean(v.body || v.message), { message: "body is required", path: ["body"] });

// KS_OPS_v16_SUPPORT - a follow-up from the licensee on one of its tickets.
const followUpSchema = z
  .object({
    body: z.string().trim().max(20_000).optional(),
    message: z.string().trim().max(20_000).optional(),
    requester_name: z.string().trim().max(200).optional(),
    requester_email: z.string().trim().max(200).optional(),
    requester_phone: z.string().trim().max(40).optional(),
  })
  .refine((v) => Boolean(v.body || v.message), { message: "body is required", path: ["body"] });

// KS_OPS_TEAM_INVITE_TIMING_v1 - people the owner invites from the portal (an imported list, or the sign-up team held
// back until setup was done). KS-Ops sends the same invite and quick guide as at sign-up.
const teamInviteSchema = z.object({
  people: z.array(z.object({
    full_name: z.string().trim().min(1).max(200),
    email: z.string().trim().toLowerCase().email().max(254),
    role: z.enum(["Broker", "Marketing", "Admin"]),
  })).min(1).max(500),
});

export function licenseeApiRouter(deps: Deps): Router {
  const router = Router();
  const auth = requireLicenseeKey(deps.db);

  router.post(
    "/:id/team/invite",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(teamInviteSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_people", errors: parsed.errors });
      const l = req.licensee!;
      if (!l.portal_url) return res.status(409).json({ error: "not_ready", message: "This brokerage has no portal address yet." });
      const results: Array<{ email: string; sent: boolean; error?: string }> = [];
      for (const p of parsed.data.people) {
        const sent = await deps.mailer(brokerInviteMail(l, { full_name: p.full_name, email: p.email, phone_e164: "", role: p.role, is_owner: false }));
        if (sent.ok) {
          await deps.db.query(
            "UPDATE licensee_team SET invite_sent_at = $3, updated_at = now() WHERE licensee_id = $1 AND lower(email) = $2 AND invite_sent_at IS NULL",
            [l.id, p.email, deps.now()],
          );
          results.push({ email: p.email, sent: true });
        } else {
          console.error("[team-invite] invite email failed", { licensee: l.id, email: p.email });
          results.push({ email: p.email, sent: false, error: "email_failed" });
        }
      }
      return res.json({ ok: true, results });
    }),
  );

  router.post(
    "/:id/usage-reports",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(usageReportSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_report", errors: parsed.errors });
      if (parsed.data.licensee_id && parsed.data.licensee_id !== req.licensee!.id) {
        return res.status(400).json({ error: "licensee_mismatch" });
      }
      if (futureGeneratedAt(parsed.data, deps.now())) {
        return res.status(400).json({
          error: "invalid_report",
          errors: { generated_at: "generated_at is in the future. Check the server's clock." },
        });
      }
      const r = await storeUsageReport(deps.db, req.licensee!.id, parsed.data, "push");
      return res.status(200).json({ ok: true, stored: r.stored, period: r.period, ...(r.stored ? {} : { reason: "newer_report_already_stored" }) });
    }),
  );

  // KS_STAFF_DIRECTORY_v1 - KS-server sends the full list of its active staff identifiers (hashes only); it replaces the
  // previous list. Used by POST /api/staff-directory/lookup.
  router.post(
    "/:id/staff-directory",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(staffDirectorySchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_staff_directory", errors: parsed.errors });
      const stored = await replaceStaffDirectory(deps.db, req.licensee!.id, parsed.data.entries, deps.now());
      return res.json({ ok: true, stored });
    }),
  );

  // KS-server reports that a cancelled licensee's data was deleted and purged (after the 180-day hold).
  router.post(
    "/:id/purged",
    auth,
    h(async (req, res) => {
      const l = req.licensee!;
      const r = await markPurged(deps.db, l.id, deps.now(), `ks-server:${l.company_code}`);
      if (r === "not_cancelled") return res.status(409).json({ error: r });
      if (r === "not_due") return res.status(409).json({ error: r, data_purge_on: dataPurgeOn(l) });
      if (r === "purged") await requestTeardownAfterPurge(machineDeps(deps), l.id, `ks-server:${l.company_code}`);
      return res.json({ ok: true, result: r });
    }),
  );

  // KS_OPS_SETUP_BUSINESS_DETAILS_v1 - the owner's set-up form for what the short sign-up skipped (business address,
  // business number, kind of business, job title). Read, then save; saving registers the address for the phone lines.
  router.post(
    "/:id/business-details",
    auth,
    h(async (req, res) => res.json({ ok: true, details: await readBusinessDetails(deps, req.licensee!) })),
  );
  router.post(
    "/:id/business-details/save",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(businessDetailsSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ ok: false, error: "invalid_details", errors: parsed.errors });
      const r = await saveBusinessDetails(deps, req.licensee!, parsed.data);
      if (!r.ok) return res.status(400).json({ ok: false, error: "invalid_details", errors: r.errors });
      return res.json({ ok: true, message: r.phone_message, details: await readBusinessDetails(deps, r.licensee) });
    }),
  );

  // KS_META_LEAD_ADS_v1 - the Facebook Pages this brokerage connected; their lead webhooks are passed on to it.
  router.post(
    "/:id/meta-pages",
    auth,
    h(async (req, res) => {
      const stored = await registerPages(deps.db, req.licensee!.id, (req.body ?? {}).page_ids);
      return res.json({ ok: true, stored });
    }),
  );

  router.post(
    "/:id/requests",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(requestSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
      const v = parsed.data;
      const requestedPlan = v.requested_plan ?? v.plan ?? null;
      const kind = v.kind === "plan" || v.kind === "plan_and_storage" ? "upgrade"
        : v.kind ?? (requestedPlan ? "upgrade" : v.extra_storage_blocks ? "storage" : "other");
      const r = await deps.db.query(
        `INSERT INTO requests (licensee_id, kind, current_plan, requested_plan, requested_extra_storage_blocks,
                               requested_by, message, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          req.licensee!.id,
          kind,
          v.current_plan ?? req.licensee!.plan,
          requestedPlan,
          v.extra_storage_blocks ?? null,
          v.requested_by ?? null,
          v.message ?? (kind === "addon" ? `Asked for the ${v.addon === "marketing" ? "Marketing" : String(v.addon ?? "")} add-on.` : null),
          JSON.stringify(req.body ?? {}),
        ],
      );
      return res.status(201).json({ ok: true, request_id: r.rows[0].id });
    }),
  );

  router.post(
    "/:id/tickets",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(ticketSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_ticket", errors: parsed.errors });
      const v = parsed.data;
      const l = req.licensee!;
      const t = await deps.db.query(
        `INSERT INTO tickets (licensee_id, subject, priority, source, requester_name, requester_email)
         VALUES ($1, $2, $3, 'licensee', $4, $5) RETURNING id`,
        [l.id, v.subject, v.priority ?? "normal", v.requester_name ?? null, v.requester_email ?? null],
      );
      const ticketId = t.rows[0].id as string;
      const text = (v.body ?? v.message)!;
      const m = await deps.db.query(
        `INSERT INTO ticket_messages (ticket_id, author_type, author_name, author_email, body)
         VALUES ($1, 'licensee', $2, $3, $4) RETURNING id, created_at`,
        [ticketId, v.requester_name ?? null, v.requester_email ?? null, text],
      );
      if (m.rows[0]) {
        await forwardTicketMessage(
          deps,
          l,
          { id: ticketId, subject: v.subject, priority: v.priority ?? "normal", requester_name: v.requester_name, requester_email: v.requester_email },
          { id: m.rows[0].id, body: text, created_at: m.rows[0].created_at },
          { isFollowUp: false, requesterPhone: v.requester_phone },
        );
      }
      await sendQuietly(
        deps.mailer,
        {
          to: [supportEmail()],
          subject: `Support ticket from ${l.company_name}: ${v.subject}`,
          ...bodies([
            `${v.requester_name ?? "An admin"}${v.requester_email ? ` (${v.requester_email})` : ""} at ${l.company_name} opened a support ticket.`,
            `Priority: ${v.priority ?? "normal"}`,
            text,
          ]),
        },
        "ticket notice",
      );
      return res.status(201).json({ ok: true, ticket_id: ticketId });
    }),
  );

  // KS_OPS_v16_SUPPORT - a follow-up on one of the licensee's own tickets. A resolved or waiting ticket is reopened
  // (a closed one stays closed but still gets the message); staff are emailed and BF-Server's support queue gets it.
  router.post(
    "/:id/tickets/:ticketId/messages",
    auth,
    h(async (req, res) => {
      const l = req.licensee!;
      if (!UUID_RE.test(req.params.ticketId)) return res.status(404).json({ error: "not_found" });
      const parsed = parseBody(followUpSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_message", errors: parsed.errors });
      const v = parsed.data;
      const t = await deps.db.query("SELECT * FROM tickets WHERE id = $1 AND licensee_id = $2", [req.params.ticketId, l.id]);
      const ticket = t.rows[0];
      if (!ticket) return res.status(404).json({ error: "not_found" });
      const text = (v.body ?? v.message)!;
      const name = v.requester_name ?? ticket.requester_name ?? null;
      const email = v.requester_email ?? ticket.requester_email ?? null;
      const m = await deps.db.query(
        `INSERT INTO ticket_messages (ticket_id, author_type, author_name, author_email, body)
         VALUES ($1, 'licensee', $2, $3, $4) RETURNING id, created_at`,
        [ticket.id, name, email, text],
      );
      await deps.db.query(
        `UPDATE tickets SET status = CASE WHEN status IN ('waiting','resolved') THEN 'open' ELSE status END, updated_at = now()
          WHERE id = $1`,
        [ticket.id],
      );
      await sendQuietly(
        deps.mailer,
        {
          to: [supportEmail()],
          subject: `Re: Support ticket from ${l.company_name}: ${ticket.subject}`,
          ...bodies([`${name ?? "An admin"}${email ? ` (${email})` : ""} at ${l.company_name} replied on their support ticket.`, text]),
        },
        "ticket follow-up notice",
      );
      if (m.rows[0]) {
        await forwardTicketMessage(
          deps,
          l,
          { id: ticket.id, subject: ticket.subject, priority: ticket.priority, requester_name: name, requester_email: email },
          { id: m.rows[0].id, body: text, created_at: m.rows[0].created_at },
          { isFollowUp: true, requesterPhone: v.requester_phone },
        );
      }
      return res.status(201).json({ ok: true, ticket_id: ticket.id, message_id: m.rows[0]?.id ?? null });
    }),
  );

  // ---- shared fraud watchlist (KS-server v9). Report and check need the licensee to have opted in.
  // KS_OPS_WATCHLIST_HOUSE_MEMBER_v1 - the network key a licensee server hashes with, so nobody copies it by hand.
  router.get(
    "/:id/watchlist/config",
    auth,
    h(async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, pepper: await networkPepper(deps.db) });
    }),
  );

  router.post(
    "/:id/watchlist/opt-in",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(optInSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
      const r = await setOptIn(deps.db, req.licensee!.id, parsed.data.opt_in, deps.now());
      return res.json({ ok: true, opt_in: parsed.data.opt_in, removed: r.removed });
    }),
  );

  router.post(
    "/:id/watchlist/report",
    auth,
    h(async (req, res) => {
      if (!req.licensee!.watchlist_opt_in) return res.status(403).json({ error: "watchlist_not_opted_in" });
      const parsed = parseBody(reportSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
      const stored = await replaceReport(deps.db, req.licensee!.id, parsed.data.application_ref, parsed.data.entries);
      return res.status(200).json({ ok: true, stored });
    }),
  );

  router.post(
    "/:id/watchlist/withdraw",
    auth,
    h(async (req, res) => {
      const parsed = parseBody(withdrawSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
      return res.json({ ok: true, removed: await withdraw(deps.db, req.licensee!.id, parsed.data.application_ref) });
    }),
  );

  router.post(
    "/:id/watchlist/check",
    auth,
    h(async (req, res) => {
      if (!req.licensee!.watchlist_opt_in) return res.status(403).json({ error: "watchlist_not_opted_in" });
      const parsed = parseBody(checkSchema, req.body);
      if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, matches: await checkEntries(deps.db, req.licensee!.id, parsed.data.entries) });
    }),
  );

  return router;
}
