export interface ApiKeyScopeDefinition {
	id: string;
	group: string;
	label: string;
	description: string;
}

export interface ApiKeyScopePreset {
	id: string;
	label: string;
	description: string;
	scopes: string[];
}

export const FULL_ACCESS_SCOPE = "*";

export const API_KEY_SCOPES: readonly ApiKeyScopeDefinition[] = [
	{ id: "*", group: "full", label: "Full Access", description: "Unrestricted access to all API endpoints (except API key management)." },
	{ id: "libraries:read", group: "libraries", label: "Read Libraries", description: "List media libraries, roots, and scan status." },
	{ id: "libraries:write", group: "libraries", label: "Manage Libraries", description: "Create, edit, scan, and delete media libraries and organization rules." },
	{ id: "media:read", group: "media", label: "Read Media", description: "Browse, search, and inspect movies, series, music, and trailers." },
	{ id: "media:write", group: "media", label: "Manage Media", description: "Edit metadata, artwork, chapters, duplicates, and media files." },
	{ id: "users:read", group: "users", label: "Read Users", description: "View user accounts, devices, and access policies." },
	{ id: "users:write", group: "users", label: "Manage Users", description: "Create, update, disable, or delete users and revoke sessions." },
	{ id: "invites:read", group: "invites", label: "Read Invites", description: "List invitations, invite usages, and linked invite servers." },
	{ id: "invites:write", group: "invites", label: "Manage Invites", description: "Create, edit, disable, and delete invitations and invite servers." },
	{ id: "guide:read", group: "guide", label: "Read Live TV Guide", description: "View EPG/IPTV sources, channels, and guide listings." },
	{ id: "guide:write", group: "guide", label: "Manage Live TV Guide", description: "Configure EPG/IPTV sources, channel mappings, and refresh guide data." },
	{ id: "streams:read", group: "streams", label: "Read Streams & Transcoding", description: "View active playback sessions, transcoding capabilities, and playback info." },
	{ id: "streams:write", group: "streams", label: "Manage Streams & Transcoding", description: "Cancel active streams, run transcoding tests, and update transcoding settings." },
	{ id: "requests:read", group: "requests", label: "Read Requests", description: "View media requests and request service status." },
	{ id: "requests:write", group: "requests", label: "Manage Requests", description: "Approve, decline, submit, and configure media requests." },
	{ id: "issues:read", group: "issues", label: "Read Issues", description: "View reported playback and media issues." },
	{ id: "issues:write", group: "issues", label: "Manage Issues", description: "Update, resolve, and configure issue reports." },
	{ id: "indexer:read", group: "indexer", label: "Read Indexer & Providers", description: "View indexer queues, tasks, themes, and provider status." },
	{ id: "indexer:write", group: "indexer", label: "Manage Indexer & Providers", description: "Trigger tasks, sync themes, and manage indexer queues." },
	{ id: "overview:read", group: "system", label: "Read Server Overview", description: "View server health, overview metrics, and version info." },
	{ id: "analytics:read", group: "system", label: "Read Analytics", description: "View playback, user, and server analytics." },
	{ id: "logging:read", group: "system", label: "Read Logs", description: "Query and export server logs." },
	{ id: "settings:read", group: "system", label: "Read Settings", description: "Read server configuration and settings." },
	{ id: "settings:write", group: "system", label: "Manage Settings", description: "Update server configuration, appearance, mail, and notifications." },
	{ id: "backups:read", group: "system", label: "Read Backups", description: "List and inspect server backups." },
	{ id: "backups:write", group: "system", label: "Manage Backups", description: "Create, restore, and delete server backups." },
	{ id: "plugins:read", group: "system", label: "Read Plugins", description: "List installed plugins and plugin settings." },
	{ id: "plugins:write", group: "system", label: "Manage Plugins", description: "Install, enable, disable, and configure plugins." },
	{ id: "webhooks:write", group: "system", label: "Manage Webhooks", description: "Configure and rotate user webhooks." },
] as const;

export const API_KEY_SCOPE_SET = new Set<string>(API_KEY_SCOPES.map((scope) => scope.id));

export const API_KEY_PRESETS: readonly ApiKeyScopePreset[] = [
	{
		id: "full",
		label: "Full Access",
		description: "Unrestricted access to all endpoints except API key management.",
		scopes: ["*"],
	},
	{
		id: "monitoring",
		label: "Read-Only Monitoring",
		description: "Inspect server overview, analytics, logs, libraries, and active streams.",
		scopes: ["overview:read", "analytics:read", "logging:read", "libraries:read", "streams:read"],
	},
	{
		id: "automation",
		label: "Library & Media Automation",
		description: "Manage libraries, scan media, sync themes, and organize files.",
		scopes: ["libraries:read", "libraries:write", "media:read", "media:write", "indexer:read", "indexer:write"],
	},
	{
		id: "provisioning",
		label: "User & Invite Provisioning",
		description: "Read and manage users and invitations.",
		scopes: ["users:read", "users:write", "invites:read", "invites:write"],
	},
];

export function normalizeApiKeyScopes(scopes: readonly string[]): string[] {
	const unique = new Set<string>();
	for (const raw of scopes) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (!trimmed) continue;
		if (trimmed === FULL_ACCESS_SCOPE) return [FULL_ACCESS_SCOPE];
		unique.add(trimmed);
	}
	return [...unique];
}

export function hasApiKeyScope(granted: readonly string[] | undefined | null, required: string): boolean {
	if (!granted || granted.length === 0) return false;
	if (granted.includes(FULL_ACCESS_SCOPE)) return true;
	if (granted.includes(required)) return true;
	// Write scope on a resource implies read scope on that same resource.
	if (required.endsWith(":read")) {
		const resource = required.slice(0, -":read".length);
		if (granted.includes(`${resource}:write`)) return true;
	}
	return false;
}
