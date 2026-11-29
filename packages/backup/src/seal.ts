/**
 * The sealed codec: each blob and each ref is encrypted with AES-256-GCM before it goes to the byte store.
 * The key is an input of 32 bytes. HKDF-SHA256 gives two keys from it: one for AES-256-GCM and one for HMAC-SHA256.
 * The name of a blob on the store is the HMAC of its id, so the store does not show the SHA-256 of the files.
 * The key of the bytes on the store is the associated data of AES-GCM, so sealed bytes do not open under another key.
 *
 * The form of sealed bytes: the 4 bytes `BKS1`, a random nonce of 12 bytes, then the ciphertext with its tag of 16 bytes.
 * The module uses only Web Crypto, so it operates in Node.js and in a browser.
 */

import type { BlobCodec } from "./blobs.ts";
import { BackupError } from "./errors.ts";

/** The first 4 bytes of sealed bytes: `BKS1`. */
export const SEAL_MAGIC: Uint8Array = new Uint8Array([0x42, 0x4b, 0x53, 0x31]);
/** The count of bytes of the nonce of AES-GCM. */
export const SEAL_NONCE_BYTES = 12;
/** The count of bytes of the tag of AES-GCM. */
export const SEAL_TAG_BYTES = 16;
/** The count of bytes of a key for the sealed codec. */
export const SEAL_SECRET_BYTES = 32;

const SALT = "@mark1russell7/backup seal 1";
const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);
type Subtle = typeof globalThis.crypto.subtle;
type DeriveAlgorithm = Parameters<Subtle["deriveKey"]>[2];
type Usages = Parameters<Subtle["deriveKey"]>[4];
const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** This function makes the sealed codec from a key of 32 bytes. It causes a `BackupError` with the code `bad-secret` for a key of another length. */
export async function sealCodec(secret: Uint8Array): Promise<BlobCodec> {
  if (!(secret instanceof Uint8Array) || secret.length !== SEAL_SECRET_BYTES) {
    throw new BackupError("bad-secret", `a key for the sealed codec has ${SEAL_SECRET_BYTES} bytes`);
  }
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey("raw", own(secret), "HKDF", false, ["deriveKey"]);
  const derive = (info: string, algorithm: DeriveAlgorithm, usages: Usages): ReturnType<Subtle["deriveKey"]> =>
    subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: utf8(SALT), info: utf8(info) }, base, algorithm, false, usages);
  const aes = await derive("blob", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);
  const mac = await derive("name", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]);
  return {
    kind: "sealed",
    name: async (id) => hex(await subtle.sign("HMAC", mac, utf8(`blob:${id}`))),
    async encode(bytes, key) {
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(SEAL_NONCE_BYTES));
      const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(key) }, aes, own(bytes)));
      const out = new Uint8Array(SEAL_MAGIC.length + SEAL_NONCE_BYTES + sealed.length);
      out.set(SEAL_MAGIC, 0);
      out.set(nonce, SEAL_MAGIC.length);
      out.set(sealed, SEAL_MAGIC.length + SEAL_NONCE_BYTES);
      return out;
    },
    async decode(bytes, key) {
      const head = SEAL_MAGIC.length + SEAL_NONCE_BYTES;
      if (bytes.length < head + SEAL_TAG_BYTES || !SEAL_MAGIC.every((byte, i) => bytes[i] === byte)) {
        throw new BackupError("bad-seal", `the bytes of ${key} are not sealed bytes of the form BKS1`);
      }
      try {
        const plain = await subtle.decrypt({ name: "AES-GCM", iv: own(bytes.subarray(SEAL_MAGIC.length, head)), additionalData: utf8(key) }, aes, own(bytes.subarray(head)));
        return new Uint8Array(plain);
      } catch {
        throw new BackupError("bad-seal", `the bytes of ${key} do not open: a wrong key, a changed byte or bytes of another key`);
      }
    },
  };
}
