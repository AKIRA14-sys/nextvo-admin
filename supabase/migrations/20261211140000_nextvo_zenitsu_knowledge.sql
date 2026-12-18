-- Part 6 — Knowledge Base, Teach-Zenitsu examples, and system-instruction versions.
-- FILE ONLY: not applied to any environment by this work; the owner applies
-- migrations with explicit permission.
--
-- No vector/embedding extension exists anywhere in this schema (checked: no
-- `create extension` in any migration), so retrieval is structured SQL search over
-- APPROVED rows only — no new paid dependency is introduced by these tables.

-- ---------------------------------------------------------------------------
-- Knowledge Base entries (business info, policies, delivery, procedures, ...)
-- ---------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_knowledge (
  id uuid primary key default gen_random_uuid(),
  category text not null check (category in (
    'business_info', 'policies', 'delivery', 'supplier_procedures', 'product_management',
    'customer_service', 'returns', 'owner_preferences', 'ai_instructions', 'workflows'
  )),
  title text not null check (length(btrim(title)) between 1 and 200),
  content text not null check (length(btrim(content)) between 1 and 4000),
  status text not null default 'draft'
    check (status in ('draft', 'pending_approval', 'approved', 'archived')),
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_knowledge_status_idx
  on public.nextvo_zenitsu_knowledge(status, updated_at desc);

-- Change history: one row per edit, whatever the status was at the time.
create table if not exists public.nextvo_zenitsu_knowledge_revisions (
  id uuid primary key default gen_random_uuid(),
  knowledge_id uuid not null references public.nextvo_zenitsu_knowledge(id) on delete cascade,
  title text not null,
  content text not null,
  status text not null,
  edited_by uuid references auth.users(id) on delete set null,
  edited_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_knowledge_revisions_idx
  on public.nextvo_zenitsu_knowledge_revisions(knowledge_id, edited_at desc);

-- ---------------------------------------------------------------------------
-- "Teach Zenitsu" examples: question, preferred answer, why, approval status.
-- Used for retrieval into prompts, prompt improvement and regression testing —
-- never dumped wholesale into a system prompt.
-- ---------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_teach_examples (
  id uuid primary key default gen_random_uuid(),
  question text not null check (length(btrim(question)) between 1 and 1000),
  preferred_answer text not null check (length(btrim(preferred_answer)) between 1 and 4000),
  explanation text not null check (length(btrim(explanation)) between 1 and 2000),
  category text not null check (category in (
    'business_info', 'policies', 'delivery', 'supplier_procedures', 'product_management',
    'customer_service', 'returns', 'owner_preferences', 'ai_instructions', 'workflows'
  )),
  status text not null default 'draft'
    check (status in ('draft', 'pending_approval', 'approved', 'archived')),
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists nextvo_zenitsu_teach_status_idx
  on public.nextvo_zenitsu_teach_examples(status, updated_at desc);

-- ---------------------------------------------------------------------------
-- System instruction versions: draft / published history with rollback.
-- The live value stays in nextvo_store_settings ("zenitsu".instructions) — this
-- table is the version history beside it, not a second source of truth: publish
-- writes BOTH (settings row + a published version row) in one flow.
-- ---------------------------------------------------------------------------
create table if not exists public.nextvo_zenitsu_instruction_versions (
  id uuid primary key default gen_random_uuid(),
  content text not null check (length(btrim(content)) between 1 and 2000),
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  published_at timestamptz
);

create index if not exists nextvo_zenitsu_instruction_versions_idx
  on public.nextvo_zenitsu_instruction_versions(created_at desc);

-- ---------------------------------------------------------------------------
-- RLS: admin-only, following the notification-rules pattern. AI reads happen
-- server-side through the existing service-role client (never given to a
-- browser); RLS governs the authenticated admin surfaces.
-- ---------------------------------------------------------------------------
alter table public.nextvo_zenitsu_knowledge enable row level security;
alter table public.nextvo_zenitsu_knowledge_revisions enable row level security;
alter table public.nextvo_zenitsu_teach_examples enable row level security;
alter table public.nextvo_zenitsu_instruction_versions enable row level security;

drop policy if exists "nextvo admins read knowledge" on public.nextvo_zenitsu_knowledge;
create policy "nextvo admins read knowledge" on public.nextvo_zenitsu_knowledge
  for select to authenticated using (public.nextvo_is_admin());
drop policy if exists "nextvo admins write knowledge" on public.nextvo_zenitsu_knowledge;
create policy "nextvo admins write knowledge" on public.nextvo_zenitsu_knowledge
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins read knowledge revisions" on public.nextvo_zenitsu_knowledge_revisions;
create policy "nextvo admins read knowledge revisions" on public.nextvo_zenitsu_knowledge_revisions
  for select to authenticated using (public.nextvo_is_admin());
drop policy if exists "nextvo admins write knowledge revisions" on public.nextvo_zenitsu_knowledge_revisions;
create policy "nextvo admins write knowledge revisions" on public.nextvo_zenitsu_knowledge_revisions
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins read teach examples" on public.nextvo_zenitsu_teach_examples;
create policy "nextvo admins read teach examples" on public.nextvo_zenitsu_teach_examples
  for select to authenticated using (public.nextvo_is_admin());
drop policy if exists "nextvo admins write teach examples" on public.nextvo_zenitsu_teach_examples;
create policy "nextvo admins write teach examples" on public.nextvo_zenitsu_teach_examples
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

drop policy if exists "nextvo admins read instruction versions" on public.nextvo_zenitsu_instruction_versions;
create policy "nextvo admins read instruction versions" on public.nextvo_zenitsu_instruction_versions
  for select to authenticated using (public.nextvo_is_admin());
drop policy if exists "nextvo admins write instruction versions" on public.nextvo_zenitsu_instruction_versions;
create policy "nextvo admins write instruction versions" on public.nextvo_zenitsu_instruction_versions
  for all to authenticated
  using (public.nextvo_is_admin())
  with check (public.nextvo_is_admin());

revoke all on public.nextvo_zenitsu_knowledge from anon;
revoke all on public.nextvo_zenitsu_knowledge_revisions from anon;
revoke all on public.nextvo_zenitsu_teach_examples from anon;
revoke all on public.nextvo_zenitsu_instruction_versions from anon;
