/**
 * Optional sign-in for people, through any OpenID Connect provider.
 *
 * Wallport itself has no accounts. When an issuer is configured, a person can
 * sign in on their phone to add the display in front of them; without one,
 * displays are added only through MCP. Displays never sign in.
 *
 * Authorization Code with PKCE. The ID token is verified against the issuer's
 * published keys; sessions and pending sign-ins are kept in memory, so a
 * restart only means signing in again.
 */
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export interface OidcConfig {
  /** The provider's issuer, exactly as it appears in its discovery document. */
  issuer: string;
  clientId: string;
  /** Omit for a public client, which relies on PKCE alone. */
  clientSecret?: string;
  /** Where people reach this Wallport, for example https://wallport.example. */
  publicUrl: string;
  /** If set, only members of one of these groups (the `groups` claim) may sign in. */
  allowedGroups?: string[];
}

export interface User {
  sub: string;
  name: string;
}

export class SignInError extends Error {}

interface Pending {
  verifier: string;
  nonce: string;
  returnTo: string;
  expires: number;
}

interface Session {
  user: User;
  expires: number;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

const PENDING_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_PENDING = 5000;
const MAX_SESSIONS = 5000;

export class Oidc {
  private pending = new Map<string, Pending>();
  private sessions = new Map<string, Session>();
  private discovery: Promise<Discovery> | null = null;
  private keys: ReturnType<typeof createRemoteJWKSet> | null = null;

  constructor(private readonly config: OidcConfig) {}

  get redirectUri(): string {
    return new URL("/auth/callback", this.config.publicUrl).toString();
  }

  /** Starts a sign-in: where to send the browser, and the state to bind to it in a cookie. */
  async begin(returnTo: string): Promise<{ url: string; state: string }> {
    const discovery = await this.discover();
    this.prune();
    // Starting a sign-in needs no credentials, so a flood must not lock people
    // out: when full, the oldest unfinished sign-in makes room.
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);

    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    this.pending.set(state, { verifier, nonce, returnTo, expires: Date.now() + PENDING_TTL_MS });

    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("scope", "openid profile email");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), state };
  }

  /**
   * Finishes a sign-in. `cookieState` is the state the browser that started it
   * was given, so a callback link cannot be planted in someone else's browser.
   */
  async complete(input: { code: string; state: string; cookieState: string | null }): Promise<{ sessionId: string; returnTo: string; maxAgeSeconds: number }> {
    const pending = this.pending.get(input.state);
    this.pending.delete(input.state);
    if (!pending || pending.expires < Date.now() || input.cookieState !== input.state) {
      throw new SignInError("That sign-in link has expired or was started in another browser. Scan the code again.");
    }

    const discovery = await this.discover();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: this.redirectUri,
      client_id: this.config.clientId,
      code_verifier: pending.verifier,
    });
    if (this.config.clientSecret) body.set("client_secret", this.config.clientSecret);
    const response = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new SignInError(`The sign-in provider refused the sign-in (${response.status}).`);
    const tokens = (await response.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== "string") throw new SignInError("The sign-in provider did not return an identity.");

    let claims: JWTPayload;
    try {
      this.keys ??= createRemoteJWKSet(new URL(discovery.jwks_uri));
      ({ payload: claims } = await jwtVerify(tokens.id_token, this.keys, {
        issuer: discovery.issuer,
        audience: this.config.clientId,
        requiredClaims: ["exp", "sub"],
        algorithms: ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"],
      }));
    } catch {
      throw new SignInError("The identity from the sign-in provider could not be verified.");
    }
    if (claims.nonce !== pending.nonce || typeof claims.sub !== "string") {
      throw new SignInError("The identity from the sign-in provider could not be verified.");
    }

    const allowed = this.config.allowedGroups;
    if (allowed && allowed.length > 0) {
      const groups = Array.isArray(claims.groups) ? claims.groups.filter((group): group is string => typeof group === "string") : [];
      if (!groups.some((group) => allowed.includes(group))) throw new SignInError("Your account is not allowed to manage this Wallport.");
    }

    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) throw new SignInError("Too many people are signed in. Try again later.");
    const sessionId = randomBytes(32).toString("base64url");
    const name = [claims.name, claims.preferred_username, claims.email].find((value): value is string => typeof value === "string" && value.length > 0) ?? "Signed in";
    this.sessions.set(hash(sessionId), { user: { sub: claims.sub, name: name.slice(0, 120) }, expires: Date.now() + SESSION_TTL_MS });
    return { sessionId, returnTo: pending.returnTo, maxAgeSeconds: SESSION_TTL_MS / 1000 };
  }

  user(sessionId: string | null): User | null {
    if (!sessionId) return null;
    const session = this.sessions.get(hash(sessionId));
    if (!session) return null;
    if (session.expires < Date.now()) {
      this.sessions.delete(hash(sessionId));
      return null;
    }
    return session.user;
  }

  signOut(sessionId: string | null): void {
    if (sessionId) this.sessions.delete(hash(sessionId));
  }

  private discover(): Promise<Discovery> {
    this.discovery ??= (async () => {
      const issuer = this.config.issuer;
      const url = issuer.replace(/\/$/, "") + "/.well-known/openid-configuration";
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new SignInError(`The sign-in provider is not reachable (${response.status}).`);
      const document = (await response.json()) as Partial<Discovery>;
      if (document.issuer !== issuer) throw new SignInError("The sign-in provider's issuer does not match the configured one.");
      for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
        if (typeof document[key] !== "string") throw new SignInError("The sign-in provider's configuration is incomplete.");
      }
      return document as Discovery;
    })();
    // A failed lookup is retried on the next sign-in instead of being remembered.
    this.discovery.catch(() => (this.discovery = null));
    return this.discovery;
  }

  private prune(): void {
    const now = Date.now();
    for (const [state, entry] of this.pending) if (entry.expires < now) this.pending.delete(state);
    for (const [id, session] of this.sessions) if (session.expires < now) this.sessions.delete(id);
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
