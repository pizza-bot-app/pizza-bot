import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createRendererProtocolHandler,
  DESKTOP_RENDERER_ENTRY,
  DESKTOP_RENDERER_ORIGIN,
  DESKTOP_RENDERER_SCHEME_PRIVILEGES,
  resolveRendererDistDir,
} from "./renderer-protocol.js";

describe("desktop renderer protocol", () => {
  let sandboxRoot: string;
  let distDir: string;
  let outsideFile: string;
  let handler: (request: Request) => Promise<Response>;

  beforeAll(() => {
    sandboxRoot = mkdtempSync(path.join(tmpdir(), "pizza-renderer-protocol-"));
    distDir = path.join(sandboxRoot, "dist");
    outsideFile = path.join(sandboxRoot, "secret.txt");
    mkdirSync(path.join(distDir, "assets"), { recursive: true });
    writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>Pizza</title>");
    writeFileSync(path.join(distDir, "assets", "app.js"), "export const ok = true;");
    writeFileSync(path.join(distDir, "assets", "style.css"), "body { color: red; }");
    writeFileSync(path.join(distDir, "favicon.ico"), "ico");
    writeFileSync(outsideFile, "top-secret");
    handler = createRendererProtocolHandler(distDir);
  });

  afterAll(() => {
    rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("declares a standard, secure, CORS- and fetch-enabled scheme without bypassing CSP", () => {
    expect(DESKTOP_RENDERER_ORIGIN).toBe("app://pizza-bot");
    expect(DESKTOP_RENDERER_ENTRY).toBe("app://pizza-bot/index.html");
    expect(DESKTOP_RENDERER_SCHEME_PRIVILEGES).toEqual({
      scheme: "app",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    });
  });

  it("resolves dist directories from resources, directories, and index.html overrides", () => {
    expect(resolveRendererDistDir({ resourcesPath: "/app/resources" })).toBe(
      path.join("/app/resources", "dist"),
    );
    expect(
      resolveRendererDistDir({ webDist: distDir, resourcesPath: "/app/resources" }),
    ).toBe(distDir);
    expect(
      resolveRendererDistDir({
        webDist: path.join(distDir, "index.html"),
        resourcesPath: "/app/resources",
      }),
    ).toBe(distDir);
  });

  it("serves index.html and static assets with explicit MIME and security headers", async () => {
    const rootRes = await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/`));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(rootRes.headers.get("cache-control")).toBe("no-store");
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await rootRes.text()).toContain("<title>Pizza</title>");

    const entryRes = await handler(
      new Request(`${DESKTOP_RENDERER_ENTRY}?view=inbox#thread-1`),
    );
    expect(entryRes.status).toBe(200);
    expect(await entryRes.text()).toContain("<title>Pizza</title>");

    const jsRes = await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/assets/app.js`));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await jsRes.text()).toBe("export const ok = true;");

    const cssRes = await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/assets/style.css`));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");

    const headRes = await handler(
      new Request(`${DESKTOP_RENDERER_ORIGIN}/favicon.ico`, { method: "HEAD" }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/x-icon");
    expect(headRes.headers.get("content-length")).toBe("3");
    expect(await headRes.text()).toBe("");
  });

  it("rejects non-read methods, wrong hosts, malformed URLs, directories, and traversal", async () => {
    const postRes = await handler(
      new Request(DESKTOP_RENDERER_ENTRY, { method: "POST" }),
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");

    expect((await handler(new Request("app://other/index.html"))).status).toBe(404);
    expect((await handler(new Request("app://pizza-bot:8080/index.html"))).status).toBe(404);
    expect((await handler(new Request("https://pizza-bot/index.html"))).status).toBe(404);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/%E0%A4%A`))).status).toBe(400);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/index.html%00`))).status).toBe(400);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/..%5Csecret.txt`))).status).toBe(400);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/assets`))).status).toBe(404);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/../secret.txt`))).status).toBe(404);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/%2e%2e/secret.txt`))).status).toBe(404);
    expect((await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/assets/../../secret.txt`))).status).toBe(404);
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinks that escape the renderer dist directory",
    async () => {
      const linkPath = path.join(distDir, "escape.txt");
      symlinkSync(outsideFile, linkPath);
      const res = await handler(new Request(`${DESKTOP_RENDERER_ORIGIN}/escape.txt`));
      expect(res.status).toBe(404);
    },
  );
});
