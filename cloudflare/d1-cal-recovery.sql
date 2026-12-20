-- Additive only. Leave existing journal, users, booking and historical OAuth fields untouched.
CREATE TABLE IF NOT EXISTS nl_cal_states (state TEXT PRIMARY KEY, user_id TEXT NOT NULL, origin TEXT NOT NULL, expires_at INTEGER NOT NULL, nonce_hash TEXT, code_challenge TEXT, code_verifier TEXT);
CREATE INDEX IF NOT EXISTS nl_cal_states_exp ON nl_cal_states(expires_at);
CREATE TABLE IF NOT EXISTS nl_cal_connections (user_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL COLLATE NOCASE UNIQUE, vault TEXT NOT NULL, webhook_secret TEXT NOT NULL, webhook_id TEXT NOT NULL, connected_at TEXT NOT NULL, expires_at INTEGER, scope TEXT, refresh_lock INTEGER NOT NULL DEFAULT 0);
-- Browser-bound OAuth state + PKCE (additive; pre-existing tables get these columns
-- via the module's lazy ALTER in ensureStateSchema, so no unconditional ALTER here).
