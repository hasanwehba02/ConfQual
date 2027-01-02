BEGIN;

-- What a chair enters when creating a conference. Only name and year are needed by older drafts.
ALTER TABLE public.conference_draft
    ADD COLUMN short_name TEXT CHECK (char_length(short_name) BETWEEN 1 AND 40),
    ADD COLUMN contact_email TEXT CHECK (contact_email = lower(contact_email) AND char_length(contact_email) BETWEEN 3 AND 254),
    ADD COLUMN website TEXT CHECK (char_length(website) <= 300 AND website ~ '^https?://'),
    ADD COLUMN place TEXT CHECK (char_length(place) BETWEEN 1 AND 120),
    ADD COLUMN starts_on DATE,
    ADD COLUMN ends_on DATE,
    -- Whether the second track, Invited Demos, is used. Conferences from before had no choice.
    ADD COLUMN demos BOOLEAN NOT NULL DEFAULT true,
    ADD CHECK (ends_on >= starts_on);

-- "pdf" is a paper whose reviewers see the authors. A blind PDF stays blind.
ALTER TABLE public.draft_track_policy
    DROP CONSTRAINT ck_draft_track_template,
    ADD CONSTRAINT ck_draft_track_template CHECK ((
        template = jsonb_build_object('admission', template->'admission',
            'form', template->'form', 'anonymous', template->'anonymous') AND
        template->>'admission' IN ('open', 'invited') AND
        template->>'form' IN ('blind_pdf', 'pdf', 'short_abstract') AND
        jsonb_typeof(template->'anonymous') = 'boolean' AND
        (template->>'form' <> 'blind_pdf' OR template->'anonymous' = 'true'::jsonb) AND
        (template->>'form' <> 'pdf' OR template->'anonymous' = 'false'::jsonb)
    ) IS TRUE);

COMMIT;
