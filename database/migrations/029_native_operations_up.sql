BEGIN;

ALTER TABLE public.native_submission ADD CONSTRAINT uq_native_submission_draft UNIQUE (id, draft_id);

-- Clash rules live in the program routes, which hold a lock on the conference row for
-- every change. Times are stored in UTC and entered in the conference time zone.
CREATE TABLE public.native_program_room (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    UNIQUE (id, draft_id)
);
CREATE UNIQUE INDEX uq_native_program_room_name ON public.native_program_room (draft_id, lower(name));

CREATE TABLE public.native_program_session (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    room_id UUID NOT NULL,
    title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    chair_name TEXT NOT NULL DEFAULT '' CHECK (char_length(chair_name) <= 160),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    CHECK (ends_at > starts_at),
    UNIQUE (id, draft_id),
    FOREIGN KEY (room_id, draft_id) REFERENCES public.native_program_room(id, draft_id)
);
CREATE INDEX idx_native_program_session ON public.native_program_session (draft_id, starts_at);

-- The submitting author's name is entered here because submissions only record their email.
CREATE TABLE public.native_program_slot (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL,
    session_id UUID NOT NULL,
    submission_id UUID NOT NULL UNIQUE,
    author_name TEXT NOT NULL CHECK (char_length(author_name) BETWEEN 1 AND 160),
    presenter_name TEXT NOT NULL CHECK (char_length(presenter_name) BETWEEN 1 AND 160),
    presenter_email TEXT NOT NULL CHECK (char_length(presenter_email) BETWEEN 1 AND 254),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    CHECK (ends_at > starts_at),
    FOREIGN KEY (session_id, draft_id) REFERENCES public.native_program_session(id, draft_id) ON DELETE CASCADE,
    FOREIGN KEY (submission_id, draft_id) REFERENCES public.native_submission(id, draft_id) ON DELETE CASCADE
);
CREATE INDEX idx_native_program_slot ON public.native_program_slot (draft_id, starts_at);

-- Each publication is a snapshot. Papers that lose their acceptance are filtered on read.
CREATE TABLE public.native_program_publication (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    digest TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    content JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    published_by UUID NOT NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, version)
);

-- Final versions of accepted papers. Every upload is a new version.
CREATE TABLE public.native_camera_ready (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 10485760),
    uploaded_by UUID NOT NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (submission_id, version)
);

-- No row means registration was never opened. Payments are not supported.
CREATE TABLE public.native_registration_setting (
    draft_id UUID PRIMARY KEY REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 100000),
    is_open BOOLEAN NOT NULL,
    updated_by UUID NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.native_registration (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.native_registration_setting(draft_id) ON DELETE CASCADE,
    account_id UUID NOT NULL,
    email TEXT NOT NULL CHECK (char_length(email) BETWEEN 1 AND 254),
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
    registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    cancelled_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_native_registration_active
    ON public.native_registration (draft_id, account_id) WHERE cancelled_at IS NULL;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_program_room', 'native_program_session', 'native_program_slot', 'native_program_publication',
        'native_camera_ready', 'native_registration_setting', 'native_registration'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, confqual_app', table_name);
        FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
                EXECUTE format('REVOKE ALL ON public.%I FROM %I', table_name, api_role);
            END IF;
        END LOOP;
    END LOOP;
END
$$;

COMMIT;
