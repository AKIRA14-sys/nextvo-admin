import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * A real Postgres to run the migrations against.
 *
 * Why this exists: a migration that has only been read has not been tested. Every
 * production failure I have been asked to fix in this project (a missing INSERT grant, an
 * RLS policy checking the wrong column, a function that returns a table the client cannot
 * read) was a migration that was fine on paper.
 *
 * PGlite is Postgres compiled to WebAssembly. It is the real engine: same planner, same
 * RLS, same trigger semantics. What it is NOT is a Supabase project, so anything that
 * depends on the Supabase platform rather than on Postgres is stubbed below and named
 * explicitly.
 */

const SUPABASE_ROLES = ["anon", "authenticated", "service_role"];

/**
 * The minimum of Supabase's environment that the migrations depend on.
 *
 * `auth.uid()` reads a GUC, exactly as Supabase does, so the tests can simulate "signed in
 * as this admin" the same way the platform does. `auth.users` is the table foreign keys
 * point at.
 */
export const SUPABASE_SHIM = `
create schema if not exists auth;
create schema if not exists storage;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  created_at timestamptz not null default now()
);

/* Supabase reads the JWT subject from a request-scoped GUC. Same mechanism here. */
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

/* Supabase exposes the request JWT as jsonb; policies in this repo read claims from it. */
create or replace function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    jsonb_build_object(
      'sub', nullif(current_setting('request.jwt.claim.sub', true), ''),
      'role', coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
    )
  );
$$;

create or replace function auth.role()
returns text
language sql
stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon');
$$;

${SUPABASE_ROLES.map((role) => `do $$ begin create role ${role} nologin; exception when duplicate_object then null; end $$;`).join("\n")}

/* Supabase's service_role is not magic: it has BYPASSRLS and a blanket grant on the public
   schema. Both are set here, because a test that could not act as service_role would be
   unable to exercise any server-side path — and the server-side paths are the ones that
   were silently dropping events. Setting only BYPASSRLS is not enough: bypassing row
   security does not grant table privileges, which is the distinction that made the first
   version of this fixture fail with "permission denied for table products". */
alter role service_role bypassrls;

/* Supabase grants authenticated read access to auth.users so that foreign keys and
   auth.uid() lookups work. Without this, any insert whose FK points at auth.users fails
   with "permission denied for schema auth" — in the real project too, which is why this
   grant exists there. It exposes id/email only, never app_metadata. */
grant usage on schema auth to authenticated, anon, service_role;
grant select (id) on auth.users to authenticated, anon;
`;

/** A migration file is applied in one transaction, the way Supabase does it. */
async function applyFile(db: PGlite, path: string) {
  const sql = readFileSync(path, "utf8");
  await db.exec(sql);
}

export type Harness = {
  db: PGlite;
  /**
   * Runs a query as a given role, with an optional signed-in user.
   *
   * `appMetadata` becomes the JWT's app_metadata claim, which is where nextvo_is_admin()
   * reads admin rights from. Passing it explicitly means a test cannot accidentally be
   * admin by seeding a table row.
   */
  as: <T = Record<string, unknown>>(
    role: "anon" | "authenticated" | "service_role",
    userId: string | null,
    sql: string,
    params?: unknown[],
    appMetadata?: Record<string, unknown>,
  ) => Promise<T[]>;
  /** Runs a statement as the database owner (bypasses RLS). */
  raw: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
  close: () => Promise<void>;
};

/** The JWT app_metadata that makes someone an admin, matching nextvo_is_admin(). */
export const ADMIN_CLAIMS = { is_admin: "true" } as const;

export async function createHarness(): Promise<Harness> {
  const db = new PGlite();

  await db.exec(SUPABASE_SHIM);

  // The commerce tables live in the storefront repository, so a fixture provides only the
  // columns the admin SQL reads. Named as a stub because that is exactly what it is.
  await applyFile(db, join(process.cwd(), "tests", "sql", "storefront-stub.sql"));

  // admin-setup.sql defines nextvo_is_admin() and the base tables the rest depend on.
  // It is written for a real Supabase project, so it is applied as-is: if it does not
  // run here, that is itself worth knowing.
  await applyFile(db, join(process.cwd(), "supabase", "admin-setup.sql"));

  // Then every migration, in filename order — the same order Supabase applies them.
  const dir = join(process.cwd(), "supabase", "migrations");
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    await applyFile(db, join(dir, file));
  }

  /* service_role's blanket grant has to come after the migrations, because a grant on
     "all tables in schema public" only covers tables that exist at that moment. Supabase
     grants this once to a schema that is already built; here the schema is built by the
     loop above, so the order is reversed. */
  await db.exec(`grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;`);

  async function runAs<T>(
    role: string,
    userId: string | null,
    sql: string,
    params: unknown[] = [],
    appMetadata?: Record<string, unknown>,
  ) {
    /* SET ROLE is transaction-scoped and PGlite serialises queries, so role and GUC are
       set and cleared around each statement rather than mutating connection state for
       longer than one query. */
    await db.exec(`set role ${role};`);
    if (userId) await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
    else await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    /* nextvo_is_admin() reads app_metadata out of the JWT, exactly as Supabase does, so
       the claims have to be set rather than a table row. */
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [
      JSON.stringify({ sub: userId ?? "", role, app_metadata: appMetadata ?? {} }),
    ]);
    /* Supabase PostgREST also sets the singular claim GUCs, and auth.role() in this
       project's shim reads request.jwt.claim.role. Setting it here is what makes a
       service_role call look like a service_role call to the SQL as well as to the JWT. */
    await db.query(`select set_config('request.jwt.claim.role', $1, false)`, [role]);
    try {
      const result = await db.query<T>(sql, params);
      return result.rows;
    } finally {
      await db.exec(`reset role;`);
      await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
      await db.query(`select set_config('request.jwt.claims', '', false)`);
      await db.query(`select set_config('request.jwt.claim.role', '', false)`);
    }
  }

  return {
    db,
    as: runAs,
    raw: async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows,
    close: () => db.close(),
  };
}
