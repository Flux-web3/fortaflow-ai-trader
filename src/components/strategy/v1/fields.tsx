import { useId, type ReactNode } from "react";

/**
 * Small native form controls for the V1 builders. Native <select> on purpose: the stage
 * editors render many of them, they must work with the keyboard and screen readers without
 * extra wiring, and they are what browser automation drives most reliably.
 */
const control =
  "h-9 rounded-md border border-outline-variant bg-surface-container-lowest px-2.5 text-[13px] text-on-surface transition-colors hover:border-outline focus:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";

export function Field({
  label,
  hint,
  children,
  id,
}: {
  label: string;
  hint?: string;
  children: (id: string) => ReactNode;
  id?: string;
}) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={fid} className="type-meta font-medium text-on-surface-variant">
        {label}
      </label>
      {children(fid)}
      {hint ? <p className="type-meta text-on-surface-variant">{hint}</p> : null}
    </div>
  );
}

export function NativeSelect<T extends string>({
  id,
  value,
  options,
  onChange,
  label,
  placeholder,
  disabled,
}: {
  id?: string;
  value: T | "";
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <select
      id={id}
      aria-label={label}
      className={control}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {placeholder !== undefined ? (
        <option value="" disabled>
          {placeholder}
        </option>
      ) : null}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function NumberInput({
  id,
  value,
  onChange,
  min,
  max,
  step,
  label,
}: {
  id?: string;
  value: number | null;
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
}) {
  return (
    <input
      id={id}
      aria-label={label}
      type="number"
      inputMode="decimal"
      className={`${control} w-28`}
      value={value ?? ""}
      min={min}
      max={max}
      step={step}
      onChange={(e) => {
        const raw = e.target.value;
        // An empty box is "not stated", never zero.
        onChange(raw === "" ? null : Number(raw));
      }}
    />
  );
}

export function TextInput({
  id,
  value,
  onChange,
  placeholder,
  label,
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  label?: string;
}) {
  return (
    <input
      id={id}
      aria-label={label}
      type="text"
      className={`${control} w-full`}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export const TIMEFRAME_OPTIONS = [
  { value: "M1", label: "1 minute (M1)" },
  { value: "M5", label: "5 minutes (M5)" },
  { value: "M15", label: "15 minutes (M15)" },
  { value: "M30", label: "30 minutes (M30)" },
  { value: "H1", label: "1 hour (H1)" },
  { value: "H4", label: "4 hours (H4)" },
  { value: "D1", label: "1 day (D1)" },
  { value: "W1", label: "1 week (W1)" },
] as const;
