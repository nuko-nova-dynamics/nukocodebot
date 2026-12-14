import { expect, it } from "@effect/vitest";

import {
  clipMemoryText,
  expiryFromText,
  factWords,
  formatWithUntil,
  isoDayEndMs,
  nearDuplicate,
  sameFact,
  sameWording,
  staleness,
  stalenessDeadlineMs,
} from "./hygiene.ts";

const now = Date.parse("2026-11-30T12:00:00Z");

it("nearDuplicate and sameFact match paraphrases while preserving meaning-changing tokens", () => {
  const equivalent: ReadonlyArray<readonly [string, string]> = [
    [
      "Alex put a hold on Acme invoices until Monday.",
      "alex put a hold on the Acme invoices until Monday (true since 2026-11-28)",
    ],
    ["“-500 USD was reserved for Acme.”", "-500 USD was reserved for Acme."],
    ["“Don’t deploy on Fridays.”", "Don't deploy on Fridays."],
    ["Deploy to `staging` first.", "Deploy to staging first."],
    ["Quotes run 500 - 600 USD.", "Quotes run 500 600 USD."],
    ["- 500 USD reserved for Acme.", "500 USD reserved for Acme."],
    ["Freeze deploys (until 2026-12-10).", "Freeze deploys."],
    [
      "Ana envía cada informe mensual al cliente.",
      "Ana efectivamente envía cada informe mensual al cliente.",
    ],
  ];
  for (const [a, b] of equivalent) {
    expect(nearDuplicate(a, b), `${a} == ${b}`).toBe(true);
    expect(nearDuplicate(b, a), `${b} == ${a}`).toBe(true);
  }

  const distinct: ReadonlyArray<readonly [string, string]> = [
    [
      "Alex put a hold on Acme invoices until Monday.",
      "Alex put a hold on Acme invoices until Tuesday.",
    ],
    ["Acme balance is -500 USD.", "Acme balance is 500 USD."],
    ["Acme balance is −500 USD.", "Acme balance is 500 USD."],
    ["Acme balance is minus 500 USD.", "Acme balance is 500 USD."],
    ["Acme balance is -$500.", "Acme balance is $500."],
    ["Skip PRs labeled “-1”.", "Skip PRs labeled “minus 1”."],
    ["Deploy artifacts to ./dist.", "Deploy artifacts to /dist."],
    ["Acme invoice total is 500 USD.", "Acme invoice total is 1,500 USD."],
    ["Acme invoice total is 15 USD.", "Acme invoice total is 1.5 USD."],
    ["Acme invoice total is $500.", "Acme invoice total is €500."],
    ["Deploy only when the replica count is > 3.", "Deploy only when the replica count is < 3."],
    ["The Acme discount is 50%.", "The Acme discount is 50."],
    ["Retry when the error rate is >= 2.", "Retry when the error rate is <= 2."],
    ["Retry when the exit code != 0.", "Retry when the exit code = 0."],
    ["Never check in `*.env` or `*.pem` files.", "Never check in `.env` or `.pem` files."],
    ["Archive files matched by release* backup*", "Archive files matched by release *backup*"],
    [
      "Archive `release*` logs after each deployment.",
      "Archive `release* backup*` logs after each deployment.",
    ],
    [
      "Skip deployment for PRs labeled `don't merge`.",
      "Skip deployment for PRs labeled `do not merge`.",
    ],
    ["The production approval rule is on.", "The production approval rule is off."],
    ["Deploy staging before production.", "Deploy production before staging."],
    [
      "Production requires approval from Alice or Bob.",
      "Production requires approval from Alice and Bob.",
    ],
    [
      "Production requires approval from Alice.",
      "Production requires approval from Alice and Bob.",
    ],
    ["The Acme invoice hold is active.", "The Acme invoice hold isn't active."],
    [
      "Ana recibe avisos del informe los viernes.",
      "Ana nunca recibe avisos del informe los viernes.",
    ],
    [
      "Ana recibe avisos del informe los viernes.",
      "Ana jamás recibe avisos del informe los viernes.",
    ],
  ];
  for (const [a, b] of distinct) {
    expect(nearDuplicate(a, b), `${a} != ${b}`).toBe(false);
    expect(nearDuplicate(b, a), `${b} != ${a}`).toBe(false);
  }

  // Recall mode preserves Spanish restrictions (sin/solo/sólo) and case in absolute POSIX paths,
  // while ordinary write/expiry matching remains case-insensitive and allows legacy paraphrases.
  const baseEs = "Ana envía cada informe mensual al cliente.";
  for (const restricted of [
    "Ana envía cada informe mensual al cliente sin adjuntos.",
    "Ana envía cada informe mensual solo al cliente.",
    "Ana envía cada informe mensual sólo al cliente.",
  ]) {
    expect(
      sameFact(factWords(baseEs, "casefulPaths"), factWords(restricted, "casefulPaths"), "recall"),
    ).toBe(false);
    expect(
      sameFact(factWords(restricted, "casefulPaths"), factWords(baseEs, "casefulPaths"), "recall"),
    ).toBe(false);
    expect(nearDuplicate(baseEs, restricted)).toBe(true);
    expect(nearDuplicate(restricted, restricted.toUpperCase())).toBe(true);
  }

  const upperPath = "Keep the staging runbook at `/fixture/Nuko/Runbook.md`.";
  const lowerPath = "Keep the staging runbook at `/fixture/Nuko/runbook.md`.";
  expect(
    sameFact(factWords(upperPath, "casefulPaths"), factWords(lowerPath, "casefulPaths"), "recall"),
  ).toBe(false);
  expect(
    sameFact(
      factWords(upperPath, "casefulPaths"),
      factWords(upperPath.replace("Keep", "KEEP"), "casefulPaths"),
      "recall",
    ),
  ).toBe(true);
  expect(nearDuplicate(upperPath, lowerPath)).toBe(true);
  expect(sameWording(upperPath, lowerPath)).toBe(true);
  for (const [a, b] of [
    ["Review ./docs/Guide.md first.", "Review ./docs/guide.md first."],
    ["See https://EXAMPLE.test/Ops first.", "See https://example.test/ops first."],
    ["Use /Help from the app.", "Use /help from the app."],
    ["Review //HOST/Docs now.", "Review //host/docs now."],
  ] as const) {
    expect(sameFact(factWords(a, "casefulPaths"), factWords(b, "casefulPaths"), "recall"), a).toBe(
      true,
    );
  }
});

it("marks ended facts, temporary expiries, and 24h WIP statuses while keeping durable facts", () => {
  const oldSaid = "2026-11-29T06:00:00Z";
  const freshSaid = "2026-11-30T06:00:00Z";
  expect(staleness({ text: "The deploy target is Fly.", ended: "2026-11-20T00:00:00Z" }, now)).toBe(
    "ended",
  );

  for (const wip of [
    "Deletion of the staging cluster is running.",
    "The staging deletion is in flight.",
    "The staging deletion is waiting on approval.",
    "The Training orchestrator owns the setup of Cloudflare Spectrum for live ingest, which is not yet set up and costs $1 per GB with no usage included.",
    "Spectrum for live ingest isn't set up yet.",
    "live.church.example.com is not live yet.",
    "Cloudflare Pro has not yet been purchased.",
    "[Scope: service=Cloudflare; account=Acme] The migration is running.",
    "The migration is running. | When: 2026-10-01",
    "La migración sigue en curso.",
    "Estado de la transferencia: En curso.",
  ]) {
    expect(staleness({ text: wip, said: oldSaid }, now), wip).toBe("old status");
    expect(staleness({ text: wip, said: freshSaid }, now), wip).toBeUndefined();
    expect(staleness({ text: wip }, now), wip).toBeUndefined();
  }

  for (const durable of [
    "Acme deploys on Thursdays.",
    "Production is running PostgreSQL 16.",
    "The deploy worker is running on Linux.",
    "Build jobs are queued on Redis.",
    "The Acme invoice hold isn't active.",
    "Worker church-media-server-sandbox will not handle live ingest.",
    "If Cloudflare Spectrum is not yet set up, use the fallback.",
    "Use the fallback if Cloudflare Spectrum is not yet set up.",
    "Always check whether the staging migration is still running.",
    "Is Cloudflare Spectrum not yet set up?",
    "Cloudflare Pro was purchased yesterday. Cloudflare Spectrum is not yet deployed.",
    "Cloudflare Pro was purchased yesterday; Cloudflare Spectrum is not yet deployed.",
    "Si hay problemas, la migración sigue en curso.",
    "«La migración sigue en curso.»",
  ]) {
    expect(
      staleness({ text: durable, said: "2026-10-01T00:00:00Z" }, now),
      durable,
    ).toBeUndefined();
    expect(stalenessDeadlineMs({ text: durable, said: oldSaid }), durable).toBeUndefined();
  }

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
  expect(staleness({ text: "Freeze deploys (ends 2026-11-29) for billing" }, now)).toBeUndefined();
  expect(staleness({ text: "Freeze deploys", expiresAtMs: now }, now)).toBe("ended");
  expect(staleness({ text: "Freeze deploys (until 2026-11-30)" }, now)).toBeUndefined();
});

it("clips retained memory text within budget without splitting surrogate pairs", () => {
  expect(clipMemoryText("abc", 0)).toBe("");
  expect(clipMemoryText("abc😀", 5)).toBe("abc😀");
  expect(clipMemoryText("abc😀x", 5)).toBe("abc…");
  expect(clipMemoryText("ab😀xy", 5)).toBe("ab😀…");
  expect(clipMemoryText("abcdef", 5)).toBe("abcd…");
  expect(clipMemoryText("short 😀", 20)).toBe("short 😀");
});
