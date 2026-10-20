-- 0030: what a person asked the assistant to remember.
--
-- A person says "remember I prefer short emails" in chat, or types it on
-- Settings → Assistant, and the words are kept exactly as they wrote them —
-- for THEIR chats and nobody else's. The worker reads them at the start of
-- each of that person's later turns, after the playbook, as a description:
-- never a rule, never evidence about any company or person, never consent
-- and never an opt-out. What is for the whole team is the playbook's.
--
-- Rows are inserted and deleted, never updated: an edit is a delete and a
-- new memory. `updated_at` is here only because every business table carries
-- it (migrations.test.ts); nothing writes it, so no trigger maintains it.
--
-- The content rules — no email address, phone number or link, no request not
-- to contact somebody, no invisible formatting character — are core's
-- `memoryTextProblem`, run by the one writer, `memorySave`. They are not
-- CHECKs: a second regex here would drift from core's readers, and text core
-- accepts would then fail here with a 500 instead of a sentence. Core refuses
-- a strict superset of every CHECK below — JavaScript's trim removes more
-- than btrim, \p{Cc} covers [[:cntrl:]], and both count code points.
CREATE TABLE assistant_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  -- Whose chats read it; nobody else's. The author is always this person.
  user_id uuid NOT NULL,
  text text NOT NULL,
  -- 'chat': their own words, quoted by `remember`; 'settings': typed on the page.
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  CONSTRAINT assistant_memories_person_in_org
    FOREIGN KEY (user_id, org_id) REFERENCES users (id, org_id) ON DELETE CASCADE,
  CONSTRAINT assistant_memories_text_is_bounded
    CHECK (text = btrim(text) AND length(text) BETWEEN 6 AND 240),
  CONSTRAINT assistant_memories_text_is_one_line CHECK (text !~ '[[:cntrl:]]'),
  CONSTRAINT assistant_memories_source_is_known CHECK (source IN ('chat', 'settings'))
);
-- One wording per person, whatever its case. Also the per-person read's index.
CREATE UNIQUE INDEX assistant_memories_one_wording
  ON assistant_memories (org_id, user_id, lower(text));
