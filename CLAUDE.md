# Research Proposal Portal — Project Context

## What this is
A web portal for the **Washington State Wine Commission — Research Advisory Committee**. Researchers register and submit research proposals; committee members review and score them; a program manager runs an annual funding cycle and recommends projects to the Commission. Full specification is in `docs/wswc-research-portal-scope (1).md` — read it when working on any feature; this file is only the quick standing brief.

## Roles (three sign in; a fourth is output-only)
- **Researcher** — self-registers, then must be approved by the Manager before doing anything. Account and history persist across years.
- **Committee Member** — invited by the Manager (no self-registration). Reviews and scores. Reviews are siloed: a member never sees another member's scores or comments.
- **Program Manager** — runs everything: approves researchers, builds each annual cycle, invites committee members, advances proposals, runs the allocation meeting, records funding, sets report deadlines.
- **Commission** — NOT a system user. Receives a generated report only.

## Stack
- Next.js (App Router, Turbopack) on Vercel
- Supabase: Postgres, Auth (cookie-based, already wired via the with-supabase starter), Storage
- SendGrid for email (Commission account, paid plan) — live in production; see System email below
- Node 24 LTS

## Locked decisions
- Two data layers: **persistent** (researcher accounts, profiles, CV, full proposal/report history across all years) and **per-cycle** (calendar, total budget, review question sets, document requirements — the Manager rebuilds these each year).
- Proposals are **uploaded documents**, not authored in-app. Each stage has Manager-defined document slots (name, required/optional, file type), configurable per cycle.
- Multi-year projects require a **fresh resubmission each year**, funded from that year's pool.
- Full/off-cycle proposals carry a **per-year budget breakdown as structured data** (feeds the allocation and projection tools), separate from any uploaded budget document.
- The allocation tool is **Manager-only**, shown on a screen in the deliberation meeting — no real-time multi-user sync needed.
- Reviews are **siloed** — no reviewer sees another's scores/comments.
- Off-cycle funding comes from a **separate source, outside the annual pool**.
- Proposal submission is **soft-locked**: the Manager can reopen a submission before the deadline.
- All committee members review and score every proposal in a stage (no per-member assignment). Total and average scores are computed across all members.
- **`cacheComponents` (partial prerendering) is intentionally disabled** in `next.config.ts`. Every route is auth-gated — each page reads the per-request session and `redirect()`s on it — so there is no cacheable static shell to prerender. Leaving it on broke `next build` ("Uncached data accessed outside `<Suspense>`") for no benefit; standard dynamic SSR is the right fit.

## Working rules
- Build one vertical slice at a time and verify it end to end before starting the next. Don't build breadth ahead of need.
- Enforce role boundaries with Postgres Row Level Security, not just UI checks.
- Keep auth standard; extend the starter rather than reworking it.
- Confirm email is currently OFF for seeding initial users; it must go ON before real researcher self-signup. Design registration flows to work with confirmation ON.
- **Migrations are applied manually** by pasting into the Supabase SQL editor, BEFORE deploying code that depends on them.
- When restating an RPC in a new migration, start from the LATEST migration's definition (functions are redefined across many files) and print a diff against it.
- Dropping and recreating a function (e.g. a signature change) loses its grants — re-add the `revoke all ... from public, anon` / `grant execute ... to authenticated` lines.
- **Local dev uses the LIVE database.** Tests that write must clean up after themselves. Never run date-override cron tests with email types switched on — they would consume real dedupe keys.
- **Never run `scripts/clear-test-data.mjs` against production.** It deletes ALL live data; it refuses without `--i-understand-this-deletes-all-live-data` and, with `--execute`, requires typing the Supabase project ref.

## Current state (built and live)

### System email — live in production
- **Provider:** SendGrid. Vercel (Production) has `EMAIL_DELIVERY=live`, `SENDGRID_API_KEY`, `EMAIL_FROM=no-reply@washingtonwine.org`, `EMAIL_FROM_NAME`, `CRON_SECRET`. Reply-To on every email = `email_config.manager_notification_address`.
- **Two separate paths:** (a) Supabase Auth emails (password reset) go through SendGrid SMTP configured in the Supabase dashboard (`smtp.sendgrid.net:587`, user `apikey`); the reset template's link uses `clicktracking=off`, and SendGrid click tracking is off account-wide. (b) Portal notifications go through `lib/email/send.ts`.
- **Architecture:** `sendEmail()` is the only entry point and never throws. `lib/email/provider.ts` is the ONLY file that imports `@sendgrid/mail` (swap providers there). `EMAIL_DELIVERY` other than `"live"` = log only. Event emails are sent from server actions via `after()`; no database trigger sends email.
- **Tables:** `email_settings` (per type: off/auto, copy overrides, reminder_offsets), `email_config` (single row), `email_log` (send log; `dedupe_key` unique), `cycle_email_offsets` (per-cycle reminder days). Catalog in `lib/email/catalog.ts` (13 types + `system_test`); a missing settings row = off. Test sends ("[TEST]") bypass mode and never use or consume dedupe keys.
- **Daily cron:** `vercel.json` `0 15 * * *` → `/api/cron/daily` with `Bearer CRON_SECRET`; the proxy exempts only `/api/cron/`. Jobs: registration sweep, submission deadline summary, full_proposal_due, review_due, funding_meeting, report_due, report_overdue. Catch-up rule: the smallest eligible offset sends; dedupe keys include the deadline date. Deadlines are Pacific calendar dates.
- **Manager page `/manager/emails`:** on/off, copy editor with preview and placeholder validation, test send, reminder schedule, send log, status warnings.
- **Deliberately NOT built (manager's decision):** advance/decline, funded and not-funded emails (always personal), pre-proposal open/reminder emails, off-cycle invitation email, "all reviews complete" email.
- The manager tested it in Dec 2026. Manager-facing how-to and testing docs were provided separately.

### Cycles
- `cycles.funding_meeting_at` (optional date) is on the cycle edit form and drives the funding meeting reminder.
- Closed cycles cannot offer or accept continuation invites (proposals page shows a note instead of candidates; `inviteContinuation` server action refuses).

### Committee membership management
- `profiles.status = 'inactive'` = former committee member (access removed, history kept). Set via `set_committee_member_status` (manager-only RPC).
- Inactive members are routed to `/inactive`. Every review write path (reviews insert/update, review_answers writes, `submit_review`, `set_review_participation`) requires `is_committee`.
- Delete is offered only for members with zero review rows (deletes the auth user). Reissue temporary password is available for any member.
- Headcount rule: a member counts for a proposal if approved OR has a review row on it (proposals list "X of N", scoring grid, allocation comments).
- `proposal_review_summary` intentionally ignores profile status — do not "fix" it.

### Researchers
- `list_researchers()` now has a migration (it previously existed only in the live database).
- Approved researchers can upload/replace their CV on `/dashboard/profile` (name, institution and email are read-only there).

### Historical project seeding — done (Dec 2026)
- `scripts/seed-historical-projects.mjs` + `scripts/seed-data/historical-projects.json`. Dry run by default; `--execute` to write. Deterministic UUID v5 ids from a fixed namespace constant — **never change it**. Insert-only; re-running is a no-op.
- Seeded: 7 closed historical cycles, 2020 (FY21)–2026 (FY27); 12 projects (9 continuing, 3 completed); one funded proposal per year (year 1 `full`, later years `continuation` chained by `parent_proposal_id`); the original plan on the year-1 proposal only; final reports for the 3 completed projects attached to the FY28 cycle, due 2027-06-30.
- Created approved researcher accounts for tom.collins@wsu.edu and dwalsh@wsu.edu (they set passwords via Forgot password).
- Continuations are invited by the manager from the FY28 proposals page.
- Known quirks: the projected amount is blank for candidates past year 1's plan (the plan lives on year 1 only); historical proposals show "Reviews: 0 of N" (reviewed before the portal existed).
- Manager policy: a continuing project runs at most 7 years before a new proposal; Vineyard Maintenance (Keller) is capped at 8, with FY28 = year 8.

## Backlog (open items)
- Regenerate the three guide PDFs (manager, researcher, committee) in `docs/`; they predate ARC, selective review, reports, System Email and committee management.
- Manager to invite the FY28 continuations; hold Harbertson "Managing Tannins" pending comparison with his FY28 pre-proposal 28-004.
- Optional: hide the review count on closed historical cycles.
- Housekeeping: the ESLint config has no ignore list and lints `.next/` (`npm run lint` fails); 2 pre-existing lint errors (unused `formatDate` in `app/committee/proposals/[id]/page.tsx`, `require()` in `tailwind.config.ts`).
- Manager editing of researcher profiles: the Manager needs to update details on a researcher's profile (name, institution, CV, etc.), not just approve/reject. The data layer currently allows only own-row updates plus the approve_researcher / reject_researcher RPCs; add a manager-update path (RLS policy or dedicated RPC, with the self-elevation guard still respected) when this is built.
- Researcher self-service profile edits: researchers can replace their CV, but name/institution/contact details are read-only to them today.
- Committee review workspace layout: refine so a reviewer can view the proposal documents alongside the scoring questions (side-by-side / split view) rather than scrolling between context and form. Current layout is functional but not ideal for real reviewing.
- Manager UI data surfacing: expect refinement passes on what data appears where across the manager screens once the full workflow is exercised end to end.
- Researcher dashboard build-out: expand beyond the current proposal and report lists to a real home — projects in progress, funded amounts (requested vs. awarded), ongoing projects needing a continuation request (surfaced prominently when a cycle opens), and closed/completed projects.
