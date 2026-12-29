import { AppError } from "../shared/errors.js";
import type { EcosystemEventsRepository } from "./ecosystem-repository.js";
import type { AdapterStatus, EcosystemEventRecord, EcosystemTarget } from "./ecosystem-types.js";

export interface AdapterConfig {
  notificationHub: { enabled: boolean; url: string; apiKey: string };
  workflowEngine: { enabled: boolean; url: string; apiKey: string; approvalWorkflowId: string };
  invoiceReconciliation: {
    enabled: boolean;
    contractVerified: boolean;
    url: string;
    apiKey: string;
  };
}

export interface AdapterHttpClient {
  fetch(input: string, init: RequestInit): Promise<{ status: number; json?: unknown }>;
}

export interface AdapterHttpClientOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof globalThis.fetch;
}

export const DEFAULT_ADAPTER_TIMEOUT_MS = 10_000;
export const DEFAULT_ADAPTER_MAX_RESPONSE_BYTES = 64 * 1024;

export function createDefaultAdapterHttpClient(
  options: AdapterHttpClientOptions = {},
): AdapterHttpClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ADAPTER_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_ADAPTER_MAX_RESPONSE_BYTES;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return {
    fetch: async (input, init) => {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timer.unref?.();
      const upstreamSignal = init.signal;
      const onUpstreamAbort = () => controller.abort();
      if (upstreamSignal) {
        if (upstreamSignal.aborted) {
          clearTimeout(timer);
          controller.abort();
        } else {
          upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
        }
      }
      try {
        const response = await fetchImpl(input, {
          ...init,
          redirect: "error",
          signal: controller.signal,
        });
        const json = await readBoundedJson(
          response,
          maxResponseBytes,
          controller.signal,
          () => timedOut,
        );
        return { status: response.status, json };
      } catch (error) {
        if (timedOut) {
          throw new AdapterTransportError("ADAPTER_REQUEST_TIMEOUT");
        }
        throw error;
      } finally {
        clearTimeout(timer);
        upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
      }
    },
  };
}

class AdapterTransportError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "AdapterTransportError";
    this.code = code;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function transportAbortError(signal: AbortSignal, timedOut: boolean): Error {
  if (timedOut) return new AdapterTransportError("ADAPTER_REQUEST_TIMEOUT");
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

async function raceWithSignal<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  isTimedOut: () => boolean,
): Promise<T> {
  if (signal.aborted) {
    throw transportAbortError(signal, isTimedOut());
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(transportAbortError(signal, isTimedOut()));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => undefined);
  try {
    return await Promise.race([operation(), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  isTimedOut: () => boolean,
): Promise<unknown> {
  if (signal.aborted) {
    throw transportAbortError(signal, isTimedOut());
  }
  if (!response.body) {
    try {
      const text = await raceWithSignal(() => response.text(), signal, isTimedOut);
      if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
      return text ? (JSON.parse(text) as unknown) : undefined;
    } catch (error) {
      if (isTimedOut()) throw new AdapterTransportError("ADAPTER_REQUEST_TIMEOUT");
      if (signal.aborted || isAbortError(error)) throw error;
      return undefined;
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(transportAbortError(signal, isTimedOut()));
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  abortPromise.catch(() => undefined);
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted || isTimedOut()) {
        throw transportAbortError(signal, isTimedOut());
      }
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch (error) {
    if (isTimedOut()) {
      throw new AdapterTransportError("ADAPTER_REQUEST_TIMEOUT");
    }
    if (signal.aborted || isAbortError(error)) {
      throw error;
    }
    return undefined;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Pending read on a cancelled stalled stream cannot release lock immediately.
    }
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export interface EcosystemAdaptersService {
  statuses(): readonly AdapterStatus[];
  enqueueNotificationEvent(input: {
    tenantId: string;
    eventType: string;
    eventId: string;
    payload: Record<string, unknown>;
  }): Promise<EcosystemEventRecord>;
  enqueueApprovalWorkflow(input: {
    tenantId: string;
    approvalId: string;
    payload: Record<string, unknown>;
  }): Promise<EcosystemEventRecord>;
  testEvent(tenantId: string, target: EcosystemTarget): Promise<EcosystemEventRecord>;
  processNext(): Promise<
    { processed: false } | { processed: true; status: string; eventId: string }
  >;
}

export function createEcosystemAdaptersService(
  repository: EcosystemEventsRepository,
  config: AdapterConfig,
  http: AdapterHttpClient = createDefaultAdapterHttpClient(),
  setWorkflowExecutionId?: (
    tenantId: string,
    approvalId: string,
    executionId: string,
  ) => Promise<void>,
): EcosystemAdaptersService {
  return {
    statuses: () => adapterStatuses(config),
    enqueueNotificationEvent: (input) =>
      enqueue(
        repository,
        config,
        "notification_hub",
        "notification.event",
        input.eventId,
        input.tenantId,
        input.payload,
      ),
    enqueueApprovalWorkflow: (input) =>
      enqueue(
        repository,
        config,
        "workflow_engine",
        "approval.requested",
        input.approvalId,
        input.tenantId,
        {
          approval_id: input.approvalId,
          ...input.payload,
        },
      ),
    testEvent: (tenantId, target) => testEvent(repository, config, tenantId, target),
    processNext: () => processNext(repository, config, http, setWorkflowExecutionId),
  };
}

async function enqueue(
  repository: EcosystemEventsRepository,
  config: AdapterConfig,
  target: EcosystemTarget,
  eventType: string,
  eventId: string,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<EcosystemEventRecord> {
  return repository.enqueue({
    tenantId,
    eventType,
    eventId,
    payload,
    targetSystem: target,
    enabled: enabledFor(config, target),
  });
}

async function testEvent(
  repository: EcosystemEventsRepository,
  config: AdapterConfig,
  tenantId: string,
  target: EcosystemTarget,
): Promise<EcosystemEventRecord> {
  return enqueue(repository, config, target, "integration.test", `test-${target}`, tenantId, {
    message: "Cloud Commitment Portfolio Optimizer integration test",
    target_system: target,
  });
}

async function processNext(
  repository: EcosystemEventsRepository,
  config: AdapterConfig,
  http: AdapterHttpClient,
  setWorkflowExecutionId?: (
    tenantId: string,
    approvalId: string,
    executionId: string,
  ) => Promise<void>,
): Promise<{ processed: false } | { processed: true; status: string; eventId: string }> {
  const event = await repository.claimNext(new Date());
  if (!event) return { processed: false };
  if (!enabledFor(config, event.targetSystem)) {
    await repository.markFailed(event.id, "ADAPTER_DISABLED");
    return { processed: true, status: "failed", eventId: event.eventId };
  }
  try {
    const request = requestFor(config, event);
    const response = await http.fetch(request.url, request.init);
    if (response.status >= 200 && response.status < 300) {
      if (event.targetSystem === "workflow_engine" && setWorkflowExecutionId) {
        const approvalId = stringValue(event.payload.approval_id);
        const executionId = responseExecutionId(response.json);
        if (approvalId && executionId) {
          await setWorkflowExecutionId(event.tenantId, approvalId, executionId);
        }
      }
      await repository.markSent(event.id);
      return { processed: true, status: "sent", eventId: event.eventId };
    }
    if (event.attemptCount >= 5) {
      await repository.markFailed(event.id, `REMOTE_HTTP_${response.status}`);
      return { processed: true, status: "failed", eventId: event.eventId };
    }
    await repository.markRetry(
      event.id,
      new Date(Date.now() + backoffMs(event.attemptCount)),
      `REMOTE_HTTP_${response.status}`,
    );
    return { processed: true, status: "retrying", eventId: event.eventId };
  } catch (error) {
    const code = error instanceof AdapterTransportError ? error.code : "ADAPTER_REQUEST_FAILED";
    if (event.attemptCount >= 5) {
      await repository.markFailed(event.id, code);
      return { processed: true, status: "failed", eventId: event.eventId };
    }
    await repository.markRetry(
      event.id,
      new Date(Date.now() + backoffMs(event.attemptCount)),
      code,
    );
    return { processed: true, status: "retrying", eventId: event.eventId };
  }
}

function safeTargetUrl(baseUrl: string, path: string): string {
  const parsed = new URL(path, baseUrl);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw unavailable("ADAPTER_URL_INVALID");
  }
  return parsed.toString();
}

function requestFor(
  config: AdapterConfig,
  event: EcosystemEventRecord,
): { url: string; init: RequestInit } {
  if (event.targetSystem === "notification_hub") {
    return {
      url: safeTargetUrl(config.notificationHub.url, "/api/events"),
      init: jsonRequest(config.notificationHub.apiKey, event, "notification_hub"),
    };
  }
  if (event.targetSystem === "workflow_engine") {
    const workflowId = config.workflowEngine.approvalWorkflowId;
    if (!workflowId) throw unavailable("WORKFLOW_ID_MISSING");
    return {
      url: safeTargetUrl(
        config.workflowEngine.url,
        `/api/workflows/${encodeURIComponent(workflowId)}/execute`,
      ),
      init: jsonRequest(config.workflowEngine.apiKey, event, "workflow_engine"),
    };
  }
  throw unavailable("ENDPOINT_CONTRACT_UNVERIFIED");
}

function jsonRequest(
  apiKey: string,
  event: EcosystemEventRecord,
  target: "notification_hub" | "workflow_engine",
): RequestInit {
  const body =
    target === "workflow_engine"
      ? { event_id: event.eventId, trigger_data: event.payload }
      : {
          event_type: event.eventType,
          event_id: event.eventId,
          tenant_id: event.tenantId,
          payload: event.payload,
        };
  return {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "idempotency-key": event.eventId,
    },
    body: JSON.stringify(body),
  };
}

function adapterStatuses(config: AdapterConfig): readonly AdapterStatus[] {
  return [
    status(
      "notification_hub",
      config.notificationHub.enabled,
      Boolean(config.notificationHub.url && config.notificationHub.apiKey),
      "Notification Hub event mirror",
    ),
    status(
      "workflow_engine",
      config.workflowEngine.enabled,
      Boolean(
        config.workflowEngine.url &&
        config.workflowEngine.apiKey &&
        config.workflowEngine.approvalWorkflowId,
      ),
      "Workflow Engine approval trigger",
    ),
    {
      target_system: "invoice_reconciliation_engine",
      enabled: config.invoiceReconciliation.enabled,
      configured: config.invoiceReconciliation.contractVerified,
      state: config.invoiceReconciliation.enabled ? "unsupported" : "disabled",
      detail: config.invoiceReconciliation.enabled
        ? "Disabled until an exact endpoint contract is verified."
        : "No outbound calls; future adapter placeholder.",
    },
  ];
}

function status(
  target: EcosystemTarget,
  enabled: boolean,
  configured: boolean,
  detail: string,
): AdapterStatus {
  return {
    target_system: target,
    enabled,
    configured,
    state: !enabled ? "disabled" : configured ? "ready" : "degraded",
    detail,
  };
}

function enabledFor(config: AdapterConfig, target: EcosystemTarget): boolean {
  if (target === "notification_hub") return config.notificationHub.enabled;
  if (target === "workflow_engine") return config.workflowEngine.enabled;
  return false;
}

function backoffMs(attempt: number): number {
  return Math.min(60 * 60 * 1000, 1000 * 2 ** Math.max(0, attempt - 1));
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= 512 ? normalized : null;
}

function responseExecutionId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return (
    stringValue(record.execution_id) ?? stringValue(record.executionId) ?? stringValue(record.id)
  );
}

function unavailable(code: string): AppError {
  return new AppError({
    code,
    message: "The integration adapter is unavailable.",
    statusCode: 503,
  });
}
