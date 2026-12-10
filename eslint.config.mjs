import { FlatCompat } from "@eslint/eslintrc";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const config = [
  {
    // scripts/preview/out holds a generated bundle and a rendered DOM dump; linting
    // compiled output produces noise, not findings.
    ignores: [".next/**", "node_modules/**", "coverage/**", "next-env.d.ts", "scripts/preview/out/**"],
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@next/next/no-img-element": "off",
    },
  },
];

export default config;
