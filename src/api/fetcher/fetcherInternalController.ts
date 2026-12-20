import { timingSafeEqual } from "node:crypto";
import { relative, resolve } from "node:path";
import { Controller } from "@tsed/di";
import { Forbidden } from "@tsed/exceptions";
import { BodyParams, HeaderParams } from "@tsed/platform-params";
import { Post } from "@tsed/schema";
import { appConfig } from "../../config/store/appConfig.js";
import { IndexerClient } from "../indexer/indexerClient.js";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { MediaRequestsService } from "../requests/mediaRequestsService.js";
import { FetcherProxyService } from "./fetcherProxyService.js";

function secretsMatch(provided: string, expected: string): boolean {
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

@Controller("/internal/fetcher")
export class FetcherInternalController {
	constructor(
		private readonly indexer: IndexerClient,
		private readonly libraries: MediaLibrariesService,
		private readonly requests: MediaRequestsService,
		private readonly fetcher: FetcherProxyService,
	) {}

	@Post("/scan")
	async triggerScan(
		@BodyParams() body: { paths?: string[] },
		@HeaderParams("x-flixer-secret") secret?: string,
	): Promise<{ queued: number }> {
		const expected = appConfig().get("fetcherSecret") || appConfig().get("appSecret") || "";
		if (expected && !secretsMatch(secret?.trim() ?? "", expected)) {
			throw new Forbidden("Invalid internal fetcher secret.");
		}

		const paths = Array.isArray(body?.paths) ? body.paths.map((p) => resolve(p)) : [];
		if (paths.length === 0) return { queued: 0 };

		const libs = await this.libraries.list();
		const byLibrary = new Map<string, Array<{ rootId: string; path: string }>>();

		for (const target of paths) {
			for (const lib of libs) {
				for (const folder of lib.folders) {
					const rootLoc = resolve(folder.location);
					const rel = relative(rootLoc, target);
					if (rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"))) {
						const list = byLibrary.get(lib.id) ?? [];
						const folderPath = rel ? `${folder.path.replace(/\/+$/, "")}/${rel}` : folder.path;
						list.push({ rootId: folder.rootId, path: folderPath });
						byLibrary.set(lib.id, list);
					}
				}
			}
		}

		let queued = 0;
		for (const [libraryId, folders] of byLibrary) {
			await this.indexer.request("POST", "/api/v1/library/scans", {
				body: { libraryId, force: false, trickplayOnly: false, disableProviderLookups: false, jobs: [], folders },
			});
			queued++;
		}
		if (queued > 0) {
			setTimeout(() => {
				void this.requests.syncAvailability().catch(() => {});
				void this.fetcher.syncAllowedLibraries().catch(() => {});
			}, 15_000).unref();
		}
		return { queued };
	}
}
