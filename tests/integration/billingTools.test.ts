// KS_OPS_BILLING_TOOLS_v1 - dunning link, pause / resume billing and the MRR report, on a real database.
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { Deps } from "../../src/deps.js";
import { sendPastDueReminders } from "../../src/workers.js";
import { resumeDueBilling, snapshotMrr } from "../../src/billing/tools.js";
import { fakeMailer, fakeStripe, staffToken } from "../helpers.js";
import { freshPool } from "./db.js";

let pool: pg.Pool;
let deps: Deps;
const mail = fakeMailer();
const stripe = fakeStripe({
  invoices: {
    create: async () => ({ id: "in_1" }),
    list: async (p: Record<string, unknown>) => ({ data: p.customer === "cus_paying" ? [{ id: "in_open", created: 1, hosted_invoice_url: "https://invoice.stripe.test/in_open" }] : [] }),
  },
});
const app = () => createApp(deps);
const staff = () => ({ Authorization: `Bearer ${staffToken()}` });

async function make(code: string, status: string, sub: string | null): Promise<string> {
  const r = await pool.query(
    `INSERT INTO licensees (company_name, legal_name, company_code, contact_name, contact_email, contact_phone, country, plan,
                            billing_interval, support_level, seats, status, source, stripe_customer_id, stripe_subscription_id, past_due_since)
     VALUES ($1, $1 || ' Inc.', $2, 'Pat Owner', $2 || '@x.example', '403-555-0123', 'CA', 'growth', 'monthly', 'email', 5, $3, 'staff',
             $4, $5, CASE WHEN $3 = 'past_due' THEN now() - interval '4 days' END)
     RETURNING id`,
    [`Co ${code}`, code, status, sub ? "cus_paying" : null, sub],
  );
  return r.rows[0].id;
}

beforeAll(async () => {
  pool = await freshPool();
  await pool.query("TRUNCATE mrr_snapshots");
  deps = { db: pool, fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch, mailer: mail.mailer, stripe: () => stripe, now: () => new Date() };
});
afterAll(async () => { await pool?.end(); });

describe("billing tools", () => {
  it("past-due reminders carry the link to pay the open invoice", async () => {
    await make("late1", "past_due", "sub_late");
    expect(await sendPastDueReminders(deps)).toBe(1);
    const last = mail.sent.at(-1)!;
    expect(last.text).toContain("https://invoice.stripe.test/in_open");
    expect(last.text).toContain("open for 4 days");
  });

  it("pauses and resumes billing in Stripe, and paused billing is not MRR", async () => {
    const id = await make("pay1", "active", "sub_pay1");
    let mrr = await request(app()).get("/api/ops/reports/mrr").set(staff());
    const before = mrr.body.mrr;
    expect(before).toBeGreaterThan(0);
    const p = await request(app()).post(`/api/ops/licensees/${id}/billing/pause`).set(staff()).send({ reason: "Seasonal", resume_on: "2099-01-01" });
    expect(p.status).toBe(200);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_pay1", { pause_collection: { behavior: "void" } }, expect.anything());
    mrr = await request(app()).get("/api/ops/reports/mrr").set(staff());
    expect(mrr.body.mrr).toBeLessThan(before);
    expect(mrr.body.paused.map((x: any) => x.id)).toContain(id);
    const r = await request(app()).post(`/api/ops/licensees/${id}/billing/resume`).set(staff());
    expect(r.status).toBe(200);
    expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_pay1", { pause_collection: "" }, expect.anything());
    mrr = await request(app()).get("/api/ops/reports/mrr").set(staff());
    expect(mrr.body.mrr).toBe(before);
  });

  it("resumes on the chosen date and keeps a daily MRR snapshot", async () => {
    const id = await make("pay2", "active", "sub_pay2");
    await pool.query(`UPDATE licensees SET billing_paused_at = now(), billing_resume_on = current_date WHERE id = $1`, [id]);
    expect(await resumeDueBilling(deps)).toBe(1);
    await snapshotMrr(deps);
    const mrr = await request(app()).get("/api/ops/reports/mrr").set(staff());
    expect(mrr.body.trend).toHaveLength(1);
    expect(mrr.body.trend[0].mrr).toBe(mrr.body.mrr);
    expect(mrr.body.by_plan[0].plan).toBe("growth");
  });

  it("gives staff the pay link and sends the reminder on request", async () => {
    const id = await make("late2", "past_due", "sub_late2");
    const link = await request(app()).get(`/api/ops/licensees/${id}/billing/pay-link`).set(staff());
    expect(link.body.link).toBe("https://invoice.stripe.test/in_open");
    const n = mail.sent.length;
    const r = await request(app()).post(`/api/ops/licensees/${id}/billing/remind`).set(staff());
    expect(r.body).toMatchObject({ ok: true, link: "https://invoice.stripe.test/in_open" });
    expect(mail.sent.length).toBe(n + 1);
  });
});
