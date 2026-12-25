import { describe, expect, it } from "vitest";
import { z } from "zod";
import { envelopeSchema, resultFor } from "../../src/tools/result.js";

const dataSchema = z.object({ total: z.number(), files: z.array(z.string()) });
const toolResult = resultFor(dataSchema);
const files: readonly string[] = ["a.cy.ts"];

describe("resultFor", () => {
  it("returns the text and an envelope that parses against the outputSchema", () => {
    const result = toolResult("1 spec", {
      ok: true,
      tool: "t",
      summary: "1 spec",
      data: { total: 1, files },
      nextActions: [],
    });
    expect(result.content).toEqual([{ type: "text", text: "1 spec" }]);
    expect(result.isError).toBeUndefined();
    expect(envelopeSchema(dataSchema).safeParse(result.structuredContent).success).toBe(
      true,
    );
  });

  it("rejects data that drifts from the schema at compile time", () => {
    const drifted = () =>
      toolResult("1 spec", {
        ok: true,
        tool: "t",
        summary: "1 spec",
        // @ts-expect-error `count` is not in the schema; `total` is missing
        data: { count: 1, files },
        nextActions: [],
      });
    expect(drifted).toBeTypeOf("function");
  });
});
