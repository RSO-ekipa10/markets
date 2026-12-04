import { describe, expect, it } from "vitest";
import { openapi } from "../support/contracts.js";
import { createHarness } from "../support/harness.js";

const METHODS = ["get", "post", "put", "patch", "delete"];

interface Operation {
  operationId?: string;
  security?: unknown[];
  responses: Record<string, any>;
}

const operations = (): Array<{ path: string; method: string; operation: Operation }> =>
  Object.entries(openapi["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.includes(method))
      .map(([method, operation]) => ({ path, method, operation })),
  );
const isOpen = (operation: Operation): boolean => Array.isArray(operation.security) && operation.security.length === 0;

describe("contracts/openapi.yaml", () => {
  it("lists exactly the routes the application registers", async () => {
    const harness = await createHarness();
    const registered = harness.app.registeredRoutes
      .filter((route) => !["HEAD", "OPTIONS"].includes(route.method))
      .map((route) => `${route.method} ${route.url.replace(/:(\w+)/g, "{$1}")}`)
      .sort();
    const documented = operations()
      .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
      .sort();
    await harness.app.close();

    expect(registered).toHaveLength(6);
    expect(registered).toEqual(documented);
  });

  it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and resolvable references", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\./);
    expect(openapi["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(openapi["security"]).toEqual([{ bearerAuth: [] }]);

    const ids = operations().map(({ operation }) => operation.operationId ?? "");
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    const refs = [...JSON.stringify(openapi).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1] ?? "");
    for (const ref of refs) {
      const target = ref.split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], openapi);
      expect(target, `reference #/${ref}`).toBeDefined();
    }
  });

  it("leaves only the health probes without a security requirement", () => {
    const open = operations().filter(({ operation }) => isOpen(operation)).map(({ path }) => path);
    expect(open.sort()).toEqual(["/health/live", "/health/ready", "/health/startup"]);
  });

  it("documents 503 with a Retry-After header on every authenticated operation, through one shared response", () => {
    const shared = openapi["components"].responses.ServiceUnavailable;
    expect(shared.headers["Retry-After"]).toMatchObject({ schema: { type: "integer" } });
    expect(Object.keys(shared.content)).toEqual(["application/problem+json"]);

    const authenticated = operations().filter(({ operation }) => !isOpen(operation));
    for (const { path, method, operation } of authenticated) {
      expect(operation.responses["503"], `${method} ${path}`).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
    }
    expect(authenticated).toHaveLength(3);
  });

  it("documents the problem+json answer of every error status", () => {
    for (const { method, operation } of operations()) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        const resolved = response.$ref ? openapi["components"].responses[String(response.$ref).split("/").pop() ?? ""] : response;
        expect(Object.keys(resolved.content), `${method} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });

  it("documents Cache-Control on every success answer of the API", () => {
    for (const { path, method, operation } of operations().filter(({ operation }) => !isOpen(operation))) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!status.startsWith("2")) continue;
        expect(response.headers?.["Cache-Control"], `${method} ${path} ${status}`).toEqual({ $ref: "#/components/headers/CacheControl" });
      }
    }
  });
});
