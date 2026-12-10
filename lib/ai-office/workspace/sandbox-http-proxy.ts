import "server-only";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

/** Host browser ingress over Docker's exec channel. The generated process has
 * no network interface except its own loopback, and receives no Docker socket. */
export function openSandboxHttpProxy(container: string, port: number, env: Record<string, string>) {
  const pending = new Set<ReturnType<typeof spawn>>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1_000_000) { res.writeHead(413).end(); return; }
        chunks.push(Buffer.from(chunk));
      }
      // The trusted bridge runs as a different uid so generated code cannot
      // inject data into its /proc/<pid>/fd/1. All container capabilities remain dropped.
      const child = spawn("docker", ["exec", "-i", "--user", "0", "-e", "NODE_OPTIONS=", container,
        "node", "/opt/ai-office-http-bridge.cjs", String(port)], { shell: false, env: env as NodeJS.ProcessEnv, windowsHide: true });
      pending.add(child);
      let output = "", failed = false;
      const timer = setTimeout(() => { failed = true; child.kill(); if (!res.headersSent) res.writeHead(504).end(); }, 12000);
      const abort = () => { if (!res.writableEnded) child.kill(); };
      res.once("close", abort);
      child.stdout?.on("data", data => { output += data; if (output.length > 6_000_000) { failed = true; child.kill(); } });
      child.stderr?.resume();
      const finish = (code: number | null) => {
        clearTimeout(timer); pending.delete(child); res.off("close", abort);
        if (res.writableEnded) return;
        try {
          if (code !== 0 || failed) throw Error("Transport unavailable");
          const response = JSON.parse(output);
          const headers = { ...response.headers };
          delete headers["transfer-encoding"]; delete headers.connection;
          res.writeHead(response.status, headers).end(Buffer.from(response.body, "base64"));
        } catch { if (!res.headersSent) res.writeHead(502).end(); else res.end(); }
      };
      child.on("error", () => finish(null)); child.on("close", finish);
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("base64") }));
    } catch { if (!res.headersSent) res.writeHead(400).end(); }
  });
  const ready = new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(port, "127.0.0.1", resolve);
  });
  // Consumers await ready; also mark it handled while the process is starting.
  void ready.catch(() => {});
  return { ready, close: async () => {
    for (const child of pending) child.kill();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
