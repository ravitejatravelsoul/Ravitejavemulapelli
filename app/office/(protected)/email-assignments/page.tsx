import type { Metadata } from "next";
import { getAppDatabase } from "@/lib/ai-office/db/client";
import { getOrCreateMailboxState } from "@/lib/ai-office/domain/mailbox-config";
import { listAuthorizedRepositories } from "@/lib/ai-office/domain/authorized-repositories";
import { listRecentEmailMessages, listRecentEmailAssignments, listRecentEmailNotifications } from "@/lib/ai-office/domain/office-emails";
import { isGmailConfigured, getConfiguredMailboxAddress } from "@/lib/ai-office/email/provider-factory";
import { AUTHORIZED_SENDER_ADDRESS } from "@/lib/ai-office/email/sender-authentication";
import { isRemoteExecutionMode } from "@/lib/ai-office/remote/execution-mode";
import { GlassCard } from "@/components/common/glass-card";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ai-office/action-button";
import { AddAuthorizedRepositoryForm } from "@/components/ai-office/email/add-authorized-repository-form";
import { LocalOnlyNotice } from "@/components/ai-office/shell/local-only-notice";
import { pauseMailboxAction, resumeMailboxAction, manualSyncAction, setRepositoryActiveAction } from "@/app/office/actions/email-assignments";
import Link from "next/link";

export const metadata: Metadata = { title: "Email Assignments" };

const ASSIGNMENT_STATUS_VARIANT: Record<string, "default" | "secondary" | "outline" | "destructive"> = {
  PENDING: "outline",
  ACCEPTED: "secondary",
  IN_PROGRESS: "default",
  BLOCKED: "destructive",
  COMPLETED: "secondary",
  REJECTED: "destructive",
  CANCELLED: "outline",
};

/**
 * Email Assignment Center (spec §10) — mirrors Communications'
 * honest-status-badge convention exactly: a mailbox with no real Gmail
 * credentials says "Not configured" rather than pretending to be ready,
 * and every row here (messages/assignments/notifications) is a real
 * persisted record from the actual pipeline (email-assignment-
 * service.ts), never a mock-up.
 */
export default async function EmailAssignmentsPage() {
  if (isRemoteExecutionMode()) {
    return (
      <LocalOnlyNotice
        title="Email Assignments"
        reason="The mailbox's durable state (state/mailbox.json) lives in the runtime repository and is driven by its own scheduled workflow — this app's local database has nothing to show here in Remote Mode."
      />
    );
  }

  const db = getAppDatabase();
  const mailboxState = getOrCreateMailboxState(db);
  const repositories = listAuthorizedRepositories(db);
  const messages = listRecentEmailMessages(db, 30);
  const assignments = listRecentEmailAssignments(db, 30);
  const notifications = listRecentEmailNotifications(db, 30);
  const gmailConfigured = isGmailConfigured();
  const mailboxAddress = getConfiguredMailboxAddress();

  const received = messages.length;
  const accepted = messages.filter((m) => m.processingStatus === "ASSIGNED").length;
  const rejected = messages.filter((m) => m.processingStatus === "REJECTED_SENDER").length;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">Email Assignments</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Send a short idea by email and the Office turns it into a real, planned project automatically.
        </p>
      </div>

      <GlassCard>
        <h2 className="text-sm font-semibold tracking-tight">Mailbox</h2>
        <div className="mt-3 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/50 p-3">
            <span className="font-mono text-xs">{mailboxAddress}</span>
            <Badge variant={gmailConfigured ? "secondary" : "destructive"} className="ml-auto font-mono text-[0.6rem] uppercase">
              {gmailConfigured ? "Ready" : "Not configured"}
            </Badge>
            <p className="w-full text-xs text-muted-foreground">
              Authorized sender: <span className="font-mono">{AUTHORIZED_SENDER_ADDRESS}</span> only — every other sender is rejected
              regardless of what the message claims.{" "}
              {gmailConfigured
                ? "Real Gmail credentials are configured."
                : "Set EMAIL_PROVIDER=gmail and the GMAIL_OAUTH_* credentials to enable — until then, this page reflects the mock provider used for automated testing only."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border/50 p-3 text-xs">
            <span>
              Automation:{" "}
              <Badge variant={mailboxState.enabled ? "default" : "outline"} className="font-mono text-[0.6rem] uppercase">
                {mailboxState.enabled ? "Enabled" : "Paused"}
              </Badge>
            </span>
            <span className="text-muted-foreground">
              Last sync: {mailboxState.lastSyncAt ? new Date(mailboxState.lastSyncAt).toLocaleString() : "never"}
              {mailboxState.lastSyncStatus ? ` (${mailboxState.lastSyncStatus})` : ""}
            </span>
            <div className="ml-auto flex gap-2">
              <ActionButton action={manualSyncAction} variant="outline" size="sm" successMessage="Sync complete.">
                Sync now
              </ActionButton>
              {mailboxState.enabled ? (
                <ActionButton action={pauseMailboxAction} variant="outline" size="sm" successMessage="Mailbox intake paused.">
                  Pause intake
                </ActionButton>
              ) : (
                <ActionButton action={resumeMailboxAction} variant="outline" size="sm" successMessage="Mailbox intake resumed.">
                  Resume intake
                </ActionButton>
              )}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 text-center text-xs">
            <div className="rounded-lg border border-border/50 p-2">
              <p className="text-lg font-semibold">{received}</p>
              <p className="text-muted-foreground">Received</p>
            </div>
            <div className="rounded-lg border border-border/50 p-2">
              <p className="text-lg font-semibold">{accepted}</p>
              <p className="text-muted-foreground">Accepted</p>
            </div>
            <div className="rounded-lg border border-border/50 p-2">
              <p className="text-lg font-semibold">{rejected}</p>
              <p className="text-muted-foreground">Rejected</p>
            </div>
          </div>
        </div>
      </GlassCard>

      <GlassCard>
        <h2 className="text-sm font-semibold tracking-tight">Authorized repositories</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          An email naming a repository not listed here is held for clarification, never guessed.
        </p>
        <div className="mt-3">
          <AddAuthorizedRepositoryForm />
        </div>
        <ul className="mt-4 flex flex-col gap-2 text-xs">
          {repositories.length === 0 && <li className="text-muted-foreground">No authorized repositories yet.</li>}
          {repositories.map((r) => (
            <li key={r.id} className="flex items-center gap-2 border-b border-border/40 pb-2 last:border-0">
              <span className="font-mono">{r.fullName}</span>
              {r.purpose && <span className="text-muted-foreground">— {r.purpose}</span>}
              <Badge variant={r.active ? "secondary" : "outline"} className="ml-auto font-mono text-[0.55rem] uppercase">
                {r.active ? "Active" : "Disabled"}
              </Badge>
              <ActionButton
                action={setRepositoryActiveAction.bind(null, r.id, !r.active)}
                variant="outline"
                size="sm"
                successMessage={r.active ? "Repository disabled." : "Repository enabled."}
              >
                {r.active ? "Disable" : "Enable"}
              </ActionButton>
            </li>
          ))}
        </ul>
      </GlassCard>

      <GlassCard>
        <h2 className="text-sm font-semibold tracking-tight">Assignments</h2>
        <ul className="mt-3 flex flex-col gap-2 text-xs">
          {assignments.length === 0 && <li className="text-muted-foreground">No email assignments yet.</li>}
          {assignments.map((a) => (
            <li key={a.id} className="flex flex-col gap-1 border-b border-border/40 pb-2 last:border-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-mono text-[0.55rem] uppercase">
                  {a.kind.replace(/_/g, " ")}
                </Badge>
                <Badge variant={ASSIGNMENT_STATUS_VARIANT[a.status] ?? "outline"} className="font-mono text-[0.55rem] uppercase">
                  {a.status}
                </Badge>
                {a.projectId && (
                  <Link href={`/office/projects/${a.projectId}`} className="text-primary underline-offset-2 hover:underline">
                    Open project
                  </Link>
                )}
              </div>
              {a.targetRepositoryFullName && <p className="font-mono text-muted-foreground">{a.targetRepositoryFullName}</p>}
              {a.blockedReason && <p className="text-destructive">{a.blockedReason}</p>}
              <p className="text-muted-foreground">{a.extractedRequirements.slice(0, 200)}</p>
            </li>
          ))}
        </ul>
      </GlassCard>

      <GlassCard>
        <h2 className="text-sm font-semibold tracking-tight">Notification history</h2>
        <ul className="mt-3 flex flex-col gap-2 text-xs">
          {notifications.length === 0 && <li className="text-muted-foreground">No notifications sent yet.</li>}
          {notifications.map((n) => (
            <li key={n.id} className="flex items-center gap-2 border-b border-border/40 pb-2 last:border-0">
              <Badge variant="outline" className="font-mono text-[0.55rem] uppercase">
                {n.kind.replace(/_/g, " ")}
              </Badge>
              <Badge variant={n.status === "SENT" ? "secondary" : n.status === "FAILED" ? "destructive" : "outline"} className="font-mono text-[0.55rem] uppercase">
                {n.status}
              </Badge>
              <span className="truncate text-muted-foreground">{n.body}</span>
            </li>
          ))}
        </ul>
      </GlassCard>
    </div>
  );
}
