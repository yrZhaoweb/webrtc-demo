import { WebSocketServer, WebSocket, type ServerOptions } from "ws";
import { pathToFileURL } from "url";
import * as crypto from "crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { AvesServer } from "@yrzhao/aves-node";

const DEFAULT_PORT = 8080;
const DEFAULT_ROOM_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_MESSAGE_SIZE = 256 * 1024;
const DEFAULT_RATE_LIMIT_MAX_TOKENS = 120;
const DEFAULT_RATE_LIMIT_REFILL_RATE = 30;
const DEFAULT_MAX_CONNECTIONS = 500;
const DEFAULT_MAX_ROOMS = 200;
const HTTP_CACHE_TTL_MS = 2_000;
const HTTP_RATE_LIMIT_WINDOW_MS = 10_000;
const HTTP_RATE_LIMIT_MAX_REQUESTS = 120;
const MIN_ADMIN_TOKEN_LENGTH = 24;

export function resolvePort(portValue: string | undefined = process.env.PORT): number {
  const parsed = Number.parseInt(portValue ?? "", 10);
  return Number.isFinite(parsed) ? parsed : DEFAULT_PORT;
}

function resolvePositiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveNonNegativeInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolveAllowedCorsOrigin(
  requestOrigin: string | undefined,
  configuredOrigins: string[],
): string | null {
  if (!requestOrigin) {
    return null;
  }
  if (configuredOrigins.length > 0) {
    return configuredOrigins.includes(requestOrigin) ? requestOrigin : null;
  }
  // Default development policy: allow localhost / 127.0.0.1 origins only (never wildcard `*`).
  try {
    const parsed = new URL(requestOrigin);
    if (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1"
    ) {
      return requestOrigin;
    }
  } catch {
    return null;
  }
  return null;
}

function buildSecurityHeaders(
  request: IncomingMessage,
  configuredCorsOrigins: string[],
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  };

  const origin =
    typeof request.headers.origin === "string"
      ? request.headers.origin
      : undefined;
  const allowedOrigin = resolveAllowedCorsOrigin(origin, configuredCorsOrigins);
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
    headers["Vary"] = "Origin";
    headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
  }

  return headers;
}

function writeJson(
  request: IncomingMessage,
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  configuredCorsOrigins: string[] = [],
): void {
  const headers = buildSecurityHeaders(request, configuredCorsOrigins);
  if (statusCode === 204) {
    response.writeHead(204, headers);
    response.end();
    return;
  }
  response.writeHead(statusCode, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

function verifyBearerToken(
  request: IncomingMessage,
  expectedToken: string,
): boolean {
  if (expectedToken.length < MIN_ADMIN_TOKEN_LENGTH) {
    return false;
  }
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return false;
  }
  const provided = header.slice(7).trim();
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expectedToken).digest();
  return crypto.timingSafeEqual(a, b);
}

export interface DemoHandlerOptions {
  corsOrigins?: string[];
  adminToken?: string;
}

export function createDemoRequestHandler(
  avesServer: AvesServer,
  handlerOptions: DemoHandlerOptions = {},
): (request: IncomingMessage, response: ServerResponse) => void {
  const configuredCorsOrigins =
    handlerOptions.corsOrigins ??
    (process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : []);
  const adminToken =
    handlerOptions.adminToken ?? process.env.ADMIN_TOKEN ?? "";

  // Short-TTL cache to prevent repeated HTTP polling from amplifying storage scans.
  let metricsCache: { expiresAt: number; data: unknown } | null = null;
  let roomsCache: { expiresAt: number; data: unknown } | null = null;

  // Lightweight per-IP sliding window HTTP rate limiter.
  const httpCounters = new Map<string, { count: number; resetAt: number }>();

  const checkHttpRateLimit = (request: IncomingMessage): boolean => {
    const ip = request.socket?.remoteAddress || "local";
    const now = Date.now();
    const existing = httpCounters.get(ip);
    if (!existing || now >= existing.resetAt) {
      if (httpCounters.size > 10_000) {
        httpCounters.clear();
      }
      httpCounters.set(ip, { count: 1, resetAt: now + HTTP_RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (existing.count >= HTTP_RATE_LIMIT_MAX_REQUESTS) {
      return false;
    }
    existing.count += 1;
    return true;
  };

  return (request, response) => {
    if (request.method === "OPTIONS") {
      writeJson(request, response, 204, null, configuredCorsOrigins);
      return;
    }

    if (!checkHttpRateLimit(request)) {
      writeJson(
        request,
        response,
        429,
        { error: "Too many requests" },
        configuredCorsOrigins,
      );
      return;
    }

    // Parse request URL against a constant origin — never trust client Host headers.
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      writeJson(
        request,
        response,
        400,
        { error: "Invalid request URL" },
        configuredCorsOrigins,
      );
      return;
    }

    void (async () => {
      try {
        if (url.pathname === "/health") {
          writeJson(
            request,
            response,
            200,
            await avesServer.getHealth(),
            configuredCorsOrigins,
          );
          return;
        }

        if (url.pathname === "/metrics") {
          if (adminToken && !verifyBearerToken(request, adminToken)) {
            writeJson(
              request,
              response,
              401,
              { error: "Unauthorized" },
              configuredCorsOrigins,
            );
            return;
          }
          const now = Date.now();
          if (!metricsCache || now >= metricsCache.expiresAt) {
            metricsCache = {
              expiresAt: now + HTTP_CACHE_TTL_MS,
              data: await avesServer.getMetrics(),
            };
          }
          writeJson(request, response, 200, metricsCache.data, configuredCorsOrigins);
          return;
        }

        if (url.pathname === "/rooms") {
          if (adminToken && !verifyBearerToken(request, adminToken)) {
            writeJson(
              request,
              response,
              401,
              { error: "Unauthorized" },
              configuredCorsOrigins,
            );
            return;
          }
          const now = Date.now();
          if (!roomsCache || now >= roomsCache.expiresAt) {
            const allRooms = await avesServer.getAllRooms();
            roomsCache = {
              expiresAt: now + HTTP_CACHE_TTL_MS,
              data: {
                rooms: allRooms.map((room) => ({
                  id: room.id,
                  name: room.name,
                  maxCapacity: room.maxCapacity,
                  hasPassword: room.hasPassword,
                  participantCount: room.participantCount,
                  createdAt: room.createdAt,
                })),
              },
            };
          }
          writeJson(request, response, 200, roomsCache.data, configuredCorsOrigins);
          return;
        }

        writeJson(
          request,
          response,
          200,
          {
            name: "webrtc-demo-server",
            status: "ok",
            endpoints: ["/health", "/metrics", "/rooms"],
          },
          configuredCorsOrigins,
        );
      } catch (error) {
        if (process.env.DEBUG === "true") {
          console.error("❌ HTTP handler error:", error);
        }
        writeJson(
          request,
          response,
          500,
          { error: "Internal server error" },
          configuredCorsOrigins,
        );
      }
    })();
  };
}

function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  return new Promise((resolve, reject) => {
    wss.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export function registerProcessHandlers(
  close: () => Promise<void>,
  exit: (code: number) => void = process.exit,
): () => void {
  let shuttingDown = false;

  const uncaughtExceptionHandler = (error: Error) => {
    console.error("❌ Uncaught Exception:", error);
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void close()
      .catch(() => {})
      .finally(() => exit(1));
  };

  const unhandledRejectionHandler = (reason: unknown, promise: Promise<unknown>) => {
    console.error("❌ Unhandled Rejection at:", promise, "reason:", reason);
  };

  const createSignalHandler = (signal: "SIGTERM" | "SIGINT") => async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`${signal} signal received: closing demo server`);
    await close();
    console.log("Demo server closed");
    exit(0);
  };

  const sigtermHandler = createSignalHandler("SIGTERM");
  const sigintHandler = createSignalHandler("SIGINT");

  process.on("uncaughtException", uncaughtExceptionHandler);
  process.on("unhandledRejection", unhandledRejectionHandler);
  process.on("SIGTERM", sigtermHandler);
  process.on("SIGINT", sigintHandler);

  return () => {
    process.off("uncaughtException", uncaughtExceptionHandler);
    process.off("unhandledRejection", unhandledRejectionHandler);
    process.off("SIGTERM", sigtermHandler);
    process.off("SIGINT", sigintHandler);
  };
}

export function createDemoServer(
  portOrOptions: number | ServerOptions = resolvePort(),
): {
  avesServer: AvesServer;
  wss: WebSocketServer;
  httpServer?: ReturnType<typeof createServer>;
  close: () => Promise<void>;
  disposeHandlers: () => void;
} {
  const options =
    typeof portOrOptions === "number" ? { port: portOrOptions } : portOrOptions;
  const debug = process.env.DEBUG === "true";
  const maxMessageSize = resolvePositiveInteger(
    process.env.MAX_MESSAGE_SIZE,
    DEFAULT_MAX_MESSAGE_SIZE,
  );
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;

  const avesServer = new AvesServer({
    debug,
    trustProxy: process.env.TRUST_PROXY === "true",
    trustedProxyHops: process.env.TRUSTED_PROXY_HOPS
      ? resolvePositiveInteger(process.env.TRUSTED_PROXY_HOPS, 1)
      : undefined,
    allowedOrigins,
    maxConnections: resolveNonNegativeInteger(
      process.env.MAX_CONNECTIONS,
      DEFAULT_MAX_CONNECTIONS,
    ),
    maxRooms: resolveNonNegativeInteger(
      process.env.MAX_ROOMS,
      DEFAULT_MAX_ROOMS,
    ),
    heartbeatIntervalMs:
      process.env.HEARTBEAT_INTERVAL_MS !== undefined
        ? resolveNonNegativeInteger(process.env.HEARTBEAT_INTERVAL_MS, 0)
        : 30_000,
    roomTimeout: resolveNonNegativeInteger(
      process.env.ROOM_TIMEOUT_MS,
      DEFAULT_ROOM_TIMEOUT_MS,
    ),
    maxMessageSize,
    rateLimit: {
      maxTokens: resolvePositiveInteger(
        process.env.RATE_LIMIT_MAX_TOKENS,
        DEFAULT_RATE_LIMIT_MAX_TOKENS,
      ),
      refillRate: resolvePositiveInteger(
        process.env.RATE_LIMIT_REFILL_RATE,
        DEFAULT_RATE_LIMIT_REFILL_RATE,
      ),
    },
  });
  const requestHandler = createDemoRequestHandler(avesServer);
  const httpServer =
    "port" in options && typeof options.port === "number"
      ? createServer(requestHandler)
      : undefined;
  if (httpServer) {
    httpServer.headersTimeout = 10_000;
    httpServer.requestTimeout = 15_000;
    httpServer.keepAliveTimeout = 5_000;
  }

  const wss = httpServer
    ? new WebSocketServer({ server: httpServer, maxPayload: maxMessageSize })
    : new WebSocketServer({ ...options, maxPayload: maxMessageSize });

  const close = async () => {
    await avesServer.close();
    await closeWebSocketServer(wss);
    if (httpServer) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
  const disposeHandlers = registerProcessHandlers(close);

  if ("port" in options && typeof options.port === "number") {
    httpServer?.listen(options.port);
    console.log(`WebSocket server started on port ${options.port}`);
  } else {
    console.log("WebSocket server created without binding a port");
  }

  wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
    if (debug) {
      console.log("✅ New client connected");
    }
    avesServer.handleConnection(socket, req);

    socket.on("close", () => {
      if (debug) {
        console.log("👋 Client disconnected");
      }
    });

    socket.on("error", (error) => {
      if (debug) {
        console.error("❌ WebSocket error:", error);
      }
    });
  });

  wss.on("error", (error) => {
    console.error("❌ WebSocket Server error:", error);
  });

  console.log("🚀 Server is ready to accept connections");

  return {
    avesServer,
    wss,
    httpServer,
    close,
    disposeHandlers,
  };
}

const isDirectExecution =
  typeof process !== "undefined" &&
  !!process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  createDemoServer(resolvePort());
}
