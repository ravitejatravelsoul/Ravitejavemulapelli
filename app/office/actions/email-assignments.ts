"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { verifySession } from "@/lib/ai-office/auth/dal";
import { getAppDatabase } from "@/lib/ai-office/db/client";
import { getOwner } from "@/lib/ai-office/domain/users";
import { setMailboxEnabled } from "@/lib/ai-office/domain/mailbox-config";
import { addAuthorizedRepository, setAuthorizedRepositoryActive } from "@/lib/ai-office/domain/authorized-repositories";
import { EmailAssignmentService } from "@/lib/ai-office/email/email-assignment-service";
import { isRemoteExecutionMode } from "@/lib/ai-office/remote/execution-mode";

/**
 * Owner-only controls for the Email Assignment Center (spec §10).
 * Every action here independently calls `verifySession()`, exactly like
 * every other action in `app/office/actions/**`, and is a clean no-op
 * on an already-paused/already-enabled mailbox rather than throwing.
 *
 * Remote Mode: the mailbox's durable state lives in the runtime repo's
 * `state/mailbox.json` (mailbox-state-store.ts), not this app's local
 * database — these actions operate on the local database only, so they
 * return a clear error in Remote Mode rather than silently doing
 * nothing. Automatic inbound sync in Remote Mode is driven by its own
 * scheduled workflow, not by a button on this page.
 */

async function requireOwnerDb() {
  const session = await verifySession();
  if (!session) return { error: "You must be signed in." } as const;
  if (isRemoteExecutionMode()) {
    return { error: "Email assignment controls are local-mode only; Remote Mode's mailbox state lives in the runtime repository." } as const;
  }
  const db = getAppDatabase();
  const owner = getOwner(db);
  if (!owner) return { error: "Owner account not found." } as const;
  return { db, owner } as const;
}

export async function pauseMailboxAction(): Promise<{ error?: string }> {
  const ctx = await requireOwnerDb();
  if ("error" in ctx) return ctx;
  setMailboxEnabled(ctx.db, false, ctx.owner.id);
  revalidatePath("/office/email-assignments");
  return {};
}

export async function resumeMailboxAction(): Promise<{ error?: string }> {
  const ctx = await requireOwnerDb();
  if ("error" in ctx) return ctx;
  setMailboxEnabled(ctx.db, true, null);
  revalidatePath("/office/email-assignments");
  return {};
}

/** A manual, owner-triggered sync pass — the same `EmailAssignmentService.syncOnce` a scheduled worker would call, just invoked immediately instead of waiting for the next cron tick. */
export async function manualSyncAction(): Promise<{ error?: string }> {
  const ctx = await requireOwnerDb();
  if ("error" in ctx) return ctx;
  try {
    const service = new EmailAssignmentService();
    await service.syncOnce(ctx.db, { ownerId: ctx.owner.id });
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Manual sync failed." };
  }
  revalidatePath("/office/email-assignments");
  return {};
}

const addRepoSchema = z.object({
  fullName: z
    .string()
    .trim()
    .regex(/^[\w.-]+\/[\w.-]+$/, "Enter a repository as owner/name, e.g. ravitejatravelsoul/some-test-repo."),
  purpose: z.string().trim().max(200).optional(),
});

export async function addAuthorizedRepositoryAction(_prevState: { error?: string } | undefined, formData: FormData): Promise<{ error?: string }> {
  const ctx = await requireOwnerDb();
  if ("error" in ctx) return ctx;
  const parsed = addRepoSchema.safeParse({ fullName: formData.get("fullName"), purpose: formData.get("purpose") || undefined });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Enter a valid repository." };

  addAuthorizedRepository(ctx.db, { fullName: parsed.data.fullName, purpose: parsed.data.purpose ?? null, addedBy: ctx.owner.id });
  revalidatePath("/office/email-assignments");
  return {};
}

export async function setRepositoryActiveAction(id: string, active: boolean): Promise<{ error?: string }> {
  const ctx = await requireOwnerDb();
  if ("error" in ctx) return ctx;
  setAuthorizedRepositoryActive(ctx.db, id, active);
  revalidatePath("/office/email-assignments");
  return {};
}
