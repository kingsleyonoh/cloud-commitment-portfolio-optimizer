import { AppError } from "../shared/errors.js";
import type { ObjectStore } from "../shared/objectStore.js";
import type { OptimizerRunsRepository } from "./optimizer-runs-repository.js";
import type {
  OptimizerPriceItem,
  OptimizerRecommendationInput,
  OptimizerWorkerRun,
} from "./optimizer-runs-types.js";

export interface OptimizerWorker {
  processNextOptimizerRun(): Promise<OptimizerWorkerResult>;
}

export interface OptimizerWorkerOptions {
  maxCandidates?: number;
  maxForecastPoints?: number;
  timeoutMs?: number;
  maxArtifactBytes?: number;
}

export class OptimizerLimitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OptimizerLimitError";
    this.code = code;
  }
}

export type OptimizerWorkerResult =
  | Readonly<{ processed: false }>
  | Readonly<{
      processed: true;
      runId: string;
      status: "completed" | "failed" | "infeasible";
      outputUri: string | null;
      frontierUri: string | null;
      recommendationCount: number;
    }>;

export type CommitmentInstrumentCandidate = Readonly<{
  provider: OptimizerWorkerRun["provider"];
  instrument: OptimizerWorkerRun["instrument"];
  service_code: string;
  region: string;
  term_months: number;
  payment_option: string;
  commitment_amount_cents: string;
  expected_savings_cents: string;
  p95_downside_loss_cents: string;
  utilization_p50_pct: string;
  utilization_p95_pct: string;
  confidence_score: string;
  risk_band: "low" | "medium" | "high" | "blocked";
  feasible: boolean;
  binding_constraints: readonly string[];
}>;

export type AwsComputeSavingsPlanCandidate = CommitmentInstrumentCandidate &
  Readonly<{ provider: "aws"; instrument: "aws_compute_savings_plan" }>;
export type AwsReservedInstanceCandidate = CommitmentInstrumentCandidate &
  Readonly<{ provider: "aws"; instrument: "aws_reserved_instance" }>;
export type AzureSavingsPlanCandidate = CommitmentInstrumentCandidate &
  Readonly<{ provider: "azure"; instrument: "azure_savings_plan" }>;
export type AzureReservationCandidate = CommitmentInstrumentCandidate &
  Readonly<{ provider: "azure"; instrument: "azure_reservation" }>;
export type GcpCommittedUseDiscountCandidate = CommitmentInstrumentCandidate &
  Readonly<{ provider: "gcp"; instrument: "gcp_committed_use_discount" }>;

const HOURS_PER_MONTH = 730n;
const DEFAULT_MAX_CANDIDATES = 10_000;
const DEFAULT_MAX_FORECAST_POINTS = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;

export function createOptimizerWorker(
  repository: OptimizerRunsRepository,
  objectStore: ObjectStore,
  options: OptimizerWorkerOptions = {},
): OptimizerWorker {
  return {
    processNextOptimizerRun: () => processNext(repository, objectStore, options),
  };
}

async function processNext(
  repository: OptimizerRunsRepository,
  objectStore: ObjectStore,
  options: OptimizerWorkerOptions,
): Promise<OptimizerWorkerResult> {
  const run = await repository.claimNextQueuedOptimizerRun();
  if (!run) return { processed: false };
  const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  try {
    const snapshot = await readJson(objectStore, run.inputSnapshotUri, maxArtifactBytes);
    const forecastUri = forecastOutputUri(snapshot);
    const forecast = await readJson(objectStore, forecastUri, maxArtifactBytes);
    const priceItems = await repository.listFrozenPriceItems(run);
    const candidates = optimizeCommitmentRun(run, snapshot, forecast, priceItems, options);
    const feasible = candidates.filter((candidate) => candidate.feasible);
    const selected = feasible[0] ?? null;
    const frontier = buildFrontier(run, candidates, selected);
    const frontierUri = `optimizer-runs/${run.id}/frontier.json`;
    await objectStore.put(frontierUri, bytes(frontier));
    if (!selected) {
      const details = infeasibilityDetails(candidates);
      await repository.markOptimizerRunInfeasible(run.id, frontierUri, details);
      return {
        processed: true,
        runId: run.id,
        status: "infeasible",
        outputUri: null,
        frontierUri,
        recommendationCount: 0,
      };
    }
    const outputUri = `optimizer-runs/${run.id}/output.json`;
    const output = buildOutput(run, selected);
    await objectStore.put(outputUri, bytes(output));
    await repository.insertRecommendation(run, recommendationInput(run, snapshot, selected));
    await repository.completeOptimizerRun(run.id, outputUri, frontierUri);
    return {
      processed: true,
      runId: run.id,
      status: "completed",
      outputUri,
      frontierUri,
      recommendationCount: 1,
    };
  } catch (error) {
    const code =
      error instanceof OptimizerLimitError
        ? error.code
        : error instanceof AppError && error.code === "OBJECT_TOO_LARGE"
          ? "OPTIMIZER_ARTIFACT_TOO_LARGE"
          : "OPTIMIZER_WORKER_FAILED";
    await repository.failOptimizerRun(run.id, code);
    return {
      processed: true,
      runId: run.id,
      status: "failed",
      outputUri: null,
      frontierUri: null,
      recommendationCount: 0,
    };
  }
}

export function optimizeAwsComputeSavingsPlan(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): AwsComputeSavingsPlanCandidate[] {
  requireInstrument(run, "aws", "aws_compute_savings_plan");
  return optimizeCommitmentInstrument(
    run,
    snapshot,
    forecast,
    priceItems,
    options,
  ) as AwsComputeSavingsPlanCandidate[];
}

export function optimizeAwsReservedInstance(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): AwsReservedInstanceCandidate[] {
  requireInstrument(run, "aws", "aws_reserved_instance");
  return optimizeCommitmentInstrument(
    run,
    snapshot,
    forecast,
    priceItems,
    options,
  ) as AwsReservedInstanceCandidate[];
}

export function optimizeAzureSavingsPlan(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): AzureSavingsPlanCandidate[] {
  requireInstrument(run, "azure", "azure_savings_plan");
  return optimizeCommitmentInstrument(
    run,
    snapshot,
    forecast,
    priceItems,
    options,
  ) as AzureSavingsPlanCandidate[];
}

export function optimizeAzureReservation(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): AzureReservationCandidate[] {
  requireInstrument(run, "azure", "azure_reservation");
  return optimizeCommitmentInstrument(
    run,
    snapshot,
    forecast,
    priceItems,
    options,
  ) as AzureReservationCandidate[];
}

export function optimizeGcpCommittedUseDiscount(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): GcpCommittedUseDiscountCandidate[] {
  requireInstrument(run, "gcp", "gcp_committed_use_discount");
  return optimizeCommitmentInstrument(
    run,
    snapshot,
    forecast,
    priceItems,
    options,
  ) as GcpCommittedUseDiscountCandidate[];
}

function optimizeCommitmentRun(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options?: OptimizerWorkerOptions,
): CommitmentInstrumentCandidate[] {
  switch (run.instrument) {
    case "aws_compute_savings_plan":
      return optimizeAwsComputeSavingsPlan(run, snapshot, forecast, priceItems, options);
    case "aws_reserved_instance":
      return optimizeAwsReservedInstance(run, snapshot, forecast, priceItems, options);
    case "azure_savings_plan":
      return optimizeAzureSavingsPlan(run, snapshot, forecast, priceItems, options);
    case "azure_reservation":
      return optimizeAzureReservation(run, snapshot, forecast, priceItems, options);
    case "gcp_committed_use_discount":
      return optimizeGcpCommittedUseDiscount(run, snapshot, forecast, priceItems, options);
  }
}

interface ForecastBucket {
  readonly firstServiceCode: string;
  readonly count: bigint;
  readonly commitmentText: string;
  readonly baseEffectiveSum: bigint;
  readonly p95BaseEffective: bigint;
  readonly utilizationP50Pct: string;
  readonly utilizationP95Pct: string;
  readonly utilizationGapBps: bigint;
}

interface IndexedForecast {
  readonly byRegion: Map<string, ForecastBucket>;
  readonly byRegionService: Map<string, ForecastBucket>;
}

interface RankedCandidate {
  readonly candidate: CommitmentInstrumentCandidate;
  readonly expectedSavings: bigint;
  readonly p95Downside: bigint;
}

function optimizeCommitmentInstrument(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  forecast: Record<string, unknown>,
  priceItems: readonly OptimizerPriceItem[],
  options: OptimizerWorkerOptions = {},
): CommitmentInstrumentCandidate[] {
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  if (priceItems.length > maxCandidates) {
    throw new OptimizerLimitError(
      "OPTIMIZER_CANDIDATE_LIMIT_EXCEEDED",
      `Optimizer candidate count exceeds maximum (${maxCandidates}).`,
    );
  }
  const maxForecastPoints = options.maxForecastPoints ?? DEFAULT_MAX_FORECAST_POINTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  const indexed = indexForecastPoints(forecast, run.provider, maxForecastPoints);
  const policy = policySnapshot(snapshot);
  const ranked: RankedCandidate[] = [];
  for (let index = 0; index < priceItems.length; index += 1) {
    if ((index & 1023) === 0 && Date.now() > deadline) {
      throw new OptimizerLimitError("OPTIMIZER_TIMEOUT", "Optimizer run exceeded timeout budget.");
    }
    const item = priceItems[index]!;
    const bucket = bucketForItem(indexed, item);
    if (!bucket) continue;
    ranked.push(evaluateBucketItem(run, policy, bucket, item));
  }
  ranked.sort(compareRankedCandidates);
  return ranked.map((entry) => entry.candidate);
}

function indexForecastPoints(
  forecast: Record<string, unknown>,
  provider: OptimizerWorkerRun["provider"],
  maxForecastPoints: number,
): IndexedForecast {
  const raw = forecast.forecast_points;
  if (!Array.isArray(raw)) {
    return { byRegion: new Map(), byRegionService: new Map() };
  }
  if (raw.length > maxForecastPoints) {
    throw new OptimizerLimitError(
      "OPTIMIZER_FORECAST_LIMIT_EXCEEDED",
      `Forecast point count exceeds maximum (${maxForecastPoints}).`,
    );
  }
  const regionGroups = new Map<string, { firstServiceCode: string; costs: bigint[] }>();
  const serviceGroups = new Map<string, { firstServiceCode: string; costs: bigint[] }>();
  for (let index = 0; index < raw.length; index += 1) {
    const point = raw[index];
    if (!point || typeof point !== "object" || Array.isArray(point)) continue;
    const row = point as Record<string, unknown>;
    if (providerValue(row, "provider") !== provider) continue;
    const region = stringAt(row, "region");
    if (region.length === 0) continue;
    const service = stringAt(row, "service_code");
    const cost = BigInt(stringAt(row, "forecast_on_demand_cost_cents"));
    appendCost(regionGroups, region, service, cost);
    appendCost(serviceGroups, `${region}\0${service}`, service, cost);
  }
  return {
    byRegion: compileBuckets(regionGroups),
    byRegionService: compileBuckets(serviceGroups),
  };
}

function appendCost(
  groups: Map<string, { firstServiceCode: string; costs: bigint[] }>,
  key: string,
  serviceCodeValue: string,
  cost: bigint,
): void {
  let group = groups.get(key);
  if (!group) {
    group = { firstServiceCode: serviceCodeValue, costs: [] };
    groups.set(key, group);
  }
  group.costs.push(cost);
}

function compileBuckets(
  groups: Map<string, { firstServiceCode: string; costs: bigint[] }>,
): Map<string, ForecastBucket> {
  const compiled = new Map<string, ForecastBucket>();
  for (const [key, group] of groups) {
    compiled.set(key, compileBucket(group.firstServiceCode, group.costs));
  }
  return compiled;
}

function compileBucket(firstServiceCode: string, costs: bigint[]): ForecastBucket {
  costs.sort(sortBigInt);
  const length = costs.length;
  const idx50 = percentileIndex(length, 50);
  const idx95 = percentileIndex(length, 95);
  const commitment = costs[idx50]!;
  let baseEffectiveSum = 0n;
  for (let index = 0; index < length; index += 1) {
    const cost = costs[index]!;
    const unusedWaste = commitment > cost ? commitment - cost : 0n;
    baseEffectiveSum += cost - unusedWaste;
  }
  const p95Cost = costs[length - 1 - idx95]!;
  const p95UnusedWaste = commitment > p95Cost ? commitment - p95Cost : 0n;
  const p95BaseEffective = p95Cost - p95UnusedWaste;
  const utilizationP50 = utilizationBps(costs[idx50]!, commitment);
  const utilizationP95 = utilizationBps(costs[idx95]!, commitment);
  return {
    firstServiceCode,
    count: BigInt(length),
    commitmentText: commitment.toString(),
    baseEffectiveSum,
    p95BaseEffective,
    utilizationP50Pct: formatBps(utilizationP50),
    utilizationP95Pct: formatBps(utilizationP95),
    utilizationGapBps: 10_000n - utilizationP50,
  };
}

function utilizationBps(cost: bigint, commitment: bigint): bigint {
  if (commitment === 0n) return 0n;
  return (minBigInt(cost, commitment) * 10_000n) / commitment;
}

function bucketForItem(
  indexed: IndexedForecast,
  item: OptimizerPriceItem,
): ForecastBucket | undefined {
  const service = coverageServiceCode(item);
  return service
    ? indexed.byRegionService.get(`${item.region}\0${service}`)
    : indexed.byRegion.get(item.region);
}

function evaluateBucketItem(
  run: OptimizerWorkerRun,
  policy: PolicySnapshot,
  bucket: ForecastBucket,
  item: OptimizerPriceItem,
): RankedCandidate {
  const monthlyEffectiveCost = BigInt(item.hourlyRateCents) * HOURS_PER_MONTH;
  const upfront = BigInt(item.upfrontCents);
  const upfrontAmortization = roundedDiv(upfront, BigInt(item.termMonths));
  const liquidityPenalty = roundedDiv(upfront * BigInt(policy.liquidityPenaltyBps), 10_000n);
  const fixedCost = monthlyEffectiveCost + upfrontAmortization + liquidityPenalty;
  const expected = roundedDiv(bucket.baseEffectiveSum - bucket.count * fixedCost, bucket.count);
  const p95Net = bucket.p95BaseEffective - fixedCost;
  const p95Downside = p95Net < 0n ? -p95Net : 0n;
  const expectedSavings = expected > 0n ? expected : 0n;
  const binding = bindingConstraints(policy, expected, p95Downside, bucket.utilizationGapBps);
  const feasible = binding.length === 0;
  return {
    expectedSavings,
    p95Downside,
    candidate: {
      provider: run.provider,
      instrument: run.instrument,
      service_code: coverageServiceCode(item) ?? bucket.firstServiceCode,
      region: item.region,
      term_months: item.termMonths,
      payment_option: item.paymentOption,
      commitment_amount_cents: bucket.commitmentText,
      expected_savings_cents: expectedSavings.toString(),
      p95_downside_loss_cents: p95Downside.toString(),
      utilization_p50_pct: bucket.utilizationP50Pct,
      utilization_p95_pct: bucket.utilizationP95Pct,
      confidence_score: "0.9000",
      risk_band: riskBand(p95Downside, policy.maxDownsideLossCents),
      feasible,
      binding_constraints: binding,
    },
  };
}

function recommendationInput(
  run: OptimizerWorkerRun,
  snapshot: Record<string, unknown>,
  selected: CommitmentInstrumentCandidate,
): OptimizerRecommendationInput {
  const policy = policySnapshot(snapshot);
  const approvalRequired =
    BigInt(selected.commitment_amount_cents) >= policy.approvalThresholdCents;
  return {
    recommendationType: "buy",
    provider: selected.provider,
    instrument: selected.instrument,
    serviceCode: selected.service_code,
    region: selected.region,
    termMonths: selected.term_months,
    commitmentAmountCents: selected.commitment_amount_cents,
    expectedSavingsCents: selected.expected_savings_cents,
    p95DownsideLossCents: selected.p95_downside_loss_cents,
    utilizationP50Pct: selected.utilization_p50_pct,
    utilizationP95Pct: selected.utilization_p95_pct,
    confidenceScore: selected.confidence_score,
    riskBand: selected.risk_band,
    status: approvalRequired ? "pending_approval" : "ready",
    approvalRequired,
    explanation: {
      baseline_name: "on_demand",
      binding_constraints: ["risk_budget"],
      price_table_version_ids: run.priceTableVersionIds,
      frontier_uri: `optimizer-runs/${run.id}/frontier.json`,
    },
  };
}

function buildOutput(
  run: OptimizerWorkerRun,
  selected: CommitmentInstrumentCandidate,
): Record<string, unknown> {
  return {
    schema_version: "optimizer-run-output:v1",
    optimizer_run_id: run.id,
    selected_candidate: selected,
  };
}

function buildFrontier(
  run: OptimizerWorkerRun,
  candidates: readonly CommitmentInstrumentCandidate[],
  selected: CommitmentInstrumentCandidate | null,
): Record<string, unknown> {
  const bestExpected = maxBigInt(
    candidates.map((candidate) => BigInt(candidate.expected_savings_cents)),
  );
  const lowestDownside = minBigInt(
    candidates.map((candidate) => BigInt(candidate.p95_downside_loss_cents)),
  );
  return {
    schema_version: "optimizer-frontier:v1",
    optimizer_run_id: run.id,
    summary: {
      candidate_count: candidates.length,
      feasible_count: candidates.filter((candidate) => candidate.feasible).length,
      best_expected_savings_cents: bestExpected.toString(),
      lowest_p95_downside_loss_cents: lowestDownside.toString(),
      selected_expected_savings_cents: selected?.expected_savings_cents ?? null,
      selected_p95_downside_loss_cents: selected?.p95_downside_loss_cents ?? null,
    },
    points: candidates,
  };
}

function infeasibilityDetails(
  candidates: readonly CommitmentInstrumentCandidate[],
): Record<string, unknown> {
  const lowestDownside = minBigInt(
    candidates.map((candidate) => BigInt(candidate.p95_downside_loss_cents)),
  );
  return {
    reason: "NO_FEASIBLE_CANDIDATES",
    ranked_relaxations: [
      { field: "min_expected_savings_cents", suggested_value: "0" },
      { field: "max_downside_loss_cents", suggested_value: lowestDownside.toString() },
    ],
  };
}

interface PolicySnapshot {
  maxDownsideLossCents: bigint;
  minExpectedSavingsCents: bigint;
  maxUtilizationGapBps: bigint;
  approvalThresholdCents: bigint;
  liquidityPenaltyBps: number;
}

function policySnapshot(snapshot: Record<string, unknown>): PolicySnapshot {
  const policy = objectAt(snapshot, "policy");
  const config = objectAt(policy, "config");
  return {
    maxDownsideLossCents: BigInt(stringAt(policy, "maxDownsideLossCents")),
    minExpectedSavingsCents: BigInt(stringAt(policy, "minExpectedSavingsCents")),
    maxUtilizationGapBps: decimalPercentToBps(stringAt(policy, "maxUtilizationGapPct")),
    approvalThresholdCents: BigInt(stringAt(policy, "approvalThresholdCents")),
    liquidityPenaltyBps: integerAt(config, "liquidity_penalty_bps", 0),
  };
}

function forecastOutputUri(snapshot: Record<string, unknown>): string {
  const forecastRun = objectAt(snapshot, "forecast_run");
  return stringAt(forecastRun, "outputUri");
}

async function readJson(
  objectStore: ObjectStore,
  key: string,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  let raw: Buffer;
  try {
    raw = await objectStore.get(key, { maxBytes });
  } catch (error) {
    if (error instanceof AppError && error.code === "OBJECT_TOO_LARGE") {
      throw new OptimizerLimitError(
        "OPTIMIZER_ARTIFACT_TOO_LARGE",
        "Optimizer input artifact exceeds maximum size.",
      );
    }
    throw error;
  }
  if (raw.byteLength > maxBytes) {
    throw new OptimizerLimitError(
      "OPTIMIZER_ARTIFACT_TOO_LARGE",
      "Optimizer input artifact exceeds maximum size.",
    );
  }
  const parsed = JSON.parse(raw.toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function bytes(payload: Record<string, unknown>): Uint8Array {
  return Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
}

function bindingConstraints(
  policy: PolicySnapshot,
  expected: bigint,
  p95Downside: bigint,
  utilizationGapBps: bigint,
): readonly string[] {
  const values: string[] = [];
  if (p95Downside > policy.maxDownsideLossCents) values.push("risk_budget");
  if (expected < policy.minExpectedSavingsCents) values.push("minimum_expected_savings");
  if (utilizationGapBps > policy.maxUtilizationGapBps) values.push("utilization_gap");
  return Object.freeze(values);
}

function riskBand(
  p95Downside: bigint,
  maxDownsideLossCents: bigint,
): "low" | "medium" | "high" | "blocked" {
  if (p95Downside === 0n) return "low";
  return p95Downside <= maxDownsideLossCents ? "medium" : "high";
}

function compareRankedCandidates(left: RankedCandidate, right: RankedCandidate): number {
  if (left.candidate.feasible !== right.candidate.feasible) {
    return left.candidate.feasible ? -1 : 1;
  }
  if (right.expectedSavings !== left.expectedSavings) {
    return right.expectedSavings > left.expectedSavings ? 1 : -1;
  }
  if (left.p95Downside !== right.p95Downside) {
    return left.p95Downside > right.p95Downside ? 1 : -1;
  }
  return 0;
}

function coverageServiceCode(item: OptimizerPriceItem): string | null {
  const value = item.coverageRules.service_code ?? item.coverageRules.service;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function percentileIndex(length: number, pct: number): number {
  return Math.max(0, Math.ceil((pct / 100) * length) - 1);
}

function roundedDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) return 0n;
  if (numerator >= 0n) return (numerator + denominator / 2n) / denominator;
  return -((-numerator + denominator / 2n) / denominator);
}

function decimalPercentToBps(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}

function formatBps(value: bigint): string {
  const whole = value / 100n;
  const fraction = value % 100n;
  return `${whole}.${fraction.toString().padStart(2, "0")}`;
}

function objectAt(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringAt(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "0";
}

function providerValue(
  source: Record<string, unknown>,
  key: string,
): OptimizerWorkerRun["provider"] {
  const value = source[key];
  if (value === "aws" || value === "azure" || value === "gcp") return value;
  return "aws";
}

function requireInstrument(
  run: OptimizerWorkerRun,
  provider: OptimizerWorkerRun["provider"],
  instrument: OptimizerWorkerRun["instrument"],
): void {
  if (run.provider !== provider || run.instrument !== instrument) {
    throw new Error("optimizer instrument mismatch");
  }
}

function integerAt(source: Record<string, unknown>, key: string, fallback: number): number {
  const value = source[key];
  return Number.isInteger(value) ? (value as number) : fallback;
}

function sortBigInt(left: bigint, right: bigint): number {
  return left === right ? 0 : left > right ? 1 : -1;
}

function minBigInt(left: bigint, right: bigint): bigint;
function minBigInt(values: readonly bigint[]): bigint;
function minBigInt(leftOrValues: bigint | readonly bigint[], right?: bigint): bigint {
  if (typeof leftOrValues === "bigint") return leftOrValues < right! ? leftOrValues : right!;
  const [first, ...rest] = leftOrValues;
  return rest.reduce((minimum, value) => (value < minimum ? value : minimum), first ?? 0n);
}

function maxBigInt(values: readonly bigint[]): bigint {
  const [first, ...rest] = values;
  return rest.reduce((maximum, value) => (value > maximum ? value : maximum), first ?? 0n);
}
