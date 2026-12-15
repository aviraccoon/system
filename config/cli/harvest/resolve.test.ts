import { describe, expect, test } from "bun:test";
import { type Candidate, formatCandidates, matchOne } from "./resolve";

const items: Candidate[] = [
  { id: 1, name: "Acme Website", code: "AW", client: "Acme Corp" },
  { id: 2, name: "Acme Redesign", code: "AR", client: "Acme Corp" },
  { id: 3, name: "Internal Admin", code: null, client: null },
  { id: 4, name: "998", code: null, client: null },
];
const acme = items[0] as Candidate;
const redesign = items[1] as Candidate;

describe("matchOne", () => {
  test("exact name wins", () => {
    expect(matchOne("acme website", items)).toEqual({ kind: "match", item: acme });
  });

  test("code match", () => {
    expect(matchOne("AW", items)).toEqual({ kind: "match", item: acme });
  });

  test("client name match", () => {
    const r = matchOne("internal admin", items);
    expect(r.kind).toBe("match");
  });

  test("substring unique", () => {
    expect(matchOne("redesign", items)).toEqual({ kind: "match", item: redesign });
  });

  test("ambiguous at a tier lists candidates", () => {
    const r = matchOne("acme", items);
    if (r.kind !== "ambiguous") throw new Error(`expected ambiguous, got ${r.kind}`);
    expect(r.candidates).toHaveLength(2);
    expect(formatCandidates(r.candidates)).toContain("  1  Acme Corp / Acme Website (AW)");
  });

  test("numeric query matches by id only, no name fallback", () => {
    expect(matchOne("2", items)).toEqual({ kind: "match", item: redesign });
    // id 99 is absent; the name tier would start-with-match "998", so this
    // none proves numeric queries never fall back to name matching.
    expect(matchOne("99", items).kind).toBe("none");
  });

  test("separator-insensitive", () => {
    expect(matchOne("acme_website", items)).toEqual({ kind: "match", item: acme });
  });

  test("client-qualified name from the projects list resolves", () => {
    // Both projects share a client; the project part decides.
    expect(matchOne("acme corp / acme website", items)).toEqual({ kind: "match", item: acme });
    expect(matchOne("Acme Corp/Acme_Redesign", items)).toEqual({ kind: "match", item: redesign });
  });

  test("names may contain slashes; spacing around them is ignored", () => {
    const slashed: Candidate[] = [
      { id: 5, name: "Pro/ject Name", code: null, client: "Acme Corp" },
      { id: 6, name: "B / C", code: null, client: "A / B" },
    ];
    expect(matchOne("Pro/ject Name", slashed)).toEqual({ kind: "match", item: slashed[0] });
    expect(matchOne("Pro/ject/Name", slashed).kind).toBe("none");
    expect(matchOne("B/C", slashed)).toEqual({ kind: "match", item: slashed[1] });
    expect(matchOne("Acme Corp / Pro/ject Name", slashed)).toEqual({ kind: "match", item: slashed[0] });
    expect(matchOne("A / B / B / C", slashed)).toEqual({ kind: "match", item: slashed[1] });
  });

  test("a slashless query keeps plain-name precedence", () => {
    const collision: Candidate[] = [
      { id: 7, name: "Website", code: null, client: "Acme" },
      { id: 8, name: "Acme Website Redesign", code: null, client: null },
    ];
    expect(matchOne("Acme Website", collision)).toEqual({ kind: "match", item: collision[1] });
    expect(matchOne("Acme / Website", collision)).toEqual({ kind: "match", item: collision[0] });
  });

  test("a separator at the client's edge normalizes like the query", () => {
    const dotted: Candidate[] = [{ id: 9, name: "Website", code: null, client: "Acme Inc." }];
    expect(matchOne("Acme Inc. / Website", dotted)).toEqual({ kind: "match", item: dotted[0] });
    const nearDuplicate: Candidate[] = [
      { id: 9, name: "Website", code: null, client: "Acme Inc." },
      { id: 10, name: "Website", code: null, client: "Acme Inc" },
    ];
    expect(matchOne("Acme Inc. / Website", nearDuplicate).kind).toBe("ambiguous");
  });

  test("miss", () => {
    expect(matchOne("zzz", items).kind).toBe("none");
    expect(matchOne("", items).kind).toBe("none");
  });
});
