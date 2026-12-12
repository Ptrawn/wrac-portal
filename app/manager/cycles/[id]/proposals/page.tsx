import Link from "next/link";
import { notFound } from "next/navigation";

import { AppHeader } from "@/components/app-header";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { createClient } from "@/lib/supabase/server";
import { requireManager } from "@/lib/auth/profile";
import {
  cycleYearsLine,
  formatBudget,
  formatDate,
  statusLabel,
  type Cycle,
} from "@/lib/cycles";
import { proposalStateLabel, proposalTypeLabel } from "@/lib/proposals";
import {
  formatAverage,
  outcomeLabel,
  type ContinuationCandidate,
  type CycleFundingSummary,
  type ManagerProposalRow,
  type ProposalReviewSummary,
} from "@/lib/reviews";
import { SerialTag } from "@/components/serial-tag";
import { ContinuationCandidates } from "./continuation-candidates";

type Row = ManagerProposalRow & {
  summary: ProposalReviewSummary | null;
  serial_number: string | null;
};

// Sort by serial_number (zero-padded, so lexical == numeric within a fiscal
// year); proposals without a serial (drafts) sort last.
function serialCompare(a: Row, b: Row): number {
  if (a.serial_number === b.serial_number) return 0;
  if (!a.serial_number) return 1;
  if (!b.serial_number) return -1;
  return a.serial_number < b.serial_number ? -1 : 1;
}

const TYPE_GROUPS: { type: string; title: string }[] = [
  { type: "pre", title: "Pre-proposals" },
  { type: "full", title: "Full proposals" },
  { type: "continuation", title: "Continuations" },
  { type: "off_cycle", title: "Off-cycle" },
];

function avgNumber(summary: ProposalReviewSummary | null): number {
  const v = summary?.average_score;
  if (v === null || v === undefined || v === "") return -Infinity;
  const n = Number(v);
  return Number.isNaN(n) ? -Infinity : n;
}

export default async function ManagerProposalsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sort?: string }>;
}) {
  const { email } = await requireManager();
  const { id: cycleId } = await params;
  const sortBy = (await searchParams)?.sort === "serial" ? "serial" : "score";

  const supabase = await createClient();

  const { data: cycleData } = await supabase
    .from("cycles")
    .select("*")
    .eq("id", cycleId)
    .single();
  if (!cycleData) notFound();
  const cycle = cycleData as Cycle;

  const { data: rowData, error: rowError } = await supabase.rpc(
    "list_cycle_proposals_for_manager",
    { p_cycle_id: cycleId },
  );
  const { data: summaryData } = await supabase.rpc("proposal_review_summary", {
    p_cycle_id: cycleId,
  });
  // A closed cycle never offers continuations (the invite action refuses too),
  // so don't even ask for candidates.
  const cycleClosed = cycle.status === "closed";
  const { data: candidateData, error: candidateError } = cycleClosed
    ? { data: null, error: null }
    : await supabase.rpc("list_continuation_candidates", {
        p_cycle_id: cycleId,
      });
  // The net pool comes from the RPC rather than a local (gross - ARC)
  // subtraction, so this header and the allocation screen can't drift apart.
  const { data: fundingSummaryData, error: fundingSummaryError } =
    await supabase.rpc("cycle_funding_summary", { p_cycle_id: cycleId });
  const fundingSummary =
    (fundingSummaryData as CycleFundingSummary[] | null)?.[0] ?? null;
  const candidates =
    (candidateData as ContinuationCandidate[] | null) ?? [];

  const summaries = new Map<string, ProposalReviewSummary>(
    ((summaryData as ProposalReviewSummary[] | null) ?? []).map((s) => [
      s.proposal_id,
      s,
    ]),
  );
  // Serial numbers + late-submission overrides for this cycle's proposals
  // (the list RPC doesn't carry them; manager RLS permits this direct read).
  const { data: extraData } = await supabase
    .from("proposals")
    .select("id, serial_number, late_submission_allowed")
    .eq("cycle_id", cycleId);
  const extras =
    (extraData as
      | {
          id: string;
          serial_number: string | null;
          late_submission_allowed: boolean;
        }[]
      | null) ?? [];
  const serialByProposal = new Map(extras.map((e) => [e.id, e.serial_number]));
  const overrideIds = new Set(
    extras.filter((e) => e.late_submission_allowed).map((e) => e.id),
  );

  const rows: Row[] = ((rowData as ManagerProposalRow[] | null) ?? []).map(
    (r) => ({
      ...r,
      summary: summaries.get(r.proposal_id) ?? null,
      serial_number: serialByProposal.get(r.proposal_id) ?? null,
    }),
  );

  // Headcount rule, shared with the scoring grid and the allocation comments:
  // a member counts for a proposal if they are an ACTIVE committee member, or
  // they have a review row on THAT proposal. So the denominator is per
  // proposal, not one number for the whole list -- a member who has since
  // cycled off still counts on the proposals they actually reviewed, and the
  // list stops reading "7 of 16" forever after four members leave.
  const { data: committeeData } = await supabase
    .from("profiles")
    .select("id, status")
    .eq("role", "committee");
  const committee =
    (committeeData as { id: string; status: string }[] | null) ?? [];
  const activeReviewerCount = committee.filter(
    (m) => m.status === "approved",
  ).length;
  const formerIds = new Set(
    committee.filter((m) => m.status !== "approved").map((m) => m.id),
  );

  // Only former members need looking up per proposal; active ones count
  // everywhere. With no former members this query is skipped entirely.
  const formerByProposal = new Map<string, Set<string>>();
  const proposalIds = rows.map((r) => r.proposal_id);
  if (formerIds.size > 0 && proposalIds.length > 0) {
    const { data: formerReviewData } = await supabase
      .from("reviews")
      .select("proposal_id, reviewer_id")
      .in("proposal_id", proposalIds);
    for (const rv of (formerReviewData as
      | { proposal_id: string; reviewer_id: string }[]
      | null) ?? []) {
      if (!formerIds.has(rv.reviewer_id)) continue;
      const seen = formerByProposal.get(rv.proposal_id) ?? new Set<string>();
      seen.add(rv.reviewer_id);
      formerByProposal.set(rv.proposal_id, seen);
    }
  }
  const reviewerCountFor = (proposalId: string) =>
    activeReviewerCount + (formerByProposal.get(proposalId)?.size ?? 0);

  const submittedCount = rows.filter((r) => r.state === "submitted").length;

  return (
    <main className="min-h-screen flex flex-col items-center">
      <AppHeader email={email} />
      <div className="w-full max-w-4xl p-5 flex flex-col gap-6 mt-8">
        <div>
          <div className="flex items-center justify-between gap-3">
            <Link
              href={`/manager/cycles/${cycleId}`}
              className="text-sm text-muted-foreground underline underline-offset-4"
            >
              ← Cycle
            </Link>
            <Link
              href={`/manager/cycles/${cycleId}/allocation`}
              className="text-sm underline underline-offset-4"
            >
              Allocation tool →
            </Link>
          </div>
          <div className="flex items-center justify-between gap-3 mt-1">
            <h1 className="text-2xl font-bold">{cycle.name} — proposals</h1>
            <Badge variant="secondary">{statusLabel(cycle.status)}</Badge>
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            {cycleYearsLine(cycle)}
          </p>
          {/* This page sits next to allocation work, so it shows both figures:
              the gross budget as entered, and the pool actually available after
              the ARC carve-out. The pool clause is omitted when no ARC fund is
              configured, since the two would be the same number. */}
          <p className="text-sm text-muted-foreground mt-1">
            {rows.length} proposals · {submittedCount} submitted · total budget{" "}
            {formatBudget(cycle.total_budget)}
            {cycle.arc_fund_total != null && !fundingSummaryError && (
              <>
                {" "}
                (gross) · pool {formatBudget(fundingSummary?.total_budget ?? 0)}{" "}
                after ARC
              </>
            )}
          </p>
          {/* The gross budget above comes from the cycle row and is still
              correct; only the net pool figure is missing, so say which. */}
          {fundingSummaryError && (
            <p className="text-sm text-destructive mt-1">
              Couldn&apos;t load the funding summary, so the net pool isn&apos;t
              shown: {fundingSummaryError.message}
            </p>
          )}
          <div className="text-sm mt-2 flex items-center gap-2">
            <span className="text-muted-foreground">Sort:</span>
            <Link
              href={`/manager/cycles/${cycleId}/proposals`}
              className={
                sortBy === "score"
                  ? "font-semibold underline underline-offset-4"
                  : "text-muted-foreground underline underline-offset-4"
              }
            >
              Score
            </Link>
            <span className="text-muted-foreground">·</span>
            <Link
              href={`/manager/cycles/${cycleId}/proposals?sort=serial`}
              className={
                sortBy === "serial"
                  ? "font-semibold underline underline-offset-4"
                  : "text-muted-foreground underline underline-offset-4"
              }
            >
              Serial
            </Link>
          </div>
        </div>

        {/* A failed candidates RPC used to render as "No projects are eligible",
            which is indistinguishable from a genuinely empty list — the exact
            confusion that cost diagnostic time. Show the failure instead. */}
        {cycleClosed ? (
          <p className="text-sm text-muted-foreground">
            This cycle is closed, so it doesn&apos;t offer continuations. Invite
            them from the current cycle.
          </p>
        ) : candidateError ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-xl">Continuation candidates</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-destructive">
                Couldn&apos;t load continuation candidates:{" "}
                {candidateError.message}
              </p>
            </CardContent>
          </Card>
        ) : (
          <ContinuationCandidates cycleId={cycleId} candidates={candidates} />
        )}

        {rowError ? (
          <p className="text-sm text-destructive">
            Couldn&apos;t load proposals: {rowError.message}
          </p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No proposals in this cycle yet.
          </p>
        ) : (
          TYPE_GROUPS.map((group) => {
            const items = rows
              .filter((r) => r.type === group.type)
              .sort((a, b) =>
                sortBy === "serial"
                  ? serialCompare(a, b)
                  : avgNumber(b.summary) - avgNumber(a.summary),
              );
            if (items.length === 0) return null;
            return (
              <Card key={group.type}>
                <CardHeader>
                  <CardTitle className="text-xl">
                    {group.title}{" "}
                    <span className="text-muted-foreground font-normal text-base">
                      ({items.length})
                    </span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="flex flex-col gap-2">
                    {items.map((r) => {
                      const s = r.summary;
                      return (
                        <li key={r.proposal_id}>
                          <Link
                            href={`/manager/cycles/${cycleId}/proposals/${r.proposal_id}`}
                          >
                            {/* A withdrawn row is muted, matching the
                                researcher dashboard's treatment of a declined
                                item — otherwise three near-identical rows for
                                one project (two withdrawn, one live) differ
                                only by a word in a grey badge. */}
                            <div
                              className={
                                "border rounded-md p-3 hover:border-foreground/30 transition-colors flex flex-col gap-1" +
                                (r.state === "withdrawn" ? " opacity-60" : "")
                              }
                            >
                              <div className="flex items-center justify-between gap-3">
                                <span className="flex items-center gap-2 min-w-0">
                                  {r.serial_number && (
                                    <SerialTag
                                      serialNumber={r.serial_number}
                                      outcome={r.outcome}
                                    />
                                  )}
                                  <span className="font-medium text-sm truncate">
                                    {r.title}
                                  </span>
                                </span>
                                <div className="flex items-center gap-2 shrink-0">
                                  {overrideIds.has(r.proposal_id) && (
                                    <Badge
                                      variant="outline"
                                      className="border-status-review text-status-review"
                                    >
                                      Late submission allowed
                                    </Badge>
                                  )}
                                  {r.outcome && (
                                    <Badge>{outcomeLabel(r.outcome)}</Badge>
                                  )}
                                  <Badge variant="secondary">
                                    {proposalStateLabel(r.state)}
                                  </Badge>
                                </div>
                              </div>
                              <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5">
                                <span>
                                  {r.researcher_name ?? "Unknown"}
                                  {r.researcher_institution
                                    ? ` · ${r.researcher_institution}`
                                    : ""}
                                </span>
                                <span>{proposalTypeLabel(r.type)}</span>
                                {r.requested_amount != null && (
                                  <span>
                                    Requested {formatBudget(r.requested_amount)}
                                  </span>
                                )}
                                {r.submitted_at && (
                                  <span>
                                    Submitted{" "}
                                    {formatDate(r.submitted_at.slice(0, 10))}
                                  </span>
                                )}
                              </div>
                              <div className="text-xs flex flex-wrap gap-x-4 gap-y-0.5 mt-1">
                                <span>
                                  Reviews: {s?.reviews_submitted ?? 0} of{" "}
                                  {reviewerCountFor(r.proposal_id)} submitted
                                  {s && s.reviews_in_progress > 0
                                    ? ` (${s.reviews_in_progress} in progress)`
                                    : ""}
                                  {s && s.declined_count > 0 && (
                                    <span className="text-status-review">
                                      {" "}
                                      · {s.declined_count} declined
                                    </span>
                                  )}
                                </span>
                                <span>
                                  Total {s ? Number(s.total_score ?? 0) : 0} /{" "}
                                  {s ? Number(s.max_possible ?? 0) : 0}
                                </span>
                                <span>
                                  Avg {formatAverage(s?.average_score ?? null)}
                                </span>
                              </div>
                            </div>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </CardContent>
              </Card>
            );
          })
        )}
      </div>
    </main>
  );
}
