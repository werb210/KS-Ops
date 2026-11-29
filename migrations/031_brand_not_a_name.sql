-- KS_OPS_BRAND_NOT_A_NAME_v1 (Todd 2026-11-29: "Those are not contact names") - a list put its "Market for" column
-- ("PGI", "PGI + Keystone") in the contact-name column. Those call-list people named no one; they come out (their firm
-- and its phone stay). Anyone with an email or a marketing record keeps the row. Idempotent.
DELETE FROM ks_broker_people
 WHERE name ~* '^\s*(0|pgi|keystone|ks|bf|bi|boreal( financial| risk management)?)(\s*[+&,/]\s*(pgi|keystone|ks|bf|bi|boreal))*\s*$'
   AND email IS NULL AND prospect_id IS NULL;
