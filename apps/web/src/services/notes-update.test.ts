import { describe, expect, it, vi } from "vitest";

const gesetzt: Record<string, unknown>[] = [];
vi.mock("@/db", () => ({
  db: {
    update: () => ({
      set: (werte: Record<string, unknown>) => {
        gesetzt.push(werte);
        return { where: () => ({ returning: async () => [] }) };
      },
    }),
  },
}));

import { updateNote } from "./notes";

describe("updateNote", () => {
  it("schreibt nur Titel und Inhalt, nie Datensatz, Quelle oder Verfasser", async () => {
    await updateNote("n1", { title: "T", content: "C", recordId: "fremd", source: "mensch", authorName: "Chef", createdBy: "u9" } as never);
    expect(Object.keys(gesetzt[0]).sort()).toEqual(["content", "title", "updatedAt"]);
  });
});
