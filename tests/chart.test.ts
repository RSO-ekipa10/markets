import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "../src/config.js";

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
