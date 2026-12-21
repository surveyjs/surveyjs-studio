import { hashCredential, lastFour } from "../../credentials/format.js";
import { isGuid } from "../../providers/azure-legacy/mapping.js";
import type { LegacyUserRow } from "../../providers/azure-legacy/rows.js";
import type { KeyRec, PersonRec } from "../records.js";
import type { Report } from "./report.js";
import { storedText, textWithoutNul } from "./text.js";

/** The email as compared and stored: trimmed, lower-case, U+0000 as U+FFFD. */
const emailOf = (email: string | null): string => storedText((email ?? "").trim().toLowerCase());

/**
 * The profiles to pre-create (ADR 0043 point 6) for the people the copied data names (`named`,
 * lower-case ids), and their legacy access keys. No email, an `@invalid` email, or an email equal
 * to another legacy user's after lower-casing (any user's, named or not, so the decision never
 * depends on who else a run names, or in what order): no rows, listed in the report by id (the
 * data keeps the id). Never an admin; nobody gets a password.
 */
export function mapPeople(
  rows: readonly (LegacyUserRow & { accesskey: string | null })[],
  named: ReadonlySet<string>,
  runStart: string,
  report: Report,
): { people: PersonRec[]; keys: KeyRec[] } {
  const candidates: { id: string; email: string; row: (typeof rows)[number] }[] = [];
  for (const row of rows) {
    const id = row.id.toLowerCase();
    if (!named.has(id)) continue;
    if (!isGuid(row.id)) {
      report.skip("person", { userId: id }, "the id is not a GUID");
      continue;
    }
    const email = emailOf(row.email);
    if (email === "" || email.endsWith("@invalid")) {
      report.note("person_without_email", { userId: id });
      continue;
    }
    candidates.push({ id, email, row });
  }

  const byEmail = new Map<string, number>();
  for (const row of rows) {
    const email = emailOf(row.email);
    if (email !== "") byEmail.set(email, (byEmail.get(email) ?? 0) + 1);
  }

  const people: PersonRec[] = [];
  const keys: KeyRec[] = [];
  for (const { id, email, row } of candidates) {
    if ((byEmail.get(email) ?? 0) > 1) {
      report.note("person_email_conflict", { userId: id });
      continue;
    }
    const ids = { userId: id };
    if (row.email !== null && row.email.includes("\u0000")) report.note("nul_replaced", ids);
    people.push({
      id,
      email,
      displayName: row.displayname?.trim() ? textWithoutNul(row.displayname, ids, report) : email,
      siteBlocked: row.blocked === 1,
      createdAt: runStart,
    });
    const key = row.accesskey;
    if (key !== null && key.trim() !== "") {
      keys.push({
        userId: id,
        keyHash: hashCredential(key, "legacy-key"),
        lastFour: lastFour(key.toLowerCase()),
        createdAt: runStart,
      });
    }
  }
  return { people, keys };
}
