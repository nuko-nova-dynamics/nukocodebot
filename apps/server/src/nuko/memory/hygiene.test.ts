import { expect, it } from "@effect/vitest";

import {
  expiryFromText,
  formatWithUntil,
  isoDayEndMs,
  nearDuplicate,
  staleness,
} from "./hygiene.ts";

const now = Date.parse("2026-11-30T12:00:00Z");

it("treats two wordings of one fact as one, and two different facts as two", () => {
  expect(
    nearDuplicate(
      "Julio put a hold on Acme invoices until Monday.",
      "julio put a hold on the Acme invoices until Monday (true since 2026-11-28)",
    ),
  ).toBe(true);
  expect(
    nearDuplicate(
      "Julio put a hold on Acme invoices until Monday.",
      "Julio put a hold on Acme invoices until Tuesday.",
    ),
  ).toBe(false);
  expect(nearDuplicate("Acme first", "Acme second")).toBe(false);
  for (const negative of ["-500 USD", "−500 USD", "minus 500 USD"]) {
    expect(nearDuplicate(`Acme balance is ${negative}.`, "Acme balance is 500 USD.")).toBe(false);
  }
  expect(
    nearDuplicate("“-500 USD was reserved for Acme.”", "-500 USD was reserved for Acme."),
  ).toBe(true);
  expect(nearDuplicate("Skip PRs labeled “-1”.", "Skip PRs labeled “minus 1”.")).toBe(false);
  expect(nearDuplicate("“Don’t deploy on Fridays.”", "Don't deploy on Fridays.")).toBe(true);
  expect(nearDuplicate("Deploy artifacts to ./dist.", "Deploy artifacts to /dist.")).toBe(false);
  expect(nearDuplicate("Acme balance is -$500.", "Acme balance is $500.")).toBe(false);
  expect(nearDuplicate("Acme invoice total is 500 USD.", "Acme invoice total is 1,500 USD.")).toBe(
    false,
  );
  expect(nearDuplicate("Acme invoice total is 15 USD.", "Acme invoice total is 1.5 USD.")).toBe(
    false,
  );
  expect(nearDuplicate("Acme invoice total is $500.", "Acme invoice total is €500.")).toBe(false);
  for (const [a, b] of [
    ["Deploy only when the replica count is > 3.", "Deploy only when the replica count is < 3."],
    ["The Acme discount is 50%.", "The Acme discount is 50."],
    ["Retry when the error rate is >= 2.", "Retry when the error rate is <= 2."],
    ["Retry when the exit code != 0.", "Retry when the exit code = 0."],
  ]) {
    expect(nearDuplicate(a ?? "", b ?? "")).toBe(false);
  }
  expect(nearDuplicate("Deploy to `staging` first.", "Deploy to staging first.")).toBe(true);
  expect(
    nearDuplicate(
      "Never check in `*.env` or `*.pem` files.",
      "Never check in `.env` or `.pem` files.",
    ),
  ).toBe(false);
  expect(nearDuplicate("Never check in `.env` files.", "Never check in `*.env` files.")).toBe(
    false,
  );
  expect(
    nearDuplicate(
      "Archive files matched by release* backup*",
      "Archive files matched by release *backup*",
    ),
  ).toBe(false);
  for (const [a, b] of [
    [
      "Archive `release*` logs after each deployment.",
      "Archive `release* backup*` logs after each deployment.",
    ],
    [
      "Skip deployment for PRs labeled `don't merge`.",
      "Skip deployment for PRs labeled `do not merge`.",
    ],
  ]) {
    expect(nearDuplicate(a ?? "", b ?? "")).toBe(false);
  }
  expect(
    nearDuplicate("“-500 USD was reserved for Acme.”", "-500 USD was reserved for Acme."),
  ).toBe(true);
  // A dash with a space after it is a separator or a list marker, not a sign.
  expect(nearDuplicate("Quotes run 500 - 600 USD.", "Quotes run 500 600 USD.")).toBe(true);
  expect(nearDuplicate("- 500 USD reserved for Acme.", "500 USD reserved for Acme.")).toBe(true);
  expect(
    nearDuplicate("The production approval rule is on.", "The production approval rule is off."),
  ).toBe(false);
  expect(
    nearDuplicate("Deploy staging before production.", "Deploy production before staging."),
  ).toBe(false);
  expect(
    nearDuplicate(
      "Production requires approval from Alice or Bob.",
      "Production requires approval from Alice and Bob.",
    ),
  ).toBe(false);
  expect(
    nearDuplicate(
      "Production requires approval from Alice.",
      "Production requires approval from Alice and Bob.",
    ),
  ).toBe(false);
  expect(
    nearDuplicate("The Acme invoice hold is active.", "The Acme invoice hold isn't active."),
  ).toBe(false);
});

it("does not treat Spanish negation as an optional memory word", () => {
  const positive = "Ana recibe avisos del informe los viernes.";
  expect(
    nearDuplicate(positive, "ANA recibe avisos del informe los viernes (true since 2026-12-01)"),
  ).toBe(true);
  for (const negation of ["nunca", "jamás"]) {
    const negative = `Ana ${negation} recibe avisos del informe los viernes.`;
    expect(nearDuplicate(positive, negative), negation).toBe(false);
    expect(nearDuplicate(negative, positive), negation).toBe(false);
    expect(
      nearDuplicate(
        negative,
        `Ana ${negation.toUpperCase()} recibe avisos del informe los viernes`,
      ),
      negation,
    ).toBe(true);
  }
});

it("marks a fact that ended, and a status said more than a day ago", () => {
  const status = "Deletion of the staging cluster is running.";
  expect(staleness({ text: "The deploy target is Fly.", ended: "2026-11-20T00:00:00Z" }, now)).toBe(
    "ended",
  );
  expect(staleness({ text: status, said: "2026-11-29T06:00:00Z" }, now)).toBe("old status");
  for (const text of [
    "The staging deletion is in flight.",
    "The staging deletion is waiting on approval.",
  ]) {
    expect(staleness({ text, said: "2026-11-29T06:00:00Z" }, now)).toBe("old status");
  }
  expect(staleness({ text: status, said: "2026-11-30T06:00:00Z" }, now)).toBeUndefined();
  expect(staleness({ text: status }, now)).toBeUndefined();
  for (const text of [
    "Acme deploys on Thursdays.",
    "Julio currently prefers Spanish replies.",
    "Production is running PostgreSQL 16.",
    "The deploy worker is running on Linux.",
    "Build jobs are queued on Redis.",
  ]) {
    expect(staleness({ text, said: "2026-10-01T00:00:00Z" }, now)).toBeUndefined();
  }
});

it("handles temporary fact expiry tags without breaking duplicate detection", () => {
  expect(isoDayEndMs("2026-11-29")).toBe(Date.parse("2026-11-30T12:00:00Z"));
  expect(isoDayEndMs("2026-02-30")).toBeUndefined();
  expect(formatWithUntil("Freeze deploys.", "2026-12-10")).toBe(
    "Freeze deploys. (until 2026-12-10)",
  );
  expect(formatWithUntil("Freeze deploys. (until 2026-12-10)", "2026-12-10")).toBe(
    "Freeze deploys. (until 2026-12-10)",
  );
  expect(formatWithUntil("Freeze deploys.", "2026-02-30")).toBeUndefined();
  expect(expiryFromText("Freeze deploys (until 2026-11-29)")).toBe(
    Date.parse("2026-11-30T12:00:00Z"),
  );
  expect(staleness({ text: "Freeze deploys (until 2026-11-29)" }, now)).toBe("ended");
  // Ordinary parenthetical dates in the body are not treated as an expiry suffix.
  expect(staleness({ text: "Freeze deploys (ends 2026-11-29) for billing" }, now)).toBeUndefined();
  expect(
    staleness({ text: "Freeze deploys", expiresAtMs: Date.parse("2026-11-30T12:00:00Z") }, now),
  ).toBe("ended");
  expect(staleness({ text: "Freeze deploys (until 2026-11-30)" }, now)).toBeUndefined();
  expect(nearDuplicate("Freeze deploys (until 2026-12-10).", "Freeze deploys.")).toBe(true);
});
