import { FULL_ACCESS_SCOPE } from "./apiKeyScopes.js";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

interface RouteScopeRule {
	prefix: string;
	read: string;
	write: string;
}

/**
 * Ordered prefix rules mapping `/api/...` routes to required API key scopes.
 * More specific prefixes must appear before broader ones.
 */
const ROUTE_SCOPE_RULES: readonly RouteScopeRule[] = [
	// Libraries & Media
	{ prefix: "/api/v1/media-libraries", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/v1/streamer-roots", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/v1/network-shares", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/v1/media-organization", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/v1/admin/media/search", read: "media:read", write: "media:write" },
	{ prefix: "/api/v1/admin/media", read: "media:read", write: "media:write" },
	{ prefix: "/api/v1/duplicate-suggestions", read: "media:read", write: "media:write" },
	{ prefix: "/api/v1/media", read: "media:read", write: "media:write" },
	{ prefix: "/api/v1/music", read: "media:read", write: "media:write" },
	{ prefix: "/api/v1/recommendations", read: "media:read", write: "media:write" },

	// Users & Invites
	{ prefix: "/api/v1/admin/users", read: "users:read", write: "users:write" },
	{ prefix: "/api/v1/access", read: "users:read", write: "users:write" },
	{ prefix: "/api/v1/admin/devices", read: "users:read", write: "users:write" },
	{ prefix: "/api/v1/devices", read: "users:read", write: "users:write" },
	{ prefix: "/api/v1/admin/invites", read: "invites:read", write: "invites:write" },
	{ prefix: "/api/v1/invites", read: "invites:read", write: "invites:write" },

	// Live TV & Guide
	{ prefix: "/api/v1/guide", read: "guide:read", write: "guide:write" },

	// Streams & Playback
	{ prefix: "/api/v1/admin/streams", read: "streams:read", write: "streams:write" },
	{ prefix: "/api/v1/playback", read: "streams:read", write: "streams:write" },

	// Requests & Issues
	{ prefix: "/api/v1/requests", read: "requests:read", write: "requests:write" },
	{ prefix: "/api/v1/issues", read: "issues:read", write: "issues:write" },
	{ prefix: "/api/v1/issue-reports", read: "issues:read", write: "issues:write" },

	// Indexer, Themes & Providers
	{ prefix: "/api/v1/admin/indexer", read: "indexer:read", write: "indexer:write" },
	{ prefix: "/api/v1/indexer", read: "indexer:read", write: "indexer:write" },
	{ prefix: "/api/v1/themes", read: "indexer:read", write: "indexer:write" },

	// System, Analytics, Logging, Settings, Backups, Plugins, Webhooks
	{ prefix: "/api/v1/admin/overview", read: "overview:read", write: "overview:read" },
	{ prefix: "/api/v1/version", read: "overview:read", write: "overview:read" },
	{ prefix: "/api/v1/analytics", read: "analytics:read", write: "analytics:read" },
	{ prefix: "/api/v1/admin/analytics", read: "analytics:read", write: "analytics:read" },
	{ prefix: "/api/v1/logger", read: "logging:read", write: "logging:read" },
	{ prefix: "/api/v1/admin/logs", read: "logging:read", write: "logging:read" },
	{ prefix: "/api/v1/settings", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/v1/admin/appearance", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/v1/admin/mail", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/v1/admin/notifications", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/v1/admin/ai", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/v1/admin/backups", read: "backups:read", write: "backups:write" },
	{ prefix: "/api/v1/admin/plugins", read: "plugins:read", write: "plugins:write" },
	{ prefix: "/api/v1/plugins", read: "plugins:read", write: "plugins:write" },
	{ prefix: "/api/v1/webhooks", read: "webhooks:write", write: "webhooks:write" },
	{ prefix: "/api/v1/user/webhooks", read: "webhooks:write", write: "webhooks:write" },
];

/**
 * Resolves the required API key scope for an incoming HTTP request.
 * Returns `null` when the endpoint is forbidden for all API keys (session-only).
 */
export function requiredScopeForRequest(method: string, rawPath: string): string | null {
	const path = rawPath.split("?")[0] || "/";
	if (path === "/api/v1/admin/api-keys" || path.startsWith("/api/v1/admin/api-keys/")) {
		return null;
	}
	const isRead = READ_METHODS.has(method.toUpperCase());
	for (const rule of ROUTE_SCOPE_RULES) {
		if (path === rule.prefix || path.startsWith(`${rule.prefix}/`)) {
			return isRead ? rule.read : rule.write;
		}
	}
	return FULL_ACCESS_SCOPE;
}
