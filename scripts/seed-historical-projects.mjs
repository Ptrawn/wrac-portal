#!/usr/bin/env node
/**
 * MAINTENANCE SCRIPT — seeds historical funded projects. Not part of the app build.
 *
 * Creates the history the portal never saw: one closed cycle per historical
 * cycle year that is needed, one project per ongoing/completed effort, one
 * FUNDED proposal per funded year, the year-1 multi-year budget plan, and (for
 * completed projects) a pending final report in the live FY28 cycle. Nothing
 * else is created in FY28: continuations are invited by the manager in the UI.
 *
 * Source data: scripts/seed-data/historical-projects.json (manager intake sheet).
 *
 * Usage (from the repo root):
 *     node scripts/seed-historical-projects.mjs                  # DRY RUN (default) — writes nothing
 *     node scripts/seed-historical-projects.mjs --execute        # insert missing rows
 *     node scripts/seed-historical-projects.mjs --skip-missing   # leave out projects whose
 *                                                                 # researcher doesn't resolve
 * Without --skip-missing, --execute refuses if any researcher fails to resolve.
 *
 * HOW IT WRITES. Service-role client that never signs in, so auth.uid() is null
 * inside Postgres and the owner-guard triggers (enforce_proposal_owner_rules,
 * enforce_project_owner_rules, enforce_proposal_child_lock) let the historical
 * rows through unchanged. The manager-gated RPCs (set_funding_decision,
 * create_report, invite_continuation) can't be used from the service role, so
 * the rows are inserted directly with the values those RPCs would have left.
 *
 * IDEMPOTENT, INSERT-ONLY. Every row gets a deterministic UUID v5 from
 * SEED_NAMESPACE and a stable key ('seed:cycle:<year>', 'seed:project:<slug>',
 * 'seed:proposal:<slug>:y<k>', 'seed:budget:<slug>:y<i>', 'seed:report:<slug>:final').
 * Before writing, every planned id is looked up:
 *   - absent                         -> inserted
 *   - present, every seeded field equal -> skipped
 *   - present, any seeded field differs -> the script STOPS before writing
 *     anything and prints the differences.
 * The script never modifies or removes existing rows. Re-running after a
 * partial failure simply inserts what is still missing.
 */

import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

// Fixed forever: changing it would make every seeded id different.
const SEED_NAMESPACE = "6f1d2c3b-8a4e-5f70-9b21-c4d5e6f7a809";

const FUNDING_NOTE = "Seeded from historical records (manager intake sheet, Nov 2026).";
// Matches the label the manager's "Request report" form fills in for a final
// report (app/manager/cycles/[id]/reports/request-report.tsx, KINDS).
const FINAL_REPORT_LABEL = "Final report";
const LIVE_FISCAL_YEAR = 2028;

const args = new Set(process.argv.slice(2));
for (const a of args) {
  if (!["--execute", "--skip-missing"].includes(a)) {
    console.error(`Unknown argument: ${a}`);
    process.exit(1);
  }
}
const EXECUTE = args.has("--execute");
const SKIP_MISSING = args.has("--skip-missing");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** RFC 4122 UUID v5 (SHA-1, name-based). */
function uuidv5(name, namespace = SEED_NAMESPACE) {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const digest = hash("sha1", Buffer.concat([ns, Buffer.from(name, "utf8")]), "buffer");
  const b = Buffer.from(digest.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function fail(message) {
  console.error(`\nSTOP: ${message}`);
  process.exit(1);
}

function loadClient() {
  const envPath = new URL("../.env.local", import.meta.url);
  const env = {};
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) fail("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local");
  // Never signs in: auth.uid() stays null for every request this client makes.
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

const money = (n) => (n == null ? "—" : `$${Number(n).toLocaleString("en-US")}`);
const pad = (s, n) => String(s ?? "").padEnd(n);
const fyLabel = (cycleYear) => String(cycleYear + 1).slice(-2);

/** Normalises a value for comparison with what PostgREST returns. */
function norm(field, v) {
  if (v === undefined || v === null) return null;
  if (field === "submitted_at") return new Date(v).getTime();
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) && /amount|budget|year|seq/.test(field)) {
    return Number(v);
  }
  return v;
}

// ---------------------------------------------------------------------------
// 1. Load and validate the intake sheet
// ---------------------------------------------------------------------------

function loadSeedData() {
  const path = new URL("./seed-data/historical-projects.json", import.meta.url);
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    fail(`could not read ${path.pathname}: ${e.message}`);
  }
  if (!Array.isArray(data) || data.length === 0) fail("seed data must be a non-empty array");

  const problems = [];
  const slugs = new Set();
  const isPosInt = (n) => Number.isInteger(n) && n > 0;
  for (const [i, p] of data.entries()) {
    const at = `entry ${i + 1} (${p?.slug ?? "no slug"})`;
    if (typeof p.slug !== "string" || !/^[a-z0-9-]+$/.test(p.slug)) problems.push(`${at}: slug must be lowercase letters, digits and dashes`);
    if (slugs.has(p.slug)) problems.push(`${at}: duplicate slug`);
    slugs.add(p.slug);
    if (typeof p.title !== "string" || p.title.trim() === "") problems.push(`${at}: title is required`);
    if (typeof p.email !== "string" || !p.email.includes("@")) problems.push(`${at}: email is required`);
    if (!Number.isInteger(p.planned_years) || p.planned_years < 1 || p.planned_years > 10) problems.push(`${at}: planned_years must be an integer 1-10`);
    if (!Number.isInteger(p.first_cycle_year)) problems.push(`${at}: first_cycle_year must be an integer`);
    if (!Array.isArray(p.funded) || p.funded.length < 1) problems.push(`${at}: funded must have at least one amount`);
    else {
      if (p.funded.length > p.planned_years) problems.push(`${at}: ${p.funded.length} funded years exceeds planned_years ${p.planned_years}`);
      if (!p.funded.every(isPosInt)) problems.push(`${at}: every funded amount must be a positive integer`);
    }
    if (!Array.isArray(p.original_plan) || p.original_plan.length < 1) problems.push(`${at}: original_plan must have at least one amount`);
    else {
      if (p.original_plan.length > 10) problems.push(`${at}: original_plan has more than 10 years`);
      if (!p.original_plan.every(isPosInt)) problems.push(`${at}: every original_plan amount must be a positive integer`);
    }
    if (typeof p.completed !== "boolean") problems.push(`${at}: completed must be true or false`);
    else if (Array.isArray(p.funded) && p.completed !== (p.funded.length === p.planned_years)) {
      problems.push(`${at}: completed=${p.completed} but ${p.funded.length} of ${p.planned_years} planned years are funded`);
    }
    if (p.completed === true) {
      if (typeof p.final_report_due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.final_report_due) || Number.isNaN(Date.parse(p.final_report_due))) {
        problems.push(`${at}: a completed project needs final_report_due as YYYY-MM-DD`);
      }
    } else if (p.final_report_due != null) {
      problems.push(`${at}: final_report_due is set but the project is not completed`);
    }
  }
  if (problems.length) fail(`seed data is invalid:\n  - ${problems.join("\n  - ")}`);
  return data;
}

// ---------------------------------------------------------------------------
// 2. Read what the database already holds
// ---------------------------------------------------------------------------

async function listAllUsers(db) {
  const users = [];
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) fail(`list auth users: ${error.message}`);
    users.push(...data.users);
    if (data.users.length < 1000) break;
  }
  return users;
}

async function selectAll(db, table, columns) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(columns).range(from, from + 999);
    if (error) fail(`read ${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function resolveResearchers(db, seed) {
  const users = await listAllUsers(db);
  const profiles = await selectAll(db, "profiles", "id, role, status, full_name, institution");
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const result = new Map();
  for (const email of [...new Set(seed.map((p) => p.email.toLowerCase()))]) {
    const matches = users.filter((u) => (u.email ?? "").toLowerCase() === email);
    let r;
    if (matches.length === 0) r = { email, ok: false, problem: "no auth user" };
    else if (matches.length > 1) r = { email, ok: false, problem: `${matches.length} auth users` };
    else {
      const prof = byId.get(matches[0].id);
      if (!prof) r = { email, ok: false, problem: "no profile row", id: matches[0].id };
      else if (prof.role !== "researcher") r = { email, ok: false, problem: `role is ${prof.role}`, id: prof.id, profile: prof };
      else if (prof.status !== "approved") r = { email, ok: false, problem: `status is ${prof.status}`, id: prof.id, profile: prof };
      else r = { email, ok: true, id: prof.id, profile: prof };
    }
    result.set(email, r);
  }
  return result;
}

async function liveCycle(db) {
  const { data, error } = await db.from("cycles").select("id, name, year, fiscal_year, status").eq("fiscal_year", LIVE_FISCAL_YEAR);
  if (error) fail(`read live cycle: ${error.message}`);
  if (!data || data.length !== 1) {
    fail(`expected exactly one cycle with fiscal_year ${LIVE_FISCAL_YEAR}, found ${data?.length ?? 0}`);
  }
  return data[0];
}

// ---------------------------------------------------------------------------
// 3. Build the plan (pure: no database access)
// ---------------------------------------------------------------------------

function buildPlan(seed, researchers, live) {
  const cycles = new Map(); // year -> row
  const projects = [];
  const proposals = [];
  const budgets = [];
  const reports = [];
  const perProject = [];
  const skipped = [];

  for (const p of seed) {
    const r = researchers.get(p.email.toLowerCase());
    if (!r.ok) {
      skipped.push({ slug: p.slug, email: p.email, problem: r.problem });
      continue;
    }

    const lastCycleYear = p.first_cycle_year + p.funded.length - 1;
    if (lastCycleYear >= live.year) {
      fail(`${p.slug}: funded year ${p.funded.length} falls in cycle year ${lastCycleYear}, which is not before the live cycle year ${live.year}`);
    }

    const project = {
      id: uuidv5(`seed:project:${p.slug}`),
      researcher_id: r.id,
      title: p.title,
      planned_years: p.planned_years,
      status: "active",
      final_report_required: p.completed,
    };
    projects.push(project);

    const mine = { slug: p.slug, project, proposals: [], budgets: [], report: null };
    let parentId = null;
    p.funded.forEach((amount, idx) => {
      const k = idx + 1;
      const cycleYear = p.first_cycle_year + idx;
      if (!cycles.has(cycleYear)) {
        cycles.set(cycleYear, {
          id: uuidv5(`seed:cycle:${cycleYear}`),
          name: `${cycleYear} (FY${fyLabel(cycleYear)}) Cycle`,
          year: cycleYear,
          fiscal_year: cycleYear + 1,
          status: "closed",
          total_budget: null,
          pre_proposal_opens_at: null,
          pre_proposal_closes_at: null,
          pre_review_due_at: null,
          full_proposal_due_at: null,
          full_review_due_at: null,
        });
      }
      const proposal = {
        id: uuidv5(`seed:proposal:${p.slug}:y${k}`),
        project_id: project.id,
        researcher_id: r.id,
        cycle_id: cycles.get(cycleYear).id,
        title: p.title,
        year_number: k,
        type: k === 1 ? "full" : "continuation",
        parent_proposal_id: parentId,
        state: "submitted",
        submitted_at: `${cycleYear}-01-31T12:00:00-08:00`,
        outcome: "funded",
        funded_amount: amount,
        requested_amount: p.original_plan[idx] ?? amount,
        serial_seq: null,
        serial_number: null,
        cv_snapshot_path: null,
        is_wsu: false,
        wsu_salary: null,
        wsu_salary_benefits: null,
        wsu_wages: null,
        wsu_wage_benefits: null,
        arc_amount: null,
        funding_note: FUNDING_NOTE,
      };
      proposals.push(proposal);
      mine.proposals.push({ ...proposal, _cycleYear: cycleYear });
      parentId = proposal.id;
    });

    const year1 = mine.proposals[0];
    p.original_plan.forEach((amount, i) => {
      const row = {
        id: uuidv5(`seed:budget:${p.slug}:y${i + 1}`),
        proposal_id: year1.id,
        year_number: i + 1,
        planned_amount: amount,
      };
      budgets.push(row);
      mine.budgets.push(row);
    });

    if (p.completed) {
      const report = {
        id: uuidv5(`seed:report:${p.slug}:final`),
        project_id: project.id,
        proposal_id: mine.proposals[mine.proposals.length - 1].id,
        cycle_id: live.id,
        type: "final",
        label: FINAL_REPORT_LABEL,
        due_date: p.final_report_due,
        state: "pending",
      };
      reports.push(report);
      mine.report = report;
    }
    perProject.push(mine);
  }

  return {
    tables: {
      cycles: [...cycles.values()].sort((a, b) => a.year - b.year),
      projects,
      proposals,
      proposal_budget_years: budgets,
      reports,
    },
    perProject,
    skipped,
  };
}

// ---------------------------------------------------------------------------
// 4. Compare the plan with existing rows (by id)
// ---------------------------------------------------------------------------

async function fetchByIds(db, table, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from(table).select("*").in("id", ids.slice(i, i + 100));
    if (error) fail(`read ${table}: ${error.message}`);
    for (const row of data) out.set(row.id, row);
  }
  return out;
}

async function diffPlan(db, plan) {
  const status = {}; // table -> { create: [], match: [], differs: [{row, diffs}] }
  for (const [table, rows] of Object.entries(plan.tables)) {
    const existing = await fetchByIds(db, table, rows.map((r) => r.id));
    const s = { create: [], match: [], differs: [] };
    for (const row of rows) {
      const cur = existing.get(row.id);
      if (!cur) {
        s.create.push(row);
        continue;
      }
      const diffs = [];
      for (const [field, want] of Object.entries(row)) {
        if (norm(field, cur[field]) !== norm(field, want)) {
          diffs.push(`${field}: database has ${JSON.stringify(cur[field])}, seed wants ${JSON.stringify(want)}`);
        }
      }
      if (diffs.length) s.differs.push({ row, diffs });
      else s.match.push(row);
    }
    status[table] = s;
  }
  return status;
}

// ---------------------------------------------------------------------------
// 5. Continuation candidates — a local re-implementation of
//    list_continuation_candidates (latest: 20260830100000), which can't be
//    called from the service role (it is manager-gated).
// ---------------------------------------------------------------------------

function computeCandidates({ projects, proposals, budgets, targetCycleId }) {
  const byProject = new Map();
  for (const p of proposals) {
    if (p.outcome !== "funded" || p.cycle_id === targetCycleId) continue;
    const list = byProject.get(p.project_id) ?? [];
    list.push(p);
    byProject.set(p.project_id, list);
  }
  const ts = (v) => (v == null ? null : new Date(v).getTime());
  const out = [];
  for (const pr of projects) {
    const funded = byProject.get(pr.id);
    if (!funded || funded.length === 0) continue;
    if (!["proposed", "active"].includes(pr.status)) continue;
    const maxYear = Math.max(...funded.map((f) => f.year_number));
    if (!(pr.planned_years > maxYear)) continue;
    const blocked = proposals.some(
      (x) => x.project_id === pr.id && x.cycle_id === targetCycleId && x.state !== "withdrawn",
    );
    if (blocked) continue;
    // ORDER BY year_number desc, submitted_at desc nulls last, created_at desc
    const last = [...funded].sort((a, b) => {
      if (b.year_number !== a.year_number) return b.year_number - a.year_number;
      const sa = ts(a.submitted_at), sb = ts(b.submitted_at);
      if (sa !== sb) {
        if (sa == null) return 1;
        if (sb == null) return -1;
        return sb - sa;
      }
      return (ts(b.created_at) ?? 0) - (ts(a.created_at) ?? 0);
    })[0];
    const projected = budgets.find(
      (b) => b.proposal_id === last.id && b.year_number === last.year_number + 1,
    );
    out.push({
      project_id: pr.id,
      title: pr.title,
      researcher_id: pr.researcher_id,
      last_funded_year: last.year_number,
      next_year_number: last.year_number + 1,
      projected_amount: projected ? projected.planned_amount : null,
    });
  }
  return out;
}

async function readCandidateInputs(db) {
  return {
    projects: await selectAll(db, "projects", "id, title, researcher_id, status, planned_years"),
    proposals: await selectAll(db, "proposals", "id, project_id, cycle_id, outcome, state, year_number, submitted_at, created_at"),
    budgets: await selectAll(db, "proposal_budget_years", "id, proposal_id, year_number, planned_amount"),
  };
}

/** Merge planned rows over database rows (same id -> planned wins). */
function mergeById(dbRows, plannedRows) {
  const m = new Map(dbRows.map((r) => [r.id, r]));
  for (const r of plannedRows) m.set(r.id, { ...m.get(r.id), ...r });
  return [...m.values()];
}

function printCandidates(candidates, nameById, slugByProjectId) {
  if (candidates.length === 0) {
    console.log("  (none)");
    return;
  }
  console.log(`  ${pad("slug / project", 40)} ${pad("researcher", 20)} ${pad("next yr", 8)} projected`);
  for (const c of candidates.sort((a, b) => (slugByProjectId.get(a.project_id) ?? a.title).localeCompare(slugByProjectId.get(b.project_id) ?? b.title))) {
    const label = slugByProjectId.get(c.project_id) ?? `(not seeded) ${c.title.slice(0, 26)}`;
    console.log(
      `  ${pad(label, 40)} ${pad(nameById.get(c.researcher_id) ?? c.researcher_id, 20)} ${pad(`year ${c.next_year_number}`, 8)} ${c.projected_amount == null ? "(empty)" : money(c.projected_amount)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  console.log(
    EXECUTE
      ? "MODE: --execute (missing rows WILL be inserted)"
      : "MODE: DRY RUN (nothing will be written; pass --execute to insert)",
  );
  if (SKIP_MISSING) console.log("      --skip-missing: projects whose researcher does not resolve are left out");

  const seed = loadSeedData();
  console.log(`Loaded ${seed.length} projects from scripts/seed-data/historical-projects.json (validation OK).`);

  const db = loadClient();
  const live = await liveCycle(db);
  console.log(`Live cycle: ${live.name} (year ${live.year}, FY${live.fiscal_year}, ${live.status}) ${live.id}`);

  // (a) researcher resolution -------------------------------------------------
  const researchers = await resolveResearchers(db, seed);
  console.log("\n===== (a) RESEARCHER RESOLUTION =====");
  console.log(`  ${pad("email", 28)} ${pad("result", 22)} ${pad("profile name", 20)} profile institution  [sheet institution if different]`);
  for (const r of researchers.values()) {
    const sheetInst = seed.find((p) => p.email.toLowerCase() === r.email)?.institution;
    const inst = r.profile?.institution ?? "";
    const note = sheetInst && sheetInst !== inst ? `  [sheet: ${sheetInst}]` : "";
    console.log(
      `  ${pad(r.email, 28)} ${pad(r.ok ? "OK approved researcher" : `MISSING: ${r.problem}`, 22)} ${pad(r.profile?.full_name ?? "", 20)} ${inst}${note}`,
    );
  }
  const unresolved = [...researchers.values()].filter((r) => !r.ok);
  if (unresolved.length && EXECUTE && !SKIP_MISSING) {
    fail(`${unresolved.length} researcher(s) did not resolve. Fix them, or pass --skip-missing to seed only the rest.`);
  }

  const plan = buildPlan(seed, researchers, live);
  if (plan.skipped.length) {
    console.log(`\n  Projects left out (researcher unresolved): ${plan.skipped.length}`);
    for (const s of plan.skipped) console.log(`    - ${s.slug} (${s.email}: ${s.problem})`);
  }

  const status = await diffPlan(db, plan);
  const cycleState = new Map(status.cycles.create.map((c) => [c.id, "create"]));
  for (const c of status.cycles.match) cycleState.set(c.id, "exists");

  // (b) cycles -----------------------------------------------------------------
  console.log("\n===== (b) CYCLES =====");
  const allCycles = await selectAll(db, "cycles", "id, name, year, fiscal_year, status");
  for (const c of plan.tables.cycles) {
    const st = cycleState.get(c.id) ?? "DIFFERS";
    const clash = allCycles.filter((x) => x.id !== c.id && (x.year === c.year || x.fiscal_year === c.fiscal_year || x.name === c.name));
    console.log(
      `  ${pad(st === "create" ? "CREATE" : st === "exists" ? "exists (matches)" : "DIFFERS", 17)} ${pad(c.name, 20)} year ${c.year}  fiscal_year ${c.fiscal_year}  status ${c.status}  ${c.id}`,
    );
    for (const x of clash) {
      console.log(`      ! another cycle shares its year/fiscal year/name: ${x.name} (year ${x.year}, FY${x.fiscal_year}, ${x.status}) ${x.id}`);
    }
  }

  // (c) per project -------------------------------------------------------------
  console.log("\n===== (c) PROJECTS =====");
  const stateOf = (table, id) =>
    status[table].create.some((r) => r.id === id)
      ? "CREATE"
      : status[table].match.some((r) => r.id === id)
        ? "exists"
        : "DIFFERS";
  const { data: liveProposals, error: liveErr } = await db
    .from("proposals")
    .select("researcher_id, title, serial_number, state, type, outcome")
    .eq("cycle_id", live.id);
  if (liveErr) fail(`read live-cycle proposals: ${liveErr.message}`);
  const cycleName = new Map(plan.tables.cycles.map((c) => [c.id, c.name]));

  for (const mine of plan.perProject) {
    const s = seed.find((x) => x.slug === mine.slug);
    const pr = mine.project;
    console.log(`\n--- ${mine.slug} — ${researchers.get(s.email.toLowerCase()).profile.full_name} <${s.email}>`);
    console.log(
      `  project   [${stateOf("projects", pr.id)}] ${pr.id}\n            title "${pr.title}"\n            planned_years ${pr.planned_years}, status ${pr.status}, final_report_required ${pr.final_report_required}`,
    );
    for (const p of mine.proposals) {
      console.log(
        `  proposal  [${stateOf("proposals", p.id)}] y${p.year_number} ${pad(p.type, 12)} ${pad(cycleName.get(p.cycle_id), 17)} funded ${pad(money(p.funded_amount), 10)} requested ${pad(money(p.requested_amount), 10)} submitted_at ${p.submitted_at}  parent ${p.parent_proposal_id ? `y${p.year_number - 1}` : "—"}  ${p.id}`,
      );
    }
    console.log(
      `  plan      on y1: ${mine.budgets.map((b) => `y${b.year_number} ${money(b.planned_amount)} [${stateOf("proposal_budget_years", b.id)}]`).join(", ")}`,
    );
    if (mine.report) {
      const r = mine.report;
      console.log(
        `  report    [${stateOf("reports", r.id)}] ${r.type} "${r.label}" due ${r.due_date}, state ${r.state}, cycle ${live.name}, covers y${mine.proposals.length}  ${r.id}`,
      );
    }
    const fy28 = (liveProposals ?? []).filter((x) => x.researcher_id === pr.researcher_id);
    for (const x of fy28) {
      console.log(
        `  ! FOR MANAGER REVIEW — this researcher already has an FY28 proposal: "${x.title}" (${x.type}, serial ${x.serial_number ?? "none"}, ${x.state}${x.outcome ? `, ${x.outcome}` : ""})`,
      );
    }
  }

  // Stop here if anything already in the database disagrees with the seed.
  const differing = Object.entries(status).flatMap(([t, s]) => s.differs.map((d) => ({ table: t, ...d })));
  if (differing.length) {
    console.error("\n!!!!! EXISTING ROWS DIFFER FROM THE SEED — NOTHING WRITTEN !!!!!");
    for (const d of differing) {
      console.error(`  ${d.table} ${d.row.id}`);
      for (const line of d.diffs) console.error(`    - ${line}`);
    }
    process.exit(1);
  }

  // (d) expected candidates -------------------------------------------------------
  const profileNames = new Map((await selectAll(db, "profiles", "id, full_name")).map((p) => [p.id, p.full_name]));
  const slugByProjectId = new Map(plan.perProject.map((m) => [m.project.id, m.slug]));
  const dbInputs = await readCandidateInputs(db);
  const expected = computeCandidates({
    projects: mergeById(dbInputs.projects, plan.tables.projects),
    proposals: mergeById(
      dbInputs.proposals,
      plan.tables.proposals.map((p) => ({ ...p, created_at: null })),
    ),
    budgets: mergeById(dbInputs.budgets, plan.tables.proposal_budget_years),
    targetCycleId: live.id,
  });
  console.log(`\n===== (d) EXPECTED ${live.name} CONTINUATION CANDIDATES (after seeding) =====`);
  printCandidates(expected, profileNames, slugByProjectId);
  console.log(
    "  (projected = the last funded proposal's plan row for the next year, as list_continuation_candidates\n" +
      "   reads it; only year-1 proposals carry a plan, so it is empty once year 2+ has been funded)",
  );

  // (e) counts -------------------------------------------------------------------
  const printCounts = (title) => {
    console.log(`\n===== ${title} =====`);
    console.log(`  ${pad("table", 24)} ${pad("to create", 10)} already present`);
    for (const [t, s] of Object.entries(status)) {
      console.log(`  ${pad(t, 24)} ${pad(s.create.length, 10)} ${s.match.length}`);
    }
  };
  printCounts("(e) COUNTS");

  if (!EXECUTE) {
    console.log("\nDRY RUN COMPLETE — nothing was written to the database.");
    return;
  }

  // ---------------------------------------------------------------------------
  // EXECUTE: parents before children; proposals in year order so each parent
  // exists before its child.
  // ---------------------------------------------------------------------------
  console.log("\n===== INSERTING =====");
  const order = ["cycles", "projects", "proposals", "proposal_budget_years", "reports"];
  for (const table of order) {
    let rows = status[table].create;
    if (table === "proposals") rows = [...rows].sort((a, b) => a.year_number - b.year_number);
    for (const row of rows) {
      const { error } = await db.from(table).insert(row);
      if (error) fail(`insert into ${table} ${row.id}: ${error.message} (re-run is safe: already-inserted rows will be skipped)`);
    }
    console.log(`  ${pad(table, 24)} inserted ${rows.length}`);
  }

  const after = await diffPlan(db, plan);
  console.log("\n===== COUNTS AFTER EXECUTE =====");
  console.log(`  ${pad("table", 24)} ${pad("present+match", 14)} missing  differs`);
  let bad = 0;
  for (const [t, s] of Object.entries(after)) {
    bad += s.create.length + s.differs.length;
    console.log(`  ${pad(t, 24)} ${pad(s.match.length, 14)} ${pad(s.create.length, 8)} ${s.differs.length}`);
  }

  const actual = computeCandidates({ ...(await readCandidateInputs(db)), targetCycleId: live.id });
  console.log(`\n===== ${live.name} CONTINUATION CANDIDATES (recomputed from the database) =====`);
  printCandidates(actual, profileNames, slugByProjectId);
  if (bad) fail(`${bad} seeded row(s) are missing or differ after the insert — investigate before re-running.`);
  console.log("\nEXECUTE COMPLETE.");
}

main().catch((err) => {
  console.error("\nERROR:", err?.message ?? err);
  process.exit(1);
});
