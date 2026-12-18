import axios from "axios";
import { getApiDocumentation } from "./generated.js";
import { routes } from "./routes.js";
function routePattern(path) {
    const escaped = path
        .split(/\{[^}]+\}/g)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("([^/]+)");
    return new RegExp(`^${escaped}/?$`);
}
function findRoute(method, url) {
    const pathname = url.split("?", 1)[0].replace(/\/+$/, "") || "/";
    const route = routes.find((candidate) => candidate.method === method.toLowerCase() && routePattern(candidate.path).test(pathname));
    if (!route) {
        throw new Error(`No generated Flixer API operation matches ${method.toUpperCase()} ${url}`);
    }
    const values = pathname.match(routePattern(route.path))?.slice(1) ?? [];
    return { route, values };
}
function operationOptions(config) {
    const { data: _data, method: _method, url: _url, ...options } = config ?? {};
    return options;
}
export function createFlixerApiClient(axiosInstance = axios) {
    const generatedOperations = getApiDocumentation(axiosInstance);
    const operations = generatedOperations;
    const request = async (method, url, data, config) => {
        const { route, values } = findRoute(method, url);
        const operation = operations[route.operationId];
        if (!operation) {
            throw new Error(`Generated Flixer API operation ${route.operationId} was not found`);
        }
        const args = [...values];
        if (route.hasBody)
            args.push(data);
        if (route.hasQuery)
            args.push(config?.params);
        args.push(operationOptions(config));
        return (await operation(...args));
    };
    return Object.assign(generatedOperations, {
        get: (url, config) => request("get", url, undefined, config),
        delete: (url, config) => request("delete", url, undefined, config),
        head: (url, config) => request("head", url, undefined, config),
        options: (url, config) => request("options", url, undefined, config),
        post: (url, data, config) => request("post", url, data, config),
        put: (url, data, config) => request("put", url, data, config),
        patch: (url, data, config) => request("patch", url, data, config),
        request: (config) => {
            if (!config.url || !config.method) {
                throw new Error("Flixer API requests require both a URL and an HTTP method.");
            }
            return request(config.method, config.url, config.data, config);
        },
    });
}
/** Extracts `data` from a standardized `{ data, meta? }` API envelope, or throws on `{ error }`. */
export function unwrapEnvelope(payload) {
    if (payload && typeof payload === "object") {
        const record = payload;
        if ("error" in record && record.error && typeof record.error === "object") {
            const err = record.error;
            throw new Error(typeof err.message === "string" ? err.message : "Flixer API error");
        }
        if ("data" in record) {
            return record.data;
        }
    }
    return payload;
}
/** Framework-agnostic multiplexed `/api/v1/ws` tunnel client with auth, reconnect, and channel re-subscription. */
export function createWsTunnel(options) {
    const WS = options.WebSocketImpl ?? globalThis.WebSocket;
    const reconnectMs = options.reconnectDelayMs ?? 3000;
    const listeners = new Map();
    let socket = null;
    let ready = false;
    let closed = false;
    let reconnectTimer = null;
    let seq = 0;
    const sendFrame = (frame) => {
        if (socket && socket.readyState === WS.OPEN) {
            socket.send(JSON.stringify(frame));
        }
    };
    const scheduleReconnect = () => {
        if (closed || listeners.size === 0 || reconnectTimer)
            return;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
        }, reconnectMs);
    };
    const connect = () => {
        if (closed || socket)
            return;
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
            let msg;
            try {
                msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
            }
            catch {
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
                    for (const cb of subs)
                        cb(msg.data);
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
    const subscribe = (channel, onEvent) => {
        let set = listeners.get(channel);
        const isFirstForChannel = !set;
        if (!set) {
            set = new Set();
            listeners.set(channel, set);
        }
        set.add(onEvent);
        if (closed)
            closed = false;
        if (!socket) {
            connect();
        }
        else if (ready && isFirstForChannel) {
            sendFrame({ type: "subscribe", channel, id: `sub-${++seq}` });
        }
        return () => {
            const current = listeners.get(channel);
            if (!current)
                return;
            current.delete(onEvent);
            if (current.size === 0) {
                listeners.delete(channel);
                if (ready)
                    sendFrame({ type: "unsubscribe", channel });
            }
            if (listeners.size === 0 && socket) {
                socket.close();
                socket = null;
                ready = false;
            }
        };
    };
    const send = (channel, payload) => {
        if (!ready)
            return;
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
