// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0

// Text of the layout check. The counts are ours; selectors, texts and URLs
// come from the app under test, so the list goes in the untrusted fence.
import type { UiFinding, UiReport } from "../types/results.js";
import { fence, sanitize } from "./page.js";

/** Findings listed in a run result; structuredContent has them all. */
export const MAX_LISTED_FINDINGS = 25;

/** The summary line, then the findings grouped by page and viewports. */
export function uiLines(ui: UiReport, cli = false): string[] {
  const lines = [`ui: ${summary(ui)}`];
  const shown = ui.findings.slice(0, MAX_LISTED_FINDINGS);

  const pages = new Map<string, UiFinding[]>();
  for (const finding of shown) {
    const page = `${sanitize(finding.url, 200)} at ${sanitize(finding.viewports.join(", "), 100)}`;
    pages.set(page, [...(pages.get(page) ?? []), finding]);
  }
  const blocks: string[] = [];
  for (const [page, findings] of pages) {
    blocks.push(`${page}:`, ...findings.map((finding) => `  ${findingLine(finding)}`));
  }
  for (const { test, error } of ui.failed.slice(0, 5)) {
    blocks.push(`not checked: ${sanitize(test)}: ${sanitize(error)}`);
  }
  lines.push(...fence(blocks, ""));

  const hidden = ui.findings.length - shown.length + ui.more;
  if (hidden > 0) {
    lines.push(
      `... ${hidden} more finding${hidden === 1 ? "" : "s"}${cli ? ", see --json" : ""}`,
    );
  }
  return lines;
}

function summary(ui: UiReport): string {
  if (ui.checked === 0) {
    return ui.withoutPage > 0 && ui.failed.length === 0
      ? "no page was checked: no test ended on one"
      : "no page was checked";
  }
  const errors = count(ui, "error");
  const warnings = count(ui, "warning");
  const parts = [
    errors + warnings === 0
      ? `no fault found on the page of ${tests(ui.checked)}`
      : `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"} on the pages of ${tests(ui.checked)}`,
  ];
  // What the check could not tell is said, or silence would read as a pass.
  if (ui.undecided > 0) {
    parts.push(
      `contrast of ${ui.undecided} text${ui.undecided === 1 ? "" : "s"} over a picture or gradient not checked`,
    );
  }
  if (ui.frames > 0) {
    parts.push(
      `${ui.frames} frame${ui.frames === 1 ? "" : "s"} of another site not checked`,
    );
  }
  if (ui.partial > 0) parts.push(`${tests(ui.partial)} checked in part (large page)`);
  if (ui.withoutPage > 0) parts.push(`${tests(ui.withoutPage)} without a page`);
  if (ui.failed.length > 0) parts.push(`${tests(ui.failed.length)} not checked`);
  return parts.join("; ");
}

function findingLine(finding: UiFinding): string {
  const text = finding.text ? ` ${JSON.stringify(sanitize(finding.text, 60))}` : "";
  const seen = finding.tests.length > 1 ? ` (${finding.tests.length} tests)` : "";
  return `${finding.severity} ${sanitize(finding.kind, 30)} ${sanitize(finding.element, 160)}${text}: ${sanitize(finding.message, 200)}${seen}`;
}

function count(ui: UiReport, severity: UiFinding["severity"]): number {
  return ui.findings.filter((finding) => finding.severity === severity).length;
}

function tests(n: number): string {
  return `${n} test${n === 1 ? "" : "s"}`;
}
