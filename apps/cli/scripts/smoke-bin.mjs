import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@pizza-bot/core";

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const dataRoot = await mkdtemp(path.join(tmpdir(), "pizza-cli-smoke-"));
if (process.platform !== "win32") await access(bin, constants.X_OK);

let protocolVersion = PROTOCOL_VERSION;
const server = createServer((_request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ service: "pizza-bot", protocolVersion }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const serverUrl = `http://127.0.0.1:${server.address().port}`;

async function runCli(baseUrl) {
  const command = process.platform === "win32" ? process.execPath : bin;
  const args = process.platform === "win32" ? [bin] : [];
  const child = spawn(command, args, {
    env: { ...process.env, NO_COLOR: "1", PIZZA_DATA_ROOT: dataRoot, PIZZA_REMOTE_URL: baseUrl },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  // A CLI that rejects the server exits without reading its input.
  child.stdin.on("error", () => {});
  child.stdin.end("/exit\n");

  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}

function check(name, passed, { code, stdout, stderr }) {
  if (passed) return;
  throw new Error(`CLI smoke test failed: ${name} (exit ${String(code)})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

const opensShell = ({ code, stdout, stderr }) =>
  code === 0 && stdout.includes("Pizza Bot shell") && stderr.length === 0;

try {
  let result = await runCli(serverUrl);
  check("matching server", opensShell(result), result);

  protocolVersion = PROTOCOL_VERSION + 1;
  result = await runCli(serverUrl);
  check("newer server", result.code === 1 && result.stderr.includes("Upgrade the older of the two"), result);

  await new Promise((resolve) => server.close(resolve));
  result = await runCli(serverUrl);
  check("unreachable server", opensShell(result), result);
} finally {
  server.close();
  // Windows holds the child's handles open briefly after it exits.
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
