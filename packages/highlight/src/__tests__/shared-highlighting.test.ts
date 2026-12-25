import { describe, expect, it } from "vitest";
import { highlightDiffLines, MAX_HIGHLIGHT_CHARS, tokenizeToLines } from "../index.js";

describe("shared highlighting helpers", () => {
  it("keeps tokenization cached and falls back above the document size cap", () => {
    expect(tokenizeToLines("x".repeat(MAX_HIGHLIGHT_CHARS + 1), "ts")).toBeNull();
  });

  it("highlights added, removed, and context diff lines using reconstructed documents", () => {
    const diff = [
      { type: "header" as const, content: "@@" },
      { type: "remove" as const, content: "-const old = 1;" },
      { type: "add" as const, content: "+const next = 2;" },
      { type: "context" as const, content: " const keep = 3;" },
    ];
    const result = highlightDiffLines(diff, "/repo/example.ts");
    expect(result[1].tokens?.map((token) => token.text).join("")).toBe("const old = 1;");
    expect(result[2].tokens?.map((token) => token.text).join("")).toBe("const next = 2;");
    expect(result[3].tokens?.map((token) => token.text).join("")).toBe("const keep = 3;");
    expect(result[2].tokens?.some((token) => token.style === "keyword")).toBe(true);
    expect(result[0].tokens).toBeUndefined();
  });

  it("uses full filenames for extensionless Dockerfiles and keeps bare language keys", () => {
    const source = "FROM node:22\nRUN npm ci";
    const dockerfile = tokenizeToLines(source, "/repo/Dockerfile");
    expect(dockerfile).toEqual(tokenizeToLines(source, "Dockerfile"));
    expect(dockerfile?.flat().some((token) => token.style !== null)).toBe(true);
    expect(tokenizeToLines("const a = 1;", "/repo/source.ts")).toEqual(
      tokenizeToLines("const a = 1;", "ts"),
    );
    const diff = [{ type: "add" as const, content: "+FROM node:22" }];
    const highlighted = highlightDiffLines(diff, "/repo/Dockerfile");
    expect(highlighted[0].tokens).toEqual(dockerfile?.[0]);
  });
});
