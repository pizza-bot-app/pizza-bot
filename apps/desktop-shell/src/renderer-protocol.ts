/** Serves packaged renderer assets from a dedicated origin instead of file://. */
import { statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const DESKTOP_RENDERER_SCHEME = "app";
export const DESKTOP_RENDERER_HOST = "pizza-bot";
export const DESKTOP_RENDERER_ORIGIN = `${DESKTOP_RENDERER_SCHEME}://${DESKTOP_RENDERER_HOST}`;
export const DESKTOP_RENDERER_ENTRY = `${DESKTOP_RENDERER_ORIGIN}/index.html`;

export const DESKTOP_RENDERER_SCHEME_PRIVILEGES = {
  scheme: DESKTOP_RENDERER_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
  },
} as const;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function isWithinDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/** Resolve the renderer build directory from PIZZA_WEB_DIST (file or directory) or resources. */
export function resolveRendererDistDir(options: {
  webDist?: string;
  resourcesPath: string;
}): string {
  if (!options.webDist) {
    return path.join(options.resourcesPath, "dist");
  }
  const resolved = path.resolve(options.webDist);
  try {
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Missing path falls through to extension-based handling.
  }
  return path.extname(resolved).toLowerCase() === ".html"
    ? path.dirname(resolved)
    : resolved;
}

/** Build an Electron protocol.handle callback confined to the built renderer directory. */
export function createRendererProtocolHandler(
  distDir: string,
): (request: Request) => Promise<Response> {
  // Canonicalize with fs/promises realpath on both root and target so Windows
  // 8.3 short paths never disagree across containment checks.
  let canonicalRootPromise: Promise<string> | undefined;
  const getCanonicalRoot = (): Promise<string> => {
    canonicalRootPromise ??= realpath(distDir);
    return canonicalRootPromise;
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (
      url.protocol !== `${DESKTOP_RENDERER_SCHEME}:` ||
      url.host.toLowerCase() !== DESKTOP_RENDERER_HOST
    ) {
      return new Response("Not Found", { status: 404 });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
      return new Response("Bad Request", { status: 400 });
    }

    const relativePath = decodedPath.replace(/^\/+/, "") || "index.html";

    let root: string;
    try {
      root = await getCanonicalRoot();
    } catch {
      return new Response("Not Found", { status: 404 });
    }

    const candidate = path.resolve(root, relativePath);
    if (!isWithinDir(root, candidate)) {
      return new Response("Not Found", { status: 404 });
    }

    let canonicalTarget: string;
    try {
      canonicalTarget = await realpath(candidate);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    if (!isWithinDir(root, canonicalTarget)) {
      return new Response("Not Found", { status: 404 });
    }

    const stats = await stat(canonicalTarget).catch(() => undefined);
    if (!stats?.isFile()) {
      return new Response("Not Found", { status: 404 });
    }

    const headers = new Headers({
      "Content-Type": contentTypeFor(canonicalTarget),
      "Content-Length": String(stats.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });

    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const content = await readFile(canonicalTarget);
    const body = new Uint8Array(
      content.buffer,
      content.byteOffset,
      content.byteLength,
    );
    return new Response(body, { status: 200, headers });
  };
}
