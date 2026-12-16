-- Reverting 0030 deletes every memory anybody saved for the assistant; the
-- playbook, the morning brief and the audit rows about each memory stay.
DROP TABLE assistant_memories;
