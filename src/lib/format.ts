export const currency = (value: number, opts: { sign?: boolean } = {}) => {
  const formatted = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  if (!opts.sign) return value < 0 ? `-${formatted}` : formatted;
  return `${value < 0 ? "-" : "+"}${formatted}`;
};

export const compactCurrency = (value: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);

export const percent = (value: number, opts: { sign?: boolean; digits?: number } = {}) => {
  const digits = opts.digits ?? 1;
  const body = `${Math.abs(value).toFixed(digits)}%`;
  if (!opts.sign) return value < 0 ? `-${body}` : body;
  return `${value < 0 ? "-" : "+"}${body}`;
};

export const rMultiple = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(1)}R`;

export const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

export const timeOnly = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });

export const toneFor = (value: number) =>
  value > 0 ? "text-secondary" : value < 0 ? "text-destructive" : "text-on-surface";
