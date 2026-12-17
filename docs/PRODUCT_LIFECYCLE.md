# Product Lifecycle — Mapping the Requested Flow onto What Exists

Requested: **Draft → Review → Approved → Published**, with AI never publishing.
Reality check (verified in code): the repo already has a working two-state product
lifecycle plus an import review gate. This doc maps the requested vocabulary onto it
instead of rebuilding parallel machinery — per the upgrade rule _"no duplicate tables,
routes or systems where an existing one can be improved"_.

## What exists today (verified)

| Mechanism               | Where                                                                                                   | Behaviour                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product status          | `products` row status + `active` flag; products page filter (`Published` / `Draft` / `Unpublished` / …) | Owner toggles publish state from the products list (`src/app/(admin)/products/page.tsx`); status also surfaces from the details RPC used by the list.                                                                 |
| Import capture → review | `src/app/(admin)/import/page.tsx` + `/api/import`                                                       | Fetches **public** metadata only (descriptive UA, no bypasses), shows a **review screen**, then hands off to the unified editor. Nothing enters the catalogue unreviewed.                                             |
| Editor gate             | Unified product editor `src/app/(admin)/products/[id]/page.tsx`                                         | Price (NGN), stock and variants are entered/confirmed by the owner; publishing is an explicit owner action on the page.                                                                                               |
| AI draft                | `/api/products/ai-draft` + editor "AI draft"                                                            | AI **fills fields only**. There is no code path from any AI call to a published state — the publish control is a human click. Approval centre (`/approvals`) records owner decisions for assistant-initiated actions. |
| Publication capture     | orders/publication audit fix (merged earlier)                                                           | A publication event is recorded from the real DB event, not from optimistic UI.                                                                                                                                       |

## Requested → actual mapping

| Requested stage | Actual representation                                                                                                                           | Notes                                                                                                                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Draft           | Product row exists with status `draft` / `active = false`, not listed by storefront filters                                                     | AI drafts land here.                                                                                                                                                                       |
| Review          | Import review screen (pre-editor) + the editor itself                                                                                           | The review step is a **screen**, not a separate table — the data being reviewed is the same row that will be published, so there is no sync problem between "staging" and "real" products. |
| Approved        | Owner has confirmed price/stock/variants in the editor; approval recorded in `nextvo_zenitsu_approvals` when the action was assistant-initiated | For direct owner edits the edit itself is the approval — there is no bureaucratic double-confirm on the owner's own clicks.                                                                |
| Published       | Status `published` / `active = true`, visible to storefront filters                                                                             | Toggle is owner-only; see products page.                                                                                                                                                   |
| AI publishes    | **Impossible by construction**                                                                                                                  | No AI/tool code path writes the published state.                                                                                                                                           |

## Why no new tables

The requested four-stage flow adds a "Review" and "Approved" _state_; the existing flow
implements Review as the import screen and Approved as the owner's explicit edit +
approval records. Adding `lifecycle_state` columns would create **two sources of truth
for one question** ("may the storefront show this product?"), which is exactly the class
of duplicate this upgrade was told to avoid. If a future requirement needs a formal
review _queue_ (reviewer assignment, multi-step sign-off), the mapping above defines
where it would slot: a new state written at the hand-off between the import screen and
the editor — not a parallel catalogue.

## Invariants (do not break)

1. AI never publishes; publishing is an owner action.
2. The storefront renders only published products.
3. Import capture never bypasses the review screen.
4. Mandatory variant selection on the storefront is preserved.
5. Price is confirmed in NGN by the owner before publish.
