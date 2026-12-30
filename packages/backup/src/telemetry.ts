/**
 * The telemetry of the snapshots and the replication.
 * Each operation has a span and a duration, and each failure has a log record. The bytes and the new tries have a counter.
 * The host registers the providers. With no provider, each signal does nothing.
 * The metrics have the name of the operation and the type of the error only. A key goes to the span and the log record.
 */

import { type Diagnostics, diagnostics } from "@mark1russell7/otel-ts/log";
import { type Attributes, type Counter, type Histogram, type MeterProvider, metrics, type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

/** The name of the tracer, the meter and the logger of the package. */
export const BACKUP_SCOPE = "@mark1russell7/backup";

/** The names of the metrics of the package. */
export const BACKUP_METRICS: { readonly duration: string; readonly bytes: string; readonly retries: string; readonly keys: string } = {
  duration: "backup.operation.duration",
  bytes: "backup.bytes",
  retries: "backup.retries",
  keys: "backup.keys",
};

/** The attribute with the name of the operation, on each signal. */
export const OPERATION_ATTRIBUTE = "backup.operation";

/** The attribute with the name of the object of a store, on a span and a log record. A metric does not have it. */
export const OBJECT_ATTRIBUTE = "backup.object";

/** The limits of the duration buckets, in seconds: from 1 ms for a small key to 6 hours for the first copy of a large store. */
const DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 60, 600, 3600, 21_600];

interface Instruments {
  readonly duration: Histogram;
  readonly bytes: Counter;
  readonly retries: Counter;
  readonly keys: Counter;
}

let cache: { readonly provider: MeterProvider; readonly instruments: Instruments } | undefined;

/** This function gives the instruments of the global meter provider. A new provider gets new instruments. */
export function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (cache?.provider === provider) return cache.instruments;
  const meter = provider.getMeter(BACKUP_SCOPE);
  const made: Instruments = {
    duration: meter.createHistogram(BACKUP_METRICS.duration, {
      unit: "s",
      description: "The time of one operation, by operation and type of error",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    }),
    bytes: meter.createCounter(BACKUP_METRICS.bytes, { unit: "By", description: "The bytes that an operation moved" }),
    retries: meter.createCounter(BACKUP_METRICS.retries, { unit: "{retry}", description: "The new tries of an operation after a fault" }),
    keys: meter.createCounter(BACKUP_METRICS.keys, { unit: "{key}", description: "The keys of a mirror, by result" }),
  };
  cache = { provider, instruments: made };
  return made;
}

/** The logger of the package. */
export const log: Diagnostics = diagnostics(BACKUP_SCOPE);

/** This function gives the low-cardinality type of an error. The type is the code of the error, for example `ENOSPC`, or its name. */
export function errorType(error: unknown): string {
  if (!(error instanceof Error)) return "_OTHER";
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? code : error.name;
}

/** This function gives the text of an error. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The description of one observed operation. */
export interface Observed {
  /** The name of the operation, for example `mirror` or `ssh.put`. */
  readonly operation: string;
  /** The attributes of the span and the failure record. */
  readonly attributes: Attributes;
  /** True for a call to a program or a service outside this process. */
  readonly outside?: boolean;
  /** False writes no log record for a failure, because the caller writes it. The default is true. */
  readonly record?: boolean;
}

/** This function starts the operation in an active span. It records the duration, and a log record for a failure. The error goes to the caller. */
export function observed<T>({ operation, attributes, outside, record }: Observed, run: (span: Span) => Promise<T>): Promise<T> {
  const started = performance.now();
  const kind = outside === true ? SpanKind.CLIENT : SpanKind.INTERNAL;
  return trace.getTracer(BACKUP_SCOPE).startActiveSpan(`backup ${operation}`, { kind, attributes: { ...attributes, [OPERATION_ATTRIBUTE]: operation } }, async (span) => {
    let point: Attributes = { [OPERATION_ATTRIBUTE]: operation };
    try {
      return await run(span);
    } catch (error) {
      const type = errorType(error);
      point = { ...point, "error.type": type };
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorText(error) });
      span.setAttribute("error.type", type);
      if (record !== false) log.error(`${operation} failed`, error, { ...attributes, [OPERATION_ATTRIBUTE]: operation, "error.type": type });
      throw error;
    } finally {
      instruments().duration.record((performance.now() - started) / 1000, point);
      span.end();
    }
  });
}
