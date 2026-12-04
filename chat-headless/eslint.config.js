import js from "@eslint/js";
import effector from "eslint-plugin-effector";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", ".npm-cache/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true },
    },
    rules: {
      // `any` appears only in layer constraints (`ChatCoreModel<any>`), where the
      // concrete meta type is carried by the model object itself.
      "@typescript-eslint/no-explicit-any": "off",
      // TypeScript owns undefined identifiers; `no-undef` only adds noise here.
      "no-undef": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["**/*.ts"],
    ...effector.flatConfigs.recommended,
  },
  {
    files: ["**/*.ts"],
    ...effector.flatConfigs.scope,
  },
  {
    // Tests observe units with `watch` on purpose; there is no UI to sample into.
    files: ["test/**/*.ts"],
    rules: { "effector/no-watch": "off" },
  },
  {
    files: ["src/factories/**/*.ts", "src/transport/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='watch']",
          message: "watch is for debug adapters; use sample instead",
        },
        {
          selector: "MemberExpression[property.name='getState']",
          message: "pass state through sample source instead of getState",
        },
      ],
    },
  },
);
