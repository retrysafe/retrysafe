-- Signed badge uploads. Only an upload signed by a GitHub Actions run in the server's own
-- repository sets the server's public badge. Every other upload is stored and shown, marked
-- unverified. Nothing here holds a token: only the repository name, workflow ref and run id
-- that the verified token named.
--
-- reports.repository          the repository the report says it is about (optional field)
-- reports.verified            1 when a verified token for that repository signed the upload
--                             and the server's repository binding allowed it
-- reports.verification_reason a plain sentence for why an upload is unverified, else NULL
-- reports.workflow_ref        from the verified token, else NULL
-- reports.run_id              from the verified token, else NULL
-- servers.repository          the repository this server slug is bound to (lower case); set by
--                             the first verified upload and never changed by a later one
-- servers.latest_verified_report_id  the report the badge and page show; NULL until a verified upload

ALTER TABLE reports ADD COLUMN repository TEXT;
ALTER TABLE reports ADD COLUMN verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1));
ALTER TABLE reports ADD COLUMN verification_reason TEXT;
ALTER TABLE reports ADD COLUMN workflow_ref TEXT;
ALTER TABLE reports ADD COLUMN run_id TEXT;

ALTER TABLE servers ADD COLUMN repository TEXT;
ALTER TABLE servers ADD COLUMN latest_verified_report_id TEXT;
