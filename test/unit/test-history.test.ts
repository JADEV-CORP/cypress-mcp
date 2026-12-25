import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rerunPlan, TestHistory } from "../../src/services/test-history.js";
import { emptyResult } from "../../src/services/output-parser.js";
import type { CypressRunResult, TestResult } from "../../src/types/results.js";
import { createLogger } from "../../src/utils/logger.js";

const A = "cypress/e2e/a.cy.ts";
const B = "cypress/e2e/b.cy.ts";

function test(fullTitle: string, state: TestResult["state"], spec = A): TestResult {
  return {
    spec,
    title: fullTitle,
    fullTitle,
    state,
    duration: 1,
    attempts: 1,
    flaky: false,
  };
}

function result(
  tests: TestResult[],
  extra: Partial<CypressRunResult> = {},
): CypressRunResult {
  return {
    ...emptyResult(),
    tests,
    failures: tests
      .filter((t) => t.state === "failed")
      .map((t) => ({
        spec: t.spec,
        title: t.title,
        fullTitle: t.fullTitle,
        error: "no",
        stack: "",
      })),
    ...extra,
  };
}

describe("rerunPlan", () => {
  it("has nothing to run after a pass", () => {
    expect(rerunPlan(result([test("one", "passed")]), [A])).toBeUndefined();
  });

  it("takes the failed titles and only their specs", () => {
    const run = result([
      test("one", "failed"),
      test("two", "passed"),
      test("b", "passed", B),
    ]);
    expect(rerunPlan(run, [A, B])).toEqual({ specs: [A], titles: ["one"] });
  });

  it("selects a repeated test by its own title, once", () => {
    const run = result([
      test("one (repeat 1/2)", "failed"),
      test("one (repeat 2/2)", "failed"),
    ]);
    expect(rerunPlan(run, [A])).toEqual({ specs: [A], titles: ["one"] });
  });

  it("matches Windows paths to the requested specs", () => {
    const run = result([test("one", "failed", "cypress\\e2e\\a.cy.ts")]);
    expect(rerunPlan(run, [A, B])).toEqual({ specs: [A], titles: ["one"] });
  });

  it("runs the whole spec when a hook failed: no title can repeat that", () => {
    const run = result([test("one", "passed"), test("b", "passed", B)], {
      failures: [
        {
          spec: A,
          title: "hook",
          fullTitle: 'Cart "before each" hook for "one"',
          error: "no",
          stack: "",
        },
      ],
    });
    expect(rerunPlan(run, [A, B])).toEqual({ specs: [A] });
  });

  it("runs the specs that never reported after a crash", () => {
    const run = result([test("one", "passed")], { error: "Cypress stopped" });
    expect(rerunPlan(run, [A, B])).toEqual({ specs: [B] });
  });

  it("adds the spec that was running at a timeout", () => {
    const run = result([test("one", "passed")], {
      error: "timed out",
      errorKind: "timeout",
    });
    expect(rerunPlan(run, [A, B])).toEqual({ specs: [A, B] });
  });
});

describe("TestHistory", () => {
  let root: string;
  let file: string;
  const args = { spec: A };
  const history = (): TestHistory => new TestHistory(root, createLogger(false, true));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cypress-mcp-history-"));
    file = path.join(root, "node_modules/.cache/cypress-mcp/last-results.json");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("says what was fixed, what still fails and what broke, across processes", async () => {
    const first = result([
      test("one", "failed"),
      test("two", "failed"),
      test("three", "passed"),
    ]);
    expect(await history().record(first, [A], args)).toBeUndefined();

    const second = result([
      test("one", "passed"),
      test("two", "failed"),
      test("three", "failed"),
    ]);
    expect(await history().record(second, [A], args)).toEqual({
      fixed: ["one"],
      stillFailing: ["two"],
      newlyFailing: ["three"],
    });
  });

  it("does not compare a test with one of the same title in another spec", async () => {
    await history().record(result([test("one", "failed")]), [A, B], args);
    expect(
      await history().record(result([test("one", "passed", B)]), [A, B], args),
    ).toBeUndefined();
  });

  it("counts a repeated test as failed when one copy failed", async () => {
    await history().record(result([test("one", "passed")]), [A], args);
    const repeated = result([
      test("one (repeat 1/2)", "failed"),
      test("one (repeat 2/2)", "passed"),
    ]);
    expect((await history().record(repeated, [A], args))?.newlyFailing).toEqual(["one"]);
  });

  it("keeps the other tests of a spec when only one title ran", async () => {
    await history().record(
      result([test("one", "failed"), test("two", "failed")]),
      [A],
      args,
    );
    await history().record(result([test("one", "passed")]), [A], {
      ...args,
      titles: ["one"],
    });
    const all = result([test("one", "passed"), test("two", "passed")]);
    expect((await history().record(all, [A], args))?.fixed).toEqual(["two"]);
  });

  it("treats titles such as constructor and __proto__ as plain text", async () => {
    const titles = ["constructor", "__proto__", "toString"];
    expect(
      await history().record(result(titles.map((t) => test(t, "failed"))), [A], args),
    ).toBeUndefined();
  });

  it("writes the names of env values, never the values", async () => {
    await history().record(result([test("one", "failed")]), [A], {
      ...args,
      browser: "chrome",
      env: { password: "hunter2" },
    });
    expect(fs.readFileSync(file, "utf-8")).not.toContain("hunter2");
    expect(await history().lastRun()).toEqual({
      plan: { specs: [A], titles: ["one"] },
      browser: "chrome",
      envKeys: ["password"],
    });
  });

  it("does not take a path as browser from the file", async () => {
    await history().record(result([]), [A], { ...args, browser: "/tmp/evil" });
    expect((await history().lastRun())?.browser).toBeUndefined();
  });

  it("starts again from a file it cannot read", async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":1,"specs"');
    expect(await history().lastRun()).toBeUndefined();
    expect(
      await history().record(result([test("one", "passed")]), [A], args),
    ).toBeUndefined();
    expect(await history().lastRun()).toEqual({});
  });
});
