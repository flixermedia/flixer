import "@tsed/ajv";
import "@tsed/platform-log-request";

import { Configuration, Inject } from "@tsed/di";
import { application } from "@tsed/platform-http";
import type { PlatformFastifyPluginSettings } from "@tsed/platform-fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { QueryRunner } from "typeorm";
import { join } from "node:path";

import "@tsed/platform-fastify";
import "@fastify/middie";
import "@tsed/platform-multer";
import "@tsed/scalar";
import * as api from "./api.js";
import { config } from "./config/config.js";
import { isTrustedProxy } from "./config/trustedProxies.js";
import { DefaultDataSource } from "./datasources/defaultDataSource.datasource.js";
import { RlsDataSource } from "./datasources/rlsDataSource.datasource.js";
import { AuthService } from "./api/auth/authService.js";
import { ApiKeyService } from "./api/apiKeys/apiKeyService.js";
import { requiredScopeForRequest } from "./api/apiKeys/apiKeyScopePolicy.js";
import { hasApiKeyScope } from "./api/apiKeys/apiKeyScopes.js";
import { shouldBlockForMaintenance } from "./api/settings/maintenanceGuard.js";
import { applyRlsSession, runInRlsScope } from "./datasources/rlsContext.js";
import { JobScheduler } from "./jobs/jobScheduler.js";
import { LiveLogService } from "./logs/liveLogService.js";
import { LoggerExportService } from "./logs/loggerExportService.js";
import { LoggerControlSocket } from "./api/logger/loggerControlSocket.js";
import { LoggerLocalBootstrapService } from "./api/logger/loggerLocalBootstrapService.js";
import { LiveService } from "./live/liveService.js";
import { KaraokeSocketServer } from "./api/music/karaokeSocketServer.js";
import { AiGpuSocketServer } from "./api/ai/aiGpuSocketServer.js";
import { AiStatusSocketServer } from "./api/ai/aiStatusSocketServer.js";
import { FetcherDownloadsSocketService } from "./api/fetcher/fetcherDownloadsSocketService.js";
import { LyricsSyncSocketServer } from "./api/admin/lyricsSyncSocketServer.js";
import { PrioritySupportGateway } from "./api/cloud/prioritySupportGateway.js";
import { MailDeliveryService } from "./api/mail/mailDeliveryService.js";
import { MailInboundService } from "./api/mail/mailInboundService.js";
import { PartyGateway } from "./party/partyGateway.js";
import { ChatGateway } from "./chat/chatGateway.js";
import { NotificationGateway } from "./api/notifications/notificationGateway.js";
import { PlaybackRemoteService } from "./playbackRemote/playbackRemoteService.js";
import { WsTunnelServer } from "./ws/wsTunnelServer.js";
import "./sentry/sentryErrorFilter.js";
import "./api/auth/login/loginExceptionFilter.js";
import { SentryService } from "./sentry/sentryService.js";
import { CORS_METHODS, CORS_ORIGINS } from "./cors.js";
import { OidcProviderService } from "./api/oidc/oidcProviderService.js";

const fastifyPlugins = [
	{
		use: "@fastify/cors",
		options: {
			origin: [...CORS_ORIGINS],
			methods: [...CORS_METHODS],
			successStatus: 200,
		},
	},
	"@fastify/accepts",
	"@fastify/cookie",
	{
		use: "@fastify/compress",
		options: {
			threshold: 1024,
		},
	},
	{
		use: "fastify-raw-body",
		options: {
			global: false,
			runFirst: true,
		},
	},
	"@fastify/formbody",
] satisfies PlatformFastifyPluginSettings[];

@Configuration({
	...config,
	imports: [DefaultDataSource, RlsDataSource, JobScheduler, SentryService, LiveLogService, LoggerExportService, LoggerControlSocket, LoggerLocalBootstrapService, LiveService, KaraokeSocketServer, AiGpuSocketServer, AiStatusSocketServer, FetcherDownloadsSocketService, LyricsSyncSocketServer, PrioritySupportGateway, MailDeliveryService, MailInboundService, PartyGateway, ChatGateway, NotificationGateway, PlaybackRemoteService, WsTunnelServer],
	acceptMimes: ["application/json"],
	httpPort: process.env.PORT || 8083,
	httpsPort: false, // CHANGE
	fastify: {
		bodyLimit: 32 * 1024 * 1024,
		trustProxy: isTrustedProxy,
	},
	mount: {
		"/api/v1": Object.values(api),
	},
	views: {
		root: join(process.cwd(), "../views"),
		extensions: {
			ejs: "ejs",
		},
	},
	scalar: [
		{
			path: "/api/v1/scalar/doc",
			specVersion: "3.1.0",
			spec: {
				components: {
					securitySchemes: {
						BearerAuth: {
							type: "http",
							scheme: "bearer",
							bearerFormat: "JWT",
						},
						WebhookBasicAuth: {
							type: "http",
							scheme: "basic",
						},
					},
				},
			},
		},
	],
	plugins: fastifyPlugins,
})
export class Server {

	protected app = application();
	@Inject(OidcProviderService) private readonly oidc!: OidcProviderService;
	@Inject(DefaultDataSource) private readonly dataSource!: DefaultDataSource;
	@Inject(RlsDataSource) private readonly rlsDataSource!: RlsDataSource;
	@Inject(AuthService) private readonly authService!: AuthService;
	@Inject(ApiKeyService) private readonly apiKeys!: ApiKeyService;

	$beforeRoutesInit(): void {
		const fastify = this.app.getApp() as FastifyInstance;
		fastify.get("/healthz", async (_request, reply) => {
			if (!this.dataSource?.isInitialized) {
				return reply.code(503).send({ status: "unavailable" });
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					// RAW SQL: Lightweight DB connectivity probe for /healthz.
					this.dataSource.query("SELECT 1"),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("Database healthcheck timeout")), 2500);
					}),
				]);
				return { status: "ok" };
			} catch {
				return reply.code(503).send({ status: "unavailable" });
			} finally {
				if (timer) clearTimeout(timer);
			}
		});

		fastify.addHook("onRequest", async (request, reply) => {
			if (await shouldBlockForMaintenance(request.url, request.headers.authorization, this.dataSource, this.authService)) {
				reply.code(503).send({
					name: "MAINTENANCE",
					message: "Flixer is in maintenance mode. Please check back in a moment.",
					maintenance: true,
					status: 503,
				});
				return reply;
			}
		});

		fastify.addHook("onRequest", async (request, reply) => {
			const path = request.url.split("?")[0] || "";
			if (!path.startsWith("/api/v1/")) return;
			const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
			if (!token || !this.apiKeys.isApiKey(token)) return;
			try {
				const { key } = await this.apiKeys.authenticateWithKey(token);
				const requiredScope = requiredScopeForRequest(request.method, path);
				if (requiredScope === null) {
					reply.code(403).send({
						name: "FORBIDDEN",
						message: "API keys cannot access API key management endpoints.",
						status: 403,
					});
					return reply;
				}
				if (!hasApiKeyScope(key.scopes, requiredScope)) {
					reply.code(403).send({
						name: "FORBIDDEN",
						message: `API key lacks required scope: ${requiredScope}`,
						status: 403,
					});
					return reply;
				}
			} catch (error) {
				const status = (error as { status?: number })?.status === 401 ? 401 : 403;
				const message = error instanceof Error ? error.message : "Invalid API key.";
				reply.code(status).send({
					name: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
					message,
					status,
				});
				return reply;
			}
		});

		const rlsQueryRunners = new WeakMap<FastifyRequest, { qr: QueryRunner; finished: boolean }>();
		const finishRls = async (request: FastifyRequest, commit: boolean): Promise<void> => {
			const entry = rlsQueryRunners.get(request);
			if (!entry || entry.finished) return;
			entry.finished = true;
			rlsQueryRunners.delete(request);
			try {
				if (entry.qr.isTransactionActive) {
					if (commit) await entry.qr.commitTransaction();
					else await entry.qr.rollbackTransaction();
				}
			} finally {
				await entry.qr.release();
			}
		};

		fastify.addHook("onRequest", (request, _reply, done) => {
			const path = request.url.split("?")[0] || "";
			const authorization = request.headers.authorization;
			const isUpgrade = request.headers.upgrade?.toLowerCase() === "websocket";
			const isIndexerCallback = path.startsWith("/api/v1/indexer/") && !authorization;
			const isLoggerCallback = path.startsWith("/api/v1/logger/") && !authorization;
			if (!this.rlsDataSource?.isInitialized || isUpgrade || !path.startsWith("/api/v1/") || path.startsWith("/api/v1/setup/") || path.startsWith("/api/v1/oidc/") || isIndexerCallback || isLoggerCallback || (path.startsWith("/api/v1/auth/") && !authorization)) {
				done();
				return;
			}
			const resolveIdentity = authorization
				? this.authService.getUserFromKeyOrSession(authorization).then((user) => ({ userId: user.id, role: user.role })).catch(() => ({ userId: "", role: "anonymous" }))
				: Promise.resolve({ userId: "", role: "anonymous" });
			void resolveIdentity
				.then(async (identity) => {
					if (request.raw.aborted || request.raw.destroyed) {
						done();
						return;
					}
					const qr = this.rlsDataSource.createQueryRunner();
					await qr.connect();
					try {
						if (request.raw.aborted || request.raw.destroyed) {
							await qr.release().catch(() => {});
							done();
							return;
						}
						await qr.startTransaction();
						await applyRlsSession(qr, identity);
					} catch (error) {
						if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => {});
						await qr.release().catch(() => {});
						throw error;
					}
					rlsQueryRunners.set(request, { qr, finished: false });
					runInRlsScope(qr.manager, done);
				})
				.catch(() => {
					done();
				});
		});

		fastify.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
			await finishRls(request, reply.statusCode < 500);
		});

		fastify.addHook("onError", async (request: FastifyRequest) => {
			await finishRls(request, false);
		});

		fastify.addHook("onRequestAbort", async (request: FastifyRequest) => {
			await finishRls(request, false);
		});
		fastify.use("/.well-known/oauth-authorization-server/api/v1/oidc", (request: IncomingMessage, response: ServerResponse, next: (error?: Error) => void) => {
			if (request.url !== "/" && !request.url?.startsWith("/?")) return next();
			request.url = `/.well-known/oauth-authorization-server${request.url.slice(1)}`;
			void this.oidc
				.getProvider()
				.then((provider) => provider.callback()(request, response))
				.catch((error: unknown) => {
					next(error instanceof Error ? error : new Error(String(error)));
				});
		});
		fastify.use("/api/v1/oidc", (request: IncomingMessage, response: ServerResponse, next: (error?: Error) => void) => {
			if (/^\/interaction(?:\/|$)/.test(request.url || "")) {
				next();
				return;
			}
			void this.oidc
				.getProvider()
				.then((provider) => provider.callback()(request, response))
				.catch((error: unknown) => {
					next(error instanceof Error ? error : new Error(String(error)));
				});
		});
	}
}
