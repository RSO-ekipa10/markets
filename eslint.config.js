import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Dependencies point inward. Domain stays free of frameworks; use cases stay free of adapters and web.
const frameworks = ["fastify", "pg", "pg/*", "jose", "cockatiel", "uuid", "pino", "@nats-io/*"];
const outer = (layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/", "helm/"] },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks.map((name) => ({ name, message: "The domain stays free of frameworks." })),
          patterns: [
            {
              group: [...outer(["usecases", "adapters", "web"]), "**/config.js", "**/main.js"],
              message: "The domain does not import outer layers.",
            },
            { group: ["@nats-io/*", "pg/*"], message: "The domain stays free of frameworks." },
          ],
        },
      ],
    },
  },
  {
    files: ["src/usecases/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks
            .filter((name) => name !== "uuid")
            .map((name) => ({ name, message: "Use cases depend on ports." })),
          patterns: [
            {
              group: [...outer(["adapters", "web"]), "**/config.js", "**/main.js"],
              message: "Use cases import the domain and their ports.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/web/**", "../web", "../../web", "**/main.js"], message: "Adapters do not import web." }] },
      ],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
