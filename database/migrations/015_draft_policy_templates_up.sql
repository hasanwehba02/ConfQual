BEGIN;

ALTER TABLE public.draft_track_policy ADD COLUMN template JSONB;

UPDATE public.draft_track_policy SET template = CASE track
    WHEN 'research' THEN '{"admission":"open","form":"blind_pdf","anonymous":true}'::jsonb
    WHEN 'demos' THEN '{"admission":"invited","form":"short_abstract","anonymous":false}'::jsonb
END;

ALTER TABLE public.draft_track_policy
    ALTER COLUMN template SET NOT NULL,
    ADD CONSTRAINT ck_draft_track_template CHECK ((
        template = jsonb_build_object('admission', template->'admission',
            'form', template->'form', 'anonymous', template->'anonymous') AND
        template->>'admission' IN ('open', 'invited') AND
        template->>'form' IN ('blind_pdf', 'short_abstract') AND
        jsonb_typeof(template->'anonymous') = 'boolean' AND
        (template->>'form' <> 'blind_pdf' OR template->'anonymous' = 'true'::jsonb)
    ) IS TRUE);

COMMIT;
