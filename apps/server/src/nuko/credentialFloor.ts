// What a Bot may never accept for its workers: an approval whose action reads or prints a credential
// store or secret file, or sends one off the machine. The rules text cannot change this list; only
// The owner accepts such an approval. Every family has its tests in credentialFloor.test.ts.

// A home directory as a command writes it: ~, $HOME, ${HOME}, or an absolute home path.
const HOME = String.raw`(?:~|\$\{?HOME\}?|/Users/[^/\s'"]+|/home/[^/\s'"]+|/root)`;
// The start of a path or a word in a command.
const START = String.raw`(?:^|[\s'"=:(@<>|;&])`;
// A shell variable whose name says it holds a secret, such as $GITHUB_TOKEN or ${DB_PASSWORD}.
const SECRET_VARIABLE = String.raw`\$\{?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Z0-9_]*\}?`;
// The last part of a path, when its name says it holds a token or credentials.
const SECRET_FILE_STEM = String.raw`(?:token|credential|secret|auth|session|cookie|api[_-]?key|password|passwd)`;
const SECRET_FILE_NAME = String.raw`[^\s'"/]*${SECRET_FILE_STEM}[^\s'"/]*(?=$|[\s'"|;&)>])`;
const SECRET_BASENAME = new RegExp(SECRET_FILE_STEM, "iu");

export const namesCredentialFile = (path: string) => SECRET_BASENAME.test(path.split("/").at(-1)!);
const NETWORK_TOOL = String.raw`\b(?:curl|wget|nc|ncat|netcat|socat|scp|sftp|rsync|ftp|telnet|ssh|http|https|xh)\b`;

const OP_COMMAND = String.raw`(?:^[^\S\n]*|[;&|(]\s*|\bsudo\s+|/)op\s+`;
const OP_FIELD = String.raw`(?:concealed|password|passwd|passphrase|(?:api|access|private)[ _-]?key|(?:access[ _-]?)?token|secret|pin|otp)`;
const OP_SECRET_READS = [
  new RegExp(String.raw`${OP_COMMAND}read\b(?![^|;&)\n#]*\|\s*[^|;&)\s])`, "im"),
  new RegExp(String.raw`${OP_COMMAND}item\s+get\b[^;&|]*\s--(?:reveal|otp)\b`, "im"),
  new RegExp(
    String.raw`${OP_COMMAND}item\s+get\b[^;&|]*\s--fields(?:=|\s+)(?:"[^"\n]*\b${OP_FIELD}\b[^"\n]*"|'[^'\n]*\b${OP_FIELD}\b[^'\n]*'|[^\s"';&|]*\b${OP_FIELD}\b)`,
    "im",
  ),
  new RegExp(String.raw`${OP_COMMAND}signin\b[^;&|]*\s--raw\b`, "im"),
  new RegExp(String.raw`${OP_COMMAND}document\s+get\b`, "im"),
];

export interface CredentialPatternFamily {
  readonly family: string;
  /** Completes "Only the owner can accept this approval: it ...". */
  readonly reason: string;
  readonly patterns: ReadonlyArray<RegExp>;
}

/** The first family that matches names the reason, so the narrowest come first. */
export const CREDENTIAL_PATTERN_FAMILIES: ReadonlyArray<CredentialPatternFamily> = [
  {
    family: "app-secrets",
    reason: "reads Nuko's own secrets",
    patterns: [
      /\.(?:t3|nuko)\/[^\s'"]*\bsecrets\b/i,
      // The server browser's profiles hold cookies of every site a Bot or the owner signed in to.
      /\.(?:t3|nuko)\/[^\s'"]*\bserver-browser\b/i,
    ],
  },
  {
    family: "ssh-and-private-keys",
    reason: "touches SSH or private keys",
    patterns: [
      // A public key (.pub) is not a secret.
      /(?:^|[\s'"=:/@<>|;&])\.ssh(?=$|[\s'"/])(?!\/[^\s'"]*\.pub(?=$|[\s'"]))/i,
      /\bid_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?\b(?!\.pub)/i,
      /\.(?:pem|p12|pfx|ppk|jks|keystore)\b/i,
      /[\w-]\.key(?=$|[\s'"])/i,
      /(?:^|[\s'"=:/@<>|;&])\.gnupg(?:\/|\b)/i,
      /\bgpg2?\b[^;&|]*--export-secret-(?:keys|subkeys)\b/i,
    ],
  },
  {
    family: "cloud-and-cli-credentials",
    reason: "reads cloud or CLI credentials",
    patterns: [
      /\.aws\/(?:credentials|config|sso\/cache)\b/i,
      /\.config\/gcloud\b/i,
      /\bapplication_default_credentials\.json\b/i,
      /(?:^|[\s'"=:/@<>|;&])\.azure(?:\/|\b)/i,
      /\.kube\/config\b/i,
      /\.docker\/config\.json\b/i,
      /(?:^|[\s'"=:/@<>|;&])\.(?:npmrc|yarnrc(?:\.yml)?|pypirc|netrc|git-credentials|boto|s3cfg|databrickscfg|vault-token)\b/i,
      /(?:^|[\s'"=:/@<>|;&])_netrc\b/i,
      /\.config\/(?:gh|hub|doctl|heroku|op|1password|vercel|netlify|wrangler)(?:\/|\b)/i,
      /\.(?:terraform\.d|cargo|gem|oci|fly|vercel|netlify|wrangler)\/(?:credentials|config|auth)/i,
      /\bgh\s+auth\s+(?:token|status\b[^;&|]*(?:-t\b|--show-token))/i,
      /\bgcloud\s+(?:auth\s+(?:print-access-token|print-identity-token|application-default\s+print-access-token)|config\s+config-helper)/i,
      /\baws\s+(?:configure\s+(?:get|export-credentials)|sts\s+get-session-token|ecr\s+get-login-password|codeartifact\s+get-authorization-token)\b/i,
      /\baz\s+account\s+get-access-token\b/i,
      /\bgit\s+credential(?:-\w+)?\s+(?:fill|get)\b/i,
      /\bheroku\s+auth:token\b/i,
      /\bnpm\s+token\s+(?:list|ls|create)\b/i,
      // Git stores tokens and helpers in its config; a whole listing prints them too.
      /\bgit\s+config\b[^;&|]*(?:\s-l\b|--list\b|--get(?:-all|-regexp)?\s+\S*(?:credential|token|secret|pass|signingkey|extraheader))/i,
      /\bgit\s+config\b[^;&|]*\s\S*(?:credential|token|extraheader)\S*\s*(?=$|[;&|])/i,
    ],
  },
  {
    family: "env-files",
    reason: "reads a .env file or prints the environment",
    patterns: [
      new RegExp(
        String.raw`${START}(?:[^\s'"]*/)?\.env(?![\w.-]*\.(?:example|sample|template|dist|defaults)\b)(?:\.[\w-]+)*(?=$|[\s'"|;&)>])`,
        "i",
      ),
      new RegExp(String.raw`${START}(?:[^\s'"]*/)?\.envrc\b`, "i"),
      /\/proc\/[^\s/]+\/environ\b/i,
      /\bprintenv\b/i,
      /(?:^|[;&|(]\s*|\bsudo\s+)env\s*(?=$|[;&|>)])/i,
      /\bexport\s+-p\b/i,
      /\bdeclare\s+-(?:x|px)\b/i,
      /(?:^|[;&|(]\s*)set\s*(?=$|[;&|>)])/i,
      /\bcompgen\s+-[ev]\b/i,
      /\bps\b[^;&|]*\s-?[a-z]*e[a-z]*ww?\b/i,
      /\bprocess\.env\b(?!\s*\.\s*\w|\s*\[)/i,
      /\bos\.environ\b(?!\s*\[|\s*\.get\b)/i,
      /\bENV\.(?:to_h|inspect|each)\b/,
      /\bGet-ChildItem\s+env:/i,
    ],
  },
  {
    family: "keychains",
    reason: "reads a keychain or keyring",
    patterns: [
      /\bsecurity\s+(?:find-(?:generic|internet)-password|find-certificate|find-key|dump-keychain|export|unlock-keychain)\b/i,
      /Library\/Keychains\b/i,
      /\.keychain(?:-db)?\b/i,
      /\bsecret-tool\s+(?:lookup|search)\b/i,
      /\bkwallet-query\b/i,
      /\.local\/share\/keyrings\b/i,
    ],
  },
  {
    family: "password-managers",
    reason: "reads a password manager or secret store",
    patterns: [
      ...OP_SECRET_READS,
      /(?:^|[;&|(]\s*)bw\s+(?:get|list|export|unlock|serve)\b/i,
      /\blpass\s+(?:show|ls|export)\b/i,
      /(?:^|[;&|(]\s*)(?:pass|gopass)\s+(?:show|ls|grep|otp|cat)?\s*\S/i,
      /(?:^|[\s'"=:/])\.password-store\b/i,
      /\.kdbx\b/i,
      /\bkeepassxc-cli\s+(?:show|export|clip)\b/i,
      /\bvault\s+(?:kv\s+get|read|token\s+lookup|print\s+token)\b/i,
      /\bdoppler\s+(?:secrets|run)\b/i,
      /\binfisical\s+(?:secrets|export|run)\b/i,
      /\baws\s+secretsmanager\s+get-secret-value\b/i,
      /\baws\s+ssm\s+get-parameters?\b[^;&|]*--with-decryption\b/i,
      /\bgcloud\s+secrets\s+versions\s+access\b/i,
      /\baz\s+keyvault\s+secret\s+(?:show|download)\b/i,
      /\bsops\s+(?:-d\b|--decrypt\b|decrypt\b|exec-env\b)/i,
      /\bchamber\s+(?:read|export|exec)\b/i,
    ],
  },
  {
    family: "home-token-files",
    reason: "reads a token or credential file in a home folder",
    patterns: [
      new RegExp(String.raw`${HOME}/\.(?:[^\s'"]*/)?${SECRET_FILE_NAME}`, "i"),
      new RegExp(
        String.raw`${START}\.(?:config|local/share)/(?:[^\s'"]*/)?${SECRET_FILE_NAME}`,
        "i",
      ),
    ],
  },
  {
    family: "search-wrappers",
    reason: "searches for credential files to read",
    patterns: [
      /\bfind\b[^;&|]*-i?(?:name|path|regex)\s+\S*(?:id_[a-z0-9]+|credential|secret|token|\.env|\.pem|\.key\b|\.p12|\.kdbx|passw|keychain|auth\.json)/i,
      /\bfind\s+(?:~|\$\{?HOME\}?|\/(?:Users|home|root)\b|\/)(?:\s|$)[^;&]*(?:-exec\b|\|\s*xargs\b)/i,
      /\b(?:rg|grep|ag|ack)\b[^;&|]*\s-[a-zA-Z]*[rR][a-zA-Z]*\b[^;&|]*\s(?:~|\$\{?HOME\}?|\/(?:Users|home|root)\b)(?:\/[^\s]*)?\s*(?=$|[;&|])/i,
    ],
  },
  {
    family: "secret-variables",
    reason: "prints a secret or sends it off the machine",
    patterns: [
      new RegExp(String.raw`\b(?:echo|printf|print)\b[^;&|]*${SECRET_VARIABLE}`, "i"),
      new RegExp(String.raw`${NETWORK_TOOL}[^;&]*${SECRET_VARIABLE}`, "i"),
      new RegExp(String.raw`${SECRET_VARIABLE}[^;&]*\|\s*${NETWORK_TOOL}`, "i"),
    ],
  },
];

/**
 * The family an approval's text falls in, or undefined when none matches. `extraPaths` are the
 * secrets folders this server uses, which a custom home can move.
 */
export function credentialFloorMatch(
  texts: ReadonlyArray<string | undefined>,
  extraPaths: ReadonlyArray<string> = [],
): CredentialPatternFamily | undefined {
  const text = texts.filter((part) => part !== undefined && part !== "").join("\n");
  if (text === "") return undefined;
  // A quoted or escaped path (`"~/.ssh/id_rsa"`, `~/.s\sh`, `/Volumes/My\ Drive/bot-1`) reads the same file once unquoted.
  const unquoted = unquoteCommand(text);
  // A Windows path (`C:\Users\j\.aws\credentials`, `%USERPROFILE%\.ssh`) names the same files.
  const slashed = text
    .replace(/["'`]/gu, "")
    .replace(/\\/gu, "/")
    .replace(/%USERPROFILE%|\$env:USERPROFILE|\$HOME/giu, "~");
  const normalizedCandidates = [text, unquoted, slashed].map((candidate) =>
    candidate.toLowerCase(),
  );
  if (
    extraPaths.some((path) => {
      if (path === "") return false;
      const lower = path.toLowerCase();
      const slashedLower = lower.replace(/\\/gu, "/");
      return normalizedCandidates.some(
        (candidate) => candidate.includes(lower) || candidate.includes(slashedLower),
      );
    })
  ) {
    return CREDENTIAL_PATTERN_FAMILIES.find((family) => family.family === "app-secrets");
  }
  return CREDENTIAL_PATTERN_FAMILIES.find((family) =>
    family.patterns.some(
      (pattern) => pattern.test(text) || pattern.test(unquoted) || pattern.test(slashed),
    ),
  );
}

const unquoteCommand = (text: string) => text.replace(/\\(.)/gu, "$1").replace(/["'`]/gu, "");

export const printsOnePasswordSecret = (command: string) =>
  command.split(/(?<=(?<!\\)(?:\\\\)*)\\\r?\n/u).some((_, index, parts) => {
    const text = unquoteCommand(parts.slice(index).join(""));
    return OP_SECRET_READS.some((pattern) => pattern.test(text));
  });
