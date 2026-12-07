-- =============================================================================
-- 035 -- Password reset (admin-driven) + forced password change + session invalidation.
--
-- Email delivery is NOT configured (no mail provider, no email on employees), so the reset path is admin-driven:
-- a SYSTEM_ADMIN sets a one-time temporary password, the account must change it at the next login, and every
-- existing session of that user ends at once. Additive only (011 is not edited).
--   employee_credentials.must_change_password  -- true after an admin reset; only change-password / me / logout work
--   employee_credentials.session_version       -- bumped on reset / change; access tokens carry it (claim sv), so an
--                                                 older access token is rejected by the API guard immediately
--   employee_credentials.password_reset_at / password_reset_by_id -- last admin reset (who / when)
--   auth_refresh_tokens.revoked_reason + 'PASSWORD_RESET' / 'PASSWORD_CHANGED' (every refresh token is revoked)
--   auth_events.event_type + PASSWORD_RESET_REQUESTED / PASSWORD_RESET_BY_ADMIN / PASSWORD_CHANGED / PASSWORD_CHANGE_FAILED
-- The temporary password and any new password are never stored or logged (bcrypt hash only).
-- =============================================================================

ALTER TABLE employee_credentials
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN session_version integer NOT NULL DEFAULT 1 CHECK (session_version >= 1),
  ADD COLUMN password_reset_at timestamptz,
  ADD COLUMN password_reset_by_id uuid REFERENCES employees(id);

ALTER TABLE auth_refresh_tokens DROP CONSTRAINT auth_refresh_tokens_revoked_reason_check;
ALTER TABLE auth_refresh_tokens ADD CONSTRAINT auth_refresh_tokens_revoked_reason_check
  CHECK (revoked_reason IN ('ROTATED', 'LOGOUT', 'REUSE_DETECTED', 'PASSWORD_RESET', 'PASSWORD_CHANGED'));

ALTER TABLE auth_events DROP CONSTRAINT auth_events_event_type_check;
ALTER TABLE auth_events ADD CONSTRAINT auth_events_event_type_check
  CHECK (event_type IN ('LOGIN_SUCCESS', 'LOGIN_FAILED', 'REFRESH', 'REFRESH_REJECTED', 'REFRESH_REUSE_DETECTED', 'LOGOUT',
                        'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_BY_ADMIN', 'PASSWORD_CHANGED', 'PASSWORD_CHANGE_FAILED'));
