/**
 * Unit tests for the webhook OTel init module.
 *
 * Asserts:
 *  - Skips quietly when config env vars are absent (dev deploys without Grafana).
 *  - Fails gracefully (warn-log, returns false) when the secret is malformed
 *    or Secrets Manager errors — tracing loss must never block webhook flow.
 *  - Memoizes the init promise so a burst of concurrent cold-start invocations
 *    fetches the secret at most once.
 *  - Clears the memo on failure so the next request retries.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { mockClient } from "aws-sdk-client-mock";
import "aws-sdk-client-mock-vitest/extend";

import { __resetOtelInitForTests, initOtelIfNeeded } from "../../src/handlers/webhook-otel-init.js";

const smMock = mockClient(SecretsManagerClient);

describe("initOtelIfNeeded", () => {
  const ORIGINAL_ENV = { ...process.env };
  let collector: Server;
  let collectorUrl: string;
  // Stand-in OTLP collector for the cases that start a NodeSDK. Shutting a
  // started SDK down flushes its exporters, and an endpoint that does not
  // answer leaves that flush in the exporter's retry backoff for most of the
  // 10 s hook timeout, which makes the next beforeEach time out.
  beforeAll(async () => {
    collector = createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/otlp`;
  });

  beforeEach(async () => {
    smMock.reset();
    // Also shuts down any NodeSDK started by the previous test — a started
    // SDK holds a live metric-export interval that would otherwise leak.
    await __resetOtelInitForTests();
    // Clean slate each test — individual tests opt in by setting the two vars.
    delete process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  afterAll(async () => {
    await __resetOtelInitForTests();
    process.env = ORIGINAL_ENV;
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  });

  it("OTEL-INIT-001: returns false when secret ARN is missing", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT =
      "https://otlp-gateway-prod-us-west-0.grafana.net/otlp";
    const started = await initOtelIfNeeded();
    expect(started).toBe(false);
    expect(smMock.calls()).toHaveLength(0);
  });

  it("OTEL-INIT-002: returns false when OTLP endpoint is missing", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN =
      "arn:aws:secretsmanager:us-east-1:111111111111:secret:incident-response/staging/grafana-cloud/otlp-auth-abc";
    const started = await initOtelIfNeeded();
    expect(started).toBe(false);
    expect(smMock.calls()).toHaveLength(0);
  });

  it("OTEL-INIT-003: returns false + warns when the secret has no string value", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN = "arn:test";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://otlp-gateway.example.com/otlp";
    smMock.on(GetSecretValueCommand).resolves({ SecretString: undefined });
    const started = await initOtelIfNeeded();
    expect(started).toBe(false);
  });

  it("OTEL-INIT-004: returns false + warns when `basic_auth` field is missing", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN = "arn:test";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://otlp-gateway.example.com/otlp";
    smMock
      .on(GetSecretValueCommand)
      .resolves({ SecretString: JSON.stringify({ instance_id: "x", api_token: "y" }) });
    const started = await initOtelIfNeeded();
    expect(started).toBe(false);
  });

  it("OTEL-INIT-005: returns false + warns when Secrets Manager errors out", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN = "arn:test";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://otlp-gateway.example.com/otlp";
    smMock.on(GetSecretValueCommand).rejects(new Error("AccessDenied"));
    const started = await initOtelIfNeeded();
    expect(started).toBe(false);
  });

  it("OTEL-INIT-006: memoizes concurrent calls — secret is fetched once per pod", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN = "arn:test";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collectorUrl;
    process.env.OTEL_RESOURCE_ATTRIBUTES =
      "service.name=incident-response-staging-webhook,service.version=0.1.0";
    smMock.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({ basic_auth: "dXNlcjpwYXNz" }),
    });

    const results = await Promise.all([initOtelIfNeeded(), initOtelIfNeeded(), initOtelIfNeeded()]);

    expect(results).toEqual([true, true, true]);
    expect(smMock).toHaveReceivedCommandTimes(GetSecretValueCommand, 1);
  });

  it("OTEL-INIT-007: clears the memo on failure so the next request retries", async () => {
    process.env.GRAFANA_CLOUD_OTLP_SECRET_ARN = "arn:test";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collectorUrl;

    smMock.on(GetSecretValueCommand).rejectsOnce(new Error("transient"));
    const first = await initOtelIfNeeded();
    expect(first).toBe(false);

    smMock.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({ basic_auth: "dXNlcjpwYXNz" }),
    });
    const second = await initOtelIfNeeded();
    expect(second).toBe(true);
    expect(smMock).toHaveReceivedCommandTimes(GetSecretValueCommand, 2);
  });
});
