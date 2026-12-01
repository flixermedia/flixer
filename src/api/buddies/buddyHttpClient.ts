import { Injectable } from "@tsed/di";
import { randomBytes } from "node:crypto";
import { type LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { gunzipSync, inflateSync } from "node:zlib";
import ipaddr from "ipaddr.js";
import { buildCanonicalRequestString, signActorAssertion, signEd25519 } from "./buddyCrypto.js";
import { BuddyIdentityService, normalizeEndpointUrl } from "./buddyIdentityService.js";
import { BUDDY_HEADER_ACTOR, BUDDY_HEADER_NONCE, BUDDY_HEADER_SERVER_ID, BUDDY_HEADER_SIGNATURE, BUDDY_HEADER_TIMESTAMP } from "./buddyTypes.js";

export interface BuddyHttpActorInput {
	userId: string;
	username: string;
	displayName?: string | null;
	avatarUrl?: string | null;
}

export interface BuddyHttpRequestOptions {
	signed?: boolean;
	timeoutMs?: number;
	actor?: BuddyHttpActorInput;
	headers?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export function isPublicUnicastAddress(value: string): boolean {
	try {
		return ipaddr.parse(value).range() === "unicast";
	} catch {
		return false;
	}
}

export function assertAllowedBuddyAddresses(addresses: readonly Pick<LookupAddress, "address">[], allowPrivateNetworks: boolean): void {
	if (addresses.length === 0) {
		throw new Error("Buddy server hostname did not resolve to any IP address.");
	}
	if (allowPrivateNetworks) {
		return;
	}
	for (const resolved of addresses) {
		if (!resolved || typeof resolved.address !== "string" || !isPublicUnicastAddress(resolved.address)) {
			throw new Error("Buddy server hostname resolves to a non-public network address.");
		}
	}
}

export interface BuddyHttpResponse<T> {
	status: number;
	data: T;
	retryAfterMs?: number;
}

export interface BuddyBinaryResponse {
	status: number;
	data: Buffer;
	contentType: string;
	retryAfterMs?: number;
}

export function parseRetryAfterMs(header: string | string[] | undefined): number | undefined {
	const raw = Array.isArray(header) ? header[0] : header;
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, 120_000);
	}
	const dateMs = Date.parse(raw);
	if (Number.isFinite(dateMs)) {
		return Math.min(Math.max(0, dateMs - Date.now()), 120_000);
	}
	return undefined;
}

export function decompressBuddyPayload(body: Buffer, contentEncoding: string | undefined): Buffer {
	const enc = (contentEncoding ?? "").toLowerCase().trim();
	if (enc === "gzip") return gunzipSync(body);
	if (enc === "deflate") return inflateSync(body);
	return body;
}

@Injectable()
export class BuddyHttpClient {

	constructor(private readonly identityService: BuddyIdentityService) {}

	async getJson<T>(baseEndpoint: string, pathWithQuery: string, options: BuddyHttpRequestOptions = {}): Promise<BuddyHttpResponse<T>> {
		return this.requestJson<T>("GET", baseEndpoint, pathWithQuery, undefined, options);
	}

	async postJson<T>(baseEndpoint: string, pathWithQuery: string, body: unknown, options: BuddyHttpRequestOptions = {}): Promise<BuddyHttpResponse<T>> {
		return this.requestJson<T>("POST", baseEndpoint, pathWithQuery, body, options);
	}

	async putJson<T>(baseEndpoint: string, pathWithQuery: string, body: unknown, options: BuddyHttpRequestOptions = {}): Promise<BuddyHttpResponse<T>> {
		return this.requestJson<T>("PUT", baseEndpoint, pathWithQuery, body, options);
	}

	async deleteJson<T>(baseEndpoint: string, pathWithQuery: string, body?: unknown, options: BuddyHttpRequestOptions = {}): Promise<BuddyHttpResponse<T>> {
		return this.requestJson<T>("DELETE", baseEndpoint, pathWithQuery, body, options);
	}

	async getBuffer(baseEndpoint: string, pathWithQuery: string, options: BuddyHttpRequestOptions = {}): Promise<BuddyBinaryResponse> {
		const raw = await this.requestRaw("GET", baseEndpoint, pathWithQuery, undefined, "image/*,*/*", options);
		return { status: raw.status, data: raw.body, contentType: raw.contentType, retryAfterMs: raw.retryAfterMs };
	}

	private async requestJson<T>(method: "GET" | "POST" | "PUT" | "DELETE", baseEndpoint: string, pathWithQuery: string, body: unknown, options: BuddyHttpRequestOptions): Promise<BuddyHttpResponse<T>> {
		const raw = await this.requestRaw(method, baseEndpoint, pathWithQuery, body, "application/json", options);
		const text = raw.body.toString("utf8");
		if (text.length === 0) {
			return { status: raw.status, data: undefined as T, retryAfterMs: raw.retryAfterMs };
		}
		try {
			return { status: raw.status, data: JSON.parse(text) as T, retryAfterMs: raw.retryAfterMs };
		} catch {
			throw new Error(`Buddy server returned invalid JSON (status ${raw.status}).`);
		}
	}

	private async requestRaw(method: "GET" | "POST" | "PUT" | "DELETE", baseEndpoint: string, pathWithQuery: string, body: unknown, accept: string, options: BuddyHttpRequestOptions): Promise<{ status: number; body: Buffer; contentType: string; retryAfterMs?: number }> {
		const policy = await this.identityService.getNetworkPolicy();
		const normalizedBase = normalizeEndpointUrl(baseEndpoint, policy.allowInsecureHttp);
		const targetUrl = new URL(`${normalizedBase}${pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`}`);

		const addresses = await dnsLookup(targetUrl.hostname, { all: true, verbatim: true });
		assertAllowedBuddyAddresses(addresses, policy.allowPrivateNetworks);
		const selected = addresses[0];
		if (!selected) {
			throw new Error("Buddy server hostname did not resolve to an address.");
		}

		const bodyString = body === undefined ? "" : JSON.stringify(body);
		const headers: Record<string, string> = {
			...(options.headers ?? {}),
			accept,
			"accept-encoding": "gzip, deflate",
		};
		if (body !== undefined) {
			headers["content-type"] = "application/json";
			headers["content-length"] = String(Buffer.byteLength(bodyString, "utf8"));
		}

		if (options.signed !== false) {
			const identity = await this.identityService.getLocalIdentity();
			const timestamp = String(Date.now());
			const nonce = randomBytes(16).toString("base64url");
			const canonical = buildCanonicalRequestString(method, `${targetUrl.pathname}${targetUrl.search}`, timestamp, nonce, bodyString);
			headers[BUDDY_HEADER_SERVER_ID] = identity.serverId;
			headers[BUDDY_HEADER_TIMESTAMP] = timestamp;
			headers[BUDDY_HEADER_NONCE] = nonce;
			headers[BUDDY_HEADER_SIGNATURE] = signEd25519(identity.privateKey, canonical);
			if (options.actor) {
				headers[BUDDY_HEADER_ACTOR] = signActorAssertion(
					{
						iss: identity.serverId,
						sub: options.actor.userId,
						username: options.actor.username,
						displayName: options.actor.displayName ?? null,
						avatarUrl: options.actor.avatarUrl ?? null,
					},
					identity.privateKey,
				);
			}
		}

		const pinnedLookup: InstanceType<typeof HttpsAgent>["options"]["lookup"] = (_hostname, opts, callback) => {
			if (opts.all) {
				callback(null, [selected]);
			} else {
				callback(null, selected.address, selected.family);
			}
		};

		const isHttps = targetUrl.protocol === "https:";
		const agent = isHttps ? new HttpsAgent({ keepAlive: false, lookup: pinnedLookup }) : new HttpAgent({ keepAlive: false, lookup: pinnedLookup });
		const requester = isHttps ? httpsRequest : httpRequest;
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

		try {
			return await new Promise<{ status: number; body: Buffer; contentType: string; retryAfterMs?: number }>((resolve, reject) => {
				const req = requester(
					targetUrl,
					{
						agent,
						method,
						headers,
						timeout: timeoutMs,
					},
					(res) => {
						const status = res.statusCode ?? 0;
						if (status >= 300 && status < 400) {
							res.resume();
							reject(new Error(`Buddy server responded with an unexpected redirect (${status}).`));
							return;
						}
						const contentType = String(res.headers["content-type"] ?? "application/octet-stream");
						const contentEncoding = typeof res.headers["content-encoding"] === "string" ? res.headers["content-encoding"] : undefined;
						const retryAfterMs = parseRetryAfterMs(res.headers["retry-after"]);
						const chunks: Buffer[] = [];
						let totalBytes = 0;
						res.on("data", (chunk: Buffer) => {
							totalBytes += chunk.length;
							if (totalBytes > MAX_RESPONSE_BYTES) {
								req.destroy(new Error("Buddy server response exceeded maximum allowed size."));
								return;
							}
							chunks.push(chunk);
						});
						res.on("end", () => {
							try {
								const body = decompressBuddyPayload(Buffer.concat(chunks), contentEncoding);
								resolve({ status, body, contentType, retryAfterMs });
							} catch (error) {
								reject(error);
							}
						});
						res.on("error", reject);
					},
				);
				req.on("timeout", () => {
					req.destroy(new Error("Buddy server request timed out."));
				});
				req.on("error", reject);
				if (bodyString.length > 0) {
					req.write(bodyString);
				}
				req.end();
			});
		} finally {
			agent.destroy();
		}
	}
}
