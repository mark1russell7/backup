/**
 * The byte store of a bucket of the S3 API, for example Backblaze B2, Amazon S3 or MinIO.
 * Each request has a signature of AWS Signature Version 4 from `polite-crawler/api`. The fetch and the clock are inputs.
 * The store uses path-style addresses: `<endpoint>/<bucket>/<prefix><key>`.
 *
 * A put of the S3 API is atomic, so a reader sees all the bytes or the old bytes.
 * A delete reads the key first, because the S3 API gives the same answer for a key with no bytes.
 */

import { payloadHash, type SigV4Credentials, signSigV4 } from "polite-crawler/api";
import { assertStoreKey, type ByteStore, isStoreKey } from "./bytes.ts";
import { BackupError } from "./errors.ts";

/** The answer of a fetch, as the store reads it. The `Response` of `fetch` has this form. */
export interface S3Answer {
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

/** The request of the store to the fetch. The global `fetch` accepts it. */
export interface S3Request {
  readonly method: "GET" | "PUT" | "HEAD" | "DELETE";
  readonly headers: Record<string, string>;
  readonly body?: Uint8Array<ArrayBuffer>;
}

/** A fetch function. The global `fetch` has this form. */
export type S3Fetch = (url: string, init: S3Request) => Promise<S3Answer>;

/** The options of the S3 byte store. */
export interface S3Options {
  /** The address of the S3 API, for example `https://s3.us-west-004.backblazeb2.com`. */
  readonly endpoint: string;
  /** The name of the bucket. */
  readonly bucket: string;
  /** The region of the bucket, for example `us-west-004`. */
  readonly region: string;
  /** The key of the account: an input, for example from a file of the user. */
  readonly credentials: SigV4Credentials;
  /** The folder of the store in the bucket, for example `fleet/files`. The default is the root of the bucket. */
  readonly prefix?: string;
  /** The fetch. The default is the global `fetch`. */
  readonly fetch?: S3Fetch;
  /** The clock, in milliseconds since 1970. The default is `Date.now`. */
  readonly now?: () => number;
  /** The count of keys of one list request, from 1 to 1000. The default is 1000. */
  readonly pageSize?: number;
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** This function removes the slashes at the end of a text, in linear time (a regular expression `/\/+$/` is slow on many slashes). */
const trimSlashes = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
};

const xmlText = (text: string): string =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name] ?? "");

const tagOf = (xml: string, tag: string): string | undefined => {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match?.[1] === undefined ? undefined : xmlText(match[1]);
};

/** This function gives the keys and the next token of the XML answer of a ListObjectsV2 request of the S3 API. */
export function parseListAnswer(xml: string): { readonly keys: string[]; readonly next: string | undefined } {
  // A scan with indexOf, not a lazy regular expression: the time stays linear for an answer with many open tags (CodeQL js/polynomial-redos).
  const keys: string[] = [];
  const open = "<Contents>", close = "</Contents>";
  for (let at = xml.indexOf(open); at >= 0; ) {
    const end = xml.indexOf(close, at + open.length);
    if (end < 0) break;
    const key = tagOf(xml.slice(at + open.length, end), "Key");
    if (key !== undefined) keys.push(key);
    at = xml.indexOf(open, end + close.length);
  }
  const truncated = tagOf(xml, "IsTruncated") === "true";
  return { keys, next: truncated ? tagOf(xml, "NextContinuationToken") : undefined };
}

/** This function makes the byte store of a bucket of the S3 API. It causes a `BackupError` with the code `bad-key` for a bad bucket, prefix or endpoint. */
export function s3Bytes(options: S3Options): ByteStore {
  const { bucket, region, credentials } = options;
  if (!BUCKET.test(bucket)) throw new BackupError("bad-key", `${JSON.stringify(bucket)} is not a name of a bucket`);
  const prefix = options.prefix === undefined || options.prefix === "" ? "" : `${trimSlashes(options.prefix)}/`;
  if (prefix !== "" && !isStoreKey(prefix.slice(0, -1))) throw new BackupError("bad-key", `${JSON.stringify(options.prefix)} is not a folder of a byte store`);
  let base: URL;
  try {
    base = new URL(options.endpoint);
  } catch {
    throw new BackupError("bad-key", `${JSON.stringify(options.endpoint)} is not an address`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new BackupError("bad-key", `the endpoint ${options.endpoint} is not HTTP or HTTPS`);
  const root = `${base.origin}${trimSlashes(base.pathname)}/${bucket}`;
  const fetch: S3Fetch = options.fetch ?? (globalThis.fetch as S3Fetch);
  const now = options.now ?? Date.now;
  const pageSize = options.pageSize ?? 1000;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new BackupError("bad-key", `the page size ${pageSize} is not from 1 to 1000`);

  const send = async (method: S3Request["method"], url: string, body?: Uint8Array): Promise<S3Answer> => {
    const signed = await signSigV4({
      method,
      url,
      headers: {},
      payloadHash: await payloadHash(body ?? ""),
      credentials,
      region,
      service: "s3",
      time: now(),
    });
    const init: S3Request = body === undefined ? { method, headers: signed.headers } : { method, headers: signed.headers, body: new Uint8Array(body) };
    return fetch(signed.url, init);
  };
  const fail = async (method: string, what: string, answer: S3Answer): Promise<never> => {
    const text = await answer.text().catch(() => "");
    const code = tagOf(text, "Code");
    throw new BackupError("store", `${method} ${what} on s3:${bucket}: HTTP ${answer.status}${code === undefined ? "" : ` ${code}`}`);
  };
  const urlOf = (key: string): string => {
    assertStoreKey(key);
    return `${root}/${prefix}${key}`;
  };

  return {
    label: `s3:${base.host}/${bucket}${prefix === "" ? "" : `/${prefix.slice(0, -1)}`}`,
    async get(key) {
      const answer = await send("GET", urlOf(key));
      if (answer.status === 404) return undefined;
      if (answer.status !== 200) return fail("GET", key, answer);
      return new Uint8Array(await answer.arrayBuffer());
    },
    async put(key, bytes) {
      const answer = await send("PUT", urlOf(key), bytes);
      if (answer.status !== 200) await fail("PUT", key, answer);
    },
    async has(key) {
      const answer = await send("HEAD", urlOf(key));
      if (answer.status === 404) return false;
      if (answer.status !== 200) return fail("HEAD", key, answer);
      return true;
    },
    async delete(key) {
      if (!(await this.has(key))) return false;
      const answer = await send("DELETE", urlOf(key));
      if (answer.status !== 204 && answer.status !== 200) await fail("DELETE", key, answer);
      return true;
    },
    async *keys(start) {
      let token: string | undefined;
      const found: string[] = [];
      do {
        const query = new URLSearchParams({ "list-type": "2", "max-keys": String(pageSize), prefix: `${prefix}${start}` });
        if (token !== undefined) query.set("continuation-token", token);
        const answer = await send("GET", `${root}?${query.toString().replace(/\+/g, "%20")}`);
        if (answer.status !== 200) await fail("LIST", start === "" ? "/" : start, answer);
        const page = parseListAnswer(await answer.text());
        for (const key of page.keys) {
          const own = key.slice(prefix.length);
          if (key.startsWith(prefix) && own.startsWith(start) && isStoreKey(own)) found.push(own);
        }
        token = page.next;
      } while (token !== undefined);
      yield* found.sort();
    },
  };
}
