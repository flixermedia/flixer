import { Controller } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { HeaderParams, PathParams, QueryParams, RawBodyParams } from "@tsed/platform-params";
import { Get, Post } from "@tsed/schema";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { INDEXER_SIGNATURE_HEADER, INDEXER_TIMESTAMP_HEADER, verifyIndexerRequest } from "./indexerAuth.js";
import { IndexerSettingsService } from "./indexerSettingsService.js";
import { IndexerIntroSegmentsService, parseIntroSegmentUpdate } from "./indexerIntroSegmentsService.js";
import { MediaItemsService, parseItemPayload, type IndexerPathRemoval } from "./mediaItemsService.js";
import { indexerScanSeenLimiter, indexerWriteLimiter } from "./workLimiter.js";
import { MediaSearchService } from "../media/mediaSearchService.js";
import { MEDIA_ITEM_TYPES, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { PluginIndexerHostService } from "../plugins/pluginIndexerHostService.js";
import { PermissionAlertService } from "../notifications/permissionAlertService.js";

const PREFIX = "/api/v1/indexer";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The API flixer-indexer calls: which libraries to scan, how to behave, and where to save what it finds.
 * Requests are signed with the shared APP_SECRET (see indexerAuth.ts), not with a user token.
 */
@Controller("/indexer")
export class IndexerApiController {

	private readonly writes = indexerWriteLimiter();
	private readonly scanSeenWrites = indexerScanSeenLimiter();

	constructor(
		private readonly libraries: MediaLibrariesService,
		private readonly settings: IndexerSettingsService,
		private readonly items: MediaItemsService,
		private readonly introSegments: IndexerIntroSegmentsService,
		private readonly mediaSearch: MediaSearchService,
		private readonly pluginHost: PluginIndexerHostService,
		private readonly permissionAlerts: PermissionAlertService,
	) {}

	@Get("/libraries")
	async listLibraries(@HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		verifyIndexerRequest({
			method: "GET",
			path: `${PREFIX}/libraries`,
			body: new Uint8Array(),
			timestamp,
			signature,
		});
		return { libraries: await this.libraries.forIndexer() };
	}

	@Get("/settings")
	async getSettings(@HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		verifyIndexerRequest({
			method: "GET",
			path: `${PREFIX}/settings`,
			body: new Uint8Array(),
			timestamp,
			signature,
		});
		return this.settings.forIndexer();
	}

	@Post("/plugins/:pluginId/host-calls")
	async pluginHostCalls(@PathParams("pluginId") pluginId: string, @RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/plugins/${pluginId}/host-calls`, body, timestamp, signature });
		if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(pluginId) || body.length > 1024 * 1024) throw new BadRequest("Invalid plugin host request.");
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new BadRequest("Invalid plugin host request.");
		return { results: await this.pluginHost.execute(pluginId, (parsed as { calls?: unknown }).calls) };
	}

	@Post("/media/manual-match")
	async manualMatch(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/media/manual-match`, body, timestamp, signature });
		let value: unknown;
		try {
			value = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequest("Invalid match request.");
		const request = value as Record<string, unknown>;
		if (typeof request.libraryId !== "string" || !UUID_PATTERN.test(request.libraryId) || typeof request.type !== "string" || !(MEDIA_ITEM_TYPES as readonly string[]).includes(request.type) || typeof request.path !== "string" || !request.path || request.path.length > 4096) {
			throw new BadRequest("Invalid match request.");
		}
		return { providerIds: await this.items.manualMatch(request.libraryId.toLowerCase(), request.type as MediaItemType, request.path) };
	}

	/** Creates or updates an item. The body is read raw because the signature covers its exact bytes. */
	@Post("/media/items")
	async upsertItem(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/media/items`, body, timestamp, signature });

		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		return this.writes.run(() => this.items.upsert(parseItemPayload(parsed)));
	}

	/** Stores lyrics separately from media metadata so they can be rebuilt into the search index. */
	@Post("/media/items/:id/lyrics")
	async upsertItemLyrics(@PathParams("id") id: string, @RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({
			method: "POST",
			path: `${PREFIX}/media/items/${id}/lyrics`,
			body,
			timestamp,
			signature,
		});
		if (!UUID_PATTERN.test(id)) throw new BadRequest("id must be a media item id.");
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (typeof parsed !== "object" || parsed === null || typeof (parsed as { lyrics?: unknown }).lyrics !== "string") {
			throw new BadRequest("lyrics must be text.");
		}
		await this.writes.run(() => this.mediaSearch.storeTrackLyrics(id.toLowerCase(), (parsed as { lyrics: string }).lyrics));
		return { ok: true };
	}

	@Get("/media/intro-sync")
	async introSyncCandidates(@QueryParams("type", String) type?: string, @QueryParams("libraryId", String) libraryId?: string, @QueryParams("afterId", String) afterId?: string, @QueryParams("limit", Number) limit?: number, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		verifyIndexerRequest({
			method: "GET",
			path: `${PREFIX}/media/intro-sync`,
			body: new Uint8Array(),
			timestamp,
			signature,
		});
		if (type !== "movie" && type !== "episode") {
			throw new BadRequest('type must be "movie" or "episode".');
		}
		if (libraryId !== undefined && !UUID_PATTERN.test(libraryId)) {
			throw new BadRequest("libraryId must be a library id.");
		}
		const pageSize = limit ?? 100;
		if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
			throw new BadRequest("limit must be a whole number between 1 and 500.");
		}
		return this.introSegments.candidates(type, afterId, pageSize, libraryId?.toLowerCase());
	}

	@Get("/media/intro-segments")
	async existingIntroSegments(@QueryParams("itemId", String) itemId?: string, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		verifyIndexerRequest({
			method: "GET",
			path: `${PREFIX}/media/intro-segments`,
			body: new Uint8Array(),
			timestamp,
			signature,
		});
		if (!itemId || !UUID_PATTERN.test(itemId)) {
			throw new BadRequest("itemId must be a media item id.");
		}
		return { segments: await this.introSegments.existing(itemId.toLowerCase()) };
	}

	@Post("/media/scan-state")
	async scanState(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/media/scan-state`, body, timestamp, signature });
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new BadRequest("Invalid scan state request.");
		const request = parsed as Record<string, unknown>;
		if (typeof request.libraryId !== "string" || !UUID_PATTERN.test(request.libraryId) || (request.afterId !== undefined && (typeof request.afterId !== "string" || !UUID_PATTERN.test(request.afterId))) || !Number.isInteger(request.limit) || (request.limit as number) < 1 || (request.limit as number) > 500) {
			throw new BadRequest("Invalid scan state request.");
		}
		return { items: await this.items.scanState(request.libraryId.toLowerCase(), request.afterId as string | undefined, request.limit as number) };
	}

	@Post("/media/scan-seen")
	async markScanItemsSeen(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/media/scan-seen`, body, timestamp, signature });
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new BadRequest("Invalid scan seen request.");
		const request = parsed as Record<string, unknown>;
		if (typeof request.libraryId !== "string" || !UUID_PATTERN.test(request.libraryId) || !Array.isArray(request.itemIds) || request.itemIds.length > 500 || !request.itemIds.every((id) => typeof id === "string" && UUID_PATTERN.test(id))) {
			throw new BadRequest("Invalid scan seen request.");
		}
		await this.scanSeenWrites.run(() =>
			this.items.markScanItemsSeen(
				(request.libraryId as string).toLowerCase(),
				(request.itemIds as string[]).map((id) => id.toLowerCase()),
			),
		);
		return { ok: true };
	}

	/** Replaces TheIntroDB-owned timings for an indexed media item. */
	@Post("/media/intro-segments")
	async updateIntroSegments(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/media/intro-segments`, body, timestamp, signature });
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		await this.introSegments.replace(parseIntroSegmentUpdate(parsed));
		return { ok: true };
	}

	/** Called when a scan finishes cleanly: removes the library's items that scan did not find. */
	@Post("/libraries/:id/prune")
	async pruneLibrary(@PathParams("id") id: string, @RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/libraries/${id}/prune`, body, timestamp, signature });

		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		const startedAt = typeof (parsed as { scanStartedAt?: unknown } | null)?.scanStartedAt === "string" ? new Date((parsed as { scanStartedAt: string }).scanStartedAt) : null;
		if (!UUID_PATTERN.test(id) || !startedAt || Number.isNaN(startedAt.getTime())) {
			throw new BadRequest("A library id and scanStartedAt are required.");
		}
		return this.items.prune(id.toLowerCase(), startedAt);
	}

	/** Removes items at paths which the watcher reports as removed or renamed. */
	@Post("/libraries/:id/remove-paths")
	async removeItemsAtPaths(@PathParams("id") id: string, @RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({
			method: "POST",
			path: `${PREFIX}/libraries/${id}/remove-paths`,
			body,
			timestamp,
			signature,
		});
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!UUID_PATTERN.test(id) || typeof parsed !== "object" || parsed === null) {
			throw new BadRequest("A library id and removal targets are required.");
		}
		const rawTargets = (parsed as { targets?: unknown }).targets;
		if (!Array.isArray(rawTargets) || rawTargets.length === 0 || rawTargets.length > 500) {
			throw new BadRequest("targets must contain between 1 and 500 paths.");
		}
		const library = (await this.libraries.forIndexer()).find((item) => item.id === id.toLowerCase());
		if (!library) {
			throw new NotFound("Media library not found.");
		}
		const targets: IndexerPathRemoval[] = [];
		const seen = new Set<string>();
		for (const value of rawTargets) {
			if (typeof value !== "object" || value === null || typeof (value as { path?: unknown }).path !== "string" || typeof (value as { recursive?: unknown }).recursive !== "boolean") {
				throw new BadRequest("Each target must have an absolute path and recursive flag.");
			}
			const rawPath = (value as { path: string }).path;
			if (!isAbsolute(rawPath) || rawPath.includes("\0")) {
				throw new BadRequest("Each target path must be absolute.");
			}
			const path = resolve(rawPath);
			const insideLibrary = library.folders.some((folder) => {
				const root = resolve(folder.absolutePath);
				const rel = relative(root, path);
				return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
			});
			if (!insideLibrary) {
				throw new BadRequest("Removal target is outside the library folders.");
			}
			const recursive = (value as { recursive: boolean }).recursive;
			const key = `${path}\0${recursive}`;
			if (!seen.has(key)) {
				seen.add(key);
				targets.push({ path, recursive });
			}
		}
		return this.writes.run(() => this.items.removePaths(id.toLowerCase(), targets));
	}

	/** Records a filesystem permission error reported by an internal service and notifies admins. */
	@Post("/permission-error")
	async reportPermissionError(@RawBodyParams() raw: Buffer | string | undefined, @HeaderParams(INDEXER_TIMESTAMP_HEADER) timestamp?: string, @HeaderParams(INDEXER_SIGNATURE_HEADER) signature?: string) {
		const body = Buffer.from(raw ?? "");
		verifyIndexerRequest({ method: "POST", path: `${PREFIX}/permission-error`, body, timestamp, signature });
		let parsed: unknown;
		try {
			parsed = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequest("The request body must be valid JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new BadRequest("Invalid permission error payload.");
		}
		const record = parsed as Record<string, unknown>;
		const message = typeof record.message === "string" ? record.message.trim() : "";
		if (!message || message.length > 1000) {
			throw new BadRequest("message is required.");
		}
		const source = typeof record.source === "string" && record.source.trim() ? record.source.trim().slice(0, 64) : "flixer-indexer";
		const operation = typeof record.operation === "string" && record.operation.trim() ? record.operation.trim().slice(0, 128) : undefined;
		const path = typeof record.path === "string" && record.path.trim() ? record.path.trim().slice(0, 1024) : undefined;
		const url = source === "flixer-indexer" ? "/admin?tab=indexer" : "/admin?tab=logs";
		const reported = await this.permissionAlerts.report({ source, operation, path, message, url });
		return { reported };
	}
}
