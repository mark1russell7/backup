/**
 * The propagation gate of the procedures: a context id goes from a client, over a message port, into the handler of a host
 * and into the signals of the mirror. The context is the one of otel-ts, as in a service.
 */
import { MessageChannel } from "node:worker_threads";
import { BACKUP_METRICS, BACKUP_SCOPE, memoryBytes } from "@mark1russell7/backup";
import { contextValue, defineContextKeys, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import { type NodeContext, startNodeContext } from "@mark1russell7/otel-ts/node/context";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, localTransport, propagationGate, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { SpanKind } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { createDenyListAttributesProcessor, MeterProvider } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { Client, createRegistry, type Interceptor, pathToMethod, PortTransport, ProcedureServer, tracingInterceptor } from "@procedures/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backupModule } from "./index.ts";

const KEY = "request.id";
const CASES = [
  { name: "stores", input: {} },
  { name: "mirror", input: { from: "a", to: "b" } },
  { name: "compare", input: { from: "a", to: "b" } },
];
const capture = captureTelemetry({ sdk: "external" });
const channel = new MessageChannel();
let telemetry: NodeContext | undefined;
let host: PortTransport | undefined;
let client: Client;

/** The handler of the gate for the call in progress. It runs in the host, at the place where the procedure runs. */
let handler: (() => Promise<void>) | undefined;
const gateInterceptor: Interceptor = async (_invocation, next) => {
  await handler?.();
  return next();
};

beforeAll(async () => {
  defineContextKeys({ [KEY]: { cardinality: "high", propagate: "internal" } });
  telemetry = startNodeContext({
    env: {},
    spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
    // The view is the one of a service: it removes a key of high cardinality from each metric.
    meterProvider: (resource) =>
      new MeterProvider({ resource, readers: [capture.metricReader], views: [{ instrumentName: "*", attributesProcessors: [createDenyListAttributesProcessor([KEY])] }] }),
    loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
  });
  const from = memoryBytes("a");
  await from.put("blobs/aa/1", Uint8Array.of(1));
  const to = memoryBytes("b");
  const module = backupModule({ stores: { a: { kind: "memory", open: () => from }, b: { kind: "memory", open: () => to } } });
  const server = new ProcedureServer({ registry: createRegistry(module), interceptors: [tracingInterceptor({ onSpan: () => {} }), gateInterceptor] });
  server.registerFromRegistry();
  await server.start();
  host = new PortTransport(channel.port1, { serve: server });
  client = new Client(new PortTransport(channel.port2));
});

afterAll(async () => {
  await host?.close();
  channel.port1.close();
  channel.port2.close();
  await telemetry?.shutdown();
});

describe("the propagation of the context", () => {
  it("passes the gate on the local transport and on a call of each procedure over a port", async () => {
    const transports = CASES.map(({ name, input }): PropagationTransport => ({
      name: `port: backup.${name}`,
      call: async (run) => {
        handler = run;
        try {
          await client.call(pathToMethod(["backup", name]), input);
        } finally {
          handler = undefined;
        }
      },
    }));
    const report = await propagationGate({
      key: KEY,
      transports: [localTransport(withInternalCall), ...transports],
      capture,
      withValue: (key, value, fn) => withContext({ [key]: value }, fn),
      readValue: (key) => contextValue(key),
    });
    expect(report.ok, formatPropagationReport(report)).toBe(true);
    expect(report.lines).toHaveLength(CASES.length + 1);
  });

  it.each(["mirror", "compare"])("takes the id and the trace of the client into the signals of the call: backup.%s", async (name) => {
    await capture.reset();
    await withContext({ [KEY]: "request-7" }, () => client.call(pathToMethod(["backup", name]), { from: "a", to: "b" }));
    const spans = await capture.spans();
    const caller = spans.find((span) => span.kind === SpanKind.CLIENT);
    const served = spans.find((span) => span.kind === SpanKind.SERVER);
    const work = spans.find((span) => span.name === `backup ${name}`);
    expect(work?.parentSpanContext?.spanId).toBe(served?.spanContext().spanId);
    expect(served?.parentSpanContext?.spanId).toBe(caller?.spanContext().spanId);
    expect(work?.attributes[KEY]).toBe("request-7");
    const record = (await capture.logRecords()).find((each) => each.instrumentationScope.name === BACKUP_SCOPE);
    expect(record?.spanContext?.traceId).toBe(caller?.spanContext().traceId);
    expect(record?.attributes[KEY]).toBe("request-7");
    // The id has a high cardinality, so no point of a metric has it.
    const points = (await capture.metricPoints()).filter((point) => point.name === BACKUP_METRICS.duration);
    expect(points.length).toBeGreaterThan(0);
    for (const point of points) expect(point.attributes).not.toHaveProperty(KEY);
  });
});
