"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { addAuthorizedRepositoryAction } from "@/app/office/actions/email-assignments";

const initialState: { error?: string } = {};

/** Owner-only: adds a repository to the allowlist an email may target for an "existing project enhancement" (spec §4.5) — an unlisted repository can never be resolved automatically, by design. */
export function AddAuthorizedRepositoryForm() {
  const [state, formAction, isPending] = useActionState(addAuthorizedRepositoryAction, initialState);

  return (
    <form action={formAction} className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <div className="flex-1">
        <Label htmlFor="fullName" className="text-xs">
          Repository (owner/name)
        </Label>
        <Input id="fullName" name="fullName" placeholder="ravitejatravelsoul/some-test-repo" required className="mt-1" />
      </div>
      <div className="flex-1">
        <Label htmlFor="purpose" className="text-xs">
          Purpose (optional)
        </Label>
        <Input id="purpose" name="purpose" placeholder="Acceptance test target" className="mt-1" />
      </div>
      <Button type="submit" disabled={isPending} size="sm">
        {isPending ? "Adding…" : "Add repository"}
      </Button>
      {state?.error && <p className="text-xs text-destructive sm:basis-full">{state.error}</p>}
    </form>
  );
}
