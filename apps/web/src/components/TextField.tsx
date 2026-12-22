import type { InputHTMLAttributes, ReactNode } from "react";

type TextFieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "onChange" | "value" | "className"
> & {
  label: ReactNode;
  hint?: ReactNode;
  value: string | number;
  onChange: (value: string) => void;
  mono?: boolean;
};

/** A text box with its label. */
export function TextField({ label, hint, value, onChange, mono, ...input }: TextFieldProps) {
  return (
    <label className="block min-w-0">
      <span className="field-label">{label}</span>
      <input
        type="text"
        {...input}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`field-input w-full rounded-[8px] px-3.5 py-2 text-[14px] ${
          mono ? "font-mono" : ""
        }`}
      />
      {hint && <span className="mt-1.5 block text-[13px] text-muted">{hint}</span>}
    </label>
  );
}
