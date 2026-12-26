import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_RUNTIME_SETTINGS, RUNTIME_KEYS, loadConfig, parseRuntimeFile } from "../src/config.js";

// A chart that shuts tenants out is still a valid chart, so neither helm lint nor kubeconform would say a word.

const chartFile = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

const values = parse(chartFile("values.yaml")) as {
  service: { port: number };
  metrics: { port: number };
  env: Record<string, string>;
  networkPolicy: { internal: { allowedApps: string[] }; metrics: { namespace: string } };
};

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

// Without any one of these the chart still renders, and Prometheus silently scrapes nothing.
describe("the metrics port", () => {
  const deployment = chartFile("templates/deployment.yaml");
  const configmap = chartFile("templates/configmap.yaml");
  const schema = JSON.parse(chartFile("values.schema.json")) as Record<string, any>;

  it("is 9464, apart from the API port, and one value for the container, the annotations and the service", () => {
    expect(values.metrics.port).toBe(9464);
    expect(values.service.port).not.toBe(9464);
    expect(deployment).toMatch(/- containerPort: \{\{ \.Values\.metrics\.port \}\}\s+name: metrics\s/);
    expect(deployment).toMatch(/prometheus\.io\/scrape: "true"\s+prometheus\.io\/port: \{\{ quote \.Values\.metrics\.port \}\}\s+prometheus\.io\/path: \/metrics\s/);
    expect(configmap).toMatch(/METRICS_PORT: \{\{ quote \.Values\.metrics\.port \}\}/);
  });

  it("cannot be set twice or to the API port", () => {
    expect(configmap).toMatch(/if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\s+\{\{- fail /);
    expect(schema.properties.env.propertyNames.not.enum).toContain("METRICS_PORT");
    expect(new RegExp(schema.properties.podAnnotations.propertyNames.not.pattern).test("prometheus.io/port")).toBe(true);
  });

  it("is open in the network policy to the namespace monitoring only, and stays out of the Service", () => {
    expect(values.networkPolicy.metrics.namespace).toBe("monitoring");
    expect(chartFile("templates/networkpolicy.yaml")).toMatch(
      /- from:\s+- namespaceSelector:\s+matchLabels:\s+kubernetes\.io\/metadata\.name: \{\{ quote \$policy\.metrics\.namespace \}\}\s+ports:\s+- port: metrics\s/,
    );
    expect(chartFile("templates/service.yaml")).not.toContain("metrics");
  });
});

describe("two replicas", () => {
  const schema = JSON.parse(chartFile("values.schema.json")) as Record<string, any>;

  it("run in prod, and one by default", () => {
    expect(parse(chartFile("values-prod.yaml"))).toMatchObject({ replicaCount: 2 });
    expect(parse(chartFile("values.yaml"))).toMatchObject({ replicaCount: 1 });
  });

  it("stay within the 10 connections of the database role, also during a rollout, which starts no third Pod", () => {
    expect(schema.properties.replicaCount).toMatchObject({ minimum: 1, maximum: 2 });
    expect(schema.properties.replicaCount.maximum * Number(values.env.DATABASE_POOL_MAX)).toBeLessThanOrEqual(10);
    expect(chartFile("templates/deployment.yaml")).toMatch(/^ {2}strategy:\n {4}type: RollingUpdate\n {4}rollingUpdate:\n(?: +#.*\n)* {6}maxSurge: 0\n {6}maxUnavailable: 1\n/m);
  });

  it("keep one Pod through a node drain, with a budget that a single replica does not get", () => {
    const budget = chartFile("templates/pdb.yaml");
    expect(budget).toMatch(/\{\{- if gt \(int \.Values\.replicaCount\) 1 \}\}\napiVersion: policy\/v1\nkind: PodDisruptionBudget\n[^]*\{\{- end \}\}\n$/);
    expect(budget).toMatch(/\n {2}minAvailable: 1\n {2}selector:\n {4}matchLabels:\n {6}\{\{- include "markets\.matchLabels" \. \| nindent 6 \}\}\n/);
    // The Pod of the smoke test serves nothing, so it must not count as the one that stays.
    expect(budget).toMatch(/\n {4}matchExpressions:\n {6}- key: app\.kubernetes\.io\/component\n {8}operator: NotIn\n {8}values: \[smoke-test\]\n/);
  });
});

describe("the Secret as files", () => {
  const deployment = chartFile("templates/deployment.yaml");
  const schema = JSON.parse(chartFile("values.schema.json")) as Record<string, any>;

  it("is no part of the environment: only the ConfigMap is, and the place of the files", () => {
    expect(deployment).not.toMatch(/secretRef|secretKeyRef/);
    expect(deployment).toMatch(/^ {10}envFrom:\n {12}- configMapRef:\n {16}name: .*\n {10}env:\n {12}- name: SECRETS_DIR\n {14}value: \/run\/secrets\/app\n {10}\{\{- range/m);
  });

  it("is a volume of the Secret that existingSecret names, may be missing, and is closed to all but its owner and group", () => {
    const [, volume = ""] = /^ {8}- name: app-secrets\n {10}secret:\n([^]*?)^ {6}containers:/m.exec(deployment) ?? [];
    const lines = volume.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    expect(lines).toEqual(["secretName: {{ .Values.existingSecret }}", "optional: true", "defaultMode: 0400"]);
    // The files are root's: the kubelet gives them to the group the service runs as.
    expect(deployment).toMatch(/^ {8}fsGroup: 1000$/m);
    expect(deployment).toMatch(/^ {8}runAsGroup: 1000$/m);
  });

  it("is mounted read-only where SECRETS_DIR says, which env cannot change", () => {
    expect(deployment).toMatch(/^ {12}- mountPath: \/run\/secrets\/app\n {14}name: app-secrets\n {14}readOnly: true$/m);
    expect(schema.properties.env.propertyNames.not.enum).toEqual(expect.arrayContaining(["SECRETS_DIR", "DATABASE_URL", "MARKETS_CLIENT_SECRET"]));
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
