import { Injectable } from "@tsed/di";
import { appConfig } from "../../config/store/appConfig.js";

export interface CompanionAvailability {
	ai: boolean;
	fetcher: boolean;
}

@Injectable()
export class CompanionStatusService {
	private cached: { value: CompanionAvailability; expiresAt: number } | null = null;
	private inflight: Promise<CompanionAvailability> | null = null;

	async getAvailability(force = false): Promise<CompanionAvailability> {
		if (!force && this.cached && Date.now() < this.cached.expiresAt) {
			return this.cached.value;
		}
		if (!force && this.inflight) {
			return this.inflight;
		}

		this.inflight = this.probeAll().finally(() => {
			this.inflight = null;
		});
		return this.inflight;
	}

	private async probeAll(): Promise<CompanionAvailability> {
		const aiUrl = appConfig().get("aiUrl");
		const fetcherUrl = appConfig().get("fetcherUrl");
		const [ai, fetcher] = await Promise.all([
			this.probeHealth(aiUrl, "/healthz"),
			this.probeHealth(fetcherUrl, "/healthz"),
		]);
		const value: CompanionAvailability = { ai, fetcher };
		this.cached = { value, expiresAt: Date.now() + 5_000 };
		return value;
	}

	private async probeHealth(baseUrl: string | undefined, path: string): Promise<boolean> {
		if (!baseUrl) return false;
		try {
			const target = new URL(path, `${baseUrl.replace(/\/+$/, "")}/`);
			const res = await fetch(target, {
				method: "GET",
				signal: AbortSignal.timeout(800),
			});
			return res.ok;
		} catch {
			return false;
		}
	}
}
