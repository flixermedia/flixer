import { Inject, Injectable } from "@tsed/di";
import { BadGateway, GatewayTimeout, NotFound } from "@tsed/exceptions";
import { createHmac } from "node:crypto";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { User } from "../../entities/user.entity.js";
import { appConfig } from "../../config/store/appConfig.js";
import { AuthService } from "../auth/authService.js";

const REQUEST_TIMEOUT_MS = 5_000;

interface StreamerSource {
	videoCodec: string;
	audioCodec?: string;
	width: number;
	height: number;
	durationSeconds: number;
}

interface StreamerSession {
	id: string;
	userId?: string;
	mediaItemId?: string;
	file: string;
	delivery: "progressive" | "hls";
	remoteAddr?: string;
	userAgent?: string;
	source: StreamerSource;
	mode: "DirectPlay" | "DirectStream" | "Transcode";
	height: number;
	positionSeconds: number;
	startedAt: string;
	lastActivityAt: string;
	bytesSent: number;
	running: boolean;
	pid?: number;
}

export interface StreamerGPUDevice {
	index: number;
	name: string;
	vendor: string;
	utilizationPct?: number;
	encoderPct?: number;
	decoderPct?: number;
	memoryUsedMb?: number;
	memoryTotalMb?: number;
	temperatureC?: number;
}

export interface StreamerGPUStatus {
	hwAccel: string;
	enabled: boolean;
	available: boolean;
	reason?: string;
	devices: StreamerGPUDevice[];
}

interface StreamerSessionsResponse {
	transcodingAvailable: boolean;
	maxTranscodes: number;
	activeTranscodes: number;
	sessions: StreamerSession[];
	gpu?: StreamerGPUStatus;
}

interface StreamSession extends StreamerSession {
	user: { username: string; displayName: string } | null;
}

export interface StreamSessionsResponse extends Omit<StreamerSessionsResponse, "sessions"> {
	sessions: StreamSession[];
}

export interface TranscodeEncoderCapability {
	id: string;
	codec: string;
	compiled: boolean;
	available: boolean;
	reason?: string;
}

export interface TranscodingCapabilitiesResponse {
	reachable: boolean;
	ffmpegAvailable: boolean;
	ffmpegVersion?: string;
	vaapiDevices: string[];
	selectedVaapiDevice?: string;
	gpus?: Array<{ id: string; name: string; vendor: string; hwAccel: string }>;
	encoders: TranscodeEncoderCapability[];
	recommendedHwAccel: string;
}

export interface TranscodingTestInput {
	hwAccel?: string;
	preset?: string;
	crf?: number;
	threads?: number;
	maxBitrateMbps?: number;
}

export interface TranscodingTestResponse {
	ok: boolean;
	hwAccel: string;
	durationMs: number;
	error?: string;
}

/** Talks to flixer-streamer's internal admin API to list and cancel playback sessions. */
@Injectable()
export class StreamsService {

	constructor(
		private readonly authService: AuthService,
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
	) {}

	async listSessions(authorization?: string): Promise<StreamSessionsResponse> {
		await this.authService.requireAdmin(authorization);
		return this.fetchSessions();
	}

	/** Same as listSessions for callers that have already checked access, such as the live socket. */
	async fetchSessions(): Promise<StreamSessionsResponse> {
		const response = await this.request("/api/v1/admin/sessions", "GET");
		const raw = (await response.json()) as { data?: StreamerSessionsResponse };
		const data = raw.data ?? (raw as unknown as StreamerSessionsResponse);

		const userIds = [...new Set(data.sessions.map((session) => session.userId).filter((id): id is string => !!id))];
		const users = userIds.length ? await this.dataSource.getRepository(User).findBy({ id: In(userIds) }) : [];
		const names = new Map(users.map((user) => [user.id, { username: user.username, displayName: user.displayName ?? user.username }]));

		return {
			...data,
			sessions: data.sessions.map((session) => ({ ...session, user: session.userId ? (names.get(session.userId) ?? null) : null })),
		};
	}

	async cancelSession(sessionId: string, authorization?: string): Promise<void> {
		await this.authService.requireAdmin(authorization);
		const response = await this.request(`/api/v1/admin/sessions/${encodeURIComponent(sessionId)}`, "DELETE", [404]);
		if (response.status === 404) {
			throw new NotFound("Session not found. It may have already ended.");
		}
	}

	async getTranscodingCapabilities(authorization?: string): Promise<TranscodingCapabilitiesResponse> {
		await this.authService.requireAdmin(authorization);
		try {
			const response = await this.request("/api/v1/admin/transcoding/capabilities", "GET");
			const raw = (await response.json()) as { data?: Omit<TranscodingCapabilitiesResponse, "reachable"> };
			const data = raw.data ?? (raw as unknown as Omit<TranscodingCapabilitiesResponse, "reachable">);
			return { reachable: true, ...data };
		} catch {
			return {
				reachable: false,
				ffmpegAvailable: false,
				vaapiDevices: [],
				encoders: [],
				recommendedHwAccel: "none",
			};
		}
	}

	async testTranscoding(input: TranscodingTestInput, authorization?: string): Promise<TranscodingTestResponse> {
		await this.authService.requireAdmin(authorization);
		const response = await this.request("/api/v1/admin/transcoding/test", "POST", [], input, 20_000);
		const raw = (await response.json()) as { data?: TranscodingTestResponse };
		return raw.data ?? (raw as unknown as TranscodingTestResponse);
	}

	private async request(path: string, method: string, allowedStatuses: number[] = [], body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
		const baseUrl = (appConfig().get("streamerInternalUrl") || "http://localhost:8091").replace(/\/+$/, "");
		let response: Response;
		try {
			response = await fetch(`${baseUrl}${path}`, {
				method,
				headers: {
					authorization: `Bearer ${this.adminKey()}`,
					...(body !== undefined ? { "content-type": "application/json" } : {}),
				},
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") {
				throw new GatewayTimeout("flixer-streamer did not respond in time.");
			}
			throw new BadGateway("flixer-streamer is unreachable.");
		}
		if (!response.ok && !allowedStatuses.includes(response.status)) {
			throw new BadGateway(`flixer-streamer returned ${response.status}.`);
		}
		return response;
	}

	// Must match the streamer's AdminKey derivation.
	private adminKey(): string {
		const secret = appConfig().get("appSecret") ?? "";
		if (Buffer.byteLength(secret) < 32) {
			throw new Error("APP_SECRET must be set to at least 32 bytes to manage streamer sessions.");
		}
		return createHmac("sha256", secret).update("flixer-streamer:admin:v1").digest("hex");
	}
}
