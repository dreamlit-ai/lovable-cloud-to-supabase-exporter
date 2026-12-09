import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  buildFailureDiagnostics,
  classifyContainerFailure,
  classifyTargetDbAvailabilityFailure,
  getTargetLeftEmptyHint,
  isLikelyTargetDatabaseStorageExhaustion,
  TARGET_DB_NOT_EMPTY_HINT,
  TARGET_DB_STORAGE_EXHAUSTED,
  buildStorageMissingObjectsCsv,
  formatStorageMissingObjectsDescription,
  getDefaultPostgresSslMode,
  getTargetDbConnectionFailure,
  normalizePostgresUrl,
  normalizePostgresUrlWithCredentials,
  parseLogVerbosity,
  sanitizeLogText,
  sanitizeLogValue,
  sanitizeStoredLogText,
  type SourceType,
  withDefaultPostgresSslMode,
} from "@dreamlit/lovable-cloud-to-supabase-exporter-core";
import {
  formatStorageBucketSizeLimitFollowUp,
  getStorageCopyFailureDetails,
  getStorageCopyFailureHint,
  runStorageCopyEngine,
  toStorageFailureEventData as buildStorageFailureEventData,
  type StorageCopyObjectFailure,
  type StorageCopyProgress,
  type StorageCopySummary,
} from "@dreamlit/lovable-cloud-to-supabase-exporter-core/storage-copy";
import {
  createStorageHelperClient,
  createStorageHelperCopySource,
  findDatabaseBackupObjects,
  discoverStorageHelperObjects,
  sourceStorageHostFromSignedUrl,
  StorageHelperError,
  type StorageHelperClient,
} from "@dreamlit/lovable-cloud-to-supabase-exporter-core/storage-helper-source";
import {
  checkArchiveCompatibility,
  findManagedDataGaps,
  parseArchiveHeader,
  parseTocList,
  planBackupRestore,
  type ManagedTableAdjustment,
  type TocEntry,
} from "./backup-plan.js";
import { BackupDownloadError, downloadBackup, prepareArchiveFile } from "./backup-download.js";
import {
  BackupRestoreError,
  checkManagedDataFits,
  listArchive,
  restoreStorageObjectOwners,
  restoreLovableBackup,
  type BackupArchiveConnection,
  type BackupRestoreResult,
} from "./backup-restore.js";
import {
  createSourceStorageObjectEnumerator,
  type SourceStorageObjectEnumerator,
} from "@dreamlit/lovable-cloud-to-supabase-exporter-core/source-storage-discovery";
import {
  StorageExportEntrySkippedError,
  runStorageExportEngine,
  type StorageExportFileEntry,
  type StorageExportProgress,
} from "@dreamlit/lovable-cloud-to-supabase-exporter-core/storage-export";
import { ZipArtifactWriter, createSchemaSqlFilterStream } from "./archive-writer.js";
import { createArtifactStreamTimeoutController } from "./artifact-stream-lifecycle.js";
import {
  buildAuthUserMigrationSql,
  parseAuthUserMigrationSummary,
  type AuthUserMigrationSummary,
} from "./auth-users.js";
import {
  APP_SCHEMA_DISCOVERY_SQL,
  EXCLUDED_DATA_TABLES,
  MANAGED_SCHEMA_NAMES,
  formatSchemaInventory,
  getDataDumpSchemas,
  parseAppSchemaRows,
  toPgDumpSchemaArgs,
} from "./db-schemas.js";

type SourceEdgePayload = {
  supabase_db_url?: unknown;
  service_role_key?: unknown;
  error?: unknown;
  message?: unknown;
};

type SourceEdgeResolved = {
  sourceType: "lovable_edge_function";
  sourceDbUrl: string;
  sourceAdminKey: string | null;
  sourceProjectUrl: string;
};

type RuntimeSource = {
  sourceType: SourceType;
  sourceDbUrl: string;
  sourceAdminKey: string | null;
  sourceProjectUrl: string | null;
};

type SentryModule = typeof import("@sentry/node");

type RunnerErrorOptions = {
  exitCode: number;
  phase: string;
  failureClass: string;
  failureHint: string;
  monitorRawError?: string;
  errorExcerpt?: string | null;
  eventData?: Record<string, unknown>;
  alreadyReported?: boolean;
};

export class RunnerError extends Error {
  exitCode: number;
  phase: string;
  failureClass: string;
  failureHint: string;
  monitorRawError?: string;
  errorExcerpt?: string | null;
  eventData?: Record<string, unknown>;
  alreadyReported: boolean;

  constructor(message: string, options: RunnerErrorOptions) {
    super(message);
    this.exitCode = options.exitCode;
    this.phase = options.phase;
    this.failureClass = options.failureClass;
    this.failureHint = options.failureHint;
    this.monitorRawError = options.monitorRawError;
    this.errorExcerpt = options.errorExcerpt;
    this.eventData = options.eventData;
    this.alreadyReported = options.alreadyReported === true;
  }
}

const toStorageFailureEventData = (error: unknown): Record<string, unknown> | undefined => {
  const details = getStorageCopyFailureDetails(error);
  return details ? buildStorageFailureEventData(details) : undefined;
};

const buildStorageCopyOutcomeMessage = (
  objectsFailed: number,
  objectsSkippedMissing: number,
  objectsSkippedExisting: number,
  objectsSkippedOversized = 0,
): string => {
  const missingLabel = formatStorageMissingObjectsDescription(objectsSkippedMissing);
  const oversizedSuffix =
    objectsSkippedOversized > 0
      ? ` ${objectsSkippedOversized} file${objectsSkippedOversized === 1 ? " was" : "s were"} skipped because ${objectsSkippedOversized === 1 ? "it exceeds" : "they exceed"} the Supabase upload size limit.`
      : "";

  if (objectsFailed > 0) {
    const failureLabel = `${objectsFailed} object failure${objectsFailed === 1 ? "" : "s"}`;
    if (objectsSkippedMissing > 0 && objectsSkippedExisting > 0) {
      return `Storage copy completed with ${failureLabel}. ${missingLabel}, and existing Supabase objects were left in place.${oversizedSuffix}`;
    }
    if (objectsSkippedMissing > 0) {
      return `Storage copy completed with ${failureLabel}. ${missingLabel}.${oversizedSuffix}`;
    }
    if (objectsSkippedExisting > 0) {
      return `Storage copy completed with ${failureLabel}. Existing Supabase objects were left in place.${oversizedSuffix}`;
    }
    return `Storage copy completed with ${failureLabel}.${oversizedSuffix}`;
  }
  if (objectsSkippedMissing > 0 && objectsSkippedExisting > 0) {
    return `Storage copy completed. ${missingLabel}, and existing Supabase objects were left in place.${oversizedSuffix}`;
  }
  if (objectsSkippedMissing > 0) {
    return `Storage copy completed. ${missingLabel}.${oversizedSuffix}`;
  }
  if (objectsSkippedExisting > 0) {
    return `Storage copy completed. Existing Supabase objects were left in place.${oversizedSuffix}`;
  }
  return `Storage copy completed.${oversizedSuffix}`;
};

const buildStorageCopyFailureHintWithRetry = (
  primaryFailure: StorageCopyObjectFailure | null,
): string => {
  const base = getStorageCopyFailureHint(primaryFailure);
  return base.includes("Retry")
    ? base
    : `${base} Retry storage only to continue copying the remaining objects.`;
};

const buildFailedObjectSamplesData = (samples: StorageCopyObjectFailure[]) =>
  samples.map((sample) => ({
    message: sample.message,
    ...buildStorageFailureEventData(sample),
  }));

const buildStorageCopySummaryData = (
  summary: StorageCopySummary,
  extras: Record<string, unknown> = {},
): Record<string, unknown> => {
  const primaryFailure = summary.failedObjectSamples[0] ?? null;
  const followUps = storageBucketLimitFollowUps(summary);

  return {
    bucket_ids: summary.bucketIds,
    buckets_total: summary.bucketsTotal,
    buckets_created: summary.bucketsCreated,
    objects_total: summary.objectsTotal,
    objects_copied: summary.objectsCopied,
    objects_failed: summary.objectsFailed,
    objects_skipped_existing: summary.objectsSkippedExisting,
    objects_skipped_missing: summary.objectsSkippedMissing,
    objects_skipped_oversized: summary.objectsSkippedOversized,
    ...(summary.oversizedObjects.length > 0
      ? {
          oversized_objects: summary.oversizedObjects.map((object) => ({
            bucket_id: object.bucketId,
            object_path: object.objectPath,
            object_size_bytes: object.objectSizeBytes,
            status_code: object.statusCode,
          })),
        }
      : {}),
    ...(summary.objectsSkippedMissing > 0
      ? {
          missing_objects_description: formatStorageMissingObjectsDescription(
            summary.objectsSkippedMissing,
          ),
        }
      : {}),
    ...(summary.missingObjects.length > 0
      ? { missing_objects_csv: buildStorageMissingObjectsCsv(summary.missingObjects) }
      : {}),
    failed_objects_sample: buildFailedObjectSamplesData(summary.failedObjectSamples),
    ...(primaryFailure ? buildStorageFailureEventData(primaryFailure) : {}),
    ...(followUps.length > 0 ? { follow_ups: followUps } : {}),
    ...extras,
  };
};

type CallbackPayload = {
  callback_token: string;
  run_id: string;
  level: "info" | "warn" | "error";
  phase: string;
  message: string;
  data?: Record<string, unknown>;
  status?: "running" | "succeeded" | "failed";
  error?: string | null;
  finished_at?: string | null;
  debug_patch?: Record<string, unknown>;
};

const nowIso = () => new Date().toISOString();
const DEFAULT_STORAGE_JOB_CONCURRENCY = 32;
const DEFAULT_DOWNLOAD_STORAGE_CONCURRENCY = 32;
const DEFAULT_DOWNLOAD_STORAGE_MAX_IN_FLIGHT_BYTES = 64 * 1024 * 1024;
const STORAGE_OBJECT_QUERY_BATCH_SIZE = 2000;
const DEFAULT_ARTIFACT_LIVE_TIMEOUT_SECONDS = 30 * 60;
const DEFAULT_ARTIFACT_STREAM_STALL_TIMEOUT_SECONDS = 15 * 60;
const MAX_ARTIFACT_STREAM_ATTEMPTS = 5;
const ARTIFACT_CONTENT_TYPE = "application/zip";

const asNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const asPostgresUrl = (value: unknown): string | null => {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  return normalizePostgresUrl(raw);
};

const asBooleanEnv = (value: string | null): boolean =>
  value !== null && ["1", "true", "yes", "y", "on"].includes(value.trim().toLowerCase());

const requiredEnv = (name: string): string => {
  const value = asNonEmptyString(process.env[name]);
  if (!value) {
    throw new RunnerError(`Missing required env: ${name}`, {
      exitCode: 65,
      phase: "export.failed",
      failureClass: "runtime_config_invalid",
      failureHint: `Provide ${name} and retry.`,
    });
  }
  return value;
};

const optionalEnv = (name: string): string | null => asNonEmptyString(process.env[name]);
const logVerbosity = parseLogVerbosity(process.env.LOG_VERBOSITY);
const SCHEMA_RESTORE_FAILURE_CLASS = "schema_restore_failed";

const writeSanitizedText = (stream: NodeJS.WriteStream, text: string): void => {
  stream.write(sanitizeLogText(text));
};

const sanitizeLogRecord = (
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | null => {
  if (!data) return null;
  return sanitizeLogValue(data) as Record<string, unknown>;
};

const storageProcessMemory = (): Record<string, number> => {
  const { rss, heapUsed, external } = process.memoryUsage();
  return {
    process_rss_bytes: rss,
    process_heap_used_bytes: heapUsed,
    process_external_bytes: external,
  };
};

const logRuntime = (
  level: "info" | "warn" | "error" | "debug",
  message: string,
  data?: Record<string, unknown>,
): void => {
  if (level === "debug" && logVerbosity !== "debug") {
    return;
  }

  const sanitizedData = sanitizeLogRecord(data);
  let line = `[runtime][${level}] ${sanitizeLogText(message)}`;
  if (sanitizedData && Object.keys(sanitizedData).length > 0) {
    line += ` ${JSON.stringify(sanitizedData)}`;
  }
  line += "\n";

  if (level === "warn" || level === "error") {
    process.stderr.write(line);
    return;
  }

  process.stdout.write(line);
};

let sentryPromise: Promise<SentryModule | null> | null = null;

const initializeSentry = async (): Promise<SentryModule | null> => {
  const dsn = optionalEnv("SENTRY_DSN");
  if (!dsn) return null;

  if (!sentryPromise) {
    sentryPromise = import("@sentry/node")
      .then((Sentry) => {
        Sentry.init({
          dsn,
          tracesSampleRate: 0,
          maxValueLength: 32_000,
        });
        return Sentry;
      })
      .catch((error: unknown) => {
        logRuntime("warn", "sentry.init_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
  }

  return sentryPromise;
};

const captureRuntimeFailure = async (runnerError: RunnerError): Promise<void> => {
  const Sentry = await initializeSentry();
  if (!Sentry) {
    return;
  }

  try {
    const reportError = new Error(sanitizeLogText(runnerError.message));
    reportError.name =
      runnerError.failureClass === SCHEMA_RESTORE_FAILURE_CLASS
        ? "SchemaRestoreFailed"
        : "ExporterRuntimeFailed";

    Sentry.withScope((scope) => {
      scope.setTag("failure_class", runnerError.failureClass);
      scope.setTag("phase", runnerError.phase);
      scope.setTag("exit_code", String(runnerError.exitCode));
      const eventData = runnerError.eventData ?? {};
      const setEventDataTag = (tagName: string, fieldName: string) => {
        const value = eventData[fieldName];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          scope.setTag(tagName, String(value));
        }
      };
      setEventDataTag("storage_action", "storage_action");
      setEventDataTag("storage_project_role", "project_role");
      setEventDataTag("storage_status_code", "status_code");
      setEventDataTag("storage_error_name", "error_name");
      setEventDataTag("storage_error_code", "error_code");
      setEventDataTag("storage_error_cause_code", "error_cause_code");
      setEventDataTag("storage_request_body_kind", "request_body_kind");
      setEventDataTag("artifact_delivery_id", "artifact_delivery_id");
      setEventDataTag("artifact_delivery_stage", "last_observed_stage");
      setEventDataTag("artifact_request_count", "request_count");

      const jobId = optionalEnv("JOB_ID");
      if (jobId) scope.setTag("job_id", jobId);

      const runId = optionalEnv("RUN_ID");
      if (runId) scope.setTag("run_id", runId);

      const jobMode = optionalEnv("JOB_MODE");
      if (jobMode) scope.setTag("job_mode", jobMode);

      scope.setContext("runtime_failure", {
        message: sanitizeLogText(runnerError.message),
        error_excerpt: runnerError.errorExcerpt ?? null,
        raw_error: runnerError.monitorRawError ?? null,
        hint: sanitizeLogText(runnerError.failureHint),
        event_data: runnerError.eventData
          ? (sanitizeLogValue(runnerError.eventData) as Record<string, unknown>)
          : null,
      });

      Sentry.captureException(reportError);
    });

    await Sentry.flush(2000);
  } catch (error) {
    logRuntime("warn", "sentry.capture_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const attachSanitizedOutput = (
  stream: NodeJS.ReadableStream,
  target: NodeJS.WriteStream,
  onText: (text: string) => void,
) => {
  let pending = "";

  stream.setEncoding("utf8");
  stream.on("data", (text: string) => {
    onText(text);
    pending += text;

    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      writeSanitizedText(target, `${line}\n`);
    }
  });

  return () => {
    if (!pending) return;
    writeSanitizedText(target, pending);
    pending = "";
  };
};

const parseJsonPayload = (raw: string): SourceEdgePayload | null => {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as SourceEdgePayload;
  } catch {
    return null;
  }
};

const payloadErrorMessage = (payload: SourceEdgePayload | null): string | null => {
  if (!payload) return null;
  return asNonEmptyString(payload.error) ?? asNonEmptyString(payload.message);
};

const edgeFunctionOrigin = (edgeFunctionUrl: string): string => {
  const parsed = new URL(edgeFunctionUrl);
  return `${parsed.protocol}//${parsed.host}`;
};

const resolveSourceFromEdgeFunction = async (
  sourceEdgeFunctionUrl: string,
  sourceEdgeFunctionAccessKey: string,
): Promise<SourceEdgeResolved> => {
  logRuntime("debug", "source_edge_function.request", {
    source_edge_function_url: sourceEdgeFunctionUrl,
  });

  let response: Response;
  try {
    response = await fetch(sourceEdgeFunctionUrl, {
      method: "POST",
      headers: {
        "x-access-key": sourceEdgeFunctionAccessKey,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
  } catch {
    throw new RunnerError("Could not call Lovable Cloud edge function from export runtime.", {
      exitCode: 61,
      phase: "db_clone.failed",
      failureClass: "source_edge_function_resolve_failed",
      failureHint: "Check Lovable Cloud edge function URL/access key and network reachability.",
    });
  }

  const raw = await response.text();
  const payload = parseJsonPayload(raw);
  logRuntime("debug", "source_edge_function.response", {
    source_edge_function_url: sourceEdgeFunctionUrl,
    status: response.status,
    ok: response.ok,
  });
  if (payload === null) {
    throw new RunnerError("Lovable Cloud edge function returned invalid JSON.", {
      exitCode: 61,
      phase: "db_clone.failed",
      failureClass: "source_edge_function_resolve_failed",
      failureHint: "Return JSON with supabase_db_url and service_role_key.",
    });
  }

  if (!response.ok) {
    throw new RunnerError(
      payloadErrorMessage(payload) ??
        "Lovable Cloud edge function request failed inside export runtime.",
      {
        exitCode: 61,
        phase: "db_clone.failed",
        failureClass: "source_edge_function_resolve_failed",
        failureHint: "Check Lovable Cloud edge function URL/access key and function response.",
      },
    );
  }

  const sourceDbUrl = asPostgresUrl(payload.supabase_db_url);
  if (!sourceDbUrl) {
    throw new RunnerError("Lovable Cloud edge function response is missing supabase_db_url.", {
      exitCode: 61,
      phase: "db_clone.failed",
      failureClass: "source_edge_function_resolve_failed",
      failureHint: "Return a valid postgres URL in supabase_db_url.",
    });
  }
  if (!normalizePostgresUrlWithCredentials(sourceDbUrl)) {
    throw new RunnerError(
      "Lovable Cloud edge function returned a database URL without usable credentials.",
      {
        exitCode: 61,
        phase: "db_clone.failed",
        failureClass: "source_edge_function_resolve_failed",
        failureHint:
          "Update migrate-helper so supabase_db_url includes a username and password, then test again.",
      },
    );
  }

  return {
    sourceType: "lovable_edge_function",
    sourceDbUrl,
    sourceAdminKey: asNonEmptyString(payload.service_role_key),
    sourceProjectUrl: edgeFunctionOrigin(sourceEdgeFunctionUrl),
  };
};

const sourceTypeFromEnv = (fallback: SourceType): SourceType => {
  const raw = optionalEnv("SOURCE_TYPE");
  if (!raw) return fallback;
  if (raw === "lovable_edge_function" || raw === "postgres_url") return raw;
  throw new RunnerError("Unsupported SOURCE_TYPE.", {
    exitCode: 65,
    phase: "export.failed",
    failureClass: "runtime_config_invalid",
    failureHint: "Set SOURCE_TYPE to lovable_edge_function or postgres_url and retry.",
  });
};

const resolveRuntimeSource = async (): Promise<RuntimeSource> => {
  const sourceDbUrlEnv = optionalEnv("SOURCE_DB_URL");
  if (sourceDbUrlEnv) {
    const sourceDbUrl = asPostgresUrl(sourceDbUrlEnv);
    if (!sourceDbUrl) {
      throw new RunnerError("SOURCE_DB_URL is not a valid Postgres URL.", {
        exitCode: 65,
        phase: "export.failed",
        failureClass: "runtime_config_invalid",
        failureHint: "Provide a valid SOURCE_DB_URL and retry.",
      });
    }
    if (!normalizePostgresUrlWithCredentials(sourceDbUrl)) {
      throw new RunnerError("SOURCE_DB_URL must include a username and password.", {
        exitCode: 65,
        phase: "export.failed",
        failureClass: "runtime_config_invalid",
        failureHint: "Provide a SOURCE_DB_URL with non-empty credentials and retry.",
      });
    }

    return {
      sourceType: sourceTypeFromEnv("postgres_url"),
      sourceDbUrl,
      sourceAdminKey: null,
      sourceProjectUrl: optionalEnv("SOURCE_PROJECT_URL"),
    };
  }

  const sourceType = sourceTypeFromEnv("lovable_edge_function");
  if (sourceType === "postgres_url") {
    throw new RunnerError("SOURCE_DB_URL is required for SOURCE_TYPE=postgres_url.", {
      exitCode: 65,
      phase: "export.failed",
      failureClass: "runtime_config_invalid",
      failureHint: "Provide SOURCE_DB_URL and retry.",
    });
  }

  return resolveSourceFromEdgeFunction(
    requiredEnv("SOURCE_EDGE_FUNCTION_URL"),
    requiredEnv("SOURCE_EDGE_FUNCTION_ACCESS_KEY"),
  );
};

const runCommandCapture = async (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
  signal?: AbortSignal,
): Promise<string> => {
  return await new Promise<string>((resolve, reject) => {
    const startedAt = Date.now();
    const commandLine = [command, ...args].join(" ");
    logRuntime("info", "command.started", {
      command: commandLine,
      cwd: cwd ?? null,
    });

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
      cwd,
      signal,
    });

    let stdout = "";
    let stderr = "";

    const flushStdout = attachSanitizedOutput(child.stdout, process.stdout, (text) => {
      stdout += text;
    });
    const flushStderr = attachSanitizedOutput(child.stderr, process.stderr, (text) => {
      stderr += text;
    });

    child.on("error", reject);
    child.on("close", (code) => {
      flushStdout();
      flushStderr();

      const durationMs = Date.now() - startedAt;
      logRuntime((code ?? 1) === 0 ? "info" : "warn", "command.finished", {
        command: commandLine,
        exit_code: code ?? 1,
        duration_ms: durationMs,
      });

      if ((code ?? 1) === 0) {
        resolve(stdout.trim());
        return;
      }
      const output = [stdout.trim(), stderr.trim(), `exit code: ${code ?? 1}`]
        .filter(Boolean)
        .join("\n");
      reject(new Error(sanitizeLogText(output)));
    });
  });
};

const runCommandStream = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
  signal?: AbortSignal,
): { stdout: NodeJS.ReadableStream; completed: Promise<void> } => {
  const startedAt = Date.now();
  const commandLine = [command, ...args].join(" ");
  logRuntime("info", "command.started", {
    command: commandLine,
    cwd: cwd ?? null,
  });

  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env,
    cwd,
    signal,
  });
  if (!child.stdout || !child.stderr) {
    throw new Error(`Could not capture ${command} output streams.`);
  }

  let stderrOutput = "";
  const flushStderr = attachSanitizedOutput(child.stderr, process.stderr, (text) => {
    stderrOutput += text;
  });

  const completed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      flushStderr();

      const durationMs = Date.now() - startedAt;
      logRuntime((code ?? 1) === 0 ? "info" : "warn", "command.finished", {
        command: commandLine,
        exit_code: code ?? 1,
        duration_ms: durationMs,
      });

      if ((code ?? 1) === 0) {
        resolve();
        return;
      }

      reject(new Error(`${stderrOutput}\nexit code: ${code ?? 1}`.trim()));
    });
  });

  return {
    stdout: child.stdout,
    completed,
  };
};

const parseCsvEnv = (name: string): string[] =>
  (optionalEnv(name) ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const uniqueSorted = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort((left, right) => left.localeCompare(right));

const excludedDataTablesFromEnv = (): string[] =>
  uniqueSorted([...EXCLUDED_DATA_TABLES, ...parseCsvEnv("EXCLUDE_DATA_TABLES")]);

const buildDownloadManifest = (includeStorage: boolean): string =>
  `${JSON.stringify(
    {
      generated_at: nowIso(),
      db: {
        schema_file: "db/schema.sql",
        data_file: "db/data.sql",
      },
      ...(includeStorage
        ? {
            storage: {
              root: "storage/",
              buckets_manifest: "storage/buckets.json",
            },
          }
        : {}),
    },
    null,
    2,
  )}\n`;

const appendDatabaseDumpEntries = async (
  sourceDbUrl: string,
  artifactWriter: ZipArtifactWriter,
  options: {
    sourceType: SourceType;
    excludeDataTables: string[];
    signal?: AbortSignal;
  },
): Promise<void> => {
  options.signal?.throwIfAborted();
  await artifactWriter.appendText(
    "manifest.json",
    buildDownloadManifest(options.sourceType === "lovable_edge_function"),
  );
  const appSchemas = await discoverSourceAppSchemas(sourceDbUrl);
  const dataSchemas = getDataDumpSchemas(appSchemas, {
    includeAuthSchema: options.sourceType === "lovable_edge_function",
  });

  const schemaDump = runCommandStream(
    "pg_dump",
    [
      sourceDbUrl,
      "--format=plain",
      "--schema-only",
      ...toPgDumpSchemaArgs(appSchemas),
      "--no-owner",
      "--no-acl",
    ],
    process.env,
    undefined,
    options.signal,
  );
  await artifactWriter.appendEntry({
    name: "db/schema.sql",
    body: schemaDump.stdout.pipe(createSchemaSqlFilterStream()),
  });
  await schemaDump.completed.catch((error) => {
    throw new RunnerError(error instanceof Error ? error.message : "Schema dump failed.", {
      exitCode: 41,
      phase: "db_clone.failed",
      failureClass: "source_schema_dump_failed",
      failureHint: "Verify Lovable Cloud DB reachability and pg_dump permissions.",
    });
  });

  const dataDump = runCommandStream(
    "pg_dump",
    [
      sourceDbUrl,
      "--format=plain",
      "--data-only",
      ...toPgDumpSchemaArgs(dataSchemas),
      ...options.excludeDataTables.map((table) => `--exclude-table=${table}`),
      "--no-owner",
      "--no-acl",
    ],
    process.env,
    undefined,
    options.signal,
  );
  await artifactWriter.appendEntry({
    name: "db/data.sql",
    body: dataDump.stdout,
  });
  await dataDump.completed.catch((error) => {
    throw new RunnerError(error instanceof Error ? error.message : "Data dump failed.", {
      exitCode: 42,
      phase: "db_clone.failed",
      failureClass: "source_data_dump_failed",
      failureHint: "Verify Lovable Cloud DB permissions and pg_dump connectivity.",
    });
  });

  logRuntime("info", "download_export.db_artifacts_streamed", {
    schema_file: "db/schema.sql",
    data_file: "db/data.sql",
    manifest_file: "manifest.json",
    app_schemas: appSchemas,
    data_schemas: dataSchemas,
    excluded_data_tables: options.excludeDataTables,
  });
};

const isWebReadableStream = (value: unknown): value is ReadableStream<Uint8Array> =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ReadableStream<Uint8Array>).getReader === "function";

const localSpoolErrorCodes = new Set(["EACCES", "EMFILE", "ENFILE", "ENOSPC", "EROFS"]);

const errorCode = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof causeCode === "string" ? causeCode : null;
};

const appendStorageExportEntry = async (
  artifactWriter: ZipArtifactWriter,
  entry: StorageExportFileEntry,
  signal?: AbortSignal,
): Promise<void> => {
  signal?.throwIfAborted();
  if (!isWebReadableStream(entry.body)) {
    await artifactWriter.appendEntry({
      name: entry.relativePath,
      body: entry.body,
    });
    return;
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), "storage-export-"));
  const tempPath = path.join(tempDir, "object");
  try {
    try {
      await pipeline(
        Readable.fromWeb(entry.body as WebReadableStream<Uint8Array>),
        createWriteStream(tempPath),
        { signal },
      );
    } catch (error) {
      const code = errorCode(error);
      throw new StorageExportEntrySkippedError(
        error instanceof Error ? error.message : "Storage object stream could not be spooled.",
        {
          cause: error,
          retryable: code === null || !localSpoolErrorCodes.has(code),
        },
      );
    }

    await artifactWriter.appendEntry({
      name: entry.relativePath,
      body: createReadStream(tempPath),
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

const finalizeZipArtifact = async (
  artifactWriter: ZipArtifactWriter,
  context: {
    artifactOutputPath?: string | null;
    artifactFileName: string;
    delivery: "filesystem" | "live_stream";
  },
): Promise<void> => {
  await artifactWriter.finalize().catch((error) => {
    throw new RunnerError(error instanceof Error ? error.message : "ZIP archive creation failed.", {
      exitCode: 66,
      phase: "download.failed",
      failureClass: "artifact_archive_failed",
      failureHint: "Retry the ZIP export. If it persists, inspect runtime logs.",
    });
  });

  logRuntime("info", "artifact_archive.created", {
    artifact_output_path: context.artifactOutputPath ?? null,
    artifact_file_name: context.artifactFileName,
    artifact_delivery: context.delivery,
    artifact_total_size: artifactWriter.bytesWritten(),
  });
};

const parseIntegerEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(optionalEnv(name) ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
};

const postDownloadArtifactReady = async (
  postProgress: ReturnType<typeof buildCallbackPoster>,
  data: Record<string, unknown>,
): Promise<void> => {
  await postProgress({
    level: "info",
    phase: "artifact_delivery.ready",
    message: "ZIP artifact is ready to stream.",
    status: "running",
    data,
  });
};

const buildDownloadSuccessPayload = (
  artifactFileName: string,
  artifactTotalSize: number | null,
  artifactDelivery: "filesystem" | "live" | "live_stream",
  artifactExpiresAt?: string | null,
) => ({
  artifact_file_name: artifactFileName,
  artifact_total_size: artifactTotalSize,
  artifact_delivery: artifactDelivery,
  ...(artifactExpiresAt ? { artifact_expires_at: artifactExpiresAt } : {}),
});

const serveArtifactLiveFile = async (
  artifactPath: string,
  postProgress: ReturnType<typeof buildCallbackPoster>,
): Promise<void> => {
  const port = parseIntegerEnv("ARTIFACT_LIVE_PORT", 0);
  if (port <= 0) {
    const artifactInfo = await stat(artifactPath);
    logRuntime("info", "artifact_delivery.completed", {
      artifact_path: artifactPath,
      delivery: "filesystem_only",
    });
    await postProgress({
      level: "info",
      phase: "download.succeeded",
      message: "ZIP export completed.",
      status: "succeeded",
      finished_at: nowIso(),
      error: null,
      data: buildDownloadSuccessPayload(
        path.basename(artifactPath),
        artifactInfo.size,
        "filesystem",
      ),
    });
    return;
  }

  const timeoutSeconds = parseIntegerEnv(
    "ARTIFACT_LIVE_TIMEOUT_SECONDS",
    DEFAULT_ARTIFACT_LIVE_TIMEOUT_SECONDS,
  );
  const artifactInfo = await stat(artifactPath);
  const fileName = path.basename(artifactPath);
  logRuntime("info", "artifact_delivery.ready", {
    artifact_file_name: fileName,
    artifact_total_size: artifactInfo.size,
    port,
    timeout_seconds: timeoutSeconds,
  });

  await new Promise<void>((resolve, reject) => {
    const artifactExpiresAt = new Date(Date.now() + timeoutSeconds * 1000).toISOString();
    const server = createServer(async (req, res) => {
      if (req.method !== "GET" || req.url !== "/artifact") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found.");
        return;
      }

      const stream = createReadStream(artifactPath);
      let settled = false;
      const complete = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        server.close(() => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      };

      res.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Content-Length": String(artifactInfo.size),
        "Content-Type": ARTIFACT_CONTENT_TYPE,
      });

      stream.on("error", (error) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end("Artifact read failed.");
        complete(error instanceof Error ? error : new Error("Artifact read failed."));
      });

      res.on("finish", () => {
        complete();
      });

      res.on("close", () => {
        if (!res.writableEnded) {
          complete(new Error("Artifact stream closed before completion."));
        }
      });

      stream.pipe(res);
    });

    server.on("error", (error) => {
      clearTimeout(timeoutId);
      reject(error);
    });

    const timeoutId = setTimeout(() => {
      server.close(() => resolve());
    }, timeoutSeconds * 1000);
    timeoutId.unref();

    server.listen(port, "0.0.0.0", () => {
      logRuntime("info", "artifact_delivery.live", {
        artifact_file_name: fileName,
        artifact_total_size: artifactInfo.size,
        port,
      });
      void postDownloadArtifactReady(
        postProgress,
        buildDownloadSuccessPayload(fileName, artifactInfo.size, "live", artifactExpiresAt),
      ).catch((error) => {
        clearTimeout(timeoutId);
        server.close(() => {
          reject(error instanceof Error ? error : new Error("Progress callback failed."));
        });
      });
    });
  });
};

export const serveArtifactLiveStream = async (
  artifactFileName: string,
  postProgress: ReturnType<typeof buildCallbackPoster>,
  createArtifactGeneration: () => (
    artifactWriter: ZipArtifactWriter,
    signal: AbortSignal,
  ) => Promise<void>,
): Promise<void> => {
  const port = parseIntegerEnv("ARTIFACT_LIVE_PORT", 0);
  if (port <= 0) {
    throw new RunnerError("Streaming artifact delivery requires ARTIFACT_LIVE_PORT.", {
      exitCode: 65,
      phase: "download.failed",
      failureClass: "runtime_config_invalid",
      failureHint: "Set ARTIFACT_LIVE_PORT or use the filesystem artifact flow.",
    });
  }

  const timeoutSeconds = parseIntegerEnv(
    "ARTIFACT_LIVE_TIMEOUT_SECONDS",
    DEFAULT_ARTIFACT_LIVE_TIMEOUT_SECONDS,
  );
  const streamStallTimeoutSeconds = parseIntegerEnv(
    "ARTIFACT_STREAM_STALL_TIMEOUT_SECONDS",
    DEFAULT_ARTIFACT_STREAM_STALL_TIMEOUT_SECONDS,
  );

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let requestCount = 0;
    let attemptCount = 0;
    let unmatchedRequestCount = 0;
    let lastObservedStage = "runtime_ready";
    let artifactDeliveryId: string | null = null;
    let deliveryProgressChain = Promise.resolve();
    let terminalFailurePending = false;
    type ActiveAttempt = {
      attempt: number;
      artifactDeliveryId: string | null;
      response: import("node:http").ServerResponse;
      activityStream: PassThrough;
      artifactWriter: ZipArtifactWriter;
      abortController: AbortController;
      firstByteReported: boolean;
      lastObservedStage: string;
      aborted: boolean;
      terminal: boolean;
    };
    let activeAttempt: ActiveAttempt | null = null;
    const artifactExpiresAt = new Date(Date.now() + timeoutSeconds * 1000).toISOString();

    const reportDeliveryStage = (
      phase: string,
      message: string,
      data: Record<string, unknown>,
      level: "info" | "warn" = "info",
    ): void => {
      deliveryProgressChain = deliveryProgressChain
        .then(() =>
          postProgress({
            level,
            phase,
            message,
            status: "running",
            data,
          }),
        )
        .catch((error) => {
          logRuntime("warn", "artifact_delivery.progress_callback_failed", {
            phase,
            error: error instanceof Error ? error.message : "unknown",
          });
        });
    };

    const abortAttemptStreams = (attempt: ActiveAttempt, error: Error): void => {
      attempt.abortController.abort(error);
      attempt.artifactWriter.abort(error);
      attempt.activityStream.destroy(error);
      attempt.response.destroy(error);
    };

    const streamAbortedError = (attempt: ActiveAttempt, bytesWritten: number): RunnerError =>
      new RunnerError("ZIP download stream closed before the file finished.", {
        exitCode: 71,
        phase: "download.failed",
        failureClass: "artifact_delivery_stream_aborted",
        failureHint: "Start a new ZIP export and keep the download running until it finishes.",
        eventData: {
          artifact_delivery_id: attempt.artifactDeliveryId,
          attempts: attempt.attempt,
          last_observed_stage: attempt.lastObservedStage,
          bytes_written: bytesWritten,
        },
      });

    const abortAttempt = (attempt: ActiveAttempt, message: string): void => {
      if (settled || attempt.aborted || attempt.terminal) return;
      attempt.aborted = true;
      const bytesWritten = attempt.artifactWriter.bytesWritten();
      lastObservedStage = attempt.lastObservedStage;
      const error = streamAbortedError(attempt, bytesWritten);
      activeAttempt = null;
      abortAttemptStreams(attempt, error);
      logRuntime("warn", "artifact_delivery.stream_aborted", {
        artifact_delivery_id: attempt.artifactDeliveryId,
        attempt: attempt.attempt,
        bytes_written: bytesWritten,
        last_observed_stage: attempt.lastObservedStage,
      });
      reportDeliveryStage(
        "artifact_delivery.stream_aborted",
        message,
        {
          artifact_delivery_id: attempt.artifactDeliveryId,
          attempt: attempt.attempt,
          bytes_written: bytesWritten,
          last_observed_stage: attempt.lastObservedStage,
        },
        "warn",
      );

      if (attempt.attempt >= MAX_ARTIFACT_STREAM_ATTEMPTS) {
        terminalFailurePending = true;
        timeoutController.stop();
        void deliveryProgressChain.then(() => settle(error));
        return;
      }

      timeoutController.retryWaiting();
    };

    const settle = (error?: Error): boolean => {
      if (settled) return false;
      settled = true;
      timeoutController.stop();
      if (error) {
        if (activeAttempt) {
          activeAttempt.terminal = true;
          abortAttemptStreams(activeAttempt, error);
          activeAttempt = null;
        }
      }
      server.closeAllConnections();
      server.close(() => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
      return true;
    };

    const server = createServer((req, res) => {
      requestCount += 1;
      artifactDeliveryId =
        typeof req.headers["x-artifact-delivery-id"] === "string"
          ? req.headers["x-artifact-delivery-id"]
          : artifactDeliveryId;
      logRuntime("info", "artifact_delivery.runtime_request_received", {
        artifact_delivery_id: artifactDeliveryId,
        method: req.method ?? null,
        path: req.url ?? null,
        request_count: requestCount,
      });

      if (req.method !== "GET" || req.url !== "/artifact") {
        unmatchedRequestCount += 1;
        lastObservedStage = "request_rejected";
        logRuntime("warn", "artifact_delivery.runtime_request_rejected", {
          artifact_delivery_id: artifactDeliveryId,
          method: req.method ?? null,
          path: req.url ?? null,
          reason: "method_or_path_mismatch",
          unmatched_request_count: unmatchedRequestCount,
        });
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found.");
        return;
      }

      if (activeAttempt || terminalFailurePending) {
        logRuntime("warn", "artifact_delivery.runtime_request_rejected", {
          artifact_delivery_id: artifactDeliveryId,
          reason: "stream_in_flight",
          attempt: activeAttempt?.attempt ?? attemptCount,
        });
        res.writeHead(409, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Artifact stream is already in progress.");
        return;
      }

      attemptCount += 1;
      const attempt = attemptCount;
      const attemptDeliveryId =
        typeof req.headers["x-artifact-delivery-id"] === "string"
          ? req.headers["x-artifact-delivery-id"]
          : artifactDeliveryId;
      lastObservedStage = "request_accepted";
      timeoutController.requestStarted();
      logRuntime("info", "artifact_delivery.request_accepted", {
        artifact_delivery_id: attemptDeliveryId,
        attempt,
        request_count: requestCount,
      });
      reportDeliveryStage(
        "artifact_delivery.request_accepted",
        "ZIP artifact request reached the export runtime.",
        {
          artifact_delivery_id: attemptDeliveryId,
          attempt,
          request_count: requestCount,
        },
      );
      res.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${artifactFileName}"`,
        "Content-Type": ARTIFACT_CONTENT_TYPE,
      });
      lastObservedStage = "headers_sent";

      const activityStream = new PassThrough();
      const artifactWriter = ZipArtifactWriter.createWritable(activityStream);
      const abortController = new AbortController();
      const currentAttempt: ActiveAttempt = {
        attempt,
        artifactDeliveryId: attemptDeliveryId,
        response: res,
        activityStream,
        artifactWriter,
        abortController,
        firstByteReported: false,
        lastObservedStage: "headers_sent",
        aborted: false,
        terminal: false,
      };
      activeAttempt = currentAttempt;
      activityStream.on("data", (chunk: Buffer) => {
        timeoutController.activityObserved();
        if (currentAttempt.firstByteReported) return;
        currentAttempt.firstByteReported = true;
        currentAttempt.lastObservedStage = "first_byte";
        lastObservedStage = "first_byte";
        logRuntime("info", "artifact_delivery.first_byte", {
          artifact_delivery_id: attemptDeliveryId,
          attempt,
          first_chunk_bytes: chunk.byteLength,
        });
        reportDeliveryStage("artifact_delivery.first_byte", "ZIP artifact streaming started.", {
          artifact_delivery_id: attemptDeliveryId,
          attempt,
          first_chunk_bytes: chunk.byteLength,
        });
      });
      const responseFinished = pipeline(activityStream, res);
      void responseFinished.catch(() => undefined);
      res.on("close", () => {
        if (res.writableFinished) return;
        abortAttempt(
          currentAttempt,
          "ZIP artifact streaming was interrupted; waiting for another download attempt.",
        );
      });
      void (async () => {
        try {
          // The factory is invoked for every accepted GET. It must create a
          // fresh producer (including fresh pg_dump and source object streams)
          // so retries always regenerate the ZIP from byte zero.
          const generateArtifact = createArtifactGeneration();
          await generateArtifact(artifactWriter, abortController.signal);
          await finalizeZipArtifact(artifactWriter, {
            artifactFileName,
            artifactOutputPath: null,
            delivery: "live_stream",
          });
          // Archive finalization only proves the ZIP producer is done. Wait for
          // the HTTP response to drain before reporting the job as successful.
          await responseFinished;
          if (settled || currentAttempt.aborted) return;
          currentAttempt.terminal = true;
          activeAttempt = null;
          const artifactTotalSize = artifactWriter.bytesWritten();
          logRuntime("info", "artifact_delivery.completed", {
            artifact_file_name: artifactFileName,
            artifact_total_size: artifactTotalSize,
            delivery: "live_stream",
            artifact_delivery_id: attemptDeliveryId,
            attempt,
          });
          // Once generation and the response stream are complete, the worker
          // callback is the only remaining terminal operation. Do not let a
          // delivery timer race it and emit a contradictory failure.
          timeoutController.stop();
          await deliveryProgressChain;
          await postProgress({
            level: "info",
            phase: "download.succeeded",
            message: "ZIP export completed.",
            status: "succeeded",
            finished_at: nowIso(),
            error: null,
            data: {
              ...buildDownloadSuccessPayload(artifactFileName, artifactTotalSize, "live_stream"),
              artifact_delivery_id: attemptDeliveryId,
              attempt,
            },
          });
          settle();
        } catch (error) {
          if (currentAttempt.aborted || settled) return;
          const normalized = error instanceof Error ? error : new Error("Artifact stream failed.");
          currentAttempt.terminal = true;
          artifactWriter.abort(normalized);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Artifact stream failed.");
          } else {
            res.destroy(normalized);
          }
          settle(normalized);
        }
      })();
    });

    server.on("error", (error) => {
      settle(error instanceof Error ? error : new Error("Artifact server failed."));
    });

    const timeoutController = createArtifactStreamTimeoutController({
      idleTimeoutMs: timeoutSeconds * 1000,
      stallTimeoutMs: streamStallTimeoutSeconds * 1000,
      onIdleTimeout: () =>
        settle(
          new RunnerError("The ZIP download did not start before the download window expired.", {
            exitCode: 70,
            phase: "download.failed",
            failureClass: "artifact_delivery_timeout",
            failureHint: "Start a new ZIP export, then click Download ZIP as soon as it is ready.",
            eventData: {
              artifact_delivery_id: artifactDeliveryId,
              last_observed_stage: lastObservedStage,
              request_count: requestCount,
              unmatched_request_count: unmatchedRequestCount,
            },
          }),
        ),
      onStallTimeout: () =>
        activeAttempt
          ? abortAttempt(
              activeAttempt,
              "ZIP artifact streaming stalled; waiting for another download attempt.",
            )
          : undefined,
    });

    server.listen(port, "0.0.0.0", () => {
      logRuntime("info", "artifact_delivery.ready", {
        artifact_file_name: artifactFileName,
        artifact_total_size: null,
        port,
        idle_timeout_seconds: timeoutSeconds,
        stream_stall_timeout_seconds: streamStallTimeoutSeconds,
      });
      void postDownloadArtifactReady(
        postProgress,
        buildDownloadSuccessPayload(artifactFileName, null, "live_stream", artifactExpiresAt),
      ).catch((error) => {
        settle(error instanceof Error ? error : new Error("Progress callback failed."));
      });
    });
  });
};

const runDownloadArtifactExport = async (
  artifactWriter: ZipArtifactWriter,
  input: {
    resolvedSource: RuntimeSource;
    sourceProjectUrl: string | null;
    concurrency: number;
    maxInflightBytes: number;
    excludeDataTables: string[];
    postProgress: ReturnType<typeof buildCallbackPoster>;
    signal?: AbortSignal;
  },
): Promise<void> => {
  input.signal?.throwIfAborted();
  await input.postProgress({
    level: "info",
    phase: "db_clone.started",
    message: "Database export started.",
    status: "running",
  });
  await appendDatabaseDumpEntries(input.resolvedSource.sourceDbUrl, artifactWriter, {
    sourceType: input.resolvedSource.sourceType,
    excludeDataTables: input.excludeDataTables,
    signal: input.signal,
  });
  await input.postProgress({
    level: "info",
    phase: "db_clone.succeeded",
    message: "Database export completed.",
    status: "running",
  });

  if (input.resolvedSource.sourceType === "postgres_url") {
    await input.postProgress({
      level: "info",
      phase: "storage_copy.skipped",
      message: "Storage export skipped for Postgres URL source.",
      status: "running",
      data: {
        reason: "postgres_url_source_has_no_supabase_storage",
      },
    });
    return;
  }

  if (!input.resolvedSource.sourceAdminKey) {
    throw new RunnerError("Lovable Cloud edge function response is missing service_role_key.", {
      exitCode: 62,
      phase: "storage_copy.failed",
      failureClass: "source_admin_key_missing",
      failureHint: "Redeploy the migrate-helper that returns service_role_key and retry.",
    });
  }

  await input.postProgress({
    level: "info",
    phase: "storage_copy.started",
    message: "Storage export started.",
    status: "running",
    data: {
      source_project_url: input.sourceProjectUrl,
      concurrency: input.concurrency,
      max_in_flight_bytes: input.maxInflightBytes,
    },
  });

  const sourceObjectEnumerator = await resolveSourceObjectEnumerator({
    sourceDbUrl: input.resolvedSource.sourceDbUrl,
    postProgress: input.postProgress,
    signal: input.signal,
  });

  const summary = await runStorageExportEngine({
    sourceProjectUrl: input.sourceProjectUrl ?? input.resolvedSource.sourceProjectUrl ?? "",
    sourceAdminKey: input.resolvedSource.sourceAdminKey,
    concurrency: input.concurrency,
    maxInflightBytes: input.maxInflightBytes,
    signal: input.signal,
    sourceObjectEnumerator,
    writeFile: async (entry) => {
      input.signal?.throwIfAborted();
      await appendStorageExportEntry(artifactWriter, entry, input.signal);
    },
    onStage: async (stage) => {
      logRuntime("debug", "storage_export.stage", {
        stage: stage.stage,
        ...stage.data,
      });
      await input.postProgress({
        level: "info",
        phase: "storage_copy.debug",
        message: stage.message,
        status: "running",
        data: {
          stage: stage.stage,
          ...stage.data,
        },
      });
    },
    onProgress: async (progress: StorageExportProgress) => {
      const memory = storageProcessMemory();
      logRuntime("debug", "storage_export.progress", {
        bucket_id: progress.bucketId,
        prefix: progress.prefix,
        buckets_processed: progress.bucketsProcessed,
        buckets_total: progress.bucketsTotal,
        prefixes_scanned: progress.prefixesScanned,
        scan_complete: progress.scanComplete,
        objects_total: progress.objectsTotal,
        objects_copied: progress.objectsCopied,
        objects_skipped_missing: progress.objectsSkippedMissing,
        ...memory,
      });
      await input.postProgress({
        level: "info",
        phase: "storage_copy.progress",
        message: "Storage export in progress.",
        status: "running",
        data: {
          bucket_id: progress.bucketId,
          prefix: progress.prefix,
          buckets_processed: progress.bucketsProcessed,
          buckets_total: progress.bucketsTotal,
          prefixes_scanned: progress.prefixesScanned,
          scan_complete: progress.scanComplete,
          objects_total: progress.objectsTotal,
          objects_copied: progress.objectsCopied,
          objects_skipped_missing: progress.objectsSkippedMissing,
          ...memory,
        },
      });
    },
  }).catch((error) => {
    throw new RunnerError(asNonEmptyString((error as Error)?.message) ?? "Storage export failed.", {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_export_failed",
      failureHint: "Check Lovable Cloud admin key and storage bucket/object permissions.",
    });
  });

  logRuntime("info", "storage_export.summary", {
    bucket_ids: summary.bucketIds,
    buckets_total: summary.bucketsTotal,
    objects_total: summary.objectsTotal,
    objects_copied: summary.objectsCopied,
    objects_skipped_missing: summary.objectsSkippedMissing,
    concurrency: input.concurrency,
    max_in_flight_bytes: input.maxInflightBytes,
  });

  await input.postProgress({
    level: "info",
    phase: summary.objectsSkippedMissing > 0 ? "storage_copy.partial" : "storage_copy.succeeded",
    message:
      summary.objectsSkippedMissing > 0
        ? `${formatStorageMissingObjectsDescription(summary.objectsSkippedMissing)}.`
        : "Storage export completed.",
    status: "running",
    data: {
      bucket_ids: summary.bucketIds,
      buckets_total: summary.bucketsTotal,
      buckets_created: 0,
      objects_total: summary.objectsTotal,
      objects_copied: summary.objectsCopied,
      objects_skipped_missing: summary.objectsSkippedMissing,
      ...(summary.objectsSkippedMissing > 0
        ? {
            missing_objects_description: formatStorageMissingObjectsDescription(
              summary.objectsSkippedMissing,
            ),
          }
        : {}),
      ...(summary.missingObjects.length > 0
        ? { missing_objects_csv: buildStorageMissingObjectsCsv(summary.missingObjects) }
        : {}),
      concurrency: input.concurrency,
    },
  });
};

type TargetDbInspection = {
  publicRelations: number;
  publicRoutines: number;
  publicRoutineNames: string[];
  customSchemaObjects: number;
  customSchemaObjectNames: string[];
  authUsers: number;
};

type DbCloneStage =
  | "prepare_extensions"
  | "dump_schema"
  | "dump_data"
  | "restore_schema"
  | "restore_data"
  | "restore_post_data"
  | "completed";

type DbCloneResult = {
  extensionSetupWarnings: string[];
  schemaRestoreSkips: string[];
};

const isTargetDbEmpty = (inspection: TargetDbInspection): boolean =>
  inspection.publicRelations === 0 &&
  inspection.customSchemaObjects === 0 &&
  inspection.authUsers === 0;

const describeBlockingTargetDbContents = (inspection: TargetDbInspection) => {
  const parts: string[] = [];
  if (inspection.publicRelations > 0) {
    parts.push(
      `${inspection.publicRelations} public table${inspection.publicRelations === 1 ? "" : "s"}`,
    );
  }
  if (inspection.authUsers > 0) {
    parts.push(`${inspection.authUsers} auth user${inspection.authUsers === 1 ? "" : "s"}`);
  }
  if (inspection.customSchemaObjects > 0) {
    parts.push(
      `${inspection.customSchemaObjects} custom schema object${
        inspection.customSchemaObjects === 1 ? "" : "s"
      }`,
    );
  }
  return parts.join(", ");
};

export const assertTargetDbConnection = async (
  targetDbUrl: string,
  failurePhase = "target_validation.failed",
): Promise<void> => {
  const psqlTargetDbUrl = withDefaultPostgresSslMode(targetDbUrl);
  await runCommandCapture(
    "psql",
    [psqlTargetDbUrl, "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-Atqc", "SELECT 1;"],
    buildPsqlEnv(targetDbUrl),
  ).catch((error) => {
    const raw = error instanceof Error ? error.message : "unknown";
    const diagnostics = buildFailureDiagnostics(raw, { exitCode: 67 });
    const psqlDiagnostic = diagnostics.error_excerpt ?? sanitizeStoredLogText(raw, 4_000);
    const failure = getTargetDbConnectionFailure(raw);
    throw new RunnerError(failure.message, {
      exitCode: 67,
      phase: failurePhase,
      failureClass: failure.failureClass,
      failureHint: failure.hint,
      monitorRawError: diagnostics.monitor_raw_error,
      errorExcerpt: diagnostics.error_excerpt,
      eventData: {
        error: psqlDiagnostic,
        psql_diagnostic: psqlDiagnostic,
      },
    });
  });
};

const inspectTargetDb = async (
  targetDbUrl: string,
  options: { enforceEmpty?: boolean } = {},
): Promise<TargetDbInspection> => {
  await assertTargetDbConnection(targetDbUrl);

  const psqlTargetDbUrl = withDefaultPostgresSslMode(targetDbUrl);
  const managedSchemaValues = managedSchemaValuesSql();
  const inspectionRaw = await runCommandCapture(
    "psql",
    [
      psqlTargetDbUrl,
      "--no-psqlrc",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atqc",
      `WITH managed_schema(name) AS (VALUES ${managedSchemaValues}),
       custom_schema AS (
         SELECT n.oid, n.nspname
         FROM pg_namespace n
         WHERE n.nspname <> 'public'
           AND n.nspname !~ '^pg_'
           AND NOT EXISTS (
             SELECT 1
             FROM managed_schema m
             WHERE m.name = n.nspname
           )
       ),
       custom_schema_object AS (
         SELECT DISTINCT 'relation' AS object_kind, n.nspname, c.relname AS object_name
         FROM pg_class c
         JOIN custom_schema n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
           AND NOT EXISTS (
             SELECT 1
             FROM pg_depend d
             WHERE d.classid = 'pg_class'::regclass
               AND d.objid = c.oid
               AND d.refclassid = 'pg_extension'::regclass
               AND d.deptype = 'e'
           )
         UNION ALL
         SELECT DISTINCT 'routine', n.nspname, p.proname
         FROM pg_proc p
         JOIN custom_schema n ON n.oid = p.pronamespace
         WHERE NOT EXISTS (
           SELECT 1
           FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass
             AND d.objid = p.oid
             AND d.refclassid = 'pg_extension'::regclass
             AND d.deptype = 'e'
         )
         UNION ALL
         SELECT DISTINCT 'type', n.nspname, t.typname
         FROM pg_type t
         JOIN custom_schema n ON n.oid = t.typnamespace
         WHERE t.typtype IN ('c', 'd', 'e', 'm', 'r')
           AND (
             t.typrelid = 0::oid
             OR NOT EXISTS (
               SELECT 1
               FROM pg_depend d
               WHERE d.classid = 'pg_class'::regclass
                 AND d.objid = t.typrelid
                 AND d.refclassid = 'pg_extension'::regclass
                 AND d.deptype = 'e'
             )
           )
           AND NOT EXISTS (
             SELECT 1
             FROM pg_depend d
             WHERE d.classid = 'pg_type'::regclass
               AND d.objid = t.oid
               AND d.refclassid = 'pg_extension'::regclass
               AND d.deptype = 'e'
           )
       )
       SELECT json_build_object(
        'public_relations',
        (
          SELECT COUNT(*)::int
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
            AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.classid = 'pg_class'::regclass
                AND d.objid = c.oid
                AND d.refclassid = 'pg_extension'::regclass
                AND d.deptype = 'e'
            )
        ),
        'public_routines',
        (
          SELECT COUNT(*)::int
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.classid = 'pg_proc'::regclass
                AND d.objid = p.oid
                AND d.refclassid = 'pg_extension'::regclass
                AND d.deptype = 'e'
            )
        ),
        'public_routine_names',
        COALESCE(
          (
            SELECT json_agg(
              format(
                '%I.%I(%s)',
                n.nspname,
                p.proname,
                pg_get_function_identity_arguments(p.oid)
              )
              ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)
            )
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND NOT EXISTS (
                SELECT 1
                FROM pg_depend d
                WHERE d.classid = 'pg_proc'::regclass
                  AND d.objid = p.oid
                  AND d.refclassid = 'pg_extension'::regclass
                  AND d.deptype = 'e'
              )
          ),
          '[]'::json
        ),
        'custom_schema_objects',
        (SELECT COUNT(*)::int FROM custom_schema_object),
        'custom_schema_object_names',
        COALESCE(
          (
            SELECT json_agg(
              format('%s %I.%I', object_kind, nspname, object_name)
              ORDER BY nspname, object_name, object_kind
            )
            FROM custom_schema_object
          ),
          '[]'::json
        ),
        'auth_users',
        CASE
          WHEN to_regclass('auth.users') IS NULL THEN 0
          ELSE (SELECT COUNT(*)::int FROM auth.users)
        END
      )::text;`,
    ],
    buildPsqlEnv(targetDbUrl),
  ).catch((error) => {
    throw new RunnerError(
      "Connected to the Supabase database, but could not verify whether it is empty.",
      {
        exitCode: 69,
        phase: "target_validation.failed",
        failureClass: "target_db_inspection_failed",
        failureHint: "Use the postgres credentials from Supabase Connect, then retry.",
        eventData: {
          error: error instanceof Error ? error.message : "unknown",
        },
      },
    );
  });

  let inspection: TargetDbInspection | null = null;
  try {
    const parsed = JSON.parse(inspectionRaw) as Record<string, unknown>;
    const publicRelations =
      typeof parsed.public_relations === "number"
        ? parsed.public_relations
        : Number.parseInt(String(parsed.public_relations ?? "0"), 10);
    const publicRoutines =
      typeof parsed.public_routines === "number"
        ? parsed.public_routines
        : Number.parseInt(String(parsed.public_routines ?? "0"), 10);
    const publicRoutineNames = Array.isArray(parsed.public_routine_names)
      ? parsed.public_routine_names
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .filter((value) => value.length > 0)
      : [];
    const customSchemaObjects =
      typeof parsed.custom_schema_objects === "number"
        ? parsed.custom_schema_objects
        : Number.parseInt(String(parsed.custom_schema_objects ?? "0"), 10);
    const customSchemaObjectNames = Array.isArray(parsed.custom_schema_object_names)
      ? parsed.custom_schema_object_names
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .filter((value) => value.length > 0)
      : [];
    const authUsers =
      typeof parsed.auth_users === "number"
        ? parsed.auth_users
        : Number.parseInt(String(parsed.auth_users ?? "0"), 10);

    if (
      Number.isFinite(publicRelations) &&
      Number.isFinite(publicRoutines) &&
      Number.isFinite(customSchemaObjects) &&
      Number.isFinite(authUsers)
    ) {
      inspection = {
        publicRelations,
        publicRoutines,
        publicRoutineNames,
        customSchemaObjects,
        customSchemaObjectNames,
        authUsers,
      };
    }
  } catch {
    inspection = null;
  }

  if (!inspection) {
    throw new RunnerError(
      "Connected to the Supabase database, but the empty-state check returned an unexpected response.",
      {
        exitCode: 69,
        phase: "target_validation.failed",
        failureClass: "target_db_inspection_failed",
        failureHint: "Retry the target database check. If it persists, inspect runtime logs.",
      },
    );
  }

  if (options.enforceEmpty !== false && !isTargetDbEmpty(inspection)) {
    throw new RunnerError(
      `Target database does not appear empty. Found ${describeBlockingTargetDbContents(
        inspection,
      )}.`,
      {
        exitCode: 68,
        phase: "target_validation.failed",
        failureClass: "target_db_not_empty",
        failureHint: TARGET_DB_NOT_EMPTY_HINT,
        eventData: {
          public_relations: inspection.publicRelations,
          public_routines: inspection.publicRoutines,
          public_routine_names: inspection.publicRoutineNames,
          custom_schema_objects: inspection.customSchemaObjects,
          custom_schema_object_names: inspection.customSchemaObjectNames,
          auth_users: inspection.authUsers,
        },
      },
    );
  }

  logRuntime("info", "target_validation.inspected", {
    public_relations: inspection.publicRelations,
    public_routines: inspection.publicRoutines,
    custom_schema_objects: inspection.customSchemaObjects,
    auth_users: inspection.authUsers,
  });

  return inspection;
};

const quoteSqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
const quoteSqlIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
const managedSchemaValuesSql = () =>
  [...MANAGED_SCHEMA_NAMES].map((schema) => `(${quoteSqlLiteral(schema)})`).join(", ");

const buildPsqlEnv = (dbUrl: string): NodeJS.ProcessEnv => ({
  ...process.env,
  PGCONNECT_TIMEOUT: "10",
  PGSSLMODE: getDefaultPostgresSslMode(dbUrl),
});

type SourceStorageObjectRow = {
  object_path: unknown;
  metadata?: unknown;
};

const parseSourceStorageObjectRows = (
  raw: string,
): Array<{ objectPath: string; metadata: Record<string, unknown> | null }> =>
  raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SourceStorageObjectRow)
    .map((row) => {
      const objectPath = asNonEmptyString(row.object_path);
      if (!objectPath) {
        throw new Error("Lovable Cloud storage object query returned a row without object_path.");
      }
      return {
        objectPath,
        metadata:
          row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
            ? (row.metadata as Record<string, unknown>)
            : null,
      };
    });

const runPsqlQueryCapture = async (
  sourceDbUrl: string,
  sql: string,
  signal?: AbortSignal,
): Promise<string> =>
  runCommandCapture(
    "psql",
    [withDefaultPostgresSslMode(sourceDbUrl), "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-Atqc", sql],
    buildPsqlEnv(sourceDbUrl),
    undefined,
    signal,
  );

const discoverSourceAppSchemas = async (sourceDbUrl: string): Promise<string[]> => {
  const raw = await runPsqlQueryCapture(sourceDbUrl, APP_SCHEMA_DISCOVERY_SQL).catch((error) => {
    throw new RunnerError(
      error instanceof Error ? error.message : "Source app schema inspection failed.",
      {
        exitCode: 41,
        phase: "db_clone.failed",
        failureClass: "source_schema_dump_failed",
        failureHint: "Verify Lovable Cloud DB reachability and schema inspection permissions.",
      },
    );
  });
  const appSchemas = parseAppSchemaRows(raw);

  logRuntime("info", "source_app_schemas.detected", {
    app_schemas: appSchemas,
    app_schema_count: appSchemas.length,
    message: formatSchemaInventory(appSchemas),
  });

  return appSchemas;
};

class InvalidStorageObjectCountError extends Error {}

const countSourceStorageObjectsFromDb = async (
  sourceDbUrl: string,
  signal?: AbortSignal,
): Promise<number> => {
  const raw = await runPsqlQueryCapture(
    sourceDbUrl,
    "SELECT COUNT(*)::bigint FROM storage.objects;",
    signal,
  );
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count)) {
    throw new InvalidStorageObjectCountError(
      "Lovable Cloud storage object count query returned an invalid result.",
    );
  }
  return count;
};

const listSourceStorageObjectsFromDb = async (
  sourceDbUrl: string,
  bucketId: string,
  lastObjectPath: string | null,
  limit = STORAGE_OBJECT_QUERY_BATCH_SIZE,
  signal?: AbortSignal,
): Promise<Array<{ objectPath: string; metadata: Record<string, unknown> | null }>> => {
  const afterClause = lastObjectPath ? `AND name > ${quoteSqlLiteral(lastObjectPath)}` : "";
  const sql = `SELECT json_build_object('object_path', name, 'metadata', metadata)::text
FROM storage.objects
WHERE bucket_id = ${quoteSqlLiteral(bucketId)}
  ${afterClause}
ORDER BY name
LIMIT ${Math.max(1, Math.trunc(limit))};`;

  const raw = await runPsqlQueryCapture(sourceDbUrl, sql, signal);
  return raw.trim() ? parseSourceStorageObjectRows(raw) : [];
};

export const resolveSourceObjectEnumerator = async (input: {
  sourceDbUrl: string;
  postProgress: ReturnType<typeof buildCallbackPoster>;
  signal?: AbortSignal;
}): Promise<SourceStorageObjectEnumerator> => {
  input.signal?.throwIfAborted();
  await input.postProgress({
    level: "info",
    phase: "storage_copy.debug",
    message: "Counting storage objects from the Lovable Cloud database.",
    status: "running",
    data: {
      stage: "count_source_objects",
    },
  });

  try {
    const sourceObjectEnumerator = await createSourceStorageObjectEnumerator({
      countObjects: () =>
        countSourceStorageObjectsFromDb(input.sourceDbUrl, input.signal).catch((error: unknown) => {
          if (!(error instanceof InvalidStorageObjectCountError)) throw error;
          logRuntime("warn", "storage_copy.invalid_object_count", { reason: error.message });
          return null;
        }),
      listObjects: async (bucketId, lastObjectPath, limit) =>
        listSourceStorageObjectsFromDb(
          input.sourceDbUrl,
          bucketId,
          lastObjectPath,
          limit,
          input.signal,
        ),
      pageSize: STORAGE_OBJECT_QUERY_BATCH_SIZE,
    });
    const total = sourceObjectEnumerator.exactTotalObjects;
    await input.postProgress({
      level: total === null ? "warn" : "info",
      phase: "storage_copy.debug",
      message:
        total === null
          ? "Could not count storage files. The export will continue listing files."
          : `Counted ${total} storage objects from the Lovable Cloud database.`,
      status: "running",
      data: {
        stage: "count_source_objects",
        objects_total: total,
      },
    });
    return sourceObjectEnumerator;
  } catch (error) {
    const message =
      error instanceof Error
        ? sanitizeLogText(error.message)
        : "Unknown Lovable Cloud DB query error.";
    logRuntime("error", "storage_copy.discovery_failed", {
      reason: message,
    });
    throw new RunnerError(`Source database storage discovery failed: ${message}`, {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_discovery_failed",
      failureHint: "Check Lovable Cloud database access and storage.objects visibility.",
      eventData: {
        stage: "count_source_objects",
      },
    });
  }
};

export const inspectSourceCloneTableCount = async (
  sourceDbUrl: string,
  options: {
    sourceType?: SourceType;
    dataSchemas?: Iterable<string>;
    excludeDataTables?: Iterable<string>;
  } = {},
): Promise<number | null> => {
  let resolvedDataSchemas: string[];
  try {
    resolvedDataSchemas =
      options.dataSchemas === undefined
        ? getDataDumpSchemas(await discoverSourceAppSchemas(sourceDbUrl), {
            includeAuthSchema:
              (options.sourceType ?? "lovable_edge_function") === "lovable_edge_function",
          })
        : getDataDumpSchemas(options.dataSchemas, {
            includeAuthSchema:
              (options.sourceType ?? "lovable_edge_function") === "lovable_edge_function",
          });
  } catch {
    return null;
  }
  const schemasArray = resolvedDataSchemas.map(quoteSqlLiteral).join(", ");
  const excludedArray = uniqueSorted([
    ...EXCLUDED_DATA_TABLES,
    ...(options.excludeDataTables ?? []),
  ])
    .map(quoteSqlLiteral)
    .join(", ");

  return await runCommandCapture(
    "psql",
    [
      withDefaultPostgresSslMode(sourceDbUrl),
      "--no-psqlrc",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atqc",
      `SELECT COUNT(*)::int
       FROM information_schema.tables t
       WHERE t.table_type = 'BASE TABLE'
         AND t.table_schema = ANY(ARRAY[${schemasArray}])
         AND (t.table_schema || '.' || t.table_name) <> ALL(ARRAY[${excludedArray}]);`,
    ],
    buildPsqlEnv(sourceDbUrl),
  )
    .then((raw) => {
      const parsed = Number.parseInt(String(raw).trim(), 10);
      return Number.isFinite(parsed) ? parsed : null;
    })
    .catch(() => null);
};

const parseDbCloneStage = (line: string): DbCloneStage | null => {
  if (line.includes("[clone] inspect extensions")) return "prepare_extensions";
  if (line.includes("[clone] dump schema")) return "dump_schema";
  if (line.includes("[clone] dump data")) return "dump_data";
  if (line.includes("[clone] restore schema")) return "restore_schema";
  if (line.includes("[clone] restore data")) return "restore_data";
  if (line.includes("[clone] restore post-data")) return "restore_post_data";
  if (line.includes("[clone] completed")) return "completed";
  return null;
};

const extractDbCloneExtensionSetupWarnings = (raw: string): string[] => {
  const warnings: string[] = [];
  const seen = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\[clone\]\[warn\]\s+-\s+(.+)$/);
    const item = match?.[1]?.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    warnings.push(item);
  }

  return warnings;
};

// Schema objects the restore skipped after they failed to create (see
// restore_schema_with_skips in run-clone.sh); surfaced so users learn what
// did not migrate instead of the whole run failing.
const extractDbCloneSchemaRestoreSkips = (raw: string): string[] => {
  const skips: string[] = [];
  const seen = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\[clone\]\[skipped-object\]\s+-\s+(.+)$/);
    const item = match?.[1]?.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    skips.push(item);
  }

  return skips;
};

const runCloneProcess = async (
  sourceDbUrl: string,
  targetDbUrl: string,
  options?: {
    sourceType?: SourceType;
    excludeDataTables?: string[];
    onStage?: (stage: DbCloneStage) => Promise<void> | void;
  },
): Promise<DbCloneResult> => {
  const sourceCloneUrl = withDefaultPostgresSslMode(sourceDbUrl);
  const targetCloneUrl = withDefaultPostgresSslMode(targetDbUrl);
  const sourceType = options?.sourceType ?? sourceTypeFromEnv("lovable_edge_function");
  const excludeDataTables =
    options?.excludeDataTables ?? uniqueSorted(parseCsvEnv("EXCLUDE_DATA_TABLES"));
  return await new Promise<DbCloneResult>((resolve, reject) => {
    const startedAt = Date.now();
    logRuntime("info", "clone_process.started", {
      source_db_url: sourceDbUrl,
      target_db_url: targetDbUrl,
      log_verbosity: logVerbosity,
    });

    const child = spawn("/run-clone.sh", [], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SOURCE_TYPE: sourceType,
        SOURCE_DB_URL: sourceCloneUrl,
        TARGET_DB_URL: targetCloneUrl,
        EXCLUDE_DATA_TABLES: excludeDataTables.join(","),
      },
    });

    let output = "";
    let lastStage: DbCloneStage | null = null;

    const handleStageText = (text: string) => {
      for (const rawLine of text.split(/\r?\n/)) {
        const stage = parseDbCloneStage(rawLine.trim());
        if (!stage || stage === lastStage) continue;
        lastStage = stage;
        void Promise.resolve(options?.onStage?.(stage)).catch((error) => {
          reject(error);
        });
      }
    };

    const flushStdout = attachSanitizedOutput(child.stdout, process.stdout, (text) => {
      output += text;
      handleStageText(text);
    });

    const flushStderr = attachSanitizedOutput(child.stderr, process.stderr, (text) => {
      output += text;
      handleStageText(text);
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      flushStdout();
      flushStderr();

      logRuntime((code ?? 1) === 0 ? "info" : "warn", "clone_process.finished", {
        exit_code: code ?? 1,
        duration_ms: Date.now() - startedAt,
        last_stage: lastStage,
      });

      const extensionSetupWarnings = extractDbCloneExtensionSetupWarnings(output);
      if (extensionSetupWarnings.length > 0) {
        logRuntime("warn", "clone_process.extension_setup_warnings", {
          extension_setup_warning_count: extensionSetupWarnings.length,
          extension_setup_warnings: extensionSetupWarnings,
        });
      }

      const schemaRestoreSkips = extractDbCloneSchemaRestoreSkips(output);
      if (schemaRestoreSkips.length > 0) {
        logRuntime("warn", "clone_process.schema_restore_skips", {
          schema_restore_skip_count: schemaRestoreSkips.length,
          schema_restore_skips: schemaRestoreSkips,
        });
      }

      if ((code ?? 1) === 0) {
        resolve({ extensionSetupWarnings, schemaRestoreSkips });
        return;
      }

      const raw = `${output}\nexit code: ${code ?? 1}`;
      const classified = classifyContainerFailure(raw);
      const exitCode = classified.exitCode ?? code ?? 1;
      const diagnostics = buildFailureDiagnostics(raw, { exitCode });

      logRuntime("error", "clone_process.failed", {
        exit_code: exitCode,
        failure_class: classified.failureClass,
        last_stage: lastStage,
        error_excerpt: diagnostics.error_excerpt,
        raw_error: diagnostics.monitor_raw_error,
      });

      reject(
        new RunnerError(classified.message, {
          exitCode,
          phase: "db_clone.failed",
          failureClass: classified.failureClass,
          failureHint: classified.hint,
          monitorRawError: diagnostics.monitor_raw_error,
          errorExcerpt: diagnostics.error_excerpt,
          eventData: {
            error_excerpt: diagnostics.error_excerpt,
            monitor_exit_code: diagnostics.monitor_exit_code,
            ...(extensionSetupWarnings.length > 0
              ? {
                  extension_setup_warning_count: extensionSetupWarnings.length,
                  extension_setup_warnings: extensionSetupWarnings,
                }
              : {}),
          },
        }),
      );
    });
  });
};

const authUserMigrationEnabled = (): boolean => asBooleanEnv(optionalEnv("AUTH_USER_MIGRATION"));

const authUserMigrationConfigFromEnv = () => ({
  usersTable: optionalEnv("AUTH_USERS_TABLE") ?? undefined,
  idColumn: optionalEnv("AUTH_USER_ID_COLUMN") ?? undefined,
  emailColumn: optionalEnv("AUTH_USER_EMAIL_COLUMN") ?? undefined,
  firstNameColumn: optionalEnv("AUTH_USER_FIRST_NAME_COLUMN") ?? undefined,
  lastNameColumn: optionalEnv("AUTH_USER_LAST_NAME_COLUMN") ?? undefined,
  avatarColumn: optionalEnv("AUTH_USER_AVATAR_COLUMN") ?? undefined,
});

const runAuthUserMigration = async (targetDbUrl: string): Promise<AuthUserMigrationSummary> => {
  const sql = buildAuthUserMigrationSql(authUserMigrationConfigFromEnv());
  const raw = await runPsqlQueryCapture(targetDbUrl, sql).catch((error) => {
    const message = error instanceof Error ? error.message : "Auth user migration failed.";
    throw new RunnerError(message, {
      exitCode: 72,
      phase: "auth_user_migration.failed",
      failureClass: "auth_user_migration_failed",
      failureHint: "Check the restored users table and Supabase auth schema, then retry.",
      eventData: {
        error: message,
      },
    });
  });

  try {
    return parseAuthUserMigrationSummary(raw);
  } catch (error) {
    throw new RunnerError(
      error instanceof Error ? error.message : "Auth user migration returned invalid output.",
      {
        exitCode: 72,
        phase: "auth_user_migration.failed",
        failureClass: "auth_user_migration_failed",
        failureHint: "Inspect runtime logs and retry.",
      },
    );
  }
};

const enableRlsOnRestoredPublicTables = async (targetDbUrl: string): Promise<string[]> => {
  const rawTargets = await runPsqlQueryCapture(
    targetDbUrl,
    `SELECT COALESCE(
       json_agg(
         json_build_object('schema', n.nspname, 'table', c.relname)
         ORDER BY c.relname
       ),
       '[]'::json
     )::text
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p')
       AND NOT c.relrowsecurity
       AND NOT EXISTS (
         SELECT 1
         FROM pg_depend d
         WHERE d.classid = 'pg_class'::regclass
           AND d.objid = c.oid
           AND d.refclassid = 'pg_extension'::regclass
           AND d.deptype = 'e'
       );`,
  ).catch((error) => {
    const message = error instanceof Error ? error.message : "Could not inspect restored tables.";
    throw new RunnerError(message, {
      exitCode: 73,
      phase: "rls_enable.failed",
      failureClass: "rls_enable_failed",
      failureHint: "Check target database permissions and retry.",
    });
  });

  const targets = JSON.parse(rawTargets) as Array<{ schema?: unknown; table?: unknown }>;
  const statements: string[] = [];
  const tableNames: string[] = [];
  for (const target of targets) {
    if (typeof target.schema !== "string" || typeof target.table !== "string") continue;
    statements.push(
      `ALTER TABLE ${quoteSqlIdentifier(target.schema)}.${quoteSqlIdentifier(
        target.table,
      )} ENABLE ROW LEVEL SECURITY;`,
    );
    tableNames.push(`${target.schema}.${target.table}`);
  }

  if (statements.length === 0) return [];

  await runPsqlQueryCapture(targetDbUrl, `BEGIN;\n${statements.join("\n")}\nCOMMIT;`).catch(
    (error) => {
      const message = error instanceof Error ? error.message : "Could not enable RLS.";
      throw new RunnerError(message, {
        exitCode: 73,
        phase: "rls_enable.failed",
        failureClass: "rls_enable_failed",
        failureHint: "Check target database permissions and retry.",
      });
    },
  );

  return tableNames;
};

type MigratedTable = {
  schema: string;
  name: string;
  table: string;
};

type RowCountVerification = {
  ok: boolean;
  tables: Array<{
    table: string;
    source_rows: number;
    target_rows: number;
  }>;
};

const listMigratedTables = async (
  sourceDbUrl: string,
  sourceType: SourceType,
  excludeDataTables: string[],
): Promise<MigratedTable[]> => {
  const appSchemas = await discoverSourceAppSchemas(sourceDbUrl);
  const dataSchemas = getDataDumpSchemas(appSchemas, {
    includeAuthSchema: sourceType === "lovable_edge_function",
  });
  const schemasArray = dataSchemas.map(quoteSqlLiteral).join(", ");
  const excludedArray = uniqueSorted([...EXCLUDED_DATA_TABLES, ...excludeDataTables])
    .map(quoteSqlLiteral)
    .join(", ");
  const raw = await runPsqlQueryCapture(
    sourceDbUrl,
    `SELECT COALESCE(
       json_agg(
         json_build_object(
           'schema', t.table_schema,
           'name', t.table_name,
           'table', t.table_schema || '.' || t.table_name
         )
         ORDER BY t.table_schema, t.table_name
       ),
       '[]'::json
     )::text
     FROM information_schema.tables t
     WHERE t.table_type = 'BASE TABLE'
       AND t.table_schema = ANY(ARRAY[${schemasArray}])
       AND (t.table_schema || '.' || t.table_name) <> ALL(ARRAY[${excludedArray}])
       AND NOT EXISTS (
         SELECT 1
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_depend d ON d.classid = 'pg_class'::regclass
           AND d.objid = c.oid
           AND d.refclassid = 'pg_extension'::regclass
           AND d.deptype = 'e'
         WHERE n.nspname = t.table_schema
           AND c.relname = t.table_name
       );`,
  );
  const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
  return parsed
    .map((item) => {
      const schema = asNonEmptyString(item.schema);
      const name = asNonEmptyString(item.name);
      const table = asNonEmptyString(item.table);
      return schema && name && table ? { schema, name, table } : null;
    })
    .filter((item): item is MigratedTable => item !== null);
};

const countTableRows = async (dbUrl: string, table: MigratedTable): Promise<number> => {
  const raw = await runPsqlQueryCapture(
    dbUrl,
    `SELECT COUNT(*)::bigint FROM ${quoteSqlIdentifier(table.schema)}.${quoteSqlIdentifier(
      table.name,
    )};`,
  );
  const count = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(count) || count < 0) {
    throw new Error(`Invalid row count for ${table.table}.`);
  }
  return count;
};

const verifyRestoredRowCounts = async (
  sourceDbUrl: string,
  targetDbUrl: string,
  sourceType: SourceType,
  excludeDataTables: string[],
): Promise<RowCountVerification> => {
  const tables = await listMigratedTables(sourceDbUrl, sourceType, excludeDataTables);
  const results: RowCountVerification["tables"] = [];

  for (const table of tables) {
    const sourceRows = await countTableRows(sourceDbUrl, table);
    const targetRows = await countTableRows(targetDbUrl, table);
    results.push({
      table: table.table,
      source_rows: sourceRows,
      target_rows: targetRows,
    });
  }

  return {
    ok: results.every((table) => table.source_rows === table.target_rows),
    tables: results,
  };
};

const verificationEnabled = (sourceType: SourceType): boolean => {
  const raw = optionalEnv("VERIFICATION");
  if (raw === null) return sourceType === "postgres_url";
  return asBooleanEnv(raw);
};

const runDownloadFlow = async () => {
  const sourceProjectUrlOverride = optionalEnv("SOURCE_PROJECT_URL");
  const artifactOutputPath = requiredEnv("ARTIFACT_OUTPUT_PATH");
  const artifactFileName = path.basename(artifactOutputPath);
  const excludeDataTables = excludedDataTablesFromEnv();
  const concurrency = Math.max(
    1,
    Math.trunc(
      Number.parseInt(
        optionalEnv("STORAGE_COPY_CONCURRENCY") ?? String(DEFAULT_DOWNLOAD_STORAGE_CONCURRENCY),
        10,
      ) || DEFAULT_DOWNLOAD_STORAGE_CONCURRENCY,
    ),
  );
  const maxInflightBytes = Math.max(
    1,
    Math.trunc(
      Number.parseInt(
        optionalEnv("STORAGE_EXPORT_MAX_IN_FLIGHT_BYTES") ??
          String(DEFAULT_DOWNLOAD_STORAGE_MAX_IN_FLIGHT_BYTES),
        10,
      ) || DEFAULT_DOWNLOAD_STORAGE_MAX_IN_FLIGHT_BYTES,
    ),
  );

  const postProgress = buildCallbackPoster();
  const resolvedSource = await resolveRuntimeSource();
  const sourceProjectUrl = sourceProjectUrlOverride ?? resolvedSource.sourceProjectUrl;
  const sourceTableCount = await inspectSourceCloneTableCount(resolvedSource.sourceDbUrl, {
    sourceType: resolvedSource.sourceType,
    excludeDataTables,
  });
  const useLiveArtifactStream = parseIntegerEnv("ARTIFACT_LIVE_PORT", 0) > 0;

  await postProgress({
    level: "info",
    phase:
      resolvedSource.sourceType === "postgres_url"
        ? "source_db_url.resolved"
        : "source_edge_function.resolved",
    message:
      resolvedSource.sourceType === "postgres_url"
        ? "Using provided Postgres source database URL."
        : "Resolved Lovable Cloud DB URL and admin key from edge function.",
    data: {
      source_project_url: sourceProjectUrl,
      source_table_count: sourceTableCount,
      source_type: resolvedSource.sourceType,
    },
    debug_patch: {
      source_project_url: sourceProjectUrl,
      target_project_url: null,
      storage_copy_mode: resolvedSource.sourceType === "postgres_url" ? "off" : "full",
      storage_copy_concurrency: concurrency,
      storage_export_max_in_flight_bytes: maxInflightBytes,
    },
    status: "running",
  });

  if (useLiveArtifactStream) {
    await serveArtifactLiveStream(
      artifactFileName,
      postProgress,
      () => async (artifactWriter, signal) => {
        await runDownloadArtifactExport(artifactWriter, {
          resolvedSource,
          sourceProjectUrl,
          concurrency,
          maxInflightBytes,
          excludeDataTables,
          postProgress,
          signal,
        });
      },
    );
    return;
  }

  const artifactWriter = await ZipArtifactWriter.createFile(artifactOutputPath);
  try {
    await runDownloadArtifactExport(artifactWriter, {
      resolvedSource,
      sourceProjectUrl,
      concurrency,
      maxInflightBytes,
      excludeDataTables,
      postProgress,
    });
    await finalizeZipArtifact(artifactWriter, {
      artifactFileName,
      artifactOutputPath,
      delivery: "filesystem",
    });
    await serveArtifactLiveFile(artifactOutputPath, postProgress);
  } catch (error) {
    artifactWriter.abort();
    throw error;
  }
};

const runStorageFlow = async () => {
  if (optionalEnv("SOURCE_TYPE") === "lovable_backup") {
    await runHelperStorageFlow();
    return;
  }
  if (optionalEnv("SOURCE_DB_URL") || optionalEnv("SOURCE_TYPE") === "postgres_url") {
    throw new RunnerError("Postgres URL sources do not have Supabase storage.", {
      exitCode: 65,
      phase: "storage_copy.failed",
      failureClass: "runtime_config_invalid",
      failureHint: "Use database export for source_type=postgres_url.",
    });
  }

  const sourceEdgeFunctionUrl = requiredEnv("SOURCE_EDGE_FUNCTION_URL");
  const sourceEdgeFunctionAccessKey = requiredEnv("SOURCE_EDGE_FUNCTION_ACCESS_KEY");
  const targetProjectUrl = requiredEnv("TARGET_PROJECT_URL");
  const targetAdminKey = requiredEnv("TARGET_ADMIN_KEY");
  const sourceProjectUrlOverride = optionalEnv("SOURCE_PROJECT_URL");
  const concurrency = Math.max(
    1,
    Math.trunc(
      Number.parseInt(
        optionalEnv("STORAGE_COPY_CONCURRENCY") ?? String(DEFAULT_STORAGE_JOB_CONCURRENCY),
        10,
      ) || DEFAULT_STORAGE_JOB_CONCURRENCY,
    ),
  );
  const skipExistingTargetObjects = asBooleanEnv(optionalEnv("SKIP_EXISTING_TARGET_OBJECTS"));
  const storageCopyMode = skipExistingTargetObjects ? "retry_skip_existing" : "full";

  const postProgress = buildCallbackPoster();
  const resolvedSource = await resolveSourceFromEdgeFunction(
    sourceEdgeFunctionUrl,
    sourceEdgeFunctionAccessKey,
  );
  const sourceProjectUrl = sourceProjectUrlOverride ?? resolvedSource.sourceProjectUrl;
  const sourceTableCount = await inspectSourceCloneTableCount(resolvedSource.sourceDbUrl);

  await postProgress({
    level: "info",
    phase: "source_edge_function.resolved",
    message: "Resolved Lovable Cloud DB URL and admin key from edge function.",
    data: {
      source_project_url: sourceProjectUrl,
      source_table_count: sourceTableCount,
    },
    debug_patch: {
      source_project_url: sourceProjectUrl,
      target_project_url: targetProjectUrl,
      storage_copy_mode: storageCopyMode,
      storage_copy_concurrency: concurrency,
    },
    status: "running",
  });

  if (!resolvedSource.sourceAdminKey) {
    throw new RunnerError("Lovable Cloud edge function response is missing service_role_key.", {
      exitCode: 62,
      phase: "storage_copy.failed",
      failureClass: "source_admin_key_missing",
      failureHint: "Redeploy the migrate-helper that returns service_role_key and retry.",
    });
  }

  await postProgress({
    level: "info",
    phase: "storage_copy.started",
    message: "Storage copy started.",
    status: "running",
    data: {
      target_project_url: targetProjectUrl,
      source_project_url: sourceProjectUrl,
      concurrency,
      skip_existing_target_objects: skipExistingTargetObjects,
      storage_copy_mode: storageCopyMode,
    },
  });

  const sourceObjectEnumerator = await resolveSourceObjectEnumerator({
    sourceDbUrl: resolvedSource.sourceDbUrl,
    postProgress,
  });

  const summary = await runStorageCopyEngine({
    sourceProjectUrl,
    targetProjectUrl,
    sourceAdminKey: resolvedSource.sourceAdminKey,
    targetAdminKey,
    concurrency,
    skipExistingTargetObjects,
    sourceObjectEnumerator,
    onStage: async (stage) => {
      logRuntime("debug", "storage_copy.stage", {
        stage: stage.stage,
        ...stage.data,
      });
      await postProgress({
        level: "info",
        phase: "storage_copy.debug",
        message: stage.message,
        status: "running",
        data: {
          stage: stage.stage,
          ...stage.data,
        },
      });
    },
    onProgress: async (progress: StorageCopyProgress) => {
      const memory = storageProcessMemory();
      logRuntime("debug", "storage_copy.progress", {
        bucket_id: progress.bucketId,
        prefix: progress.prefix,
        buckets_processed: progress.bucketsProcessed,
        buckets_total: progress.bucketsTotal,
        prefixes_scanned: progress.prefixesScanned,
        scan_complete: progress.scanComplete,
        objects_total: progress.objectsTotal,
        objects_copied: progress.objectsCopied,
        objects_failed: progress.objectsFailed,
        objects_skipped_existing: progress.objectsSkippedExisting,
        objects_skipped_missing: progress.objectsSkippedMissing,
        ...memory,
      });
      await postProgress({
        level: "info",
        phase: "storage_copy.progress",
        message: "Storage copy in progress.",
        status: "running",
        data: {
          bucket_id: progress.bucketId,
          prefix: progress.prefix,
          buckets_processed: progress.bucketsProcessed,
          buckets_total: progress.bucketsTotal,
          prefixes_scanned: progress.prefixesScanned,
          scan_complete: progress.scanComplete,
          objects_total: progress.objectsTotal,
          objects_copied: progress.objectsCopied,
          objects_failed: progress.objectsFailed,
          objects_skipped_existing: progress.objectsSkippedExisting,
          objects_skipped_missing: progress.objectsSkippedMissing,
          ...memory,
        },
      });
    },
  }).catch((error) => {
    const failureDetails = getStorageCopyFailureDetails(error);
    throw new RunnerError(asNonEmptyString((error as Error)?.message) ?? "Storage copy failed.", {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_copy_failed",
      failureHint: getStorageCopyFailureHint(failureDetails),
      eventData: toStorageFailureEventData(error),
    });
  });

  logRuntime("info", "storage_copy.summary", {
    bucket_ids: summary.bucketIds,
    buckets_total: summary.bucketsTotal,
    buckets_created: summary.bucketsCreated,
    objects_total: summary.objectsTotal,
    objects_copied: summary.objectsCopied,
    objects_failed: summary.objectsFailed,
    objects_skipped_existing: summary.objectsSkippedExisting,
    objects_skipped_missing: summary.objectsSkippedMissing,
    concurrency,
    skip_existing_target_objects: skipExistingTargetObjects,
    storage_copy_mode: storageCopyMode,
  });

  const outcomeMessage = buildStorageCopyOutcomeMessage(
    summary.objectsFailed,
    summary.objectsSkippedMissing,
    summary.objectsSkippedExisting,
    summary.objectsSkippedOversized,
  );
  const primaryFailure = summary.failedObjectSamples[0] ?? null;

  await postProgress({
    level: summary.objectsFailed > 0 ? "error" : "info",
    phase:
      summary.objectsFailed > 0
        ? "storage_copy.failed"
        : summary.objectsSkippedMissing > 0 || summary.objectsSkippedOversized > 0
          ? "storage_copy.partial"
          : "storage_copy.succeeded",
    message: outcomeMessage,
    status: summary.objectsFailed > 0 ? "failed" : "succeeded",
    finished_at: nowIso(),
    error: summary.objectsFailed > 0 ? outcomeMessage : null,
    debug_patch:
      summary.objectsFailed > 0
        ? {
            failure_class: "storage_copy_partial_failure",
            failure_hint: buildStorageCopyFailureHintWithRetry(primaryFailure),
            monitor_raw_error: sanitizeStoredLogText(primaryFailure?.message ?? outcomeMessage),
          }
        : undefined,
    data: buildStorageCopySummaryData(summary, {
      concurrency,
      skip_existing_target_objects: skipExistingTargetObjects,
      storage_copy_mode: storageCopyMode,
    }),
  });

  if (summary.objectsFailed > 0) {
    throw new RunnerError(outcomeMessage, {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_copy_partial_failure",
      failureHint: buildStorageCopyFailureHintWithRetry(primaryFailure),
      eventData: primaryFailure ? buildStorageFailureEventData(primaryFailure) : undefined,
      alreadyReported: true,
    });
  }
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const postCallback = async (
  callbackUrl: string,
  payload: CallbackPayload,
): Promise<void> => {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(callbackUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (attempt > 1 || logVerbosity === "debug") {
          logRuntime("info", "callback.delivered", {
            attempt,
            callback_url: callbackUrl,
            phase: payload.phase,
            response_status: response.status,
          });
        }
        return;
      }

      const text = await response.text().catch(() => "");
      lastError = new Error(text || `Callback failed with status ${response.status}`);
      logRuntime("warn", "callback.retry", {
        attempt,
        callback_url: callbackUrl,
        phase: payload.phase,
        response_status: response.status,
        error: text || `Callback failed with status ${response.status}`,
      });
    } catch (error) {
      lastError = error;
      logRuntime("warn", "callback.retry", {
        attempt,
        callback_url: callbackUrl,
        phase: payload.phase,
        error: error instanceof Error ? error.message : "unknown",
      });
    }

    if (attempt < 4) {
      await sleep(attempt * 750);
    }
  }

  throw new RunnerError("Progress callback delivery failed.", {
    exitCode: 64,
    phase: "export.failed",
    failureClass: "progress_callback_failed",
    failureHint: "Check exporter API callback reachability and retry.",
    eventData: {
      callback_error: lastError instanceof Error ? lastError.message : "unknown",
    },
  });
};

const buildCallbackPoster = () => {
  const callbackUrl = requiredEnv("PROGRESS_CALLBACK_URL");
  const callbackToken = requiredEnv("PROGRESS_CALLBACK_TOKEN");
  const runId = requiredEnv("RUN_ID");

  return async (body: Omit<CallbackPayload, "callback_token" | "run_id">): Promise<void> => {
    const sanitizedBody: Omit<CallbackPayload, "callback_token" | "run_id"> = {
      ...body,
      message: sanitizeLogText(body.message),
      error:
        body.error === undefined || body.error === null ? body.error : sanitizeLogText(body.error),
      data: body.data ? (sanitizeLogValue(body.data) as Record<string, unknown>) : undefined,
      debug_patch: body.debug_patch
        ? (sanitizeLogValue(body.debug_patch) as Record<string, unknown>)
        : undefined,
    };

    await postCallback(callbackUrl, {
      callback_token: callbackToken,
      run_id: runId,
      ...sanitizedBody,
    });
  };
};

const runTargetDbTestFlow = async () => {
  const targetDbUrl = requiredEnv("TARGET_DB_URL");
  const postProgress = buildCallbackPoster();

  await postProgress({
    level: "info",
    phase: "target_db_connection.started",
    message: "Testing Supabase database connection.",
    status: "running",
    data: {
      statement: "SELECT 1",
    },
  });

  await assertTargetDbConnection(targetDbUrl, "target_db_connection.failed");

  // Emptiness is advisory here (the export run still enforces it), so the UI
  // can warn about a non-empty target before the user starts a run that
  // would fail at validation. Null means the check itself did not complete.
  const inspection = await inspectTargetDb(targetDbUrl, {
    enforceEmpty: false,
  }).catch(() => null);
  const targetDbEmpty = inspection ? isTargetDbEmpty(inspection) : null;

  await postProgress({
    level: "info",
    phase: "target_db_connection.succeeded",
    message: "Connected to Supabase database.",
    status: "succeeded",
    finished_at: nowIso(),
    data: {
      statement: "SELECT 1",
      target_db_empty: targetDbEmpty,
      target_db_contents:
        inspection && targetDbEmpty === false
          ? describeBlockingTargetDbContents(inspection)
          : undefined,
      custom_schema_object_names:
        inspection && targetDbEmpty === false ? inspection.customSchemaObjectNames : undefined,
    },
  });
};

const runDirectDbCloneFlow = async () => {
  const targetDbUrl = requiredEnv("TARGET_DB_URL");
  const resolvedSource = await resolveRuntimeSource();
  const userExcludeDataTables = parseCsvEnv("EXCLUDE_DATA_TABLES");
  const excludeDataTables = uniqueSorted([...EXCLUDED_DATA_TABLES, ...userExcludeDataTables]);

  await runCloneProcess(resolvedSource.sourceDbUrl, targetDbUrl, {
    sourceType: resolvedSource.sourceType,
    excludeDataTables: userExcludeDataTables,
  });

  if (asBooleanEnv(optionalEnv("ENABLE_RLS_ON_RESTORED_TABLES"))) {
    const rlsEnabledTables = await enableRlsOnRestoredPublicTables(targetDbUrl);
    logRuntime("info", "rls_enable.succeeded", {
      rls_enabled_tables: rlsEnabledTables,
    });
  }

  if (authUserMigrationEnabled()) {
    const authSummary = await runAuthUserMigration(targetDbUrl);
    logRuntime("info", "auth_user_migration.succeeded", {
      auth_user_migration: authSummary,
    });
  }

  if (verificationEnabled(resolvedSource.sourceType)) {
    const verification = await verifyRestoredRowCounts(
      resolvedSource.sourceDbUrl,
      targetDbUrl,
      resolvedSource.sourceType,
      excludeDataTables,
    );
    logRuntime(verification.ok ? "info" : "warn", "verification.completed", {
      verification,
    });
  }
};

// Counts base tables in the detected app schemas only (no auth/storage/system
// schemas), so the number reflects the user's own tables rather than
// everything the clone will copy.
export const countSourceAppTables = async (
  sourceDbUrl: string,
  appSchemas: readonly string[],
): Promise<number> => {
  if (appSchemas.length === 0) return 0;

  const schemasArray = appSchemas.map(quoteSqlLiteral).join(", ");
  const excludedArray = EXCLUDED_DATA_TABLES.map(quoteSqlLiteral).join(", ");

  const raw = await runPsqlQueryCapture(
    sourceDbUrl,
    `SELECT COUNT(*)::int
     FROM information_schema.tables t
     WHERE t.table_type = 'BASE TABLE'
       AND t.table_schema = ANY(ARRAY[${schemasArray}])
       AND (t.table_schema || '.' || t.table_name) <> ALL(ARRAY[${excludedArray}]);`,
  );
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("Lovable Cloud app table count query returned an invalid result.");
  }
  return parsed;
};

// Inspect-only mode: measures what a migration would move (app schemas, app
// table count, storage object count) without touching any target. Counts are
// null when a signal cannot be measured; 0 is a real measurement.
const runSourceInspectFlow = async () => {
  const sourceEdgeFunctionUrl = requiredEnv("SOURCE_EDGE_FUNCTION_URL");
  const sourceEdgeFunctionAccessKey = requiredEnv("SOURCE_EDGE_FUNCTION_ACCESS_KEY");
  const postProgress = buildCallbackPoster();

  await postProgress({
    level: "info",
    phase: "source_inspect.started",
    message: "Measuring the Lovable Cloud project.",
    status: "running",
  });

  const { sourceDbUrl } = await resolveSourceFromEdgeFunction(
    sourceEdgeFunctionUrl,
    sourceEdgeFunctionAccessKey,
  );

  await runPsqlQueryCapture(sourceDbUrl, "SELECT 1;").catch((error) => {
    const diagnostics = buildFailureDiagnostics(
      error instanceof Error ? error.message : String(error),
    );
    throw new RunnerError(
      "Could not connect to the Lovable Cloud database with the URL returned by migrate-helper.",
      {
        exitCode: 41,
        phase: "source_inspect.failed",
        failureClass: "source_db_connection_failed",
        failureHint: "Update migrate-helper's database URL or password, then test again.",
        monitorRawError: diagnostics.monitor_raw_error,
        errorExcerpt: diagnostics.error_excerpt,
      },
    );
  });

  // A count that cannot be measured stays null so downstream sizing fails
  // open, but the reason must never be silent: each failure is logged and
  // reported on the succeeded event as inspect_errors.
  const inspectErrors: Record<string, string> = {};
  const recordInspectError = (signal: string, error: unknown): null => {
    const message = sanitizeLogText(error instanceof Error ? error.message : String(error)).trim();
    inspectErrors[signal] = message;
    logRuntime("warn", "source_inspect.measurement_failed", {
      signal,
      error: message,
    });
    return null;
  };

  const appSchemas = await discoverSourceAppSchemas(sourceDbUrl).catch((error) =>
    recordInspectError("app_schemas", error),
  );
  const appTableCount = appSchemas
    ? await countSourceAppTables(sourceDbUrl, appSchemas).catch((error) =>
        recordInspectError("app_table_count", error),
      )
    : null;
  const storageObjectCount = await countSourceStorageObjectsFromDb(sourceDbUrl).catch((error) =>
    recordInspectError("storage_object_count", error),
  );

  const summaryParts = [
    appTableCount === null ? "app tables unknown" : `${appTableCount} app tables`,
    storageObjectCount === null
      ? "storage objects unknown"
      : `${storageObjectCount} storage objects`,
  ];
  const hasInspectErrors = Object.keys(inspectErrors).length > 0;

  await postProgress({
    level: hasInspectErrors ? "warn" : "info",
    phase: "source_inspect.succeeded",
    message: `Source inspection finished: ${summaryParts.join(", ")}.${
      hasInspectErrors ? " Some measurements failed; see inspect_errors." : ""
    }`,
    status: "succeeded",
    finished_at: nowIso(),
    data: {
      app_schemas: appSchemas ?? undefined,
      app_table_count: appTableCount,
      storage_object_count: storageObjectCount,
      inspect_errors: hasInspectErrors ? inspectErrors : undefined,
    },
  });
};

const BACKUP_WORK_DIR = "/tmp/pg-clone";
const BACKUP_STAGE_MESSAGES: Record<string, string> = {
  download_backup: "Downloading the database backup.",
  inspect_backup: "Checking the database backup.",
  prepare_schemas: "Preparing schemas on Supabase.",
  prepare_extensions: "Checking database extensions.",
  restore_schema: "Restoring tables and functions on Supabase.",
  restore_data: "Restoring table data and user accounts on Supabase.",
  restore_post_data: "Restoring indexes, constraints, and security rules on Supabase.",
  restore_managed_objects: "Restoring storage rules and sign-up triggers.",
  verify: "Checking restored row counts against the backup.",
  undo_restore: "The restore failed. Removing what it created from Supabase.",
};

const formatCount = (count: number, singular: string, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

type StoredSourceUrlColumn = { table: string; column: string; rows: number };

// Finds text columns in restored app tables that still contain the old
// project's storage host, e.g. saved public file URLs.
const findStoredSourceStorageUrls = async (
  targetDbUrl: string,
  appSchemas: string[],
  sourceHost: string,
): Promise<StoredSourceUrlColumn[]> => {
  const schemaValues = appSchemas.map((schema) => `(${quoteSqlLiteral(schema)})`).join(", ");
  const columnsRaw = await runPsqlQueryCapture(
    targetDbUrl,
    `WITH app_schemas(name) AS (VALUES ${schemaValues})
     SELECT c.table_schema || '|' || c.table_name || '|' || c.column_name
     FROM information_schema.columns c
     JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     JOIN app_schemas s ON s.name = c.table_schema
     WHERE t.table_type = 'BASE TABLE'
       AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')
     ORDER BY 1;`,
  );
  const pattern = quoteSqlLiteral(
    `%${sourceHost.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`,
  );
  const found: StoredSourceUrlColumn[] = [];
  for (const line of columnsRaw.split("\n").filter(Boolean)) {
    const [schema, table, column] = line.split("|");
    if (!schema || !table || !column) continue;
    const count = await runPsqlQueryCapture(
      targetDbUrl,
      `SET statement_timeout = '30s'; SELECT count(*) FROM ${quoteSqlIdentifier(schema)}.${quoteSqlIdentifier(table)} WHERE ${quoteSqlIdentifier(column)}::text LIKE ${pattern};`,
    ).catch(() => "0");
    const rows = Number.parseInt(count.trim().split("\n").pop() ?? "0", 10);
    if (rows > 0) found.push({ table: `${schema}.${table}`, column, rows });
  }
  return found;
};

// Something still to do after a newer-project run. The area lets a client
// keep database items when only files are retried.
type FollowUp = { area: "database" | "storage" | "app"; text: string };

const followUpTexts = (items: FollowUp[]): string[] => items.map((item) => item.text);

const storageBucketLimitFollowUps = (summary: StorageCopySummary): FollowUp[] =>
  summary.bucketSizeLimitFallbacks.map((fallback) => ({
    area: "storage",
    text: formatStorageBucketSizeLimitFollowUp(fallback),
  }));

const FILE_OWNERS_NOT_RESTORED: FollowUp = {
  area: "storage",
  text: "File owners couldn't be restored, so access rules that check a file's owner may block users. Retry storage only.",
};

// "own images select (storage.objects)" -> "own images select" on storage.objects
const quoteName = (name: string): string => {
  const match = name.match(/^(.*) \(([^)]+)\)$/);
  return match ? `"${match[1]}" on ${match[2]}` : `"${name}"`;
};

const buildBackupRemainingSetup = (input: {
  restore: BackupRestoreResult;
  storedSourceUrls: StoredSourceUrlColumn[];
  storageFollowUps: FollowUp[];
  ownersRestored: boolean;
  usedStorageHelper: boolean;
}): FollowUp[] => {
  const app = (text: string): FollowUp => ({ area: "app", text });
  const database = (text: string): FollowUp => ({ area: "database", text });
  const items: FollowUp[] = [
    app(
      "Point your app at the new Supabase project (SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_PROJECT_ID), then rebuild and redeploy it.",
    ),
    app(
      "Turn sign-in providers (Google, GitHub, and others) back on in Supabase and update their redirect URLs.",
    ),
    app(
      "Add your app's secrets and API keys to the new project and host. Lovable doesn't export them.",
    ),
    app("Signed-in users will need to sign in once more on the new project."),
  ];
  if ((input.restore.archiveCounts.cronJobs ?? 0) > 0) {
    items.push(
      database(
        `Recreate ${formatCount(input.restore.archiveCounts.cronJobs ?? 0, "scheduled job")}. Scheduled jobs aren't restored automatically.`,
      ),
    );
  }
  if ((input.restore.archiveCounts.vaultSecrets ?? 0) > 0) {
    items.push(
      database(
        `Re-add ${formatCount(input.restore.archiveCounts.vaultSecrets ?? 0, "Vault secret")}. They're encrypted with the old project's key.`,
      ),
    );
  }
  for (const column of input.storedSourceUrls) {
    items.push(
      database(
        `${formatCount(column.rows, "row")} in ${column.table}.${column.column} still link to files on the old project. Update them to the new project's URL.`,
      ),
    );
  }
  // Plain-language next steps; the raw errors stay in the event data.
  for (const failure of input.restore.storagePolicies.failed) {
    items.push(
      database(
        `Recreate the file access rule "${failure.name.replace(/ \([^)]+\)$/, "")}" in Supabase (Storage > Policies). It couldn't be copied automatically.`,
      ),
    );
  }
  for (const failure of input.restore.authTriggers.failed) {
    items.push(
      database(
        `Recreate the sign-in trigger ${quoteName(failure.name)} in Supabase (Database > Triggers). It couldn't be copied automatically.`,
      ),
    );
  }
  for (const failure of input.restore.materializedViews.failed) {
    items.push(
      database(
        `Refresh the view ${quoteName(failure.name)} in Supabase. It couldn't be refreshed automatically.`,
      ),
    );
  }
  for (const skip of input.restore.schemaSkips) {
    // "TABLE public todos: <error>" -> TABLE public todos
    const object = skip.split(": ")[0] ?? skip;
    items.push(
      database(`Recreate ${quoteName(object)} in Supabase. It couldn't be copied automatically.`),
    );
  }
  for (const gap of managedDataGaps(input.restore)) {
    items.push(
      database(
        gap.tableMissing
          ? `${formatCount(gap.rows, "row")} in ${gap.table} weren't moved because your Supabase project's auth version doesn't have that table. Contact us to move them.`
          : `${formatCount(gap.lostValues, "value")} in ${gap.table} (${gap.droppedColumns.join(", ")}) weren't moved because your Supabase project's auth version doesn't have those columns. Contact us to move them.`,
      ),
    );
  }
  items.push(...input.storageFollowUps);
  if (!input.ownersRestored) items.push(FILE_OWNERS_NOT_RESTORED);
  if (input.usedStorageHelper) {
    items.push(app("Remove the temporary migration helper route from your Lovable app."));
  }
  return items;
};

const managedDataGaps = (restore: BackupRestoreResult): ManagedTableAdjustment[] =>
  findManagedDataGaps(restore.managedTableAdjustments);

// Copies every file the migration helper can see into the destination and
// reports anything that didn't make it, so callers never show success for a
// partial copy.
const copyStorageThroughHelper = async ({
  helper,
  postProgress,
  targetProjectUrl,
  targetAdminKey,
  concurrency,
  skipExistingTargetObjects,
  excludeObject,
  archiveStorageObjects,
}: {
  helper: StorageHelperClient;
  postProgress: ReturnType<typeof buildCallbackPoster>;
  targetProjectUrl: string;
  targetAdminKey: string;
  concurrency: number;
  skipExistingTargetObjects: boolean;
  excludeObject: { bucket: string; path: string } | null;
  archiveStorageObjects: number | null;
}): Promise<{
  incompleteReasons: string[];
  followUps: FollowUp[];
  sourceStorageHost: string | null;
  objectsCopied: number;
  objectsSkippedExisting: number;
}> => {
  const incompleteReasons: string[] = [];
  await postProgress({
    level: "info",
    phase: "storage_copy.started",
    message: "Storage copy started.",
    status: "running",
    data: {
      target_project_url: targetProjectUrl,
      source_project_url: helper.helperHost,
      concurrency,
      skip_existing_target_objects: skipExistingTargetObjects,
    },
  });
  const manifest = await discoverStorageHelperObjects(helper, {
    onProgress: async ({ bucketId, objectsFound, foldersListed }) => {
      await postProgress({
        level: "info",
        phase: "storage_copy.debug",
        message: `Listing files in ${bucketId}: ${objectsFound} found.`,
        status: "running",
        data: {
          stage: "count_source_objects",
          bucket_id: bucketId,
          objects_total: objectsFound,
          folders_listed: foldersListed,
        },
      });
    },
  }).catch((error: unknown) => {
    throw new RunnerError(
      error instanceof Error ? error.message : "Could not list storage files.",
      {
        exitCode: 63,
        phase: "storage_copy.failed",
        failureClass: "storage_discovery_failed",
        failureHint: "Check that the migration helper is published, then retry storage only.",
      },
    );
  });
  // Lovable's database exports live in the project's own storage. Don't copy
  // them (the one being restored, or any earlier export), nor a bucket left
  // holding nothing else.
  const backups = await findDatabaseBackupObjects(helper, manifest);
  if (
    excludeObject &&
    !backups.some(
      (backup) => backup.bucketId === excludeObject.bucket && backup.path === excludeObject.path,
    )
  ) {
    backups.push({ bucketId: excludeObject.bucket, path: excludeObject.path });
  }
  for (const backup of backups) {
    const objects = manifest.objectsByBucket.get(backup.bucketId);
    const index = objects?.findIndex((object) => object.path === backup.path) ?? -1;
    if (!objects || index < 0) continue;
    const [removed] = objects.splice(index, 1);
    manifest.totalObjects -= 1;
    manifest.totalBytes -= removed?.size ?? 0;
    if (objects.length === 0) {
      manifest.objectsByBucket.delete(backup.bucketId);
      manifest.buckets = manifest.buckets.filter((bucket) => bucket.id !== backup.bucketId);
    }
  }
  await postProgress({
    level: "info",
    phase: "storage_copy.debug",
    message: `Found ${formatCount(manifest.totalObjects, "storage file")} in ${formatCount(manifest.buckets.length, "bucket")}.`,
    status: "running",
    data: {
      stage: "count_source_objects",
      objects_total: manifest.totalObjects,
      bytes_total: manifest.totalBytes,
      archive_storage_objects: archiveStorageObjects,
      backups_excluded: backups.length,
    },
  });
  // Signed URLs point at the old Supabase project; its host is used later to
  // find restored rows that still link to old files.
  let sourceStorageHost: string | null = null;
  const firstObject = [...manifest.objectsByBucket.entries()].find(
    ([, objects]) => objects.length > 0,
  );
  if (firstObject?.[1][0]) {
    const signed = await helper
      .sign({ bucketId: firstObject[0], paths: [firstObject[1][0].path] })
      .catch(() => null);
    const url = signed?.urls[0]?.signed_url;
    if (url) sourceStorageHost = sourceStorageHostFromSignedUrl(url);
  }
  // Files deleted after the export legitimately lower the count, but a
  // listing that comes up short can also mean files were skipped.
  if (archiveStorageObjects !== null && manifest.totalObjects < archiveStorageObjects) {
    await postProgress({
      level: "warn",
      phase: "storage_copy.debug",
      message: `Found ${formatCount(manifest.totalObjects, "storage file")}, but the backup lists ${archiveStorageObjects}. Files deleted since the export explain the difference; otherwise retry storage only.`,
      status: "running",
      data: {
        stage: "count_source_objects",
        objects_total: manifest.totalObjects,
        archive_storage_objects: archiveStorageObjects,
      },
    });
  }
  const source = await createStorageHelperCopySource({ client: helper, manifest });
  const summary = await runStorageCopyEngine({
    source,
    targetProjectUrl,
    targetAdminKey,
    concurrency,
    skipExistingTargetObjects,
    onProgress: async (progress: StorageCopyProgress) => {
      const memory = storageProcessMemory();
      await postProgress({
        level: "info",
        phase: "storage_copy.progress",
        message: "Storage copy in progress.",
        status: "running",
        data: {
          bucket_id: progress.bucketId,
          buckets_processed: progress.bucketsProcessed,
          buckets_total: progress.bucketsTotal,
          scan_complete: progress.scanComplete,
          objects_total: progress.objectsTotal,
          objects_copied: progress.objectsCopied,
          objects_failed: progress.objectsFailed,
          objects_skipped_existing: progress.objectsSkippedExisting,
          objects_skipped_missing: progress.objectsSkippedMissing,
          ...memory,
        },
      });
    },
  }).catch((error: unknown) => {
    throw new RunnerError(asNonEmptyString((error as Error)?.message) ?? "Storage copy failed.", {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_copy_failed",
      failureHint: getStorageCopyFailureHint(getStorageCopyFailureDetails(error)),
      eventData: toStorageFailureEventData(error),
    });
  });
  const notCopied =
    summary.objectsFailed + summary.objectsSkippedMissing + summary.objectsSkippedOversized;
  const accountedFor = summary.objectsCopied + summary.objectsSkippedExisting + notCopied;
  if (summary.objectsFailed > 0) {
    incompleteReasons.push(`${formatCount(summary.objectsFailed, "storage file")} failed to copy`);
  }
  if (summary.objectsSkippedMissing > 0) {
    incompleteReasons.push(
      `${formatCount(summary.objectsSkippedMissing, "storage file")} could not be downloaded`,
    );
  }
  if (summary.objectsSkippedOversized > 0) {
    incompleteReasons.push(
      `${formatCount(summary.objectsSkippedOversized, "storage file")} ${summary.objectsSkippedOversized === 1 ? "is" : "are"} larger than the Supabase bucket allows`,
    );
  }
  if (accountedFor < manifest.totalObjects) {
    incompleteReasons.push(
      `${formatCount(manifest.totalObjects - accountedFor, "storage file")} ${manifest.totalObjects - accountedFor === 1 ? "was" : "were"} not processed`,
    );
  }
  const storageTransferred = incompleteReasons.length === 0;
  // What the user can do about files that didn't copy.
  const followUps = storageBucketLimitFollowUps(summary);
  if (summary.objectsSkippedOversized > 0) {
    followUps.push({
      area: "storage",
      text: "Raise the file size limit on your Supabase buckets (Storage > bucket settings) to fit your largest files, then retry storage only.",
    });
  }
  if (incompleteReasons.length > (summary.objectsSkippedOversized > 0 ? 1 : 0)) {
    followUps.push({
      area: "storage",
      text: "Some files didn't copy. Retry storage only to copy the rest.",
    });
  }
  const outcomeMessage = buildStorageCopyOutcomeMessage(
    summary.objectsFailed,
    summary.objectsSkippedMissing,
    summary.objectsSkippedExisting,
    summary.objectsSkippedOversized,
  );
  await postProgress({
    level: storageTransferred ? "info" : "error",
    phase: storageTransferred ? "storage_copy.succeeded" : "storage_copy.failed",
    message: outcomeMessage,
    status: "running",
    data: buildStorageCopySummaryData(summary, {
      concurrency,
      objects_expected: manifest.totalObjects,
    }),
  });
  return {
    incompleteReasons,
    followUps,
    sourceStorageHost,
    objectsCopied: summary.objectsCopied,
    objectsSkippedExisting: summary.objectsSkippedExisting,
  };
};

// Puts file owners from the backup back onto the copied files. Returns false
// when that failed, so the run can't report success.
const restoreFileOwners = async (
  connection: BackupArchiveConnection,
  entry: TocEntry | null,
  postProgress: ReturnType<typeof buildCallbackPoster>,
): Promise<boolean> => {
  try {
    const owners = await restoreStorageObjectOwners(connection, entry);
    await postProgress({
      level: "info",
      phase: "storage_copy.debug",
      message: `Restored owners for ${formatCount(owners.restored, "file")}.`,
      status: "running",
      data: {
        stage: "restore_owners",
        owners_in_backup: owners.owned,
        owners_restored: owners.restored,
        owners_file_not_found: owners.notFound,
      },
    });
    return true;
  } catch (error) {
    await postProgress({
      level: "warn",
      phase: "storage_copy.debug",
      message: "File owners couldn't be restored.",
      status: "running",
      data: {
        stage: "restore_owners",
        error: sanitizeStoredLogText(
          error instanceof BackupRestoreError
            ? `${error.message} ${error.detail}`
            : error instanceof Error
              ? error.message
              : String(error),
        ),
      },
    });
    return false;
  }
};

// A storage-only retry has no backup on disk; fetch it again through the
// helper just to read the file owners.
const loadBackupForOwners = async (input: {
  helper: StorageHelperClient;
  bucket: string;
  path: string;
  targetDbUrl: string;
}): Promise<{ connection: BackupArchiveConnection; entry: TocEntry | null }> => {
  await mkdir(BACKUP_WORK_DIR, { recursive: true });
  const downloadedPath = path.join(BACKUP_WORK_DIR, "lovable-export.download");
  await downloadBackup({
    resolveUrl: async () => {
      const signed = await input.helper.sign({ bucketId: input.bucket, paths: [input.path] });
      const url = signed.urls[0]?.signed_url;
      if (!url) throw new Error("The backup file wasn't found in Lovable Cloud storage.");
      return url;
    },
    destination: downloadedPath,
  });
  const prepared = await prepareArchiveFile(downloadedPath, BACKUP_WORK_DIR);
  const env = buildPsqlEnv(input.targetDbUrl);
  const listed = await listArchive(prepared.archivePath, env);
  if (!listed.ok) throw new Error(`Could not read the database backup: ${listed.error}`);
  const plan = planBackupRestore(parseTocList(listed.listing), { excludeDataTables: [] });
  return {
    connection: {
      archivePath: prepared.archivePath,
      workDir: BACKUP_WORK_DIR,
      targetDbUrl: withDefaultPostgresSslMode(input.targetDbUrl),
      env,
    },
    entry: plan.storageObjectsDataEntry,
  };
};

// "Retry storage only" for newer Lovable projects: copies files through the
// migration helper, leaving files already in the destination in place, then
// restores file owners from the backup when given the database connection.
export const runHelperStorageFlow = async (): Promise<void> => {
  const helperUrl = requiredEnv("STORAGE_HELPER_URL");
  const helperAccessKey = requiredEnv("STORAGE_HELPER_ACCESS_KEY");
  const backupBucket = optionalEnv("BACKUP_STORAGE_BUCKET");
  const backupPath = optionalEnv("BACKUP_STORAGE_PATH");
  const targetDbUrl = optionalEnv("TARGET_DB_URL");
  const concurrency = Math.max(
    1,
    Number.parseInt(optionalEnv("STORAGE_COPY_CONCURRENCY") ?? "", 10) ||
      DEFAULT_STORAGE_JOB_CONCURRENCY,
  );
  const skipExistingTargetObjects = asBooleanEnv(optionalEnv("SKIP_EXISTING_TARGET_OBJECTS"));
  const postProgress = buildCallbackPoster();
  const helper = createStorageHelperClient({ helperUrl, accessKey: helperAccessKey });
  const storage = await copyStorageThroughHelper({
    helper,
    postProgress,
    targetProjectUrl: requiredEnv("TARGET_PROJECT_URL"),
    targetAdminKey: requiredEnv("TARGET_ADMIN_KEY"),
    concurrency,
    skipExistingTargetObjects,
    excludeObject: backupBucket && backupPath ? { bucket: backupBucket, path: backupPath } : null,
    archiveStorageObjects: null,
  });
  const incomplete: FollowUp[] = storage.incompleteReasons.map((text) => ({
    area: "storage",
    text,
  }));
  const followUps: FollowUp[] = [...storage.followUps];
  const ownersRestored =
    targetDbUrl && backupBucket && backupPath
      ? await loadBackupForOwners({ helper, bucket: backupBucket, path: backupPath, targetDbUrl })
          .then(({ connection, entry }) => restoreFileOwners(connection, entry, postProgress))
          .catch(() => false)
      : storage.objectsCopied + storage.objectsSkippedExisting === 0;
  if (!ownersRestored) {
    incomplete.push({ area: "storage", text: "file owners couldn't be restored" });
    followUps.push(FILE_OWNERS_NOT_RESTORED);
  }
  const reportData = {
    source_type: "lovable_backup",
    follow_ups: followUps,
    incomplete,
    manual_actions: followUpTexts(followUps),
    incomplete_reasons: followUpTexts(incomplete),
  };
  if (incomplete.length > 0) {
    const message = `Some files still didn't transfer: ${followUpTexts(incomplete).join("; ")}.`;
    await postProgress({
      level: "error",
      phase: "storage_copy.incomplete",
      message,
      status: "failed",
      error: message,
      finished_at: nowIso(),
      data: reportData,
      debug_patch: {
        failure_class: "migration_incomplete",
        failure_hint: "Retry storage only to copy the remaining files.",
      },
    });
    throw new RunnerError(message, {
      exitCode: 63,
      phase: "storage_copy.incomplete",
      failureClass: "migration_incomplete",
      failureHint: "Retry storage only to copy the remaining files.",
      alreadyReported: true,
    });
  }
  await postProgress({
    level: "info",
    phase: "storage.succeeded",
    message: "Storage files copied.",
    status: "succeeded",
    finished_at: nowIso(),
    error: null,
    data: reportData,
  });
};

export const buildBackupRestoreRunnerError = (
  error: BackupRestoreError,
  backupBytes: number,
  tableCount: number,
  // True when the failed restore was taken back out and the destination was
  // checked to be empty again.
  targetLeftEmpty = false,
): RunnerError => {
  const isDataRestore = error.stage === "restore_data";
  const targetStage = error.dataRestore?.targetStage;
  // The target ran out of disk ("could not extend file", WAL writes).
  const storageExhausted =
    targetStage !== undefined &&
    isLikelyTargetDatabaseStorageExhaustion(error.detail.toLowerCase());
  const availability = storageExhausted
    ? { failure: TARGET_DB_STORAGE_EXHAUSTED, diagnostic: "No space left on device" }
    : targetStage
      ? classifyTargetDbAvailabilityFailure(error.detail, targetStage)
      : null;
  // COPY errors can echo row values in both the message and its context.
  const sqlState = error.detail.match(/\b(?:ERROR|FATAL|PANIC):\s+([0-9A-Z]{5}):/)?.[1];
  // Structure steps keep their own lead message; the hint explains the crash.
  const message = isDataRestore ? (availability?.failure.message ?? error.message) : error.message;
  const failureClass =
    availability?.failure.failureClass ??
    (isDataRestore ? "backup_data_restore_failed" : SCHEMA_RESTORE_FAILURE_CLASS);
  return new RunnerError(message, {
    exitCode: isDataRestore ? 44 : 43,
    phase: "db_clone.failed",
    failureClass,
    failureHint: targetLeftEmpty
      ? getTargetLeftEmptyHint(failureClass)
      : (availability?.failure.hint ??
        "Create a new empty Supabase project, then try again. Contact us if it fails again."),
    errorExcerpt: isDataRestore
      ? (availability?.diagnostic ?? (sqlState ? `PostgreSQL error ${sqlState}` : null))
      : sanitizeStoredLogText(error.detail),
    eventData: isDataRestore
      ? {
          stage: "restore_data",
          backup_bytes: backupBytes,
          table_count: tableCount,
          last_copy_table: error.dataRestore?.lastCopyTable ?? null,
          data_bytes_sent: error.dataRestore?.dataBytesSent ?? null,
          target_left_empty: targetLeftEmpty,
        }
      : { target_left_empty: targetLeftEmpty },
  });
};

const runBackupExportFlow = async (): Promise<void> => {
  const targetDbUrl = requiredEnv("TARGET_DB_URL");
  const targetProjectUrl = optionalEnv("TARGET_PROJECT_URL");
  const targetAdminKey = optionalEnv("TARGET_ADMIN_KEY");
  const backupUrl = optionalEnv("BACKUP_URL");
  const helperUrl = optionalEnv("STORAGE_HELPER_URL");
  const helperAccessKey = optionalEnv("STORAGE_HELPER_ACCESS_KEY");
  const backupBucket = optionalEnv("BACKUP_STORAGE_BUCKET");
  const backupPath = optionalEnv("BACKUP_STORAGE_PATH");
  const excludeDataTables = uniqueSorted([
    ...EXCLUDED_DATA_TABLES,
    ...parseCsvEnv("EXCLUDE_DATA_TABLES"),
  ]);
  const concurrency = Math.max(
    1,
    Number.parseInt(optionalEnv("STORAGE_COPY_CONCURRENCY") ?? "", 10) ||
      DEFAULT_STORAGE_JOB_CONCURRENCY,
  );
  const configError = (message: string, hint: string) =>
    new RunnerError(message, {
      exitCode: 65,
      phase: "export.failed",
      failureClass: "runtime_config_invalid",
      failureHint: hint,
    });
  if (Boolean(helperUrl) !== Boolean(helperAccessKey)) {
    throw configError(
      "STORAGE_HELPER_URL and STORAGE_HELPER_ACCESS_KEY must be set together.",
      "Provide both the migration helper URL and its access key.",
    );
  }
  const helper =
    helperUrl && helperAccessKey
      ? createStorageHelperClient({ helperUrl, accessKey: helperAccessKey })
      : null;
  if (!backupUrl && !(helper && backupBucket && backupPath)) {
    throw configError(
      "No database backup was provided.",
      "Set BACKUP_URL, or STORAGE_HELPER_URL with BACKUP_STORAGE_BUCKET and BACKUP_STORAGE_PATH.",
    );
  }
  if (helper && (!targetProjectUrl || !targetAdminKey)) {
    throw configError(
      "TARGET_PROJECT_URL and TARGET_ADMIN_KEY are required to copy storage files.",
      "Provide the Supabase project URL and secret key and retry.",
    );
  }

  const postProgress = buildCallbackPoster();
  const postStage = async (stage: string) => {
    await postProgress({
      level: "info",
      phase: "db_clone.progress",
      message: BACKUP_STAGE_MESSAGES[stage] ?? "Restoring the database backup.",
      status: "running",
      data: { stage, source_type: "lovable_backup" },
    });
  };

  await postProgress({
    level: "info",
    phase: "target_validation.started",
    message: "Checking Supabase database connection and empty state.",
    status: "running",
    data: { target_project_url: targetProjectUrl },
  });
  const targetInspection = await inspectTargetDb(targetDbUrl);
  await postProgress({
    level: "info",
    phase: "target_validation.succeeded",
    message: "Connected to Supabase database. Database appears empty.",
    status: "running",
    data: {
      public_relations: targetInspection.publicRelations,
      public_routines: targetInspection.publicRoutines,
      auth_users: targetInspection.authUsers,
    },
    debug_patch: { target_project_url: targetProjectUrl },
  });

  await postProgress({
    level: "info",
    phase: "db_clone.started",
    message: "Database restore started.",
    status: "running",
    data: { source_type: "lovable_backup" },
  });

  // 1. Fetch and unwrap the backup.
  await postStage("download_backup");
  await mkdir(BACKUP_WORK_DIR, { recursive: true });
  const downloadedPath = path.join(BACKUP_WORK_DIR, "lovable-export.download");
  let sourceStorageHost: string | null = null;
  const resolveBackupUrl = async (): Promise<string> => {
    if (backupUrl) return backupUrl;
    const signed = await (helper as StorageHelperClient).sign({
      bucketId: backupBucket as string,
      paths: [backupPath as string],
    });
    const url = signed.urls[0]?.signed_url;
    if (!url) {
      throw new RunnerError("The backup file wasn't found in Lovable Cloud storage.", {
        exitCode: 70,
        phase: "db_clone.failed",
        failureClass: "backup_not_found",
        failureHint: "Run Export project data in Lovable again, wait for the email, then retry.",
      });
    }
    sourceStorageHost = sourceStorageHostFromSignedUrl(url);
    return url;
  };
  let lastDownloadProgressAt = 0;
  const download = await downloadBackup({
    resolveUrl: resolveBackupUrl,
    destination: downloadedPath,
    onProgress: ({ bytesDownloaded, bytesTotal }) => {
      const now = Date.now();
      if (now - lastDownloadProgressAt < 5000) return;
      lastDownloadProgressAt = now;
      void postProgress({
        level: "info",
        phase: "db_clone.progress",
        message: BACKUP_STAGE_MESSAGES.download_backup ?? "Downloading the database backup.",
        status: "running",
        data: {
          stage: "download_backup",
          bytes_downloaded: bytesDownloaded,
          bytes_total: bytesTotal,
        },
      }).catch(() => {});
    },
  }).catch((error: unknown) => {
    if (error instanceof RunnerError) throw error;
    if (error instanceof StorageHelperError) {
      throw new RunnerError(error.message, {
        exitCode: 70,
        phase: "db_clone.failed",
        failureClass: "storage_helper_failed",
        failureHint:
          "Check that your app is published with the migration helper and the access key matches, then retry.",
      });
    }
    throw new RunnerError(
      error instanceof Error ? error.message : "Could not download the backup.",
      {
        exitCode: 70,
        phase: "db_clone.failed",
        failureClass:
          error instanceof BackupDownloadError && error.reason === "not_enough_disk"
            ? "backup_too_large"
            : "backup_download_failed",
        failureHint: "Retry. If it keeps failing, export the backup again in Lovable.",
      },
    );
  });

  await postStage("inspect_backup");
  const prepared = await prepareArchiveFile(downloadedPath, BACKUP_WORK_DIR).catch(
    (error: unknown) => {
      throw new RunnerError(error instanceof Error ? error.message : "Could not open the backup.", {
        exitCode: 71,
        phase: "db_clone.failed",
        failureClass: "backup_invalid",
        failureHint: "Use the .backup file from Lovable's Export project data.",
      });
    },
  );
  const restoreEnv = buildPsqlEnv(targetDbUrl);
  const listed = await listArchive(prepared.archivePath, restoreEnv);
  if (!listed.ok) {
    const unsupported = listed.reason === "unsupported_archive_version";
    throw new RunnerError(
      unsupported
        ? "This backup was made with a newer PostgreSQL release than we support yet."
        : "Could not read the database backup.",
      {
        exitCode: 71,
        phase: "db_clone.failed",
        failureClass: unsupported ? "backup_unsupported_version" : "backup_invalid",
        failureHint: unsupported
          ? "Contact us so we can add support for this backup."
          : "Use the .backup file from Lovable's Export project data.",
        errorExcerpt: sanitizeStoredLogText(listed.error),
      },
    );
  }
  const header = parseArchiveHeader(listed.listing);
  const compatibility = checkArchiveCompatibility(header);
  if (!compatibility.ok) {
    throw new RunnerError(compatibility.message, {
      exitCode: 71,
      phase: "db_clone.failed",
      failureClass: `backup_${compatibility.reason}`,
      failureHint: "Use the .backup file from Lovable's Export project data.",
    });
  }
  const plan = planBackupRestore(parseTocList(listed.listing), { excludeDataTables });
  const appTableCount = plan.schemaEntries.filter((entry) => entry.desc === "TABLE").length;
  await postProgress({
    level: "info",
    phase: "db_clone.progress",
    message: `Backup checked: ${formatCount(appTableCount, "table")} in ${plan.appSchemas.join(", ")}.`,
    status: "running",
    data: {
      stage: "inspect_backup",
      table_count: appTableCount,
      app_schemas: plan.appSchemas,
      backup_bytes: download.bytes,
      backup_was_zipped: prepared.wasZipped,
      backup_dumped_by: header.dumpedByVersion,
      backup_compression: header.compression,
    },
  });

  const restoreInput = {
    archivePath: prepared.archivePath,
    workDir: BACKUP_WORK_DIR,
    targetDbUrl: withDefaultPostgresSslMode(targetDbUrl),
    env: restoreEnv,
    onStage: postStage,
    log: (level: "info" | "warn", event: string, data: Record<string, unknown>) =>
      logRuntime(level, event, data),
  };

  // Stop before writing anything if the backup holds sign-in data the
  // destination's auth version has no place for. Empty newer tables are
  // fine; the restore leaves them out.
  const authAdjustments = await checkManagedDataFits(restoreInput, plan).catch((error: unknown) => {
    throw new RunnerError(
      error instanceof BackupRestoreError ? error.message : "Could not check the sign-in data.",
      {
        exitCode: 71,
        phase: "db_clone.failed",
        failureClass: "backup_invalid",
        failureHint: "Use the .backup file from Lovable's Export project data.",
        errorExcerpt:
          error instanceof BackupRestoreError ? sanitizeStoredLogText(error.detail) : null,
      },
    );
  });
  const authGapsBeforeRestore = findManagedDataGaps(authAdjustments);
  if (authGapsBeforeRestore.length > 0) {
    throw new RunnerError(
      "Your Supabase project's sign-in system is older than Lovable's, so some sign-in data wouldn't fit. Nothing was changed.",
      {
        exitCode: 72,
        phase: "db_clone.failed",
        failureClass: "auth_version_too_old",
        failureHint:
          "Create a new Supabase project and try again, or ask Supabase support to update this one.",
        errorExcerpt: authGapsBeforeRestore
          .map((gap) =>
            gap.tableMissing
              ? `${gap.table}: ${formatCount(gap.rows, "row")}, table missing`
              : `${gap.table}: ${formatCount(gap.lostValues, "value")} in ${gap.droppedColumns.join(", ")}`,
          )
          .join("; "),
        eventData: { managed_table_gaps: authGapsBeforeRestore },
      },
    );
  }

  // 2. Restore into Supabase.
  const restore = await restoreLovableBackup(restoreInput, plan).catch(async (error: unknown) => {
    if (error instanceof BackupRestoreError) {
      // The restore says it took its tables back out; check with the same
      // test the next run starts with before telling the user so.
      const targetLeftEmpty =
        error.structureUndone &&
        (await inspectTargetDb(targetDbUrl, { enforceEmpty: false })
          .then(isTargetDbEmpty)
          .catch(() => false));
      throw buildBackupRestoreRunnerError(error, download.bytes, appTableCount, targetLeftEmpty);
    }
    throw error;
  });

  if (restore.extensionWarnings.length > 0 || restore.schemaSkips.length > 0) {
    await postProgress({
      level: "warn",
      phase: "db_clone.warning",
      message:
        restore.schemaSkips.length > 0
          ? `Skipped ${formatCount(restore.schemaSkips.length, "database object")} that could not be created on Supabase. Everything else migrated.`
          : "Some database features could not be prepared automatically. The restore continued.",
      status: "running",
      data: {
        extension_setup_warning_count: restore.extensionWarnings.length,
        extension_setup_warnings: restore.extensionWarnings,
        schema_restore_skip_count: restore.schemaSkips.length,
        schema_restore_skips: restore.schemaSkips,
      },
    });
  }
  if (restore.managedTableAdjustments.length > 0) {
    const gaps = managedDataGaps(restore);
    await postProgress({
      level: "warn",
      phase: "db_clone.warning",
      message:
        gaps.length > 0
          ? `Some sign-in data has no place in your Supabase project's auth version: ${gaps.map((gap) => gap.table).join(", ")}.`
          : "Matched the sign-in data to your Supabase project's auth version. Nothing was left out.",
      status: "running",
      data: { managed_table_adjustments: restore.managedTableAdjustments },
    });
  }
  const managedFailures = [
    ...restore.storagePolicies.failed,
    ...restore.authTriggers.failed,
    ...restore.materializedViews.failed,
  ];
  if (managedFailures.length > 0) {
    await postProgress({
      level: "warn",
      phase: "db_clone.warning",
      message: `${formatCount(managedFailures.length, "storage rule or trigger", "storage rules or triggers")} could not be restored.`,
      status: "running",
      data: { managed_object_failures: managedFailures },
    });
  }

  const verification = {
    ok: restore.verificationOk,
    source: "backup_archive",
    tables: restore.tables.map((table) => ({
      table: table.table,
      source_rows: table.archiveRows,
      target_rows: table.targetRows,
    })),
  };
  await postProgress({
    level: restore.verificationOk ? "info" : "error",
    phase: "verification.completed",
    message: restore.verificationOk
      ? "Restored row counts match the backup."
      : "Some restored tables don't match the backup.",
    status: "running",
    data: { verification },
  });
  if (!restore.verificationOk) {
    const mismatched = restore.tables
      .filter((table) => table.targetRows !== table.archiveRows)
      .map((table) => table.table);
    throw new RunnerError(
      `Restored data doesn't match the backup for ${mismatched.slice(0, 5).join(", ")}.`,
      {
        exitCode: 44,
        phase: "db_clone.failed",
        failureClass: "backup_verification_failed",
        failureHint: "Reset the Supabase database and retry. Contact us if it happens again.",
      },
    );
  }

  await postProgress({
    level: "info",
    phase: "db_clone.succeeded",
    message: `Database restored: ${formatCount(restore.tables.length, "table")}, ${formatCount(restore.authUsers.restored, "user account")}.`,
    status: "running",
    data: {
      source_type: "lovable_backup",
      table_count: appTableCount,
      auth_users_restored: restore.authUsers.restored,
      auth_users_with_password: restore.authUsers.withPassword,
      storage_policies_restored: restore.storagePolicies.restored,
      auth_triggers_restored: restore.authTriggers.restored,
      archive_storage_objects: restore.archiveCounts.storageObjects,
      archive_cron_jobs: restore.archiveCounts.cronJobs,
      archive_vault_secrets: restore.archiveCounts.vaultSecrets,
      skipped_data_tables: restore.skippedDataTables,
    },
  });

  // 3. Storage files through the helper.
  const incomplete: FollowUp[] = [];
  const storageFollowUps: FollowUp[] = [];
  let ownersRestored = true;
  if (!helper) {
    // Without the helper nothing can copy files; only an archive that
    // lists zero files makes that complete.
    const expected = restore.archiveCounts.storageObjects;
    await postProgress({
      level: expected === 0 ? "info" : "warn",
      phase: "storage_copy.skipped",
      message:
        expected === 0
          ? "The backup lists no storage files."
          : expected === null
            ? "Storage files were not transferred, and the backup doesn't say how many there are."
            : `Storage files were not transferred. The backup lists ${formatCount(expected, "file")}.`,
      status: "running",
      data: {
        reason: "storage_helper_not_provided",
        archive_storage_objects: expected,
      },
    });
    if (expected !== 0) {
      storageFollowUps.push({
        area: "storage",
        text: "Add the migration helper to your Lovable app, then retry to copy your files.",
      });
      incomplete.push({
        area: "storage",
        text:
          expected === null
            ? "storage files weren't checked or transferred"
            : `${formatCount(expected, "storage file")} not transferred`,
      });
    }
  } else {
    const storage = await copyStorageThroughHelper({
      helper,
      postProgress,
      targetProjectUrl: targetProjectUrl as string,
      targetAdminKey: targetAdminKey as string,
      concurrency,
      skipExistingTargetObjects: false,
      excludeObject: backupBucket && backupPath ? { bucket: backupBucket, path: backupPath } : null,
      archiveStorageObjects: restore.archiveCounts.storageObjects,
    });
    incomplete.push(
      ...storage.incompleteReasons.map((text): FollowUp => ({ area: "storage", text })),
    );
    storageFollowUps.push(...storage.followUps);
    sourceStorageHost ??= storage.sourceStorageHost;
    if (storage.objectsCopied > 0) {
      ownersRestored = await restoreFileOwners(
        {
          archivePath: restoreInput.archivePath,
          workDir: restoreInput.workDir,
          targetDbUrl: restoreInput.targetDbUrl,
          env: restoreInput.env,
        },
        plan.storageObjectsDataEntry,
        postProgress,
      );
      if (!ownersRestored)
        incomplete.push({ area: "storage", text: "file owners couldn't be restored" });
    }
  }

  const objectsNotRestored =
    restore.schemaSkips.length +
    restore.storagePolicies.failed.length +
    restore.authTriggers.failed.length +
    restore.materializedViews.failed.length;
  if (objectsNotRestored > 0) {
    incomplete.push({
      area: "database",
      text: `${formatCount(objectsNotRestored, "database object")} couldn't be recreated in Supabase`,
    });
  }
  const authGaps = managedDataGaps(restore);
  if (authGaps.length > 0) {
    incomplete.push({
      area: "database",
      text: `some sign-in data didn't move (${authGaps.map((gap) => gap.table).join(", ")})`,
    });
  }

  // 4. Saved links to the old project's files.
  let storedSourceUrls: StoredSourceUrlColumn[] = [];
  if (sourceStorageHost) {
    storedSourceUrls = await findStoredSourceStorageUrls(
      targetDbUrl,
      plan.appSchemas,
      sourceStorageHost,
    ).catch(() => []);
  }

  const followUps = buildBackupRemainingSetup({
    restore,
    storedSourceUrls,
    storageFollowUps,
    ownersRestored,
    usedStorageHelper: helper !== null,
  });
  const reportData = {
    source_type: "lovable_backup",
    follow_ups: followUps,
    incomplete,
    manual_actions: followUpTexts(followUps),
    incomplete_reasons: followUpTexts(incomplete),
    stored_source_urls: storedSourceUrls,
  };

  if (incomplete.length > 0) {
    const message = `Your data moved, but the migration isn't complete: ${followUpTexts(incomplete).join("; ")}.`;
    const databaseIncomplete = incomplete.some((item) => item.area === "database");
    const storageIncomplete = incomplete.some((item) => item.area === "storage");
    const failureHint =
      databaseIncomplete && storageIncomplete
        ? "Retry storage only for the files, and fix the database items listed below."
        : databaseIncomplete
          ? "Fix the database items listed below in Supabase."
          : helper
            ? "Retry storage only to copy the remaining files."
            : "Add the migration helper to transfer your files.";
    await postProgress({
      level: "error",
      phase: "export.incomplete",
      message,
      status: "failed",
      error: message,
      finished_at: nowIso(),
      data: reportData,
      debug_patch: {
        failure_class: "migration_incomplete",
        failure_hint: failureHint,
      },
    });
    throw new RunnerError(message, {
      exitCode: 63,
      phase: "export.incomplete",
      failureClass: "migration_incomplete",
      failureHint,
      alreadyReported: true,
    });
  }

  await postProgress({
    level: "info",
    phase: "export.succeeded",
    message: helper
      ? "Database restored and storage files copied."
      : "Database restored. The backup lists no storage files.",
    status: "succeeded",
    finished_at: nowIso(),
    error: null,
    data: reportData,
  });
};

const main = async (): Promise<void> => {
  const jobMode = requiredEnv("JOB_MODE");
  logRuntime("info", "runtime.started", {
    job_mode: jobMode,
    log_verbosity: logVerbosity,
  });
  if (jobMode === "download") {
    await runDownloadFlow();
    return;
  }

  if (jobMode === "storage") {
    await runStorageFlow();
    return;
  }

  if (jobMode === "target-db-test") {
    await runTargetDbTestFlow();
    return;
  }

  if (jobMode === "db-clone") {
    await runDirectDbCloneFlow();
    return;
  }

  if (jobMode === "source-inspect") {
    await runSourceInspectFlow();
    return;
  }

  if (jobMode !== "export") {
    throw new RunnerError(`Unsupported JOB_MODE: ${jobMode}`, {
      exitCode: 65,
      phase: "export.failed",
      failureClass: "runtime_config_invalid",
      failureHint:
        "Set JOB_MODE=export, JOB_MODE=storage, JOB_MODE=download, JOB_MODE=db-clone, JOB_MODE=target-db-test, or JOB_MODE=source-inspect and retry.",
    });
  }

  if (optionalEnv("SOURCE_TYPE") === "lovable_backup") {
    await runBackupExportFlow();
    return;
  }

  const targetDbUrl = requiredEnv("TARGET_DB_URL");
  const targetProjectUrl = optionalEnv("TARGET_PROJECT_URL");
  const targetAdminKey = optionalEnv("TARGET_ADMIN_KEY");
  const sourceProjectUrlOverride = optionalEnv("SOURCE_PROJECT_URL");
  const userExcludeDataTables = parseCsvEnv("EXCLUDE_DATA_TABLES");
  const excludeDataTables = uniqueSorted([...EXCLUDED_DATA_TABLES, ...userExcludeDataTables]);
  const concurrency = Math.max(
    1,
    Math.trunc(
      Number.parseInt(
        optionalEnv("STORAGE_COPY_CONCURRENCY") ?? String(DEFAULT_STORAGE_JOB_CONCURRENCY),
        10,
      ) || DEFAULT_STORAGE_JOB_CONCURRENCY,
    ),
  );

  const postProgress = buildCallbackPoster();
  await postProgress({
    level: "info",
    phase: "target_validation.started",
    message: "Checking Supabase database connection and empty state.",
    status: "running",
    data: {
      target_project_url: targetProjectUrl,
    },
  });
  const targetInspection = await inspectTargetDb(targetDbUrl);
  const resolvedSource = await resolveRuntimeSource();
  if (
    resolvedSource.sourceType === "lovable_edge_function" &&
    (!targetProjectUrl || !targetAdminKey)
  ) {
    throw new RunnerError(
      "TARGET_PROJECT_URL and TARGET_ADMIN_KEY are required for Lovable storage copy.",
      {
        exitCode: 65,
        phase: "export.failed",
        failureClass: "runtime_config_invalid",
        failureHint: "Provide target project URL/admin key or use SOURCE_TYPE=postgres_url.",
      },
    );
  }
  await postProgress({
    level: "info",
    phase: "target_validation.succeeded",
    message:
      targetInspection.publicRoutines > 0
        ? "Connected to Supabase database. No blocking public tables or auth users found."
        : "Connected to Supabase database. Database appears empty.",
    status: "running",
    data: {
      public_relations: targetInspection.publicRelations,
      public_routines: targetInspection.publicRoutines,
      public_routine_names: targetInspection.publicRoutineNames,
      custom_schema_objects: targetInspection.customSchemaObjects,
      custom_schema_object_names: targetInspection.customSchemaObjectNames,
      auth_users: targetInspection.authUsers,
    },
    debug_patch: {
      target_project_url: targetProjectUrl,
    },
  });
  const sourceProjectUrl = sourceProjectUrlOverride ?? resolvedSource.sourceProjectUrl;
  const sourceTableCount = await inspectSourceCloneTableCount(resolvedSource.sourceDbUrl, {
    sourceType: resolvedSource.sourceType,
    excludeDataTables: userExcludeDataTables,
  });

  await postProgress({
    level: "info",
    phase:
      resolvedSource.sourceType === "postgres_url"
        ? "source_db_url.resolved"
        : "source_edge_function.resolved",
    message:
      resolvedSource.sourceType === "postgres_url"
        ? "Using provided Postgres source database URL."
        : "Resolved Lovable Cloud DB URL and admin key from edge function.",
    data: {
      source_project_url: sourceProjectUrl,
      source_table_count: sourceTableCount,
      source_type: resolvedSource.sourceType,
    },
    debug_patch: {
      source_project_url: sourceProjectUrl,
      target_project_url: targetProjectUrl,
      storage_copy_mode: resolvedSource.sourceType === "postgres_url" ? "off" : "full",
      storage_copy_concurrency: concurrency,
    },
    status: "running",
  });

  await postProgress({
    level: "info",
    phase: "db_clone.started",
    message: "Database clone started.",
    status: "running",
    data: {
      table_count: sourceTableCount,
    },
  });
  const cloneResult = await runCloneProcess(resolvedSource.sourceDbUrl, targetDbUrl, {
    onStage: async (stage) => {
      const stageMessage =
        stage === "prepare_extensions"
          ? "Checking database extensions."
          : stage === "dump_schema"
            ? resolvedSource.sourceType === "postgres_url"
              ? "Dumping Postgres schema."
              : "Dumping Lovable Cloud schema."
            : stage === "dump_data"
              ? resolvedSource.sourceType === "postgres_url"
                ? "Dumping Postgres table data."
                : "Dumping Lovable Cloud table data."
              : stage === "restore_schema"
                ? "Restoring schema on Supabase."
                : stage === "restore_data"
                  ? "Restoring table data on Supabase."
                  : stage === "restore_post_data"
                    ? "Restoring indexes, constraints, and security rules on Supabase."
                    : "Database clone completed.";

      await postProgress({
        level: "info",
        phase: "db_clone.progress",
        message: stageMessage,
        status: "running",
        data: {
          stage,
          table_count: sourceTableCount,
        },
      });
    },
    sourceType: resolvedSource.sourceType,
    excludeDataTables,
  });
  if (cloneResult.extensionSetupWarnings.length > 0) {
    try {
      await postProgress({
        level: "warn",
        phase: "db_clone.warning",
        message:
          "Some target database features could not be prepared automatically. The clone continued.",
        status: "running",
        data: {
          extension_setup_warning_count: cloneResult.extensionSetupWarnings.length,
          extension_setup_warnings: cloneResult.extensionSetupWarnings,
        },
      });
    } catch (error) {
      logRuntime("warn", "clone_process.extension_warning_callback_failed", {
        error: error instanceof Error ? error.message : "unknown",
      });
    }
  }
  if (cloneResult.schemaRestoreSkips.length > 0) {
    try {
      await postProgress({
        level: "warn",
        phase: "db_clone.warning",
        message: `Skipped ${cloneResult.schemaRestoreSkips.length} database object(s) that could not be created on Supabase. Everything else migrated.`,
        status: "running",
        data: {
          schema_restore_skip_count: cloneResult.schemaRestoreSkips.length,
          schema_restore_skips: cloneResult.schemaRestoreSkips,
        },
      });
    } catch (error) {
      logRuntime("warn", "clone_process.schema_skip_callback_failed", {
        error: error instanceof Error ? error.message : "unknown",
      });
    }
  }
  await postProgress({
    level: "info",
    phase: "db_clone.succeeded",
    message: "Database clone completed.",
    status: "running",
    data: {
      table_count: sourceTableCount,
    },
  });

  if (asBooleanEnv(optionalEnv("ENABLE_RLS_ON_RESTORED_TABLES"))) {
    await postProgress({
      level: "info",
      phase: "rls_enable.started",
      message: "Enabling row level security on restored public tables.",
      status: "running",
    });
    const rlsEnabledTables = await enableRlsOnRestoredPublicTables(targetDbUrl);
    await postProgress({
      level: "info",
      phase: "rls_enable.succeeded",
      message: "Row level security enablement completed.",
      status: "running",
      data: {
        rls_enabled_tables: rlsEnabledTables,
      },
    });
  }

  if (authUserMigrationEnabled()) {
    await postProgress({
      level: "info",
      phase: "auth_user_migration.started",
      message: "Migrating restored app users into Supabase Auth.",
      status: "running",
    });
    const authSummary = await runAuthUserMigration(targetDbUrl);
    await postProgress({
      level: "info",
      phase: "auth_user_migration.succeeded",
      message: "Supabase Auth user migration completed.",
      status: "running",
      data: {
        auth_user_migration: authSummary,
      },
    });
  }

  if (verificationEnabled(resolvedSource.sourceType)) {
    await postProgress({
      level: "info",
      phase: "verification.started",
      message: "Verifying restored table row counts.",
      status: "running",
    });
    const verification = await verifyRestoredRowCounts(
      resolvedSource.sourceDbUrl,
      targetDbUrl,
      resolvedSource.sourceType,
      excludeDataTables,
    ).catch((error) => {
      logRuntime("warn", "verification.failed", {
        error: error instanceof Error ? error.message : "unknown",
      });
      return {
        ok: false,
        tables: [],
      };
    });
    await postProgress({
      level: verification.ok ? "info" : "warn",
      phase: "verification.completed",
      message: verification.ok
        ? "Restored table row counts match source."
        : "Restored table row count verification found differences or could not complete.",
      status: "running",
      data: {
        verification,
      },
    });
  }

  if (resolvedSource.sourceType === "postgres_url") {
    await postProgress({
      level: "info",
      phase: "storage_copy.skipped",
      message: "Storage copy skipped for Postgres URL source.",
      status: "running",
      data: {
        reason: "postgres_url_source_has_no_supabase_storage",
      },
    });
    await postProgress({
      level: "info",
      phase: "export.succeeded",
      message: "Postgres database migration completed.",
      status: "succeeded",
      finished_at: nowIso(),
      error: null,
    });
    return;
  }

  const storageSourceProjectUrl = sourceProjectUrl ?? resolvedSource.sourceProjectUrl ?? "";
  const storageTargetProjectUrl = targetProjectUrl ?? "";
  const storageTargetAdminKey = targetAdminKey ?? "";

  if (!resolvedSource.sourceAdminKey) {
    throw new RunnerError("Lovable Cloud edge function response is missing service_role_key.", {
      exitCode: 62,
      phase: "storage_copy.failed",
      failureClass: "source_admin_key_missing",
      failureHint: "Redeploy the migrate-helper that returns service_role_key and retry.",
    });
  }

  await postProgress({
    level: "info",
    phase: "storage_copy.started",
    message: "Storage copy started.",
    status: "running",
    data: {
      target_project_url: storageTargetProjectUrl,
      source_project_url: storageSourceProjectUrl,
      concurrency,
    },
  });

  const sourceObjectEnumerator = await resolveSourceObjectEnumerator({
    sourceDbUrl: resolvedSource.sourceDbUrl,
    postProgress,
  });

  const summary = await runStorageCopyEngine({
    sourceProjectUrl: storageSourceProjectUrl,
    targetProjectUrl: storageTargetProjectUrl,
    sourceAdminKey: resolvedSource.sourceAdminKey,
    targetAdminKey: storageTargetAdminKey,
    concurrency,
    sourceObjectEnumerator,
    onStage: async (stage) => {
      logRuntime("debug", "storage_copy.stage", {
        stage: stage.stage,
        ...stage.data,
      });
      await postProgress({
        level: "info",
        phase: "storage_copy.debug",
        message: stage.message,
        status: "running",
        data: {
          stage: stage.stage,
          ...stage.data,
        },
      });
    },
    onProgress: async (progress: StorageCopyProgress) => {
      const memory = storageProcessMemory();
      logRuntime("debug", "storage_copy.progress", {
        bucket_id: progress.bucketId,
        prefix: progress.prefix,
        buckets_processed: progress.bucketsProcessed,
        buckets_total: progress.bucketsTotal,
        prefixes_scanned: progress.prefixesScanned,
        scan_complete: progress.scanComplete,
        objects_total: progress.objectsTotal,
        objects_copied: progress.objectsCopied,
        objects_failed: progress.objectsFailed,
        objects_skipped_existing: progress.objectsSkippedExisting,
        objects_skipped_missing: progress.objectsSkippedMissing,
        ...memory,
      });
      await postProgress({
        level: "info",
        phase: "storage_copy.progress",
        message: "Storage copy in progress.",
        status: "running",
        data: {
          bucket_id: progress.bucketId,
          prefix: progress.prefix,
          buckets_processed: progress.bucketsProcessed,
          buckets_total: progress.bucketsTotal,
          prefixes_scanned: progress.prefixesScanned,
          scan_complete: progress.scanComplete,
          objects_total: progress.objectsTotal,
          objects_copied: progress.objectsCopied,
          objects_failed: progress.objectsFailed,
          objects_skipped_existing: progress.objectsSkippedExisting,
          objects_skipped_missing: progress.objectsSkippedMissing,
          ...memory,
        },
      });
    },
  }).catch((error) => {
    const failureDetails = getStorageCopyFailureDetails(error);
    throw new RunnerError(asNonEmptyString((error as Error)?.message) ?? "Storage copy failed.", {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_copy_failed",
      failureHint: getStorageCopyFailureHint(failureDetails),
      eventData: toStorageFailureEventData(error),
    });
  });

  logRuntime("info", "storage_copy.summary", {
    bucket_ids: summary.bucketIds,
    buckets_total: summary.bucketsTotal,
    buckets_created: summary.bucketsCreated,
    objects_total: summary.objectsTotal,
    objects_copied: summary.objectsCopied,
    objects_failed: summary.objectsFailed,
    objects_skipped_existing: summary.objectsSkippedExisting,
    objects_skipped_missing: summary.objectsSkippedMissing,
    concurrency,
  });

  const outcomeMessage = buildStorageCopyOutcomeMessage(
    summary.objectsFailed,
    summary.objectsSkippedMissing,
    summary.objectsSkippedExisting,
    summary.objectsSkippedOversized,
  );
  const primaryFailure = summary.failedObjectSamples[0] ?? null;

  await postProgress({
    level: summary.objectsFailed > 0 ? "error" : "info",
    phase:
      summary.objectsFailed > 0
        ? "storage_copy.failed"
        : summary.objectsSkippedMissing > 0 || summary.objectsSkippedOversized > 0
          ? "storage_copy.partial"
          : "storage_copy.succeeded",
    message: outcomeMessage,
    status: summary.objectsFailed > 0 ? "failed" : "running",
    error: summary.objectsFailed > 0 ? outcomeMessage : undefined,
    finished_at: summary.objectsFailed > 0 ? nowIso() : undefined,
    debug_patch:
      summary.objectsFailed > 0
        ? {
            failure_class: "storage_copy_partial_failure",
            failure_hint: buildStorageCopyFailureHintWithRetry(primaryFailure),
            monitor_raw_error: sanitizeStoredLogText(primaryFailure?.message ?? outcomeMessage),
          }
        : undefined,
    data: buildStorageCopySummaryData(summary, {
      concurrency,
    }),
  });

  if (summary.objectsFailed > 0) {
    throw new RunnerError(outcomeMessage, {
      exitCode: 63,
      phase: "storage_copy.failed",
      failureClass: "storage_copy_partial_failure",
      failureHint: buildStorageCopyFailureHintWithRetry(primaryFailure),
      eventData: primaryFailure ? buildStorageFailureEventData(primaryFailure) : undefined,
      alreadyReported: true,
    });
  }

  await postProgress({
    level: "info",
    phase: "export.succeeded",
    message: "DB clone and storage copy completed.",
    status: "succeeded",
    finished_at: nowIso(),
    error: null,
  });
};

const fallbackFailurePhaseForJobMode = (): string => {
  switch (process.env.JOB_MODE) {
    case "download":
      return "download.failed";
    case "storage":
      return "storage_copy.failed";
    case "target-db-test":
      return "target_db_connection.failed";
    default:
      return "export.failed";
  }
};

const fallbackExitCodeForFailureClass = (failureClass: string): number => {
  if (failureClass === "artifact_delivery_stream_aborted") return 71;
  return 1;
};

const toRunnerError = (error: unknown): RunnerError => {
  if (error instanceof RunnerError) {
    return error;
  }

  const raw = error instanceof Error ? error.message : "Export failed.";
  const classified = classifyContainerFailure(raw);
  if (classified.failureClass !== "unknown") {
    const exitCode =
      classified.exitCode ?? fallbackExitCodeForFailureClass(classified.failureClass);
    return new RunnerError(classified.message, {
      exitCode,
      phase: fallbackFailurePhaseForJobMode(),
      failureClass: classified.failureClass,
      failureHint: classified.hint,
      monitorRawError: raw,
      errorExcerpt: raw,
      eventData: {
        error_excerpt: raw,
        monitor_exit_code: exitCode,
      },
    });
  }

  return new RunnerError(raw, {
    exitCode: 1,
    phase: fallbackFailurePhaseForJobMode(),
    failureClass: "unknown",
    failureHint: "Inspect runtime logs and retry.",
  });
};

const handleMainFailure = async (error: unknown): Promise<void> => {
  const runnerError = toRunnerError(error);

  logRuntime("error", "runtime.failed", {
    phase: runnerError.phase,
    failure_class: runnerError.failureClass,
    exit_code: runnerError.exitCode,
    error: runnerError.message,
    error_excerpt: runnerError.errorExcerpt,
    raw_error: runnerError.monitorRawError,
    event_data: runnerError.eventData,
  });

  process.stderr.write(`${sanitizeLogText(runnerError.message)}\n`);

  await captureRuntimeFailure(runnerError);

  try {
    if (!runnerError.alreadyReported) {
      const postProgress = buildCallbackPoster();
      const monitorRawError = runnerError.monitorRawError ?? runnerError.message;
      await postProgress({
        level: "error",
        phase: runnerError.phase,
        message: sanitizeLogText(runnerError.message),
        status: "failed",
        error: sanitizeLogText(runnerError.message),
        finished_at: nowIso(),
        data: runnerError.eventData
          ? (sanitizeLogValue(runnerError.eventData) as Record<string, unknown>)
          : undefined,
        debug_patch: {
          failure_class: runnerError.failureClass,
          failure_hint: runnerError.failureHint,
          error_excerpt: runnerError.errorExcerpt ?? null,
          ...(typeof runnerError.eventData?.psql_diagnostic === "string"
            ? {
                psql_diagnostic: sanitizeStoredLogText(
                  runnerError.eventData.psql_diagnostic,
                  4_000,
                ),
              }
            : {}),
          monitor_raw_error: sanitizeStoredLogText(monitorRawError),
          monitor_exit_code: runnerError.exitCode,
        },
      });
    }
  } catch {
    // Let the outer runtime mark failure from exit code.
  }

  process.exit(runnerError.exitCode);
};

if (!process.env.VITEST) {
  void main().catch(handleMainFailure);
}
