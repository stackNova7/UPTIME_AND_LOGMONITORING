import { Label } from "@/components/ui/label";

/** Visible label, optional hint, and a slot where the error replaces the hint. */
export function FormField({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-msg`} role="alert" className="text-sm text-[var(--bad-text)]">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-msg`} className="text-sm text-[var(--ink-2)]">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
