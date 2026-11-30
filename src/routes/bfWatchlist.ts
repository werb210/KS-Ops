// KS_OPS_WATCHLIST_HOUSE_MEMBER_v1 (Todd 2026-11-30) - Boreal Financial's BF-Server on the shared fraud watchlist. It
// signs with the key it already shares with KS-Ops for the Keystone CRM (BF_CRM_KEY here, KS_OPS_CRM_KEY there), so no
// new secret has to be set by hand. Boreal is always opted in; its entries are kept as member 'boreal'.
//   GET  /api/bf/watchlist/config    -> { pepper }   the network key BF-Server hashes with
//   POST /api/bf/watchlist/report    { application_ref, entries }
//   POST /api/bf/watchlist/withdraw  { application_ref }
//   POST /api/bf/watchlist/check     { entries } -> { matches }
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Deps } from "../deps.js";
import { bfCrmKey } from "../lib/bfCrm.js";
import { safeEqual } from "../lib/crypto.js";
import { h, parseBody } from "../lib/http.js";
import { checkFor, checkSchema, networkPepper, replaceReportFor, reportSchema, withdrawFor, withdrawSchema } from "../watchlist.js";

const BOREAL = { member: "boreal" } as const;

function requireBfKey(req: Request, res: Response, next: NextFunction) {
  const expected = bfCrmKey();
  if (!expected) return res.status(503).json({ error: "bf_link_not_configured" });
  if (!safeEqual(req.headers["x-ks-ops-key"], expected)) return res.status(401).json({ error: "invalid_ops_key" });
  return next();
}

export function bfWatchlistRouter(deps: Pick<Deps, "db">): Router {
  const router = Router();
  router.use(requireBfKey);
  router.get("/config", h(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json({ ok: true, pepper: await networkPepper(deps.db) });
  }));
  router.post("/report", h(async (req, res) => {
    const parsed = parseBody(reportSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
    return res.json({ ok: true, stored: await replaceReportFor(deps.db, BOREAL, parsed.data.application_ref, parsed.data.entries) });
  }));
  router.post("/withdraw", h(async (req, res) => {
    const parsed = parseBody(withdrawSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
    return res.json({ ok: true, removed: await withdrawFor(deps.db, BOREAL, parsed.data.application_ref) });
  }));
  router.post("/check", h(async (req, res) => {
    const parsed = parseBody(checkSchema, req.body);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_request", errors: parsed.errors });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ ok: true, matches: await checkFor(deps.db, BOREAL, parsed.data.entries) });
  }));
  router.post("/opt-in", (_req, res) => res.json({ ok: true, opt_in: true, removed: 0 })); // Boreal is always in
  return router;
}
