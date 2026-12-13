-- "Run by RetrySafe": results RetrySafe produced itself, uploaded with RetrySafe's own report key
-- (the RETRYSAFE_REPORT_KEY Worker secret, sent in the x-retrysafe-report-key header). The key is
-- the only thing that can set these two columns; nothing public can.
--
-- reports.run_by_retrysafe            1 only for an upload that carried the valid report key
-- servers.latest_retrysafe_report_id  the server's current Run by RetrySafe report. While it is set,
--                                     no other upload (anonymous or GitHub-signed) can change the
--                                     page's report, the display name or the source link. Only a
--                                     later upload with the key replaces it.

ALTER TABLE reports ADD COLUMN run_by_retrysafe INTEGER NOT NULL DEFAULT 0 CHECK (run_by_retrysafe IN (0, 1));
ALTER TABLE servers ADD COLUMN latest_retrysafe_report_id TEXT;
