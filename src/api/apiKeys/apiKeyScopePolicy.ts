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
	{ prefix: "/api/media-libraries", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/streamer-roots", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/network-shares", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/media-organization", read: "libraries:read", write: "libraries:write" },
	{ prefix: "/api/admin/media/search", read: "media:read", write: "media:write" },
	{ prefix: "/api/admin/media", read: "media:read", write: "media:write" },
	{ prefix: "/api/duplicate-suggestions", read: "media:read", write: "media:write" },
	{ prefix: "/api/media", read: "media:read", write: "media:write" },
	{ prefix: "/api/music", read: "media:read", write: "media:write" },
	{ prefix: "/api/recommendations", read: "media:read", write: "media:write" },

	// Users & Invites
	{ prefix: "/api/admin/users", read: "users:read", write: "users:write" },
	{ prefix: "/api/access", read: "users:read", write: "users:write" },
	{ prefix: "/api/admin/devices", read: "users:read", write: "users:write" },
	{ prefix: "/api/devices", read: "users:read", write: "users:write" },
	{ prefix: "/api/admin/invites", read: "invites:read", write: "invites:write" },
	{ prefix: "/api/invites", read: "invites:read", write: "invites:write" },

	// Live TV & Guide
	{ prefix: "/api/guide", read: "guide:read", write: "guide:write" },

	// Streams & Playback
	{ prefix: "/api/admin/streams", read: "streams:read", write: "streams:write" },
	{ prefix: "/api/playback", read: "streams:read", write: "streams:write" },

	// Requests & Issues
	{ prefix: "/api/requests", read: "requests:read", write: "requests:write" },
	{ prefix: "/api/issues", read: "issues:read", write: "issues:write" },
	{ prefix: "/api/issue-reports", read: "issues:read", write: "issues:write" },

	// Indexer, Themes & Providers
	{ prefix: "/api/admin/indexer", read: "indexer:read", write: "indexer:write" },
	{ prefix: "/api/indexer", read: "indexer:read", write: "indexer:write" },
	{ prefix: "/api/themes", read: "indexer:read", write: "indexer:write" },

	// System, Analytics, Logging, Settings, Backups, Plugins, Webhooks
	{ prefix: "/api/admin/overview", read: "overview:read", write: "overview:read" },
	{ prefix: "/api/version", read: "overview:read", write: "overview:read" },
	{ prefix: "/api/analytics", read: "analytics:read", write: "analytics:read" },
	{ prefix: "/api/admin/analytics", read: "analytics:read", write: "analytics:read" },
	{ prefix: "/api/logger", read: "logging:read", write: "logging:read" },
	{ prefix: "/api/admin/logs", read: "logging:read", write: "logging:read" },
	{ prefix: "/api/settings", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/admin/appearance", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/admin/mail", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/admin/notifications", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/admin/ai", read: "settings:read", write: "settings:write" },
	{ prefix: "/api/admin/backups", read: "backups:read", write: "backups:write" },
	{ prefix: "/api/admin/plugins", read: "plugins:read", write: "plugins:write" },
	{ prefix: "/api/plugins", read: "plugins:read", write: "plugins:write" },
	{ prefix: "/api/webhooks", read: "webhooks:write", write: "webhooks:write" },
	{ prefix: "/api/user/webhooks", read: "webhooks:write", write: "webhooks:write" },
];

/**
 * Resolves the required API key scope for an incoming HTTP request.
 * Returns `null` when the endpoint is forbidden for all API keys (session-only).
 */
export function requiredScopeForRequest(method: string, rawPath: string): string | null {
	const path = rawPath.split("?")[0] || "/";
	if (path === "/api/admin/api-keys" || path.startsWith("/api/admin/api-keys/")) {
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
