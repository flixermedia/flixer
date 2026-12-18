import { describe, expect, it } from "vitest";
import { requiredScopeForRequest } from "./apiKeyScopePolicy.js";
import { FULL_ACCESS_SCOPE, hasApiKeyScope } from "./apiKeyScopes.js";

describe("apiKeyScopePolicy", () => {
	it("forbids all API keys from managing API keys", () => {
		expect(requiredScopeForRequest("GET", "/api/v1/admin/api-keys")).toBeNull();
		expect(requiredScopeForRequest("POST", "/api/v1/admin/api-keys")).toBeNull();
		expect(requiredScopeForRequest("DELETE", "/api/v1/admin/api-keys/123")).toBeNull();
	});

	it("maps read and write routes to resource scopes", () => {
		expect(requiredScopeForRequest("GET", "/api/v1/media/home?limit=10")).toBe("media:read");
		expect(requiredScopeForRequest("POST", "/api/v1/media-libraries/scan")).toBe("libraries:write");
		expect(requiredScopeForRequest("GET", "/api/v1/admin/users")).toBe("users:read");
		expect(requiredScopeForRequest("PATCH", "/api/v1/admin/users/abc")).toBe("users:write");
		expect(requiredScopeForRequest("GET", "/api/v1/admin/streams/sessions")).toBe("streams:read");
		expect(requiredScopeForRequest("DELETE", "/api/v1/admin/streams/sessions/1")).toBe("streams:write");
	});

	it("fails closed to wildcard for unmapped routes", () => {
		expect(requiredScopeForRequest("GET", "/api/v1/some-new-admin-route")).toBe(FULL_ACCESS_SCOPE);
	});

	it("evaluates granted scopes including wildcard and write-implies-read", () => {
		expect(hasApiKeyScope(["*"], "users:write")).toBe(true);
		expect(hasApiKeyScope(["media:read"], "media:read")).toBe(true);
		expect(hasApiKeyScope(["media:read"], "media:write")).toBe(false);
		expect(hasApiKeyScope(["media:write"], "media:read")).toBe(true);
		expect(hasApiKeyScope([], "media:read")).toBe(false);
	});
});
