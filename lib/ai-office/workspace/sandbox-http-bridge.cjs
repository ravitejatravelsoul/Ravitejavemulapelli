"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- trusted Docker exec transport, no project imports. */
const http = require("node:http");
const port = Number(process.argv[2]);
let input = "";
process.stdin.on("data", chunk => {
  input += chunk;
  if (input.length > 2_000_000) process.exit(1);
});
process.stdin.on("end", () => {
  try {
    const data = JSON.parse(input);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof data.path !== "string" || !data.path.startsWith("/")) throw Error("Invalid transport request");
    const req = http.request({ hostname: "127.0.0.1", port, path: data.path, method: data.method, headers: data.headers, timeout: 10000 }, res => {
      const chunks = []; let bytes = 0;
      res.on("data", chunk => { bytes += chunk.length; if (bytes > 4_000_000) res.destroy(Error("Response too large")); else chunks.push(chunk); });
      res.on("end", () => process.stdout.write(JSON.stringify({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("base64") })));
      res.on("error", () => process.exit(1));
    });
    req.on("error", () => process.exit(1));
    req.on("timeout", () => req.destroy());
    req.end(Buffer.from(data.body || "", "base64"));
  } catch { process.exit(1); }
});
