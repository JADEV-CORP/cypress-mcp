import { describe, expect, it } from "vitest";
import { packageCheck } from "../../src/tools/project/doctor.js";

const BIN = "node_modules/cypress/bin/cypress";

describe("doctor packageCheck", () => {
  it("names the installed version", () => {
    expect(packageCheck(BIN, "16.5.1")).toEqual({
      check: "Cypress package",
      status: "ok",
      detail: `${BIN} (16.5.1)`,
    });
    expect(packageCheck(BIN, "14.0.0").status).toBe("ok");
  });

  it("warns below the oldest tested major", () => {
    const check = packageCheck(BIN, "13.17.0");

    expect(check.status).toBe("warn");
    expect(check.detail).toBe(
      `${BIN} (13.17.0). Cypress 14 is the oldest version cypress-mcp is tested on; runs may fail or miss failure context. Upgrade Cypress if they do.`,
    );
    expect(packageCheck(BIN, "12.0.0").status).toBe("warn");
  });

  it("does not guess from a version it cannot read", () => {
    expect(packageCheck(BIN, "unknown").status).toBe("ok");
  });
});
