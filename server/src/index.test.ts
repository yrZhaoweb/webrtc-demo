import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoRequestHandler,
  createDemoServer,
  resolveNonNegativeInteger,
  resolvePort,
} from "./index";

describe("demo server entry", () => {
  it("falls back to the default port when input is invalid", () => {
    expect(resolvePort(undefined)).toBe(8080);
    expect(resolvePort("invalid")).toBe(8080);
    expect(resolvePort("9123")).toBe(9123);
  });

  it("creates a closeable demo server", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      return undefined as never;
    }) as typeof process.exit);

    const { wss, close, disposeHandlers } = createDemoServer({ noServer: true });

    expect(wss.options.noServer).toBe(true);

    await close();
    disposeHandlers();
    exitSpy.mockRestore();
  });

  it("exposes server health over HTTP", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      return undefined as never;
    }) as typeof process.exit);

    const { httpServer, close, disposeHandlers } = createDemoServer(0);
    expect(httpServer).toBeDefined();

    await new Promise<void>((resolve) => {
      httpServer!.once("listening", resolve);
    });

    const address = httpServer!.address();
    expect(address).toBeTruthy();
    expect(typeof address).not.toBe("string");

    const response = await fetch(`http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}/health`);
    const health = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(health).toEqual(
      expect.objectContaining({
        connections: 0,
        rooms: 0,
        storage: "memory",
        roomTimeout: 300000,
      }),
    );
    expect(typeof health.uptime).toBe("number");

    await close();
    disposeHandlers();
    exitSpy.mockRestore();
  });

  it("exposes rooms over HTTP", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      return undefined as never;
    }) as typeof process.exit);

    const { httpServer, close, disposeHandlers } = createDemoServer(0);
    expect(httpServer).toBeDefined();

    await new Promise<void>((resolve) => {
      httpServer!.once("listening", resolve);
    });

    const address = httpServer!.address();
    expect(address).toBeTruthy();
    expect(typeof address).not.toBe("string");

    const response = await fetch(`http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}/rooms`);
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      rooms: [],
    });

    await close();
    disposeHandlers();
    exitSpy.mockRestore();
  });

  it("exposes server metrics over HTTP", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      return undefined as never;
    }) as typeof process.exit);

    const { httpServer, close, disposeHandlers } = createDemoServer(0);
    expect(httpServer).toBeDefined();

    await new Promise<void>((resolve) => {
      httpServer!.once("listening", resolve);
    });

    const address = httpServer!.address();
    expect(address).toBeTruthy();
    expect(typeof address).not.toBe("string");

    const response = await fetch(`http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}/metrics`);
    const metrics = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(metrics).toEqual(
      expect.objectContaining({
        connections: 0,
        rooms: 0,
        participants: 0,
        pendingDisconnects: 0,
        storage: "memory",
        maxMessageSize: 262144,
      }),
    );

    await close();
    disposeHandlers();
    exitSpy.mockRestore();
  });

  it("enforces security headers, safe Host parsing, 204 empty OPTIONS, non-negative timeouts, and ADMIN_TOKEN auth", async () => {
    expect(resolveNonNegativeInteger("0", 300000)).toBe(0);
    expect(resolveNonNegativeInteger("-1", 300000)).toBe(300000);

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      return undefined as never;
    }) as typeof process.exit);

    const { avesServer, httpServer, close, disposeHandlers } = createDemoServer(0);
    await new Promise<void>((resolve) => {
      httpServer!.once("listening", resolve);
    });
    const address = httpServer!.address();
    const port = address && typeof address !== "string" ? address.port : 0;

    // Security headers and non-wildcard CORS on local origin
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("x-frame-options")).toBe("DENY");
    expect(healthRes.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );

    // Untrusted origin does NOT receive Access-Control-Allow-Origin
    const evilCors = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilCors.headers.get("access-control-allow-origin")).toBeNull();

    // OPTIONS 204 returns empty body
    const optRes = await fetch(`http://127.0.0.1:${port}/health`, {
      method: "OPTIONS",
    });
    expect(optRes.status).toBe(204);
    expect(await optRes.text()).toBe("");

    // ADMIN_TOKEN protects /metrics and /rooms with constant-time Bearer auth
    const adminToken = "demo-admin-token-super-secret-2026-0001";
    const protectedHandler = createDemoRequestHandler(avesServer, { adminToken });
    const mockRes = () => {
      let status = 0;
      let body = "";
      return {
        writeHead: (code: number) => {
          status = code;
        },
        end: (chunk?: string) => {
          body = chunk ?? "";
        },
        get status() {
          return status;
        },
        get body() {
          return body;
        },
      };
    };

    const unauthRes = mockRes();
    protectedHandler(
      { method: "GET", url: "/metrics", headers: { host: "bad:host:999" }, socket: { remoteAddress: "127.0.0.1" } } as never,
      unauthRes as never,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(unauthRes.status).toBe(401);

    const authRes = mockRes();
    protectedHandler(
      {
        method: "GET",
        url: "/metrics",
        headers: { authorization: `Bearer ${adminToken}` },
        socket: { remoteAddress: "127.0.0.1" },
      } as never,
      authRes as never,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(authRes.status).toBe(200);

    await close();
    disposeHandlers();
    exitSpy.mockRestore();
  });
});
