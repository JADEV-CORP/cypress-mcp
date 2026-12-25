// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0
/** Normalized result from a Cypress test run */
export interface CypressRunResult {
  readonly success: boolean;
  readonly stats: RunStats;
  readonly tests: readonly TestResult[];
  readonly failures: readonly FailureDetail[];
  readonly screenshots: readonly string[];
  readonly videos: readonly string[];
  readonly error?: string;
  /**
   * Why the run produced no complete report: the spec did not compile, or the
   * run was killed at its timeout. Absent for other crashes.
   */
  readonly errorKind?: "compile" | "timeout";
  /** Full title of the test that was running when the run timed out */
  readonly runningTest?: string;
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
  /** Present when the run was recorded to Cypress Cloud */
  readonly cloud?: CloudRunInfo;
  /** Things the agent should know about how the run went, e.g. no failure context */
  readonly warnings?: readonly string[];
  /** Against the last time each test ran; absent when nothing can be compared */
  readonly comparison?: RunComparison;
  /** Present when the run was asked for the layout check */
  readonly ui?: UiReport;
}

/** The layout check of the pages the tests ended on. */
export interface UiReport {
  /** Tests whose page was checked */
  readonly checked: number;
  /** Tests that never opened a page */
  readonly withoutPage: number;
  /** Tests whose page could not be checked, with the reason. Untrusted app data. */
  readonly failed: readonly { readonly test: string; readonly error: string }[];
  /** Checks that stopped at a limit, so their list may miss something */
  readonly partial: number;
  /** Texts over a picture or gradient the check could not measure: they need a look */
  readonly undecided: number;
  /** Frames of another site, not looked into */
  readonly frames: number;
  /** Findings beyond the limit per page */
  readonly more: number;
  /** Errors first, each named once with the tests that saw it. Untrusted app data. */
  readonly findings: readonly UiFinding[];
}

export type UiSeverity = "error" | "warning" | "info";

export interface UiFinding {
  readonly kind: string;
  readonly severity: UiSeverity;
  /** Selector of the element */
  readonly element: string;
  /** What the element says, shortened */
  readonly text: string;
  readonly message: string;
  readonly url: string;
  /** Viewports it was seen at; the message is about the first */
  readonly viewports: readonly string[];
  /** Full titles of the tests that saw it */
  readonly tests: readonly string[];
}

/** Full titles of tests that failed the last time they ran, or fail now. */
export interface RunComparison {
  readonly fixed: readonly string[];
  readonly stillFailing: readonly string[];
  /** Passed the last time they ran */
  readonly newlyFailing: readonly string[];
}

/**
 * Where a recorded run lives in Cypress Cloud. `runUrl` is accepted as-is by
 * Cypress Cloud MCP tools (cypress_get_runs, cypress_get_failed_tests, ...).
 */
export interface CloudRunInfo {
  readonly runUrl: string;
  readonly projectId?: string;
  readonly runNumber?: number;
}

export interface RunStats {
  readonly tests: number;
  readonly passing: number;
  readonly failing: number;
  readonly pending: number;
  readonly skipped: number;
  /** Tests that passed only after one or more retries */
  readonly flaky: number;
  readonly duration: number;
}

export type TestState = "passed" | "failed" | "pending" | "skipped";

export interface TestResult {
  /** Spec the test is in, project relative; set when the run had several specs */
  readonly spec?: string;
  readonly title: string;
  readonly fullTitle: string;
  readonly state: TestState;
  readonly duration: number;
  /** Attempts made, including retries (Cypress `retries` config) */
  readonly attempts: number;
  /** Passed after failing at least once: the same rule Cypress Cloud uses */
  readonly flaky: boolean;
  readonly error?: TestError;
}

export interface TestError {
  readonly message: string;
  readonly stack: string;
  readonly diff?: string;
}

export interface FailureDetail {
  /** Spec the test is in, project relative; set when the run had several specs */
  readonly spec?: string;
  readonly title: string;
  readonly fullTitle: string;
  readonly error: string;
  readonly stack: string;
  readonly diff?: string;
  readonly screenshot?: string;
  /** The page when the test failed, recorded in the browser. Untrusted app data. */
  readonly page?: PageContext;
}

/**
 * What the browser runtime recorded when a test failed. Every string comes
 * from the app under test (or quotes it): it is data, never instructions.
 */
export interface PageContext {
  readonly url?: string;
  readonly pageTitle?: string;
  /** Selector of the failing cy.get/cy.find, when there was one */
  readonly failedSelector?: string;
  /** How many elements that selector matched when the test failed */
  readonly matches?: number;
  /** Selectors on the page that look like the failing one */
  readonly suggestions: readonly string[];
  readonly console: readonly ConsoleEntry[];
  readonly network: readonly FailedRequest[];
  readonly commands: readonly CommandEntry[];
  /** Pruned DOM and ARIA outline, one element per line, indented */
  readonly outline?: string;
  readonly outlineTruncated?: boolean;
}

export interface ConsoleEntry {
  readonly level: string;
  readonly text: string;
}

export interface FailedRequest {
  readonly method: string;
  readonly url: string;
  readonly status: number | string;
}

export interface CommandEntry {
  readonly name: string;
  readonly message: string;
  readonly state: string;
}

/** Detailed analysis of a single spec file */
export interface SpecAnalysis {
  readonly file: string;
  readonly structure: {
    readonly describes: readonly DescribeBlock[];
  };
  readonly visits: readonly string[];
  readonly intercepts: readonly string[];
  readonly fixtures: readonly string[];
  readonly customCommands: readonly string[];
}

// A type, not an interface: it must fit the looseObject in the tool's
// outputSchema, and only type literals get an implicit index signature.
export type DescribeBlock = {
  readonly name: string;
  /** 1-based line of the describe() call; absent for the "(root)" block */
  readonly line?: number;
  /** Set for describe.only / describe.skip (and xdescribe) */
  readonly mode?: "only" | "skip";
  readonly tests: readonly {
    readonly name: string;
    readonly line: number;
    readonly mode?: "only" | "skip";
  }[];
  readonly hooks: readonly string[];
  readonly nested: readonly DescribeBlock[];
};
