import type { DIContext } from "@tsed/di";
import { defaultLogResponse } from "@tsed/platform-log-request";

export const LOG_SUCCESSFUL_API_REQUESTS_SETTING = "log_successful_api_requests";

let logSuccessfulApiRequests = false;

export function setLogSuccessfulApiRequests(enabled: boolean): void {

	logSuccessfulApiRequests = enabled;

}

function isApiRequest(url: string): boolean {
	return url === "/api" || url.startsWith("/api/");
}

export function shouldLogRequestResponse(url: string, statusCode: number): boolean {
	return !isApiRequest(url.split("?")[0] ?? "") || logSuccessfulApiRequests || statusCode >= 400;
}

export function logRequestResponse(ctx: DIContext): void {

	const requestUrl = typeof ctx.request.url === "string" ? ctx.request.url.split("?")[0] : "";
	if (!shouldLogRequestResponse(requestUrl, ctx.response.statusCode)) return;
	defaultLogResponse(ctx as unknown as Parameters<typeof defaultLogResponse>[0]);

}

/** Logger management requests can contain long-lived credentials. */
export function isLoggerManagementPath(url: string): boolean {

	const path = url.split("?")[0];
	return path === "/api/v1/admin/logger" || path.startsWith("/api/v1/admin/logger/") || path === "/api/v1/logs/web" || path.startsWith("/api/v1/logs/web/") || path === "/api/v1/internal/ai/logger-configuration" || path === "/api/v1/internal/logger" || path.startsWith("/api/v1/internal/logger/");

}

function requestTraceId(header: unknown): string | undefined {

	if (typeof header !== "string") return undefined;
	const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(header);
	if (!match || match[1] === "0".repeat(32) || match[2] === "0".repeat(16)) return undefined;
	return match[1];

}

export function alterRequestLog(_level: string, value: Record<string, unknown>, ctx: DIContext) {

	const requestRoute = typeof ctx.request.route === "string" && ctx.request.route ? ctx.request.route.split("?")[0] : "[unmatched]";
	const traceId = requestTraceId(ctx.request.headers?.traceparent);
	return {
		method: ctx.request.method,
		url: requestRoute,
		event: value.event,
		status: value.status,
		state: value.state,
		...(typeof value.duration === "number" && Number.isFinite(value.duration) ? { duration: value.duration } : {}),
		...(traceId ? { trace_id: traceId } : {}),
	};

}
