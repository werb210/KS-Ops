-- KS_OPS_WATCHLIST_HOUSE_MEMBER_v1 (Todd 2026-11-30) - Boreal Financial joins the shared fraud watchlist as a house member
-- (it is not a Keystone licensee: no row in licensees, no billing). Its entries carry member = 'boreal' instead of a
-- licensee id. ops_settings holds the network watchlist key when KS_NETWORK_WATCHLIST_PEPPER is not set. Idempotent.
ALTER TABLE watchlist_entries ALTER COLUMN licensee_id DROP NOT NULL;
ALTER TABLE watchlist_entries ADD COLUMN IF NOT EXISTS member text;
CREATE UNIQUE INDEX IF NOT EXISTS watchlist_entries_member_uq ON watchlist_entries (member, application_ref, kind, hash) WHERE member IS NOT NULL;
CREATE TABLE IF NOT EXISTS ops_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
