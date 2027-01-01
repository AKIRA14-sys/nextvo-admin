/**
 * Problem-Solving Finds is deliberately separate from the normal catalogue taxonomy.
 * These helpers keep that boundary explicit in the editor and in regression tests.
 */

export type ProblemSolvingSubcategory = {
  id: string;
  slug: string;
  name: string;
  active: boolean;
  display_order: number;
};

export type ProductClassificationFields = {
  is_problem_solving: boolean;
  problem_solving_subcategory_id: string;
};

export const DEFAULT_PRODUCT_CLASSIFICATION: ProductClassificationFields = {
  is_problem_solving: false,
  problem_solving_subcategory_id: "",
};

/** Return a fresh object so a form can never mutate the shared default. */
export function initialProductClassification(): ProductClassificationFields {
  return { ...DEFAULT_PRODUCT_CLASSIFICATION };
}

/**
 * Turning the classification off clears only the Problem-Solving relation. Normal
 * category_id/subcategory_id fields are intentionally not present in this operation.
 */
export function withProblemSolvingEnabled(
  current: ProductClassificationFields,
  enabled: boolean,
): ProductClassificationFields {
  return {
    is_problem_solving: enabled,
    problem_solving_subcategory_id: enabled ? current.problem_solving_subcategory_id : "",
  };
}

export function activeProblemSolvingSubcategories<T extends ProblemSolvingSubcategory>(rows: T[]): T[] {
  return rows.filter((row) => row.active);
}

/**
 * Validate the optional classification at the editor boundary.
 *
 * A draft may be Problem-Solving=ON with no subcategory yet. Publishing may not:
 * the database repeats this rule so another Admin write cannot bypass it.
 */
export function getProblemSolvingClassificationError(
  fields: ProductClassificationFields,
  validSubcategoryIds: Iterable<string>,
  publishing: boolean,
): string | null {
  const valid = new Set(validSubcategoryIds);
  if (!fields.is_problem_solving) {
    return fields.problem_solving_subcategory_id
      ? "Turn Problem-Solving Finds off to clear its subcategory, or choose a valid selection."
      : null;
  }
  if (fields.problem_solving_subcategory_id && !valid.has(fields.problem_solving_subcategory_id)) {
    return "Choose an active Problem-Solving subcategory, or turn the classification off.";
  }
  if (publishing && !fields.problem_solving_subcategory_id) {
    return "Choose a Problem-Solving subcategory before publishing. You can save a draft without one.";
  }
  return null;
}

/** Database-shaped values for the existing product-save RPC. */
export function problemSolvingRpcFields(fields: ProductClassificationFields): {
  is_problem_solving: boolean;
  problem_solving_subcategory_id: string | null;
} {
  return {
    is_problem_solving: fields.is_problem_solving,
    problem_solving_subcategory_id: fields.is_problem_solving ? fields.problem_solving_subcategory_id || null : null,
  };
}
