"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { portalUrl } from "@/lib/email/format";
import { getUserContact } from "@/lib/email/recipients";
import { sendEmail } from "@/lib/email/send";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

function friendly(message: string): string {
  const m = message.toLowerCase();
  if (m.includes("row-level security") || m.includes("row level security")) {
    return "You don't have permission to do that.";
  }
  return message;
}

function revalidate(cycleId: string, proposalId: string): void {
  revalidatePath(`/manager/cycles/${cycleId}/proposals`);
  revalidatePath(`/manager/cycles/${cycleId}/proposals/${proposalId}`);
  // A researcher-facing draft/edit may result from these actions.
  revalidatePath("/dashboard");
  revalidatePath(`/dashboard/proposals/${proposalId}`);
}

export async function setProposalOutcome(
  cycleId: string,
  proposalId: string,
  outcome: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_proposal_outcome", {
    p_id: proposalId,
    p_outcome: outcome,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

export async function inviteFullProposal(
  cycleId: string,
  proposalId: string,
): Promise<{ error?: string; newProposalId?: string }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("invite_full_proposal", {
    p_pre_proposal_id: proposalId,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { newProposalId: data as string };
}

/**
 * Withdraw an invitation issued in error. `proposalId` is the CHILD — the
 * invited full/continuation draft being withdrawn. The RPC refuses once the
 * researcher has started work and raises a readable reason, which we pass
 * through unchanged.
 *
 * `parentProposalId` is not used by the RPC; it's here for revalidation. The
 * "Invite full proposal" button lives on the PARENT's detail page and gates on
 * the absence of a live child, so that page must be revalidated too or the
 * button stays hidden until something else invalidates the route.
 */
export async function withdrawInvitation(
  cycleId: string,
  proposalId: string,
  parentProposalId: string | null,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("withdraw_invitation", {
    p_id: proposalId,
  });
  if (error) return { error: friendly(error.message) };

  // Withdrawn. The researcher had an invitation and a draft that have just
  // disappeared from their dashboard, so they are told why. withdraw_invitation
  // sets state='withdrawn' rather than deleting, so the row is still readable.
  after(async () => {
    const admin = createAdminClient();
    const { data: proposalRow } = await admin
      .from("proposals")
      .select("title, cycle_id, researcher_id")
      .eq("id", proposalId)
      .single();
    if (!proposalRow) return;
    const p = proposalRow as {
      title: string;
      cycle_id: string;
      researcher_id: string;
    };

    const { data: cycleRow } = await admin
      .from("cycles")
      .select("name")
      .eq("id", p.cycle_id)
      .single();

    const contact = await getUserContact(p.researcher_id);
    if (!contact) return;

    await sendEmail({
      key: "invitation_withdrawn",
      to: contact.email,
      recipientUserId: p.researcher_id,
      vars: {
        researcher_name: contact.fullName ?? contact.email,
        proposal_title: p.title,
        cycle_name: (cycleRow as { name: string } | null)?.name ?? "this cycle",
        portal_url: portalUrl(),
      },
      dedupeKey: `invitation_withdrawn:${proposalId}`,
      entity: { type: "proposal", id: proposalId },
    });
  });

  revalidate(cycleId, proposalId);
  if (parentProposalId) {
    revalidatePath(`/manager/cycles/${cycleId}/proposals/${parentProposalId}`);
  }
  return { ok: true };
}

export async function inviteContinuation(
  cycleId: string,
  projectId: string,
): Promise<{ error?: string; newProposalId?: string }> {
  const supabase = await createClient();

  // A closed cycle never takes new proposals. invite_continuation itself does
  // not check cycle status, so refuse here: a continuation drafted into a
  // closed (e.g. seeded historical) cycle could never be submitted.
  const { data: cycleRow, error: cycleError } = await supabase
    .from("cycles")
    .select("status")
    .eq("id", cycleId)
    .single();
  if (cycleError || !cycleRow) {
    return { error: cycleError ? friendly(cycleError.message) : "Cycle not found." };
  }
  if ((cycleRow as { status: string }).status === "closed") {
    return { error: "This cycle is closed. Invite continuations from the current cycle." };
  }

  const { data, error } = await supabase.rpc("invite_continuation", {
    p_project_id: projectId,
    p_cycle_id: cycleId,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, data as string);
  return { newProposalId: data as string };
}

export async function reopenProposalAction(
  cycleId: string,
  proposalId: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("reopen_proposal", { p_id: proposalId });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

export async function setLateSubmission(
  cycleId: string,
  proposalId: string,
  allowed: boolean,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("allow_late_submission", {
    p_id: proposalId,
    p_allowed: allowed,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

/**
 * Undo an accidental rescind. The RPC restores the proposal to 'submitted' if it
 * had been submitted before (submitted_at is set), otherwise to 'draft'.
 */
export async function unrescindProposal(
  cycleId: string,
  proposalId: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("unrescind_proposal", { p_id: proposalId });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

/**
 * Reverse an accidental end_project: back to 'active' if the project has any
 * funded proposal, else 'proposed'; ended_at / ended_reason cleared.
 */
export async function unendProject(
  cycleId: string,
  proposalId: string,
  projectId: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("unend_project", {
    p_project_id: projectId,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

/**
 * Grant a no-cost extension: additional TIME to complete the funded work, with
 * NO additional funding. It deliberately does not change planned_years or
 * status, so it never makes the project eligible for another funded year.
 */
export async function grantNoCostExtension(
  cycleId: string,
  proposalId: string,
  projectId: string,
  reason: string,
  extendedTo: string | null,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("grant_no_cost_extension", {
    p_project_id: projectId,
    p_reason: reason,
    p_extended_to: extendedTo,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

/** Clear a no-cost extension (all four nce_* fields). */
export async function revokeNoCostExtension(
  cycleId: string,
  proposalId: string,
  projectId: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_no_cost_extension", {
    p_project_id: projectId,
  });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

export async function reopenReviewAction(
  cycleId: string,
  proposalId: string,
  reviewId: string,
): Promise<{ error?: string; ok?: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.rpc("reopen_review", { r_id: reviewId });
  if (error) return { error: friendly(error.message) };
  revalidate(cycleId, proposalId);
  return { ok: true };
}

/** Short-lived signed URL for a file in the private 'proposals' bucket. */
export async function getProposalFileUrl(
  path: string,
): Promise<{ url?: string; error?: string }> {
  const supabase = await createClient();
  const { data, error } = await supabase.storage
    .from("proposals")
    .createSignedUrl(path, 60);
  if (error) return { error: error.message };
  return { url: data.signedUrl };
}
