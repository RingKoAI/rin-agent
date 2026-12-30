/** Zero-dependency AWS Signature Version 4 request signer using node:crypto. */

import { createHash, createHmac } from "node:crypto";

export interface AwsSigV4SignOptions {
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly region: string;
  readonly service: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly date?: Date;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalUri(pathname: string): string {
  if (pathname.length === 0) return "/";
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function canonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  searchParams.forEach((value, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Compute AWS SigV4 signed headers for a Bedrock HTTP request.
 */
export function signAwsSigV4(options: AwsSigV4SignOptions): Record<string, string> {
  if (options.accessKeyId.length === 0 || options.secretAccessKey.length === 0) {
    throw new RangeError("AWS SigV4 accessKeyId and secretAccessKey must not be empty.");
  }
  if (options.region.trim().length === 0) {
    throw new RangeError("AWS SigV4 region must not be empty.");
  }

  const parsedUrl = new URL(options.url);
  const { amzDate, dateStamp } = formatAmzDate(options.date ?? new Date());
  const payloadHash = sha256Hex(options.body);

  const normalized: Record<string, string> = {};
  if (options.headers !== undefined) {
    for (const [key, value] of Object.entries(options.headers)) {
      normalized[key.toLowerCase()] = value.trim();
    }
  }
  normalized["host"] = parsedUrl.host;
  normalized["x-amz-date"] = amzDate;
  normalized["x-amz-content-sha256"] = payloadHash;
  if (options.sessionToken !== undefined && options.sessionToken.length > 0) {
    normalized["x-amz-security-token"] = options.sessionToken;
  }

  const headerKeys = Object.keys(normalized).sort();
  const canonicalHeaders = headerKeys.map((k) => `${k}:${normalized[k]}\n`).join("");
  const signedHeaders = headerKeys.join(";");

  const canonicalRequest = [
    options.method.toUpperCase(),
    canonicalUri(parsedUrl.pathname),
    canonicalQueryString(parsedUrl.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${options.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, options.region);
  const kService = hmacSha256(kRegion, options.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const result: Record<string, string> = {
    ...options.headers,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (options.sessionToken !== undefined && options.sessionToken.length > 0) {
    result["x-amz-security-token"] = options.sessionToken;
  }
  return result;
}
