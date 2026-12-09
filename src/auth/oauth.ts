import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { StoredTokens } from "./token-store.js";

const ETSY_AUTH_URL = "https://www.etsy.com/oauth/connect";
const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";

/** Default local callback port. Etsy matches redirect URIs exactly, so this must stay stable. */
export const DEFAULT_CALLBACK_PORT = 42813;
export const DEFAULT_CALLBACK_PATH = "/callback";

export interface OAuthConfig {
  apiKey: string;
  sharedSecret: string;
  scopes: string[];
  /**
   * Public redirect URI, exactly as registered in the Etsy developer portal.
   * Takes precedence over ETSY_MCP_REDIRECT_URI and over the callback port.
   */
  redirectUri?: string;
  /** Local port for the callback server when no redirectUri is configured. */
  callbackPort?: number;
}

export interface LocalAuthResult {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export class OAuthClient {
  private config: OAuthConfig;

  constructor(config: OAuthConfig) {
    this.config = config;
  }

  generateCodeVerifier(): string {
    return randomBytes(32).toString("base64url");
  }

  async generateCodeChallenge(verifier: string): Promise<string> {
    const hash = createHash("sha256").update(verifier).digest();
    return hash.toString("base64url");
  }

  /**
   * Resolve the redirect URI that will be sent to Etsy.
   *
   * Etsy only accepts an exact, case-sensitive match against a URI registered on
   * the app, and requires https for non-localhost hosts. So the URI cannot be
   * derived from a random port; it has to be known up front.
   */
  resolveRedirectUri(): string {
    const configured =
      process.env.ETSY_MCP_REDIRECT_URI?.trim() || this.config.redirectUri?.trim();

    if (configured) {
      const url = new URL(configured);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`Unsupported redirect URI protocol: ${url.protocol}`);
      }
      // Return the string exactly as configured: Etsy matching is byte-for-byte.
      return configured;
    }

    return `http://localhost:${this.resolveCallbackPort()}${DEFAULT_CALLBACK_PATH}`;
  }

  resolveCallbackPort(): number {
    const envPort = process.env.ETSY_MCP_CALLBACK_PORT?.trim();
    const raw = envPort ? Number(envPort) : this.config.callbackPort ?? DEFAULT_CALLBACK_PORT;
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
      throw new Error(
        `Invalid callback port ${envPort ?? raw}. Set ETSY_MCP_CALLBACK_PORT to a free TCP port.`
      );
    }
    return raw;
  }

  async buildAuthorizationUrl(
    redirectUri: string
  ): Promise<{ url: string; codeVerifier: string; state: string }> {
    const codeVerifier = this.generateCodeVerifier();
    const codeChallenge = await this.generateCodeChallenge(codeVerifier);
    const state = randomBytes(16).toString("hex");

    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.config.apiKey,
      redirect_uri: redirectUri,
      scope: this.config.scopes.join(" "),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return {
      url: `${ETSY_AUTH_URL}?${params.toString().replace(/\+/g, "%20")}`,
      codeVerifier,
      state,
    };
  }

  private tokenRequestHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/x-www-form-urlencoded",
      // Every v3 endpoint, including the token endpoint, requires the app credentials.
      "x-api-key": `${this.config.apiKey}:${this.config.sharedSecret}`,
    };
  }

  async exchangeCode(
    code: string,
    codeVerifier: string,
    redirectUri: string
  ): Promise<StoredTokens> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: this.config.apiKey,
      redirect_uri: redirectUri,
      code,
      code_verifier: codeVerifier,
    });

    const response = await fetch(ETSY_TOKEN_URL, {
      method: "POST",
      headers: this.tokenRequestHeaders(),
      body: body.toString(),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Token exchange failed (${response.status}): ${text}`);
    }

    const data = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000,
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<StoredTokens> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.config.apiKey,
      refresh_token: refreshToken,
    });

    const response = await fetch(ETSY_TOKEN_URL, {
      method: "POST",
      headers: this.tokenRequestHeaders(),
      body: body.toString(),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Token refresh failed (${response.status}): ${text}`);
    }

    const data = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000,
    };
  }

  /**
   * Start a one-shot callback server and open the consent page.
   *
   * The redirect URI is decided before the server starts, so the value sent to
   * Etsy and the value returned with the code are always identical, and nothing
   * is read from the server after it closes.
   */
  async startLocalAuthFlow(): Promise<LocalAuthResult> {
    const redirectUri = this.resolveRedirectUri();
    const target = new URL(redirectUri);
    const port = target.port
      ? Number(target.port)
      : target.protocol === "https:"
        ? 443
        : 80;
    // A public callback URI may be fronted by a tunnel; bind locally in that case.
    const bindHost = isLoopbackHost(target.hostname) ? target.hostname.replace(/^\[|\]$/g, "") : "127.0.0.1";
    const callbackPath = target.pathname || "/";

    // Build the verifier, challenge and state before the server exists so the
    // callback can never race the setup.
    const authData = await this.buildAuthorizationUrl(redirectUri);

    return new Promise<LocalAuthResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let server: ReturnType<typeof createServer>;

      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        server.close();
        action();
      };

      server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const requestUrl = new URL(req.url ?? "/", "http://localhost");

        if (requestUrl.pathname !== callbackPath) {
          res.writeHead(404, { "Content-Type": "text/html" });
          res.end("<html><body><h1>Not found</h1></body></html>");
          return;
        }

        const error = requestUrl.searchParams.get("error");
        if (error) {
          const description = requestUrl.searchParams.get("error_description");
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(
            `<html><body><h1>Authorization failed</h1><p>${error}</p></body></html>`
          );
          finish(() =>
            reject(
              new Error(
                `Etsy authorization failed: ${error}${description ? ` (${description})` : ""}`
              )
            )
          );
          return;
        }

        const code = requestUrl.searchParams.get("code");
        const returnedState = requestUrl.searchParams.get("state");

        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end("<html><body><h1>Authorization failed</h1></body></html>");
          finish(() =>
            reject(new Error(`OAuth callback missing code. State: ${returnedState}`))
          );
          return;
        }

        if (returnedState !== authData.state) {
          res.writeHead(403, { "Content-Type": "text/html" });
          res.end(
            "<html><body><h1>State mismatch — possible CSRF attack</h1></body></html>"
          );
          finish(() => reject(new Error("OAuth state mismatch: possible CSRF attack")));
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><h1>Authorization successful!</h1><p>You can close this window.</p></body></html>"
        );
        finish(() =>
          resolve({ code, redirectUri, codeVerifier: authData.codeVerifier })
        );
      });

      server.on("error", (err) => {
        finish(() => reject(err));
      });

      server.listen(port, bindHost, () => {
        console.error(`\nOpen this URL to authorize:\n${authData.url}\n`);
        void import("open")
          .then(({ default: open }) => open(authData.url))
          .catch((err) => {
            // A missing desktop opener should not kill the flow: the URL is
            // printed above and the callback still works.
            console.error(`Could not open a browser automatically: ${String(err)}`);
          });
      });

      timer = setTimeout(() => {
        finish(() => reject(new Error("OAuth flow timed out after 120 seconds")));
      }, 120_000);
      timer.unref?.();
    });
  }
}
