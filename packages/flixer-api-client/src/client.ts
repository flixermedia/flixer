import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from "axios";
import { getApiDocumentation } from "./generated.js";
import { routes } from "./routes.js";

type Route = (typeof routes)[number];
type Operation = (...args: unknown[]) => Promise<AxiosResponse<unknown>>;
type GeneratedOperations = ReturnType<typeof getApiDocumentation>;
type NormalizeRoutePath<Path extends string> = Path extends `${infer Prefix}{${string}}${infer Suffix}` ? `${Prefix}{param}${NormalizeRoutePath<Suffix>}` : Path;
type RoutePath = NormalizeRoutePath<Route["path"]>;

export type FlixerApiOperationName = keyof GeneratedOperations;
export type FlixerApiOperationData<Name extends FlixerApiOperationName> = Awaited<ReturnType<GeneratedOperations[Name]>> extends AxiosResponse<infer Data> ? Data : never;
export type FlixerApiOperationParameters<Name extends FlixerApiOperationName> = Parameters<GeneratedOperations[Name]>;

type RouteFor<Method extends Route["method"], Path extends RoutePath> = Extract<Route, { method: Method }> extends infer Candidate ? (Candidate extends Route ? (NormalizeRoutePath<Candidate["path"]> extends Path ? Candidate : never) : never) : never;
type OperationForRoute<Method extends Route["method"], Path extends RoutePath> = RouteFor<Method, Path> extends { operationId: infer Name extends FlixerApiOperationName } ? Name : never;
type RouteArguments<Method extends Route["method"], Path extends RoutePath> = FlixerApiOperationParameters<OperationForRoute<Method, Path>>;
type TupleOfLength<Length extends number, Tuple extends unknown[] = []> = Tuple["length"] extends Length ? Tuple : TupleOfLength<Length, [...Tuple, unknown]>;
type Add<Left extends number, Right extends number> = [...TupleOfLength<Left>, ...TupleOfLength<Right>]["length"];
type PathParameterCount<Method extends Route["method"], Path extends RoutePath> = RouteFor<Method, Path>["pathParameters"]["length"];
type QueryParameterIndex<Method extends Route["method"], Path extends RoutePath> = Add<PathParameterCount<Method, Path>, RouteFor<Method, Path>["hasBody"] extends true ? 1 : 0>;

/** Response data inferred from the generated operation for a method and OpenAPI path. */
export type FlixerApiRouteData<Method extends Route["method"], Path extends RoutePath> = FlixerApiOperationData<OperationForRoute<Method, Path>>;
/** Positional arguments accepted by the generated operation for a method and OpenAPI path. */
export type FlixerApiRouteParameters<Method extends Route["method"], Path extends RoutePath> = RouteArguments<Method, Path>;
/** Request body accepted by the generated operation, if it has one. */
export type FlixerApiRouteBody<Method extends Route["method"], Path extends RoutePath> = RouteFor<Method, Path>["hasBody"] extends true ? NonNullable<RouteArguments<Method, Path>[PathParameterCount<Method, Path>]> : never;
/** Query parameters accepted by the generated operation, if it has any. */
export type FlixerApiRouteQuery<Method extends Route["method"], Path extends RoutePath> = RouteFor<Method, Path>["hasQuery"] extends true ? NonNullable<RouteArguments<Method, Path>[QueryParameterIndex<Method, Path> & keyof RouteArguments<Method, Path>]> : never;

export type FlixerApiClient = GeneratedOperations & {
	get<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	delete<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	head<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	options<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	post<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	put<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	patch<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
	request<T = unknown>(config: AxiosRequestConfig): Promise<AxiosResponse<T>>;
};

function routePattern(path: string): RegExp {

	const escaped = path
		.split(/\{[^}]+\}/g)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("([^/]+)");
	return new RegExp(`^${escaped}/?$`);

}

function findRoute(method: string, url: string): { route: Route; values: string[] } {

	const pathname = url.split("?", 1)[0].replace(/\/+$/, "") || "/";
	const route = routes.find((candidate) => candidate.method === method.toLowerCase() && routePattern(candidate.path).test(pathname));
	if (!route) {
		throw new Error(`No generated Flixer API operation matches ${method.toUpperCase()} ${url}`);
	}
	const values = pathname.match(routePattern(route.path))?.slice(1) ?? [];
	return { route, values };

}

function operationOptions(config: AxiosRequestConfig | undefined): AxiosRequestConfig {

	const { data: _data, method: _method, url: _url, ...options } = config ?? {};
	return options;

}

export function createFlixerApiClient(axiosInstance: AxiosInstance = axios): FlixerApiClient {

	const generatedOperations = getApiDocumentation(axiosInstance);
	const operations = generatedOperations as unknown as Record<string, Operation>;

	const request = async <T>(method: string, url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>> => {
		const { route, values } = findRoute(method, url);
		const operation = operations[route.operationId];
		if (!operation) {
			throw new Error(`Generated Flixer API operation ${route.operationId} was not found`);
		}

		const args: unknown[] = [...values];
		if (route.hasBody) args.push(data);
		if (route.hasQuery) args.push(config?.params);
		args.push(operationOptions(config));
		return (await operation(...args)) as AxiosResponse<T>;
	};

	return Object.assign(generatedOperations, {
		get: <T>(url: string, config?: AxiosRequestConfig) => request<T>("get", url, undefined, config),
		delete: <T>(url: string, config?: AxiosRequestConfig) => request<T>("delete", url, undefined, config),
		head: <T>(url: string, config?: AxiosRequestConfig) => request<T>("head", url, undefined, config),
		options: <T>(url: string, config?: AxiosRequestConfig) => request<T>("options", url, undefined, config),
		post: <T>(url: string, data?: unknown, config?: AxiosRequestConfig) => request<T>("post", url, data, config),
		put: <T>(url: string, data?: unknown, config?: AxiosRequestConfig) => request<T>("put", url, data, config),
		patch: <T>(url: string, data?: unknown, config?: AxiosRequestConfig) => request<T>("patch", url, data, config),
		request: <T>(config: AxiosRequestConfig) => {
			if (!config.url || !config.method) {
				throw new Error("Flixer API requests require both a URL and an HTTP method.");
			}
			return request<T>(config.method, config.url, config.data, config);
		},
	});

}

export interface FlixerApiErrorPayload {
	code: string;
	message: string;
	details?: unknown;
}

export interface FlixerApiEnvelope<T, M = Record<string, unknown>> {
	data: T;
	meta?: M;
}

/** Extracts `data` from a standardized `{ data, meta? }` API envelope, or throws on `{ error }`. */
export function unwrapEnvelope<T>(payload: unknown): T {
	if (payload && typeof payload === "object") {
		const record = payload as Record<string, unknown>;
		if ("error" in record && record.error && typeof record.error === "object") {
			const err = record.error as Partial<FlixerApiErrorPayload>;
			throw new Error(typeof err.message === "string" ? err.message : "Flixer API error");
		}
		if ("data" in record) {
			return record.data as T;
		}
	}
	return payload as T;
}

export interface WsTunnelOptions {
	url: string;
	getToken: () => string | null | undefined | Promise<string | null | undefined>;
	WebSocketImpl?: typeof WebSocket;
	reconnectDelayMs?: number;
	onStatusChange?: (connected: boolean) => void;
}

export interface WsTunnelClient {
	subscribe(channel: string, onEvent: (data: unknown) => void): () => void;
	send(channel: string, payload: unknown): void;
	connect(): void;
	close(): void;
}

/** Framework-agnostic multiplexed `/api/v1/ws` tunnel client with auth, reconnect, and channel re-subscription. */
export function createWsTunnel(options: WsTunnelOptions): WsTunnelClient {
	const WS = options.WebSocketImpl ?? globalThis.WebSocket;
	const reconnectMs = options.reconnectDelayMs ?? 3000;
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	let socket: WebSocket | null = null;
	let ready = false;
	let closed = false;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let seq = 0;

	const sendFrame = (frame: Record<string, unknown>) => {
		if (socket && socket.readyState === WS.OPEN) {
			socket.send(JSON.stringify(frame));
		}
	};

	const scheduleReconnect = () => {
		if (closed || listeners.size === 0 || reconnectTimer) return;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, reconnectMs);
	};

	const connect = () => {
		if (closed || socket) return;
		const ws = new WS(options.url);
		socket = ws;
		ready = false;

		ws.onopen = async () => {
			const token = await options.getToken();
			if (!token || socket !== ws) {
				ws.close();
				return;
			}
			ws.send(JSON.stringify({ type: "auth", token }));
		};

		ws.onmessage = (event) => {
			let msg: { type?: string; channel?: string; data?: unknown };
			try {
				msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
			} catch {
				return;
			}
			if (msg.type === "ready") {
				ready = true;
				options.onStatusChange?.(true);
				for (const channel of listeners.keys()) {
					sendFrame({ type: "subscribe", channel, id: `sub-${++seq}` });
				}
				return;
			}
			if (msg.type === "event" && typeof msg.channel === "string") {
				const subs = listeners.get(msg.channel);
				if (subs) {
					for (const cb of subs) cb(msg.data);
				}
			}
		};

		ws.onclose = () => {
			if (socket === ws) {
				socket = null;
				ready = false;
				options.onStatusChange?.(false);
				scheduleReconnect();
			}
		};

		ws.onerror = () => {
			ws.close();
		};
	};

	const subscribe = (channel: string, onEvent: (data: unknown) => void): (() => void) => {
		let set = listeners.get(channel);
		const isFirstForChannel = !set;
		if (!set) {
			set = new Set();
			listeners.set(channel, set);
		}
		set.add(onEvent);

		if (closed) closed = false;
		if (!socket) {
			connect();
		} else if (ready && isFirstForChannel) {
			sendFrame({ type: "subscribe", channel, id: `sub-${++seq}` });
		}

		return () => {
			const current = listeners.get(channel);
			if (!current) return;
			current.delete(onEvent);
			if (current.size === 0) {
				listeners.delete(channel);
				if (ready) sendFrame({ type: "unsubscribe", channel });
			}
			if (listeners.size === 0 && socket) {
				socket.close();
				socket = null;
				ready = false;
			}
		};
	};

	const send = (channel: string, payload: unknown) => {
		if (!ready) return;
		sendFrame({ type: "send", channel, payload });
	};

	const close = () => {
		closed = true;
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
		socket?.close();
		socket = null;
		ready = false;
	};

	return { subscribe, send, connect, close };
}
