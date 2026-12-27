import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2025, sourceType: "module" },
    rules: {
      eqeqeq: "error",
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "prefer-const": "error",
    },
  },
  {
    files: ["src/**", "bin/**", "demo/**", "scripts/**", "test/**", "*.js"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["extension/**", "test/browser/**"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.webextensions },
    },
  },
];
