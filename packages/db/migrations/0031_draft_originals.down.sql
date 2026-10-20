-- Reverting 0031 deletes every record of what the assistant changed in an
-- opener. The drafts keep their words, as before 0031, and /approvals stops
-- marking them.
DROP TABLE draft_originals;
