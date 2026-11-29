const CHAT_TIMEOUT_MS = 30_000;

export type Contact = {
  readonly since: number;
  readonly revision: number;
  readonly state: "checking" | "reachable" | "unreachable" | "rejected";
  readonly reason: string | null;
};

export type Probe =
  | { readonly state: "reachable" | "unreachable" }
  | { readonly state: "rejected"; readonly reason: string };

export const initialContact = (now: number): Contact => ({
  since: now,
  revision: 0,
  state: "checking",
  reason: null,
});

export const heardHome = (contact: Contact, now: number): Contact => ({
  since: now,
  revision: contact.revision + 1,
  state: "reachable",
  reason: null,
});

export function applyProbe(contact: Contact, revision: number, probe: Probe, now: number): Contact {
  if (probe.state === "reachable") return heardHome(contact, now);
  if (contact.revision !== revision) return contact;
  if (probe.state === "rejected")
    return { ...contact, since: now, state: "rejected", reason: probe.reason };
  if (contact.state === "rejected") return contact;
  return { ...contact, state: "unreachable", reason: null };
}

export const canAnswerFromStandby = (contact: Contact, now: number) =>
  contact.state === "unreachable" && now - contact.since >= CHAT_TIMEOUT_MS;
