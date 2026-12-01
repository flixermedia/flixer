import { Inject, Injectable, logger, OnDestroy } from "@tsed/di";
import { TooManyRequests } from "@tsed/exceptions";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import { createClient, type RedisClientType } from "redis";
import { DataSource, LessThan } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyNonce } from "../../entities/buddyNonce.entity.js";
import { BUDDY_NONCE_TTL_SECONDS } from "./buddyTypes.js";

/**
 * Distributed anti-replay nonce guard and per-buddy rate limiter.
 * Uses Redis when REDIS_URL is configured (recommended for multi-region/multi-replica deployments),
 * falling back to PostgreSQL `buddy_nonces` for anti-replay so replay protection remains
 * consistent across horizontally scaled API replicas even without Redis.
 */
@Injectable()
export class BuddyReplayService implements OnDestroy {

	private redis?: RedisClientType;
	private redisConnecting?: Promise<RedisClientType | null>;
	private readonly memoryLimiter = new RateLimiterMemory({ points: 600, duration: 60 });

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async $onDestroy(): Promise<void> {
		if (this.redis?.isOpen) {
			await this.redis.quit().catch(() => undefined);
		}
	}

	private async getRedis(): Promise<RedisClientType | null> {
		if (this.redis?.isOpen) {
			return this.redis;
		}
		const url = appConfig().get("redisUrl");
		if (!url) {
			return null;
		}
		if (!this.redisConnecting) {
			this.redisConnecting = (async () => {
				try {
					const client: RedisClientType = createClient({ url });
					client.on("error", (err) => {
						logger().warn(`Buddy Redis connection error: ${err.message}`);
					});
					await client.connect();
					this.redis = client;
					return client;
				} catch (error) {
					logger().warn("BuddyReplayService falling back to PostgreSQL for nonce tracking.", error);
					return null;
				} finally {
					this.redisConnecting = undefined;
				}
			})();
		}
		return this.redisConnecting;
	}

	/**
	 * Atomically claims `(serverId, nonce)` for `BUDDY_NONCE_TTL_SECONDS`.
	 * Returns `true` if the nonce is fresh, `false` if it has already been seen (replay attack).
	 */
	async consumeNonce(serverId: string, nonce: string): Promise<boolean> {
		if (!nonce || nonce.length < 8 || nonce.length > 128) {
			return false;
		}

		const redis = await this.getRedis();
		if (redis) {
			const key = `flixer:buddy:nonce:${serverId}:${nonce}`;
			const result = await redis.set(key, "1", { NX: true, EX: BUDDY_NONCE_TTL_SECONDS });
			return result === "OK";
		}

		const expiresAt = new Date(Date.now() + BUDDY_NONCE_TTL_SECONDS * 1000);
		const insertResult = await this.dataSource
			.createQueryBuilder()
			.insert()
			.into(BuddyNonce)
			.values({ serverId, nonce, expiresAt })
			.orIgnore()
			.execute();

		return insertResult.identifiers.length > 0 || (insertResult.raw?.rowCount ?? 0) > 0;
	}

	async consumeRateLimit(key: string): Promise<void> {
		const redis = await this.getRedis();
		if (redis) {
			const bucket = Math.floor(Date.now() / 60_000);
			const rlKey = `flixer:buddy:rl:${key}:${bucket}`;
			const count = await redis.incr(rlKey);
			if (count === 1) {
				await redis.expire(rlKey, 65);
			}
			if (count > 600) {
				throw new TooManyRequests("Buddy federation rate limit exceeded.");
			}
			return;
		}
		try {
			await this.memoryLimiter.consume(key);
		} catch (error) {
			if (error instanceof RateLimiterRes) {
				throw new TooManyRequests("Buddy federation rate limit exceeded.");
			}
			throw error;
		}
	}

	async pruneExpiredNonces(): Promise<number> {
		const result = await this.dataSource.getRepository(BuddyNonce).delete({ expiresAt: LessThan(new Date()) });
		return result.affected ?? 0;
	}
}
