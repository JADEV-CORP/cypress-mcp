// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0

// Which specs the current git changes can affect. A spec is affected when it
// changed, when a file it imports (directly or not) or a fixture it names
// changed, or when a changed file has its name (src/Cart.tsx, cart.cy.ts). A
// change to the Cypress config or the support file affects every spec.
//
// An e2e spec reaches app code through the page, not through an import, so
// changed files no spec can be linked to are returned too: the result names
// them instead of letting the agent believe they were tested.
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ToolContext } from "../types/index.js";
import { InvalidArgumentError } from "../utils/errors.js";
import { normalizePath } from "../utils/paths.js";

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_OUTPUT = 128 * 1024 * 1024;

export interface AffectedSpecs {
  /** The affected ones among the specs given, project relative, in their order */
  readonly specs: readonly string[];
  /** Files that changed, documentation left out */
  readonly changed: number;
  /** A changed file every spec loads (config, support file), when there is one */
  readonly shared?: string;
  /** Changed files that no spec could be linked to, relative to the repository */
  readonly unlinked: readonly string[];
}

export async function affectedSpecs(
  ctx: ToolContext,
  specs: readonly string[],
  since: string,
  component = false,
): Promise<AffectedSpecs> {
  const repo = await readRepository(ctx.projectRoot, since);
  const changed = repo.changed.filter((file) => !isDocumentation(file));
  if (changed.length === 0) return { specs: [], changed: 0, unlinked: [] };

  const graph = new ImportGraph(
    repo.root,
    repo.prefix,
    new Set([...repo.files, ...changed]),
  );
  const inRepo = (file: string): string => path.posix.join(repo.prefix, file);

  const linked = new Set<string>();
  const changedIn = (files: ReadonlySet<string>): string[] =>
    changed.filter((file) => files.has(file));

  const shared = new Set<string>();
  for (const root of await sharedFiles(ctx, graph, inRepo, component)) {
    for (const file of changedIn(await graph.reach(root))) shared.add(file);
  }
  for (const file of shared) linked.add(file);

  const affected: string[] = [];
  for (const spec of specs) {
    const loaded = changedIn(await graph.reach(inRepo(spec)));
    const named = changed.filter((file) => sameName(file, spec));
    for (const file of [...loaded, ...named]) linked.add(file);
    if (shared.size > 0 || loaded.length > 0 || named.length > 0) affected.push(spec);
  }

  const [first] = shared;
  return {
    specs: affected,
    changed: changed.length,
    ...(first === undefined ? {} : { shared: first }),
    unlinked: changed.filter((file) => !linked.has(file)),
  };
}

/** The config and support file, relative to the repository. */
async function sharedFiles(
  ctx: ToolContext,
  graph: ImportGraph,
  inRepo: (file: string) => string,
  component: boolean,
): Promise<string[]> {
  const config = await ctx.configLoader.load();
  const roots = [inRepo(config.cypressConfigFile), inRepo("cypress.env.json")];
  // The configured support file is the e2e one.
  if (!component && typeof config.supportFile === "string") {
    return [...roots, inRepo(path.posix.normalize(normalizePath(config.supportFile)))];
  }
  if (!component && config.supportFile === false) return roots;
  return [
    ...roots,
    ...graph.find(inRepo(`cypress/support/${component ? "component" : "e2e"}`)),
  ];
}

interface Repository {
  /** Real path of the working tree */
  readonly root: string;
  /** The Cypress project relative to it, "" at the root */
  readonly prefix: string;
  /** Tracked and untracked files, ignored ones left out */
  readonly files: readonly string[];
  /** Changed, added, deleted and untracked files */
  readonly changed: readonly string[];
}

async function readRepository(projectRoot: string, since: string): Promise<Repository> {
  const project = realpathSync.native(projectRoot);
  const top = await git(project, ["rev-parse", "--show-toplevel"]).catch(
    (err: unknown) => {
      throw new InvalidArgumentError(
        `changed needs a git repository with git installed: ${reason(err)}`,
      );
    },
  );
  const root = realpathSync.native(top.trim());

  const commit = await git(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${since}^{commit}`,
  ]).catch(() => {
    throw new InvalidArgumentError(
      `changed must be a git ref this clone has, such as HEAD or main: ${JSON.stringify(since)}`,
    );
  });
  // Since the branch left the ref, not what the ref got since. Unrelated or
  // shallow histories have no common commit: compare with the ref itself.
  const base = await git(root, ["merge-base", "HEAD", commit.trim()]).catch(() => commit);

  const [diff, untracked, tracked] = await Promise.all([
    git(root, [
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      base.trim(),
      "--",
    ]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
    git(root, ["ls-files", "-z"]),
  ]);
  const list = (output: string): string[] => output.split("\0").filter(Boolean);
  return {
    root,
    prefix: normalizePath(path.relative(root, project)),
    files: [...list(tracked), ...list(untracked)],
    changed: [...new Set([...list(diff), ...list(untracked)])].sort(),
  };
}

function git(dir: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      // No file system monitor: the repository's config could name a program.
      ["-C", dir, "-c", "core.fsmonitor=false", ...args],
      {
        // Windows looks for git.exe in the working directory first: not the project.
        cwd: path.dirname(process.execPath),
        shell: false,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT,
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

function reason(err: unknown): string {
  if ((err as NodeJS.ErrnoException).code === "ENOENT") return "git was not found";
  const lines = (err instanceof Error ? err.message : String(err)).trim().split("\n");
  return lines.at(-1) ?? "git failed";
}

/** Files that cannot change what a test sees. */
function isDocumentation(file: string): boolean {
  return (
    /\.(md|mdx|markdown|txt)$/i.test(file) ||
    /(^|\/)(LICENSE|NOTICE|CODEOWNERS)$/i.test(file) ||
    /(^|\/)\.(github|vscode|idea|claude|codex|cursor)\//.test(file)
  );
}

const CODE_EXTENSION = /\.(d\.ts|[cm]?[jt]sx?|vue|svelte|astro|json|css|scss|less)$/;

function stem(file: string): string {
  return file.replace(CODE_EXTENSION, "");
}

/** src/Cart.tsx and src/cart/index.ts are named like cart.cy.ts. */
function sameName(file: string, spec: string): boolean {
  if (!CODE_EXTENSION.test(file)) return false;
  const parts = stem(file).split("/");
  const name = parts.at(-1) === "index" ? parts.at(-2) : parts.at(-1);
  const specName = path.posix.basename(stem(spec)).replace(/\.cy$/, "");
  return name !== undefined && name.toLowerCase() === specName.toLowerCase();
}

/** `from "x"`, `import "x"`, `import("x")`, `require("x")`, also in CSS. */
const IMPORTS = /\b(?:from|import|require)\s*\(?\s*(["'`])([^"'`\n]+)\1/g;
/** `cy.fixture("user")` and `{ fixture: "user.json" }`. */
const FIXTURES = /\bfixture\s*[(:]\s*(["'`])([^"'`\n]+)\1/g;

/**
 * What each file loads, read from its text. It errs on the side of too many
 * links: running one spec too many costs seconds, missing one costs a bug.
 */
class ImportGraph {
  private readonly links = new Map<string, Promise<readonly string[]>>();
  /** Files by path without extension, so ./cart finds cart.ts and cart.js finds cart.ts */
  private readonly byStem = new Map<string, string[]>();
  /** The same files by the last part of that path, for aliases */
  private readonly byName = new Map<string, string[]>();
  private readonly packages = new Map<string, boolean>();

  constructor(
    private readonly root: string,
    private readonly prefix: string,
    private readonly files: ReadonlySet<string>,
  ) {
    for (const file of files) {
      const key = stem(file);
      add(this.byStem, key, file);
      add(this.byName, path.posix.basename(key), file);
    }
  }

  /** `file` and everything it loads, directly or not. */
  async reach(file: string): Promise<ReadonlySet<string>> {
    const seen = new Set([file]);
    const queue = [file];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      for (const link of await this.linksOf(next)) {
        if (!seen.has(link)) {
          seen.add(link);
          queue.push(link);
        }
      }
    }
    return seen;
  }

  /** The files a path names, with or without its extension, or its index file. */
  find(file: string): readonly string[] {
    if (this.files.has(file)) return [file];
    return this.byStem.get(stem(file)) ?? this.byStem.get(`${file}/index`) ?? [];
  }

  private linksOf(file: string): Promise<readonly string[]> {
    let links = this.links.get(file);
    if (!links) {
      links = this.readLinks(file);
      this.links.set(file, links);
    }
    return links;
  }

  private async readLinks(file: string): Promise<readonly string[]> {
    if (!CODE_EXTENSION.test(file) || file.endsWith(".json")) return [];
    let source: string;
    try {
      source = await fs.readFile(path.join(this.root, file), "utf-8");
    } catch {
      return []; // Deleted: whatever imports it still links to it.
    }
    const found = [...source.matchAll(IMPORTS)].flatMap((match) =>
      this.resolveImport(file, match[2]!),
    );
    for (const match of source.matchAll(FIXTURES)) {
      const name = match[2]!;
      const inFolder = this.find(path.posix.join(this.prefix, "cypress/fixtures", name));
      found.push(...(inFolder.length > 0 ? inFolder : this.endingWith(name)));
    }
    return found;
  }

  private resolveImport(from: string, request: string): readonly string[] {
    const target = request.replace(/[?#].*$/, "") || request;
    if (target.startsWith(".")) {
      return this.find(path.posix.join(path.posix.dirname(from), target));
    }
    if (target.startsWith("/")) {
      return this.find(path.posix.join(this.prefix, target));
    }
    // src/cart with a baseUrl, then an alias such as @/cart or ~/cart: the
    // file that ends with what follows the alias.
    const fromProject = this.find(path.posix.join(this.prefix, target));
    if (fromProject.length > 0) return fromProject;
    const slash = target.indexOf("/");
    if (slash < 0 || this.isPackage(target)) return [];
    return this.endingWith(target.slice(slash + 1));
  }

  private endingWith(tail: string): readonly string[] {
    const wanted = `/${stem(tail)}`;
    const named = this.byName.get(path.posix.basename(wanted)) ?? [];
    const files = named.filter((file) => `/${stem(file)}`.endsWith(wanted));
    if (files.length > 0) return files;
    return (this.byName.get("index") ?? []).filter((file) =>
      `/${stem(file)}`.endsWith(`${wanted}/index`),
    );
  }

  /** Installed from a registry. A workspace package links to files that are here. */
  private isPackage(request: string): boolean {
    const parts = request.split("/");
    const name = request.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    let known = this.packages.get(name);
    if (known === undefined) {
      known = this.installed(name);
      this.packages.set(name, known);
    }
    return known;
  }

  private installed(name: string): boolean {
    for (let dir = this.prefix; ; dir = path.posix.dirname(dir)) {
      const folder = path.join(this.root, dir, "node_modules", name);
      if (existsSync(folder)) {
        // pnpm links every package, into node_modules/.pnpm.
        const real = path.relative(this.root, realpathSync.native(folder));
        return real.split(path.sep).includes("node_modules");
      }
      if (dir === "" || dir === ".") return false;
    }
  }
}

function add(map: Map<string, string[]>, key: string, value: string): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}
