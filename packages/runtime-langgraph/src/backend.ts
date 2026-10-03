/** Routes skills, durable memories, approved local folders, and the sandbox workspace outside checkpoint state. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  StateBackend,
  FilesystemBackend,
  CompositeBackend,
  type AnyBackendProtocol,
  type BackendProtocolV2,
  type DeleteResult,
  type EditResult,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileInfo,
  type FileUploadResponse,
  type GlobResult,
  type GrepResult,
  type LsResult,
  type ReadRawResult,
  type ReadResult,
  type SandboxBackendProtocolV2,
  type WriteResult,
} from "deepagents";
import {
  LOCAL_FOLDER_VIRTUAL_ROOT,
  SKILLS_ROOT,
  collectSkillFiles,
  type LocalFolder,
  type SkillCatalog,
} from "@pizza-bot/core";

export interface BuildBackendOptions {
  /** Global memory root; when set, `/memories/` is confined to this directory. */
  memoriesDir?: string;
  /** One agent's private memory directory, mounted at `/agent-memory/`. */
  agentMemoryDir?: string;
  /** Live settings gate. Defaults to enabled for backwards-compatible callers. */
  memoryEnabled?: () => boolean;
  /** Live grants mounted beneath `/local/<id>/`. */
  localFolders?: () => readonly LocalFolder[];
  /** Enabled skills, mounted read-only beneath `/skills/`. */
  skills?: SkillCatalog;
  /** Shell sandbox whose guest-absolute `/workspace` is mounted at `/workspace/`. */
  sandbox?: SandboxBackendProtocolV2;
  /** Exposes the sandbox's `execute`; off, `/workspace/` is file access only. */
  sandboxExecute?: boolean;
}

const WORKSPACE_ROUTE = "/workspace/";
const WORKSPACE_ROOT = "/workspace";

const MEMORY_DISABLED_ERROR = "Durable memory is disabled in Settings.";
const SKILLS_READ_ONLY_ERROR = "Skills are read-only.";
const LOCAL_FOLDER_READ_ONLY_ERROR = "Local folders are read-only.";
const LOCAL_FOLDER_DENIED_ERROR = "Local folder access is not allowed.";
const LOCAL_FOLDER_GRANT_HINT =
  "Tell the user it is not granted and that they can add the folder under Settings > Files.";

function encodeVirtualSegment(segment: string): string {
  return [...new TextEncoder().encode(segment)]
    .map((byte) =>
      byte >= 0x20 &&
      byte <= 0x7e &&
      byte !== 0x25 &&
      byte !== 0x2f &&
      byte !== 0x5c
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    )
    .join("");
}

function encodeBackendPath(backendPath: string): string {
  return backendPath
    .split("/")
    .map((segment) => encodeVirtualSegment(segment))
    .join("/");
}

function decodeVirtualSegment(segment: string): string | undefined {
  let valid = true;
  const decoded = segment.replace(/(?:%[0-9A-Fa-f]{2})+/g, (encoded) => {
    const bytes = encoded
      .slice(1)
      .split("%")
      .map((hex) => Number.parseInt(hex, 16));
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        new Uint8Array(bytes),
      );
    } catch {
      valid = false;
      return "";
    }
  });
  if (
    !valid ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\0") ||
    (path.sep === "\\" && decoded.includes("\\"))
  ) {
    return undefined;
  }
  return decoded;
}

function gatedMemoryBackend(
  backend: FilesystemBackend,
  memoryEnabled: () => boolean,
): AnyBackendProtocol {
  const guarded = new Set([
    "ls",
    "read",
    "readRaw",
    "write",
    "edit",
    "delete",
    "grep",
    "glob",
    "uploadFiles",
    "downloadFiles",
  ]);
  return new Proxy(backend, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (
        typeof property !== "string" ||
        typeof value !== "function" ||
        !guarded.has(property)
      ) {
        return value;
      }
      if (property === "uploadFiles") {
        return (files: Array<[string, Uint8Array]>) =>
          memoryEnabled()
            ? Reflect.apply(value, target, [files])
            : files.map(([path]) => ({ path, error: "permission_denied" }));
      }
      if (property === "downloadFiles") {
        return (paths: string[]) =>
          memoryEnabled()
            ? Reflect.apply(value, target, [paths])
            : paths.map((path) => ({
                path,
                content: null,
                error: "permission_denied",
              }));
      }
      return (...args: unknown[]) =>
        memoryEnabled()
          ? Reflect.apply(value, target, args)
          : { error: MEMORY_DISABLED_ERROR };
    },
  }) as AnyBackendProtocol;
}

/**
 * Serves the catalog's in-memory files through a StateBackend bound to a fixed
 * state, so skill bytes never enter thread checkpoints and reads match `/` exactly.
 */
function readOnlySkillsBackend(skills: SkillCatalog): AnyBackendProtocol {
  const now = new Date().toISOString();
  const files: Record<string, unknown> = {};
  for (const [path, file] of Object.entries(collectSkillFiles([...skills.keys()], skills))) {
    files[path.slice(SKILLS_ROOT.length)] = { ...file, created_at: now, modified_at: now };
  }
  const backend = new StateBackend({ state: { files } } as never);
  const mutating = new Set(["write", "edit", "delete", "uploadFiles"]);
  return new Proxy(backend, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !mutating.has(property)) return value;
      if (property === "uploadFiles") {
        return (uploads: Array<[string, Uint8Array]>) =>
          uploads.map(([path]) => ({ path, error: "permission_denied" }));
      }
      return () => ({ error: SKILLS_READ_ONLY_ERROR });
    },
  }) as AnyBackendProtocol;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

/** Mounts a missing path under which says nothing about the user's own files. */
const RESERVED_ROOTS = new Set([
  SKILLS_ROOT,
  LOCAL_FOLDER_VIRTUAL_ROOT,
  "/memories",
  "/agent-memory",
  "/large_tool_results",
  "/conversation_history",
]);

/** The `/local/...` path for a host path some grant already covers. */
function grantedVirtualPath(
  folders: readonly LocalFolder[],
  hostPath: string,
): string | undefined {
  // Tools only accept paths with a leading slash, so `C:/x` arrives as `/C:/x`.
  const absolute = hostPath.replace(/^\/(?=[A-Za-z]:)/, "");
  // Resolving a relative path would place it under the server's working directory.
  if (!path.isAbsolute(absolute)) return undefined;
  const candidate = path.resolve(absolute);
  const [folder] = folders
    .filter((grant) => pathIsWithin(grant.path, candidate))
    .sort((left, right) => right.path.length - left.path.length);
  if (!folder) return undefined;
  const segments = path.relative(folder.path, candidate).split(path.sep).filter(Boolean);
  return [folder.virtualPath, ...segments.map(encodeVirtualSegment)].join("/");
}

/**
 * Host paths outside `/local/` land here, where a miss would otherwise read as
 * "no such file" and lead the agent to tell the user their file does not exist.
 */
class ThreadFilesBackend extends StateBackend {
  constructor(private readonly folders: () => readonly LocalFolder[]) {
    super();
  }

  private miss(filePath: string): string | undefined {
    const root = `/${filePath.split("/").find(Boolean) ?? ""}`;
    if (root === "/" || RESERVED_ROOTS.has(root)) return undefined;
    if (!super.readRaw(filePath).error || super.ls(filePath).files?.length) return undefined;
    const folders = this.folders();
    const granted = grantedVirtualPath(folders, filePath);
    const missing = `'${filePath}' not found in this conversation's files.`;
    if (granted) {
      return `${missing} It is in a granted local folder; use '${granted}' instead.`;
    }
    return (
      `${missing} If it is a path on the user's computer, it may exist but is not in a granted local folder ` +
      `(${folders.length > 0 ? `list them with ls ${LOCAL_FOLDER_VIRTUAL_ROOT}/` : "none are granted"}). ` +
      LOCAL_FOLDER_GRANT_HINT
    );
  }

  private explain<T extends { error?: string }>(filePath: string, result: T): T {
    const error = result.error ? this.miss(filePath) : undefined;
    return error ? { ...result, error } : result;
  }

  override read(filePath: string, offset?: number, limit?: number): ReadResult {
    return this.explain(filePath, super.read(filePath, offset, limit));
  }

  override readRaw(filePath: string): ReadRawResult {
    return this.explain(filePath, super.readRaw(filePath));
  }

  override edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
  ): EditResult {
    return this.explain(filePath, super.edit(filePath, oldString, newString, replaceAll));
  }

  override delete(filePath: string): DeleteResult {
    return this.explain(filePath, super.delete(filePath));
  }

  override ls(dirPath: string): LsResult {
    const result = super.ls(dirPath);
    const error = result.files?.length ? undefined : this.miss(dirPath);
    return error ? { error } : result;
  }

  override glob(pattern: string, dirPath = "/"): GlobResult {
    const result = super.glob(pattern, dirPath);
    const error = result.files?.length ? undefined : this.miss(dirPath);
    return error ? { error } : result;
  }

  override grep(...args: Parameters<StateBackend["grep"]>): GrepResult {
    const result = super.grep(...args);
    const error = result.matches?.length ? undefined : this.miss(args[1] ?? "/");
    return error ? { error } : result;
  }
}

interface ResolvedLocalFolder {
  folder: LocalFolder;
  folderPath: string;
  backend: FilesystemBackend;
}

class LocalFoldersBackend implements BackendProtocolV2 {
  private readonly backends = new Map<string, FilesystemBackend>();

  constructor(private readonly folders: () => readonly LocalFolder[]) {}

  private folder(id: string): LocalFolder | undefined {
    return this.folders().find((folder) => folder.id === id);
  }

  private backend(folder: LocalFolder): FilesystemBackend {
    const key = `${folder.id}\0${folder.path}`;
    let backend = this.backends.get(key);
    if (!backend) {
      backend = new FilesystemBackend({
        rootDir: folder.path,
        virtualMode: true,
      });
      this.backends.set(key, backend);
    }
    return backend;
  }

  private split(virtualPath: string): {
    folder?: LocalFolder;
    folderPath: string;
  } {
    if (!virtualPath.startsWith("/") || virtualPath.includes("\\")) {
      return { folderPath: "/" };
    }
    const segments = virtualPath.split("/").filter(Boolean);
    const id = segments.shift();
    if (!id || id === "." || id === "..") return { folderPath: "/" };
    const decodedSegments: string[] = [];
    for (const segment of segments) {
      const decoded = decodeVirtualSegment(segment);
      if (decoded === undefined) return { folderPath: "/" };
      decodedSegments.push(decoded);
    }
    const folder = this.folder(id);
    return {
      ...(folder ? { folder } : {}),
      folderPath:
        decodedSegments.length > 0 ? `/${decodedSegments.join("/")}` : "/",
    };
  }

  /**
   * Rejects a grant root that is itself a link. `lstat` decides link-ness because
   * native `realpath` expands Windows 8.3 short names, so string-matching the
   * configured path against its canonical form would deny a legitimate alias
   * such as `C:\Users\RUNNER~1\AppData\Local\Temp\notes`.
   */
  private async canonicalRoot(
    folder: LocalFolder,
  ): Promise<string | undefined> {
    if ((await lstat(folder.path)).isSymbolicLink()) return undefined;
    return realpath(folder.path);
  }

  private async contained(
    folder: LocalFolder,
    folderPath: string,
    allowMissing = false,
    root?: string,
  ): Promise<boolean> {
    try {
      const canonicalRoot = root ?? (await this.canonicalRoot(folder));
      if (!canonicalRoot) return false;
      const candidate = path.resolve(
        canonicalRoot,
        folderPath.replace(/^\/+/, ""),
      );
      if (!pathIsWithin(canonicalRoot, candidate)) return false;
      try {
        return pathIsWithin(canonicalRoot, await realpath(candidate));
      } catch (error) {
        if (
          !allowMissing ||
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        ) {
          return false;
        }
        let ancestor = path.dirname(candidate);
        while (pathIsWithin(canonicalRoot, ancestor)) {
          try {
            return pathIsWithin(canonicalRoot, await realpath(ancestor));
          } catch (ancestorError) {
            if (
              (ancestorError as NodeJS.ErrnoException).code !== "ENOENT" ||
              ancestor === canonicalRoot
            ) {
              return false;
            }
            ancestor = path.dirname(ancestor);
          }
        }
        return false;
      }
    } catch {
      return false;
    }
  }

  private async mutationAllowed(
    folder: LocalFolder,
    folderPath: string,
  ): Promise<boolean> {
    try {
      const canonicalRoot = await this.canonicalRoot(folder);
      if (!canonicalRoot) return false;
      const candidate = path.resolve(
        canonicalRoot,
        folderPath.replace(/^\/+/, ""),
      );
      if (!pathIsWithin(canonicalRoot, candidate)) return false;

      let current = canonicalRoot;
      const relative = path.relative(canonicalRoot, candidate);
      for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        try {
          if ((await lstat(current)).isSymbolicLink()) return false;
          if (!pathIsWithin(canonicalRoot, await realpath(current))) return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private prefix<T extends { path: string }>(folder: LocalFolder, value: T): T {
    return {
      ...value,
      path: `/${folder.id}${encodeBackendPath(value.path)}`,
    };
  }

  private mountedPath(folder: LocalFolder, folderPath: string): string {
    return `${LOCAL_FOLDER_VIRTUAL_ROOT}/${folder.id}${encodeBackendPath(folderPath)}`;
  }

  private async readable(
    virtualPath: string,
    allowMissing = false,
  ): Promise<ResolvedLocalFolder | undefined> {
    const { folder, folderPath } = this.split(virtualPath);
    if (!folder) return undefined;

    let readablePath = folderPath;
    if (!(await this.contained(folder, folderPath))) {
      const normalizedPath = await this.normalizedExistingPath(
        folder,
        folderPath,
      );
      if (normalizedPath) {
        readablePath = normalizedPath;
      } else if (!(allowMissing && await this.contained(
        folder,
        folderPath,
        true,
      ))) {
        return undefined;
      }
    }
    return {
      folder,
      folderPath: readablePath,
      backend: this.backend(folder),
    };
  }

  private async normalizedExistingPath(
    folder: LocalFolder,
    folderPath: string,
  ): Promise<string | undefined> {
    try {
      const canonicalRoot = await this.canonicalRoot(folder);
      if (!canonicalRoot) return undefined;

      let current = canonicalRoot;
      const resolvedSegments: string[] = [];
      for (const requested of folderPath.split("/").filter(Boolean)) {
        const names = await readdir(current);
        const exact = names.find((name) => name === requested);
        const normalizedMatches = exact
          ? [exact]
          : names.filter(
              (name) => name.normalize("NFKC") === requested.normalize("NFKC"),
            );
        if (normalizedMatches.length !== 1) return undefined;

        const matched = normalizedMatches[0]!;
        current = path.join(current, matched);
        if (!pathIsWithin(canonicalRoot, await realpath(current))) {
          return undefined;
        }
        resolvedSegments.push(matched);
      }
      return resolvedSegments.length > 0
        ? `/${resolvedSegments.join("/")}`
        : "/";
    } catch {
      return undefined;
    }
  }

  private async writable(
    virtualPath: string,
  ): Promise<
    | { ok: true; value: ResolvedLocalFolder }
    | { ok: false; error: string }
  > {
    const { folder, folderPath } = this.split(virtualPath);
    if (!folder) return { ok: false, error: await this.denial(virtualPath) };
    if (folder.readOnly) {
      return { ok: false, error: LOCAL_FOLDER_READ_ONLY_ERROR };
    }
    if (!(await this.mutationAllowed(folder, folderPath))) {
      return { ok: false, error: LOCAL_FOLDER_DENIED_ERROR };
    }
    return {
      ok: true,
      value: { folder, folderPath, backend: this.backend(folder) },
    };
  }

  /** Says which of "not granted", "missing", and "blocked" applies. */
  private async denial(virtualPath: string): Promise<string> {
    const { folder, folderPath } = this.split(virtualPath);
    const id = virtualPath.split("/").find(Boolean);
    if (!folder) {
      return id && id !== "." && id !== ".." && !this.folder(id)
        ? `${LOCAL_FOLDER_DENIED_ERROR} '${LOCAL_FOLDER_VIRTUAL_ROOT}/${id}' is not a granted folder. ${LOCAL_FOLDER_GRANT_HINT}`
        : LOCAL_FOLDER_DENIED_ERROR;
    }
    return (await this.contained(folder, folderPath, true))
      ? `'${this.mountedPath(folder, folderPath)}' not found.`
      : LOCAL_FOLDER_DENIED_ERROR;
  }

  async ls(virtualPath: string): Promise<LsResult> {
    if (virtualPath === "/") {
      return {
        files: this.folders().map((folder): FileInfo => ({
          path: `/${folder.id}/`,
          is_dir: true,
          size: 0,
          modified_at: folder.createdAt,
        })),
      };
    }
    const resolved = await this.readable(virtualPath);
    if (!resolved) return { error: await this.denial(virtualPath) };
    const result = await resolved.backend.ls(resolved.folderPath);
    if (result.error) return result;
    const files: FileInfo[] = [];
    const root = await this.canonicalRoot(resolved.folder).catch(() => undefined);
    for (const file of result.files ?? []) {
      if (await this.contained(resolved.folder, file.path, false, root)) {
        files.push(this.prefix(resolved.folder, file));
      }
    }
    return { files };
  }

  async read(
    virtualPath: string,
    offset?: number,
    limit?: number,
  ): Promise<ReadResult> {
    const resolved = await this.readable(virtualPath, true);
    if (!resolved) return { error: await this.denial(virtualPath) };
    return resolved.backend.read(resolved.folderPath, offset, limit);
  }

  async readRaw(virtualPath: string): Promise<ReadRawResult> {
    const resolved = await this.readable(virtualPath);
    if (!resolved) return { error: await this.denial(virtualPath) };
    return resolved.backend.readRaw(resolved.folderPath);
  }

  async grep(
    pattern: string,
    virtualPath = "/",
    glob?: string | null,
    maxCount?: number | null,
  ): Promise<GrepResult> {
    if (virtualPath !== "/") {
      const resolved = await this.readable(virtualPath);
      if (!resolved) return { error: await this.denial(virtualPath) };
      const result = await resolved.backend.grep(
        pattern,
        resolved.folderPath,
        glob,
        maxCount,
      );
      if (result.error) return result;
      const matches: NonNullable<GrepResult["matches"]> = [];
      const root = await this.canonicalRoot(resolved.folder).catch(() => undefined);
      for (const match of result.matches ?? []) {
        if (await this.contained(resolved.folder, match.path, false, root)) {
          matches.push(this.prefix(resolved.folder, match));
        }
      }
      return {
        matches,
        ...(result.truncated !== undefined
          ? { truncated: result.truncated }
          : {}),
      };
    }

    const matches: NonNullable<GrepResult["matches"]> = [];
    let truncated = false;
    for (const folder of this.folders()) {
      const remaining =
        maxCount == null ? null : Math.max(maxCount - matches.length, 0);
      if (remaining === 0) {
        truncated = true;
        break;
      }
      if (!(await this.contained(folder, "/"))) continue;
      const result = await this.backend(folder).grep(pattern, "/", glob, remaining);
      if (result.error) continue;
      const root = await this.canonicalRoot(folder).catch(() => undefined);
      for (const match of result.matches ?? []) {
        if (await this.contained(folder, match.path, false, root)) {
          matches.push(this.prefix(folder, match));
        }
      }
      truncated ||= result.truncated === true;
    }
    return { matches, truncated };
  }

  async glob(pattern: string, virtualPath = "/"): Promise<GlobResult> {
    if (virtualPath !== "/") {
      const resolved = await this.readable(virtualPath);
      if (!resolved) return { error: await this.denial(virtualPath) };
      const result = await resolved.backend.glob(pattern, resolved.folderPath);
      if (result.error) return result;
      const files: FileInfo[] = [];
      const root = await this.canonicalRoot(resolved.folder).catch(() => undefined);
      for (const file of result.files ?? []) {
        if (await this.contained(resolved.folder, file.path, false, root)) {
          files.push(this.prefix(resolved.folder, file));
        }
      }
      return {
        files,
        ...(result.truncated !== undefined
          ? { truncated: result.truncated }
          : {}),
      };
    }

    const files: FileInfo[] = [];
    let truncated = false;
    for (const folder of this.folders()) {
      if (!(await this.contained(folder, "/"))) continue;
      const result = await this.backend(folder).glob(pattern, "/");
      if (result.error) continue;
      const root = await this.canonicalRoot(folder).catch(() => undefined);
      for (const file of result.files ?? []) {
        if (await this.contained(folder, file.path, false, root)) {
          files.push(this.prefix(folder, file));
        }
      }
      truncated ||= result.truncated === true;
    }
    files.sort((left, right) => left.path.localeCompare(right.path));
    return { files, truncated };
  }

  async write(virtualPath: string, content: string): Promise<WriteResult> {
    const resolved = await this.writable(virtualPath);
    if (!resolved.ok) return { error: resolved.error };
    const result = await resolved.value.backend.write(
      resolved.value.folderPath,
      content,
    );
    return result.error
      ? result
      : {
          ...result,
          path: this.mountedPath(
            resolved.value.folder,
            resolved.value.folderPath,
          ),
        };
  }

  async edit(
    virtualPath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
  ): Promise<EditResult> {
    const resolved = await this.writable(virtualPath);
    if (!resolved.ok) return { error: resolved.error };
    const result = await resolved.value.backend.edit(
      resolved.value.folderPath,
      oldString,
      newString,
      replaceAll,
    );
    return result.error
      ? result
      : {
          ...result,
          path: this.mountedPath(
            resolved.value.folder,
            resolved.value.folderPath,
          ),
        };
  }

  async delete(virtualPath: string): Promise<DeleteResult> {
    const resolved = await this.writable(virtualPath);
    if (!resolved.ok) return { error: resolved.error };
    const result = await resolved.value.backend.delete(
      resolved.value.folderPath,
    );
    return result.error
      ? result
      : {
          ...result,
          path: this.mountedPath(
            resolved.value.folder,
            resolved.value.folderPath,
          ),
        };
  }

  async uploadFiles(
    files: Array<[string, Uint8Array]>,
  ): Promise<FileUploadResponse[]> {
    const responses: FileUploadResponse[] = [];
    for (const [virtualPath, content] of files) {
      const resolved = await this.writable(virtualPath);
      if (!resolved.ok) {
        responses.push({ path: virtualPath, error: "permission_denied" });
        continue;
      }
      const [result] = await resolved.value.backend.uploadFiles([
        [resolved.value.folderPath, content],
      ]);
      responses.push({
        path: this.mountedPath(
          resolved.value.folder,
          resolved.value.folderPath,
        ),
        error: result?.error ?? null,
      });
    }
    return responses;
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (virtualPath) => {
        const resolved = await this.readable(virtualPath, true);
        if (!resolved) {
          return {
            path: virtualPath,
            content: null,
            error: "permission_denied",
          };
        }
        const [result] = await resolved.backend.downloadFiles([
          resolved.folderPath,
        ]);
        return {
          path: this.mountedPath(resolved.folder, resolved.folderPath),
          content: result?.content ?? null,
          error: result?.error ?? null,
        };
      }),
    );
  }
}

/**
 * Mounts the sandbox's own `/workspace` at the `/workspace/` route. The composite
 * strips the route prefix on the way in and re-adds it on the way out, while
 * shell commands see guest paths, so paths are rebased in both directions to
 * keep `/workspace/x` naming the same file for the file tools and `execute`.
 */
class WorkspaceRoute implements BackendProtocolV2 {
  constructor(private readonly sandbox: SandboxBackendProtocolV2) {}

  private guest(routePath: string): string {
    return routePath === "/" ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}${routePath}`;
  }

  private route<T extends { path: string }>(value: T): T {
    if (value.path === WORKSPACE_ROOT) return { ...value, path: "/" };
    return value.path.startsWith(`${WORKSPACE_ROOT}/`)
      ? { ...value, path: value.path.slice(WORKSPACE_ROOT.length) }
      : value;
  }

  async ls(routePath: string): Promise<LsResult> {
    const result = await this.sandbox.ls(this.guest(routePath));
    return result.files ? { ...result, files: result.files.map((file) => this.route(file)) } : result;
  }

  read(routePath: string, offset?: number, limit?: number): Promise<ReadResult> {
    return Promise.resolve(this.sandbox.read(this.guest(routePath), offset, limit));
  }

  readRaw(routePath: string): Promise<ReadRawResult> {
    return Promise.resolve(this.sandbox.readRaw(this.guest(routePath)));
  }

  async grep(
    pattern: string,
    routePath = "/",
    glob?: string | null,
    maxCount?: number | null,
  ): Promise<GrepResult> {
    const result = await this.sandbox.grep(pattern, this.guest(routePath), glob, maxCount);
    return result.matches
      ? { ...result, matches: result.matches.map((match) => this.route(match)) }
      : result;
  }

  /** Sandbox glob results are relative to the search directory, unlike its other listings. */
  async glob(pattern: string, routePath = "/"): Promise<GlobResult> {
    const base = this.guest(routePath);
    const result = await this.sandbox.glob(pattern, base);
    return result.files
      ? {
          ...result,
          files: result.files.map((file) =>
            this.route(
              file.path.startsWith("/") ? file : { ...file, path: path.posix.join(base, file.path) },
            ),
          ),
        }
      : result;
  }

  write(routePath: string, content: string): Promise<WriteResult> {
    return Promise.resolve(this.sandbox.write(this.guest(routePath), content));
  }

  edit(
    routePath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
  ): Promise<EditResult> {
    return Promise.resolve(
      this.sandbox.edit(this.guest(routePath), oldString, newString, replaceAll),
    );
  }

  async delete(routePath: string): Promise<DeleteResult> {
    const result = await this.sandbox.delete?.(this.guest(routePath));
    return result ?? { error: "Delete is not supported by the sandbox." };
  }

  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    const responses = await this.sandbox.uploadFiles?.(
      files.map(([routePath, content]) => [this.guest(routePath), content]),
    );
    return responses
      ? responses.map((response) => this.route(response))
      : files.map(([routePath]) => ({ path: routePath, error: "permission_denied" }));
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    const responses = await this.sandbox.downloadFiles?.(
      paths.map((routePath) => this.guest(routePath)),
    );
    return responses
      ? responses.map((response) => this.route(response))
      : paths.map((routePath) => ({ path: routePath, content: null, error: "permission_denied" }));
  }
}

/**
 * DeepAgents only executes through a composite's default backend, which here is
 * checkpointed state, so execution is forwarded to the sandbox explicitly.
 */
class ExecutingCompositeBackend extends CompositeBackend {
  constructor(
    base: AnyBackendProtocol,
    routes: Record<string, AnyBackendProtocol>,
    private readonly sandbox: SandboxBackendProtocolV2,
  ) {
    super(base, routes);
  }

  override get id(): string {
    return this.sandbox.id;
  }

  override execute(command: string): Promise<ExecuteResponse> {
    return Promise.resolve(this.sandbox.execute(command));
  }
}

export function buildBackend(opts: BuildBackendOptions): AnyBackendProtocol {
  const base = opts.localFolders ? new ThreadFilesBackend(opts.localFolders) : new StateBackend();
  const routes: Record<string, AnyBackendProtocol> = {};
  if (opts.skills?.size) {
    routes[`${SKILLS_ROOT}/`] = readOnlySkillsBackend(opts.skills);
  }
  if (opts.memoriesDir) {
    const durable = new FilesystemBackend({
      rootDir: opts.memoriesDir,
      virtualMode: true,
    });
    routes["/memories/"] = gatedMemoryBackend(
      durable,
      opts.memoryEnabled ?? (() => true),
    );
  }
  if (opts.agentMemoryDir) {
    routes["/agent-memory/"] = gatedMemoryBackend(
      new FilesystemBackend({ rootDir: opts.agentMemoryDir, virtualMode: true }),
      opts.memoryEnabled ?? (() => true),
    );
  }
  if (opts.localFolders) {
    routes["/local/"] = new LocalFoldersBackend(opts.localFolders);
  }
  if (opts.sandbox) {
    routes[WORKSPACE_ROUTE] = new WorkspaceRoute(opts.sandbox);
    if (opts.sandboxExecute) {
      return new ExecutingCompositeBackend(base, routes, opts.sandbox);
    }
  }
  return Object.keys(routes).length > 0
    ? new CompositeBackend(base, routes)
    : base;
}

export const AGENT_MEMORY_FILE = "/agent-memory/AGENTS.md";
/** Same shape as the API's resource ids, so the runtime and the notes editor agree on which agents have notes. */
const SAFE_AGENT_DIR = /^[a-z0-9][a-z0-9_-]*$/i;

/** An agent's private memory directory, or undefined when the id could escape the root. */
export function agentMemoryPath(root: string, agentId: string): string | undefined {
  return SAFE_AGENT_DIR.test(agentId) ? path.join(root, agentId) : undefined;
}

/** DeepAgents' memory tool edits an existing file, so the agent's notes file must exist before its first turn. */
export function seedAgentMemory(dir: string, agentName: string): void {
  const file = path.join(dir, "AGENTS.md");
  if (existsSync(file)) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    file,
    `# ${agentName} notes\n\nWhat I know about the user, my ongoing work, and lessons from past conversations.\n`,
    { flag: "wx" },
  );
}
