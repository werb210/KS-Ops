// KS_OPS_WATCHLIST_HOUSE_MEMBER_v1 - Boreal (not a licensee) on the shared watchlist, signing with the BF CRM key.
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { Deps } from "../../src/deps.js";
import { fakeMailer, staffToken } from "../helpers.js";
import { freshPool } from "./db.js";

let pool: pg.Pool;
let deps: Deps;
const app = () => createApp(deps);
const H = (c: string) => c.repeat(64);
const BF = { "X-KS-Ops-Key": "bf-crm-key-test" };

beforeAll(async () => {
  process.env.BF_CRM_KEY = "bf-crm-key-test";
  pool = await freshPool();
  deps = { db: pool, fetch: (async () => new Response("{}")) as unknown as typeof fetch, mailer: fakeMailer().mailer, stripe: () => null, now: () => new Date("2026-11-30T12:00:00Z") };
});
afterAll(async () => { delete process.env.BF_CRM_KEY; await pool.end(); });

describe("Boreal on the shared watchlist", () => {
  it("refuses a wrong key and hands out one stable network key", async () => {
    expect((await request(app()).get("/api/bf/watchlist/config").set("X-KS-Ops-Key", "nope")).status).toBe(401);
    const a = await request(app()).get("/api/bf/watchlist/config").set(BF);
    const b = await request(app()).get("/api/bf/watchlist/config").set(BF);
    expect(a.body.pepper).toMatch(/^[0-9a-f]{64}$/);
    expect(b.body.pepper).toBe(a.body.pepper);
  });

  it("Boreal's reports match an opted-in licensee's checks and the other way round, never its own", async () => {
    const lic = await request(app()).post("/api/ops/licensees").set({ Authorization: `Bearer ${staffToken()}` }).send({
      company_name: "Co bw", legal_name: "Co bw Inc.", company_code: "bw-one", contact_name: "A B", contact_email: "bw@x.example",
      contact_phone: "403-555-0123", plan: "pro", billing: "monthly", support_level: "email", seats: 2, country: "CA", status: "active",
    });
    const l = { id: lic.body.licensee.id, key: lic.body.ops_key };
    const lc = (path: string, body: object) => request(app()).post(`/api/licensees/${l.id}/watchlist/${path}`).set("X-KS-Ops-Key", l.key).send(body);
    await lc("opt-in", { opt_in: true });
    expect((await request(app()).get(`/api/licensees/${l.id}/watchlist/config`).set("X-KS-Ops-Key", l.key)).body.pepper).toMatch(/^[0-9a-f]{64}$/);

    expect((await request(app()).post("/api/bf/watchlist/report").set(BF).send({ application_ref: H("a"), entries: [{ kind: "phone", hash: H("1") }] })).body.stored).toBe(1);
    expect((await request(app()).post("/api/bf/watchlist/check").set(BF).send({ entries: [{ kind: "phone", hash: H("1") }] })).body.matches).toEqual([]);
    expect((await lc("check", { entries: [{ kind: "phone", hash: H("1") }] })).body.matches).toEqual([{ kind: "phone", hash: H("1"), brokerages: 1, reports: 1 }]);

    await lc("report", { application_ref: H("b"), entries: [{ kind: "email", hash: H("2") }] });
    expect((await request(app()).post("/api/bf/watchlist/check").set(BF).send({ entries: [{ kind: "email", hash: H("2") }] })).body.matches).toHaveLength(1);

    expect((await request(app()).post("/api/bf/watchlist/withdraw").set(BF).send({ application_ref: H("a") })).body.removed).toBe(1);
    expect((await lc("check", { entries: [{ kind: "phone", hash: H("1") }] })).body.matches).toEqual([]);
  });
});
