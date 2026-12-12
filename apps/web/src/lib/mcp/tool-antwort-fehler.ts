/** Fertige Fehlerantwort eines Werkzeugs: wird so ausgegeben, wie sie ist, mit isError. */
export class ToolAntwortFehler extends Error {
  constructor(readonly antwort: Record<string, unknown>) {
    super(String(antwort.message ?? antwort.error ?? "Tool error"));
    this.name = "ToolAntwortFehler";
  }
}
