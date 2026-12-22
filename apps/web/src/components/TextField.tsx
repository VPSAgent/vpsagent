import type { InputHTMLAttributes, ReactNode } from "react";

type TextFieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "onChange" | "value" | "className"
> & {
  label: ReactNode;
  value: string | number;
  onChange: (value: string) => void;
  mono?: boolean;
};

/** A text box with its label. */
export function TextField({ label, value, onChange, mono, ...input }: TextFieldProps) {
  return (
    <label className="block min-w-0 space-y-1 text-xs">
      <span className="text-muted">{label}</span>
      <input
        type="text"
        {...input}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg ${
          mono ? "font-mono" : ""
        }`}
      />
    </label>
  );
}
