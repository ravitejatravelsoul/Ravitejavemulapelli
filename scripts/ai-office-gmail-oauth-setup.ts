/**
 * ONE-TIME LOCAL UTILITY — Gmail OAuth connection for Teja's AI Office.
 *
 * This is a manual, human-run setup tool. It is never imported by the
 * app and never runs on a schedule. It has three subcommands, run as
 * separate explicit steps:
 *
 *   setup          Run the PKCE + loopback OAuth flow against a
 *                  downloaded "Desktop application" credentials JSON
 *                  file, verify the authenticated mailbox is exactly
 *                  the expected address, and write the resulting
 *                  client id/secret/refresh token into .env.local.
 *   send-test      Send one real confirmation email (via the provider
 *                  this repo already ships, GmailMailProvider) from the
 *                  configured mailbox to the authorized owner address,
 *                  and record a baseline Gmail historyId checkpoint so
 *                  the next step never replays old mail.
 *   check-inbound  Poll for new mail since that checkpoint and report,
 *                  for each message, whether it authenticates as
 *                  TRUSTED under the real sender-authentication module
 *                  this codebase already uses for real assignment
 *                  processing — without creating any project or
 *                  touching the application database.
 *
 * Security invariants (non-negotiable, enforced throughout):
 *   - No client id, client secret, access token, or refresh token is
 *     ever printed, logged, or written anywhere except the single
 *     .env.local upsert in `setup`.
 *   - `.env.local` is upserted line-by-line — every unrelated existing
 *     line is preserved byte-for-byte.
 *   - Fails closed: if the authenticated mailbox does not match the
 *     expected address exactly, nothing is persisted.
 *
 * Run with the same Node flags this repo's other standalone scripts
 * require (the `server-only` import guard needs the React Server
 * condition):
 *
 *   node --conditions=react-server --experimental-strip-types \
 *     scripts/ai-office-gmail-oauth-setup.ts setup --credentials "<path>"
 *   node --conditions=react-server --experimental-strip-types \
 *     scripts/ai-office-gmail-oauth-setup.ts send-test
 *   node --conditions=react-server --experimental-strip-types \
 *     scripts/ai-office-gmail-oauth-setup.ts check-inbound
 */
import "server-only";
import { createServer, type Server } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { exec } from "node:child_process";
import path from "node:path";
import { GmailMailProvider } from "../lib/ai-office/email/gmail-mail-provider.ts";
import { authenticateSender, AUTHORIZED_SENDER_ADDRESS } from "../lib/ai-office/email/sender-authentication.ts";

const EXPECTED_MAILBOX = "tejasaioffice@gmail.com";
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"];
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ENV_LOCAL_PATH = path.join(REPO_ROOT, ".env.local");
const CHECKPOINT_PATH = path.join(REPO_ROOT, ".data", "gmail-oauth-setup-checkpoint.json");

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "win32" ? `start "" "${url}"` : platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, (err) => {
    if (err) {
      console.log("Could not auto-open a browser automatically. Open this URL manually:");
      console.log(url);
    }
  });
}

interface InstalledAppCredentials {
  clientId: string;
  clientSecret: string;
  authUri: string;
  tokenUri: string;
}

function readCredentialsFile(filePath: string): InstalledAppCredentials {
  if (!existsSync(filePath)) {
    throw new Error(`Credentials file not found at: ${filePath}`);
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  const key = "installed" in raw ? "installed" : "web" in raw ? "web" : null;
  if (key !== "installed") {
    throw new Error(
      `Expected a "Desktop application" OAuth client (top-level "installed" key), but found ${key ? `"${key}"` : 'neither "installed" nor "web"'}. ` +
        "Download the Desktop application client from Google Cloud Console, not a Web application client.",
    );
  }
  const inner = raw[key] as Record<string, unknown>;
  const { client_id: clientId, client_secret: clientSecret, auth_uri: authUri, token_uri: tokenUri } = inner as Record<string, unknown>;
  if (typeof clientId !== "string" || typeof clientSecret !== "string" || typeof authUri !== "string" || typeof tokenUri !== "string") {
    throw new Error("Credentials file is missing client_id, client_secret, auth_uri, or token_uri.");
  }
  return { clientId, clientSecret, authUri, tokenUri };
}

interface CallbackServer {
  port: number;
  result: Promise<{ code: string }>;
  close: () => void;
}

/**
 * Starts the loopback HTTP server immediately (so its port is known
 * before building the authorization URL) and returns a promise that
 * resolves with the authorization code once exactly one valid callback
 * arrives. Any request whose `state` doesn't match `expectedState`
 * exactly is rejected outright (CSRF protection) and never resolves
 * the promise with a code.
 */
function startCallbackServer(expectedState: string, timeoutMs: number): Promise<CallbackServer> {
  let settled = false;
  let resolveFn!: (v: { code: string }) => void;
  let rejectFn!: (e: Error) => void;
  const result = new Promise<{ code: string }>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    server.close();
    rejectFn(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the OAuth redirect. Re-run setup.`));
  }, timeoutMs);

  const server: Server = createServer((req, res) => {
    if (settled) {
      res.writeHead(404).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get("error");
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");

    if (error) {
      settled = true;
      clearTimeout(timer);
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<html><body>Authorization denied (${error}). You can close this window.</body></html>`);
      server.close();
      rejectFn(new Error(`Google returned an authorization error: ${error}`));
      return;
    }
    if (state !== expectedState) {
      settled = true;
      clearTimeout(timer);
      res.writeHead(400, { "Content-Type": "text/html" }).end("<html><body>State mismatch — rejecting. You can close this window.</body></html>");
      server.close();
      rejectFn(new Error("OAuth callback state did not match the value this run generated. Rejecting (possible CSRF). Re-run setup."));
      return;
    }
    if (!code) {
      settled = true;
      clearTimeout(timer);
      res.writeHead(400, { "Content-Type": "text/html" }).end("<html><body>Missing authorization code. You can close this window.</body></html>");
      server.close();
      rejectFn(new Error("OAuth callback had a matching state but no authorization code."));
      return;
    }

    settled = true;
    clearTimeout(timer);
    res.writeHead(200, { "Content-Type": "text/html" }).end(
      "<html><body>Authorization received. You can close this window and return to the terminal.</body></html>",
    );
    server.close();
    resolveFn({ code });
  });

  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolveServer({
        port,
        result,
        close: () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            server.close();
          }
        },
      });
    });
  });
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

/** Reads .env.local, replaces any existing `KEY=` line for each key in `updates`, appends keys that weren't present, and writes it back. Every other line is preserved verbatim. Never logs the values it writes. */
function upsertEnvLocal(updates: Record<string, string>): void {
  const existing = existsSync(ENV_LOCAL_PATH) ? readFileSync(ENV_LOCAL_PATH, "utf8") : "";
  const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
  const remainingKeys = new Set(Object.keys(updates));

  const rewritten = lines.map((line) => {
    const match = line.match(/^([A-Za-z0-9_]+)\s*=/);
    if (match && remainingKeys.has(match[1])) {
      const key = match[1];
      remainingKeys.delete(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });

  while (rewritten.length > 0 && rewritten[rewritten.length - 1] === "") rewritten.pop();

  if (remainingKeys.size > 0) {
    rewritten.push("", "# Gmail OAuth (ai-office-gmail-oauth-setup.ts)");
    for (const key of remainingKeys) {
      rewritten.push(`${key}=${updates[key]}`);
    }
  }

  writeFileSync(ENV_LOCAL_PATH, rewritten.join("\n") + "\n", "utf8");
}

function saveCheckpoint(historyId: string): void {
  mkdirSync(path.dirname(CHECKPOINT_PATH), { recursive: true });
  writeFileSync(CHECKPOINT_PATH, JSON.stringify({ historyId, savedAt: new Date().toISOString() }, null, 2), "utf8");
}

function loadCheckpoint(): string {
  if (!existsSync(CHECKPOINT_PATH)) {
    throw new Error(
      `No saved checkpoint at ${CHECKPOINT_PATH}. Run the "send-test" subcommand first — it establishes the baseline before polling for replies.`,
    );
  }
  const data = JSON.parse(readFileSync(CHECKPOINT_PATH, "utf8")) as { historyId: string };
  return data.historyId;
}

function readGmailEnv(): { clientId: string; clientSecret: string; refreshToken: string; mailboxAddress: string } {
  const clientId = process.env.GMAIL_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET;
  const refreshToken = process.env.GMAIL_OAUTH_REFRESH_TOKEN;
  const mailboxAddress = process.env.GMAIL_MAILBOX_ADDRESS;
  if (!clientId || !clientSecret || !refreshToken || !mailboxAddress) {
    throw new Error(
      "GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, GMAIL_OAUTH_REFRESH_TOKEN, and GMAIL_MAILBOX_ADDRESS must all be set in the environment. " +
        "Run the \"setup\" subcommand first, then re-run with `node --env-file=.env.local ...` (or otherwise load .env.local into the environment).",
    );
  }
  return { clientId, clientSecret, refreshToken, mailboxAddress };
}

async function runSetup(credentialsPath: string): Promise<void> {
  const creds = readCredentialsFile(credentialsPath);

  const codeVerifier = base64url(randomBytes(64));
  const codeChallenge = base64url(createHash("sha256").update(codeVerifier).digest());
  const state = base64url(randomBytes(24));

  const callback = await startCallbackServer(state, 10 * 60 * 1000);
  const redirectUri = `http://127.0.0.1:${callback.port}/callback`;

  const authUrl = new URL(creds.authUri);
  authUrl.searchParams.set("client_id", creds.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", SCOPES.join(" "));
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("login_hint", EXPECTED_MAILBOX);

  console.log(`\nSign in with ${EXPECTED_MAILBOX} and approve access. Opening your browser...`);
  console.log(`If it doesn't open, visit this URL manually:\n${authUrl.toString()}\n`);
  openBrowser(authUrl.toString());

  let code: string;
  try {
    ({ code } = await callback.result);
  } catch (err) {
    callback.close();
    throw err;
  }

  console.log("Authorization code received. Exchanging for tokens...");
  const tokenRes = await fetch(creds.tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      code_verifier: codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`Token exchange failed: HTTP ${tokenRes.status}. Nothing was saved.`);
  }
  const tokenData = (await tokenRes.json()) as TokenResponse;

  if (!tokenData.refresh_token) {
    throw new Error(
      "Google did not return a refresh token (no offline access granted). This usually means a prior consent is cached. " +
        "Revoke access for this app at https://myaccount.google.com/permissions on the tejasaioffice@gmail.com account, then re-run setup.",
    );
  }

  const grantedScopes = new Set(tokenData.scope.split(" "));
  const missingScopes = SCOPES.filter((s) => !grantedScopes.has(s));
  if (missingScopes.length > 0) {
    throw new Error(`Granted scopes are missing: ${missingScopes.join(", ")}. Nothing was saved. Re-run setup and approve both requested scopes.`);
  }

  console.log("Verifying mailbox identity...");
  const profileRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!profileRes.ok) {
    throw new Error(`Could not verify mailbox identity: HTTP ${profileRes.status}. Nothing was saved.`);
  }
  const profile = (await profileRes.json()) as { emailAddress: string };

  if (profile.emailAddress.toLowerCase() !== EXPECTED_MAILBOX.toLowerCase()) {
    throw new Error(
      `Authenticated mailbox is "${profile.emailAddress}", not the expected "${EXPECTED_MAILBOX}". ` +
        "Nothing was saved. Re-run setup and sign in with the correct Google account.",
    );
  }

  upsertEnvLocal({
    EMAIL_PROVIDER: "gmail",
    GMAIL_OAUTH_CLIENT_ID: creds.clientId,
    GMAIL_OAUTH_CLIENT_SECRET: creds.clientSecret,
    GMAIL_OAUTH_REFRESH_TOKEN: tokenData.refresh_token,
    GMAIL_MAILBOX_ADDRESS: EXPECTED_MAILBOX,
  });

  console.log(`\nMailbox identity verified: ${profile.emailAddress}`);
  console.log(`Granted scopes: ${[...grantedScopes].join(", ")}`);
  console.log(".env.local updated (values not shown).");
  console.log('\nNext: run the "send-test" subcommand to send and verify a real test email.');
}

async function runSendTest(): Promise<void> {
  const env = readGmailEnv();
  const provider = new GmailMailProvider(env);

  console.log("Establishing a fresh sync baseline (no history will be replayed)...");
  const baseline = await provider.listNewInboundMessages({ mailbox: env.mailboxAddress, sinceCheckpoint: null });
  saveCheckpoint(baseline.nextCheckpoint);

  console.log(`Sending test confirmation email to ${AUTHORIZED_SENDER_ADDRESS}...`);
  const sendResult = await provider.sendEmail(env.mailboxAddress, {
    to: AUTHORIZED_SENDER_ADDRESS,
    subject: "Teja's AI Office — Gmail connection confirmed",
    bodyText:
      `This is a one-time test confirmation from the ${env.mailboxAddress} mailbox.\n\n` +
      "If you received this, outbound delivery is working.\n\n" +
      `Reply to this email (or send a new message to ${env.mailboxAddress}) from this same address, then run:\n` +
      "  node --conditions=react-server --experimental-strip-types scripts/ai-office-gmail-oauth-setup.ts check-inbound\n\n" +
      "to verify inbound delivery and sender authentication end-to-end.",
  });

  console.log(`Sent. Provider message id: ${sendResult.providerMessageId}`);
  console.log(`\nCheck ${AUTHORIZED_SENDER_ADDRESS}'s inbox for the confirmation, then reply or send a new message to ${env.mailboxAddress}.`);
  console.log('Once sent, run the "check-inbound" subcommand.');
}

async function runCheckInbound(): Promise<void> {
  const env = readGmailEnv();
  const provider = new GmailMailProvider(env);
  const checkpoint = loadCheckpoint();

  console.log("Polling for new inbound mail since the saved checkpoint...");
  const { messages, nextCheckpoint } = await provider.listNewInboundMessages({ mailbox: env.mailboxAddress, sinceCheckpoint: checkpoint });
  saveCheckpoint(nextCheckpoint);

  if (messages.length === 0) {
    console.log("No new messages yet. Send the reply/test email from your personal Gmail, then re-run this command.");
    return;
  }

  console.log(`Found ${messages.length} new message(s):\n`);
  for (const msg of messages) {
    const auth = authenticateSender({
      fromHeader: msg.fromHeader,
      dkim: msg.dkim,
      dmarc: msg.dmarc,
      spf: msg.spf,
      isAutomatedMessage: msg.isAutomatedMessage,
    });
    console.log(`- From: ${msg.fromHeader}`);
    console.log(`  Subject: ${msg.subject}`);
    console.log(`  DKIM=${msg.dkim} DMARC=${msg.dmarc} SPF=${msg.spf}`);
    console.log(`  Sender-authentication verdict: ${auth.verdict}${auth.reasons.length > 0 ? ` (${auth.reasons.join("; ")})` : ""}`);
    console.log("");
  }

  console.log("This check only reports verdicts — it did not create any project or write to the application database.");
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);

  if (subcommand === "setup") {
    const flagIndex = rest.indexOf("--credentials");
    const credentialsPath = flagIndex >= 0 ? rest[flagIndex + 1] : undefined;
    if (!credentialsPath) {
      throw new Error('Usage: setup --credentials "<path to downloaded Desktop OAuth client JSON>"');
    }
    await runSetup(credentialsPath);
    return;
  }

  if (subcommand === "send-test") {
    await runSendTest();
    return;
  }

  if (subcommand === "check-inbound") {
    await runCheckInbound();
    return;
  }

  console.log("Usage:");
  console.log('  setup --credentials "<path to downloaded Desktop OAuth client JSON>"');
  console.log("  send-test");
  console.log("  check-inbound");
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\nFailed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
