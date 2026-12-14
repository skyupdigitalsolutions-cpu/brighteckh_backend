-- 047 · Nav tab count badges (client feedback P4, 14 Dec 2026).
-- GET /notifications/nav-counts returns, per role, the pending work behind each nav tab and how much of it arrived after
-- the user last opened that tab. This table only remembers WHEN each employee last opened a tab; the pending counts are
-- computed live from the owning tables at read time (nothing is copied or cached here).
-- Additive only: one new table, no change to existing objects.

CREATE TABLE nav_tab_views (
  employee_id uuid NOT NULL REFERENCES employees(id),
  nav_key     varchar(80) NOT NULL CHECK (nav_key ~ '^/[a-z0-9/_-]*$'),
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, nav_key)
);

COMMENT ON TABLE nav_tab_views IS
  'When each employee last opened a nav tab (P4 badges). Upserted by POST /notifications/nav-seen; read by GET /notifications/nav-counts.';
