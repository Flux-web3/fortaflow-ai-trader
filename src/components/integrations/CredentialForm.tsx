import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { AuthField, PublicDescriptor } from "@/lib/types";

/**
 * Steps 4 and 5: enter credentials, and validate them.
 *
 * THE SECURITY DESIGN OF THIS FILE, WHICH IS THE POINT OF IT
 *
 * The rule is that a credential the trader types reaches `integrationService.connect`
 * and goes nowhere else. Not into React state, not into a query cache, not into
 * localStorage, not into a URL, not into a log, and it is never echoed back for
 * display. Meeting that with ordinary controlled inputs is not possible: a controlled
 * input puts the secret in component state by definition, and from there it is in the
 * React tree, in every re-render, and in a devtools inspection.
 *
 * So the inputs here are UNCONTROLLED. Values live only in the DOM nodes, are read
 * once inside the submit handler, are handed to the service, and the nodes are wiped.
 * What state does track is `filled` — one boolean per field, so the submit button can
 * be disabled until the required fields have something in them. A boolean cannot leak
 * a key.
 *
 * Consequences worth stating because they look like omissions:
 * - `onSubmit` calls `preventDefault` and the form has no `action`, so a stray Enter
 *   can never turn these fields into a query string in the address bar.
 * - `autoComplete="off"` everywhere, so a browser password manager does not offer to
 *   store an exchange API secret it will later autofill into some other site's form.
 * - Nothing is logged on the failure path. `console.error(error)` in a catch block
 *   here would be enough, on some providers, to put the key in a browser console.
 * - There is no "show" toggle on the secret fields. It would be convenient, and it
 *   would also mean a screen-shared or recorded window contains a live API secret.
 *
 * WHY THE FIELDS ARE NOT ALWAYS CLEARED ON FAILURE
 * On success, and on a rejection that means the credential itself is wrong, the fields
 * are wiped. On a retryable failure — the exchange is down, we were rate limited —
 * they are left alone, because making someone re-paste a 64-character secret to
 * retry something that was never their fault is how people start keeping keys in a
 * text file.
 */
export function CredentialForm({
  provider,
  submitting,
  onSubmit,
  footer,
}: {
  provider: PublicDescriptor;
  submitting: boolean;
  /**
   * Receives the typed values exactly once.
   *
   * Resolve `true` to have the fields wiped (the credential was accepted, or it was
   * rejected as wrong and has to be retyped anyway); resolve `false` to leave them
   * for a retry. The caller must not retain the object it is handed.
   */
  onSubmit: (values: { credentials: Record<string, string>; label: string }) => Promise<boolean>;
  footer?: ReactNode;
}) {
  const fields = provider.authFields;
  const nodes = useRef(new Map<string, HTMLInputElement | HTMLSelectElement>());
  const labelNode = useRef<HTMLInputElement | null>(null);
  const [filled, setFilled] = useState<Record<string, boolean>>({});

  const register = useCallback(
    (name: string) => (node: HTMLInputElement | HTMLSelectElement | null) => {
      if (node) nodes.current.set(name, node);
      else nodes.current.delete(name);
    },
    [],
  );

  /** Tracks presence, never content. */
  const noteFilled = useCallback((name: string, value: string) => {
    setFilled((prev) => {
      const next = value.trim().length > 0;
      return prev[name] === next ? prev : { ...prev, [name]: next };
    });
  }, []);

  const ready = fields.every((field) => !field.required || filled[field.name] === true);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting) return;

    const credentials: Record<string, string> = {};
    for (const field of fields) {
      const node = nodes.current.get(field.name);
      const value = node?.value ?? "";
      if (value) credentials[field.name] = value;
    }

    const clear = await onSubmit({ credentials, label: labelNode.current?.value.trim() ?? "" });

    // Whatever happens, this scope is the end of the credential's life in the client.
    for (const key of Object.keys(credentials)) delete credentials[key];

    if (clear) {
      for (const node of nodes.current.values()) node.value = "";
      setFilled({});
    }
  }

  return (
    <form onSubmit={handleSubmit} autoComplete="off" className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((field) => (
          <CredentialField
            key={field.name}
            field={field}
            register={register}
            onValue={noteFilled}
            disabled={submitting}
          />
        ))}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="connection-label">Name this connection (optional)</Label>
          <Input
            id="connection-label"
            ref={labelNode}
            placeholder={provider.name}
            autoComplete="off"
            disabled={submitting}
          />
          <p className="text-[11px] text-on-surface-variant">
            Only for your own reference in FortaFlow.
          </p>
        </div>
      </div>

      {footer}

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!ready || submitting}>
          {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          {submitting ? "Checking your credentials…" : "Validate and connect"}
        </Button>
        <p className="text-[11px] text-on-surface-variant">
          Checked with {provider.name} before anything is saved.
        </p>
      </div>
    </form>
  );
}

/**
 * One generated field.
 *
 * `select` is a native element rather than the Radix one from `ui/select.tsx` on
 * purpose: Radix's Select is controlled, and a controlled value is the one thing this
 * form is built to avoid. The choice a select carries is never a secret — a Coinbase
 * portfolio, a Kraken environment — but having one field in state and the rest out of
 * it is exactly the kind of asymmetry someone later "tidies up" in the wrong
 * direction.
 */
function CredentialField({
  field,
  register,
  onValue,
  disabled,
}: {
  field: AuthField;
  register: (name: string) => (node: HTMLInputElement | HTMLSelectElement | null) => void;
  onValue: (name: string, value: string) => void;
  disabled: boolean;
}) {
  const id = `cred-${field.name}`;
  const secret = field.type === "password";

  return (
    <div className={cn("flex flex-col gap-1.5", field.type === "select" && "sm:col-span-2")}>
      <Label htmlFor={id}>
        {field.label}
        {field.required ? null : (
          <span className="ml-1.5 font-normal text-on-surface-variant">(optional)</span>
        )}
      </Label>

      {field.type === "select" ? (
        <select
          id={id}
          ref={register(field.name)}
          disabled={disabled}
          defaultValue=""
          onChange={(e) => onValue(field.name, e.target.value)}
          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <option value="" disabled>
            Choose…
          </option>
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <Input
          id={id}
          ref={register(field.name)}
          type={secret ? "password" : "text"}
          disabled={disabled}
          onChange={(e) => onValue(field.name, e.target.value)}
          // "off" on both, and no name attribute a manager can recognise. An exchange
          // API secret saved as a website password is a secret in a sync service.
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={secret ? "••••••••••••" : undefined}
        />
      )}

      {field.help ? (
        <p className="text-[11px] leading-relaxed text-on-surface-variant">{field.help}</p>
      ) : null}
      {secret ? (
        <p className="text-[11px] text-on-surface-variant">
          Sent straight to FortaFlow's server, encrypted there, and never shown again.
        </p>
      ) : null}
    </div>
  );
}
