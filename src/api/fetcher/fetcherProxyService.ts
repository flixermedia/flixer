import { Injectable } from "@tsed/di";
import { BadGateway, ServiceUnavailable } from "@tsed/exceptions";
import { appConfig } from "../../config/store/appConfig.js";

@Injectable()
export class FetcherProxyService {
	private getBaseUrl(): string {
		const url = appConfig().get("fetcherUrl");
		if (!url) {
			throw new ServiceUnavailable("flixer-fetcher is not configured.");
		}
		return url.replace(/\/+$/, "");
	}

	private getHeaders(hasBody: boolean): Record<string, string> {
		const secret = appConfig().get("fetcherSecret") || appConfig().get("appSecret") || "";
		const headers: Record<string, string> = {};
		if (hasBody) {
			headers["Content-Type"] = "application/json";
		}
		if (secret) {
			headers["X-Flixer-Secret"] = secret;
		}
		return headers;
	}

	async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
		const target = `${this.getBaseUrl()}${path}`;
		const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
		let response: Response;
		try {
			response = await fetch(target, {
				method,
				headers: this.getHeaders(hasBody),
				body: hasBody ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(15_000),
			});
		} catch (err) {
			throw new ServiceUnavailable(`flixer-fetcher is unavailable: ${err instanceof Error ? err.message : String(err)}`);
		}

		const text = await response.text();
		let parsed: unknown = null;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		if (!response.ok) {
			const msg =
				typeof parsed === "object" && parsed && "message" in parsed
					? String((parsed as { message: unknown }).message)
					: `flixer-fetcher returned HTTP ${response.status}`;
			throw new BadGateway(msg);
		}
		return parsed as T;
	}
}
