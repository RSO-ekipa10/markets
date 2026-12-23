import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_RUNTIME_SETTINGS, RUNTIME_KEYS, loadConfig, parseRuntimeFile } from "../src/config.js";

// A chart that shuts tenants out is still a valid chart, so neither helm lint nor kubeconform would say a word.

const chartFile = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

const values = parse(chartFile("values.yaml")) as { env: Record<string, string>; networkPolicy: { internal: { allowedApps: string[] } } };

describe("the way of tenants to the internal API", () => {
  it("is open in the network policy, for the Pods named in allowedApps and on the port of the service", () => {
    expect(values.networkPolicy.internal.allowedApps).toEqual(["tenants"]);

    const [ingress = ""] = /^ {2}ingress:\n[^]*?(?=^ {2}egress:)/m.exec(chartFile("templates/networkpolicy.yaml")) ?? [];
    expect(ingress).toMatch(/- podSelector:\s+matchExpressions:\s+- key: app\.kubernetes\.io\/name\s+operator: In\s+values:\s+\{\{- toYaml \$policy\.internal\.allowedApps/);
    expect(ingress).toMatch(/ports:\s+- port: http\s/);
  });

  it("cannot be left without a caller: Kubernetes refuses the operator In with an empty list", () => {
    const schema = JSON.parse(chartFile("values.schema.json")) as Record<string, any>;
    expect(schema.properties.networkPolicy.required).toContain("internal");
    expect(schema.properties.networkPolicy.properties.internal).toMatchObject({ required: ["allowedApps"], properties: { allowedApps: { minItems: 1 } } });
  });

  it("is open to the same client in the chart and in the service's default", () => {
    expect(values.env.INTERNAL_AUTH_TENANTS_CLIENT_ID).toBe(loadConfig({ APP_ENV: "local" }).auth.tenantsClientId);
  });
});

describe("the runtime file the chart writes", () => {
  const schema = JSON.parse(chartFile("values.schema.json")) as Record<string, any>;

  it("has the keys the service reads, in the schema and in the list of what env may not set", () => {
    expect(Object.keys(schema.properties.runtime.properties).sort()).toEqual([...RUNTIME_KEYS].sort());
    expect(schema.properties.env.propertyNames.not.enum).toEqual(expect.arrayContaining([...RUNTIME_KEYS]));
  });

  it.each(["values.yaml", "values-prod.yaml"])("sets every one of them in %s, to what the service accepts and has as its default", (file) => {
    const { runtime } = parse(chartFile(file)) as { runtime: Record<string, string> };
    const content = Object.entries(runtime).map(([key, value]) => `${key}=${value}`).join("\n");

    expect(Object.keys(runtime).sort()).toEqual([...RUNTIME_KEYS].sort());
    expect(parseRuntimeFile(content, DEFAULT_RUNTIME_SETTINGS, [], DEFAULT_RUNTIME_SETTINGS)).toEqual({
      settings: DEFAULT_RUNTIME_SETTINGS,
      problems: [],
      autoCloseFailedClosed: false,
    });
  });
});
