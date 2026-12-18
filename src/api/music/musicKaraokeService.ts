import { Injectable } from "@tsed/di";
import { BadRequest, NotFound, ServiceUnavailable } from "@tsed/exceptions";
import { appConfig } from "../../config/store/appConfig.js";

export type KaraokeJobStatus = "idle" | "processing" | "ready" | "failed";

export interface KaraokeStatusDto {
	itemId: string;
	status: KaraokeJobStatus;
	progress: number;
	error: string | null;
	model: string | null;
	chunksReady?: number[];
	totalChunks?: number | null;
	chunkDurationSeconds?: number;
	durationSeconds?: number | null;
}

@Injectable()
export class MusicKaraokeService {

	private aiTarget(path: string): { url: URL; secret: string } {
		const aiUrl = appConfig().get("aiUrl") || "http://ai:8094";
		const secret = appConfig().get("appSecret");
		if (!secret || Buffer.byteLength(secret) < 32) {
			throw new ServiceUnavailable("AI service authentication is not configured.");
		}
		return {
			url: new URL(path, `${aiUrl.replace(/\/+$/, "")}/`),
			secret,
		};
	}

	async prepare(itemId: string, startSeconds = 0): Promise<KaraokeStatusDto> {
		const { url, secret } = this.aiTarget("/api/v1/karaoke/jobs");
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-flixer-internal-token": secret,
			},
			body: JSON.stringify({
				item_id: itemId,
				start_seconds: Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0,
			}),
			signal: AbortSignal.timeout(15_000),
		}).catch(() => {
			throw new ServiceUnavailable("The AI service could not be reached.");
		});
		if (response.status === 400) {
			throw new BadRequest("Invalid track identifier.");
		}
		if (!response.ok) {
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.`);
		}
		const parsed = (await response.json()) as { data?: KaraokeStatusDto };
		return parsed.data ?? (parsed as unknown as KaraokeStatusDto);
	}

	async status(itemId: string): Promise<KaraokeStatusDto> {
		const { url, secret } = this.aiTarget(`/api/v1/karaoke/jobs/${encodeURIComponent(itemId)}`);
		const response = await fetch(url, {
			headers: { "x-flixer-internal-token": secret },
			signal: AbortSignal.timeout(10_000),
		}).catch(() => {
			throw new ServiceUnavailable("The AI service could not be reached.");
		});
		if (!response.ok) {
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.`);
		}
		const parsed = (await response.json()) as { data?: KaraokeStatusDto };
		return parsed.data ?? (parsed as unknown as KaraokeStatusDto);
	}

	async openStemStream(itemId: string, stem: string, range?: string): Promise<Response> {
		if (stem !== "vocals" && stem !== "instrumental") {
			throw new BadRequest("Stem must be vocals or instrumental.");
		}
		const { url, secret } = this.aiTarget(`/api/v1/karaoke/jobs/${encodeURIComponent(itemId)}/stems/${stem}`);
		const headers: Record<string, string> = { "x-flixer-internal-token": secret };
		if (range) {
			headers.range = range;
		}
		const response = await fetch(url, {
			headers,
			signal: AbortSignal.timeout(30_000),
		}).catch(() => {
			throw new ServiceUnavailable("The AI service could not be reached.");
		});
		if (response.status === 404) {
			throw new NotFound("Karaoke stem is not ready.");
		}
		if (!response.ok && response.status !== 206) {
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.`);
		}
		return response;
	}

	async openChunkStream(itemId: string, chunkIndex: number, stem: string): Promise<Response> {
		if (stem !== "vocals" && stem !== "instrumental") {
			throw new BadRequest("Stem must be vocals or instrumental.");
		}
		if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
			throw new BadRequest("Invalid chunk index.");
		}
		const { url, secret } = this.aiTarget(`/api/v1/karaoke/jobs/${encodeURIComponent(itemId)}/chunks/${chunkIndex}/${stem}`);
		const response = await fetch(url, {
			headers: { "x-flixer-internal-token": secret },
			signal: AbortSignal.timeout(30_000),
		}).catch(() => {
			throw new ServiceUnavailable("The AI service could not be reached.");
		});
		if (response.status === 404) {
			throw new NotFound("Karaoke chunk is not ready.");
		}
		if (!response.ok) {
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.`);
		}
		return response;
	}
}
