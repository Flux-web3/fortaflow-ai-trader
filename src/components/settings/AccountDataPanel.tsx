import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Panel } from "@/components/ui/panel";
import {
  loginIsGone,
  type accountDataService,
  type DeletionOutcome,
} from "@/lib/services/accountDataService";

type Service = Pick<
  typeof accountDataService,
  "exportAll" | "deleteAccount" | "hasPassword" | "secondStep" | "signInAgain"
>;

function save(file: Blob, name: string) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function ExportPanel({ service }: { service: Pick<Service, "exportAll"> }) {
  const run = useMutation({
    mutationFn: () => service.exportAll(),
    onSuccess: ({ file, name }) => save(file, name),
  });
  const records = run.data
    ? Object.values(run.data.manifest.tables).reduce((n, t) => n + t.rows, 0)
    : 0;
  return (
    <Panel>
      <p className="type-value text-on-surface-variant">
        One ZIP file with every record held for your account and the images you uploaded, as JSON
        and CSV. It lists what is left out and why. Price files under Personal data are only in this
        browser and are not included.
      </p>
      <Button
        className="mt-3"
        variant="outline"
        disabled={run.isPending}
        onClick={() => run.mutate()}
      >
        {run.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download />}
        {run.isPending ? "Preparing your file…" : "Download my data"}
      </Button>
      <p role="status" className="mt-2 type-meta text-on-surface-variant">
        {run.isSuccess
          ? `Downloaded ${records} records and ${run.data.manifest.uploadedFiles.length} images.`
          : ""}
      </p>
      {run.data && !run.data.manifest.complete ? (
        <p role="alert" className="mt-2 type-meta text-destructive">
          This file is incomplete. FortaFlow holds, or may hold, more about you than it could
          include. README.txt inside lists what is missing.
        </p>
      ) : null}
      {run.isError ? (
        <p role="alert" className="mt-2 type-meta text-destructive">
          {run.error.message} No file was made, because it would have been incomplete. Try again.
        </p>
      ) : null}
    </Panel>
  );
}

/** What each unfinished ending means, and that trying again is safe. */
const GONE_UNCONFIRMED =
  "Your account was deleted, but we could not confirm that every record is gone.";
const CANNOT_FINISH =
  "Nothing was deleted. Some of what we hold about you cannot be removed automatically, so a person has to do it.";
const NOT_DELETED: Record<NonNullable<DeletionOutcome["reason"]>, string> = {
  remote_cleanup_failed:
    "Nothing was deleted. The service that used to connect your MetaTrader account may still hold a copy of your login, and we can no longer remove it from here.",
  storage_failed:
    "Your account was not deleted, because some uploaded images could not be. Try again.",
  auth_delete_failed:
    "Your uploaded images were deleted, but your account was not. Try again to finish.",
  residual_found: GONE_UNCONFIRMED,
  audit_failed: GONE_UNCONFIRMED,
  coverage_unknown: CANNOT_FINISH,
  copies_remain: CANNOT_FINISH,
  records_conflict: CANNOT_FINISH,
  history_unproven:
    "Nothing was deleted, because a person first has to check our records of earlier deletions. Try again later.",
  sessions_failed: "Nothing was deleted, because we could not sign you out everywhere. Try again.",
  record_failed: "Nothing was deleted, because we could not save a record of it. Try again later.",
};

export function DeleteAccountPanel({
  service,
  email,
  returned = false,
  onDeleted,
}: {
  service: Service;
  email: string;
  /** They left this dialog to sign in with Google again, and are back. */
  returned?: boolean;
  /** Called once the login no longer exists, whether or not every record was confirmed gone. */
  onDeleted: (outcome: DeletionOutcome) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [proceed, setProceed] = useState(false);
  useEffect(() => {
    if (returned) setOpen(true);
  }, [returned]);
  const how = useQuery({
    queryKey: ["account-has-password", email],
    queryFn: () => service.hasPassword(),
    enabled: open,
  });
  // Until we know, ask for it: the server refuses an old sign-in either way.
  const needsPassword = how.data !== false;
  const second = useQuery({
    queryKey: ["account-second-step", email],
    queryFn: () => service.secondStep(),
    enabled: open,
  });
  const needsCode = second.data === "totp";
  const again = useMutation({ mutationFn: () => service.signInAgain() });
  const run = useMutation({
    mutationFn: () =>
      service.deleteAccount({
        confirmEmail: typed,
        password: needsPassword ? password : null,
        code: needsCode ? code : undefined,
        proceedWithoutRemote: proceed,
      }),
    onSuccess: async (outcome) => {
      if (loginIsGone(outcome)) await onDeleted(outcome);
    },
    // A code works once.
    onSettled: () => setCode(""),
  });
  const matches =
    typed.trim().toLowerCase() === email.toLowerCase() &&
    email !== "" &&
    (!needsPassword || password !== "") &&
    // Until we know, go on: the server refuses a sign-in without the second step.
    second.data !== "other" &&
    !second.isError &&
    (!needsCode || /^\d{6}$/.test(code.replace(/\s/g, "")));
  const remoteBlocked = run.data?.reason === "remote_cleanup_failed";
  const problem = run.isError
    ? run.error.message
    : run.data?.reason && NOT_DELETED[run.data.reason];

  return (
    <Panel>
      <p className="type-value text-on-surface-variant">
        Deletes your login, strategies, backtests, journal, images, alerts, and connected accounts
        with their stored credentials. This cannot be undone, so download your data first if you
        want to keep it.
      </p>
      <Button className="mt-3" variant="destructive" onClick={() => setOpen(true)}>
        <Trash2 /> Delete my account
      </Button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (run.isPending) return;
          setOpen(next);
          if (!next) {
            setTyped("");
            setPassword("");
            setCode("");
            setProceed(false);
            run.reset();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete your account?</DialogTitle>
            <DialogDescription>
              Everything FortaFlow holds for you is removed permanently, including data kept in this
              browser. Copies in our database provider&rsquo;s backups, if any, expire on its
              schedule.
            </DialogDescription>
          </DialogHeader>
          <ul className="ml-5 list-disc space-y-1 type-meta text-on-surface-variant">
            <li>
              cTrader and exchanges: we delete our keys and tokens, but only you can revoke them at
              the provider. Do that too.
            </li>
            <li>
              Data this account keeps in other browsers stays there until you clear it in each one.
            </li>
            <li>We keep a record that a deletion happened, without your name or email.</li>
          </ul>
          <form
            id="delete-account-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (matches && !run.isPending) run.mutate();
            }}
          >
            <Label htmlFor="confirm-email">
              Type <span className="break-all font-mono">{email}</span> to confirm
            </Label>
            <Input
              id="confirm-email"
              className="mt-1.5"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={typed}
              disabled={run.isPending}
              onChange={(event) => setTyped(event.target.value)}
            />
            {needsPassword ? (
              <>
                <Label htmlFor="confirm-password" className="mt-3 block">
                  Your password
                </Label>
                <Input
                  id="confirm-password"
                  type="password"
                  className="mt-1.5"
                  autoComplete="current-password"
                  value={password}
                  disabled={run.isPending}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </>
            ) : (
              <>
                <p className="mt-3 type-meta text-on-surface-variant">
                  You sign in without a password here. To show that it is you, sign in with Google
                  again and then delete within a few minutes. You come back to this window. You are
                  signed out after each attempt.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-2"
                  disabled={again.isPending || run.isPending}
                  onClick={() => again.mutate()}
                >
                  Sign in with Google again
                </Button>
                {again.isError ? (
                  <p role="alert" className="mt-2 type-meta text-destructive">
                    {again.error.message}
                  </p>
                ) : null}
              </>
            )}
            {needsCode ? (
              <>
                <Label htmlFor="confirm-code" className="mt-3 block">
                  Code from your authenticator app
                </Label>
                <Input
                  id="confirm-code"
                  className="mt-1.5"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  value={code}
                  disabled={run.isPending}
                  onChange={(event) => setCode(event.target.value)}
                />
              </>
            ) : null}
            {second.data === "other" ? (
              <p role="alert" className="mt-3 type-meta text-destructive">
                Your account has a second sign-in step that this page cannot ask for, so it cannot
                be deleted here.
              </p>
            ) : null}
            {second.isError ? (
              <p role="alert" className="mt-3 type-meta text-destructive">
                We could not check how you sign in. Close this window and try again.
              </p>
            ) : null}
          </form>
          {problem ? (
            <p role="alert" className="type-value text-destructive">
              {problem}
              {run.data ? ` Reference: ${run.data.receiptId}` : ""}
            </p>
          ) : null}
          {remoteBlocked ? (
            <label className="flex items-start gap-2.5 type-value text-on-surface">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 shrink-0 accent-destructive"
                checked={proceed}
                onChange={(event) => setProceed(event.target.checked)}
              />
              <span>
                Delete my account anyway. I will change my MetaTrader investor password myself.
              </span>
            </label>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={run.isPending} onClick={() => setOpen(false)}>
              Keep my account
            </Button>
            <Button
              type="submit"
              form="delete-account-form"
              variant="destructive"
              disabled={!matches || run.isPending}
            >
              {run.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {run.isPending ? "Deleting…" : "Delete permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
