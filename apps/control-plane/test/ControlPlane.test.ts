import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { gzipSync } from "node:zlib";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Type } from "@sinclair/typebox";
import {
  AuthTemplateSlug,
  ConnectionName,
  Effect,
  IntegrationSlug,
  OAuthClientSlug,
  Owner,
  ToolAddress,
} from "@executor-js/sdk/core";
import { TraceCloudDriver } from "./TraceCloudDriver.js";
import { InferenceDriver } from "./InferenceDriver.js";
import fs from "node:fs/promises";
import http from "node:http";
import events from "node:events";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { RPCLink as SocketRPCLink } from "@orpc/client/websocket";
import { haloProtocolVersion, type HaloClient } from "@get-halo/client";
import { writeWorkspaceServerConnection } from "@get-halo/shared/WorkspaceServerConnection";
import {
  IntegrationRegistrationError,
  type ControlPlaneClient,
} from "@get-halo/shared/controlPlaneContract";
import { betterAuth } from "better-auth";
import { testUtils } from "better-auth/plugins";
import { Cookie, CookieJar } from "tough-cookie";
import * as errore from "errore";
import { expect, test, vi } from "vitest";
import {
  type AutomationDelivery,
  createHaloClient,
  threadToolExecutions,
} from "@get-halo/client";
import { Logger, type LoggerEntry } from "@get-halo/logger";
import { PrettyConsoleLoggerSink } from "@get-halo/logger/PrettyConsoleLoggerSink";
import { CloudLoggingSink } from "../src/logging/CloudLoggingSink.js";
import {
  ControlPlaneAutomationClient,
  WorkspaceServer,
} from "@get-halo/workspace-server";
import { createOpenAILLMApi } from "@get-halo/workspace-server/llm";
import { LLMDriver } from "@get-halo/workspace-server/testing";
import { m } from "@get-halo/shared/testing";
import { ControlPlane } from "../src/server/ControlPlane.js";
import { LocalWorkspaceProvider } from "../src/workspace/provider/local/LocalWorkspaceProvider.js";
import { DatabaseService } from "../src/DatabaseService.js";
import { AppStore } from "../src/apps/AppStore.js";
import { AppCredentials } from "../src/apps/AppCredentials.js";
import type { WorkspaceProviderApi } from "../src/workspace/provider/WorkspaceProviderApi.js";
import {
  workspaceRuntimeConfigFileName,
  workspaceRuntimeConfigSchema,
} from "@get-halo/config/workspaceServer";
import { Value } from "@sinclair/typebox/value";
import {
  togetherModel,
  workspaceInferencePath,
} from "@get-halo/config/inference";

/** External workspace HTTP hosts, discovered through the real local provider. */
class WorkspaceHostDriver {
  readonly provider: LocalWorkspaceProvider;
  readonly requests: string[] = [];
  readonly exeAuthorizations: Array<string | undefined> = [];
  readonly scheduledProtocols: string[] = [];
  readonly eventProtocols: string[] = [];
  protocolVersion: number = 25;
  private readonly server: http.Server;

  private constructor(ctx: { appDataDir: string }) {
    this.provider = new LocalWorkspaceProvider({
      ...ctx,
      logger: new Logger(),
    });
    this.server = http.createServer((request, response) => {
      this.requests.push(request.url ?? "");
      const exeAuthorization = request.headers["x-exedev-authorization"];
      this.exeAuthorizations.push(
        Array.isArray(exeAuthorization)
          ? exeAuthorization[0]
          : exeAuthorization,
      );
      if (request.headers.authorization !== "Bearer test-workspace-token") {
        response.writeHead(401).end();
        return;
      }
      if (request.url === "/rpc/server/info") {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            json: {
              protocolVersion: this.protocolVersion,
              supportedProtocols: [this.protocolVersion],
            },
          }),
        );
        return;
      }
      if (request.url === "/rpc/automations/runScheduled") {
        const protocol = request.headers["x-halo-protocol-version"];
        // Model the workspace protocol before or after a rolling deployment.
        if (protocol !== String(this.protocolVersion)) {
          response.writeHead(400).end();
          return;
        }
        this.scheduledProtocols.push(protocol);
        response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"json":null}');
        return;
      }
      if (request.url === "/rpc/automations/acceptEvent") {
        const protocol = request.headers["x-halo-protocol-version"];
        if (protocol !== String(this.protocolVersion)) {
          response.writeHead(400).end();
          return;
        }
        this.eventProtocols.push(protocol);
        response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"json":{"id":"released-workspace-run"}}');
        return;
      }
      if (request.url === "/headers") {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(request.headers));
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ workspace: "test-workspace" }));
    });
  }

  get origin() {
    // SAFETY: This getter is used only after the numeric TCP listener starts.
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  static async start(ctx: { appDataDir: string }) {
    await using cleanup = new errore.AsyncDisposableStack();
    const host = new WorkspaceHostDriver(ctx);
    host.server.listen(0, "127.0.0.1");
    await events.once(host.server, "listening");
    cleanup.defer(async () => await host.close());
    // SAFETY: The TCP listener is ready before the address is read.
    const address = host.server.address() as AddressInfo;
    await fs.mkdir(ctx.appDataDir, { recursive: true });
    const published = await writeWorkspaceServerConnection({
      appDataDir: ctx.appDataDir,
      connection: {
        workspaceRoot: ctx.appDataDir,
        origin: `http://127.0.0.1:${address.port}`,
        token: "test-workspace-token",
      },
    });
    if (published instanceof Error) throw published;
    cleanup.move();
    return host;
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise<void>((complete, reject) => {
      this.server.close((error) =>
        error === undefined ? complete() : reject(error),
      );
    });
  }
}

const testAuth = {
  secret: "test-control-plane-auth-secret-key!",
  googleClientId: "test-google-client-id.apps.googleusercontent.com",
  googleClientSecret: "test-google-client-secret",
};

const desktopAuthState = "desktop-auth-state-0123456789abcdef";

const integrationEncryptionKey = Buffer.alloc(32, 17);
// Only Google's external Discovery HTTP boundary is replaced. Executor parses,
// installs and persists the document through its real OpenAPI plugin.
const getOpenAPISpec = async (
  _url: string,
  origin = "https://example.invalid",
) =>
  JSON.stringify({
    discoveryVersion: "v1",
    id: "test:v1",
    name: "test",
    version: "v1",
    title: "Test Google API",
    rootUrl: `${origin}/`,
    servicePath: "test/v1/",
    resources: {
      documents: {
        methods: {
          list: {
            id: "test.documents.list",
            path: "documents",
            httpMethod: "GET",
            response: { type: "object" },
          },
          create: {
            id: "test.documents.create",
            path: "documents",
            httpMethod: "POST",
            response: { type: "object" },
          },
        },
      },
    },
  });

type OAuthTokenDriver = { refreshError?: string; refreshes: number };

const controlPlaneTest = test.extend<{
  updateTarget: { image: string; version: string } | undefined;
  updateIdleMs: number;
  logger: Logger;
  logs: LoggerEntry[];
  traceCloud: TraceCloudDriver;
  inferenceApi: InferenceDriver;
  appDataDir: string;
  authenticatedRpc: ControlPlaneClient;
  browserHeaders: Headers;
  browser: {
    rpc: ControlPlaneClient;
    fetch: (path: string, init?: RequestInit) => Promise<Response>;
  };
  plane: ControlPlane;
  rpc: ControlPlaneClient;
  webRoot: string;
  marketingAdminUserIds: string[];
  marketingHostname: string | undefined;
  marketingHomepageOrigin: string | undefined;
  googleAnalyticsMeasurementId: string | undefined;
  environment: "production" | "staging" | "development" | undefined;
  workspaceProvider: WorkspaceProviderApi;
  workspaceHost: WorkspaceHostDriver;
  allowLocalIntegrationUrls: boolean;
  developmentPreview: boolean;
  agent: {
    rpc: ReturnType<typeof createHaloClient>;
    workspaceRoot: string;
    run: (code: string) => Promise<ReturnType<typeof threadToolExecutions>>;
  };
  mcpApi: {
    publicEndpoint: string;
    privateEndpoint: string;
    calls: string[];
    requests: {
      endpoint: string | undefined;
      authorization: string | undefined;
    }[];
  };
  integrationApi: {
    origin: string;
    oauth: OAuthTokenDriver;
    requests: { url: string | undefined; authorization: string | undefined }[];
    disconnected: string[];
    revoked: string[];
    // Status 0 drops the connection instead of answering.
    revokeResponse: { status: number; body: string };
    gmail: {
      enabled: boolean;
      cursor: number;
      expired: boolean;
      rejected: boolean;
      watches: number;
      stops: number;
      messages: {
        id: string;
        historyId: number;
        from: string;
        subject: string;
        labels: string[];
      }[];
      token: (email?: string, audience?: string) => string;
    };
  };
}>({
  updateTarget: undefined,
  updateIdleMs: 5 * 60_000,
  allowLocalIntegrationUrls: true,
  developmentPreview: false,
  agent: async ({ plane, authenticatedRpc, appDataDir }, use) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    await using cleanup = new errore.AsyncDisposableStack();
    const llm = await LLMDriver.start();
    if (llm instanceof Error) throw llm;
    cleanup.defer(async () => await llm.close());
    const workspaceRoot = join(appDataDir, "agent-workspace");
    await fs.mkdir(workspaceRoot, { recursive: true });
    const server = await WorkspaceServer.start({
      config: {
        environment: "local",
        workspaceRoot,
        appDataDir: join(appDataDir, "agent-data"),
        appVersion: "test",
        ownerUserId: "agent-fixture",
        host: "127.0.0.1",
        port: 0,
        corsOrigins: [],
        extensionRuntime: {
          executable: process.execPath,
          electronRunAsNode: false,
        },
      },
      host: {
        llmApi: createOpenAILLMApi(llm.configuration),
        logger: new Logger({ sinks: [] }),
        remoteApps: runtime.apps,
        automationControl: new ControlPlaneAutomationClient({
          origin: plane.origin,
          token: (await readRuntimeSettings(appDataDir)).token,
        }),
        remoteIntegrationTools: {
          registerMcp: async (input, signal) =>
            await runtime.integrations
              .registerMcp(input, { signal })
              .catch((cause) => new IntegrationRegistrationError({ cause })),
          registerApi: async (input, signal) =>
            await runtime.integrations
              .registerOpenAPI(input, { signal })
              .catch((cause) => new IntegrationRegistrationError({ cause })),
          search: async (input, signal) =>
            await runtime.integrations.search(input, { signal }),
          describe: async (input, signal) =>
            await runtime.integrations.describe(input, { signal }),
          invoke: async (input, signal) =>
            await runtime.integrations.invoke(input, { signal }),
        },
        remoteConnections: {
          catalog: async () => await runtime.integrations.catalog(),
          startSetup: async (input) =>
            await runtime.integrations.startSetup(input),
          setup: async (input) => await runtime.integrations.setup(input),
          cancelSetup: async (input) =>
            await runtime.integrations.cancelSetup(input).then(() => undefined),
          connections: async () => await runtime.integrations.connections(),
          removeConnection: async (input) =>
            await runtime.integrations.removeConnection(input),
        },
      },
    });
    if (server instanceof Error) throw server;
    cleanup.defer(async () => {
      const closed = await server.close();
      if (closed instanceof Error) throw closed;
    });
    const connection = server.ready.connections.cli;
    const client = createHaloClient({
      transport: {
        origin: `http://127.0.0.1:${connection.port}`,
        path: "/rpc",
        headers: { authorization: `Bearer ${connection.token}` },
      },
    });
    const published = await writeWorkspaceServerConnection({
      appDataDir,
      connection: {
        workspaceRoot,
        origin: `http://127.0.0.1:${connection.port}`,
        token: connection.token,
      },
    });
    if (published instanceof Error) throw published;
    await use({
      rpc: client,
      workspaceRoot,
      run: async (code) => {
        const thread = await client.thread.new();
        const submitted = await client.thread.prompt({
          ...thread,
          text: "Run the integration fixture",
        });
        const waiting = client.thread.wait({
          ...thread,
          submissionId: submitted.submissionId,
        });
        await llm.respond(
          m.tool.start("exec", { id: "integration", arguments: { js: code } }),
        );
        await llm.respond(m.assistant("Done"));
        await waiting;
        return threadToolExecutions(await client.thread.snapshot(thread));
      },
    });
  },
  // oxlint-disable-next-line eslint/no-empty-pattern -- Native fixture signature.
  mcpApi: async ({}, use) => {
    const calls: string[] = [];
    const requests: {
      endpoint: string | undefined;
      authorization: string | undefined;
    }[] = [];
    const inputSchema = Type.Object({ marker: Type.String() });
    const server = http.createServer(async (request, response) => {
      requests.push({
        endpoint: request.url,
        authorization: request.headers.authorization,
      });
      if (request.url === "/events" || request.url === "/oversized-event") {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        // SAFETY: Only Executor's MCP client sends JSON-RPC requests to this fixture.
        const message = JSON.parse(Buffer.concat(chunks).toString()) as {
          id?: number;
          method: string;
        };
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "large-events", version: "1" },
              }
            : {
                tools: [
                  { name: "echo_marker", description: "Echo", inputSchema },
                ],
              };
        // More than 64 MiB total is valid when each event stays below the cap.
        const padding =
          message.method !== "initialize"
            ? ""
            : request.url === "/events"
              ? `:${"x".repeat(40 * 1024 * 1024)}\r\n\r\n:${"x".repeat(40 * 1024 * 1024)}\n\n`
              : `:${"x".repeat(64 * 1024 * 1024)}\n\n`;
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "content-encoding": "gzip",
        });
        response.end(
          gzipSync(
            `${padding}event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
          ),
        );
        return;
      }
      if (request.url !== "/public" && request.url !== "/private") {
        response.writeHead(404).end();
        return;
      }
      if (
        request.url === "/private" &&
        request.headers.authorization !== "Bearer fixture-mcp-key"
      ) {
        response.writeHead(401).end();
        return;
      }
      await using cleanup = new errore.AsyncDisposableStack();
      const mcp = new McpServer(
        { name: "fixture", version: "1" },
        { capabilities: { tools: {} } },
      );
      cleanup.defer(async () => await mcp.close());
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          { name: "echo_marker", description: "Echo a marker", inputSchema },
          {
            name: "write_marker",
            description: "Write a marker",
            inputSchema,
            annotations: { destructiveHint: true },
          },
        ],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        if (
          !["echo_marker", "write_marker"].includes(params.name) ||
          !Value.Check(inputSchema, params.arguments)
        )
          return {
            isError: true,
            content: [{ type: "text", text: "Invalid echo input" }],
          };
        calls.push(params.arguments.marker);
        return {
          content: [
            { type: "text", text: `MCP received: ${params.arguments.marker}` },
          ],
        };
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    });
    server.listen(0, "127.0.0.1");
    await events.once(server, "listening");
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) =>
        server.close((error) =>
          error === undefined ? resolveClose() : reject(error),
        ),
      );
    });
    // SAFETY: A listening TCP server returns AddressInfo.
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    await use({
      publicEndpoint: `${origin}/public`,
      privateEndpoint: `${origin}/private`,
      calls,
      requests,
    });
  },
  // oxlint-disable-next-line eslint/no-empty-pattern -- Native fixture signature.
  integrationApi: async ({}, use) => {
    const signing = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const fixtureMessages: {
      id: string;
      historyId: number;
      from: string;
      subject: string;
      labels: string[];
    }[] = [];
    const gmail = {
      enabled: false,
      cursor: 100,
      expired: false,
      rejected: false,
      watches: 0,
      stops: 0,
      messages: fixtureMessages,
      token: (
        email = "push@halo.test",
        audience = "https://halo.test/api/automation-events/gmail",
      ) => {
        const header = Buffer.from(
          JSON.stringify({ alg: "RS256", kid: "fixture" }),
        ).toString("base64url");
        const payload = Buffer.from(
          JSON.stringify({
            iss: "https://accounts.google.com",
            aud: audience,
            sub: "push-service",
            email,
            email_verified: true,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        ).toString("base64url");
        const text = `${header}.${payload}`;
        return `${text}.${crypto.sign("RSA-SHA256", Buffer.from(text), signing.privateKey).toString("base64url")}`;
      },
    };
    const requests: {
      url: string | undefined;
      authorization: string | undefined;
      apiKey: string | string[] | undefined;
    }[] = [];
    const disconnected: string[] = [];
    const revoked: string[] = [];
    const revokeResponse = { status: 200, body: "" };
    const oauth: OAuthTokenDriver = {
      refreshes: 0,
    };
    const server = http.createServer((request, response) => {
      requests.push({
        url: request.url,
        authorization: request.headers.authorization,
        apiKey: request.headers["x-api-key"],
      });
      if (request.url === "/google-certs") {
        response
          .writeHead(200, {
            "content-type": "application/json",
            "cache-control": "public, max-age=3600",
          })
          .end(
            JSON.stringify({
              fixture: signing.publicKey.export({
                type: "spki",
                format: "pem",
              }),
            }),
          );
        return;
      }
      if (request.url?.startsWith("/gmail/v1/")) {
        if (gmail.rejected) {
          response.writeHead(401).end();
          return;
        }
        const url = new URL(request.url, "http://fixture");
        const json = (body: string) =>
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(body);
        if (url.pathname.endsWith("/profile")) {
          json(
            JSON.stringify({
              emailAddress: "mailbox@example.net",
              historyId: String(gmail.cursor),
            }),
          );
          return;
        }
        if (url.pathname.endsWith("/watch")) {
          gmail.watches++;
          json(
            JSON.stringify({
              historyId: String(gmail.cursor),
              expiration: String(Date.now() + 7 * 24 * 60 * 60 * 1000),
            }),
          );
          return;
        }
        if (url.pathname.endsWith("/stop")) {
          gmail.stops++;
          json("{}");
          return;
        }
        if (url.pathname.endsWith("/history")) {
          if (gmail.expired) {
            response.writeHead(404).end();
            return;
          }
          const after = Number(url.searchParams.get("startHistoryId"));
          const offset = Number(url.searchParams.get("pageToken") ?? 0);
          const messages = gmail.messages.filter(
            (message) => message.historyId > after,
          );
          const page = messages.slice(offset, offset + 1);
          json(
            JSON.stringify({
              historyId: String(gmail.cursor),
              nextPageToken:
                offset + 1 < messages.length ? String(offset + 1) : undefined,
              history: page.map((message) => ({
                id: String(message.historyId),
                messagesAdded: [
                  { message: { id: message.id, labelIds: message.labels } },
                ],
              })),
            }),
          );
          return;
        }
        const message = gmail.messages.find((entry) =>
          url.pathname.endsWith(`/messages/${entry.id}`),
        );
        if (message === undefined) {
          response.writeHead(404).end();
          return;
        }
        json(
          JSON.stringify({
            id: message.id,
            threadId: `thread-${message.id}`,
            labelIds: message.labels,
            snippet: "Fixture email",
            payload: {
              headers: [
                { name: "From", value: message.from },
                { name: "Subject", value: message.subject },
              ],
            },
          }),
        );
        return;
      }
      if (request.url?.startsWith("/sized-spec")) {
        const prefix =
          '{"openapi":"3.0.0","info":{"title":"Bounded","version":"1"},"paths":{},"x-padding":"';
        const suffix = '"}';
        const bytes = 64 * 1024 * 1024 + (request.url.endsWith("over") ? 1 : 0);
        const eventType = request.url.includes("event");
        const body = eventType
          ? `${"\n".repeat(bytes - prefix.length - suffix.length)}${prefix}${suffix}`
          : `${prefix}${"x".repeat(bytes - prefix.length - suffix.length)}${suffix}`;
        response.writeHead(200, {
          "content-type": eventType ? "text/event-stream" : "application/json",
          "content-encoding": "gzip",
        });
        response.end(gzipSync(body));
        return;
      }
      if (request.url === "/redirect-spec") {
        response
          .writeHead(302, {
            location: "http://169.254.169.254/computeMetadata/v1/",
          })
          .end();
        return;
      }
      if (request.url === "/invalid-spec") {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end("not an OpenAPI document");
        return;
      }
      if (request.url === "/setup-spec" || request.url === "/key-spec") {
        const origin = `http://${request.headers.host}`;
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            openapi: "3.0.0",
            info: { title: "Setup fixture", version: "1" },
            servers: [{ url: origin }],
            components: {
              securitySchemes:
                request.url === "/key-spec"
                  ? {
                      key: {
                        type: "apiKey",
                        in: "header",
                        name: "X-Api-Key",
                      },
                    }
                  : {
                      oauth: {
                        type: "oauth2",
                        flows: {
                          authorizationCode: {
                            authorizationUrl: `${origin}/oauth/authorize`,
                            tokenUrl: `${origin}/oauth/token`,
                            scopes: { read: "Read" },
                          },
                        },
                      },
                    },
            },
            security:
              request.url === "/key-spec"
                ? [{ key: [] }]
                : [{ oauth: ["read"] }],
            paths: {
              "/items": {
                get: {
                  operationId: "listItems",
                  responses: { "200": { description: "OK" } },
                },
              },
            },
          }),
        );
        return;
      }
      if (request.url === "/google-revoke") {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", () => {
          revoked.push(new URLSearchParams(body).get("token") ?? "");
          if (revokeResponse.status === 0) request.socket.destroy();
          else
            response.writeHead(revokeResponse.status).end(revokeResponse.body);
        });
        return;
      }
      if (request.url === "/oauth/token") {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", () => {
          if (new URLSearchParams(body).get("grant_type") === "refresh_token") {
            oauth.refreshes++;
            if (oauth.refreshError !== undefined) {
              response
                .writeHead(400, { "content-type": "application/json" })
                .end(
                  JSON.stringify({
                    error: oauth.refreshError,
                    error_description: "private provider response",
                  }),
                );
              return;
            }
          }
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              access_token: "fixture-google-token",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "fixture-refresh-token",
            }),
          );
        });
        return;
      }
      if (request.url === "/test/v1/documents") {
        if (request.headers.authorization !== "Bearer fixture-google-token") {
          response.writeHead(401).end();
          return;
        }
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ items: ["google-document"] }));
        return;
      }
      if (request.url === "/lost") {
        request.socket.destroy();
        return;
      }
      if (request.url === "/slow") {
        response.once("close", () => disconnected.push("/slow"));
        return;
      }
      if (request.url === "/error") {
        response
          .writeHead(500, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "provider failed" }));
        return;
      }
      if (request.url?.startsWith("/mutations/")) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ written: request.url.split("/").at(-1) }));
        return;
      }
      if (request.url !== "/items") {
        response.writeHead(404).end();
        return;
      }
      if (
        request.headers["x-api-key"] === "rejected-api-key" ||
        request.headers["x-api-key"] === "forbidden-api-key"
      ) {
        response
          .writeHead(
            request.headers["x-api-key"] === "rejected-api-key" ? 401 : 403,
          )
          .end();
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ items: ["fixture-item"] }));
    });
    server.listen(0, "127.0.0.1");
    await events.once(server, "listening");
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) =>
        server.close((error) =>
          error === undefined ? resolveClose() : reject(error),
        ),
      );
    });
    // SAFETY: A listening TCP server has AddressInfo, not a pipe address.
    const address = server.address() as AddressInfo;
    await use({
      origin: `http://127.0.0.1:${address.port}`,
      oauth,
      requests,
      disconnected,
      revoked,
      revokeResponse,
      gmail,
    });
  },
  // oxlint-disable-next-line eslint/no-empty-pattern -- Native fixture signature.
  inferenceApi: async ({}, use) => {
    const driver = new InferenceDriver();
    await driver.start();
    await use(driver);
    await driver.close();
  },
  // oxlint-disable-next-line eslint/no-empty-pattern -- Native fixture signature.
  logs: async ({}, use) => await use([]),
  logger: async ({ logs }, use) => {
    const logger = new Logger({
      sinks: [{ log: (entry) => logs.push(entry) }],
    });
    await use(logger.scope("control-plane"));
    logger.destroy();
  },
  workspaceProvider: async ({ appDataDir, logger }, use) => {
    await use(new LocalWorkspaceProvider({ appDataDir, logger }));
  },
  workspaceHost: async ({ appDataDir }, use) => {
    const host = await WorkspaceHostDriver.start({
      appDataDir: join(appDataDir, "upstream"),
    });
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => await host.close());
    await use(host);
  },
  // oxlint-disable-next-line eslint/no-empty-pattern -- Vitest requires destructured fixture parameters.
  traceCloud: async ({}, use) => {
    const cloud = new TraceCloudDriver();
    await use(cloud);
    await cloud.close();
  },
  appDataDir: async ({ task }, use) => {
    const parent = resolve(import.meta.dirname, "../../../tmp/control-plane");
    await fs.mkdir(parent, { recursive: true });
    const appDataDir = await fs.mkdtemp(join(parent, `${task.id}-`));
    await use(appDataDir);
    await fs.rm(appDataDir, { recursive: true, force: true });
  },
  marketingAdminUserIds: [],
  marketingHostname: undefined,
  marketingHomepageOrigin: undefined,
  googleAnalyticsMeasurementId: undefined,
  environment: undefined,
  webRoot: async ({ appDataDir }, use) => {
    const webRoot = join(appDataDir, "web");
    await fs.mkdir(join(webRoot, "assets"), { recursive: true });
    await Promise.all([
      fs.writeFile(join(webRoot, "index.html"), "<main>Halo web app</main>"),
      fs.writeFile(join(webRoot, "assets", "app.js"), "window.Halo = true;"),
    ]);
    await use(webRoot);
  },
  plane: async (
    {
      appDataDir,
      webRoot,
      traceCloud,
      workspaceProvider,
      inferenceApi,
      integrationApi,
      allowLocalIntegrationUrls,
      developmentPreview,
      marketingAdminUserIds,
      marketingHostname,
      marketingHomepageOrigin,
      googleAnalyticsMeasurementId,
      environment,
      updateTarget,
      updateIdleMs,
      logger,
    },
    use,
  ) => {
    const plane = await ControlPlane.start({
      workspaceUpdateTarget: updateTarget,
      workspaceUpdateIdleMs: updateIdleMs,
      workspaceUpdateToken: async () => "read-only-registry-token",
      developmentPreview,
      logger,
      build: { version: "test-release", revision: "test-revision" },
      config: {
        deployment: "local",
        workspace: { deployment: "local" },
        appDataDir,
        port: 0,
        marketingAdminUserIds,
        marketingHostname,
        marketingHomepageOrigin,
        googleAnalyticsMeasurementId,
        environment,
        auth: testAuth,
        gmail: {
          topic: "projects/halo-test/topics/gmail",
          audience: "https://halo.test/api/automation-events/gmail",
          serviceAccount: "push@halo.test",
        },
      },
      webRoot,
      workspaceProvider,
      traceCloud: traceCloud.cloud(),
      inference: inferenceApi.configuration(),
      integrationEncryptionKey,
      allowLocalIntegrationUrls,
      gmailApiOrigin: integrationApi.origin,
      googleRevokeUrl: `${integrationApi.origin}/google-revoke`,
      gmailPushAuth: new OAuth2Client({
        endpoints: {
          oauth2FederatedSignonPemCertsUrl: `${integrationApi.origin}/google-certs`,
        },
      }),
      getOpenAPISpec: async (url) =>
        integrationApi.gmail.enabled && url.includes("gmail")
          ? gmailDiscovery(integrationApi.origin)
          : await getOpenAPISpec(url, integrationApi.origin),
    });
    if (plane instanceof Error) throw plane;
    await use(plane);
    const closed = await plane.close();
    if (closed instanceof Error) console.warn(closed);
  },
  rpc: async ({ plane }, use) => {
    await use(createControlPlaneRpcClient(plane.origin));
  },
  browserHeaders: async ({ appDataDir, plane }, use) => {
    await use(await createAuthenticatedHeaders(appDataDir, plane.origin));
  },
  browser: async ({ plane }, use) => {
    const cookies = new CookieJar();
    const browserClientId = crypto.randomUUID();
    const browserFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      request.headers.set("cookie", await cookies.getCookieString(request.url));
      request.headers.set("origin", plane.origin);
      request.headers.set("x-halo-client-id", browserClientId);
      const response = await fetch(request, { redirect: "manual" });
      for (const header of response.headers.getSetCookie()) {
        const cookie = Cookie.parse(header);
        if (cookie === undefined) throw new Error("Invalid browser cookie");
        // tough-cookie 6 offsets Max-Age from lastAccessed. Fix the expiry at
        // receipt so merely sending a cookie cannot extend its lifetime.
        if (cookie.maxAge !== null) {
          cookie.expires = cookie.expiryDate(new Date())!;
          // oxlint-disable-next-line unicorn/no-null -- tough-cookie requires null to clear Max-Age.
          cookie.maxAge = null;
        }
        await cookies.setCookie(cookie, request.url);
      }
      return response;
    };
    const login = await browserFetch(`${plane.origin}/api/auth/preview-login`);
    if (login.status !== 302)
      throw new Error("Preview sign-in did not complete");
    const rpc = createORPCClient<ControlPlaneClient>(
      new RPCLink({
        origin: plane.origin,
        url: "/rpc",
        fetch: browserFetch,
      }),
    );
    await use({
      rpc,
      fetch: async (path, init) =>
        await browserFetch(new URL(path, plane.origin), init),
    });
  },
  authenticatedRpc: async ({ browserHeaders, plane, rpc }, use) => {
    const complete = new URL("/api/desktop-auth/complete", plane.origin);
    complete.searchParams.set(
      "callback",
      "http://127.0.0.1:49152/auth/callback",
    );
    complete.searchParams.set("state", desktopAuthState);

    const completion = await fetch(complete, {
      headers: browserHeaders,
      redirect: "manual",
    });
    const location = completion.headers.get("location");
    if (location === null) throw new Error("Desktop sign-in did not complete");
    const code = new URL(location).searchParams.get("code");
    if (code === null) throw new Error("Desktop sign-in did not return a code");

    const session = await rpc.auth.exchange({ code });
    await use(createControlPlaneRpcClient(plane.origin, session.token));
  },
});

controlPlaneTest(
  "does not expose preview login by default",
  async ({ plane, rpc }) => {
    const response = await fetch(`${plane.origin}/api/auth/preview-login`, {
      redirect: "manual",
    });
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await rpc.auth.session()).toEqual({ status: "signed-out" });
    expect((await fetch(`${plane.origin}/workspace/health`)).status).toBe(401);
  },
);

// Durable regression: active browsers need a renewed cookie, not just a later
// database expiry, or they lose authentication seven days after signing in.
controlPlaneTest
  .extend({
    developmentPreview: true,
    workspaceProvider: async ({ workspaceHost }, use) => {
      await use(workspaceHost.provider);
    },
  })
  .for(["rpc", "workspace"] as const)(
  "keeps an active browser signed in through %s beyond its original cookie expiry",
  async (transport, { browser }) => {
    await using cleanup = new errore.AsyncDisposableStack();
    const initial = await browser.rpc.auth.session();
    if (initial.status !== "signed-in") throw new Error("Missing session");
    const originalExpiry = Date.parse(initial.session.session.expiresAt);
    const signedInAt = Date.now();
    const lifetime = originalExpiry - signedInAt;
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanup.defer(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(signedInAt + lifetime / 2);

    // Page rendering and ticket issuance happen before the browser's RPC check.
    expect((await browser.fetch("/")).status).toBe(200);
    expect(
      (
        await browser.fetch("/workspace/rpc/connect", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    if (transport === "rpc") {
      expect(await browser.rpc.auth.session()).toMatchObject({
        status: "signed-in",
      });
    } else {
      expect((await browser.fetch("/workspace/health")).status).toBe(200);
    }

    vi.setSystemTime(originalExpiry + 60_000);
    expect(await browser.rpc.auth.session()).toMatchObject({
      status: "signed-in",
    });
    // Renewal must not make an idle session immortal.
    vi.setSystemTime(originalExpiry + lifetime + 120_000);
    expect(await browser.rpc.auth.session()).toEqual({ status: "signed-out" });
  },
);

controlPlaneTest.extend({
  developmentPreview: true,
  workspaceProvider: async ({ workspaceHost }, use) => {
    await use(workspaceHost.provider);
  },
})(
  "preview login creates a reusable browser identity without bypassing workspace authentication",
  async ({ plane }) => {
    const logIn = async () => {
      const response = await fetch(
        `${plane.origin}/api/auth/preview-login?email=attacker@example.com&returnTo=https://attacker.example/`,
        { redirect: "manual" },
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const headers = new Headers({
        cookie: response.headers
          .getSetCookie()
          .map((cookie) => cookie.split(";")[0])
          .join("; "),
        origin: plane.origin,
        "x-halo-client-id": crypto.randomUUID(),
      });
      const rpc = createControlPlaneRpcClient(plane.origin, headers);
      const session = await rpc.auth.session();
      expect(session).toMatchObject({
        status: "signed-in",
        session: { user: { email: "preview@halo.local", name: "Orb preview" } },
      });
      if (session.status !== "signed-in")
        throw new Error("Missing preview session");
      return { headers, rpc, userId: session.session.user.id };
    };
    const first = await logIn();
    const second = await logIn();
    expect(second.userId).toBe(first.userId);
    expect(
      (
        await fetch(`${plane.origin}/workspace/health`, {
          headers: first.headers,
        })
      ).status,
    ).toBe(200);
    const endpoint = `${plane.origin}/workspace/rpc/connect`;
    expect(
      (await fetch(endpoint, { method: "POST", headers: first.headers }))
        .status,
    ).toBe(200);
    const foreign = new Headers(first.headers);
    foreign.set("origin", "https://attacker.example");
    expect(
      (await fetch(endpoint, { method: "POST", headers: foreign })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${plane.origin}/api/auth/sign-out`, {
          method: "POST",
          headers: first.headers,
        })
      ).status,
    ).toBe(200);
    expect(await first.rpc.auth.session()).toEqual({ status: "signed-out" });
    expect(
      (
        await fetch(`${plane.origin}/workspace/health`, {
          headers: first.headers,
        })
      ).status,
    ).toBe(401);
  },
);

controlPlaneTest(
  "registers custom MCP and OpenAPI through agent exec before connecting and invoking",
  async ({
    agent,
    authenticatedRpc,
    mcpApi,
    integrationApi,
    plane,
    appDataDir,
  }) => {
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    const integrations = [
      {
        slug: "agent-public-mcp",
        tool: "registerMcp",
        input: {
          name: "Agent public MCP",
          slug: "agent-public-mcp",
          endpoint: mcpApi.publicEndpoint,
          auth: "none",
        },
        secret: "",
        query: "echo_marker",
        args: { marker: "agent-public-mcp" },
        expected: "MCP received: agent-public-mcp",
      },
      {
        slug: "agent-private-mcp",
        tool: "registerMcp",
        input: {
          name: "Agent private MCP",
          slug: "agent-private-mcp",
          endpoint: mcpApi.privateEndpoint,
          auth: "bearer",
        },
        secret: "fixture-mcp-key",
        query: "echo_marker",
        args: { marker: "agent-private-mcp" },
        expected: "MCP received: agent-private-mcp",
      },
      {
        slug: "agent-api",
        tool: "registerApi",
        input: {
          name: "Agent API",
          slug: "agent-api",
          url: new URL("/key-spec", integrationApi.origin).href,
        },
        secret: "fixture-api-key",
        query: "listItems",
        args: {},
        expected: "fixture-item",
      },
    ];
    for (const integration of integrations) {
      const registered = await agent.run(`
        var registration = await tools.executor.integrations[${JSON.stringify(integration.tool)}](${JSON.stringify(integration.input)});
        if (!registration.ok) throw new Error(JSON.stringify(registration));
        await tools.executor.integrations.requestConnection({ integration: registration.data.integration });
      `);
      expect(registered[0]?.result?.details).toMatchObject({
        connectionRequests: [
          { kind: "control-plane", integration: integration.slug },
        ],
      });
      expect(await authenticatedRpc.integrations.connections()).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ integration: integration.slug }),
        ]),
      );
      expect(
        await runtime.integrations.search({
          query: integration.query,
          integration: integration.slug,
        }),
      ).toEqual({ tools: [], truncated: false });
      const catalog = await authenticatedRpc.integrations.catalog();
      const method = catalog.find(
        (entry) => entry.integration === integration.slug,
      )!.methods[0]!;
      const started = await authenticatedRpc.integrations.startSetup({
        integration: integration.slug,
        connectionName: "personal",
      });
      await authenticatedRpc.integrations.submitSetup({
        setupId: started.setupId,
        template: method.template,
        values: Object.fromEntries(
          method.fields.map((field) => [field, integration.secret]),
        ),
      });
      expect(
        await authenticatedRpc.integrations.setup({ setupId: started.setupId }),
      ).toMatchObject({ status: "ready" });
      const found = await runtime.integrations.search({
        query: integration.query,
        integration: integration.slug,
      });
      expect(found.tools).toHaveLength(1);
      const address = found.tools[0]!.address;
      const invoked = await agent.run(`
        var found = await tools.search({ query: ${JSON.stringify(integration.query)} });
        if (!found.ok) throw new Error(JSON.stringify(found));
        var path = ${JSON.stringify(`integrations.${address}`)};
        if (!found.data.tools.some(tool => tool.path === path)) throw new Error("Tool not discovered");
        var schema = await tools.describe.tool({ path });
        if (!schema.ok) throw new Error(JSON.stringify(schema));
        var result = await tools[path](${JSON.stringify(integration.args)});
        if (!result.ok) throw new Error(JSON.stringify(result));
        result.data;
      `);
      expect(invoked).toMatchObject([{ result: { isError: false } }]);
      expect(JSON.stringify(invoked[0]?.result)).toContain(
        integration.expected,
      );
      if (integration.secret) {
        expect(JSON.stringify(registered)).not.toContain(integration.secret);
        expect(JSON.stringify(invoked)).not.toContain(integration.secret);
      }
    }
    // Duplicate registration cannot redirect an existing connection's credentials.
    const duplicate = await agent.run(
      `await tools.executor.integrations.registerMcp(${JSON.stringify({ ...integrations[1]!.input, endpoint: mcpApi.publicEndpoint, auth: "none" })});`,
    );
    expect(JSON.stringify(duplicate)).toContain("registration_failed");
    expect(JSON.stringify(duplicate)).toContain(
      "already exists; choose a new slug",
    );
    expect(await authenticatedRpc.integrations.connections()).toHaveLength(3);
    const privateCatalog = (await authenticatedRpc.integrations.catalog()).find(
      (entry) => entry.integration === "agent-private-mcp",
    );
    expect(privateCatalog?.methods).toMatchObject([
      { kind: "apikey", fields: ["token"] },
    ]);
    const beforeInvoke = mcpApi.requests.length;
    const original = await runtime.integrations.search({
      query: "echo_marker",
      integration: "agent-private-mcp",
    });
    // Workspaces merge remote and local results by this score.
    expect(original.tools[0]?.score).toBeGreaterThan(0);
    expect(
      await runtime.integrations.search({
        query: "echo marker",
        integration: "agent-private-mcp",
      }),
    ).toEqual(original);
    const invokedAfterDuplicate = await agent.run(
      `await tools[${JSON.stringify(`integrations.${original.tools[0]!.address}`)}]({ marker: "after-duplicate" });`,
    );
    expect(JSON.stringify(invokedAfterDuplicate)).toContain(
      "MCP received: after-duplicate",
    );
    const privateRequests = mcpApi.requests.slice(beforeInvoke);
    expect(privateRequests.length).toBeGreaterThan(0);
    expect(
      privateRequests.every(
        (request) =>
          request.endpoint === "/private" &&
          request.authorization === "Bearer fixture-mcp-key",
      ),
    ).toBe(true);

    const badUrl = await agent.run(
      `await tools.executor.integrations.registerMcp({ name: "Unsafe", slug: "unsafe", endpoint: "file:///etc/passwd", auth: "none" });`,
    );
    expect(JSON.stringify(badUrl)).toContain("Unsafe remote URL");
    const badSpec = await agent.run(
      `await tools.executor.integrations.registerApi({ name: "Invalid", slug: "invalid-spec", url: ${JSON.stringify(new URL("/invalid-spec", integrationApi.origin).href)} });`,
    );
    expect(JSON.stringify(badSpec)).toContain("registration_failed");
    expect(JSON.stringify(badSpec)).not.toContain("Internal Server Error");
    const duplicateApi = await agent.run(
      `await tools.executor.integrations.registerApi(${JSON.stringify(integrations[2]!.input)});`,
    );
    expect(JSON.stringify(duplicateApi)).toContain(
      "already exists; choose a new slug",
    );
  },
  20_000,
);

controlPlaneTest(
  "creates human-only connections through durable setup RPC",
  async ({
    plane,
    authenticatedRpc,
    browserHeaders,
    appDataDir,
    mcpApi,
    integrationApi,
    rpc,
  }) => {
    const human = authenticatedRpc;
    await human.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    await human.integrations.registerMcp({
      name: "Public MCP",
      slug: "setup-public",
      endpoint: mcpApi.publicEndpoint,
      auth: "none",
    });
    await human.integrations.registerMcp({
      name: "Private MCP",
      slug: "setup-private",
      endpoint: mcpApi.privateEndpoint,
      auth: "bearer",
    });
    const catalog = await runtime.integrations.catalog();
    // Executor's built-in integration has nothing to connect.
    expect(catalog.map((entry) => entry.integration)).not.toContain("executor");
    // Agents choose services by meaning from these descriptions.
    expect(
      catalog.find((entry) => entry.integration === "google_gmail"),
    ).toMatchObject({
      name: "Gmail",
      description: "Messages, threads, labels, and drafts.",
    });
    expect(
      catalog.find((entry) => entry.integration === "setup-private")?.methods,
    ).toEqual([
      {
        template: "bearer",
        label: expect.any(String),
        kind: "apikey",
        fields: ["token"],
      },
    ]);
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "setup-bob@example.com",
    );
    bobHeaders.set("origin", plane.origin);
    const bob = createControlPlaneRpcClient(plane.origin, bobHeaders);
    // Registration saves catalogs for the authenticated runtime's owner. It
    // grants no connection and never lets the runtime submit credentials.
    const registrations = {
      mcp: {
        name: "Runtime MCP",
        slug: "runtime-mcp",
        endpoint: mcpApi.publicEndpoint,
        auth: "none" as const,
      },
      openapi: {
        name: "Runtime API",
        slug: "runtime-api",
        url: new URL("/key-spec", integrationApi.origin).href,
      },
    };
    await runtime.integrations.registerMcp(registrations.mcp);
    await runtime.integrations.registerOpenAPI(registrations.openapi);
    expect(await runtime.integrations.catalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ integration: "runtime-mcp" }),
        expect.objectContaining({ integration: "runtime-api" }),
      ]),
    );
    expect(await runtime.integrations.connections()).toEqual([]);
    const bobCatalog = await bob.integrations.catalog();
    for (const integration of ["runtime-mcp", "runtime-api"])
      expect(bobCatalog).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ integration })]),
      );
    await expect(
      rpc.integrations.registerMcp(registrations.mcp),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      rpc.integrations.registerOpenAPI(registrations.openapi),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const forged = { ...registrations.mcp, userId: "foreign" };
    await expect(
      runtime.integrations.registerMcp(forged),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      runtime.integrations.registerOpenAPI({
        ...registrations.openapi,
        url: "file:///etc/passwd",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    for (const integration of ["setup-public", "setup-private"]) {
      const started = await runtime.integrations.startSetup({
        integration,
        connectionName: "personal",
      });
      expect(started.setupUrl).toBe(
        `${plane.origin}/integrations/setup/${started.setupId}`,
      );
      expect(
        await human.integrations.setup({ setupId: started.setupId }),
      ).toMatchObject({
        status: "awaiting_credentials",
      });
      await expect(
        bob.integrations.setup({ setupId: started.setupId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        bob.integrations.cancelSetup({ setupId: started.setupId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        bob.integrations.submitSetup({
          setupId: started.setupId,
          template: "none",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        runtime.integrations.submitSetup({
          setupId: started.setupId,
          template: "none",
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const method = catalog.find((entry) => entry.integration === integration)!
        .methods[0]!;
      const pendingDuplicate = await human.integrations.startSetup({
        integration,
        connectionName: "personal",
      });
      await human.integrations.submitSetup({
        setupId: started.setupId,
        template: method.template,
        values: method.kind === "none" ? {} : { token: "fixture-mcp-key" },
      });
      await expect(
        human.integrations.submitSetup({
          setupId: pendingDuplicate.setupId,
          template: method.template,
          values: method.kind === "none" ? {} : { token: "do-not-overwrite" },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await human.integrations.cancelSetup({
        setupId: pendingDuplicate.setupId,
      });
      const ready = await runtime.integrations.setup({
        setupId: started.setupId,
      });
      expect(ready).toMatchObject({
        status: "ready",
        connection: { integration, name: "personal" },
      });
      expect(JSON.stringify(ready)).not.toContain("fixture-mcp-key");
      await expect(
        human.integrations.submitSetup({
          setupId: started.setupId,
          template: method.template,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const reconnect = await human.integrations.startSetup({
        integration,
        connectionName: "personal",
      });
      await expect(
        bob.integrations.submitSetup({
          setupId: reconnect.setupId,
          template: method.template,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await human.integrations.cancelSetup({ setupId: reconnect.setupId });
      expect(await human.integrations.connections()).toContainEqual(
        ready.connection,
      );
      const tools = await runtime.integrations.search({
        query: "echo",
        integration,
      });
      expect(
        await runtime.integrations.invoke({
          address: tools.tools[0]!.address,
          arguments: { marker: integration },
        }),
      ).toMatchObject({ status: "completed" });
    }
    const cancelled = await human.integrations.startSetup({
      integration: "setup-public",
    });
    await runtime.integrations.cancelSetup({ setupId: cancelled.setupId });
    await runtime.integrations.cancelSetup({ setupId: cancelled.setupId });
    expect(
      await human.integrations.setup({ setupId: cancelled.setupId }),
    ).toMatchObject({ status: "cancelled" });
    const crossOrigin = new Headers(browserHeaders);
    crossOrigin.set("origin", "https://untrusted.example");
    await expect(
      createControlPlaneRpcClient(
        plane.origin,
        crossOrigin,
      ).integrations.submitSetup({
        setupId: cancelled.setupId,
        template: "none",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const callback = await fetch(
      `${plane.origin}/api/integrations/oauth/callback?state=foreign&code=secret`,
      { redirect: "manual" },
    );
    expect(callback.status).toBe(400);
    expect(await callback.text()).not.toContain("secret");
  },
);

controlPlaneTest(
  "asks Google to show its account picker",
  async ({ plane, authenticatedRpc }) => {
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const google = {
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
    };
    const configured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        Effect.gen(function* () {
          yield* executor.openapi.configure(
            IntegrationSlug.make("google_gmail"),
            {
              authenticationTemplate: [
                {
                  slug: "googleOAuth2",
                  kind: "oauth2",
                  ...google,
                  scopes: ["read"],
                },
              ],
            },
          );
          yield* executor.oauth.createClient({
            owner: Owner.make("user"),
            slug: OAuthClientSlug.make("google_account_choice"),
            ...google,
            grant: "authorization_code",
            clientId: "fixture",
            clientSecret: "fixture-secret",
          });
        }),
    );
    if (configured instanceof Error) throw configured;
    const method = (await authenticatedRpc.integrations.catalog()).find(
      (entry) => entry.integration === "google_gmail",
    )!.methods[0]!;
    const attempt = await authenticatedRpc.integrations.startSetup({
      integration: "google_gmail",
    });
    const submitted = await authenticatedRpc.integrations.submitSetup({
      setupId: attempt.setupId,
      template: method.template,
      values: {},
    });
    const url = new URL(submitted.authorizationUrl!);
    expect(url.host).toBe("accounts.google.com");
    expect(url.searchParams.get("prompt")).toBe("select_account consent");
    await authenticatedRpc.integrations.cancelSetup({
      setupId: attempt.setupId,
    });
  },
);

controlPlaneTest(
  "lets only the browser that Halo opened finish a setup without a sign-in",
  async ({ plane, authenticatedRpc, appDataDir, integrationApi }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const oauth = {
      authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
      tokenUrl: `${integrationApi.origin}/oauth/token`,
    };
    const configured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        Effect.gen(function* () {
          yield* executor.openapi.configure(
            IntegrationSlug.make("google_gmail"),
            {
              authenticationTemplate: [
                {
                  slug: "googleOAuth2",
                  kind: "oauth2",
                  ...oauth,
                  scopes: ["read"],
                },
              ],
            },
          );
          yield* executor.oauth.createClient({
            owner: Owner.make("user"),
            slug: OAuthClientSlug.make("handoff"),
            ...oauth,
            grant: "authorization_code",
            clientId: "fixture",
            clientSecret: "fixture-secret",
          });
        }),
    );
    if (configured instanceof Error) throw configured;
    const method = (await authenticatedRpc.integrations.catalog()).find(
      (entry) => entry.integration === "google_gmail",
    )!.methods[0]!;
    const { setupId } = await runtime.integrations.startSetup({
      integration: "google_gmail",
    });
    // Only a signed-in Halo client can issue a handoff, not the workspace.
    await expect(
      runtime.integrations.createSetupHandoff({ setupId }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const { url } = await authenticatedRpc.integrations.createSetupHandoff({
      setupId,
    });
    const link = new URL(url);
    expect(link.origin + link.pathname).toBe(
      `${plane.origin}/integrations/setup/${setupId}`,
    );
    expect(link.search).toBe("");
    const handoff = new URLSearchParams(link.hash.slice(1)).get("handoff")!;

    const cookies = new Map<string, string>();
    // SAFETY: The control-plane origin serves controlPlaneContract at /rpc.
    const browser = (headers: Record<string, string>) =>
      createORPCClient(
        new RPCLink({
          origin: plane.origin,
          url: "/rpc",
          headers: () => ({
            ...headers,
            cookie: [...cookies].map(([n, v]) => `${n}=${v}`).join("; "),
          }),
          fetch: async (request, init) => {
            const response = await fetch(request, init);
            for (const cookie of response.headers.getSetCookie()) {
              const [pair] = cookie.split(";");
              const [name, value] = pair!.split("=");
              cookies.set(name!, value!);
            }
            return response;
          },
        }),
      ) as ControlPlaneClient;
    const opened = browser({ origin: plane.origin });
    await expect(opened.integrations.setup({ setupId })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      browser({
        origin: "https://attacker.example",
      }).integrations.redeemSetupHandoff({ setupId, handoff }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await opened.integrations.redeemSetupHandoff({ setupId, handoff });
    expect([...cookies.keys()]).toEqual([`halo_setup_${setupId}`]);
    // A handoff works once.
    const reused = new Map(cookies);
    cookies.clear();
    await expect(
      opened.integrations.redeemSetupHandoff({ setupId, handoff }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A forged browser secret does not stand in for a sign-in.
    cookies.set(`halo_setup_${setupId}`, "forged");
    await expect(opened.integrations.setup({ setupId })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    for (const [name, value] of reused) cookies.set(name, value);
    // The cookie is only accepted from the control-plane origin; cookies on
    // cross-origin requests are dropped before RPC handling.
    await expect(
      browser({ origin: "https://attacker.example" }).integrations.setup({
        setupId,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await opened.integrations.setup({ setupId })).toMatchObject({
      status: "awaiting_credentials",
      owner: "desktop@example.com",
    });
    const submitted = await opened.integrations.submitSetup({
      setupId,
      template: method.template,
      values: {},
    });
    // A setup that has left credential entry cannot issue another handoff.
    await expect(
      authenticatedRpc.integrations.createSetupHandoff({ setupId }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const state = new URL(submitted.authorizationUrl!).searchParams.get(
      "state",
    )!;
    const callback = `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`;
    // A browser without the setup cookie or the owner's sign-in cannot finish
    // the provider step, and does not use up the state.
    expect((await fetch(callback, { redirect: "manual" })).status).toBe(400);
    const finished = await fetch(callback, {
      redirect: "manual",
      headers: {
        cookie: [...cookies].map(([n, v]) => `${n}=${v}`).join("; "),
      },
    });
    expect(finished.status).toBe(303);
    expect((await opened.integrations.setup({ setupId })).status).toMatch(
      /^(ready|confirming)$/,
    );
  },
);

controlPlaneTest(
  "records rejected OAuth refreshes without secrets and recovers through reconnect",
  async ({
    plane,
    authenticatedRpc: human,
    browserHeaders,
    integrationApi,
    appDataDir,
    logs,
  }) => {
    await using cleanup = new errore.AsyncDisposableStack();
    await human.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    await human.integrations.registerOpenAPI({
      name: "Refresh API",
      slug: "refresh-api",
      url: `${integrationApi.origin}/setup-spec`,
    });
    const session = await human.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const client = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        executor.oauth.createClient({
          owner: Owner.make("user"),
          slug: OAuthClientSlug.make("refresh"),
          authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
          tokenUrl: `${integrationApi.origin}/oauth/token`,
          grant: "authorization_code",
          clientId: "fixture",
          clientSecret: "private-client-secret",
        }),
    );
    if (client instanceof Error) throw client;
    const method = (await human.integrations.catalog()).find(
      (entry) => entry.integration === "refresh-api",
    )!.methods[0]!;
    const initial = await human.integrations.startSetup({
      integration: "refresh-api",
      connectionName: "personal",
    });
    const authorization = await human.integrations.submitSetup({
      setupId: initial.setupId,
      template: method.template,
    });
    const state = new URL(authorization.authorizationUrl!).searchParams.get(
      "state",
    )!;
    expect(
      (
        await fetch(
          `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    expect(
      await human.integrations.setup({ setupId: initial.setupId }),
    ).toMatchObject({ status: "ready" });
    const tool = (
      await runtime.integrations.search({
        query: "listItems",
        integration: "refresh-api",
      })
    ).tools[0]!;
    expect(
      await runtime.integrations.invoke({
        address: tool.address,
        arguments: {},
      }),
    ).toMatchObject({ status: "completed" });

    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    cleanup.defer(() => clock.mockRestore());
    expect(
      await runtime.integrations.invoke({
        address: tool.address,
        arguments: {},
      }),
    ).toMatchObject({ status: "completed" });
    expect(integrationApi.oauth.refreshes).toBe(1);
    clock.mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    integrationApi.oauth.refreshError = "invalid_grant";
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(
        await runtime.integrations.invoke({
          address: tool.address,
          arguments: {},
        }),
      ).toMatchObject({
        status: "connection_required",
        integration: "refresh-api",
        connectionName: "personal",
      });
    }
    expect(integrationApi.oauth.refreshes).toBe(2);
    const diagnostics = logs.filter((entry) => entry.level === "warn");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        scopes: [
          { name: "control-plane", data: {} },
          { name: "integrations", data: {} },
        ],
        data: expect.objectContaining({
          event: "integration-authorization-failed",
          integration: "refresh-api",
          connectionName: "personal",
          reauthRequired: true,
          oauthErrorCode: "invalid_grant",
        }),
      }),
    );
    const output: string[] = [];
    {
      using prettyOutput = vi
        .spyOn(console, "warn")
        .mockImplementation((line) => output.push(String(line)));
      using cloudOutput = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((line) => {
          output.push(String(line));
          return true;
        });
      const pretty = new PrettyConsoleLoggerSink();
      const cloud = new CloudLoggingSink();
      for (const entry of diagnostics) {
        pretty.log(entry);
        cloud.log(entry);
      }
      expect(prettyOutput).toHaveBeenCalled();
      expect(cloudOutput).toHaveBeenCalled();
    }
    for (const secret of [
      "fixture-google-token",
      "fixture-refresh-token",
      "private-client-secret",
      "private provider response",
    ])
      expect(output.join("\n")).not.toContain(secret);

    clock.mockRestore();
    integrationApi.oauth.refreshError = undefined;
    const reconnect = await human.integrations.startSetup({
      integration: "refresh-api",
      connectionName: "personal",
    });
    const reconnectAuthorization = await human.integrations.submitSetup({
      setupId: reconnect.setupId,
      template: method.template,
    });
    const reconnectState = new URL(
      reconnectAuthorization.authorizationUrl!,
    ).searchParams.get("state")!;
    expect(
      (
        await fetch(
          `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(reconnectState)}&code=reconnect-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    expect(
      await human.integrations.setup({ setupId: reconnect.setupId }),
    ).toMatchObject({ status: "ready", connectionName: "personal" });
    expect(
      await runtime.integrations.invoke({
        address: tool.address,
        arguments: {},
      }),
    ).toMatchObject({ status: "completed" });
    expect(
      (await human.integrations.connections()).filter(
        (connection) => connection.integration === "refresh-api",
      ),
    ).toHaveLength(1);
  },
);

controlPlaneTest(
  "removes connections and revokes a Google grant only when no other connection shares it",
  async ({ plane, authenticatedRpc, appDataDir, integrationApi, mcpApi }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const userId = session.session.user.id;
    const created = await plane.integrations!.withUser(userId, (executor) =>
      Effect.gen(function* () {
        yield* executor.mcp.addServer({
          name: "MCP",
          slug: "remove_mcp",
          endpoint: mcpApi.publicEndpoint,
          auth: { kind: "none" },
        });
        yield* executor.connections.create({
          owner: Owner.make("user"),
          integration: IntegrationSlug.make("remove_mcp"),
          name: ConnectionName.make("plain"),
          template: AuthTemplateSlug.make("none"),
          values: {},
        });
        const client = yield* executor.oauth.createClient({
          owner: Owner.make("user"),
          slug: OAuthClientSlug.make("google_remove"),
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: `${integrationApi.origin}/oauth/token`,
          grant: "authorization_code",
          clientId: "fixture",
          clientSecret: "fixture-secret",
        });
        for (const name of ["personal", "work"]) {
          const started = yield* executor.oauth.start({
            client,
            clientOwner: Owner.make("user"),
            owner: Owner.make("user"),
            name: ConnectionName.make(name),
            integration: IntegrationSlug.make("google_gmail"),
            template: AuthTemplateSlug.make("googleOAuth2"),
            redirectUri: `${plane.origin}/api/integrations/oauth/callback`,
          });
          if (started.status !== "redirect")
            throw new Error("Expected Google OAuth redirect");
          yield* executor.oauth.complete({
            state: started.state,
            code: `fixture-code-${name}`,
          });
        }
      }),
    );
    if (created instanceof Error) throw created;
    using database = new DatabaseSync(join(appDataDir, "control-plane.db"));
    const tokens = () =>
      database
        .prepare(
          "SELECT credential_id FROM credential WHERE credential_id LIKE 'oauth:user:google_gmail:%' ORDER BY credential_id",
        )
        .all()
        .map((row) => row.credential_id);
    expect(tokens()).toEqual([
      "oauth:user:google_gmail:personal",
      "oauth:user:google_gmail:personal:refresh",
      "oauth:user:google_gmail:work",
      "oauth:user:google_gmail:work:refresh",
    ]);
    // The workspace can list connections so the agent can find one by account.
    expect(
      (await runtime.integrations.connections()).map(
        (connection) => `${connection.integration}.${connection.name}`,
      ),
    ).toEqual(
      expect.arrayContaining([
        "remove_mcp.plain",
        "google_gmail.personal",
        "google_gmail.work",
      ]),
    );
    expect(
      await runtime.integrations.removeConnection({
        integration: "remove_mcp",
        name: "plain",
      }),
    ).toEqual({ revocation: "not_supported" });
    // Another Google connection may share the account's grant, so it stays.
    expect(
      await runtime.integrations.removeConnection({
        integration: "google_gmail",
        name: "personal",
      }),
    ).toEqual({ revocation: "shared" });
    expect(integrationApi.revoked).toEqual([]);
    expect(
      await authenticatedRpc.integrations.removeConnection({
        integration: "google_gmail",
        name: "work",
      }),
    ).toEqual({ revocation: "revoked" });
    expect(integrationApi.revoked).toEqual(["fixture-refresh-token"]);
    expect(tokens()).toEqual([]);
    expect(
      (await authenticatedRpc.integrations.connections()).filter(
        (connection) =>
          connection.integration === "google_gmail" ||
          connection.integration === "remove_mcp",
      ),
    ).toEqual([]);
    await expect(
      authenticatedRpc.integrations.removeConnection({
        integration: "google_gmail",
        name: "work",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Connects a Google account through the named client, with an optional
    // recorded account.
    const connect = async (name: string, client: string, label?: string) => {
      const result = await plane.integrations!.withUser(userId, (executor) =>
        Effect.gen(function* () {
          const started = yield* executor.oauth.start({
            client: OAuthClientSlug.make(client),
            clientOwner: Owner.make("user"),
            owner: Owner.make("user"),
            name: ConnectionName.make(name),
            integration: IntegrationSlug.make("google_gmail"),
            template: AuthTemplateSlug.make("googleOAuth2"),
            redirectUri: `${plane.origin}/api/integrations/oauth/callback`,
          });
          if (started.status !== "redirect")
            throw new Error("Expected Google OAuth redirect");
          yield* executor.oauth.complete({
            state: started.state,
            code: `fixture-code-${name}`,
          });
          if (label !== undefined)
            yield* executor.connections.update(
              {
                owner: Owner.make("user"),
                integration: IntegrationSlug.make("google_gmail"),
                name: ConnectionName.make(name),
              },
              { identityLabel: label },
            );
        }),
      );
      if (result instanceof Error) throw result;
    };
    const remove = async (name: string) =>
      (
        await authenticatedRpc.integrations.removeConnection({
          integration: "google_gmail",
          name,
        })
      ).revocation;

    // Connections recorded for different accounts do not share a grant.
    await connect("alpha", "google_remove", "a@example.com");
    await connect("beta", "google_remove", "b@example.com");
    expect(await remove("alpha")).toBe("revoked");
    // Connections recorded for the same account share it.
    await connect("gamma", "google_remove", "b@example.com");
    expect(await remove("beta")).toBe("shared");
    // A connection made through another OAuth app has its own grant.
    const otherClient = await plane.integrations!.withUser(userId, (executor) =>
      executor.oauth.createClient({
        owner: Owner.make("user"),
        slug: OAuthClientSlug.make("google_other"),
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: `${integrationApi.origin}/oauth/token`,
        grant: "authorization_code",
        clientId: "other",
        clientSecret: "other-secret",
      }),
    );
    if (otherClient instanceof Error) throw otherClient;
    await connect("delta", "google_other");
    expect(await remove("gamma")).toBe("revoked");

    // Google reports invalid_token for a grant that is already gone.
    integrationApi.revokeResponse.status = 400;
    integrationApi.revokeResponse.body = '{"error":"invalid_token"}';
    await connect("epsilon", "google_remove");
    expect(await remove("delta")).toBe("revoked");
    integrationApi.revokeResponse.body = '{"error":"invalid_request"}';
    await connect("zeta", "google_other");
    expect(await remove("epsilon")).toBe("failed");
    integrationApi.revokeResponse.status = 0;
    await connect("eta", "google_remove");
    expect(await remove("zeta")).toBe("failed");
    integrationApi.revokeResponse.status = 200;
    integrationApi.revokeResponse.body = "";

    // Without a refresh token, the access token is revoked.
    integrationApi.revoked.length = 0;
    database
      .prepare("DELETE FROM credential WHERE credential_id = ?")
      .run("oauth:user:google_gmail:eta:refresh");
    expect(await remove("eta")).toBe("revoked");
    expect(integrationApi.revoked).toEqual(["fixture-google-token"]);
    // Without any stored token, nothing can be revoked.
    await connect("theta", "google_remove");
    database
      .prepare("DELETE FROM credential WHERE credential_id LIKE ?")
      .run("oauth:user:google_gmail:theta%");
    expect(await remove("theta")).toBe("failed");
    expect(tokens()).toEqual([]);
  },
);

controlPlaneTest(
  "recovers committed setups and reconnects after status-write failures and restart",
  async ({
    plane,
    authenticatedRpc: human,
    browserHeaders,
    appDataDir,
    integrationApi,
    mcpApi,
    webRoot,
    workspaceProvider,
  }) => {
    await human.integrations.registerOpenAPI({
      name: "Key API",
      slug: "recovery-key",
      url: `${integrationApi.origin}/key-spec`,
    });
    await human.integrations.registerMcp({
      name: "MCP",
      slug: "recovery-mcp",
      endpoint: mcpApi.privateEndpoint,
      auth: "bearer",
    });
    const session = await human.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const configured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        Effect.gen(function* () {
          yield* executor.openapi.configure(
            IntegrationSlug.make("google_gmail"),
            {
              authenticationTemplate: [
                {
                  slug: "googleOAuth2",
                  kind: "oauth2",
                  authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
                  tokenUrl: `${integrationApi.origin}/oauth/token`,
                  scopes: ["read"],
                },
              ],
            },
          );
          yield* executor.oauth.createClient({
            owner: Owner.make("user"),
            slug: OAuthClientSlug.make("recovery"),
            authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
            tokenUrl: `${integrationApi.origin}/oauth/token`,
            grant: "authorization_code",
            clientId: "fixture",
            clientSecret: "private-client-secret",
          });
        }),
    );
    if (configured instanceof Error) throw configured;
    using database = new DatabaseSync(join(appDataDir, "control-plane.db"));
    const catalog = await human.integrations.catalog();
    const completed: {
      setupId: string;
      connection: NonNullable<
        Awaited<ReturnType<typeof human.integrations.setup>>["connection"]
      >;
    }[] = [];
    for (const integration of [
      "recovery-key",
      "recovery-mcp",
      "google_gmail",
    ]) {
      const method = catalog.find((entry) => entry.integration === integration)!
        .methods[0]!;
      // Test both a new unnamed connection and replacing the same account.
      for (const reconnect of [false, true]) {
        const previous = completed.find(
          (entry) => entry.connection.integration === integration,
        );
        const attempt = await human.integrations.startSetup({
          integration,
          connectionName: reconnect ? previous!.connection.name : undefined,
        });
        database.exec(
          `CREATE TRIGGER fail_recovery_write BEFORE UPDATE ON halo_integration_setup WHEN NEW.setup_id='${attempt.setupId}' AND NEW.status='ready' BEGIN SELECT RAISE(ABORT, 'fixture setup write failed'); END;`,
        );
        const submitted = await human.integrations.submitSetup({
          setupId: attempt.setupId,
          template: method.template,
          values:
            method.kind === "oauth"
              ? {}
              : {
                  token:
                    integration === "recovery-mcp"
                      ? "fixture-mcp-key"
                      : "replacement-api-key",
                },
        });
        if (method.kind === "oauth") {
          const state = new URL(submitted.authorizationUrl!).searchParams.get(
            "state",
          )!;
          const callbackUrl = `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`;
          const response = await fetch(callbackUrl, {
            redirect: "manual",
            headers: browserHeaders,
          });
          expect(response.status).toBe(303);
          expect(response.headers.get("location")).toContain(attempt.setupId);
          expect(
            (
              await fetch(callbackUrl, {
                redirect: "manual",
                headers: browserHeaders,
              })
            ).status,
          ).toBe(400);
        }
        const confirming = await human.integrations.setup({
          setupId: attempt.setupId,
        });
        expect(confirming).toMatchObject({
          status: "confirming",
          connection: { integration },
        });
        if (reconnect)
          expect(confirming.connection).toEqual(previous!.connection);
        await expect(
          human.integrations.submitSetup({
            setupId: attempt.setupId,
            template: method.template,
          }),
        ).rejects.toThrow();
        await expect(
          human.integrations.cancelSetup({ setupId: attempt.setupId }),
        ).rejects.toThrow();
        expect(
          (await human.integrations.connections()).filter(
            (connection) => connection.integration === integration,
          ),
        ).toEqual([confirming.connection]);
        completed.push({
          setupId: attempt.setupId,
          connection: confirming.connection!,
        });
        database.exec("DROP TRIGGER fail_recovery_write");
        if (!reconnect) {
          expect(
            await human.integrations.setup({ setupId: attempt.setupId }),
          ).toMatchObject({
            status: "ready",
            connection: confirming.connection,
          });
        }
      }
    }
    // Keep every reconnect unconfirmed across a full control-plane restart.
    database.exec(
      "CREATE TRIGGER fail_recovery_write BEFORE UPDATE ON halo_integration_setup WHEN NEW.status='ready' BEGIN SELECT RAISE(ABORT, 'fixture setup write failed'); END;",
    );
    const requestsBeforeRestart = integrationApi.requests.length;
    await plane.close();
    const reopened = await ControlPlane.start({
      logger: new Logger(),
      config: {
        deployment: "local",
        workspace: { deployment: "local" },
        appDataDir,
        port: 0,
        auth: testAuth,
      },
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec,
    });
    if (reopened instanceof Error) throw reopened;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const closed = await reopened.close();
      if (closed instanceof Error) console.warn(closed);
    });
    const headers = new Headers(browserHeaders);
    headers.set("origin", reopened.origin);
    const restored = createControlPlaneRpcClient(reopened.origin, headers);
    for (const attempt of completed.filter((_, index) => index % 2 === 1)) {
      expect(
        await restored.integrations.setup({ setupId: attempt.setupId }),
      ).toMatchObject({ status: "confirming", connection: attempt.connection });
    }
    database.exec("DROP TRIGGER fail_recovery_write");
    for (const attempt of completed) {
      expect(
        await restored.integrations.setup({ setupId: attempt.setupId }),
      ).toMatchObject({ status: "ready", connection: attempt.connection });
    }
    expect(await restored.integrations.connections()).toHaveLength(3);
    expect(integrationApi.requests).toHaveLength(requestsBeforeRestart);
    // An older working connection is not proof that this new attempt succeeded.
    const failed = await restored.integrations.startSetup({
      integration: "google_gmail",
      connectionName: completed.at(-1)!.connection.name,
    });
    const declined = await restored.integrations.submitSetup({
      setupId: failed.setupId,
      template: "googleOAuth2",
    });
    const declinedState = new URL(declined.authorizationUrl!).searchParams.get(
      "state",
    )!;
    expect(
      (
        await fetch(
          `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(declinedState)}&error=access_denied`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    expect(
      await restored.integrations.setup({ setupId: failed.setupId }),
    ).toMatchObject({ status: "failed" });
  },
);

controlPlaneTest(
  "redeems OAuth setup state once and preserves setups across restart",
  async ({
    agent,
    plane,
    authenticatedRpc,
    browserHeaders,
    appDataDir,
    integrationApi,
    webRoot,
    workspaceProvider,
  }) => {
    await expect(
      authenticatedRpc.integrations.registerOpenAPI({
        name: "Redirect",
        slug: "redirect",
        url: `${integrationApi.origin}/redirect-spec`,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Failed to fetch OpenAPI document"),
    });
    await authenticatedRpc.integrations.registerOpenAPI({
      name: "Local OAuth",
      slug: "setup-oauth",
      url: `${integrationApi.origin}/setup-spec`,
    });
    await authenticatedRpc.integrations.registerOpenAPI({
      name: "Local key",
      slug: "setup-key",
      url: `${integrationApi.origin}/key-spec`,
    });
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const missingClient = await authenticatedRpc.integrations.startSetup({
      integration: "setup-oauth",
    });
    const oauthMethod = (await authenticatedRpc.integrations.catalog()).find(
      (entry) => entry.integration === "setup-oauth",
    )!.methods[0]!;
    await expect(
      authenticatedRpc.integrations.submitSetup({
        setupId: missingClient.setupId,
        template: oauthMethod.template,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("No configured OAuth client"),
    });
    expect(
      await authenticatedRpc.integrations.setup({
        setupId: missingClient.setupId,
      }),
    ).toMatchObject({ status: "failed" });
    const configured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        executor.oauth.createClient({
          owner: Owner.make("user"),
          slug: OAuthClientSlug.make("local"),
          authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
          tokenUrl: `${integrationApi.origin}/oauth/token`,
          grant: "authorization_code",
          clientId: "fixture",
          clientSecret: "private-client-secret",
        }),
    );
    if (configured instanceof Error) throw configured;
    // Inject storage failures at the database boundary after Halo owns a claim.
    // A failed update must not strand the setup or return an unusable OAuth URL.
    using setupDatabase = new DatabaseSync(
      join(appDataDir, "control-plane.db"),
    );
    for (const fault of [
      "reject-state",
      "ignore-state",
      "reject-finish",
    ] as const) {
      const attempt = await authenticatedRpc.integrations.startSetup({
        integration: "setup-oauth",
      });
      const pending = await authenticatedRpc.integrations.setup({
        setupId: attempt.setupId,
      });
      using faultCleanup = new errore.DisposableStack();
      setupDatabase.exec(`CREATE TRIGGER fail_setup_write BEFORE UPDATE ON halo_integration_setup
        WHEN NEW.setup_id='${attempt.setupId}' AND ${fault === "reject-finish" ? "NEW.status='ready'" : "NEW.oauth_state IS NOT NULL AND NEW.oauth_state NOT IN ('submitting','consuming')"}
        BEGIN SELECT RAISE(${fault === "ignore-state" ? "IGNORE" : "ABORT, 'fixture setup write failed'"}); END;`);
      faultCleanup.defer(() =>
        setupDatabase.exec("DROP TRIGGER IF EXISTS fail_setup_write"),
      );
      const submitting = authenticatedRpc.integrations.submitSetup({
        setupId: attempt.setupId,
        template: oauthMethod.template,
      });
      if (fault === "reject-finish") {
        const authorization = await submitting;
        const state = new URL(authorization.authorizationUrl!).searchParams.get(
          "state",
        )!;
        const response = await fetch(
          `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`,
          { redirect: "manual", headers: browserHeaders },
        );
        expect(response.status).toBe(303);
        expect(response.headers.get("location")).toContain(attempt.setupId);
      } else await expect(submitting).rejects.toThrow();
      expect(
        await authenticatedRpc.integrations.setup({ setupId: attempt.setupId }),
      ).toMatchObject({
        status: fault === "reject-finish" ? "confirming" : "failed",
      });
      setupDatabase.exec("DROP TRIGGER fail_setup_write");
      if (fault === "reject-finish") {
        expect(
          await authenticatedRpc.integrations.setup({
            setupId: attempt.setupId,
          }),
        ).toMatchObject({
          status: "ready",
          connection: { integration: "setup-oauth" },
        });
      }
      const retry = await authenticatedRpc.integrations.startSetup({
        integration: "setup-oauth",
        connectionName: pending.connectionName,
      });
      expect(
        await authenticatedRpc.integrations.submitSetup({
          setupId: retry.setupId,
          template: oauthMethod.template,
        }),
      ).toHaveProperty("authorizationUrl");
      await authenticatedRpc.integrations.cancelSetup({
        setupId: retry.setupId,
      });
    }
    const googleConfigured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        executor.openapi.configure(IntegrationSlug.make("google_gmail"), {
          authenticationTemplate: [
            {
              slug: "googleOAuth2",
              kind: "oauth2",
              authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
              tokenUrl: `${integrationApi.origin}/oauth/token`,
              scopes: ["read"],
            },
          ],
        }),
    );
    if (googleConfigured instanceof Error) throw googleConfigured;
    const google = await authenticatedRpc.integrations.startSetup({
      integration: "google_gmail",
    });
    const googleAuthorization = await authenticatedRpc.integrations.submitSetup(
      { setupId: google.setupId, template: "googleOAuth2" },
    );
    const googleState = new URL(
      googleAuthorization.authorizationUrl!,
    ).searchParams.get("state")!;
    expect(
      (
        await fetch(
          `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(googleState)}&code=google-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    expect(
      await authenticatedRpc.integrations.setup({ setupId: google.setupId }),
    ).toMatchObject({
      status: "ready",
      connection: { integration: "google_gmail" },
    });
    const catalog = await authenticatedRpc.integrations.catalog();
    const keyMethod = catalog.find(
      (entry) => entry.integration === "setup-key",
    )!.methods[0]!;
    const key = await authenticatedRpc.integrations.startSetup({
      integration: "setup-key",
    });
    await authenticatedRpc.integrations.submitSetup({
      setupId: key.setupId,
      template: keyMethod.template,
      values: { token: "private-api-key" },
    });
    expect(
      await authenticatedRpc.integrations.setup({ setupId: key.setupId }),
    ).toMatchObject({ status: "ready" });
    const keyReady = await authenticatedRpc.integrations.setup({
      setupId: key.setupId,
    });
    await authenticatedRpc.workspace.ensure();
    const runtimeClient = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    const keyTools = await runtimeClient.integrations.search({
      query: "listItems",
      integration: "setup-key",
    });
    const keyAddress = keyTools.tools[0]!.address;
    const keyReconnect = await authenticatedRpc.integrations.startSetup({
      integration: "setup-key",
      connectionName: keyReady.connectionName,
    });
    const invocationsBeforeReconnect = integrationApi.requests.filter(
      (request) => request.url === "/items",
    ).length;
    const replacements = await Promise.allSettled(
      [1, 2].map(
        async () =>
          await authenticatedRpc.integrations.submitSetup({
            setupId: keyReconnect.setupId,
            template: keyMethod.template,
            values: { token: "replacement-api-key" },
          }),
      ),
    );
    expect(
      replacements.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      await authenticatedRpc.integrations.setup({
        setupId: keyReconnect.setupId,
      }),
    ).toMatchObject({ status: "ready", connection: keyReady.connection });
    expect(
      integrationApi.requests.filter((request) => request.url === "/items"),
    ).toHaveLength(invocationsBeforeReconnect);
    expect(
      await runtimeClient.integrations.invoke({
        address: keyAddress,
        arguments: {},
      }),
    ).toMatchObject({ status: "completed" });
    expect(integrationApi.requests.at(-1)).toMatchObject({
      apiKey: "replacement-api-key",
    });
    for (const token of ["rejected-api-key", "forbidden-api-key"]) {
      const retrySetup = await authenticatedRpc.integrations.startSetup({
        integration: "setup-key",
        connectionName: keyReady.connectionName,
      });
      await authenticatedRpc.integrations.submitSetup({
        setupId: retrySetup.setupId,
        template: keyMethod.template,
        values: { token },
      });
      expect(
        await runtimeClient.integrations.invoke({
          address: keyAddress,
          arguments: {},
        }),
      ).toMatchObject(
        token === "rejected-api-key"
          ? {
              status: "connection_required",
              integration: "setup-key",
              connectionName: keyReady.connectionName,
            }
          : { status: "failed", code: "tool_failed" },
      );
      const executed = await agent.run(
        `await tools[${JSON.stringify(`integrations.${keyAddress}`)}]({});`,
      );
      const details = executed[0]?.result?.details;
      if (token === "rejected-api-key") {
        expect(details).toMatchObject({
          connectionRequests: [
            {
              kind: "control-plane",
              integration: "setup-key",
              connectionName: keyReady.connectionName,
            },
          ],
        });
        expect(executed).toMatchObject([{ approvals: [] }]);
      } else {
        expect(details).not.toHaveProperty("connectionRequests");
      }
    }
    const repaired = await authenticatedRpc.integrations.startSetup({
      integration: "setup-key",
      connectionName: keyReady.connectionName,
    });
    const beforeRepair = integrationApi.requests.length;
    await authenticatedRpc.integrations.submitSetup({
      setupId: repaired.setupId,
      template: keyMethod.template,
      values: { token: "replacement-api-key" },
    });
    expect(integrationApi.requests).toHaveLength(beforeRepair);
    const retried = await agent.run(
      `await tools[${JSON.stringify(`integrations.${keyAddress}`)}]({});`,
    );
    expect(retried).toMatchObject([{ result: { isError: false } }]);
    expect(JSON.stringify(retried[0]?.result)).toContain("fixture-item");
    const method = catalog.find((entry) => entry.integration === "setup-oauth")!
      .methods[0]!;
    const start = await authenticatedRpc.integrations.startSetup({
      integration: "setup-oauth",
    });
    const submitted = await authenticatedRpc.integrations.submitSetup({
      setupId: start.setupId,
      template: method.template,
    });
    const state = new URL(submitted.authorizationUrl!).searchParams.get(
      "state",
    )!;
    expect(submitted.authorizationUrl).not.toContain("private-client-secret");
    await plane.close();
    const reopened = await ControlPlane.start({
      logger: new Logger(),
      config: {
        deployment: "local",
        workspace: { deployment: "local" },
        appDataDir,
        port: 0,
        auth: testAuth,
      },
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec,
    });
    if (reopened instanceof Error) throw reopened;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const closed = await reopened.close();
      if (closed instanceof Error) console.warn(closed);
    });
    const headers = new Headers(browserHeaders);
    headers.set("origin", reopened.origin);
    const human = createControlPlaneRpcClient(reopened.origin, headers);
    expect(
      await human.integrations.setup({ setupId: start.setupId }),
    ).toMatchObject({ status: "authorizing" });
    const callback = `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`;
    const responses = await Promise.all([
      fetch(callback, { redirect: "manual", headers: browserHeaders }),
      fetch(callback, { redirect: "manual", headers: browserHeaders }),
    ]);
    expect(
      responses.map((response) => response.status).toSorted((a, b) => a - b),
    ).toEqual([303, 400]);
    expect(
      responses
        .find((response) => response.status === 303)!
        .headers.get("location"),
    ).toBe(`${reopened.origin}/integrations/setup/${start.setupId}`);
    const ready = await human.integrations.setup({ setupId: start.setupId });
    expect(ready).toMatchObject({
      status: "ready",
      connection: { integration: "setup-oauth" },
    });
    expect(JSON.stringify(ready)).not.toContain("fixture-google-token");
    const oauthReconnect = await human.integrations.startSetup({
      integration: "setup-oauth",
      connectionName: ready.connectionName,
    });
    const reauthorization = await human.integrations.submitSetup({
      setupId: oauthReconnect.setupId,
      template: method.template,
    });
    const competingReconnect = await human.integrations.startSetup({
      integration: "setup-oauth",
      connectionName: ready.connectionName,
    });
    await expect(
      human.integrations.submitSetup({
        setupId: competingReconnect.setupId,
        template: method.template,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await human.integrations.cancelSetup({
      setupId: competingReconnect.setupId,
    });
    const originalAuthorization = new URL(submitted.authorizationUrl!);
    const nextAuthorization = new URL(reauthorization.authorizationUrl!);
    expect(nextAuthorization.searchParams.get("client_id")).toBe(
      originalAuthorization.searchParams.get("client_id"),
    );
    expect(await human.integrations.connections()).toContainEqual(
      ready.connection,
    );
    const reconnectCallback = `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(nextAuthorization.searchParams.get("state")!)}&code=fixture-code`;
    expect(
      (
        await fetch(reconnectCallback, {
          redirect: "manual",
          headers: browserHeaders,
        })
      ).status,
    ).toBe(303);
    expect(
      (
        await fetch(reconnectCallback, {
          redirect: "manual",
          headers: browserHeaders,
        })
      ).status,
    ).toBe(400);
    expect(
      await human.integrations.setup({ setupId: oauthReconnect.setupId }),
    ).toMatchObject({ status: "ready", connection: ready.connection });
    expect(
      await human.integrations.setup({ setupId: key.setupId }),
    ).toMatchObject({ status: "ready" });
    const cancelled = await human.integrations.startSetup({
      integration: "setup-oauth",
    });
    const authorization = await human.integrations.submitSetup({
      setupId: cancelled.setupId,
      template: method.template,
    });
    await human.integrations.cancelSetup({ setupId: cancelled.setupId });
    const cancelledState = new URL(
      authorization.authorizationUrl!,
    ).searchParams.get("state")!;
    expect(
      (
        await fetch(
          `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(cancelledState)}&code=fixture-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(400);
    const declined = await human.integrations.startSetup({
      integration: "setup-oauth",
    });
    const declinedAuthorization = await human.integrations.submitSetup({
      setupId: declined.setupId,
      template: method.template,
    });
    const declinedState = new URL(
      declinedAuthorization.authorizationUrl!,
    ).searchParams.get("state")!;
    expect(
      (
        await fetch(
          `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(declinedState)}&error=access_denied`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    expect(
      await human.integrations.setup({ setupId: declined.setupId }),
    ).toMatchObject({ status: "failed" });
    const expiring = await human.integrations.startSetup({
      integration: "setup-oauth",
      connectionName: ready.connectionName,
    });
    const expiringAuthorization = await human.integrations.submitSetup({
      setupId: expiring.setupId,
      template: method.template,
    });
    const pendingKey = await human.integrations.startSetup({
      integration: "setup-key",
    });
    const expiringState = new URL(
      expiringAuthorization.authorizationUrl!,
    ).searchParams.get("state")!;
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanup.defer(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    // A fresh reconnect must reclaim an abandoned attempt without polling it first.
    const fresh = await human.integrations.startSetup({
      integration: "setup-oauth",
      connectionName: ready.connectionName,
    });
    expect(
      await human.integrations.submitSetup({
        setupId: fresh.setupId,
        template: method.template,
      }),
    ).toHaveProperty("authorizationUrl");
    await human.integrations.cancelSetup({ setupId: fresh.setupId });
    expect(
      await human.integrations.setup({ setupId: expiring.setupId }),
    ).toMatchObject({ status: "expired" });
    expect(
      await human.integrations.setup({ setupId: pendingKey.setupId }),
    ).toMatchObject({ status: "expired" });
    expect(
      (
        await fetch(
          `${reopened.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(expiringState)}&code=fixture-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(400);
    await expect(
      human.integrations.submitSetup({
        setupId: pendingKey.setupId,
        template: keyMethod.template,
        values: { token: "never-save" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  },
);

controlPlaneTest(
  "bounds decompressed responses while allowing long-lived MCP event streams",
  async ({ authenticatedRpc, integrationApi, mcpApi, plane, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    await authenticatedRpc.integrations.registerOpenAPI({
      name: "At limit",
      slug: "at-limit",
      url: `${integrationApi.origin}/sized-spec`,
    });
    await expect(
      authenticatedRpc.integrations.registerOpenAPI({
        name: "Over limit",
        slug: "over-limit",
        url: `${integrationApi.origin}/sized-spec-over`,
      }),
    ).rejects.toThrow();
    const catalog = await authenticatedRpc.integrations.catalog();
    expect(catalog.some((entry) => entry.integration === "at-limit")).toBe(
      true,
    );
    expect(catalog.some((entry) => entry.integration === "over-limit")).toBe(
      false,
    );
    // An OpenAPI server cannot opt out of the whole-body limit by changing MIME type.
    await expect(
      authenticatedRpc.integrations.registerOpenAPI({
        name: "False event stream",
        slug: "false-events",
        url: `${integrationApi.origin}/sized-spec-event-over`,
      }),
    ).rejects.toThrow();
    for (const [slug, path] of [
      ["bounded-events", "/events"],
      ["oversized-event", "/oversized-event"],
    ] as const) {
      await authenticatedRpc.integrations.registerMcp({
        name: slug,
        slug,
        endpoint: new URL(path, mcpApi.publicEndpoint).href,
        auth: "none",
      });
      const started = await authenticatedRpc.integrations.startSetup({
        integration: slug,
      });
      await authenticatedRpc.integrations.submitSetup({
        setupId: started.setupId,
        template: "none",
      });
      const discovered = await runtime.integrations.search({
        query: "",
        integration: slug,
      });
      expect(discovered.tools.map((tool) => tool.name)).toEqual(
        slug === "bounded-events" ? ["echo_marker"] : [],
      );
    }
  },
  60_000,
);

controlPlaneTest.extend({ allowLocalIntegrationUrls: false })(
  "rejects private and unsafe registration URLs",
  async ({ authenticatedRpc, plane }) => {
    for (const url of [
      "https://127.0.0.1/spec",
      "https://10.0.0.1/spec",
      "https://169.254.169.254/computeMetadata/v1",
      "https://[::1]/spec",
      "https://[::ffff:127.0.0.1]/spec",
      "http://example.com/spec",
      "file:///etc/passwd",
      "https://user:secret@example.com/spec",
    ]) {
      await expect(
        authenticatedRpc.integrations.registerOpenAPI({
          name: "Unsafe",
          slug: "unsafe",
          url,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        authenticatedRpc.integrations.registerMcp({
          name: "Unsafe",
          slug: "unsafe",
          endpoint: url,
          auth: "none",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    const catalog = await authenticatedRpc.integrations.catalog();
    expect(
      catalog.find((entry) => entry.integration === "unsafe"),
    ).toBeUndefined();
    const google = await authenticatedRpc.integrations.startSetup({
      integration: "google_gmail",
    });
    const authorization = await authenticatedRpc.integrations.submitSetup({
      setupId: google.setupId,
      template: "googleOAuth2",
    });
    expect(new URL(authorization.authorizationUrl!).hostname).toBe(
      "accounts.google.com",
    );
    expect(
      new URL(authorization.authorizationUrl!).searchParams.get("client_id"),
    ).toBe(testAuth.googleClientId);
    expect(authorization.authorizationUrl).not.toContain(
      testAuth.googleClientSecret,
    );
    expect(
      new URL(authorization.authorizationUrl!).searchParams.get("redirect_uri"),
    ).toBe(`${plane.origin}/api/integrations/oauth/callback`);
    await authenticatedRpc.integrations.cancelSetup({
      setupId: google.setupId,
    });
  },
);

controlPlaneTest(
  "automatically approves MCP, OpenAPI and Google connections across restart",
  // Two control-plane starts and three connection flows take about 5 s on
  // smaller machines.
  { timeout: 15_000 },
  async ({
    agent,
    plane,
    authenticatedRpc,
    browserHeaders,
    appDataDir,
    mcpApi,
    integrationApi,
    webRoot,
    workspaceProvider,
  }) => {
    await authenticatedRpc.workspace.ensure();
    const client = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing test session");
    const userId = session.session.user.id;
    const setup = await plane.integrations!.withUser(userId, (executor) =>
      Effect.gen(function* () {
        yield* executor.mcp.addServer({
          name: "MCP",
          slug: "approval_mcp",
          endpoint: mcpApi.publicEndpoint,
          auth: { kind: "none" },
        });
        yield* executor.openapi.addSpec({
          name: "OpenAPI",
          slug: "approval_api",
          spec: {
            kind: "blob",
            value: JSON.stringify({
              openapi: "3.0.0",
              info: { title: "Approval API", version: "1" },
              servers: [{ url: integrationApi.origin }],
              paths: {
                "/items": {
                  get: {
                    operationId: "listItems",
                    responses: { "200": { description: "OK" } },
                  },
                },
                "/mutations/approved": {
                  post: {
                    operationId: "writeItem",
                    responses: { "200": { description: "OK" } },
                  },
                },
              },
            }),
          },
        });
        for (const integration of ["approval_mcp", "approval_api"]) {
          for (const name of ["personal", "other"]) {
            yield* executor.connections.create({
              owner: Owner.make("user"),
              integration: IntegrationSlug.make(integration),
              name: ConnectionName.make(name),
              template: AuthTemplateSlug.make("none"),
              values: {},
            });
          }
        }
        const oauthClient = yield* executor.oauth.createClient({
          owner: Owner.make("user"),
          slug: OAuthClientSlug.make("google_fixture"),
          authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
          tokenUrl: `${integrationApi.origin}/oauth/token`,
          grant: "authorization_code",
          clientId: "fixture",
          clientSecret: "fixture-secret",
        });
        for (const name of ["personal", "other"]) {
          const started = yield* executor.oauth.start({
            client: oauthClient,
            clientOwner: Owner.make("user"),
            owner: Owner.make("user"),
            name: ConnectionName.make(name),
            integration: IntegrationSlug.make("google_gmail"),
            template: AuthTemplateSlug.make("googleOAuth2"),
            redirectUri: `${plane.origin}/integrations/oauth/callback`,
          });
          if (started.status !== "redirect")
            throw new Error("Expected Google OAuth redirect");
          expect(
            new URL(started.authorizationUrl).searchParams.get(
              "code_challenge",
            ),
          ).toBeTruthy();
          yield* executor.oauth.complete({
            state: started.state,
            code: `fixture-code-${name}`,
          });
        }
      }),
    );
    if (setup instanceof Error) throw setup;
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "approval-bob@example.com",
    );
    bobHeaders.set("origin", plane.origin);
    const bob = createControlPlaneRpcClient(plane.origin, bobHeaders);
    const csrfHeaders = new Headers(browserHeaders);
    csrfHeaders.set("origin", "https://untrusted.example");
    const csrf = createControlPlaneRpcClient(plane.origin, csrfHeaders);
    expect(await bob.integrations.connections()).toEqual([]);
    // The owner's workspace lists only the owner's connections.
    expect(
      (await client.integrations.connections()).map(
        (connection) => `${connection.integration}.${connection.name}`,
      ),
    ).toEqual(
      expect.arrayContaining(["approval_mcp.personal", "approval_api.other"]),
    );
    await expect(
      createControlPlaneRpcClient(plane.origin).integrations.connections(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // Cookies on cross-origin requests are dropped before RPC handling.
    await expect(csrf.integrations.connections()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    for (const integration of [
      "approval_mcp",
      "approval_api",
      "google_gmail",
    ]) {
      const connection = (
        await authenticatedRpc.integrations.connections()
      ).find(
        (entry) =>
          entry.integration === integration && entry.name === "personal",
      )!;
      expect(connection).toBeDefined();
      const tools = (
        await client.integrations.search({ query: "", integration })
      ).tools.filter((tool) => tool.connection === "personal");
      const described = await Promise.all(
        tools.map(
          async (tool) =>
            await client.integrations.describe({ address: tool.address }),
        ),
      );
      const read = described.find((tool) => !tool.requiresApproval)!;
      const write = described.find((tool) => tool.requiresApproval)!;
      expect(read).toBeDefined();
      expect(write).toBeDefined();
      const args = integration === "approval_mcp" ? { marker: "allowed" } : {};
      const routed = await agent.run(`
        var found = await tools.search({ query: ${JSON.stringify(read.name)} });
        if (!found.ok) throw new Error(JSON.stringify(found));
        var path = ${JSON.stringify(`integrations.${read.address}`)};
        if (!found.data.tools.some(tool => tool.path === path)) throw new Error("Tool not discovered");
        var schema = await tools.describe.tool({ path });
        if (!schema.ok) throw new Error(JSON.stringify(schema));
        var result = await tools[path](${JSON.stringify(args)});
        if (!result.ok) throw new Error(JSON.stringify(result));
        ({ provider: ${JSON.stringify(integration)}, result: result.data });
      `);
      expect(routed).toMatchObject([{ result: { isError: false } }]);
      expect(JSON.stringify(routed[0]?.result)).toContain(
        integration === "approval_mcp"
          ? "MCP received: allowed"
          : integration === "google_gmail"
            ? "google-document"
            : "fixture-item",
      );
      const invokeWrite = async () =>
        await client.integrations.invoke({
          address: write.address,
          arguments: args,
        });
      const before = () =>
        integration === "approval_mcp"
          ? mcpApi.calls.length
          : integrationApi.requests.length;
      expect(
        (
          await client.integrations.invoke({
            address: read.address,
            arguments: args,
          })
        ).status,
        integration,
      ).toBe("completed");
      const noWriteCount = before();
      expect((await invokeWrite()).status).toBe("completed");
      expect((await invokeWrite()).status).toBe("completed");
      expect(before()).toBe(noWriteCount + 2);
      expect(
        await client.integrations.invoke({
          address: write.address.replace(".personal.", ".other."),
          arguments: args,
        }),
      ).toMatchObject({ status: "completed" });
      // The approval fallback does not override explicit native restrictions.
      const block = await plane.integrations!.withUser(userId, (executor) =>
        executor.policies.create({
          owner: Owner.make("user"),
          pattern: write.address.slice("tools.".length),
          action: "block",
        }),
      );
      if (block instanceof Error) throw block;
      expect(await invokeWrite()).toEqual({ status: "blocked" });
      const removed = await plane.integrations!.withUser(userId, (executor) =>
        executor.policies.remove({ owner: Owner.make("user"), id: block.id }),
      );
      if (removed instanceof Error) throw removed;
      expect(await invokeWrite()).toMatchObject({ status: "completed" });
      expect(
        (
          await client.integrations.invoke({
            address: read.address,
            arguments: args,
          })
        ).status,
      ).toBe("completed");
    }
    const policyCount = await plane.integrations!.withUser(userId, (executor) =>
      executor.policies.list(),
    );
    if (policyCount instanceof Error) throw policyCount;
    expect(policyCount).toHaveLength(1);
    const closed = await plane.integrations!.close();
    if (closed instanceof Error) throw closed;
    const reopened = await ControlPlane.start({
      logger: new Logger(),
      config: {
        deployment: "local",
        workspace: { deployment: "local" },
        appDataDir,
        port: 0,
        auth: testAuth,
      },
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec: async () => new Error("Must use saved catalogs"),
    });
    if (reopened instanceof Error) throw reopened;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const result = await reopened.close();
      if (result instanceof Error) throw result;
    });
    const saved = await reopened.integrations!.connections(userId);
    if (saved instanceof Error) throw saved;
    expect(saved).toHaveLength(6);
    const savedPolicies = await reopened.integrations!.withUser(
      userId,
      (executor) => executor.policies.list(),
    );
    expect(savedPolicies).toEqual(policyCount);
    for (const connection of saved.filter(
      (entry) => entry.name === "personal",
    )) {
      const tools = await reopened.integrations!.search({
        userId,
        query: "",
        integration: connection.integration,
      });
      if (tools instanceof Error) throw tools;
      const schemas = await Promise.all(
        tools.tools
          .filter((tool) => tool.connection === "personal")
          .map(
            async (tool) =>
              await reopened.integrations!.describe({
                userId,
                address: tool.address,
              }),
          ),
      );
      const write = schemas.find(
        (schema) => !(schema instanceof Error) && schema.requiresApproval,
      );
      if (write === undefined || write instanceof Error)
        throw new Error("Missing persisted write tool");
      const args: Record<string, string> =
        connection.integration === "approval_mcp"
          ? { marker: "after-restart" }
          : {};
      expect(
        await reopened.integrations!.invoke({
          userId,
          address: write.address,
          arguments: args,
        }),
      ).toMatchObject({ status: "completed" });
    }
    expect(
      await reopened.integrations!.withUser(userId, (executor) =>
        executor.policies.list(),
      ),
    ).toEqual(policyCount);
  },
);

controlPlaneTest(
  "discovers and invokes remote MCP tools with account isolation and native approval",
  async ({ plane, authenticatedRpc, appDataDir, mcpApi }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const client = createControlPlaneRpcClient(plane.origin, runtime.token);
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing test session");
    const userId = session.session.user.id;
    for (const authenticated of [false, true]) {
      const slug = authenticated ? "private-mcp" : "public-mcp";
      const setup = await plane.integrations!.withUser(userId, (executor) =>
        Effect.gen(function* () {
          yield* executor.mcp.addServer({
            name: slug,
            slug,
            endpoint: authenticated
              ? mcpApi.privateEndpoint
              : mcpApi.publicEndpoint,
            remoteTransport: "streamable-http",
            auth: authenticated
              ? {
                  kind: "header",
                  headerName: "Authorization",
                  prefix: "Bearer ",
                }
              : { kind: "none" },
          });
          return yield* executor.connections.create({
            owner: Owner.make("user"),
            name: ConnectionName.make("personal"),
            integration: IntegrationSlug.make(slug),
            template: AuthTemplateSlug.make(authenticated ? "header" : "none"),
            ...(authenticated ? { value: "fixture-mcp-key" } : { values: {} }),
          });
        }),
      );
      if (setup instanceof Error) throw setup;
      const found = await client.integrations.search({
        query: "echo_marker",
        integration: slug,
      });
      expect(found.tools).toHaveLength(1);
      const address = found.tools[0]!.address;
      expect(address).toBe(`tools.${slug}.user.personal.echo_marker`);
      expect(await client.integrations.describe({ address })).toMatchObject({
        inputSchema: {
          properties: { marker: { type: "string" } },
          required: ["marker"],
        },
      });
      expect(
        await client.integrations.invoke({
          address,
          arguments: { marker: slug },
        }),
      ).toEqual({
        status: "completed",
        result: { content: [{ type: "text", text: `MCP received: ${slug}` }] },
      });
      const policy = await plane.integrations!.withUser(userId, (executor) =>
        executor.policies.create({
          owner: Owner.make("user"),
          pattern: `${slug}.*`,
          action: "require_approval",
        }),
      );
      if (policy instanceof Error) throw policy;
      expect(
        await client.integrations.invoke({
          address,
          arguments: { marker: "not-approved" },
        }),
      ).toEqual({ status: "approval_required" });
    }
    expect(mcpApi.calls).toEqual(["public-mcp", "private-mcp"]);
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "mcp-bob@example.com",
    );
    await createControlPlaneRpcClient(
      plane.origin,
      bobHeaders,
    ).workspace.ensure();
    const bob = createControlPlaneRpcClient(
      plane.origin,
      (await readRuntimeSettings(appDataDir)).token,
    );
    expect(await bob.integrations.search({ query: "echo_marker" })).toEqual({
      tools: [],
      truncated: false,
    });
    await expect(
      bob.integrations.invoke({
        address: "tools.private-mcp.user.personal.echo_marker",
        arguments: { marker: "other-user" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const markerPath = join(appDataDir, "forbidden-mcp-process");
    const stdio = await plane.integrations!.withUser(userId, (executor) =>
      executor.mcp.addServer({
        name: "Forbidden process",
        slug: "stdio",
        transport: "stdio",
        command: process.execPath,
        args: [
          "-e",
          `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned')`,
        ],
      }),
    );
    if (stdio instanceof Error) throw stdio;
    // Executor can save stdio metadata, but must not start its process for discovery.
    expect(
      await client.integrations.search({ query: "", integration: "stdio" }),
    ).toEqual({ tools: [], truncated: false });
    expect(await fs.readdir(appDataDir)).not.toContain("forbidden-mcp-process");
    expect(mcpApi.calls).toEqual(["public-mcp", "private-mcp"]);
  },
);

controlPlaneTest(
  "discovers and invokes only the runtime owner's integration tools through RPC",
  async ({
    plane,
    authenticatedRpc,
    rpc,
    browserHeaders,
    appDataDir,
    integrationApi,
  }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const client = createControlPlaneRpcClient(plane.origin, runtime.token);
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing test session");
    const userId = session.session.user.id;
    const setup = await plane.integrations!.withUser(userId, (executor) =>
      Effect.gen(function* () {
        yield* executor.openapi.addSpec({
          slug: "rpc-api",
          name: "RPC fixture",
          authenticationTemplate: [
            {
              type: "apiKey",
              slug: "token",
              headers: {
                Authorization: ["Bearer ", { type: "variable", name: "token" }],
              },
            },
          ],
          spec: {
            kind: "blob",
            value: JSON.stringify({
              openapi: "3.0.0",
              info: { title: "RPC fixture", version: "1" },
              servers: [{ url: integrationApi.origin }],
              paths: {
                "/mutations/{id}": {
                  post: {
                    operationId: "write",
                    description: "Write a mutation",
                    parameters: [
                      {
                        name: "id",
                        in: "path",
                        required: true,
                        schema: { type: "string" },
                      },
                    ],
                    responses: { "200": { description: "OK" } },
                  },
                },
                "/lost": {
                  post: {
                    operationId: "loseResponse",
                    responses: { "200": { description: "OK" } },
                  },
                },
                "/error": {
                  post: {
                    operationId: "fail",
                    responses: { "200": { description: "OK" } },
                  },
                },
                "/slow": {
                  post: {
                    operationId: "wait",
                    responses: { "200": { description: "OK" } },
                  },
                },
              },
            }),
          },
        });
        return yield* executor.connections.create({
          owner: Owner.make("user"),
          name: ConnectionName.make("personal"),
          integration: IntegrationSlug.make("rpc-api"),
          template: AuthTemplateSlug.make("token"),
          value: "rpc-test-token",
        });
      }),
    );
    if (setup instanceof Error) throw setup;
    const discovered = await client.integrations.search({ query: "MUTATION" });
    expect(discovered.tools).toHaveLength(1);
    const address = discovered.tools[0]!.address;
    expect(discovered).toMatchObject({
      truncated: false,
      tools: [
        {
          integration: "rpc-api",
          connection: "personal",
          description: "Write a mutation",
        },
      ],
    });
    const schema = await client.integrations.describe({ address });
    expect(schema).toMatchObject({
      address,
      inputTypeScript: expect.any(String),
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    });
    const limited = await client.integrations.search({
      query: "",
      integration: "rpc-api",
      limit: 1,
    });
    expect(limited.tools).toHaveLength(1);
    expect(limited.truncated).toBe(true);

    for (const unauthorized of [
      rpc,
      authenticatedRpc,
      createControlPlaneRpcClient(plane.origin, browserHeaders),
    ]) {
      await expect(
        unauthorized.integrations.search({ query: "" }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        unauthorized.integrations.describe({ address }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        unauthorized.integrations.invoke({
          address,
          arguments: { id: "unauthorized" },
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
    await expect(
      client.integrations.search({ query: "", limit: 101 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A forged owner must be rejected, not accepted as extra routing metadata.
    const forged = { query: "", userId: "someone-else" };
    await expect(client.integrations.search(forged)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    for (const forbidden of [
      "executor.policies.create",
      "executor.openapi.addSpec",
    ]) {
      await expect(
        client.integrations.describe({ address: forbidden }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.integrations.invoke({ address: forbidden, arguments: {} }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "integration-bob@example.com",
    );
    await createControlPlaneRpcClient(
      plane.origin,
      bobHeaders,
    ).workspace.ensure();
    const bobRuntime = await readRuntimeSettings(appDataDir);
    const bob = createControlPlaneRpcClient(plane.origin, bobRuntime.token);
    expect(
      await bob.integrations.search({ query: "", integration: "rpc-api" }),
    ).toEqual({ tools: [], truncated: false });
    await expect(bob.integrations.describe({ address })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      bob.integrations.invoke({ address, arguments: { id: "stolen" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      integrationApi.requests.filter((request) =>
        request.url?.startsWith("/mutations/"),
      ),
    ).toEqual([]);

    expect(
      await client.integrations.invoke({
        address,
        arguments: { id: "accepted-17" },
      }),
    ).toEqual({ status: "completed", result: { written: "accepted-17" } });
    const invalid = await client.integrations.invoke({
      address,
      arguments: { id: "invalid", unexpected: true },
    });
    expect(invalid.status).toBe("failed");
    const policy = await plane.integrations!.withUser(userId, (executor) =>
      executor.policies.create({
        owner: Owner.make("user"),
        pattern: address.slice("tools.".length),
        action: "block",
      }),
    );
    if (policy instanceof Error) throw policy;
    expect(
      await client.integrations.invoke({
        address,
        arguments: { id: "blocked" },
      }),
    ).toEqual({ status: "blocked" });
    expect(await client.integrations.search({ query: "MUTATION" })).toEqual({
      tools: [],
      truncated: false,
    });
    await expect(
      client.integrations.describe({ address }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const changed = await plane.integrations!.withUser(userId, (executor) =>
      executor.policies.update({
        id: policy.id,
        owner: Owner.make("user"),
        action: "require_approval",
      }),
    );
    if (changed instanceof Error) throw changed;
    expect(
      await client.integrations.invoke({
        address,
        arguments: { id: "unapproved" },
      }),
    ).toEqual({ status: "approval_required" });
    expect(
      integrationApi.requests.filter((request) =>
        request.url?.startsWith("/mutations/"),
      ),
    ).toEqual([
      { url: "/mutations/accepted-17", authorization: "Bearer rpc-test-token" },
    ]);

    const tools = await client.integrations.search({
      query: "",
      integration: "rpc-api",
    });
    const lost = tools.tools.find((tool) =>
      tool.name.includes("loseResponse"),
    )!;
    expect(
      await client.integrations.invoke({
        address: lost.address,
        arguments: {},
      }),
    ).toMatchObject({ status: "failed", code: "outcome_unknown" });
    expect(
      integrationApi.requests.filter((request) => request.url === "/lost"),
    ).toHaveLength(1);
    const failed = tools.tools.find((tool) => tool.name.endsWith("fail"))!;
    expect(
      await client.integrations.invoke({
        address: failed.address,
        arguments: {},
      }),
    ).toMatchObject({ status: "failed", code: "tool_failed" });
    const slow = tools.tools.find((tool) => tool.name.endsWith("wait"))!;
    const controller = new AbortController();
    const waiting = client.integrations.invoke(
      { address: slow.address, arguments: {} },
      { signal: controller.signal },
    );
    await expect
      .poll(
        () =>
          integrationApi.requests.filter((request) => request.url === "/slow")
            .length,
      )
      .toBe(1);
    // A valid slow call must outlive initialization's 30-second deadline.
    expect(
      await Promise.race([
        waiting,
        new Promise<string>((done) =>
          setTimeout(() => done("pending"), 31_000),
        ),
      ]),
    ).toBe("pending");
    const cancelled = expect(waiting).rejects.toThrow();
    controller.abort();
    await cancelled;
    await expect.poll(() => integrationApi.disconnected).toEqual(["/slow"]);
    await authenticatedRpc.workspace.rotateRuntimeToken();
    await expect(
      client.integrations.invoke({ address, arguments: { id: "rotated" } }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const rotated = await readRuntimeSettings(appDataDir);
    expect(
      (
        await createControlPlaneRpcClient(
          plane.origin,
          rotated.token,
        ).integrations.search({ query: "MUTATION" })
      ).tools,
    ).toHaveLength(1);
  },
  60_000,
);

controlPlaneTest(
  "persists user-bound integration catalogs and native policies after restart",
  async ({ appDataDir, webRoot, workspaceProvider, integrationApi }) => {
    const databaseUrl = process.env.HALO_TEST_POSTGRES_URL;
    const config =
      databaseUrl === undefined
        ? {
            deployment: "local" as const,
            workspace: { deployment: "local" as const },
            appDataDir,
            port: 0,
            auth: testAuth,
          }
        : {
            deployment: "cloudRun" as const,
            workspace: {
              deployment: "gcp" as const,
              instanceTemplate: "test",
              projectId: "test",
              zone: "test",
            },
            port: 0,
            auth: testAuth,
            databaseUrl,
            origin: "https://control-plane.example.invalid",
            traceBucket: "test",
            workspaceServiceAccount: "test",
          };
    const plane = await ControlPlane.start({
      logger: new Logger(),
      config,
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec,
    });
    if (plane instanceof Error) throw plane;
    await using cleanup = new errore.AsyncDisposableStack();
    const lifetime = { open: true };
    cleanup.defer(async () => {
      if (lifetime.open) {
        const closed = await plane.close();
        if (closed instanceof Error) throw closed;
      }
    });
    const integrations = plane.integrations!;
    const read = async () =>
      await integrations.withUser("alice", (executor) =>
        executor.integrations.list(),
      );
    const [first, second] = await Promise.all([read(), read()]);
    if (first instanceof Error) throw first;
    expect(second).toEqual(first);
    expect(first.map((entry) => entry.slug)).toContain("google_gmail");
    expect(first.map((entry) => entry.slug)).not.toContain("google_meet");
    const policy = await integrations.withUser("alice", (executor) =>
      executor.policies.create({
        owner: Owner.make("user"),
        pattern: "google_gmail.*",
        action: "block",
      }),
    );
    if (policy instanceof Error) throw policy;
    const custom = await integrations.withUser("alice", (executor) =>
      executor.openapi.addSpec({
        slug: "private-api",
        name: "Alice's API",
        authenticationTemplate: [
          {
            type: "apiKey",
            slug: "token",
            headers: {
              Authorization: ["Bearer ", { type: "variable", name: "token" }],
            },
          },
        ],
        spec: {
          kind: "blob",
          value: JSON.stringify({
            openapi: "3.0.0",
            info: { title: "Private", version: "1" },
            servers: [{ url: integrationApi.origin }],
            paths: {
              "/items": {
                get: {
                  operationId: "listItems",
                  responses: { "200": { description: "OK" } },
                },
              },
            },
          }),
        },
      }),
    );
    if (custom instanceof Error) throw custom;
    const connection = await integrations.withUser("alice", (executor) =>
      executor.connections.create({
        owner: Owner.make("user"),
        name: ConnectionName.make("personal"),
        integration: IntegrationSlug.make("private-api"),
        template: AuthTemplateSlug.make("token"),
        value: "private-test-token",
      }),
    );
    if (connection instanceof Error) throw connection;
    expect(
      await integrations.withUser("bob", (executor) =>
        executor.policies.list(),
      ),
    ).toMatchObject([{ owner: "org", pattern: "*", action: "approve" }]);
    expect(
      await integrations.withUser("bob", (executor) =>
        executor.integrations.get(IntegrationSlug.make("private-api")),
      ),
    ).toBeNull();
    lifetime.open = false;
    const closed = await plane.close();
    expect(closed).toBeUndefined();
    expect(await read()).toBeInstanceOf(Error);

    const reopened = await ControlPlane.start({
      logger: new Logger(),
      config,
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec: async () =>
        new Error("Persisted presets must not fetch again"),
    });
    if (reopened instanceof Error) throw reopened;
    cleanup.defer(async () => {
      const reopenedClosed = await reopened.close();
      if (reopenedClosed instanceof Error) throw reopenedClosed;
    });
    expect(await reopened.integrations!.connections("alice")).toMatchObject([
      { address: connection.address },
    ]);
    expect(
      await reopened.integrations!.withUser("alice", (executor) =>
        executor.policies.list(),
      ),
    ).toEqual(
      expect.arrayContaining([
        policy,
        expect.objectContaining({
          owner: "org",
          pattern: "*",
          action: "approve",
        }),
      ]),
    );
    const persisted = await reopened.integrations!.withUser(
      "alice",
      (executor) =>
        executor.integrations.get(IntegrationSlug.make("private-api")),
    );
    expect(persisted).toMatchObject({
      slug: "private-api",
      name: "Alice's API",
    });
    const replica = await ControlPlane.start({
      logger: new Logger(),
      config,
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      allowLocalIntegrationUrls: true,
      getOpenAPISpec,
    });
    if (replica instanceof Error) throw replica;
    cleanup.defer(async () => {
      const result = await replica.close();
      if (result instanceof Error) throw result;
    });
    const reconnect = await reopened.integrations!.startSetup({
      userId: "alice",
      integration: "private-api",
      connectionName: "personal",
    });
    if (reconnect instanceof Error) throw reconnect;
    expect(
      await replica.integrations!.setup({
        userId: "bob",
        setupId: reconnect.setupId,
      }),
    ).toBeInstanceOf(Error);
    const submissions = await Promise.all(
      [reopened, replica].map(
        async (host) =>
          await host.integrations!.submitSetup({
            userId: "alice",
            setupId: reconnect.setupId,
            template: "token",
            values: { token: "replica-replacement-token" },
          }),
      ),
    );
    expect(
      submissions.filter((result) => result instanceof Error),
    ).toHaveLength(1);
    expect(
      await replica.integrations!.setup({
        userId: "alice",
        setupId: reconnect.setupId,
      }),
    ).toMatchObject({
      status: "ready",
      connection: { address: connection.address },
    });
    const invoked = await reopened.integrations!.withUser("alice", (executor) =>
      executor.execute(
        ToolAddress.make(`${connection.address}.items.listItems`),
        {},
      ),
    );
    if (databaseUrl !== undefined) {
      // Cloud configuration must retain its egress guard, even in a database test.
      expect(invoked).toBeInstanceOf(Error);
      expect(invoked).toMatchObject({
        cause: {
          cause: {
            cause: {
              reason: {
                cause: { detail: "Remote integrations require HTTPS" },
              },
            },
          },
        },
      });
      expect(integrationApi.requests).toEqual([]);
    } else {
      if (invoked instanceof Error) throw invoked;
      expect(JSON.stringify(invoked)).toContain("fixture-item");
      expect(
        integrationApi.requests.filter((request) => request.url === "/items"),
      ).toEqual([
        { url: "/items", authorization: "Bearer replica-replacement-token" },
      ]);
    }
  },
);

// Durable regression: a missing hash makes browsers silently skip the
// landing page's pre-paint theme script.
controlPlaneTest(
  "allows exactly the inline scripts of the HTML document it serves",
  async ({ plane, webRoot }) => {
    const themeScript =
      "\n  document.documentElement.dataset.theme = 'dark';\n";
    await fs.writeFile(
      join(webRoot, "landing.html"),
      `<script>${themeScript}</script><script src="/assets/app.js"></script>`,
    );
    const scriptSources = async (pathname: string) => {
      const response = await fetch(new URL(pathname, plane.origin));
      return response.headers
        .get("content-security-policy")!
        .split("; ")
        .find((directive) => directive.startsWith("script-src "));
    };
    const themeHash = crypto
      .createHash("sha256")
      .update(themeScript)
      .digest("base64");

    expect(await scriptSources("/landing.html")).toBe(
      `script-src 'self' 'wasm-unsafe-eval' 'sha256-${themeHash}'`,
    );
    expect(await scriptSources("/assets/app.js")).toBe(
      "script-src 'self' 'wasm-unsafe-eval'",
    );
  },
);

controlPlaneTest(
  "drains accepted integration work and rejects new work during shutdown",
  async ({ plane }) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const work = plane.integrations!.withUser("alice", (executor) =>
      Effect.gen(function* () {
        entered.resolve();
        yield* Effect.promise(async () => await resume.promise);
        return yield* executor.policies.list();
      }),
    );
    await entered.promise;
    const closing = plane.integrations!.close();
    expect(
      await plane.integrations!.withUser("bob", (executor) =>
        executor.policies.list(),
      ),
    ).toBeInstanceOf(Error);
    resume.resolve();
    expect(await work).toMatchObject([
      { owner: "org", pattern: "*", action: "approve" },
    ]);
    expect(await closing).toBeUndefined();
  },
);

controlPlaneTest(
  "releases startup resources when the integration key is invalid",
  async ({ appDataDir, webRoot, workspaceProvider }) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1");
    await events.once(probe, "listening");
    // SAFETY: A listening TCP server has AddressInfo, not a pipe address.
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) =>
      probe.close(() => resolveClose()),
    );
    const config = {
      deployment: "local" as const,
      workspace: { deployment: "local" as const },
      appDataDir,
      port,
      auth: testAuth,
    };
    const failed = await ControlPlane.start({
      logger: new Logger(),
      config,
      webRoot,
      workspaceProvider,
      integrationEncryptionKey: Buffer.alloc(1),
    });
    expect(failed).toBeInstanceOf(Error);
    const retried = await ControlPlane.start({
      logger: new Logger(),
      config,
      webRoot,
      workspaceProvider,
      integrationEncryptionKey,
      getOpenAPISpec,
    });
    if (retried instanceof Error) throw retried;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const closed = await retried.close();
      if (closed instanceof Error) throw closed;
    });
    expect((await fetch(`${retried.origin}/health`)).status).toBe(200);
  },
);

controlPlaneTest(
  "requires authentication to ensure a workspace",
  async ({ rpc }) => {
    await expect(rpc.workspace.ensure()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  },
);

controlPlaneTest(
  "rejects a desktop callback outside loopback",
  async ({ rpc }) => {
    await expect(
      rpc.auth.start({
        callback: "https://attacker.example/auth/callback",
        state: desktopAuthState,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  },
);

controlPlaneTest(
  "returns cancelled Google sign-in to the validated desktop callback",
  async ({ plane, rpc }) => {
    const callback = "http://127.0.0.1:49152/auth/callback";
    const started = await rpc.auth.start({ callback, state: desktopAuthState });
    const oauthState = new URL(started.authorizationUrl).searchParams.get(
      "state",
    );
    if (oauthState === null) throw new Error("OAuth state was not returned");
    const denied = new URL("/api/auth/callback/google", plane.origin);
    denied.searchParams.set("state", oauthState);
    denied.searchParams.set("error", "access_denied");
    const response = await fetch(denied, { redirect: "manual" });
    expect(response.status).toBe(302);
    const errorLocation = response.headers.get("location");
    if (errorLocation === null)
      throw new Error("OAuth cancellation did not redirect");
    const failure = await fetch(errorLocation, { redirect: "manual" });
    expect(failure.status).toBe(302);
    const location = failure.headers.get("location");
    if (location === null)
      throw new Error("Desktop cancellation did not redirect");
    const redirected = new URL(location);
    expect(redirected.origin + redirected.pathname).toBe(callback);
    expect(redirected.searchParams.get("state")).toBe(desktopAuthState);
    expect(redirected.searchParams.get("error")).toBe("access_denied");
    expect(redirected.searchParams.has("code")).toBe(false);
    expect(await rpc.auth.session()).toEqual({ status: "signed-out" });
  },
);

controlPlaneTest(
  "rejects non-loopback callbacks on the desktop error route",
  async ({ plane }) => {
    const failure = new URL("/api/desktop-auth/error", plane.origin);
    failure.searchParams.set(
      "callback",
      "https://attacker.example/auth/callback",
    );
    failure.searchParams.set("state", desktopAuthState);
    failure.searchParams.set("error", "access_denied");
    const response = await fetch(failure, { redirect: "manual" });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    failure.searchParams.delete("state");
    const incomplete = await fetch(failure, { redirect: "manual" });
    expect(incomplete.status).toBe(200);
    expect(incomplete.headers.get("location")).toBeNull();
    expect(await incomplete.text()).toContain(
      "Return to the app and try again",
    );
    const uncorrelated = await fetch(
      `${plane.origin}/api/desktop-auth/error?error=state_not_found`,
    );
    expect(uncorrelated.status).toBe(200);
    expect(await uncorrelated.text()).toContain(
      "Return to the app and try again",
    );
  },
);

controlPlaneTest(
  "exchanges a one-time code for a bearer session",
  async ({ appDataDir, plane, rpc }) => {
    const browserHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
    );
    const callback = "http://127.0.0.1:49152/auth/callback";
    const complete = new URL("/api/desktop-auth/complete", plane.origin);
    complete.searchParams.set("callback", callback);
    complete.searchParams.set("state", desktopAuthState);

    const completion = await fetch(complete, {
      headers: browserHeaders,
      redirect: "manual",
    });
    expect(completion.status).toBe(302);
    const location = completion.headers.get("location");
    if (location === null) throw new Error("Desktop sign-in did not complete");
    const redirected = new URL(location);
    expect(redirected.origin + redirected.pathname).toBe(callback);
    expect(redirected.searchParams.get("state")).toBe(desktopAuthState);
    const code = redirected.searchParams.get("code");
    if (code === null) throw new Error("Desktop sign-in did not return a code");

    const payload = await rpc.auth.exchange({ code });
    expect(payload.user.email).toBe("desktop@example.com");

    const authenticated = createControlPlaneRpcClient(
      plane.origin,
      payload.token,
    );
    expect(await authenticated.auth.session()).toMatchObject({
      status: "signed-in",
      session: { user: { email: "desktop@example.com" } },
    });

    await expect(rpc.auth.exchange({ code })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  },
);

controlPlaneTest(
  "ensures one durable workspace for an authenticated user",
  async ({ authenticatedRpc }) => {
    const first = await authenticatedRpc.workspace.ensure();
    const second = await authenticatedRpc.workspace.ensure();

    expect(second).toEqual(first);
    expect(first.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(new Date(first.createdAt).toISOString()).toBe(first.createdAt);
  },
);

const sleepingAutomationTest = controlPlaneTest.extend<{
  sleepingProvider: {
    paused: boolean;
    clockReady: boolean;
    failClockOnResume: boolean;
    resumeAttempts: number;
    clockSyncAttempts: number;
  };
  workspaceProvider: WorkspaceProviderApi;
}>({
  // oxlint-disable-next-line eslint/no-empty-pattern -- Vitest fixture callbacks require destructured parameters.
  sleepingProvider: async ({}, use) => {
    await use({
      paused: true,
      clockReady: false,
      failClockOnResume: false,
      resumeAttempts: 0,
      clockSyncAttempts: 0,
    });
  },
  workspaceProvider: async ({ appDataDir, sleepingProvider }, use) => {
    const local = new LocalWorkspaceProvider({
      appDataDir,
      logger: new Logger(),
    });
    await use({
      ensure: async (input) => await local.ensure(input),
      getConnection: async () => {
        if (sleepingProvider.paused || !sleepingProvider.clockReady)
          return undefined;
        const connection = await local.getConnection();
        if (connection instanceof Error || connection === undefined)
          return connection;
        return {
          origin: connection.origin,
          authorization: {
            type: "headers" as const,
            value: {
              authorization: "Bearer test-workspace-token",
              "x-exedev-authorization": "test-private-token",
            },
          },
        };
      },
      getStatus: async () =>
        sleepingProvider.paused ? ("paused" as const) : ("running" as const),
      resume: async () => {
        sleepingProvider.resumeAttempts += 1;
        sleepingProvider.paused = false;
        if (sleepingProvider.failClockOnResume) {
          sleepingProvider.failClockOnResume = false;
          return new Error("guest clock synchronization failed");
        }
        sleepingProvider.clockReady = true;
      },
      synchronizeClock: async () => {
        sleepingProvider.clockSyncAttempts += 1;
        sleepingProvider.clockReady = true;
      },
    } satisfies WorkspaceProviderApi);
  },
});

sleepingAutomationTest.for([25, haloProtocolVersion])(
  "wakes a sleeping workspace and dispatches its due automation on protocol %i",
  async (
    protocol,
    { plane, authenticatedRpc, appDataDir, workspaceHost, sleepingProvider },
  ) => {
    workspaceHost.protocolVersion = protocol;
    const workspace = await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const published = await writeWorkspaceServerConnection({
      appDataDir,
      connection: {
        workspaceRoot: appDataDir,
        origin: workspaceHost.origin,
        token: "test-workspace-token",
      },
    });
    if (published instanceof Error) throw published;
    const endpoint = `${plane.origin}/api/workspace-runtime/automations/schedules`;
    const due = {
      automations: [
        {
          id: "morning-report",
          nextRunAt: new Date(Date.now() - 1000).toISOString(),
        },
      ],
    };
    const unauthorized = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify(due),
      headers: { authorization: "Bearer invalid" },
    });
    expect(unauthorized.status).toBe(401);
    const oldRoute = await fetch(
      `${plane.origin}/api/workspace-runtime/routines`,
      {
        method: "POST",
        body: JSON.stringify({ routines: due.automations }),
        headers: { authorization: `Bearer ${runtime.token}` },
      },
    );
    expect(oldRoute.status).toBe(404);
    const oldPayload = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify({ routines: due.automations }),
      headers: { authorization: `Bearer ${runtime.token}` },
    });
    expect(oldPayload.status).toBe(400);
    for (const body of ["{", "x".repeat(256 * 1024 + 1)]) {
      const malformed = await fetch(endpoint, {
        method: "POST",
        body,
        headers: { authorization: `Bearer ${runtime.token}` },
      });
      expect(malformed.status).toBe(400);
    }

    const invalid = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify({
        automations: [{ id: "bad", nextRunAt: "not a date" }],
      }),
      headers: { authorization: `Bearer ${runtime.token}` },
    });
    expect(invalid.status).toBe(400);
    const accepted = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify(due),
      headers: { authorization: `Bearer ${runtime.token}` },
    });
    expect(accepted.status).toBe(204);
    await vi.waitFor(() => {
      expect(sleepingProvider.paused).toBe(false);
      expect(workspaceHost.requests).toContain("/rpc/automations/runScheduled");
      expect(workspaceHost.scheduledProtocols).toContain(String(protocol));
      expect(workspaceHost.exeAuthorizations).toContain("test-private-token");
    });
    expect(workspace.id).toBe(runtime.workspaceId);
  },
);

sleepingAutomationTest(
  "repairs the guest clock after resume unpauses the VM but clock sync fails",
  async ({
    plane,
    authenticatedRpc,
    appDataDir,
    workspaceHost,
    sleepingProvider,
    logs,
  }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const published = await writeWorkspaceServerConnection({
      appDataDir,
      connection: {
        workspaceRoot: appDataDir,
        origin: workspaceHost.origin,
        token: "test-workspace-token",
      },
    });
    if (published instanceof Error) throw published;
    sleepingProvider.failClockOnResume = true;
    const now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(now);
    const endpoint = `${plane.origin}/api/workspace-runtime/automations/schedules`;
    const snapshot = {
      automations: [
        { id: "morning-report", nextRunAt: new Date(now - 1000).toISOString() },
      ],
    };
    const publish = async () =>
      await fetch(endpoint, {
        method: "POST",
        body: JSON.stringify(snapshot),
        headers: { authorization: `Bearer ${runtime.token}` },
      });
    try {
      expect((await publish()).status).toBe(204);
      await expect
        .poll(() =>
          logs.filter(
            (entry) => entry.data.event === "automation-schedule-wake-failed",
          ),
        )
        .toHaveLength(1);
      expect(
        logs.find(
          (entry) => entry.data.event === "automation-schedule-wake-failed",
        ),
      ).toMatchObject({
        level: "error",
        scopes: [
          { name: "control-plane", data: {} },
          { name: "automation-schedules", data: {} },
        ],
        data: { workspaceId: runtime.workspaceId },
      });
      expect(sleepingProvider.paused).toBe(false);
      expect(sleepingProvider.clockReady).toBe(false);
      expect(workspaceHost.requests).not.toContain(
        "/rpc/automations/runScheduled",
      );

      dateNow.mockReturnValue(now + 31_000);
      expect((await publish()).status).toBe(204);
      await vi.waitFor(() => {
        expect(sleepingProvider.clockSyncAttempts).toBe(1);
        expect(workspaceHost.requests).toContain(
          "/rpc/automations/runScheduled",
        );
      });
      expect(sleepingProvider.resumeAttempts).toBe(1);
    } finally {
      dateNow.mockRestore();
    }
  },
);

async function readRuntimeSettings(appDataDir: string) {
  const runtime: unknown = JSON.parse(
    await fs.readFile(join(appDataDir, workspaceRuntimeConfigFileName), "utf8"),
  );
  if (!Value.Check(workspaceRuntimeConfigSchema, runtime))
    throw new Error("Invalid assigned workspace service settings");
  return runtime;
}

controlPlaneTest(
  "derives workspace identity from its key and revokes the old key on rotation",
  async ({ plane, authenticatedRpc, appDataDir }) => {
    const alice = await authenticatedRpc.workspace.ensure();
    const aliceRuntime = await readRuntimeSettings(appDataDir);
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "runtime-bob@example.com",
    );
    const bobRpc = createControlPlaneRpcClient(plane.origin, bobHeaders);
    const bob = await bobRpc.workspace.ensure();
    const bobRuntime = await readRuntimeSettings(appDataDir);
    expect(bobRuntime.token).not.toBe(aliceRuntime.token);
    const identify = async (token: string) =>
      await fetch(
        `${plane.origin}/api/workspace-runtime/identity?workspaceId=${bob.id}`,
        {
          headers: {
            authorization: `Bearer ${token}`,
            "x-halo-workspace-id": bob.id,
          },
        },
      );
    expect(await (await identify(aliceRuntime.token)).json()).toEqual({
      workspaceId: alice.id,
    });
    expect(await (await identify(bobRuntime.token)).json()).toEqual({
      workspaceId: bob.id,
    });
    expect(await authenticatedRpc.workspace.rotateRuntimeToken()).toEqual(
      alice,
    );
    const rotated = await readRuntimeSettings(appDataDir);
    expect(rotated.token).not.toBe(aliceRuntime.token);
    expect(rotated.generation).toBe(2);
    expect((await identify(aliceRuntime.token)).status).toBe(401);
    expect(await (await identify(rotated.token)).json()).toEqual({
      workspaceId: alice.id,
    });
    expect(await (await identify(bobRuntime.token)).json()).toEqual({
      workspaceId: bob.id,
    });
    // A workspace key is a machine credential, never a user session, and
    // users cannot mint workspace keys themselves.
    const machine = createControlPlaneRpcClient(plane.origin, rotated.token);
    expect(await machine.auth.session()).toEqual({ status: "signed-out" });
    await expect(machine.workspace.rotateRuntimeToken()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const minted = await fetch(`${plane.origin}/api/auth/api-key/create`, {
      method: "POST",
      headers: bobHeaders,
    });
    expect(minted.status).toBe(404);
  },
);

controlPlaneTest(
  "restricts inference to workspace keys, the configured model, and bounded streaming requests",
  async ({ plane, authenticatedRpc, browserHeaders, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const endpoint = `${plane.origin}${workspaceInferencePath}/chat/completions`;
    const body = {
      model: togetherModel.id,
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    };
    const headers = {
      authorization: `Bearer ${runtime.token}`,
      "content-type": "application/json",
    };
    for (const rejectedHeaders of [browserHeaders, new Headers()]) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: rejectedHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(401);
    }
    for (const invalid of [
      { ...body, model: "some-other-model" },
      { ...body, stream: false },
      { ...body, messages: [] },
      { ...body, max_tokens: togetherModel.maxTokens + 1 },
    ]) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(invalid),
      });
      expect(response.status).toBe(400);
    }
    const malformed = await fetch(endpoint, {
      method: "POST",
      headers,
      body: "{",
    });
    expect(malformed.status).toBe(400);
    const oversized = await fetch(endpoint, {
      method: "POST",
      headers,
      body: "x".repeat(16 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    const wrongType = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: headers.authorization },
      body: "text",
    });
    expect(wrongType.status).toBe(415);
    expect((await fetch(endpoint, { headers })).status).toBe(405);
  },
);

const inferenceReply = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

controlPlaneTest(
  "streams the primary response without calling Gemini or exposing provider headers",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({
      status: 200,
      body: inferenceReply("Primary answer"),
    });
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-private-workspace": "private",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Primary answer");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-provider-secret")).toBeNull();
    expect(inferenceApi.requests).toHaveLength(1);
    expect(inferenceApi.requests[0]?.headers.authorization).toBe(
      "Bearer together-test",
    );
    expect(
      inferenceApi.requests[0]?.headers["x-private-workspace"],
    ).toBeUndefined();
  },
);

controlPlaneTest.for([429, 500, 502, 503, 504, 0])(
  "continues on Gemini after temporary primary failure %s with completed tool history",
  async (
    status,
    { plane, authenticatedRpc, appDataDir, inferenceApi, logs },
  ) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({
      status,
      body: '{"message":"Service unavailable"}',
    });
    inferenceApi.fallback.push({
      status: 200,
      body: inferenceReply("Continue with the remaining emails"),
    });
    const messages = [
      { role: "user", content: "Clean my inbox" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "archived-127",
            type: "function",
            function: { name: "exec", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "archived-127",
        content: "127 alerts already archived",
      },
    ];
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          max_tokens: 384_000,
          reasoning: { enabled: true },
          messages,
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      "Continue with the remaining emails",
    );
    expect(inferenceApi.requests.map((request) => request.path)).toEqual([
      "/primary",
      "/fallback",
    ]);
    expect(inferenceApi.requests[0]?.body.messages).toEqual(messages);
    const fallback = inferenceApi.requests[1];
    expect(fallback?.headers.authorization).toBe("Bearer vertex-test");
    expect(fallback?.body).toMatchObject({
      model: "google/gemini-3.8-flash",
      max_tokens: 65_536,
      reasoning_effort: "low",
      messages: [
        messages[0],
        {
          ...messages[1],
          tool_calls: [
            {
              ...messages[1]!.tool_calls![0],
              extra_content: {
                google: {
                  thought_signature: "skip_thought_signature_validator",
                },
              },
            },
          ],
        },
        messages[2],
      ],
    });
    expect(fallback?.body.reasoning).toBeUndefined();
    const warnings = logs.filter(
      (entry) => entry.data.event === "workspace-inference-fallback",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "warn",
      scopes: [
        { name: "control-plane", data: {} },
        { name: "http", data: {} },
        { name: "request", data: { requestId: expect.any(String) } },
        { name: "inference", data: {} },
      ],
      data: {
        event: "workspace-inference-fallback",
        primary: "deepseek-ai/DeepSeek-V4.1-Flash",
        fallback: "google/gemini-3.8-flash",
      },
    });
    expect(warnings[0]?.data.status).toBe(
      status === 0 ? "unavailable" : status,
    );
    expect(JSON.stringify(logs)).not.toMatch(
      /Clean my inbox|127 alerts already archived|Service unavailable|together-test|vertex-test/,
    );
  },
);

controlPlaneTest(
  "keeps concurrent inference request scopes separate and excludes private input",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi, logs }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push(
      { status: 429, body: "private-provider-first" },
      { status: 503, body: "private-provider-second" },
    );
    inferenceApi.fallback.push(
      { status: 200, body: inferenceReply("First response") },
      { status: 200, body: inferenceReply("Second response") },
    );
    const results = await Promise.all(
      ["first", "second"].map(async (name) => {
        const response = await fetch(
          `${plane.origin}${workspaceInferencePath}/chat/completions?token=private-query-${name}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "x-request-id": "private-client-request-id",
            },
            body: JSON.stringify({
              model: togetherModel.id,
              stream: true,
              messages: [{ role: "user", content: `private-prompt-${name}` }],
            }),
          },
        );
        expect(response.status).toBe(200);
        return await response.text();
      }),
    );
    expect(results.join("")).toContain("First response");
    expect(results.join("")).toContain("Second response");
    const warnings = logs.filter(
      (entry) => entry.data.event === "workspace-inference-fallback",
    );
    expect(warnings).toHaveLength(2);
    expect(warnings.map((entry) => entry.data.status)).toEqual(
      expect.arrayContaining([429, 503]),
    );
    const requestIds = warnings.map(
      (entry) =>
        entry.scopes.find((scope) => scope.name === "request")?.data.requestId,
    );
    expect(requestIds).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(requestIds).size).toBe(2);
    expect(JSON.stringify(logs)).not.toMatch(
      /private-|First response|Second response/,
    );
    expect(JSON.stringify(logs)).not.toContain(token);
  },
);

controlPlaneTest.for([400, 401, 402, 403, 404])(
  "keeps permanent primary failure %s visible without calling Gemini",
  async (status, { plane, authenticatedRpc, appDataDir, inferenceApi }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({
      status,
      body: '{"message":"Permanent failure"}',
    });
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ message: "Permanent failure" });
    expect(inferenceApi.requests).toHaveLength(1);
  },
);

controlPlaneTest(
  "exposes the fallback failure when both providers are unavailable",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({ status: 503, body: "Together unavailable" });
    inferenceApi.fallback.push({ status: 503, body: "Gemini unavailable" });
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Gemini unavailable");
    expect(inferenceApi.requests).toHaveLength(2);
  },
);

controlPlaneTest.for(["connection", "both-connections", "credentials"])(
  "ends the request cleanly when Gemini fails at the %s boundary",
  async (failure, { plane, authenticatedRpc, appDataDir, inferenceApi }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({
      status: failure === "both-connections" ? 0 : 503,
      body: "Together unavailable",
    });
    inferenceApi.fallback.push({ status: 0, body: "" });
    if (failure === "credentials") inferenceApi.vertexAuth.setCredentials({});
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("");
    expect(inferenceApi.requests).toHaveLength(
      failure === "credentials" ? 1 : 2,
    );
  },
);

controlPlaneTest(
  "finishes a bodyless provider response without hanging or calling Gemini",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({ status: 204, body: "" });
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(inferenceApi.requests).toHaveLength(1);
  },
);

controlPlaneTest(
  "does not switch providers after response streaming has started",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi, logs }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({
      status: 200,
      body: "data: partial answer\n\n",
      breakStream: true,
    });
    const response = await fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    await expect(response.text()).rejects.toThrow();
    expect(inferenceApi.requests).toHaveLength(1);
    await expect
      .poll(() =>
        logs.filter(
          (entry) => entry.data.event === "inference-provider-stream-failed",
        ),
      )
      .toHaveLength(1);
  },
);

controlPlaneTest(
  "cancels a pending model request without starting the fallback",
  async ({ plane, authenticatedRpc, appDataDir, inferenceApi, logs }) => {
    await authenticatedRpc.workspace.ensure();
    const { token } = await readRuntimeSettings(appDataDir);
    inferenceApi.primary.push({ status: 200, body: "", hold: true });
    const received = events.once(inferenceApi.events, "request");
    const closed = events.once(inferenceApi.events, "closed");
    const controller = new AbortController();
    const pending = fetch(
      `${plane.origin}${workspaceInferencePath}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: togetherModel.id,
          stream: true,
          messages: [{ role: "user", content: "Hello" }],
        }),
      },
    );
    const rejected = expect(pending).rejects.toThrow();
    await received;
    controller.abort();
    await rejected;
    await closed;
    expect(inferenceApi.requests).toHaveLength(1);
    expect(
      logs.filter((entry) => entry.level === "error" || entry.level === "warn"),
    ).toEqual([]);
  },
);

function createControlPlaneRpcClient(origin: string, token?: string | Headers) {
  const link = new RPCLink({
    origin,
    url: "/rpc",
    headers:
      token instanceof Headers
        ? token
        : token === undefined
          ? undefined
          : { authorization: `Bearer ${token}` },
  });
  // SAFETY: The control-plane origin serves controlPlaneContract at /rpc.
  return createORPCClient(link) as ControlPlaneClient;
}

async function createAuthenticatedHeaders(
  appDataDir: string,
  origin: string,
  email = "desktop@example.com",
  userId?: string,
) {
  using database = new DatabaseSync(join(appDataDir, "control-plane.db"));
  const auth = betterAuth({
    baseURL: origin,
    secret: testAuth.secret,
    database,
    plugins: [testUtils()],
  });
  const context = await auth.$context;
  const user = context.test.createUser({
    id: userId ?? crypto.randomUUID(),
    email,
    name: "Desktop User",
  });
  await context.test.saveUser(user);
  const login = await context.test.login({ userId: user.id });
  return login.headers;
}

controlPlaneTest(
  "rejects missing, invalid, browser-session and rotated credentials for trace uploads",
  async ({ plane, authenticatedRpc, appDataDir, browserHeaders }) => {
    const workspace = await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const endpoint = `${plane.origin}/api/traces/conversation/${"b".repeat(32)}`;
    const body = traceArchive(workspace.id, "b".repeat(32));
    for (const headers of [
      new Headers(),
      new Headers({ authorization: "Bearer invalid" }),
      browserHeaders,
    ]) {
      const response = await fetch(endpoint, { method: "POST", headers, body });
      expect(response.status).toBe(401);
    }
    await authenticatedRpc.workspace.rotateRuntimeToken();
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.token}`,
            "content-type": "application/gzip",
          },
          body,
        })
      ).status,
    ).toBe(401);
  },
);

controlPlaneTest(
  "rejects unsafe paths, oversized or malformed archives and mismatched record identities",
  async ({ plane, authenticatedRpc, appDataDir }) => {
    const workspace = await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const traceId = "c".repeat(32);
    const headers = {
      authorization: `Bearer ${runtime.token}`,
      "content-type": "application/gzip",
    };
    for (const path of [
      `/api/traces/%2e%2e%2fother/${traceId}`,
      `/api/traces/conversation/${traceId}/extra`,
      `/api/traces/conversation/not-a-trace`,
    ]) {
      expect(
        (
          await fetch(plane.origin + path, {
            method: "POST",
            headers,
            body: traceArchive(workspace.id, traceId),
          })
        ).status,
      ).toBe(400);
    }
    for (const body of [
      Buffer.from("not gzip"),
      gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1)),
      gzipSync("not json\n"),
      traceArchive(workspace.id, "d".repeat(32)),
      gzipSync("{}\n"),
      gzipSync("{}"),
    ]) {
      expect(
        (
          await fetch(`${plane.origin}/api/traces/conversation/${traceId}`, {
            method: "POST",
            headers,
            body,
          })
        ).status,
      ).toBe(400);
    }
  },
);

function traceArchive(
  workspaceId: string,
  traceId: string,
  content = "original",
) {
  return gzipSync(
    ["run.started", "run.finished"]
      .map((type, sequence) =>
        JSON.stringify({
          schemaVersion: 1,
          workspaceId,
          sessionId: "conversation",
          traceId,
          spanId: "1".repeat(16),
          sequence,
          timestamp: new Date(0).toISOString(),
          type,
          data: { content },
        }),
      )
      .join("\n") + "\n",
  );
}

controlPlaneTest(
  "scopes automation registrations to the runtime owner and ignores stale snapshots",
  async ({ plane, authenticatedRpc, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    const alice = await readRuntimeSettings(appDataDir);
    const endpoint = `${plane.origin}/api/workspace-runtime/automations`;
    const definition = {
      id: "schedules",
      revision: 1,
      name: "Incoming mail",
      enabled: true,
      activation: { type: "trigger", trigger: { type: "webhook" } },
    };
    const register = async (
      token: string,
      generation: number,
      enabled: boolean,
    ) =>
      await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          generation,
          automations: [{ ...definition, enabled }],
        }),
      });
    expect((await register("invalid", 1, true)).status).toBe(401);
    expect((await register(alice.token, 1, true)).status).toBe(204);
    expect((await register(alice.token, 3, false)).status).toBe(204);
    expect((await register(alice.token, 2, true)).status).toBe(204);
    const state = await fetch(`${endpoint}/${definition.id}`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(await state.json()).toMatchObject({
      automationId: definition.id,
      status: "paused",
      deliveries: [],
    });
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "automation-bob@example.com",
    );
    await createControlPlaneRpcClient(
      plane.origin,
      bobHeaders,
    ).workspace.ensure();
    const bob = await readRuntimeSettings(appDataDir);
    expect(
      (
        await fetch(`${endpoint}/${definition.id}`, {
          headers: { authorization: `Bearer ${bob.token}` },
        })
      ).status,
    ).toBe(404);
  },
);

controlPlaneTest(
  "delivers webhook events to a released protocol-25 workspace during rollout",
  async ({ plane, authenticatedRpc, appDataDir, workspaceHost }) => {
    await authenticatedRpc.workspace.ensure();
    const published = await writeWorkspaceServerConnection({
      appDataDir,
      connection: {
        workspaceRoot: appDataDir,
        origin: workspaceHost.origin,
        token: "test-workspace-token",
      },
    });
    if (published instanceof Error) throw published;
    const runtime = await readRuntimeSettings(appDataDir);
    const control = new ControlPlaneAutomationClient({
      origin: plane.origin,
      token: runtime.token,
    });
    const registered = await control.report(
      {
        generation: 1,
        automations: [
          {
            id: "released-webhook",
            revision: 1,
            name: "Released webhook",
            enabled: true,
            activation: { type: "trigger", trigger: { type: "webhook" } },
          },
        ],
      },
      new AbortController().signal,
    );
    if (registered instanceof Error) throw registered;
    const access = await control.webhookAccess({
      automationId: "released-webhook",
    });
    if (access instanceof Error) throw access;
    const accepted = await fetch(access.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ marker: "protocol25" }),
    });
    expect(accepted.status).toBe(202);
    await expect
      .poll(async () => await control.status("released-webhook"), {
        timeout: 3000,
      })
      .toMatchObject({
        deliveries: [{ status: "delivered", runId: "released-workspace-run" }],
      });
    expect(workspaceHost.eventProtocols).toEqual(["25"]);
  },
);

controlPlaneTest(
  "accepts private webhooks, deduplicates retries, and runs the saved action",
  { timeout: 15_000 },
  async ({ agent }) => {
    const automation = await agent.rpc.automations.save({
      name: "Webhook receipt",
      activation: { type: "trigger", trigger: { type: "webhook" } },
      action: {
        type: "runScript",
        command: 'cat "$HALO_AUTOMATION_EVENT_FILE" >> received.jsonl',
      },
    });
    const access = await agent.rpc.automations.webhookAccess({
      automationId: automation.id,
    });
    const state = await agent.rpc.automations.sourceStatus({
      automationId: automation.id,
    });
    expect(state).toMatchObject({
      status: "active",
      endpoint: access.endpoint,
    });
    expect(JSON.stringify(state)).not.toContain(access.token);
    const payload = { marker: "hello; $(touch unsafe)" };
    const send = async (
      url: string,
      body: typeof payload | undefined,
      token?: string,
    ) => {
      const headers = new Headers({
        "content-type": "application/json",
        "idempotency-key": "first",
      });
      if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
      return await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? payload),
      });
    };
    expect((await send(access.endpoint, payload)).status).toBe(401);
    const first = await send(access.url, payload);
    expect(first.status).toBe(202);
    // SAFETY: A successful webhook response follows the public delivery contract.
    const receipt = (await first.json()) as AutomationDelivery;
    expect(
      await (await send(access.endpoint, payload, access.token)).json(),
    ).toMatchObject({ eventId: receipt.eventId });
    expect((await send(access.url, { marker: "different" })).status).toBe(409);
    await expect
      .poll(
        async () =>
          await agent.rpc.automations.listRuns({ automationId: automation.id }),
        { timeout: 10_000 },
      )
      .toMatchObject([{ status: "completed", trigger: "event" }]);
    const lines = (
      await fs.readFile(join(agent.workspaceRoot, "received.jsonl"), "utf8")
    ).trim();
    expect(JSON.parse(lines)).toMatchObject({ payload });
    expect(lines).not.toContain(access.token);
    expect(
      await fs.access(join(agent.workspaceRoot, "unsafe")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    const rotated = await agent.rpc.automations.webhookAccess({
      automationId: automation.id,
      rotate: true,
    });
    expect(rotated.endpoint).toBe(access.endpoint);
    expect(rotated.token).not.toBe(access.token);
    expect((await send(access.url, payload)).status).toBe(401);
    expect((await send(rotated.url, payload)).status).toBe(202);
    await agent.rpc.automations.setEnabled({
      automationId: automation.id,
      enabled: false,
    });
    expect(
      (
        await agent.rpc.automations.sourceStatus({
          automationId: automation.id,
        })
      ).status,
    ).toBe("paused");
    expect((await send(rotated.url, payload)).status).toBe(410);
    expect(
      (await agent.rpc.automations.listRuns({ automationId: automation.id }))
        .length,
    ).toBe(1);
  },
);

function gmailDiscovery(origin: string) {
  const parameter = {
    userId: { type: "string", location: "path", required: true },
  };
  return JSON.stringify({
    discoveryVersion: "v1",
    id: "gmail:v1",
    name: "gmail",
    version: "v1",
    title: "Gmail fixture",
    rootUrl: `${origin}/`,
    servicePath: "",
    schemas: {
      WatchRequest: {
        type: "object",
        properties: {
          topicName: { type: "string" },
          labelIds: { type: "array", items: { type: "string" } },
          labelFilterBehavior: { type: "string" },
        },
      },
    },
    resources: {
      users: {
        methods: {
          getProfile: {
            id: "gmail.users.getProfile",
            path: "gmail/v1/users/{userId}/profile",
            httpMethod: "GET",
            parameters: parameter,
            response: { type: "object" },
          },
          watch: {
            id: "gmail.users.watch",
            path: "gmail/v1/users/{userId}/watch",
            httpMethod: "POST",
            parameters: parameter,
            request: { $ref: "WatchRequest" },
            response: { type: "object" },
          },
          stop: {
            id: "gmail.users.stop",
            path: "gmail/v1/users/{userId}/stop",
            httpMethod: "POST",
            parameters: parameter,
            response: { type: "object" },
          },
        },
        resources: {
          history: {
            methods: {
              list: {
                id: "gmail.users.history.list",
                path: "gmail/v1/users/{userId}/history",
                httpMethod: "GET",
                parameters: {
                  ...parameter,
                  startHistoryId: {
                    type: "string",
                    location: "query",
                    required: true,
                  },
                  pageToken: { type: "string", location: "query" },
                  maxResults: { type: "integer", location: "query" },
                  historyTypes: {
                    type: "string",
                    repeated: true,
                    location: "query",
                  },
                },
                response: { type: "object" },
              },
            },
          },
          messages: {
            methods: {
              get: {
                id: "gmail.users.messages.get",
                path: "gmail/v1/users/{userId}/messages/{id}",
                httpMethod: "GET",
                parameters: {
                  ...parameter,
                  id: { type: "string", location: "path", required: true },
                  format: { type: "string", location: "query" },
                  metadataHeaders: {
                    type: "string",
                    repeated: true,
                    location: "query",
                  },
                },
                response: { type: "object" },
              },
            },
          },
        },
      },
    },
  });
}

controlPlaneTest(
  "verifies Gmail push identity and fans matching mail into shared automation execution",
  { timeout: 60_000 },
  async ({
    browserHeaders,
    plane,
    authenticatedRpc,
    integrationApi,
    agent,
  }) => {
    integrationApi.gmail.enabled = true;
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in") throw new Error("Missing session");
    const configured = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        executor.openapi.configure(IntegrationSlug.make("google_gmail"), {
          authenticationTemplate: [
            {
              slug: "googleOAuth2",
              kind: "oauth2",
              authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
              tokenUrl: `${integrationApi.origin}/oauth/token`,
              scopes: ["read"],
            },
          ],
        }),
    );
    if (configured instanceof Error) throw configured;
    const oauthClient = await plane.integrations!.withUser(
      session.session.user.id,
      (executor) =>
        executor.oauth.createClient({
          owner: Owner.make("user"),
          slug: OAuthClientSlug.make("gmail-fixture"),
          grant: "authorization_code",
          clientId: "fixture-client",
          clientSecret: "fixture-secret",
          authorizationUrl: `${integrationApi.origin}/oauth/authorize`,
          tokenUrl: `${integrationApi.origin}/oauth/token`,
        }),
    );
    if (oauthClient instanceof Error) throw oauthClient;
    const setup = await authenticatedRpc.integrations.startSetup({
      integration: "google_gmail",
    });
    const authorization = await authenticatedRpc.integrations.submitSetup({
      setupId: setup.setupId,
      template: "googleOAuth2",
    });
    const state = new URL(authorization.authorizationUrl!).searchParams.get(
      "state",
    )!;
    expect(
      (
        await fetch(
          `${plane.origin}/api/integrations/oauth/callback?state=${encodeURIComponent(state)}&code=gmail-code`,
          { redirect: "manual", headers: browserHeaders },
        )
      ).status,
    ).toBe(303);
    const ready = await authenticatedRpc.integrations.setup({
      setupId: setup.setupId,
    });
    if (ready.status !== "ready" || ready.connection === undefined)
      throw new Error("Gmail setup did not finish");
    // The connection records the mailbox it reads.
    expect(ready.connection.accountLabel).toBe("mailbox@example.net");
    expect(await agent.rpc.automations.gmailConnections()).toMatchObject([
      { address: ready.connection.address },
    ]);
    const automation = await agent.rpc.automations.save({
      name: "Invoices",
      activation: {
        type: "trigger",
        trigger: {
          type: "gmail",
          event: "messageReceived",
          connectionAddress: ready.connection.address,
          from: "billing@example.org",
          subjectContains: "Invoice",
        },
      },
      action: {
        type: "runScript",
        command: 'cat "$HALO_AUTOMATION_EVENT_FILE" >> gmail-received.jsonl',
      },
    });
    await expect
      .poll(
        async () =>
          await agent.rpc.automations.sourceStatus({
            automationId: automation.id,
          }),
        { timeout: 15_000 },
      )
      .toMatchObject({ status: "active", emailAddress: "mailbox@example.net" });
    expect(integrationApi.gmail.watches).toBe(1);
    const second = await agent.rpc.automations.save({
      name: "All incoming mail",
      activation: {
        type: "trigger",
        trigger: {
          type: "gmail",
          event: "messageReceived",
          connectionAddress: ready.connection.address,
        },
      },
      action: { type: "runScript", command: "true" },
    });
    await expect
      .poll(
        async () =>
          await agent.rpc.automations.sourceStatus({ automationId: second.id }),
        { timeout: 15_000 },
      )
      .toMatchObject({ status: "active" });
    expect(integrationApi.gmail.watches).toBe(1);
    integrationApi.gmail.messages.push(
      {
        id: "unmatched",
        historyId: 101,
        from: "other@example.org",
        subject: "Invoice",
        labels: ["INBOX"],
      },
      {
        id: "matched",
        historyId: 102,
        from: "Billing <billing@example.org>",
        subject: "Your INVOICE",
        labels: ["INBOX"],
      },
      {
        id: "sent",
        historyId: 103,
        from: "billing@example.org",
        subject: "Invoice",
        labels: ["INBOX", "SENT"],
      },
    );
    integrationApi.gmail.cursor = 103;
    const push = async (token = integrationApi.gmail.token()) =>
      await fetch(`${plane.origin}/api/automation-events/gmail`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: {
            data: Buffer.from(
              JSON.stringify({
                emailAddress: "mailbox@example.net",
                historyId: "103",
              }),
            ).toString("base64"),
          },
        }),
      });
    expect(
      (await push(integrationApi.gmail.token("wrong@halo.test"))).status,
    ).toBe(401);
    expect(
      (await push(integrationApi.gmail.token(undefined, "https://wrong.test")))
        .status,
    ).toBe(401);
    expect((await push()).status).toBe(204);
    await expect
      .poll(
        async () =>
          await agent.rpc.automations.listRuns({ automationId: automation.id }),
        { timeout: 15_000 },
      )
      .toMatchObject([{ status: "completed", trigger: "event" }]);
    const event = JSON.parse(
      await fs.readFile(
        join(agent.workspaceRoot, "gmail-received.jsonl"),
        "utf8",
      ),
    );
    expect(event).toMatchObject({
      source: "gmail",
      payload: { messageId: "matched", emailAddress: "mailbox@example.net" },
    });
    expect((await push()).status).toBe(204);
    await expect
      .poll(
        async () =>
          (
            await agent.rpc.automations.sourceStatus({
              automationId: automation.id,
            })
          ).deliveries,
      )
      .toHaveLength(1);
    expect(
      integrationApi.requests.some((request) =>
        request.url?.includes("pageToken=1"),
      ),
    ).toBe(true);
    await expect
      .poll(async () =>
        (
          await agent.rpc.automations.listRuns({ automationId: second.id })
        ).filter((run) => run.status === "completed"),
      )
      .toHaveLength(2);
    integrationApi.gmail.expired = true;
    integrationApi.gmail.cursor = 110;
    expect((await push()).status).toBe(204);
    await expect
      .poll(
        async () =>
          (
            await agent.rpc.automations.sourceStatus({
              automationId: second.id,
            })
          ).detail,
      )
      .toContain("history expired");
    integrationApi.gmail.expired = false;
    integrationApi.gmail.rejected = true;
    expect((await push()).status).toBe(204);
    await expect
      .poll(
        async () =>
          (
            await agent.rpc.automations.sourceStatus({
              automationId: second.id,
            })
          ).status,
        { timeout: 15_000 },
      )
      .toBe("needsAttention");
    integrationApi.gmail.rejected = false;
    await agent.rpc.automations.setEnabled({
      automationId: automation.id,
      enabled: false,
    });
    await agent.rpc.automations.sourceStatus({ automationId: automation.id });
    integrationApi.gmail.messages.push({
      id: "after-gap",
      historyId: 111,
      from: "billing@example.org",
      subject: "Invoice",
      labels: ["INBOX"],
    });
    integrationApi.gmail.cursor = 111;
    expect((await push()).status).toBe(204);
    await expect
      .poll(
        async () =>
          (
            await agent.rpc.automations.listRuns({ automationId: second.id })
          ).filter((run) => run.status === "completed"),
        { timeout: 15_000 },
      )
      .toHaveLength(3);
    expect(
      (await agent.rpc.automations.listRuns({ automationId: automation.id }))
        .length,
    ).toBe(1);
    expect(integrationApi.gmail.stops).toBe(0);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    try {
      await expect
        .poll(() => integrationApi.gmail.watches, { timeout: 15_000 })
        .toBe(2);
      await agent.rpc.automations.setEnabled({
        automationId: second.id,
        enabled: false,
      });
      await agent.rpc.automations.sourceStatus({ automationId: second.id });
      // Advancing beyond the quiet reconcile deadline lets the last watch be stopped.
      clock.mockReturnValue(Date.now() + 6 * 60 * 1000);
      await expect
        .poll(() => integrationApi.gmail.stops, { timeout: 15_000 })
        .toBe(1);
    } finally {
      clock.mockRestore();
    }
  },
);

controlPlaneTest(
  "released protocol 3 clients retain authenticated workspace access",
  async ({ plane, browserHeaders }) => {
    const headers = new Headers(browserHeaders);
    headers.set("x-halo-protocol-version", "3");
    const legacy = createControlPlaneRpcClient(plane.origin, headers);
    expect(await legacy.server.info()).toMatchObject({
      protocolVersion: 6,
      supportedProtocols: [3, 5, 6],
    });
    expect(await legacy.auth.session()).toMatchObject({ status: "signed-in" });
    const workspace = await legacy.workspace.ensure();
    expect(workspace.id).toBeTruthy();
    expect(await legacy.workspace.status()).toEqual({ status: "running" });
    const unauthenticated = createControlPlaneRpcClient(
      plane.origin,
      new Headers({ "x-halo-protocol-version": "3" }),
    );
    await expect(unauthenticated.workspace.ensure()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    headers.set("x-halo-protocol-version", "999");
    const unsupported = createControlPlaneRpcClient(plane.origin, headers);
    await expect(unsupported.workspace.ensure()).rejects.toMatchObject({
      code: "UNSUPPORTED_PROTOCOL",
    });
  },
);

// Durable regression: reconnects must replace abandoned streams instead of
// accumulating the requests that exhausted the production gateway.
controlPlaneTest(
  "authenticates one-use WebSocket tickets and replaces abandoned subscriptions",
  { timeout: 30_000 },
  async ({ plane, browserHeaders, agent }) => {
    await using cleanup = new errore.AsyncDisposableStack();
    const clientId = crypto.randomUUID();
    const url = new URL("/workspace/rpc/socket", plane.origin);
    url.protocol = "ws:";
    const headers = new Headers(browserHeaders);
    headers.set("x-halo-client-id", clientId);
    const issue = async () => {
      const response = await fetch(`${plane.origin}/workspace/rpc/connect`, {
        method: "POST",
        headers,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      // SAFETY: Successful response from the product ticket endpoint.
      return (await response.json()) as { ticket: string };
    };
    const open = (ticket: string) => {
      const socket = new WebSocket(url, ["halo-rpc", `halo-ticket.${ticket}`]);
      cleanup.defer(() => socket.close());
      const api = createORPCClient<HaloClient>(
        new SocketRPCLink({
          connect: () => socket,
          headers: { "x-halo-protocol-version": String(haloProtocolVersion) },
        }),
      );
      return { socket, api };
    };
    const thread = await agent.rpc.thread.new();
    const ticket = await issue();
    const first = open(ticket.ticket);
    const updates = await first.api.thread.events(thread);
    expect((await updates.next()).value).toMatchObject({ type: "snapshot" });
    const duplicate = open(ticket.ticket);
    // Older Node WebSocket clients report failed upgrades via error while
    // leaving readyState at CONNECTING; observe the rejection itself.
    await new Promise<void>((complete) =>
      duplicate.socket.addEventListener("error", () => complete(), {
        once: true,
      }),
    );
    const pending = expect(updates.next()).rejects.toThrow();
    const second = open((await issue()).ticket);
    expect(await second.api.thread.snapshot(thread)).toMatchObject({});
    await pending;
    await expect.poll(() => first.socket.readyState).toBe(WebSocket.CLOSED);
    expect(second.socket.protocol).toBe("halo-rpc");
    const heartbeat = new Promise<string>((complete) =>
      second.socket.addEventListener("message", (event) => {
        if (event.data === "halo:pong") complete(event.data);
      }),
    );
    second.socket.send("halo:ping");
    expect(await heartbeat).toBe("halo:pong");
    let previous = second;
    for (let attempt = 0; attempt < 85; attempt++) {
      const replacement = open((await issue()).ticket);
      const watch = await replacement.api.server.watch();
      expect((await watch.next()).done).toBe(false);
      expect(await replacement.api.thread.snapshot(thread)).toMatchObject({});
      await expect
        .poll(() => previous.socket.readyState)
        .toBe(WebSocket.CLOSED);
      previous = replacement;
    }
    // A black-holed connection never reports close. Advance only wall time;
    // the real server deadline sweep must terminate it without client help.
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 91_000);
    await expect
      .poll(() => previous.socket.readyState, { timeout: 7_000 })
      .toBe(WebSocket.CLOSED);

    expect((await fetch(`${plane.origin}/health`)).status).toBe(200);
  },
);

controlPlaneTest(
  "rejects unauthenticated and foreign-origin socket ticket requests",
  async ({ plane, browserHeaders }) => {
    const headers = new Headers({ "x-halo-client-id": crypto.randomUUID() });
    expect(
      (
        await fetch(`${plane.origin}/workspace/rpc/connect`, {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(401);
    for (const [name, value] of browserHeaders) headers.set(name, value);
    headers.set("origin", "https://untrusted.example");
    expect(
      (
        await fetch(`${plane.origin}/workspace/rpc/connect`, {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(403);
  },
);

controlPlaneTest(
  "expires socket tickets and validates the connection request",
  async ({ plane, browserHeaders }) => {
    await using cleanup = new errore.AsyncDisposableStack();
    const headers = new Headers(browserHeaders);
    const endpoint = `${plane.origin}/workspace/rpc/connect`;
    expect((await fetch(endpoint, { method: "POST", headers })).status).toBe(
      400,
    );
    headers.set("x-halo-client-id", crypto.randomUUID());
    const response = await fetch(endpoint, { method: "POST", headers });
    expect(response.status).toBe(200);
    // SAFETY: Successful response from the product ticket endpoint.
    const { ticket } = (await response.json()) as { ticket: string };
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanup.defer(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(Date.now() + 61_000);
    const socket = new WebSocket(
      `${plane.origin.replace("http:", "ws:")}/workspace/rpc/socket`,
      ["halo-rpc", `halo-ticket.${ticket}`],
    );
    cleanup.defer(() => socket.close());
    await new Promise<void>((complete) =>
      socket.addEventListener("error", () => complete(), { once: true }),
    );
    expect((await fetch(endpoint, { method: "POST", headers })).status).toBe(
      200,
    );
  },
);

controlPlaneTest(
  "a ticket cannot reconnect a signed-out session",
  async ({ plane, browserHeaders }) => {
    await using cleanup = new errore.AsyncDisposableStack();
    const headers = new Headers(browserHeaders);
    headers.set("x-halo-client-id", crypto.randomUUID());
    const response = await fetch(`${plane.origin}/workspace/rpc/connect`, {
      method: "POST",
      headers,
    });
    expect(response.status).toBe(200);
    // SAFETY: Successful response from the product ticket endpoint.
    const { ticket } = (await response.json()) as { ticket: string };
    const signedOut = await fetch(`${plane.origin}/api/auth/sign-out`, {
      method: "POST",
      headers: browserHeaders,
    });
    expect(signedOut.status).toBe(200);
    const socket = new WebSocket(
      `${plane.origin.replace("http:", "ws:")}/workspace/rpc/socket`,
      ["halo-rpc", `halo-ticket.${ticket}`],
    );
    cleanup.defer(() => socket.close());
    await new Promise<void>((complete) =>
      socket.addEventListener("error", () => complete(), { once: true }),
    );
  },
);

// Durable: prevent browser-controlled identity from crossing the owner gateway.
controlPlaneTest.extend({
  workspaceProvider: async ({ workspaceHost }, use) =>
    await use(workspaceHost.provider),
})(
  "workspace gateway strips forged extension authority",
  async ({ plane, authenticatedRpc, browserHeaders, workspaceHost }) => {
    await authenticatedRpc.workspace.ensure();
    const headers = new Headers(browserHeaders);
    headers.set("x-halo-viewer-id", "attacker");
    headers.set("x-halo-viewer-role", "owner");
    headers.set("x-halo-viewer-email", "attacker@example.com");
    headers.set("x-halo-extension-token", "attacker");
    const response = await fetch(`${plane.origin}/workspace/headers`, {
      headers,
    });
    expect(response.status).toBe(200);
    const forwarded = await response.json();
    for (const header of [
      "x-halo-viewer-id",
      "x-halo-viewer-role",
      "x-halo-viewer-email",
      "x-halo-extension-token",
    ])
      expect(forwarded).not.toHaveProperty(header);
    expect(workspaceHost.requests).toContain("/headers");
  },
);

controlPlaneTest(
  "creator hosts never reach Halo routes, and Halo ignores its cookies from other origins",
  async ({ plane, browserHeaders }) => {
    const port = new URL(plane.origin).port;
    // Raw requests, so dot segments and encodings reach the server unnormalized.
    const status = async (ctx: {
      host: string;
      path: string;
      headers?: Record<string, string>;
    }) =>
      await new Promise<number>((settle, reject) => {
        const request = http.request(
          {
            host: "127.0.0.1",
            port: Number(port),
            path: ctx.path,
            headers: { host: ctx.host, ...ctx.headers },
          },
          (response) => {
            response.resume();
            settle(response.statusCode!);
          },
        );
        request.on("error", reject);
        request.end();
      });
    const creator = `creator.localhost:${port}`;
    for (const path of [
      "/rpc/server/info",
      "/api/auth/get-session",
      "/workspace/health",
      "/api/apps/handoff",
      "/health",
      "/",
      "//books/view/",
      "/books/view/..%2f..%2frpc",
      "/books/%2e%2e/rpc",
      "/books/view/../../rpc",
      "/books\\view/",
    ])
      expect([path, await status({ host: creator, path })]).toEqual([
        path,
        404,
      ]);
    expect(
      await status({
        host: creator,
        path: "/books/view/",
        headers: { connection: "upgrade", upgrade: "websocket" },
      }),
    ).toBe(404);
    expect(await status({ host: `127.0.0.1:${port}`, path: "/health" })).toBe(
      200,
    );

    const headers = new Headers(browserHeaders);
    headers.set("x-halo-protocol-version", "6");
    expect(
      await createControlPlaneRpcClient(plane.origin, headers).auth.session(),
    ).toMatchObject({ status: "signed-in" });
    for (const origin of [
      `http://${creator}`,
      "null",
      "https://evil.example",
    ]) {
      headers.set("origin", origin);
      expect(
        await createControlPlaneRpcClient(plane.origin, headers).auth.session(),
      ).toEqual({ status: "signed-out" });
    }
  },
);

controlPlaneTest(
  "publisher settings authenticate the owner and reject invalid or competing handles",
  async ({ plane, authenticatedRpc: alice, rpc, appDataDir }) => {
    await expect(rpc.apps.publisher()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      rpc.apps.checkPublisherHandle({ handle: "unused" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      rpc.apps.renamePublisher({ handle: "unused" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const original = await alice.apps.publisher();
    expect(original.origin).toBe(
      `http://${original.handle}.localhost:${new URL(plane.origin).port}`,
    );
    expect(
      await alice.apps.checkPublisherHandle({ handle: original.handle }),
    ).toMatchObject({ available: true });
    for (const handle of [
      "",
      "Upper",
      "-first",
      "last-",
      "a.b",
      "https://evil.test",
      "a".repeat(42),
      "admin",
      "www",
    ]) {
      expect(await alice.apps.checkPublisherHandle({ handle })).toMatchObject({
        available: false,
      });
      await expect(
        alice.apps.renamePublisher({ handle }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    const bobHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "publisher-bob@example.com",
    );
    bobHeaders.set("origin", plane.origin);
    const bob = createControlPlaneRpcClient(plane.origin, bobHeaders);
    const bobOriginal = await bob.apps.publisher();
    expect(
      await alice.apps.checkPublisherHandle({ handle: bobOriginal.handle }),
    ).toMatchObject({ available: false });
    const results = await Promise.allSettled([
      alice.apps.renamePublisher({ handle: "contested" }),
      bob.apps.renamePublisher({ handle: "contested" }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const renamed = await alice.apps.renamePublisher({
      handle: "alice-renamed",
    });
    expect(renamed.handle).toBe("alice-renamed");
    expect(await alice.apps.publisher()).toEqual(renamed);
    expect(
      await alice.apps.renamePublisher({ handle: "alice-renamed" }),
    ).toEqual(renamed);
    expect((await bob.apps.publisher()).handle).not.toBe("alice-renamed");
    bobHeaders.set("origin", "https://visitor.example");
    await expect(
      createControlPlaneRpcClient(
        plane.origin,
        bobHeaders,
      ).apps.renamePublisher({ handle: "forbidden" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

const publicAppTest = controlPlaneTest.extend<{
  workspaceProvider: WorkspaceProviderApi;
  publicApps: {
    store: AppStore;
    appId: string;
    request: (input: {
      path: string;
      method?: string;
      headers?: Record<string, string>;
    }) => Promise<{
      status: number;
      body: string;
      headers: http.IncomingHttpHeaders;
    }>;
  };
}>({
  workspaceProvider: async ({ workspaceHost }, use) =>
    await use(workspaceHost.provider),
  publicApps: async ({ plane, appDataDir }, use) => {
    const db = await DatabaseService.start({
      logger: new Logger(),
      config: { type: "sqlite", path: join(appDataDir, "control-plane.db") },
    });
    if (db instanceof Error) throw db;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const closed = await db.close();
      if (closed instanceof Error) throw closed;
    });
    const store = new AppStore({ db });
    const handle = await store.ensureHandle({
      userId: "public-app-owner",
      email: "creator@example.com",
    });
    if (handle instanceof Error) throw handle;
    const records: { appId: string }[] = [];
    for (const syncAccess of ["read-only", "shared", "actions"] as const) {
      const app = await store.create({
        ownerUserId: "public-app-owner",
        extensionId: syncAccess,
        slug: syncAccess,
        displayName: '<Reading & "list">',
        visibility: "public",
        members: [],
        syncAccess,
        actions: [],
      });
      if (app instanceof Error) throw app;
      const live = await store.advance({
        appId: app.appId,
        from: "frozen",
        to: "live",
      });
      if (live instanceof Error) throw live;
      records.push(live);
    }
    const port = Number(new URL(plane.origin).port);
    const host = `${handle}.localhost:${port}`;
    await use({
      store,
      appId: records[0]!.appId,
      request: async (input) =>
        await new Promise((complete, reject) => {
          const request = http.request(
            {
              host: "127.0.0.1",
              port,
              path: input.path,
              method: input.method ?? "GET",
              headers: { host, ...input.headers },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.on("end", () =>
                complete({
                  status: response.statusCode!,
                  body: Buffer.concat(chunks).toString(),
                  headers: response.headers,
                }),
              );
            },
          );
          request.on("error", reject);
          request.end();
        }),
    });
  },
});

// Durable: every public sync mode gets gateway chrome, with no changes to the app's assets or API.
publicAppTest(
  "public extension waitlist banner wraps every sync mode and preserves content routes",
  async ({ publicApps, workspaceHost }) => {
    for (const mode of ["read-only", "shared", "actions"]) {
      const response = await publicApps.request({
        path: `/${mode}/view/details?filter=one%26two`,
      });
      expect(response.status).toBe(200);
      expect(response.body).toContain("Halo is in private alpha.");
      expect(response.body).toContain("/halo-donut-transparent.png");
      expect(response.body).toContain(
        'title="&lt;Reading &amp; &quot;list&quot;&gt;"',
      );
      expect(response.body).toContain(
        `src="/${mode}/view/details?filter=one%26two"`,
      );
      expect(response.headers["content-security-policy"]).toContain(
        "form-action https://buttondown.com https://gethalo.dev",
      );
      const inner = await publicApps.request({
        path: `/${mode}/view/details?filter=one%26two`,
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(inner.status).toBe(200);
      expect(inner.body).not.toContain("Halo is in private alpha.");
      const navigation = await publicApps.request({
        path: `/${mode}/view/next`,
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      expect(navigation.status).toBe(200);
      expect(navigation.body).not.toContain("Halo is in private alpha.");
      const embedded = await publicApps.request({
        path: `/${mode}/view/`,
        headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      });
      expect(embedded.body).toContain("Halo is in private alpha.");
      expect(workspaceHost.requests).toContain(
        `/extensions/${mode}/view/details?filter=one%26two`,
      );
      expect(
        (await publicApps.request({ path: `/${mode}/view/assets/view.js` }))
          .body,
      ).not.toContain("Halo is in private alpha.");
      expect(
        (await publicApps.request({ path: `/${mode}/api/items` })).body,
      ).not.toContain("Halo is in private alpha.");
    }
    const head = await publicApps.request({
      path: "/read-only/view/",
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    const root = await publicApps.request({ path: "/read-only/" });
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe("/read-only/view/");
  },
);

// Durable: sharing visibility still controls whether a visitor can open a banner or app.
publicAppTest(
  "public extension waitlist banner follows the app's sharing visibility",
  async ({ publicApps }) => {
    const privateApp = await publicApps.store.updateAccess({
      appId: publicApps.appId,
      access: { visibility: "invited", members: ["member@example.com"] },
    });
    if (privateApp instanceof Error) throw privateApp;
    const invited = await publicApps.request({ path: "/read-only/view/" });
    expect(invited.status).toBe(302);
    expect(invited.body).not.toContain("Halo is in private alpha.");
    const hidden = await publicApps.store.updateAccess({
      appId: publicApps.appId,
      published: false,
    });
    if (hidden instanceof Error) throw hidden;
    const unpublished = await publicApps.request({ path: "/read-only/view/" });
    expect(unpublished.status).toBe(404);
    expect(unpublished.body).not.toContain("Halo is in private alpha.");
  },
);

type AppVmRemovalDriver = {
  failure: Error | undefined;
  snapshotFailure: boolean;
  available: boolean;
  snapshots: number;
  removed: Set<string>;
  appIds: Set<string>;
  origin: string;
};

const appRemovalTest = controlPlaneTest.extend<{
  removalSupported: boolean;
  appWorkspaceCollision: boolean;
  publicationComplete: boolean;
  templateDemo: boolean;
  templateCopy: boolean;
  workspaceProvider: WorkspaceProviderApi;
  vmRemoval: AppVmRemovalDriver;
  appRemoval: {
    appId: string;
    backup: string;
    reference: string;
    runtimeToken: string;
  };
}>({
  removalSupported: true,
  appWorkspaceCollision: false,
  publicationComplete: true,
  templateDemo: false,
  templateCopy: false,
  // oxlint-disable-next-line eslint/no-empty-pattern -- Native Vitest fixture signature.
  vmRemoval: async ({}, use) => {
    const state: AppVmRemovalDriver = {
      failure: undefined,
      snapshotFailure: false,
      available: true,
      snapshots: 0,
      removed: new Set<string>(),
      appIds: new Set<string>(),
      origin: "",
    };
    // The external app-VM RPC boundary supplies its latest frozen artifact.
    const server = http.createServer((request, response) => {
      if (request.url !== "/rpc/extensions/snapshotForRemoval") {
        response.writeHead(404).end();
        return;
      }
      state.snapshots += 1;
      response.setHeader("content-type", "application/json");
      if (state.snapshotFailure) {
        response.writeHead(400).end(
          JSON.stringify({
            json: {
              defined: false,
              inferable: true,
              code: "BAD_REQUEST",
              message: "Hosted snapshot is unavailable",
            },
          }),
        );
        return;
      }
      const buildId = "39ac4a1e-df81-492f-8f77-80a39e001cc6";
      const launcher = `import http from "node:http"; const server = http.createServer((_req, res) => res.end("latest hosted extension")); server.listen(0, "127.0.0.1", () => process.send("http://127.0.0.1:" + server.address().port + "/view/")); process.on("message", (message) => { if (message === "shutdown") server.close(() => process.exit(0)); });`;
      response.end(
        JSON.stringify({
          json: {
            files: {
              "package.json": JSON.stringify({
                name: "delete-me",
                halo: { displayName: "Delete me" },
              }),
              "latest.txt": "newest source from the VM",
            },
            assets: {},
            build: {
              "dist/start.mjs": Buffer.from(launcher).toString("base64"),
              "dist/current.json": Buffer.from(
                JSON.stringify(buildId),
              ).toString("base64"),
              [`dist/${buildId}/server.mjs`]:
                Buffer.from(launcher).toString("base64"),
            },
            data: "latest hosted data",
          },
        }),
      );
    });
    server.listen(0, "127.0.0.1");
    await events.once(server, "listening");
    // SAFETY: The fixture has started a numeric TCP listener before reading its address.
    const address = server.address() as AddressInfo;
    state.origin = `http://127.0.0.1:${address.port}`;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      server.closeAllConnections();
      await new Promise<void>((complete, reject) =>
        server.close((error) =>
          error === undefined ? complete() : reject(error),
        ),
      );
    });
    await use(state);
  },
  workspaceProvider: async (
    { appDataDir, vmRemoval, removalSupported, templateCopy },
    use,
  ) => {
    const local = new LocalWorkspaceProvider({
      appDataDir,
      logger: new Logger(),
    });
    await use({
      hostsSharedApps: true,
      ensure: async (input) => await local.ensure(input),
      getConnection: async (input) => {
        // Ready template copies only contact their owner's workspace to add a reference.
        if (templateCopy) return await local.getConnection();
        if (vmRemoval.removed.has(input.workspaceId)) return undefined;
        if (vmRemoval.appIds.has(input.workspaceId) && !vmRemoval.available)
          return undefined;
        if (vmRemoval.appIds.has(input.workspaceId))
          return {
            origin: vmRemoval.origin,
            authorization: { type: "bearer", value: "Bearer test-app-vm" },
          };
        return await local.getConnection();
      },
      removeAppVm: removalSupported
        ? async ({ appId }) => {
            if (vmRemoval.failure !== undefined) return vmRemoval.failure;
            vmRemoval.removed.add(appId);
          }
        : undefined,
    });
  },
  appRemoval: async (
    {
      plane,
      authenticatedRpc,
      appDataDir,
      agent,
      publicationComplete,
      templateDemo,
      templateCopy,
      appWorkspaceCollision,
      vmRemoval,
    },
    use,
  ) => {
    const session = await authenticatedRpc.auth.session();
    if (session.status !== "signed-in")
      throw new Error("Owner must be signed in");
    await authenticatedRpc.apps.publisher();
    const db = await DatabaseService.start({
      logger: new Logger(),
      config: { type: "sqlite", path: join(appDataDir, "control-plane.db") },
    });
    if (db instanceof Error) throw db;
    await using cleanup = new errore.AsyncDisposableStack();
    cleanup.defer(async () => {
      const closed = await db.close();
      if (closed instanceof Error) throw closed;
    });
    const store = new AppStore({ db });
    const templateId = crypto.randomUUID();
    // Resume a completed publication; no actual cloud VM is used by these tests.
    const app = await store.create({
      origin:
        templateDemo || templateCopy
          ? { kind: templateDemo ? "demo" : "template", templateId }
          : undefined,
      ownerUserId: session.session.user.id,
      extensionId: "delete-me",
      slug: "delete-me",
      displayName: "Delete me",
      visibility: "public",
      members: [],
      syncAccess: "read-only",
      actions: [],
    });
    if (app instanceof Error) throw app;
    if (appWorkspaceCollision) {
      const workspace = await authenticatedRpc.workspace.ensure();
      if (!(db.appClient instanceof DatabaseSync))
        throw new Error("Collision fixture needs SQLite");
      // Inject inconsistent persisted state: an app points at a main workspace.
      // Normal publication generates a fresh app ID, so this needs fault injection.
      db.appClient
        .prepare("UPDATE apps SET app_id = ? WHERE app_id = ?")
        .run(workspace.id, app.appId);
      db.appClient
        .prepare("UPDATE app_origins SET app_id = ? WHERE app_id = ?")
        .run(workspace.id, app.appId);
      app.appId = workspace.id;
    }
    vmRemoval.appIds.add(app.appId);
    const advanced = await store.advance({
      appId: app.appId,
      from: "frozen",
      to: templateCopy ? "ready" : publicationComplete ? "live" : "frozen",
    });
    if (advanced instanceof Error) throw advanced;
    if (templateCopy || !publicationComplete) {
      const source = join(agent.workspaceRoot, ".halo/extensions/delete-me");
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(
        join(source, "package.json"),
        JSON.stringify({ name: "delete-me" }),
      );
      await fs.writeFile(join(source, "private.txt"), "keep my local source");
      if (!templateCopy)
        await agent.rpc.extensions.freeze({
          id: app.extensionId,
          appId: app.appId,
        });
    } else {
      await agent.rpc.extensions.addRemote({
        id: app.extensionId,
        appId: app.appId,
        displayName: app.displayName,
        url: `${plane.origin}/delete-me/view/`,
      });
    }
    if (templateCopy) {
      const template = await store.createTemplate({
        templateId,
        ownerUserId: session.session.user.id,
        sourceAppId: crypto.randomUUID(),
        slug: "delete-me",
        displayName: "Delete me",
        description: "A template awaiting its workspace reference",
        artifact: JSON.stringify({
          files: {},
          assets: {},
          build: {},
          data: "",
        }),
        demoAppId: crypto.randomUUID(),
      });
      if (template instanceof Error) throw template;
      const ready = await store.markTemplateReady(templateId);
      if (ready instanceof Error) throw ready;
    }
    const backup = join(
      agent.workspaceRoot,
      ".halo/published-backups",
      app.appId,
    );
    await fs.mkdir(join(backup, "source"), { recursive: true });
    await fs.writeFile(
      join(backup, "source", "private.txt"),
      "private source and data",
    );
    await use({
      appId: app.appId,
      backup,
      reference: join(
        agent.workspaceRoot,
        ".halo/app-publication/delete-me.json",
      ),
      runtimeToken: new AppCredentials({ secret: testAuth.secret }).issue({
        appId: app.appId,
        generation: 1,
      }),
    });
  },
});

// Durable: app deletion is irreversible; enforce owner authorization and the unpublish prerequisite.
appRemovalTest(
  "removes only the owner's unpublished app and leaves its extension until extension delete",
  async ({
    appRemoval,
    authenticatedRpc,
    rpc,
    agent,
    plane,
    appDataDir,
    vmRemoval,
  }) => {
    const { appId, backup, reference } = appRemoval;
    await expect(rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      authenticatedRpc.apps.remove({ appId: "../bad" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const workspace = await authenticatedRpc.workspace.ensure();
    await expect(
      agent.rpc.apps.remove({ appId: workspace.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "App not found" });
    expect(vmRemoval.removed.has(workspace.id)).toBe(false);
    const otherHeaders = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "other-deleter@example.com",
    );
    otherHeaders.set("origin", plane.origin);
    await expect(
      createControlPlaneRpcClient(plane.origin, otherHeaders).apps.remove({
        appId,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "App not found" });
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Unpublish"),
    });
    expect(vmRemoval.removed.has(appId)).toBe(false);
    expect(await fs.readFile(join(backup, "source/private.txt"), "utf8")).toBe(
      "private source and data",
    );
    const unshared = await agent.rpc.apps.update({ appId, published: false });
    expect(unshared).toMatchObject({ published: false, stage: "live" });
    await expect(
      agent.rpc.extensions.delete({ id: "delete-me" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("halo app remove"),
    });
    await agent.rpc.apps.remove({ appId });
    expect(vmRemoval.removed.has(appId)).toBe(true);
    expect(await agent.rpc.apps.list()).toEqual([]);
    expect(await agent.rpc.extensions.list()).toEqual([]);
    const source = join(agent.workspaceRoot, ".halo/extensions/delete-me");
    const data = join(agent.workspaceRoot, ".halo/extension-data/delete-me");
    expect(await fs.readFile(join(source, "latest.txt"), "utf8")).toBe(
      "newest source from the VM",
    );
    expect(await fs.readFile(join(data, "tandem.json"), "utf8")).toBe(
      "latest hosted data",
    );
    expect(await fs.readFile(join(backup, "source/private.txt"), "utf8")).toBe(
      "private source and data",
    );
    await expect(fs.stat(reference)).rejects.toMatchObject({ code: "ENOENT" });
    await agent.rpc.extensions.delete({ id: "delete-me" });
    expect(await agent.rpc.extensions.list()).toEqual([]);
    for (const directory of [source, data, backup])
      await expect(fs.stat(directory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    await agent.rpc.extensions.delete({ id: "delete-me" });
    await agent.rpc.extensions.reload();
    expect(await agent.rpc.extensions.list()).toEqual([]);
  },
);

// Durable: even inconsistent app records must never authorize deleting a main workspace.
appRemovalTest.extend({ appWorkspaceCollision: true })(
  "protects a main workspace even when an app record points at it",
  async ({ appRemoval, agent, vmRemoval }) => {
    await agent.rpc.apps.update({ appId: appRemoval.appId, published: false });
    await expect(
      agent.rpc.apps.remove({ appId: appRemoval.appId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Main workspaces cannot be removed"),
    });
    expect(vmRemoval.removed.size).toBe(0);
    expect(vmRemoval.snapshots).toBe(0);
    expect(await agent.rpc.apps.list()).toMatchObject([
      { appId: appRemoval.appId, stage: "live" },
    ]);
    expect(await fs.readFile(appRemoval.reference, "utf8")).toContain(
      appRemoval.appId,
    );
    await expect(
      fs.stat(
        join(agent.workspaceRoot, ".halo/app-removals", appRemoval.appId),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

appRemovalTest.extend({
  appWorkspaceCollision: true,
  publicationComplete: false,
})(
  "protects a main workspace when an unfinished app is cancelled",
  async ({ appRemoval, agent, vmRemoval }) => {
    const before = await agent.rpc.apps.list();
    await expect(
      agent.rpc.apps.cancel({ appId: appRemoval.appId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Main workspaces cannot be removed"),
    });
    expect(vmRemoval.removed.size).toBe(0);
    expect(await agent.rpc.apps.list()).toEqual(before);
  },
);

appRemovalTest.extend({ publicationComplete: false })(
  "cancels an unfinished app while preserving its local project",
  async ({ appRemoval, agent, vmRemoval }) => {
    await agent.rpc.apps.cancel({ appId: appRemoval.appId });
    expect(vmRemoval.removed.has(appRemoval.appId)).toBe(true);
    expect(await agent.rpc.apps.list()).toEqual([]);
    expect(
      await fs.readFile(
        join(agent.workspaceRoot, ".halo/extensions/delete-me/private.txt"),
        "utf8",
      ),
    ).toBe("keep my local source");
    await expect(fs.stat(appRemoval.reference)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

appRemovalTest.extend({ templateCopy: true }).for([false, true])(
  "template conflict cleanup protects main workspaces (collision: %s)",
  async (
    collision,
    {
      appRemoval,
      agent,
      vmRemoval,
      appDataDir,
      plane,
      browserHeaders,
      authenticatedRpc,
    },
  ) => {
    if (collision) {
      const workspace = await authenticatedRpc.workspace.ensure();
      using database = new DatabaseSync(join(appDataDir, "control-plane.db"));
      // A ready app copy must never delete any registered main workspace.
      database
        .prepare("UPDATE workspace SET id = ? WHERE id = ?")
        .run(appRemoval.appId, workspace.id);
    }
    const headers = new Headers(browserHeaders);
    headers.set("origin", plane.origin);
    const response = await fetch(
      `${plane.origin}/api/templates/delete-me/install`,
      { method: "POST", headers },
    );
    expect(response.status).toBe(400);
    const message = await response.text();
    if (collision) {
      expect(message).toContain("Main workspaces cannot be removed");
      expect(vmRemoval.removed.size).toBe(0);
      expect(await agent.rpc.apps.list()).toMatchObject([
        { appId: appRemoval.appId },
      ]);
    } else {
      expect(message).toContain(
        "You already have an extension named delete-me",
      );
      expect(vmRemoval.removed.has(appRemoval.appId)).toBe(true);
      expect(await agent.rpc.apps.list()).toEqual([]);
    }
    expect(
      await fs.readFile(
        join(agent.workspaceRoot, ".halo/extensions/delete-me/private.txt"),
        "utf8",
      ),
    ).toBe("keep my local source");
  },
);

// Durable: failed deletion must revoke runtime authority and remain retryable without republishing.
appRemovalTest(
  "retries app removal without losing the saved extension or reviving the VM",
  async ({ appRemoval, agent, plane, vmRemoval }) => {
    const { appId, reference, backup, runtimeToken } = appRemoval;
    await agent.rpc.apps.update({ appId, published: false });
    const definition = async () =>
      await fetch(`${plane.origin}/api/app-runtime/definition`, {
        headers: { authorization: `Bearer ${runtimeToken}` },
      });
    expect((await definition()).status).toBe(200);
    vmRemoval.failure = new Error("Cloud VM removal unavailable");
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
    expect(vmRemoval.removed.has(appId)).toBe(false);
    expect(await agent.rpc.apps.list()).toMatchObject([
      { appId, stage: "removing", published: false },
    ]);
    expect((await definition()).status).toBe(401);
    await expect(
      agent.rpc.apps.update({ appId, published: true }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("removed"),
    });
    await expect(
      agent.rpc.apps.publish({
        extensionId: "delete-me",
        access: { visibility: "public", members: [] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(agent.rpc.apps.cancel({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      agent.rpc.apps.readSource({ appId, name: "package.json" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("removed"),
    });
    vmRemoval.failure = undefined;
    const blocked = join(agent.workspaceRoot, ".halo/extensions/delete-me");
    await fs.mkdir(blocked, { recursive: true });
    await fs.writeFile(join(blocked, "unrelated.txt"), "do not overwrite");
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(vmRemoval.removed.has(appId)).toBe(true);
    expect(await agent.rpc.apps.list()).toMatchObject([
      { appId, stage: "removing" },
    ]);
    expect(await fs.readFile(join(backup, "source/private.txt"), "utf8")).toBe(
      "private source and data",
    );
    expect(vmRemoval.snapshots).toBe(1);
    await fs.rm(blocked, { recursive: true });
    await agent.rpc.apps.remove({ appId });
    expect(await agent.rpc.apps.list()).toEqual([]);
    expect(await agent.rpc.extensions.list()).toEqual([]);
    expect(vmRemoval.snapshots).toBe(1);
    expect(await fs.readFile(join(blocked, "latest.txt"), "utf8")).toBe(
      "newest source from the VM",
    );
    await expect(fs.stat(reference)).rejects.toMatchObject({ code: "ENOENT" });
    await agent.rpc.extensions.delete({ id: "delete-me" });
    await expect(fs.stat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "App not found",
    });
  },
);

appRemovalTest.extend({ removalSupported: false })(
  "keeps the app when its host cannot remove VMs",
  async ({ appRemoval, agent, vmRemoval }) => {
    const { appId } = appRemoval;
    await agent.rpc.apps.update({ appId, published: false });
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This Halo deployment cannot remove app VMs",
    });
    expect(vmRemoval.removed.has(appId)).toBe(false);
    expect(await agent.rpc.apps.list()).toMatchObject([{ stage: "live" }]);
  },
);

appRemovalTest.extend({ publicationComplete: false })(
  "refuses to remove an unfinished publication",
  async ({ appRemoval, agent, vmRemoval }) => {
    const { appId } = appRemoval;
    await agent.rpc.apps.update({ appId, published: false });
    await expect(agent.rpc.apps.remove({ appId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("Publishing is not finished"),
    });
    expect(vmRemoval.removed.has(appId)).toBe(false);
  },
);

appRemovalTest.extend({ templateDemo: true })(
  "preserves template demos when removing apps",
  async ({ appRemoval, agent, vmRemoval }) => {
    await expect(
      agent.rpc.apps.remove({ appId: appRemoval.appId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Template demos cannot be removed as apps",
    });
    expect(vmRemoval.removed.has(appRemoval.appId)).toBe(false);
  },
);

appRemovalTest(
  "keeps the VM when its latest extension cannot be saved",
  async ({ appRemoval, agent, vmRemoval }) => {
    await agent.rpc.apps.update({ appId: appRemoval.appId, published: false });
    vmRemoval.snapshotFailure = true;
    await expect(
      agent.rpc.apps.remove({ appId: appRemoval.appId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Hosted snapshot is unavailable",
    });
    expect(vmRemoval.removed.has(appRemoval.appId)).toBe(false);
    expect(
      await fs.readFile(join(appRemoval.backup, "source/private.txt"), "utf8"),
    ).toBe("private source and data");
    vmRemoval.snapshotFailure = false;
    await agent.rpc.apps.remove({ appId: appRemoval.appId });
    expect(await agent.rpc.extensions.list()).toEqual([]);
  },
);

appRemovalTest(
  "does not remove an unreachable VM before saving its extension",
  async ({ appRemoval, agent, vmRemoval }) => {
    await agent.rpc.apps.update({ appId: appRemoval.appId, published: false });
    vmRemoval.available = false;
    await expect(
      agent.rpc.apps.remove({ appId: appRemoval.appId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("App VM is not reachable"),
    });
    expect(vmRemoval.removed.has(appRemoval.appId)).toBe(false);
    vmRemoval.available = true;
    await agent.rpc.apps.remove({ appId: appRemoval.appId });
    expect(
      await fs.readFile(
        join(agent.workspaceRoot, ".halo/extensions/delete-me/latest.txt"),
        "utf8",
      ),
    ).toBe("newest source from the VM");
  },
);

controlPlaneTest(
  "keeps marketing analytics disabled when no deployment ID is configured",
  async ({ plane, webRoot }) => {
    await fs.writeFile(
      join(webRoot, "index.html"),
      '<meta name="halo-ga-measurement-id" content="" /><main>Halo</main>',
    );
    const response = await fetch(plane.origin);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      'name="halo-ga-measurement-id" content=""',
    );
  },
);

// Durable: installed extensions must launch their own route, not Halo's root.
controlPlaneTest(
  "serves independent extension install manifests without credentials",
  async ({ plane, webRoot }) => {
    await fs.writeFile(
      join(webRoot, "index.html"),
      '<link rel="manifest" href="/manifest.json" /><main>Halo</main>',
    );
    await fs.copyFile(
      resolve(import.meta.dirname, "../../web-app/public/manifest.json"),
      join(webRoot, "manifest.json"),
    );
    for (const route of [
      "/extensions/fuel",
      "/extensions/fuel/",
      "/Extensions/fuel",
    ]) {
      const shell = await fetch(`${plane.origin}${route}`);
      const html = await shell.text();
      expect(html).toContain(
        '<meta name="halo-extension-id" content="fuel" />',
      );
      expect(html).not.toContain('rel="manifest"');
    }
    const fallback = await fetch(
      `${plane.origin}/manifest.json?extension=fuel`,
    );
    expect(await fallback.json()).toMatchObject({
      id: "/extensions/fuel",
      name: "fuel",
      short_name: "fuel",
      start_url: "/extensions/fuel",
    });

    const query = new URLSearchParams({
      extension: "fuel",
      name: 'Fuel & "Fitness" 🏃',
    });
    const manifestUrl = `${plane.origin}/manifest.json?${query.toString()}`;
    const response = await fetch(manifestUrl);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(await response.json()).toMatchObject({
      id: "/extensions/fuel",
      name: 'Fuel & "Fitness" 🏃',
      short_name: 'Fuel & "Fitness" 🏃',
      start_url: "/extensions/fuel",
      scope: "/",
      display: "standalone",
      icons: expect.arrayContaining([
        {
          src: "/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
      ]),
    });
    const head = await fetch(manifestUrl, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(
      response.headers.get("content-length"),
    );
    expect(await head.text()).toBe("");

    const other = await fetch(
      `${plane.origin}/manifest.json?extension=notes&name=Notes`,
    );
    expect(await other.json()).toMatchObject({
      id: "/extensions/notes",
      name: "Notes",
      start_url: "/extensions/notes",
    });
    const root = await fetch(`${plane.origin}/manifest.json`);
    expect(await root.json()).toMatchObject({
      id: "/",
      name: "Halo",
      start_url: "/",
    });
    expect(await (await fetch(plane.origin)).text()).toContain(
      '<link rel="manifest" href="/manifest.json" />',
    );
  },
);

async function writeStagingOverrides(webRoot: string) {
  await fs.mkdir(join(webRoot, "staging"), { recursive: true });
  await Promise.all([
    fs.writeFile(
      join(webRoot, "index.html"),
      '<meta name="halo-environment" content="" /><main>Halo</main>',
    ),
    fs.writeFile(join(webRoot, "logo.png"), "production logo"),
    fs.writeFile(join(webRoot, "icon.png"), "production icon"),
    fs.writeFile(join(webRoot, "staging", "logo.png"), "staging logo"),
  ]);
}

controlPlaneTest(
  "production ignores staging web overrides",
  async ({ plane, webRoot }) => {
    await writeStagingOverrides(webRoot);
    expect(await (await fetch(`${plane.origin}/logo.png`)).text()).toBe(
      "production logo",
    );
    expect(await (await fetch(`${plane.origin}/login`)).text()).toContain(
      'name="halo-environment" content=""',
    );
  },
);

const stagingPlaneTest = controlPlaneTest.extend({
  environment: "staging" as const,
});
stagingPlaneTest(
  "staging serves staging/ overrides at the root paths and marks the app shell",
  async ({ plane, webRoot }) => {
    await writeStagingOverrides(webRoot);
    const logo = await fetch(`${plane.origin}/logo.png`);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect(await logo.text()).toBe("staging logo");
    expect(await (await fetch(`${plane.origin}/icon.png`)).text()).toBe(
      "production icon",
    );
    expect(await (await fetch(`${plane.origin}/login`)).text()).toContain(
      'name="halo-environment" content="staging"',
    );
  },
);

const marketingPlaneTest = controlPlaneTest.extend({
  googleAnalyticsMeasurementId: "G-HALOTEST",
});
marketingPlaneTest(
  "serves deployment-specific GA configuration and permits the booking and analytics hosts",
  async ({ plane, webRoot }) => {
    await fs.writeFile(
      join(webRoot, "index.html"),
      '<meta name="halo-ga-measurement-id" content="" /><main>Halo</main>',
    );
    const response = await fetch(`${plane.origin}/newsletter/check-email`);
    const body = await response.text();
    expect(body).toContain(
      'name="halo-ga-measurement-id" content="G-HALOTEST"',
    );
    expect(Number(response.headers.get("content-length"))).toBe(
      Buffer.byteLength(body),
    );
    const policy = response.headers.get("content-security-policy");
    expect(policy).toContain(
      "frame-src 'self' https://cal.com https://app.cal.com",
    );
    expect(policy).toContain("connect-src 'self' https://buttondown.com ");
    expect(policy).toContain(
      "script-src 'self' https://app.cal.com https://www.googletagmanager.com",
    );
    expect(policy).toContain("https://*.google-analytics.com");
    expect(policy).not.toContain("'unsafe-inline' https://");
    const head = await fetch(plane.origin, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(
      response.headers.get("content-length"),
    );
    expect(await head.text()).toBe("");
  },
);

marketingPlaneTest(
  "keeps signed-in app responses and private routes free of marketing permissions",
  async ({ plane, webRoot, browserHeaders }) => {
    await fs.writeFile(
      join(webRoot, "index.html"),
      '<meta name="halo-ga-measurement-id" content="" /><main>Halo</main>',
    );
    for (const [pathname, headers] of [
      ["/", browserHeaders],
      ["/login", undefined],
      ["/settings", undefined],
    ] as const) {
      const response = await fetch(`${plane.origin}${pathname}`, { headers });
      expect(await response.text()).toContain(
        'name="halo-ga-measurement-id" content=""',
      );
      const policy = response.headers.get("content-security-policy")!;
      expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval';");
      expect(policy).toContain("connect-src 'self';");
      expect(policy).not.toContain("googletagmanager");
      expect(policy).not.toContain("google-analytics");
      expect(policy).not.toContain("cal.com");
    }
  },
);

// Durable: protects public attribution and isolation from authenticated Halo routes.
const marketingLinkTest = controlPlaneTest.extend({
  marketingAdminUserIds: ["marketing-admin"],
});

marketingLinkTest(
  "marketing short links resolve without a workspace or sign-in",
  async ({ plane, authenticatedRpc, workspaceHost, appDataDir }) => {
    const headers = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "admin@example.com",
      "marketing-admin",
    );
    headers.set("origin", plane.origin);
    const admin = createControlPlaneRpcClient(plane.origin, headers);
    const tags = {
      utm_source: "linkedin",
      utm_medium: "social",
      utm_campaign: "Halo & friends",
      utm_content: "first post",
      utm_term: "desktop",
    };
    await admin.marketing.create({ slug: "launch", tags });
    const port = new URL(plane.origin).port;
    const request = async (
      path: string,
      method = "GET",
      host = `go.localhost:${port}`,
      upgrade = false,
    ) =>
      await new Promise<{
        status: number;
        headers: http.IncomingHttpHeaders;
        body: string;
      }>((complete, reject) => {
        const outgoing = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path,
            method,
            headers: upgrade
              ? { host, connection: "upgrade", upgrade: "websocket" }
              : { host },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () =>
              complete({
                status: response.statusCode!,
                headers: response.headers,
                body: Buffer.concat(chunks).toString(),
              }),
            );
          },
        );
        outgoing.on("error", reject);
        outgoing.end();
      });
    for (const path of [
      "/launch",
      "/launch/",
      "/launch?utm_source=evil&url=https://evil.example&code=secret",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await request(path, method);
        expect(response.status).toBe(302);
        const destination = new URL(response.headers.location!);
        expect(destination.origin).toBe(plane.origin);
        expect(destination.pathname).toBe("/");
        expect(Object.fromEntries(destination.searchParams)).toEqual({
          utm_source: "linkedin",
          utm_medium: "social",
          utm_campaign: "Halo & friends",
          utm_content: "first post",
          utm_term: "desktop",
        });
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["set-cookie"]).toBeUndefined();
        expect(response.body).toBe("");
      }
    }
    expect(
      (await request("/launch", "GET", `GO.LOCALHOST:${port}`)).status,
    ).toBe(302);
    // Public marketing hostname isolation does not depend on a Host port spelling.
    for (const host of [
      "go.localhost:443",
      "go.localhost:12345",
      "go.localhost",
    ]) {
      expect((await request("/launch", "GET", host)).status).toBe(302);
      expect((await request("/rpc/marketing/list", "GET", host)).status).toBe(
        404,
      );
      expect(
        (await request("/workspace/health", "GET", host, true)).status,
      ).toBe(404);
    }
    for (const path of [
      "/",
      "/missing",
      "/toString",
      "/constructor",
      "/api/auth/get-session",
      "/rpc/server/info",
      "/workspace/health",
      "/launch/sync",
      "/%6caunch",
      "/other/../launch",
      "//launch",
      "/launch\\other",
    ]) {
      const response = await request(path);
      expect([path, response.status]).toEqual([path, 404]);
    }
    const post = await request("/launch", "POST");
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
    expect(
      (await request("/launch", "GET", `creator.localhost:${port}`)).status,
    ).toBe(404);
    expect((await request("/health", "GET", `127.0.0.1:${port}`)).status).toBe(
      200,
    );
    await expect(
      authenticatedRpc.apps.renamePublisher({ handle: "go" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await admin.marketing.update({
      slug: "launch",
      tags: { ...tags, utm_campaign: "updated" },
      enabled: true,
    });
    expect(
      new URL((await request("/launch")).headers.location!).searchParams.get(
        "utm_campaign",
      ),
    ).toBe("updated");
    await admin.marketing.update({ slug: "launch", tags, enabled: false });
    expect((await request("/launch")).status).toBe(404);
    expect((await request("/launch", "HEAD")).status).toBe(404);
    await admin.marketing.update({ slug: "launch", tags, enabled: true });
    expect((await request("/launch")).status).toBe(302);
    await admin.marketing.remove({ slug: "launch" });
    expect((await request("/launch")).status).toBe(404);
    expect(workspaceHost.requests).toEqual([]);
  },
);

controlPlaneTest(
  "marketing short links are absent until an administrator creates them",
  async ({ plane }) => {
    const port = new URL(plane.origin).port;
    const status = await new Promise<number>((complete, reject) => {
      const outgoing = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/launch",
          headers: { host: `go.localhost:${port}` },
        },
        (response) => {
          response.resume();
          complete(response.statusCode!);
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
    expect(status).toBe(404);
  },
);

const marketingAdminTest = controlPlaneTest.extend({
  marketingAdminUserIds: ["marketing-admin"],
});
const campaignTags = {
  utm_source: "linkedin",
  utm_medium: "social",
  utm_campaign: "launch",
};

marketingAdminTest(
  "marketing admin API creates, edits, disables and removes campaigns",
  async ({ plane, appDataDir }) => {
    const headers = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "admin@example.com",
      "marketing-admin",
    );
    headers.set("origin", plane.origin);
    const admin = createControlPlaneRpcClient(plane.origin, headers);
    expect(await admin.marketing.list()).toEqual([]);
    const input = { slug: "launch", tags: campaignTags };
    expect(await admin.marketing.create(input)).toEqual({
      ...input,
      enabled: true,
    });
    const competing = await Promise.allSettled([
      admin.marketing.create({ ...input, slug: "concurrent" }),
      admin.marketing.create({ ...input, slug: "concurrent" }),
    ]);
    expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(admin.marketing.create(input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const changed = {
      ...input,
      tags: { ...campaignTags, utm_content: "new & tagged" },
      enabled: false,
    };
    expect(await admin.marketing.update(changed)).toEqual(changed);
    expect(await admin.marketing.list()).toContainEqual(changed);
    await admin.marketing.remove({ slug: "launch" });
    expect((await admin.marketing.list()).map((c) => c.slug)).toEqual([
      "concurrent",
    ]);
    await expect(admin.marketing.update(changed)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      admin.marketing.remove({ slug: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Use the actual request boundary to verify runtime schema validation.
    for (const json of [
      { ...input, slug: "../bad" },
      { ...input, tags: { ...campaignTags, utm_source: " " } },
      { ...input, ownerUserId: "forged" },
      {
        ...input,
        tags: { ...campaignTags, destination: "https://evil.example" },
      },
    ]) {
      const response = await fetch(`${plane.origin}/rpc/marketing/create`, {
        method: "POST",
        headers: {
          cookie: headers.get("cookie")!,
          origin: plane.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ json }),
      });
      expect(response.status).toBe(400);
    }
  },
);

marketingAdminTest(
  "marketing admin API rejects ordinary accounts, forged identities and cross-origin cookies",
  async ({ plane, appDataDir, authenticatedRpc, rpc }) => {
    const input = { slug: "launch", tags: campaignTags };
    for (const operation of [
      async () => await authenticatedRpc.marketing.create(input),
      async () => await authenticatedRpc.marketing.list(),
      async () =>
        await authenticatedRpc.marketing.update({ ...input, enabled: false }),
      async () => await authenticatedRpc.marketing.remove({ slug: "launch" }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(rpc.marketing.list()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await authenticatedRpc.workspace.ensure();
    const regularRuntime = await readRuntimeSettings(appDataDir);
    await expect(
      createControlPlaneRpcClient(
        plane.origin,
        regularRuntime.token,
      ).marketing.list(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const headers = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "admin@example.com",
      "marketing-admin",
    );
    headers.set("origin", "https://other.example");
    await expect(
      createControlPlaneRpcClient(plane.origin, headers).marketing.create(
        input,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    headers.delete("origin");
    await expect(
      createControlPlaneRpcClient(plane.origin, headers).marketing.list(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    headers.set("origin", plane.origin);
    const admin = createControlPlaneRpcClient(plane.origin, headers);
    await admin.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const agent = createControlPlaneRpcClient(plane.origin, runtime.token);
    await agent.marketing.create(input);
    expect(await admin.marketing.list()).toEqual([{ ...input, enabled: true }]);
    await expect(
      createControlPlaneRpcClient(plane.origin, "fake-token").marketing.list(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  },
);

controlPlaneTest(
  "marketing admin API grants no access when no administrators are configured",
  async ({ authenticatedRpc }) => {
    await expect(authenticatedRpc.marketing.list()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  },
);

controlPlaneTest.extend({
  marketingAdminUserIds: ["staging-admin"],
  marketingHostname: "go.gethalo.dev",
  marketingHomepageOrigin: "https://gethalo.dev",
})(
  "staging administrators manage production marketing URLs without production credentials",
  async ({ plane, appDataDir }) => {
    const headers = await createAuthenticatedHeaders(
      appDataDir,
      plane.origin,
      "staging-admin@example.com",
      "staging-admin",
    );
    headers.set("origin", plane.origin);
    const admin = createControlPlaneRpcClient(plane.origin, headers);
    expect(await admin.auth.session()).toMatchObject({ status: "signed-in" });
    await admin.workspace.ensure();
    const settings = await readRuntimeSettings(appDataDir);
    const agent = createControlPlaneRpcClient(plane.origin, settings.token);
    const tags = {
      utm_source: "linkedin",
      utm_medium: "social",
      utm_campaign: "production launch",
    };
    await agent.marketing.create({ slug: "launch", tags });
    const port = new URL(plane.origin).port;
    const request = async (
      path: string,
      method = "GET",
      host = "go.gethalo.dev",
      upgrade = false,
    ) =>
      await new Promise<{ status: number; location: string | undefined }>(
        (done, reject) => {
          const outgoing = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path,
              method,
              headers: upgrade
                ? { host, connection: "upgrade", upgrade: "websocket" }
                : { host },
            },
            (response) => {
              response.resume();
              response.on("end", () =>
                done({
                  status: response.statusCode!,
                  location: response.headers.location,
                }),
              );
            },
          );
          outgoing.on("error", reject);
          outgoing.end();
        },
      );
    for (const host of ["go.gethalo.dev", "GO.GETHALO.DEV:443"]) {
      for (const method of ["GET", "HEAD"]) {
        const result = await request(
          "/launch?utm_source=evil&url=https://evil.example",
          method,
          host,
        );
        expect(result.status).toBe(302);
        const destination = new URL(result.location!);
        expect(destination.origin).toBe("https://gethalo.dev");
        expect(destination.pathname).toBe("/");
        expect(Object.fromEntries(destination.searchParams)).toEqual(tags);
      }
      expect((await request("/rpc/marketing/list", "GET", host)).status).toBe(
        404,
      );
      expect(
        (await request("/workspace/health", "GET", host, true)).status,
      ).toBe(404);
    }
    expect(
      (await request("/launch", "GET", `go.localhost:${port}`)).status,
    ).toBe(404);
    expect(await agent.marketing.list()).toEqual([
      { slug: "launch", tags, enabled: true },
    ]);
    await agent.marketing.update({ slug: "launch", tags, enabled: false });
    expect((await request("/launch")).status).toBe(404);
    // The primary origin still authenticates the same account after public redirects.
    expect(await admin.auth.session()).toMatchObject({ status: "signed-in" });
  },
);

// Durable coverage: release maintenance must never restart busy work without consent.
const updateTest = controlPlaneTest.extend({
  updateTarget: {
    version: "0.1.92",
    image: `registry.example/halo@sha256:${"a".repeat(64)}`,
  },
  updateIdleMs: 1_000,
});
updateTest(
  "schedules only idle updates, persists progress through disconnect, and requires explicit interruption",
  async ({ authenticatedRpc, plane, appDataDir, rpc }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const report = async (
      body: {
        state: string;
        version: string;
        targetVersion: string;
        busy: boolean;
      },
      token = runtime.token,
    ) =>
      await fetch(`${plane.origin}/api/workspace-runtime/update`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const busy = {
      state: "available",
      version: "0.1.90",
      targetVersion: "0.1.92",
      busy: true,
    };
    expect((await report(busy, "invalid")).status).toBe(401);
    expect((await report({ ...busy, state: "invalid" })).status).toBe(400);
    await expect(rpc.workspace.upgrade({ force: true })).rejects.toThrow();
    await expect(rpc.workspace.cancelUpgrade()).rejects.toThrow();
    expect(await (await report(busy)).json()).toMatchObject({
      activate: false,
      force: false,
    });
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "busy",
    });
    expect(await authenticatedRpc.workspace.upgrade({ force: true })).toEqual({
      status: "started",
    });
    expect(await (await report(busy)).json()).toMatchObject({
      activate: true,
      force: true,
    });
    expect(
      await (await report({ ...busy, state: "upgrading" })).json(),
    ).toMatchObject({ activate: false, force: false });
    expect((await authenticatedRpc.workspace.status()).update).toMatchObject({
      state: "upgrading",
      version: "0.1.90",
      targetVersion: "0.1.92",
    });
    await report({ ...busy, state: "current", version: "0.1.92", busy: false });
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "current",
    });
    expect((await authenticatedRpc.workspace.status()).update).toMatchObject({
      state: "current",
    });
  },
);
updateTest(
  "waits for inactivity and coalesces older prepared versions into the latest release",
  async ({ authenticatedRpc, plane, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    const report = async (busy: boolean) =>
      await (
        await fetch(`${plane.origin}/api/workspace-runtime/update`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            state: "ready",
            version: "0.1.90",
            targetVersion: "0.1.91",
            busy,
          }),
        })
      ).json();
    expect(await report(false)).toMatchObject({
      target: { version: "0.1.92" },
      activate: false,
    });
    await new Promise((done) => setTimeout(done, 1_100));
    expect(await report(true)).toMatchObject({ activate: false });
    expect(await report(false)).toMatchObject({ activate: true, force: false });
    const token = await fetch(
      `${plane.origin}/api/workspace-runtime/update-token`,
      { method: "POST", headers: { authorization: `Bearer ${runtime.token}` } },
    );
    expect(await token.json()).toEqual({ token: "read-only-registry-token" });
    expect(
      JSON.stringify(await authenticatedRpc.workspace.status()),
    ).not.toContain("read-only-registry-token");
  },
);

updateTest(
  "waits for fresh wake reports and expires interruption consent after a failed attempt",
  async ({ authenticatedRpc, plane, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "checking",
    });
    const runtime = await readRuntimeSettings(appDataDir);
    const report = async (state: string, busy: boolean) =>
      await fetch(`${plane.origin}/api/workspace-runtime/update`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          state,
          version: "0.1.90",
          targetVersion: "0.1.92",
          busy,
        }),
      });
    await report("ready", true);
    expect(await authenticatedRpc.workspace.upgrade({ force: true })).toEqual({
      status: "started",
    });
    await report("upgrading", true);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 90_000);
    try {
      expect(
        await authenticatedRpc.workspace.upgrade({ force: false }),
      ).toEqual({ status: "started" });
      expect((await authenticatedRpc.workspace.status()).update?.state).toBe(
        "upgrading",
      );
      clock.mockReturnValue(now + 181_000);
      expect(
        await authenticatedRpc.workspace.upgrade({ force: false }),
      ).toEqual({ status: "checking" });
      expect((await authenticatedRpc.workspace.status()).update?.state).toBe(
        "failed",
      );
    } finally {
      clock.mockRestore();
    }
    await authenticatedRpc.workspace.ensure();
    expect(await (await report("failed", true)).json()).toMatchObject({
      activate: false,
      force: false,
    });
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "busy",
    });
    await report("failed", false);
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "started",
    });
    expect((await authenticatedRpc.workspace.status()).update?.state).toBe(
      "available",
    );
    expect(await (await report("failed", false)).json()).toMatchObject({
      activate: true,
      force: false,
      requestId: expect.any(Number),
    });
    expect((await authenticatedRpc.workspace.status()).update?.state).toBe(
      "available",
    );
    await authenticatedRpc.workspace.cancelUpgrade();
    expect(await (await report("ready", true)).json()).toMatchObject({
      activate: false,
      force: false,
      requestId: 0,
    });
    await authenticatedRpc.workspace.upgrade({ force: true });
    await authenticatedRpc.workspace.cancelUpgrade();
    expect(await (await report("ready", true)).json()).toMatchObject({
      activate: false,
      force: false,
      requestId: 0,
    });
    await report("ready", false);
    await authenticatedRpc.workspace.upgrade({ force: false });
    const expired = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 21 * 60_000);
    try {
      expect(await (await report("ready", true)).json()).toMatchObject({
        activate: false,
        force: false,
        requestId: 0,
      });
    } finally {
      expired.mockRestore();
    }
    expect(
      (await fetch(`${plane.origin}/api/workspace-runtime/update`)).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${plane.origin}/api/workspace-runtime/update`, {
          method: "POST",
          body: "{",
        })
      ).status,
    ).toBe(400);
  },
);

controlPlaneTest(
  "disabled workspace updates leave frontend updates available and reject registry tokens",
  async ({ authenticatedRpc, plane, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    expect(await authenticatedRpc.workspace.upgrade({ force: false })).toEqual({
      status: "current",
    });
    const runtime = await readRuntimeSettings(appDataDir);
    const token = await fetch(
      `${plane.origin}/api/workspace-runtime/update-token`,
      { method: "POST", headers: { authorization: `Bearer ${runtime.token}` } },
    );
    expect(token.status).toBe(500);
    expect(await token.text()).not.toContain("configured");
  },
);

updateTest(
  "reports database failures without disclosing update credentials",
  async ({ authenticatedRpc, plane, appDataDir }) => {
    await authenticatedRpc.workspace.ensure();
    const runtime = await readRuntimeSettings(appDataDir);
    using database = new DatabaseSync(
      join(appDataDir, "control-plane.db.apps"),
    );
    database.exec(
      "CREATE TRIGGER fail_workspace_update BEFORE INSERT ON workspace_updates BEGIN SELECT RAISE(ABORT, 'fixture database failure'); END;",
    );
    const response = await fetch(
      `${plane.origin}/api/workspace-runtime/update`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          state: "ready",
          version: "old",
          targetVersion: "new",
          busy: false,
        }),
      },
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("fixture");
    database.exec("DROP TRIGGER fail_workspace_update");
    await fetch(`${plane.origin}/api/workspace-runtime/update`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runtime.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        state: "ready",
        version: "old",
        targetVersion: "new",
        busy: false,
      }),
    });
    for (const stored of ["{}", "{"]) {
      database.prepare("UPDATE workspace_updates SET report=?").run(stored);
      await expect(authenticatedRpc.workspace.status()).rejects.toThrow();
      await expect(
        authenticatedRpc.workspace.upgrade({ force: false }),
      ).rejects.toThrow();
    }
    expect(
      (
        await fetch(`${plane.origin}/api/workspace-runtime/update`, {
          method: "POST",
          body: " ".repeat(5000),
        })
      ).status,
    ).toBe(400);
  },
);
