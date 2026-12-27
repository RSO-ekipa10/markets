import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Dependencies point inward: the domain knows no framework, use cases know no adapter, and adapters know no web layer.
const FRAMEWORKS = ["fastify", "jose", "uuid", "pino", "cockatiel", "pg", "@nats-io/jetstream", "@nats-io/transport-node"];
// Whole names only go into `paths`, so a family of packages is a pattern.
const FRAMEWORK_FAMILIES = ["@opentelemetry/*"];
const ENTRY_POINTS = ["**/config.js", "**/main.js"];

/** Import patterns that reach into the given layers, however deep the importing file sits. */
const reaching = (...layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

/** A rule set for the files of one layer: banned packages plus banned import paths. */
const layer = (glob, { packages = [], packageMessage, groups, message }) => ({
  files: [glob],
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: packages.map((name) => ({ name, message: packageMessage })),
        patterns: [{ group: groups, message }, ...(packages.length > 0 ? [{ group: FRAMEWORK_FAMILIES, message: packageMessage }] : [])],
      },
    ],
  },
});

const turnedOff = (...rules) => Object.fromEntries(rules.map((rule) => [`@typescript-eslint/${rule}`, "off"]));

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/", "helm/"] },
  { files: ["**/*.js"], extends: [js.configs.recommended] },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  layer("src/domain/**/*.ts", {
    packages: FRAMEWORKS,
    packageMessage: "The domain stays free of frameworks.",
    groups: [...reaching("usecases", "adapters", "web"), ...ENTRY_POINTS],
    message: "The domain does not import outer layers.",
  }),
  layer("src/usecases/**/*.ts", {
    // Identifiers come from uuid.
    packages: FRAMEWORKS.filter((name) => name !== "uuid"),
    packageMessage: "Use cases depend on ports.",
    groups: [...reaching("adapters", "web"), ...ENTRY_POINTS],
    message: "Use cases import the domain and their ports.",
  }),
  layer("src/adapters/**/*.ts", {
    groups: [...reaching("web"), "**/main.js"],
    message: "Adapters do not import web.",
  }),
  {
    files: ["tests/**/*.ts"],
    rules: turnedOff("no-unsafe-assignment", "no-unsafe-member-access", "no-unsafe-argument", "no-unsafe-call", "no-unsafe-return", "no-explicit-any"),
  },
);
