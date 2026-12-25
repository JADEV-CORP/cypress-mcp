// Real git repositories in a temp folder: what counts as changed is git's answer.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { affectedSpecs, type AffectedSpecs } from "../../src/services/affected.js";
import { createToolContext } from "../../src/context.js";
import { prepareRun } from "../../src/tools/run-shared.js";
import { createLogger } from "../../src/utils/logger.js";

const CART = "cypress/e2e/cart.cy.ts";
const LOGIN = "cypress/e2e/log in.cy.ts";
const ADMIN = "cypress/e2e/admin.cy.ts";
const SPECS = [CART, LOGIN, ADMIN];

const FILES: Record<string, string> = {
  ".gitignore": "node_modules\ndist\n",
  "README.md": "shop",
  "cypress.config.ts":
    'import { shared } from "./config/shared";\nexport default { e2e: { ...shared } };\n',
  "config/shared.ts": "export const shared = {};\n",
  "cypress/support/e2e.ts": 'import "./commands";\n',
  "cypress/support/commands.ts": "// commands\n",
  "cypress/fixtures/user.json": "{}",
  "cypress/pages/base.ts": "export const base = 1;\n",
  "cypress/pages/login.page.ts":
    'import { base } from "./base.js";\nexport const login = base;\n',
  [CART]: 'import { price } from "@/lib/price";\nit("adds", () => {});\n',
  [LOGIN]:
    'import { login } from "../pages/login.page";\nit("logs in", () => { cy.fixture("user"); });\n',
  [ADMIN]: 'import get from "lodash/get";\nit("admin", () => {});\n',
  "src/lib/price.ts": 'export { round } from "./round";\n',
  "src/lib/round/index.ts": "export const round = 1;\n",
  "src/admin/index.tsx": "export const Admin = 1;\n",
  "src/get.ts": "export const get = 1;\n",
};

let root: string;
let project: string;

function git(...args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, stdio: "pipe" },
  );
}

function write(file: string, text: string): void {
  const absolute = path.join(project, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

/** The specs affected after `edit`, which is undone. */
async function after(
  edit: () => void,
  { since = "HEAD", specs = SPECS, component = false } = {},
): Promise<AffectedSpecs> {
  edit();
  try {
    const ctx = createToolContext(project, createLogger(false, true));
    return await affectedSpecs(ctx, specs, since, component);
  } finally {
    git("reset", "-q", "--hard");
    git("clean", "-fdq");
  }
}

const touch = (file: string) => (): void =>
  write(file, `${FILES[file] ?? ""}\n// edited\n`);

// The same project at the root of its repository and in a folder of a monorepo.
describe.each(["", "apps/shop"])("affectedSpecs, project in %j", (folder) => {
  const inRepo = (file: string): string => path.posix.join(folder, file);

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cypress-mcp-git-"));
    project = path.join(root, folder);
    for (const [file, text] of Object.entries(FILES)) write(file, text);
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "start");
    write("node_modules/lodash/get.js", "");
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds nothing without a change, or when only documentation changed", async () => {
    expect(await after(() => undefined)).toEqual({ specs: [], changed: 0, unlinked: [] });
    expect((await after(touch("README.md"))).changed).toBe(0);
  });

  it("takes a changed spec, also one git does not track yet", async () => {
    expect((await after(touch(LOGIN))).specs).toEqual([LOGIN]);
    const added = "cypress/e2e/new.cy.ts";
    expect((await after(touch(added), { specs: [...SPECS, added] })).specs).toEqual([
      added,
    ]);
  });

  it("follows imports, through .js paths, aliases and index files", async () => {
    expect((await after(touch("cypress/pages/base.ts"))).specs).toEqual([LOGIN]);
    const viaAlias = await after(touch("src/lib/round/index.ts"));
    expect(viaAlias).toEqual({ specs: [CART], changed: 1, unlinked: [] });
  });

  it("follows a fixture, and an import of a file that was deleted", async () => {
    expect((await after(touch("cypress/fixtures/user.json"))).specs).toEqual([LOGIN]);
    const removed = await after(() =>
      fs.rmSync(path.join(project, "cypress/pages/base.ts")),
    );
    expect(removed.specs).toEqual([LOGIN]);
  });

  it("links a component to the spec named like it", async () => {
    expect((await after(touch("src/admin/index.tsx"))).specs).toEqual([ADMIN]);
  });

  it("runs every spec when the support file or the config loads the change", async () => {
    const support = await after(touch("cypress/support/commands.ts"));
    expect(support.specs).toEqual(SPECS);
    expect(support.shared).toBe(inRepo("cypress/support/commands.ts"));
    expect((await after(touch("config/shared.ts"))).specs).toEqual(SPECS);
    // Component tests have a support file of their own.
    const component = await after(touch("cypress/support/commands.ts"), {
      component: true,
    });
    expect(component.specs).toEqual([]);
  });

  it("names the changes no spec can be linked to, installed packages aside", async () => {
    expect(await after(touch("src/get.ts"))).toEqual({
      specs: [],
      changed: 1,
      unlinked: [inRepo("src/get.ts")],
    });
  });

  it("names unlinked changes in a run, unless every spec runs anyway", async () => {
    const notes = async (files: string[], spec?: string): Promise<string> => {
      for (const file of files) touch(file)();
      try {
        const ctx = createToolContext(project, createLogger(false, true));
        const run = await prepareRun(ctx, { spec, changed: "HEAD" });
        return `${run.args.spec}: ${run.notes?.join("; ")}`;
      } finally {
        git("reset", "-q", "--hard");
      }
    };
    const some = await notes(["src/get.ts", LOGIN]);
    expect(some).toContain("2 files changed since HEAD, 1 of 3 specs affected");
    expect(some).toContain(`no spec imports ${inRepo("src/get.ts")}`);

    const every = await notes(["src/get.ts", "config/shared.ts"]);
    expect(every).toContain(`every spec loads ${inRepo("config/shared.ts")}`);
    expect(every).not.toContain("no spec imports");
    // One spec was asked for: the others may still cover the change.
    expect(await notes(["src/get.ts", LOGIN], LOGIN)).toContain("no spec imports");
  });

  it("compares a branch with where it left main", async () => {
    git("checkout", "-qb", "feature");
    write("cypress/pages/base.ts", "export const base = 2;\n");
    git("commit", "-qam", "feature");
    git("checkout", "-q", "main");
    write("src/lib/price.ts", "export const price = 2;\n");
    git("commit", "-qam", "main moved on");
    git("checkout", "-q", "feature");
    try {
      expect((await after(() => undefined, { since: "main" })).specs).toEqual([LOGIN]);
      expect((await after(touch(ADMIN), { since: "main" })).specs).toEqual([
        LOGIN,
        ADMIN,
      ]);
      expect((await after(() => undefined)).specs).toEqual([]);
    } finally {
      git("checkout", "-q", "main");
      git("reset", "-q", "--hard", "HEAD~1");
      git("branch", "-qD", "feature");
    }
  });

  it("refuses what is not a ref, without passing options to git", async () => {
    const target = path.join(root, "written");
    for (const since of ["no-such-branch", `--output=${target}`, "-h", ""]) {
      await expect(
        after(() => undefined, { since }),
        since,
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    }
    expect(fs.existsSync(target)).toBe(false);
  });
});

it("says that changed needs a git repository", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cypress-mcp-nogit-"));
  try {
    const ctx = createToolContext(dir, createLogger(false, true));
    await expect(affectedSpecs(ctx, [CART], "HEAD")).rejects.toThrow(
      /needs a git repository/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
