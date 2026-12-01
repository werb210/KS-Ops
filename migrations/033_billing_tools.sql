-- KS_OPS_BILLING_TOOLS_v1 (Todd 2026-12-01, HubSpot parity) - billing tools for Keystone licensees:
--   * pause / resume billing: Stripe stops collecting (pause_collection) while the licensee keeps its service; the
--     pause and an optional automatic resume date are kept here.
--   * MRR report: one snapshot a day so the report can show the trend. Idempotent.
ALTER TABLE licensees ADD COLUMN IF NOT EXISTS billing_paused_at timestamptz;
ALTER TABLE licensees ADD COLUMN IF NOT EXISTS billing_pause_reason text;
ALTER TABLE licensees ADD COLUMN IF NOT EXISTS billing_resume_on date;

CREATE TABLE IF NOT EXISTS mrr_snapshots (
  day date PRIMARY KEY,
  mrr_cents bigint NOT NULL,
  paying integer NOT NULL,
  by_plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
