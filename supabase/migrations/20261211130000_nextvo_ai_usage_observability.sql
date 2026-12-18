-- Part 7 (analytics from actual logged data): observability columns for the AI usage
-- log so requested-vs-actual model, fallback frequency and per-turn attempt grouping
-- can be reported from real rows instead of guessed. FILE ONLY — not applied to any
-- environment by this work; the owner applies migrations with explicit permission.
--
-- The usage sink degrades gracefully until this is applied: it retries the insert
-- with the base columns, so logging keeps working and the analytics API reports
-- fallback_available = false rather than inventing the metric.

alter table public.nextvo_ai_usage
  add column if not exists turn_id uuid,
  add column if not exists requested_provider text,
  add column if not exists requested_model text,
  add column if not exists attempt_index integer,
  add column if not exists fallback_used boolean;

create index if not exists nextvo_ai_usage_turn_idx
  on public.nextvo_ai_usage(turn_id)
  where turn_id is not null;
