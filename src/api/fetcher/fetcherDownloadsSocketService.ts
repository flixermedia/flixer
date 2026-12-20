import { Inject, Injectable } from "@tsed/di";
import { WsTunnelServer } from "../../ws/wsTunnelServer.js";
import { FetcherProxyService } from "./fetcherProxyService.js";

const POLL_INTERVAL_MS = 1_000;

/**
 * Streams real-time Flixer Fetcher download queue snapshots to subscribed admin clients over the WS tunnel.
 */
@Injectable()
export class FetcherDownloadsSocketService {
	private readonly downloadSubscribers = new Set<(payload: unknown) => void>();
	private readonly mediaSubscribers = new Set<(payload: unknown) => void>();
	private timer: NodeJS.Timeout | null = null;
	private lastDownloadDigest = "";
	private lastMediaDigest = "";
	private inFlight = false;

	constructor(
		private readonly fetcher: FetcherProxyService,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("fetcher:downloads", (_channel, identity, send) => {
			if (!identity.isAdmin) {
				throw new Error("Admin access required");
			}
			this.downloadSubscribers.add(send);
			void this.pushDownloads([send], true);
			this.ensureTimer();
			return {
				unsubscribe: () => {
					this.downloadSubscribers.delete(send);
					this.stopTimerIfIdle();
				},
			};
		});

		this.wsTunnel?.registerChannel("fetcher:media", (_channel, identity, send) => {
			if (!identity.isAdmin) {
				throw new Error("Admin access required");
			}
			this.mediaSubscribers.add(send);
			void this.pushMedia([send], true);
			this.ensureTimer();
			return {
				unsubscribe: () => {
					this.mediaSubscribers.delete(send);
					this.stopTimerIfIdle();
				},
			};
		});
	}

	$onDestroy(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.downloadSubscribers.clear();
		this.mediaSubscribers.clear();
	}

	private stopTimerIfIdle(): void {
		if (this.downloadSubscribers.size === 0 && this.mediaSubscribers.size === 0 && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
			this.lastDownloadDigest = "";
			this.lastMediaDigest = "";
		}
	}

	private ensureTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			if ((this.downloadSubscribers.size === 0 && this.mediaSubscribers.size === 0) || this.inFlight) return;
			void this.tick();
		}, POLL_INTERVAL_MS);
		this.timer.unref();
	}

	private async tick(): Promise<void> {
		this.inFlight = true;
		try {
			if (this.downloadSubscribers.size > 0) {
				await this.pushDownloads(Array.from(this.downloadSubscribers), false);
			}
			if (this.mediaSubscribers.size > 0) {
				await this.pushMedia(Array.from(this.mediaSubscribers), false);
			}
		} finally {
			this.inFlight = false;
		}
	}

	private async pushDownloads(targets: Array<(payload: unknown) => void>, force: boolean): Promise<void> {
		try {
			const downloads = await this.fetcher.request<unknown[]>("GET", "/api/v1/downloads");
			const digest = JSON.stringify(downloads);
			if (!force && digest === this.lastDownloadDigest) return;
			this.lastDownloadDigest = digest;
			const payload = { type: "snapshot", downloads };
			for (const send of targets) send(payload);
		} catch (err) {
			console.error("[FetcherDownloadsSocketService] pushMedia failed:", err);
		}
	}

	private async pushMedia(targets: Array<(payload: unknown) => void>, force: boolean): Promise<void> {
		try {
			const media = await this.fetcher.listEnrichedMedia();
			const digest = JSON.stringify(media);
			if (!force && digest === this.lastMediaDigest) return;
			this.lastMediaDigest = digest;
			const payload = { type: "snapshot", media };
			for (const send of targets) send(payload);
		} catch (err) {
			console.error("[FetcherDownloadsSocketService] pushMedia failed:", err);
		}
	}
}
