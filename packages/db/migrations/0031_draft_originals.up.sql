-- 0031: the template an enrolment opener was written from, beside the words the
-- assistant put in its place.
--
-- Enrolment's opener is the deterministic template (draftOpener) unless the
-- worker's model reworded its body (refineDraft, through enrol_contacts — and
-- never when the drafts would be stored queued, so model words reach only a
-- draft a person reads). Until now only the result was stored, so /approvals
-- could not show what the model changed. One row per reworded message, written
-- in the same transaction as the draft, so a draft never holds a model's words
-- without its template.
--
-- Display-only: the send path reads touches.body and never this. A table and
-- not a column on touches, because a CHECK on touches runs on every later
-- UPDATE of a row (0019's `sent` trap), and a column would widen every read of
-- touches. 0026's reply_suggestions is the precedent. Rows are inserted and
-- never updated; `updated_at` is the house column and nothing writes it.
CREATE TABLE draft_originals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  -- The draft, in its own org (0024's touches_id_org_key), and gone with it.
  touch_id uuid NOT NULL,
  template_body text NOT NULL,
  -- The words as stored at insert; the card compares them with touches.body to
  -- say "edited since".
  polished_body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  CONSTRAINT draft_originals_touch_in_org
    FOREIGN KEY (touch_id, org_id) REFERENCES touches (id, org_id) ON DELETE CASCADE,
  CONSTRAINT draft_originals_one_per_message UNIQUE (touch_id),
  -- DRAFT_BODY_MAX, in code points as Postgres counts.
  CONSTRAINT draft_originals_bodies_are_bounded
    CHECK (length(template_body) BETWEEN 1 AND 4000 AND length(polished_body) BETWEEN 1 AND 4000),
  CONSTRAINT draft_originals_words_changed CHECK (template_body <> polished_body)
);
