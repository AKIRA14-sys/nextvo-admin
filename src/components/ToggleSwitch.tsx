"use client";

/**
 * Accessible ON/OFF switch.
 *
 * A real checkbox underneath, styled as a switch: it keeps Space/Enter handling, focus
 * rings and screen-reader semantics for free, which a div with a click handler does not.
 */
export function ToggleSwitch({
  checked,
  onChange,
  label,
  description,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  id?: string;
}) {
  const inputId = id ?? `toggle-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div className="toggle-row">
      <div className="toggle-text">
        <label htmlFor={inputId}>{label}</label>
        {description ? <p className="field-note">{description}</p> : null}
      </div>
      <input
        id={inputId}
        className="toggle-input"
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </div>
  );
}
