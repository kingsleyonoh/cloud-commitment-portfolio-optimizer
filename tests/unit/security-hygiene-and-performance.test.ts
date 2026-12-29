import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parquetWriteBuffer } from "hyparquet-writer";
import type { Pool, PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDefaultAdapterHttpClient,
  createEcosystemAdaptersService,
} from "../../core/adapters/ecosystem-service.js";
import type { EcosystemEventsRepository } from "../../core/adapters/ecosystem-repository.js";
import type { EcosystemEventRecord } from "../../core/adapters/ecosystem-types.js";
import { buildBacktestArtifact } from "../../core/backtests/backtest-worker.js";
import type {
  BacktestUsageMonth,
  BacktestWorkerRun,
} from "../../core/backtests/backtests-types.js";
import { EnvironmentValidationError, parseEnvironment } from "../../core/config/env.js";
import { createForecastWorker } from "../../core/forecasting/forecast-worker.js";
import type { ForecastRepository } from "../../core/forecasting/forecast-repository.js";
import { parseAwsCurCsvImport } from "../../core/imports/aws-cur-csv-parser.js";
import { parseCanonicalUsageImport } from "../../core/imports/canonical-usage-parser.js";
import { parseImportCreateBody } from "../../core/imports/imports-input.js";
import { createImportsRepository } from "../../core/imports/imports-repository.js";
import { createImportsService } from "../../core/imports/imports-service.js";
import { parseSyntheticCsvImport } from "../../core/imports/synthetic-csv-parser.js";
import type { UsageLineItemInput } from "../../core/imports/imports-types.js";
import {
  createOptimizerWorker,
  optimizeAwsComputeSavingsPlan,
} from "../../core/optimizer-runs/optimizer-worker.js";
import type { OptimizerRunsRepository } from "../../core/optimizer-runs/optimizer-runs-repository.js";
import type {
  OptimizerPriceItem,
  OptimizerWorkerRun,
} from "../../core/optimizer-runs/optimizer-runs-types.js";
import { createPriceTablesRepository } from "../../core/price-tables/price-tables-repository.js";
import { renderStrictTemplate } from "../../core/reports/report-templates.js";
import { AppError } from "../../core/shared/errors.js";
import { createLogger } from "../../core/shared/logger.js";
import { createLocalObjectStore, type ObjectStore } from "../../core/shared/objectStore.js";
import { createUserRequestContext } from "../../core/tenant/request-context.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ecosystem adapter security, defaults, timeouts, and redirect guards", () => {
  it("keeps all ecosystem adapters strictly disabled by default and rejects embedded URL credentials", () => {
    const config = parseEnvironment({ NODE_ENV: "development" });
    expect(config.integrations.notificationHub.enabled).toBe(false);
    expect(config.integrations.workflowEngine.enabled).toBe(false);
    expect(config.integrations.invoiceReconciliation.enabled).toBe(false);

    for (const key of [
      "NOTIFICATION_HUB_URL",
      "WORKFLOW_ENGINE_URL",
      "INVOICE_RECON_URL",
    ] as const) {
      expect(() =>
        parseEnvironment({
          NODE_ENV: "development",
          [key]: "https://user:secret-pass@example.test",
        }),
      ).toThrowError(EnvironmentValidationError);
    }
  });

  it("fails closed without outbound HTTP calls when an adapter is disabled", async () => {
    const event = makeEvent("notification_hub");
    const repo = makeEcosystemRepo(event);
    const fetchSpy = vi.fn();
    const service = createEcosystemAdaptersService(
      repo,
      {
        notificationHub: { enabled: false, url: "https://hub.example.test", apiKey: "" },
        workflowEngine: {
          enabled: false,
          url: "https://workflow.example.test",
          apiKey: "",
          approvalWorkflowId: "",
        },
        invoiceReconciliation: { enabled: false, contractVerified: false, url: "", apiKey: "" },
      },
      { fetch: fetchSpy },
    );

    const result = await service.processNext();
    expect(result).toEqual({ processed: true, status: "failed", eventId: event.eventId });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(repo.markFailed).toHaveBeenCalledWith(event.id, "ADAPTER_DISABLED");
  });

  it("enforces redirect: 'error', aborts on timeout, and bounds response JSON reading", async () => {
    const observedInit: RequestInit[] = [];
    const hangingFetch: typeof globalThis.fetch = (_input, init) => {
      observedInit.push(init ?? {});
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    };

    const timeoutClient = createDefaultAdapterHttpClient({
      timeoutMs: 25,
      fetchImpl: hangingFetch,
    });
    await expect(
      timeoutClient.fetch("https://hub.example.test/api/events", { method: "POST" }),
    ).rejects.toMatchObject({ code: "ADAPTER_REQUEST_TIMEOUT" });
    expect(observedInit[0]?.redirect).toBe("error");

    const hugePayload = JSON.stringify({ execution_id: "x".repeat(4096) });
    const boundedClient = createDefaultAdapterHttpClient({
      timeoutMs: 1000,
      maxResponseBytes: 128,
      fetchImpl: async () =>
        new Response(hugePayload, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const boundedResult = await boundedClient.fetch("https://hub.example.test/api/events", {
      method: "POST",
    });
    expect(boundedResult).toEqual({ status: 200, json: undefined });
  });

  it("throws ADAPTER_REQUEST_TIMEOUT when a response body stream rejects with AbortError on signal", async () => {
    const abortingBodyFetch: typeof globalThis.fetch = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () => {
              controller.error(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createDefaultAdapterHttpClient({
      timeoutMs: 30,
      fetchImpl: abortingBodyFetch,
    });
    const startedAt = Date.now();
    await expect(
      client.fetch("https://hub.example.test/api/events", { method: "POST" }),
    ).rejects.toMatchObject({ code: "ADAPTER_REQUEST_TIMEOUT" });
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it("throws ADAPTER_REQUEST_TIMEOUT promptly when a stalled response body stream ignores signal", async () => {
    let cancelled = false;
    const stalledBodyFetch: typeof globalThis.fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => undefined);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createDefaultAdapterHttpClient({
      timeoutMs: 30,
      fetchImpl: stalledBodyFetch,
    });
    const startedAt = Date.now();
    await expect(
      client.fetch("https://hub.example.test/api/events", { method: "POST" }),
    ).rejects.toMatchObject({ code: "ADAPTER_REQUEST_TIMEOUT" });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(cancelled).toBe(true);
  });
});

describe("optimizer hot-path accuracy and fail-closed portfolio bounds", () => {
  it("computes exact multi-region and multi-service candidates matching reference formulas", () => {
    const run = makeOptimizerRun();
    const snapshot = {
      policy: {
        maxDownsideLossCents: "500000",
        minExpectedSavingsCents: "1000",
        maxUtilizationGapPct: "50.00",
        approvalThresholdCents: "10000000",
        config: { liquidity_penalty_bps: 250 },
      },
      forecast_run: { outputUri: "forecasts/run/output.json" },
    };
    const forecast = {
      forecast_points: [
        {
          month: "2026-01",
          provider: "aws",
          service_code: "AmazonEC2",
          region: "us-east-1",
          forecast_on_demand_cost_cents: "400000",
        },
        {
          month: "2026-02",
          provider: "aws",
          service_code: "AmazonEC2",
          region: "us-east-1",
          forecast_on_demand_cost_cents: "600000",
        },
        {
          month: "2026-03",
          provider: "aws",
          service_code: "AmazonEC2",
          region: "us-east-1",
          forecast_on_demand_cost_cents: "800000",
        },
        {
          month: "2026-01",
          provider: "aws",
          service_code: "AmazonEC2",
          region: "eu-west-1",
          forecast_on_demand_cost_cents: "900000",
        },
      ],
    };
    const items: OptimizerPriceItem[] = [
      {
        sku: "csp-east-expensive",
        region: "us-east-1",
        termMonths: 12,
        paymentOption: "all_upfront",
        hourlyRateCents: "700",
        upfrontCents: "1200000",
        coverageRules: { service_code: "AmazonEC2" },
      },
      {
        sku: "csp-east-cheap",
        region: "us-east-1",
        termMonths: 12,
        paymentOption: "no_upfront",
        hourlyRateCents: "500",
        upfrontCents: "0",
        coverageRules: { service_code: "AmazonEC2" },
      },
      {
        sku: "csp-eu",
        region: "eu-west-1",
        termMonths: 12,
        paymentOption: "no_upfront",
        hourlyRateCents: "600",
        upfrontCents: "0",
        coverageRules: { service_code: "AmazonEC2" },
      },
    ];

    const candidates = optimizeAwsComputeSavingsPlan(run, snapshot, forecast, items);
    expect(candidates).toHaveLength(3);
    expect(candidates[0]).toMatchObject({
      region: "eu-west-1",
      feasible: true,
      expected_savings_cents: "462000",
      p95_downside_loss_cents: "0",
    });
    expect(candidates[1]).toMatchObject({
      region: "us-east-1",
      payment_option: "no_upfront",
      feasible: true,
      commitment_amount_cents: "600000",
      expected_savings_cents: "168333",
      p95_downside_loss_cents: "165000",
      utilization_p50_pct: "100.00",
      utilization_p95_pct: "100.00",
    });
    expect(candidates[2]).toMatchObject({
      region: "us-east-1",
      payment_option: "all_upfront",
      feasible: false,
      expected_savings_cents: "0",
    });
    expect(candidates[2]!.binding_constraints).toContain("minimum_expected_savings");
  });

  it("fails closed when candidate or forecast point limits are exceeded", async () => {
    const run = makeOptimizerRun();
    const failOptimizerRun = vi.fn(async () => undefined);
    const repo = {
      claimNextQueuedOptimizerRun: vi.fn(async () => run),
      listFrozenPriceItems: vi.fn(async () => [
        makePriceItem("sku-1"),
        makePriceItem("sku-2"),
        makePriceItem("sku-3"),
      ]),
      failOptimizerRun,
    } as unknown as OptimizerRunsRepository;
    const store = memoryObjectStore({
      [run.inputSnapshotUri]: JSON.stringify({
        policy: {
          maxDownsideLossCents: "500000",
          minExpectedSavingsCents: "1",
          maxUtilizationGapPct: "50.00",
          approvalThresholdCents: "1000000",
          config: { liquidity_penalty_bps: 0 },
        },
        forecast_run: { outputUri: "forecasts/run/output.json" },
      }),
      "forecasts/run/output.json": JSON.stringify({
        forecast_points: [
          {
            month: "2026-01",
            provider: "aws",
            service_code: "AmazonEC2",
            region: "us-east-1",
            forecast_on_demand_cost_cents: "600000",
          },
        ],
      }),
    });

    const worker = createOptimizerWorker(repo, store, { maxCandidates: 2 });
    const result = await worker.processNextOptimizerRun();
    expect(result).toMatchObject({ processed: true, status: "failed" });
    expect(failOptimizerRun).toHaveBeenCalledWith(run.id, "OPTIMIZER_CANDIDATE_LIMIT_EXCEEDED");

    const workerForecastLimit = createOptimizerWorker(repo, store, {
      maxCandidates: 10,
      maxForecastPoints: 0,
    });
    await workerForecastLimit.processNextOptimizerRun();
    expect(failOptimizerRun).toHaveBeenLastCalledWith(run.id, "OPTIMIZER_FORECAST_LIMIT_EXCEEDED");

    const oversizedStore: ObjectStore = {
      ...store,
      get: vi.fn(async () => {
        throw new AppError({
          code: "OBJECT_TOO_LARGE",
          message: "The requested object exceeds the maximum allowed size.",
          statusCode: 413,
        });
      }),
    };
    const workerArtifactLimit = createOptimizerWorker(repo, oversizedStore);
    const artifactResult = await workerArtifactLimit.processNextOptimizerRun();
    expect(artifactResult).toMatchObject({ processed: true, status: "failed" });
    expect(failOptimizerRun).toHaveBeenLastCalledWith(run.id, "OPTIMIZER_ARTIFACT_TOO_LARGE");
  });
});

describe("bounded imports, Parquet hardening, and prototype/secret tag rejection", () => {
  it("enforces maxBytes on LocalObjectStore before allocating oversized reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccpo-bounded-store-"));
    tempDirs.push(dir);
    const store = createLocalObjectStore(dir);
    await store.put("imports/big.csv", Buffer.alloc(1024, 65));
    await store.put("imports/multichunk.csv", Buffer.alloc(80 * 1024, 66));

    await expect(store.get("imports/big.csv", { maxBytes: 512 })).rejects.toMatchObject({
      code: "OBJECT_TOO_LARGE",
      statusCode: 413,
    });
    await expect(store.get("imports/big.csv", { maxBytes: 1024 })).resolves.toHaveLength(1024);
    await expect(
      store.get("imports/multichunk.csv", { maxBytes: 80 * 1024 }),
    ).resolves.toHaveLength(80 * 1024);
    await expect(
      store.get("imports/multichunk.csv", { maxBytes: 70 * 1024 }),
    ).rejects.toMatchObject({
      code: "OBJECT_TOO_LARGE",
      statusCode: 413,
    });
    await store.close();
  });

  it("rejects oversized imports in ImportsService with 413 IMPORT_TOO_LARGE", async () => {
    const store = memoryObjectStore({ "imports/oversized.csv": "x".repeat(256) });
    const service = createImportsService(
      {
        getCloudAccount: vi.fn(async () => ({
          id: "44444444-4444-4444-8444-444444444444",
          provider: "aws" as const,
          isActive: true,
        })),
        list: vi.fn(),
        get: vi.fn(),
        createImport: vi.fn(),
      },
      store,
      createLogger({ sink: { write: () => undefined } }),
      { maxImportSizeBytes: 64 },
    );

    await expect(
      service.create(
        createUserRequestContext({
          tenantId: "33333333-3333-4333-8333-333333333333",
          actorUserId: "66666666-6666-4666-8666-666666666666",
          role: "finops_analyst",
          requestId: "req-1",
        }),
        {
          source: "synthetic",
          format: "csv",
          object_uri: "imports/oversized.csv",
          cloud_account_id: "44444444-4444-4444-8444-444444444444",
          control_totals: [],
        },
      ),
    ).rejects.toMatchObject({ code: "IMPORT_TOO_LARGE", statusCode: 413 });
  });

  it("quarantines Parquet files exceeding maxRows via metadata and corrupt Parquet bytes", async () => {
    const rowCount = 15;
    const parquetBuffer = Buffer.from(
      parquetWriteBuffer({
        columnData: [
          { name: "provider", data: Array(rowCount).fill("aws") },
          { name: "service_code", data: Array(rowCount).fill("AmazonEC2") },
          { name: "sku", data: Array(rowCount).fill("m6i.large") },
          { name: "region", data: Array(rowCount).fill("us-east-1") },
          { name: "usage_start", data: Array(rowCount).fill("2026-01-01T00:00:00Z") },
          { name: "usage_end", data: Array(rowCount).fill("2026-01-01T01:00:00Z") },
          { name: "usage_quantity", data: Array(rowCount).fill("1.00000000") },
          { name: "usage_unit", data: Array(rowCount).fill("Hrs") },
          { name: "on_demand_cost_cents", data: Array(rowCount).fill("100") },
          { name: "realized_cost_cents", data: Array(rowCount).fill("100") },
          { name: "commitment_applied_cents", data: Array(rowCount).fill("0") },
          { name: "tags", data: Array(rowCount).fill("{}") },
        ],
      }),
    );

    const bounded = await parseCanonicalUsageImport(parquetBuffer, "aws", [], "parquet", {
      maxRows: 10,
    });
    expect(bounded.kind).toBe("quarantined");
    if (bounded.kind === "quarantined") {
      expect(bounded.errorDetails.code).toBe("IMPORT_ROW_LIMIT_EXCEEDED");
    }

    const corrupt = await parseCanonicalUsageImport(
      Buffer.from("not-a-parquet-file"),
      "aws",
      [],
      "parquet",
    );
    expect(corrupt.kind).toBe("quarantined");
    if (corrupt.kind === "quarantined") {
      expect(corrupt.errorDetails.code).toBe("IMPORT_SCHEMA_DRIFT");
    }
  });

  it("quarantines AWS CUR and synthetic CSV rows exceeding maxRows or carrying secret/proto tags", () => {
    const awsHeader = [
      "lineItem/UsageAccountId",
      "lineItem/ProductCode",
      "lineItem/UsageType",
      "product/region",
      "lineItem/UsageStartDate",
      "lineItem/UsageEndDate",
      "lineItem/UsageAmount",
      "lineItem/UsageUnit",
      "pricing/publicOnDemandCost",
      "lineItem/UnblendedCost",
      "resourceTags/user:SecretToken",
    ].join(",");
    const awsRow =
      "123456789012,AmazonEC2,BoxUsage,us-east-1,2026-01-01T00:00:00Z,2026-01-01T01:00:00Z,1.00000000,Hrs,1.00,1.00,leaked-val";
    const secretTagResult = parseAwsCurCsvImport(
      Buffer.from(`${awsHeader}\n${awsRow}\n`, "utf8"),
      "aws",
      [],
    );
    expect(secretTagResult.kind).toBe("quarantined");
    if (secretTagResult.kind === "quarantined") {
      expect(secretTagResult.errorDetails).toMatchObject({
        code: "IMPORT_ROW_INVALID",
        field: "tags",
      });
    }

    const oversizedTagHeader = [
      "lineItem/UsageAccountId",
      "lineItem/ProductCode",
      "lineItem/UsageType",
      "product/region",
      "lineItem/UsageStartDate",
      "lineItem/UsageEndDate",
      "lineItem/UsageAmount",
      "lineItem/UsageUnit",
      "pricing/publicOnDemandCost",
      "lineItem/UnblendedCost",
      "resourceTags/user:Environment",
    ].join(",");
    const oversizedTagRow = `123456789012,AmazonEC2,BoxUsage,us-east-1,2026-01-01T00:00:00Z,2026-01-01T01:00:00Z,1.00000000,Hrs,1.00,1.00,${"a".repeat(16_400)}`;
    const oversizedTagResult = parseAwsCurCsvImport(
      Buffer.from(`${oversizedTagHeader}\n${oversizedTagRow}\n`, "utf8"),
      "aws",
      [],
    );
    expect(oversizedTagResult.kind).toBe("quarantined");
    if (oversizedTagResult.kind === "quarantined") {
      expect(oversizedTagResult.errorDetails).toMatchObject({
        code: "IMPORT_ROW_INVALID",
        field: "tags",
      });
    }

    const synthHeader =
      "provider,service_code,sku,region,usage_start,usage_end,usage_quantity,usage_unit,on_demand_cost_cents,realized_cost_cents,commitment_applied_cents,tags";
    const synthRow =
      'aws,AmazonEC2,m6i.large,us-east-1,2026-01-01T00:00:00Z,2026-01-01T01:00:00Z,1.00000000,Hrs,100,100,0,"{}"';
    const limited = parseSyntheticCsvImport(
      Buffer.from(`${synthHeader}\n${synthRow}\n${synthRow}\n${synthRow}\n`, "utf8"),
      "aws",
      [],
      { maxRows: 2 },
    );
    expect(limited.kind).toBe("quarantined");
    if (limited.kind === "quarantined") {
      expect(limited.errorDetails.code).toBe("IMPORT_ROW_LIMIT_EXCEEDED");
    }

    const tooManyTotals = Array.from({ length: 1001 }, () => ({
      provider: "aws",
      service_code: "AmazonEC2",
      region: "us-east-1",
      month: "2026-01",
      line_count: "1",
      usage_quantity: "1.00000000",
      on_demand_cost_cents: "100",
      realized_cost_cents: "100",
      commitment_applied_cents: "0",
    }));
    expect(() =>
      parseImportCreateBody({
        source: "synthetic",
        format: "csv",
        object_uri: "imports/test.csv",
        cloud_account_id: "44444444-4444-4444-8444-444444444444",
        control_totals: tooManyTotals,
      }),
    ).toThrowError();
  });
});

describe("batched DB inserts for imports and price tables", () => {
  it("chunks 1250 usage line items into 3 unnest batch queries instead of 1250 inserts", async () => {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM tenants")) return { rowCount: 1, rows: [{ id: "t1" }] };
        if (sql.includes("INSERT INTO import_batches")) return { rows: [{ id: "b1" }] };
        if (sql.includes("UPDATE import_batches")) {
          return {
            rows: [
              {
                id: "b1",
                cloudAccountId: "a1",
                source: "synthetic",
                format: "csv",
                status: "completed",
                objectUri: "imports/test.csv",
                schemaVersion: "synthetic_csv:v1",
                lineCount: "1250",
                errorDetails: {},
                parserWarnings: [],
                createdByUserId: null,
                createdAt: "2026-01-01T00:00:00.000000Z",
                updatedAt: "2026-01-01T00:00:00.000000Z",
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
    const repo = createImportsRepository(pool);
    const rows: UsageLineItemInput[] = Array.from({ length: 1250 }, (_, index) => ({
      provider: "aws",
      serviceCode: "AmazonEC2",
      sku: `sku-${index}`,
      region: "us-east-1",
      usageStart: "2026-01-01T00:00:00.000Z",
      usageEnd: "2026-01-01T01:00:00.000Z",
      usageQuantity: "1.00000000",
      usageUnit: "Hrs",
      onDemandCostCents: "100",
      realizedCostCents: "100",
      commitmentAppliedCents: "0",
      tags: {},
    }));

    await repo.createImport({
      tenantId: "t1",
      createdByUserId: null,
      create: {
        source: "synthetic",
        format: "csv",
        objectUri: "imports/test.csv",
        cloudAccountId: "a1",
        controlTotals: [],
      },
      parseResult: {
        kind: "parsed",
        parsed: { lineCount: 1250, rows, parserWarnings: [] },
      },
    });

    const unnestInserts = queries.filter((sql) => sql.includes("INSERT INTO usage_line_items"));
    expect(unnestInserts).toHaveLength(3);
    expect(unnestInserts.every((sql) => sql.includes("unnest("))).toBe(true);
  });

  it("chunks 1250 price table items into 3 unnest batch queries instead of 1250 inserts", async () => {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM tenants")) return { rowCount: 1, rows: [{ id: "t1" }] };
        if (sql.includes("INSERT INTO price_table_versions")) return { rows: [{ id: "v1" }] };
        if (sql.includes("FROM price_table_versions v")) {
          return {
            rows: [
              {
                id: "v1",
                provider: "aws",
                instrument: "aws_compute_savings_plan",
                versionLabel: "v1",
                effectiveFrom: "2026-01-01",
                effectiveTo: null,
                sourceUri: "prices/v1.json",
                status: "draft",
                checksum: "a".repeat(64),
                itemCount: "1250",
                createdAt: "2026-01-01T00:00:00.000000Z",
                updatedAt: "2026-01-01T00:00:00.000000Z",
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
    const repo = createPriceTablesRepository(pool);
    const items = Array.from({ length: 1250 }, (_, index) => ({
      sku: `sku-${index}`,
      region: "us-east-1",
      termMonths: 12 as const,
      paymentOption: "no_upfront" as const,
      hourlyRateCents: "600",
      upfrontCents: "0",
      coverageRules: { service_code: "AmazonEC2", usage_family: "compute" },
    }));

    await repo.create("t1", {
      provider: "aws",
      instrument: "aws_compute_savings_plan",
      versionLabel: "v1",
      effectiveFrom: "2026-01-01",
      effectiveTo: null,
      sourceUri: "prices/v1.json",
      checksum: "a".repeat(64),
      items,
    });

    const unnestInserts = queries.filter((sql) => sql.includes("INSERT INTO price_table_items"));
    expect(unnestInserts).toHaveLength(3);
    expect(unnestInserts.every((sql) => sql.includes("unnest("))).toBe(true);
  });
});

describe("backtest and forecast hot-path correctness", () => {
  it("computes O(N) backtest replay with zero future leakage across 36 months", () => {
    const months: BacktestUsageMonth[] = Array.from({ length: 36 }, (_, index) => {
      const year = 2024 + Math.floor(index / 12);
      const month = String((index % 12) + 1).padStart(2, "0");
      return {
        month: `${year}-${month}`,
        provider: "aws",
        serviceCode: "AmazonEC2",
        region: "us-east-1",
        onDemandCostCents: String(100_000 + index * 5_000),
        realizedCostCents: String(95_000 + index * 4_500),
        commitmentAppliedCents: "0",
        lineItemCount: 10,
      };
    });
    const run: BacktestWorkerRun = {
      id: "018c4d40-0000-7000-8000-000000000099",
      tenantId: "018c4d40-0000-7000-8000-000000000002",
      name: "36-month replay",
      policyId: "018c4d40-0000-7000-8000-000000000003",
      baseline: "seventy_percent_utilization",
      windowStart: "2024-01-01",
      windowEnd: "2026-12-31",
      status: "running",
      inputSnapshotUri: "backtests/run/input.json",
      outputUri: null,
      metrics: {},
      errorDetails: {},
      createdByUserId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const artifact = buildBacktestArtifact(
      run,
      { policy: { config: { backtest_discount_bps: 3000 } } },
      months,
    );
    const seventy = artifact.baseline_results.find(
      (entry) => entry.baseline === "seventy_percent_utilization",
    )!;
    expect(seventy.monthly_results).toHaveLength(36);
    expect(seventy.monthly_results[0]!.simulated_commitment_cents).toBe("0");
    expect(seventy.monthly_results[1]!.simulated_commitment_cents).toBe("70000");
    expect(seventy.monthly_results[2]!.simulated_commitment_cents).toBe("71750");
  });

  it("computes pre-indexed seasonal forecast points accurately", async () => {
    const put = vi.fn(async () => undefined);
    const completeRun = vi.fn(async () => undefined);
    const repo = {
      claimNextQueuedRun: vi.fn(async () => ({
        id: "f-run-1",
        tenantId: "t-1",
        forecastModelId: "m-1",
        inputWindowStart: "2025-01-01",
        inputWindowEnd: "2025-12-31",
        horizonMonths: 2,
        randomSeed: "1",
        model: { method: "seasonal_naive" as const },
      })),
      listUsageMonths: vi.fn(async () => [
        {
          month: "2025-01",
          provider: "aws" as const,
          serviceCode: "AmazonEC2",
          region: "us-east-1",
          onDemandCostCents: "300000",
          lineItemCount: 10,
        },
        {
          month: "2024-01",
          provider: "aws" as const,
          serviceCode: "AmazonEC2",
          region: "us-east-1",
          onDemandCostCents: "500000",
          lineItemCount: 10,
        },
        {
          month: "2025-03",
          provider: "aws" as const,
          serviceCode: "AmazonEC2",
          region: "us-east-1",
          onDemandCostCents: "100000",
          lineItemCount: 10,
        },
      ]),
      completeRun,
      failRun: vi.fn(),
    } as unknown as ForecastRepository;
    const store = { put } as unknown as ObjectStore;

    const result = await createForecastWorker(repo, store, {
      minHistoryDays: 90,
    }).processNextForecastRun();
    expect(result).toMatchObject({ processed: true, status: "completed" });
    const written = JSON.parse(
      Buffer.from((put.mock.calls[0] as unknown as [string, Uint8Array])[1]).toString("utf8"),
    );
    expect(written.forecast_points).toEqual([
      {
        month: "2026-01",
        provider: "aws",
        service_code: "AmazonEC2",
        region: "us-east-1",
        forecast_on_demand_cost_cents: "400000",
        basis: "seasonal_month",
      },
      {
        month: "2026-02",
        provider: "aws",
        service_code: "AmazonEC2",
        region: "us-east-1",
        forecast_on_demand_cost_cents: "300000",
        basis: "all_history_average",
      },
    ]);
  });
});

describe("secret sanitization, template prototype guard, and ignore-file hygiene", () => {
  it("redacts PEM private keys, JWTs, provider keys, and handles cyclic arrays and deep objects", async () => {
    const records: string[] = [];
    const logger = createLogger({
      sink: {
        write: (record) => {
          records.push(record);
        },
      },
    });
    const fakeJwt = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJ1c2VyLTEifQ", "c2lnbmF0dXJlMTIzNDU2"].join(
      ".",
    );
    const fakePem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----";
    const fakeAwsKey = ["AKIA", "1234567890ABCDEF"].join("");
    const fakeAwsTempKey = ["ASIA", "1234567890ABCDEF"].join("");
    const fakeGoogleKey = ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join("");
    const fakeAnthropicKey = ["sk-ant-", "api03-1234567890abcdefghijkl"].join("");
    const fakeOpenAiKey = ["sk-proj-", "1234567890abcdefghijklmnop"].join("");
    const cyclic: unknown[] = ["ok"];
    cyclic.push(cyclic);
    const sharedMeta = { region: "us-east-1", provider: "aws" };
    const sharedList = ["a", "b"];

    await logger.error(
      `leaked ${fakeJwt} ${fakeAwsKey} ${fakeAwsTempKey} ${fakeGoogleKey} ${fakeAnthropicKey} ${fakeOpenAiKey}`,
      {
        note: fakePem,
        cyclic,
        first: sharedMeta,
        second: sharedMeta,
        listA: sharedList,
        listB: sharedList,
      },
    );

    const serialized = records[0] ?? "";
    expect(serialized).not.toContain("MIIEvQIBADAN");
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).not.toContain(fakeAwsKey);
    expect(serialized).not.toContain(fakeAwsTempKey);
    expect(serialized).not.toContain(fakeGoogleKey);
    expect(serialized).not.toContain(fakeAnthropicKey);
    expect(serialized).not.toContain(fakeOpenAiKey);
    expect(serialized).toContain("[REDACTED_PRIVATE_KEY]");
    expect(serialized).toContain("[REDACTED_JWT]");
    expect(serialized).toContain("[REDACTED_CREDENTIAL]");
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed.first).toEqual(sharedMeta);
    expect(parsed.second).toEqual(sharedMeta);
    expect(parsed.listA).toEqual(sharedList);
    expect(parsed.listB).toEqual(sharedList);
    await logger.close();
  });

  it("blocks prototype-chain token resolution in strict report templates", () => {
    expect(() => renderStrictTemplate("{{ constructor.name }}", {})).toThrowError(
      /REPORT_TEMPLATE_TOKEN_MISSING|missing/iu,
    );
  });

  it("hardens .gitignore and .dockerignore against secret leaks", async () => {
    const [gitignore, dockerignore] = await Promise.all([
      readFile(".gitignore", "utf8"),
      readFile(".dockerignore", "utf8"),
    ]);
    for (const pattern of [".env*", "**/credentials.json", "**/*.key", "**/*.pem"]) {
      expect(gitignore).toContain(pattern);
      expect(dockerignore).toContain(pattern);
    }
  });
});

function makeEvent(targetSystem: EcosystemEventRecord["targetSystem"]): EcosystemEventRecord {
  return Object.freeze({
    id: "event-row-1",
    tenantId: "tenant-1",
    eventType: "approval.requested",
    eventId: "event-1",
    payload: { approval_id: "approval-1" },
    status: "retrying",
    targetSystem,
    nextAttemptAt: null,
    attemptCount: 1,
    lastError: null,
    createdAt: "2026-08-26T00:00:00.000000Z",
    updatedAt: "2026-08-26T00:00:00.000000Z",
  });
}

function makeEcosystemRepo(event: EcosystemEventRecord): EcosystemEventsRepository & {
  markFailed: ReturnType<typeof vi.fn>;
} {
  return {
    enqueue: vi.fn(),
    listForTenant: vi.fn(),
    claimNext: vi.fn(async () => event),
    markSent: vi.fn(),
    markRetry: vi.fn(),
    markFailed: vi.fn(async () => ({ ...event, status: "failed" as const })),
  };
}

function makeOptimizerRun(): OptimizerWorkerRun {
  return Object.freeze({
    id: "018c4d40-0000-7000-8000-000000000011",
    tenantId: "018c4d40-0000-7000-8000-000000000012",
    forecastRunId: "018c4d40-0000-7000-8000-000000000013",
    scenarioId: null,
    optimizerPolicyId: "018c4d40-0000-7000-8000-000000000014",
    provider: "aws",
    instrument: "aws_compute_savings_plan",
    priceTableVersionIds: ["018c4d40-0000-7000-8000-000000000015"],
    status: "running",
    randomSeed: "20260826",
    inputSnapshotUri: "optimizer-runs/run/input.json",
    outputUri: null,
    frontierUri: null,
    infeasibilityDetails: {},
    errorDetails: {},
    createdByUserId: null,
    createdAt: "2026-08-26T00:00:00.000Z",
    updatedAt: "2026-08-26T00:00:00.000Z",
  });
}

function makePriceItem(sku: string): OptimizerPriceItem {
  return {
    sku,
    region: "us-east-1",
    termMonths: 12,
    paymentOption: "no_upfront",
    hourlyRateCents: "600",
    upfrontCents: "0",
    coverageRules: { service_code: "AmazonEC2" },
  };
}

function memoryObjectStore(entries: Record<string, string>): ObjectStore {
  return {
    put: vi.fn(async () => undefined),
    get: vi.fn(async (key: string) => Buffer.from(entries[key] ?? "", "utf8")),
    delete: vi.fn(async () => undefined),
    health: vi.fn(async () => ({ ready: true })),
    close: vi.fn(async () => undefined),
  };
}
