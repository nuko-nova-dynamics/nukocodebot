import { describe, expect, it } from "vite-plus/test";

import {
  hasOwnerTokens,
  nukoOwnerTimeZone,
  ownerWords,
  renderOwnerText,
  SERVER_TIME_ZONE,
} from "./owner.ts";

const TEXT =
  "{{Owner}} decides. Ask {{owner}}; {{they}} {{verb:picks|pick}} it {{themselves}} in {{their}} chat, and {{Their}} brief is {{theirs}}. Tell {{them}} about {{owner's}} future {{owner-modifier}} turns. Keep {{body.id}} and {{body}}.";

describe("owner text", () => {
  it.each([
    [
      { name: "Julio", pronouns: "he" },
      "Julio decides. Ask Julio; he picks it himself in his chat, and His brief is his. Tell him about Julio's future Julio turns. Keep {{body.id}} and {{body}}.",
    ],
    [
      { name: "Maria", pronouns: "she" },
      "Maria decides. Ask Maria; she picks it herself in her chat, and Her brief is hers. Tell her about Maria's future Maria turns. Keep {{body.id}} and {{body}}.",
    ],
    [
      { name: "Alex", pronouns: "they" },
      "Alex decides. Ask Alex; they pick it themselves in their chat, and Their brief is theirs. Tell them about Alex's future Alex turns. Keep {{body.id}} and {{body}}.",
    ],
    [
      { name: "", pronouns: "he" },
      "The user decides. Ask the user; they pick it themselves in their chat, and Their brief is theirs. Tell them about the user's future user turns. Keep {{body.id}} and {{body}}.",
    ],
  ] as const)("renders for %o", (who, expected) => {
    expect(renderOwnerText(TEXT, who)).toBe(expected);
    expect(hasOwnerTokens(expected)).toBe(false);
  });

  it("starts a sentence with the capitalized name", () => {
    expect(ownerWords({ name: "", pronouns: "they" }).Possessive).toBe("The user's");
  });

  it("uses the configured time zone, else this machine's", () => {
    expect(nukoOwnerTimeZone({ name: "Alex", pronouns: "they", timeZone: "Europe/Madrid" })).toBe(
      "Europe/Madrid",
    );
    expect(nukoOwnerTimeZone({ name: "Alex", pronouns: "they" })).toBe(SERVER_TIME_ZONE);
    expect(nukoOwnerTimeZone({ name: "Alex", pronouns: "they", timeZone: "" })).toBe(
      SERVER_TIME_ZONE,
    );
    expect(nukoOwnerTimeZone({ name: "Alex", pronouns: "they", timeZone: "Not/AZone" })).toBe(
      SERVER_TIME_ZONE,
    );
    expect(nukoOwnerTimeZone({ name: "", pronouns: "they" })).toBe(SERVER_TIME_ZONE);
  });
});
