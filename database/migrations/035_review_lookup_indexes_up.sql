BEGIN;

-- Chairs read the reviews of one paper, including those of ended assignments. The existing
-- index on this column covers only active assignments.
CREATE INDEX idx_native_review_assignment_submission ON public.native_review_assignment (submission_id);

COMMIT;
