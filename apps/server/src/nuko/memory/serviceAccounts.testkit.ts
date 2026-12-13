import { SERVICE_ACCOUNTS_NOTE_SLUG } from "../serviceAccounts.ts";

/** Machine names an owner with several machines saves in `nukoKnownMachines`. */
export const TEST_KNOWN_MACHINES: ReadonlyArray<string> = [
  "laptop",
  "build-box",
  "model-box",
  "home-server",
  "spare-box",
  "old laptop",
];

/** A filled-in `service-accounts` note: two accounts on the laptop, each in its own browser. */
export const TEST_SERVICE_ACCOUNTS_BODY = `# Service Accounts and Browsers

Check this shared list before any browser or desktop work, and update it with \`t3_bot_note_write\` (\`slug: "${SERVICE_ACCOUNTS_NOTE_SLUG}"\`) when the owner corrects a mapping. Keep one row per service/account with columns: Service | Account | Machine | Browser / Profile | Notes. Never store secrets or credentials here.

| Service | Account | Machine | Browser / Profile | Notes |
| --- | --- | --- | --- | --- |
| Clerk | Example Studio (ES) | laptop | Ardia | Example Church app; ops@ Chrome is not signed in to dashboard.clerk.com (Alex, Dec 7, 2026). |
| Google, YouTube, Gmail | ops@example.com | laptop | ops@ Chrome profile | Match by extensionInstanceId and its ops@ Gmail tab; never select by a bare browser ID. |
`;
