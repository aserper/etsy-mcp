import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createServer } from "node:net";
import { OAuthClient, DEFAULT_CALLBACK_PORT } from "../../../src/auth/oauth.js";

vi.mock("open", () => ({ default: vi.fn(async () => undefined) }));

function makeClient(overrides: Partial<ConstructorParameters<typeof OAuthClient>[0]> = {}) {
  return new OAuthClient({
    apiKey: "test-key",
    sharedSecret: "test-secret",
    scopes: ["listings_r"],
    ...overrides,
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Wait for the flow to print/open the authorization URL, then return its params. */
async function waitForAuthUrl(open: Mock): Promise<URL> {
  for (let i = 0; i < 100; i++) {
    if (open.mock.calls.length > 0) {
      return new URL(open.mock.calls[0][0] as string);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("authorization URL was never opened");
}

describe("redirect URI resolution", () => {
  beforeEach(() => {
    vi.stubEnv("ETSY_MCP_REDIRECT_URI", "");
    vi.stubEnv("ETSY_MCP_CALLBACK_PORT", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses a stable default port instead of an ephemeral one", () => {
    expect(makeClient().resolveRedirectUri()).toBe(
      `http://localhost:${DEFAULT_CALLBACK_PORT}/callback`
    );
  });

  it("honours ETSY_MCP_CALLBACK_PORT", () => {
    vi.stubEnv("ETSY_MCP_CALLBACK_PORT", "45123");
    expect(makeClient().resolveRedirectUri()).toBe("http://localhost:45123/callback");
  });

  it("returns a configured redirect URI exactly as given", () => {
    const registered = "https://shop.example.com/etsy/callback";
    vi.stubEnv("ETSY_MCP_REDIRECT_URI", registered);
    expect(makeClient().resolveRedirectUri()).toBe(registered);
    expect(makeClient({ redirectUri: registered }).resolveRedirectUri()).toBe(registered);
  });

  it("rejects a non-http redirect URI", () => {
    vi.stubEnv("ETSY_MCP_REDIRECT_URI", "ftp://example.com/callback");
    expect(() => makeClient().resolveRedirectUri()).toThrow(/Unsupported redirect URI protocol/);
  });

  it("rejects an invalid callback port", () => {
    vi.stubEnv("ETSY_MCP_CALLBACK_PORT", "not-a-port");
    expect(() => makeClient().resolveCallbackPort()).toThrow(/Invalid callback port/);
  });
});

describe("startLocalAuthFlow", () => {
  let port: number;

  beforeEach(async () => {
    port = await freePort();
    vi.stubEnv("ETSY_MCP_REDIRECT_URI", `http://127.0.0.1:${port}/callback`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("completes the callback and returns the same redirect URI it sent to Etsy", async () => {
    const open = (await import("open")).default as unknown as Mock;
    open.mockClear();

    const client = makeClient();
    const flow = client.startLocalAuthFlow();
    const authUrl = await waitForAuthUrl(open);

    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      `http://127.0.0.1:${port}/callback`
    );

    const state = authUrl.searchParams.get("state")!;
    const response = await fetch(
      `http://127.0.0.1:${port}/callback?code=auth-code&state=${state}`
    );
    expect(response.status).toBe(200);

    const result = await flow;
    expect(result.code).toBe("auth-code");
    // Regression: reading server.address() after close() used to throw here.
    expect(result.redirectUri).toBe(`http://127.0.0.1:${port}/callback`);
    expect(result.codeVerifier).toBeTruthy();
  });

  it("rejects on a state mismatch instead of crashing", async () => {
    const open = (await import("open")).default as unknown as Mock;
    open.mockClear();

    const flow = makeClient().startLocalAuthFlow();
    const outcome = expect(flow).rejects.toThrow(/state mismatch/i);
    await waitForAuthUrl(open);

    const response = await fetch(
      `http://127.0.0.1:${port}/callback?code=auth-code&state=wrong`
    );
    expect(response.status).toBe(403);
    await outcome;
  });

  it("surfaces an Etsy error response", async () => {
    const open = (await import("open")).default as unknown as Mock;
    open.mockClear();

    const flow = makeClient().startLocalAuthFlow();
    const outcome = expect(flow).rejects.toThrow(/invalid_scope/);
    await waitForAuthUrl(open);

    const response = await fetch(
      `http://127.0.0.1:${port}/callback?error=invalid_scope&error_description=bad`
    );
    expect(response.status).toBe(400);
    await outcome;
  });
});
