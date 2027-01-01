"use client";

import { ShieldCheck } from "lucide-react";
import {
  activeProblemSolvingSubcategories,
  withProblemSolvingEnabled,
  type ProblemSolvingSubcategory,
  type ProductClassificationFields,
} from "@/lib/product-classification";

export function ProductClassificationPanel({
  rows,
  value,
  onChange,
  disabled,
}: {
  rows: ProblemSolvingSubcategory[];
  value: ProductClassificationFields;
  onChange: (next: ProductClassificationFields) => void;
  disabled: boolean;
}) {
  const options = activeProblemSolvingSubcategories(rows);
  return (
    <section className="card">
      <div className="section-title">
        <div>
          <h2>Product Classification</h2>
          <small>Optional Problem-Solving Finds classification</small>
        </div>
        <ShieldCheck size={18} aria-hidden="true" />
      </div>
      <p className="helper">
        Problem-Solving Finds is separate from the normal Department and Subcategory. It never replaces or duplicates
        the product&apos;s regular catalogue classification.
      </p>
      <div className="stack" style={{ marginTop: 14 }}>
        <label className="checkbox" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <input
            type="checkbox"
            checked={value.is_problem_solving}
            disabled={disabled}
            onChange={(event) => onChange(withProblemSolvingEnabled(value, event.target.checked))}
          />
          <span style={{ fontWeight: 600 }}>Problem-Solving Finds</span>
        </label>
        <div className="field">
          <label htmlFor="problem-solving-subcategory">Problem-Solving subcategory</label>
          <select
            id="problem-solving-subcategory"
            className="select"
            value={value.is_problem_solving ? value.problem_solving_subcategory_id : ""}
            disabled={disabled || !value.is_problem_solving}
            onChange={(event) =>
              onChange({
                ...value,
                problem_solving_subcategory_id: event.target.value,
              })
            }
          >
            <option value="">Choose a Problem-Solving subcategory</option>
            {options.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
          <span className="field-note">
            {value.is_problem_solving
              ? "Required before publishing. A draft can be saved without a selection; turn the classification off to clear it."
              : "Off. The selector is hidden from use and its saved selection is cleared when you save."}
          </span>
        </div>
        <span className="field-note">
          Imported and AI-extracted products start with this classification off. Review and explicitly classify them in
          this editor; extraction never publishes or classifies a product automatically.
        </span>
      </div>
    </section>
  );
}
