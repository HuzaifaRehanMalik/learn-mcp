import { describe, expect, it } from "vitest";
import { DIMS, splitIntoPassages, testEmbed, toVector } from "../src/retrieval";

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, keeping the line it is on, and takes the heading as title", () => {
    const doc = "# Delivery\n\nIntro text that is not a rule.\n1. We deliver in 3 days.\n2) Free above 10,000 PKR.\n\n3. No delivery on Sundays.";
    expect(splitIntoPassages(doc)).toEqual({
      title: "Delivery",
      passages: [
        { line: 4, content: "1. We deliver in 3 days." },
        { line: 5, content: "2) Free above 10,000 PKR." },
        { line: 7, content: "3. No delivery on Sundays." },
      ],
    });
  });

  it("falls back to one passage per non-empty line when nothing is numbered", () => {
    expect(splitIntoPassages("a\r\n\r\nb").passages).toEqual([{ line: 1, content: "a" }, { line: 3, content: "b" }]);
  });
});

describe("the test embedder", () => {
  it("gives 1,024 numbers, the same for the same text, and unit length", () => {
    const v = testEmbed("Discounts above 15% need approval");
    expect(v).toHaveLength(DIMS);
    expect(testEmbed("Discounts above 15% need approval")).toEqual(v);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
    expect(toVector([0.5, 1])).toBe("[0.5,1]");
  });
});
