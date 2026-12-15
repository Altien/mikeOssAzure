import { describe, expect, it } from "vitest";

import { isTextDocumentFilename, resolveDocumentViewType } from "./documentViewType";

describe("isTextDocumentFilename", () => {
  it.each([
    ["Deal.eml.md", true],
    ["notes.TXT", true],
    ["data.json", true],
    ["Deal.eml", false],
    ["contract.pdf", false],
    ["md", false],
    [null, false],
  ] as const)("treats %s as text: %s", (filename, expected) => {
    expect(isTextDocumentFilename(filename)).toBe(expected);
  });
});

describe("resolveDocumentViewType", () => {
  it.each([
    ["contract.docx", null, "docx"],
    ["contract.doc", null, "pdf"],
    ["contract.docx", "doc", "pdf"],
    ["contract.doc", "docx", "docx"],
    ["model.xlsx", null, "spreadsheet"],
    ["model.xlsm", null, "spreadsheet"],
    ["model.xls", null, "spreadsheet"],
    ["filing.pdf", null, "pdf"],
    ["deck.pptx", null, "pdf"],
    ["unknown.bin", null, "pdf"],
    [null, "spreadsheet", "spreadsheet"],
    [null, "application/vnd.ms-excel", "spreadsheet"],
    [null, "application/msword", "pdf"],
    [
      null,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "docx",
    ],
    [
      null,
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "pdf",
    ],
    [null, "application/pdf", "pdf"],
  ] as const)(
    "resolves filename %s and file type %s to %s",
    (filename, fileType, expected) => {
      expect(resolveDocumentViewType({ filename, fileType })).toBe(expected);
    },
  );

});
