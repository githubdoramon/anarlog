import type { Store } from "~/store/tinybase/store/main";

export function splitEmails(value: unknown): string[] {
  return typeof value === "string"
    ? value
        .toLowerCase()
        .split(",")
        .map((email) => email.trim())
        .filter(Boolean)
    : [];
}

export function buildHumansByEmailIndex(
  store: Pick<Store, "forEachRow" | "getRow">,
): Map<string, string> {
  const primary = new Map<string, string>();
  const resolved = new Map<string, string>();
  store.forEachRow("humans", (humanId, _forEachCell) => {
    const human = store.getRow("humans", humanId);
    for (const email of splitEmails(human.email)) primary.set(email, humanId);
    for (const email of splitEmails(human.resolved_emails))
      resolved.set(email, humanId);
  });
  // A resolved Digital Brain identity takes precedence over older per-email rows.
  return new Map([...primary, ...resolved]);
}
