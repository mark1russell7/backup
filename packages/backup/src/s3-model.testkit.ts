/**
 * A model of one bucket of the S3 API behind a fetch, for the tests. It needs no port and no process.
 * The model signs each request again with the same key, and it refuses a request with a wrong signature or a wrong payload hash.
 */

import { payloadHash, type SigV4Credentials, signSigV4 } from "polite-crawler/api";
import type { S3Answer, S3Fetch, S3Request } from "./s3.ts";

/** One request that the model got. */
export interface ModelRequest {
  readonly method: string;
  readonly url: string;
}

/** The model of a bucket. */
export interface S3Model {
  readonly fetch: S3Fetch;
  /** The objects of the bucket, by key. */
  readonly objects: Map<string, Uint8Array>;
  /** Each request, in order. */
  readonly requests: ModelRequest[];
  /** The next answers get this HTTP status, for a test of the errors. `undefined` stops it. */
  failWith: number | undefined;
}

const answer = (status: number, body: Uint8Array | string = ""): S3Answer => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    status,
    arrayBuffer: async () => bytes.slice().buffer,
    text: async () => new TextDecoder().decode(bytes),
  };
};

const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const timeOf = (amzDate: string): number => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (m === null) return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
};

/** This function makes the model of the bucket `bucket` at the endpoint, with one key of an account. */
export function s3Model(endpoint: string, bucket: string, region: string, credentials: SigV4Credentials): S3Model {
  const objects = new Map<string, Uint8Array>();
  const requests: ModelRequest[] = [];
  const root = new URL(endpoint);
  const model: S3Model = {
    objects,
    requests,
    failWith: undefined,
    async fetch(url: string, init: S3Request): Promise<S3Answer> {
      requests.push({ method: init.method, url });
      const headers = init.headers;
      const expected = await signSigV4({
        method: init.method,
        url,
        headers: {},
        payloadHash: headers["x-amz-content-sha256"] ?? "",
        credentials,
        region,
        service: "s3",
        time: timeOf(headers["x-amz-date"] ?? ""),
      });
      if (expected.headers["authorization"] !== headers["authorization"]) return answer(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
      if (headers["x-amz-content-sha256"] !== (await payloadHash(init.body ?? ""))) return answer(400, "<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
      if (model.failWith !== undefined) return answer(model.failWith, "<Error><Code>InternalError</Code></Error>");
      const at = new URL(url);
      if (at.origin !== root.origin) return answer(404, "<Error><Code>NoSuchHost</Code></Error>");
      const [, name, ...rest] = at.pathname.split("/");
      if (name !== bucket) return answer(404, "<Error><Code>NoSuchBucket</Code></Error>");
      const key = rest.map(decodeURIComponent).join("/");
      if (key === "" && init.method === "GET" && at.searchParams.get("list-type") === "2") {
        const prefix = at.searchParams.get("prefix") ?? "";
        const max = Number(at.searchParams.get("max-keys") ?? "1000");
        const from = Number(at.searchParams.get("continuation-token") ?? "0");
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const page = all.slice(from, from + max);
        const truncated = from + max < all.length;
        const contents = page.map((k) => `<Contents><Key>${xml(k)}</Key><Size>${objects.get(k)?.length ?? 0}</Size></Contents>`).join("");
        const next = truncated ? `<NextContinuationToken>${from + max}</NextContinuationToken>` : "";
        return answer(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>${contents}<IsTruncated>${truncated}</IsTruncated>${next}</ListBucketResult>`);
      }
      const stored = objects.get(key);
      switch (init.method) {
        case "GET":
          return stored === undefined ? answer(404, "<Error><Code>NoSuchKey</Code></Error>") : answer(200, stored);
        case "HEAD":
          return answer(stored === undefined ? 404 : 200);
        case "PUT":
          objects.set(key, new Uint8Array(init.body ?? new Uint8Array()));
          return answer(200);
        case "DELETE":
          objects.delete(key);
          return answer(204);
      }
    },
  };
  return model;
}
