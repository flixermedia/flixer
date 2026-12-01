import { Inject, Injectable, logger } from "@tsed/di";
import { BadRequest, Forbidden, NotFound, TooManyRequests } from "@tsed/exceptions";
import { randomBytes, randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../datasources/defaultDataSource.datasource.js";
import { loadSocialItems, toSocialItem, type SocialItem } from "../api/social/socialItems.js";
import { FriendsService } from "../api/social/friendsService.js";
import { PARTY_EVENTS_CHANNEL, PartyRedisService } from "./partyRedisService.js";
import partyJsonScript from "./lua/partyJson.lua?raw";
import controlScript from "./lua/control.lua?raw";
import presenceScript from "./lua/presence.lua?raw";
import CHAT_SCRIPT from "./lua/chat.lua?raw";
import endScript from "./lua/end.lua?raw";

const CONTROL_SCRIPT = `${partyJsonScript}\n${controlScript}`;
const PRESENCE_SCRIPT = `${partyJsonScript}\n${presenceScript}`;
const END_SCRIPT = `${partyJsonScript}\n${endScript}`;

const PARTY_TYPES = ["movie", "episode", "video", "track"] as const;
const MAX_PARTY_MEMBERS = 50;
/** How long a party survives without its host before it is ended. */
export const HOST_GRACE_MS = 90_000;
const PARTY_TTL_SECONDS = 24 * 60 * 60;
const PRESENCE_TTL_MS = 75_000;
const SWEEP_INTERVAL_MS = 15_000;
const COMMAND_LEAD_MS = 300;
const MAX_POSITION_SECONDS = 24 * 60 * 60;

export interface PartyPerson {
	id: string;
	username: string;
	displayName: string;
	avatarUrl: string | null;
}

export interface PartySnapshot {
	id: string;
	kind: "video" | "music";
	visibility: "public" | "friends" | "private";
	host: PartyPerson;
	item: SocialItem;
	playing: boolean;
	/** Position in seconds at `at`. */
	position: number;
	/** Server time (ms) when this version of the timeline becomes effective. */
	at: number;
	/** Increments for every accepted playback command. */
	version: number;
	playbackRate: number;
	members: PartyPerson[];
}

export interface PartySummary {
	id: string;
	kind: "video" | "music";
	title: string;
	memberCount: number;
}

export interface PartyChatMessage {
	id: string;
	from: PartyPerson;
	text: string;
	at: number;
}

const MAX_CHAT_LENGTH = 500;
const CHAT_HISTORY = 50;

export type PartyMessage =
	| { type: "state"; party: PartySnapshot; serverTime: number }
	| { type: "chat"; message: PartyChatMessage }
	| { type: "chat-history"; messages: PartyChatMessage[] }
	| { type: "ended"; reason: "host-ended" | "host-left" }
	/** Ephemeral, MLS-encrypted voice signalling between members. Never stored. */
	| { type: "call-signal"; callId: string; from: string; to?: string; payload: string };

type PartyCommand = { action: "play" | "pause"; commandId: string; itemId?: string } | { action: "seek"; commandId: string; itemId?: string; position: number } | { action: "change-item"; commandId: string; itemId: string };

interface PartyEvent {
	partyId: string;
	message: PartyMessage;
}

interface LocalConnection {
	presenceId: string;
	person: PartyPerson;
	send: (message: PartyMessage) => void;
}

interface ScriptResult<T> {
	error?: string;
	party?: T;
	serverTime?: number;
}

function parseJson<T>(value: unknown): T {

	if (typeof value !== "string") {
		throw new Error("Redis returned an invalid party response.");
	}
	return JSON.parse(value) as T;

}

function normalizeParty(party: PartySnapshot): PartySnapshot {

	const members: unknown = party.members;
	if (Array.isArray(members)) return party;
	if (members !== null && typeof members === "object" && Object.keys(members).length === 0) {
		return { ...party, members: [] };
	}
	throw new Error("Redis returned invalid party members.");

}

function stateKey(id: string): string {
	return `flixer:party:${id}:state`;
}

function presenceKey(id: string): string {
	return `flixer:party:${id}:presence`;
}

function peopleKey(id: string): string {
	return `flixer:party:${id}:people`;
}

function chatKey(id: string): string {
	return `flixer:party:${id}:chat`;
}

@Injectable()
export class PartiesService {

	private readonly connections = new Map<string, Set<LocalConnection>>();
	private readonly hostTimers = new Map<string, NodeJS.Timeout>();
	private sweepTimer?: NodeJS.Timeout;

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly friends: FriendsService,
		private readonly partyRedis: PartyRedisService,
	) {}

	async $onInit(): Promise<void> {
		await this.partyRedis.start((message) => this.onRedisMessage(message));
		this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
		this.sweepTimer.unref();
	}

	async $onDestroy(): Promise<void> {
		clearInterval(this.sweepTimer);
		for (const timer of this.hostTimers.values()) clearTimeout(timer);
		this.hostTimers.clear();
		await this.partyRedis.stop();
	}

	async create(host: PartyPerson, itemId: string, visibility: "public" | "friends" | "private" = "public"): Promise<PartySnapshot> {
		const item = await this.loadItem(itemId);
		const client = this.partyRedis.commands;
		const currentId = await client.get(this.hostKey(host.id));
		if (currentId) await this.end(currentId, "host-ended");

		const now = await this.serverTime();
		const party: PartySnapshot = {
			id: randomBytes(6).toString("base64url"),
			kind: item.type === "track" ? "music" : "video",
			visibility,
			host,
			item,
			playing: false,
			position: 0,
			at: now,
			version: 0,
			playbackRate: 1,
			members: [host],
		};
		const id = party.id;
		const result = await client.set(stateKey(id), JSON.stringify(party), { EX: PARTY_TTL_SECONDS, NX: true });
		if (result !== "OK") throw new Error("Could not reserve a unique party identifier.");
		await client.multi().set(this.hostKey(host.id), id, { EX: PARTY_TTL_SECONDS }).set(this.usernameKey(host.username), id, { EX: PARTY_TTL_SECONDS }).sAdd(this.activeKey(), id).exec();
		return party;
	}

	async get(id: string, viewerId: string): Promise<PartySnapshot> {
		const party = await this.require(id);
		await this.requireAccess(party, viewerId, true);
		return this.refreshMembers(id);
	}

	/** Reads a party snapshot for server-to-server federation access checks without local user JWT checks. */
	async getSnapshot(id: string): Promise<PartySnapshot> {
		return this.require(id);
	}

	/** Applies federated remote participant presence using the same atomic Redis Lua script. */
	async federatedPresence(
		id: string,
		action: "join" | "leave" | "renew",
		connectionId: string,
		person: PartyPerson,
	): Promise<{ party: PartySnapshot; serverTime: number }> {
		return this.presence(id, action, { presenceId: connectionId, person } as LocalConnection);
	}

	async hostedBy(userId: string): Promise<PartySummary | null> {
		const id = await this.partyRedis.commands.get(this.hostKey(userId));
		if (!id) return null;
		const party = await this.read(id);
		return party?.visibility === "public" ? this.summary(await this.refreshMembers(id)) : null;
	}

	async hostedByUsername(username: string, viewerId: string): Promise<PartySummary | null> {
		const id = await this.partyRedis.commands.get(this.usernameKey(username));
		if (!id) return null;
		const party = await this.read(id);
		if (!party) return null;
		if (party.visibility === "private") return null;
		if (party.visibility === "friends" && viewerId !== party.host.id && !(await this.friends.areFriends(viewerId, party.host.id))) {
			return null;
		}
		return this.summary(await this.refreshMembers(id));
	}

	async join(
		id: string,
		person: PartyPerson,
		send: (message: PartyMessage) => void,
	): Promise<{
		snapshot: PartySnapshot;
		serverTime: number;
		leave: () => Promise<void>;
		renew: () => Promise<void>;
	}> {
		const party = await this.require(id);
		await this.requireAccess(party, person.id, true);
		const connection: LocalConnection = { presenceId: randomUUID(), person, send };
		const local = this.connections.get(id) ?? new Set<LocalConnection>();
		local.add(connection);
		this.connections.set(id, local);

		try {
			const result = await this.presence(id, "join", connection);
			if (party.host.id === person.id) this.clearHostTimer(id);
			return {
				snapshot: result.party,
				serverTime: result.serverTime,
				leave: () => this.leave(id, connection),
				renew: () => this.renew(id, connection),
			};
		} catch (error) {
			local.delete(connection);
			if (local.size === 0) this.connections.delete(id);
			throw error;
		}
	}

	async control(id: string, userId: string, command: PartyCommand): Promise<void> {
		const current = await this.require(id);
		if (current.host.id !== userId) throw new Forbidden("Only the host controls playback.");
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(command.commandId)) {
			throw new BadRequest("A valid party command identifier is required.");
		}
		if (command.action === "change-item" && !command.itemId) {
			throw new BadRequest("An item is required to change party playback.");
		}
		if (command.action === "seek" && (!Number.isFinite(command.position) || command.position < 0)) {
			throw new BadRequest("A valid playback position is required.");
		}
		let item: SocialItem | undefined;
		if (command.itemId && command.itemId !== current.item.id) {
			item = await this.loadItem(command.itemId);
			if ((item.type === "track") !== (current.kind === "music")) {
				throw new BadRequest("A party cannot switch between video and music.");
			}
		}
		const result = parseJson<ScriptResult<PartySnapshot>>(
			await this.partyRedis.commands.eval(CONTROL_SCRIPT, {
				keys: [stateKey(id), `flixer:party:${id}:control:${userId}`, PARTY_EVENTS_CHANNEL],
				arguments: [userId, JSON.stringify(command), String(COMMAND_LEAD_MS), item ? JSON.stringify(item) : "", String(MAX_POSITION_SECONDS), String(PARTY_TTL_SECONDS)],
			}),
		);
		this.throwScriptError(result.error);
		if (!result.party) throw new Error("Redis did not return the updated party state.");
	}

	/** Whether the person is currently in the party; used to scope voice key packages. */
	async isMember(id: string, userId: string): Promise<boolean> {
		const party = await this.read(id);
		return !!party?.members.some((member) => member.id === userId);
	}

	/** Relays an already-encrypted voice signal to the other members (or one of them) on every server instance. */
	async signal(id: string, from: string, to: string | undefined, callId: string, payload: string): Promise<void> {
		const message: PartyMessage = { type: "call-signal", callId, from, ...(to ? { to } : {}), payload };
		await this.partyRedis.commands.publish(PARTY_EVENTS_CHANNEL, JSON.stringify({ partyId: id, message }));
	}

	async chatHistory(id: string): Promise<PartyChatMessage[]> {
		const messages = await this.partyRedis.commands.lRange(chatKey(id), 0, CHAT_HISTORY - 1);
		return messages.reverse().map((message) => JSON.parse(message) as PartyChatMessage);
	}

	async chat(id: string, person: PartyPerson, rawText: string): Promise<void> {
		const text = rawText.replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_LENGTH);
		if (text === "") return;
		const message = {
			id: randomBytes(6).toString("base64url"),
			from: person,
			text,
			at: 0,
		};
		const result = await this.partyRedis.commands.eval(CHAT_SCRIPT, {
			keys: [stateKey(id), peopleKey(id), `flixer:party:${id}:chat-rate:${person.id}`, chatKey(id), PARTY_EVENTS_CHANNEL],
			arguments: [person.id, JSON.stringify(message), id, String(CHAT_HISTORY), String(PARTY_TTL_SECONDS)],
		});
		const parsed = parseJson<ScriptResult<PartyChatMessage>>(result);
		this.throwScriptError(parsed.error);
	}

	async endBy(id: string, userId: string): Promise<void> {
		const party = await this.require(id);
		if (party.host.id !== userId) throw new Forbidden("Only the host can end the party.");
		await this.end(id, "host-ended");
	}

	private async end(id: string, reason: "host-ended" | "host-left"): Promise<void> {
		const party = await this.read(id);
		if (!party) return;
		const result = parseJson<ScriptResult<PartySnapshot>>(
			await this.partyRedis.commands.eval(END_SCRIPT, {
				keys: [stateKey(id), this.hostKey(party.host.id), this.usernameKey(party.host.username), this.activeKey(), presenceKey(id), peopleKey(id), PARTY_EVENTS_CHANNEL],
				arguments: [party.host.id, reason],
			}),
		);
		this.throwScriptError(result.error);
		this.clearHostTimer(id);
	}

	private async leave(id: string, connection: LocalConnection): Promise<void> {
		const local = this.connections.get(id);
		local?.delete(connection);
		if (local?.size === 0) this.connections.delete(id);
		const result = await this.presence(id, "leave", connection).catch((error: unknown) => {
			logger().error({
				event: "PARTY_PRESENCE_LEAVE_FAILED",
				message: `Could not remove a party member from Redis: ${error instanceof Error ? error.message : String(error)}`,
			});
			return null;
		});
		if (result && !result.party.members.some((member) => member.id === result.party?.host.id)) {
			this.armHostTimer(id);
		}
	}

	private async renew(id: string, connection: LocalConnection): Promise<void> {
		await this.presence(id, "renew", connection);
	}

	private async presence(id: string, action: "join" | "leave" | "renew" | "sweep", connection?: LocalConnection): Promise<{ party: PartySnapshot; serverTime: number }> {
		const person = connection?.person;
		const connectionId = connection?.presenceId ?? "";
		const result = parseJson<ScriptResult<PartySnapshot> & { serverTime: number }>(
			await this.partyRedis.commands.eval(PRESENCE_SCRIPT, {
				keys: [stateKey(id), presenceKey(id), peopleKey(id), PARTY_EVENTS_CHANNEL],
				arguments: [action === "sweep" ? "renew" : action, connectionId, person?.id ?? "", String(PRESENCE_TTL_MS), String(MAX_PARTY_MEMBERS), person ? JSON.stringify(person) : "", action, String(PARTY_TTL_SECONDS)],
			}),
		);
		this.throwScriptError(result.error);
		if (!result.party || typeof result.serverTime !== "number") {
			throw new Error("Redis did not return the updated party presence.");
		}
		return { party: normalizeParty(result.party), serverTime: result.serverTime };
	}

	private async refreshMembers(id: string): Promise<PartySnapshot> {
		return (await this.presence(id, "sweep")).party;
	}

	private async read(id: string): Promise<PartySnapshot | null> {
		const value = await this.partyRedis.commands.get(stateKey(id));
		return value ? normalizeParty(JSON.parse(value) as PartySnapshot) : null;
	}

	private async require(id: string): Promise<PartySnapshot> {
		const party = await this.read(id);
		if (!party) throw new NotFound("This party has ended.");
		return party;
	}

	private async requireAccess(party: PartySnapshot, viewerId: string, allowPrivateLink: boolean): Promise<void> {
		if (party.host.id === viewerId || party.visibility === "public" || (allowPrivateLink && party.visibility === "private")) {
			return;
		}
		if (party.visibility === "friends" && (await this.friends.areFriends(viewerId, party.host.id))) return;
		throw new NotFound("This party is not available.");
	}

	private async loadItem(itemId: string): Promise<SocialItem> {
		const [loaded] = await loadSocialItems(this.dataSource, [itemId]);
		if (!loaded || !(PARTY_TYPES as readonly string[]).includes(loaded.type)) {
			throw new BadRequest("This item cannot be shared in a party.");
		}
		return toSocialItem(loaded);
	}

	async serverTime(): Promise<number> {
		const response = (await this.partyRedis.commands.sendCommand(["TIME"])) as string[];
		return Number(response[0]) * 1000 + Math.floor(Number(response[1]) / 1000);
	}

	private async sweep(): Promise<void> {
		try {
			const ids = await this.partyRedis.commands.sMembers(this.activeKey());
			for (const id of ids) {
				const result = await this.presence(id, "sweep").catch((error: unknown) => {
					logger().error({
						event: "PARTY_PRESENCE_SWEEP_FAILED",
						message: `Could not refresh party presence: ${error instanceof Error ? error.message : String(error)}`,
					});
					return null;
				});
				if (!result) continue;
				if (result.party.members.some((member) => member.id === result.party.host.id)) {
					this.clearHostTimer(id);
				} else {
					this.armHostTimer(id);
				}
			}
		} catch (error) {
			logger().error({
				event: "PARTY_SWEEP_FAILED",
				message: `Could not sweep party presence: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	private onRedisMessage(raw: string): void {
		try {
			const event = JSON.parse(raw) as PartyEvent;
			if (!event.partyId || !event.message) return;
			const message = event.message;
			if (message.type === "state") message.party = normalizeParty(message.party);
			for (const connection of this.connections.get(event.partyId) ?? []) {
				if (message.type === "call-signal" && (connection.person.id === message.from || (message.to && message.to !== connection.person.id))) {
					continue;
				}
				connection.send(message);
			}
			if (message.type === "state") {
				const party = message.party;
				const hostPresent = party.members.some((member) => member.id === party.host.id);
				if (hostPresent) this.clearHostTimer(event.partyId);
				else this.armHostTimer(event.partyId);
			}
		} catch (error) {
			logger().error({
				event: "PARTY_REDIS_EVENT_INVALID",
				message: `Could not process a party Redis event: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	private armHostTimer(id: string): void {
		if (this.hostTimers.has(id)) return;
		const timer = setTimeout(() => {
			this.hostTimers.delete(id);
			void this.endIfHostAbsent(id);
		}, HOST_GRACE_MS);
		timer.unref();
		this.hostTimers.set(id, timer);
	}

	private async endIfHostAbsent(id: string): Promise<void> {
		try {
			const party = await this.read(id);
			if (!party) return;
			const refreshed = await this.refreshMembers(id);
			if (!refreshed.members.some((member) => member.id === refreshed.host.id)) {
				await this.end(id, "host-left");
			}
		} catch (error) {
			logger().error({
				event: "PARTY_HOST_TIMEOUT_FAILED",
				message: `Could not check the party host presence: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	private clearHostTimer(id: string): void {
		clearTimeout(this.hostTimers.get(id));
		this.hostTimers.delete(id);
	}

	private summary(party: PartySnapshot): PartySummary {
		return { id: party.id, kind: party.kind, title: party.item.title, memberCount: party.members.length };
	}

	private activeKey(): string {
		return "flixer:parties:active";
	}

	private hostKey(userId: string): string {
		return `flixer:party:host:${userId}`;
	}

	private usernameKey(username: string): string {
		return `flixer:party:username:${username.toLowerCase()}`;
	}

	private throwScriptError(error?: string): void {
		switch (error) {
			case undefined:
				return;
			case "missing":
				throw new NotFound("This party has ended.");
			case "forbidden":
				throw new Forbidden("Only the host controls playback.");
			case "full":
				throw new BadRequest("This party is full.");
			case "not-member":
				throw new Forbidden("Join the party to chat.");
			case "rate-limited":
				throw new TooManyRequests("You're sending messages too quickly.");
			case "control-rate-limited":
				throw new TooManyRequests("You're controlling playback too quickly.");
			case "kind-mismatch":
				throw new BadRequest("A party cannot switch between video and music.");
			default:
				throw new BadRequest("Invalid party command.");
		}
	}
}
