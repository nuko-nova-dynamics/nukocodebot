import type { ApprovalAction, ApprovalItem } from "./approvalClassifier.ts";
import { commandParts, readCommandPart, stripUnquotedShellComments } from "./approvalCommand.ts";
import { ownerWords, renderOwnerText } from "./owner.ts";

export interface ExternalTarget {
  readonly kind: "host" | "email";
  readonly value: string;
}

const ANY_SCHEME_URL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>`]+/gu;
const HAS_LEADING_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u;
const SINGLE_SLASH_SCHEME_URL = /^([a-zA-Z][a-zA-Z0-9+-]+):[/\\]+(.+)$/u;
const SPECIAL_NOSLASH_SCHEME_URL = /^(https?|ftps?|wss?):(?![/\\\d])(.+)$/iu;
const URL_GLOB_CHARS = /[{}[\]]/u;
const MAILTO_PATTERN = /\bmailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/giu;
const SCP_HOST_PATTERN =
  /^(?:[a-zA-Z0-9._%+-]+@)([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):(?!\/\/)/u;
const SCP_BARE_HOST_PATTERN = /^([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):(?!\/\/)/u;
const SCP_IPV6_HOST_PATTERN = /^(?:[a-zA-Z0-9._%+-]+@)?\[([0-9a-fA-F:]+)\]:(?!\/\/)/u;
const SCP_BARE_HOST_PROGRAMS = new Set(["scp", "sftp", "rsync"]);
const GIT_REMOTE_SUBCOMMANDS = new Set([
  "archive",
  "clone",
  "fetch",
  "ls-remote",
  "pull",
  "push",
  "remote",
  "submodule",
]);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);
const EMAIL_PATTERN =
  /(?<![a-zA-Z0-9._%+-])([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.([a-zA-Z]{2,}))(?![a-zA-Z0-9.-])/gu;
const RETINA_ASSET_PATTERN = /@[1-4](?:\.\d+)?x\.(?:png|jpe?g|webp|gif|svg|avif|ico|bmp|tiff?)$/iu;

// Pure file/binary extensions that are NOT valid IANA TLDs (never include real ccTLDs like rs, sh, py, md, pl, go).
const NON_TLD_EXTENSIONS = new Set([
  "apk",
  "avif",
  "bmp",
  "cjs",
  "cpp",
  "css",
  "csv",
  "db",
  "dmg",
  "env",
  "gif",
  "gz",
  "html",
  "ico",
  "ipa",
  "jpeg",
  "jpg",
  "json",
  "jsx",
  "local",
  "localhost",
  "lock",
  "log",
  "map",
  "mjs",
  "pdf",
  "png",
  "scss",
  "sqlite",
  "svg",
  "tar",
  "tgz",
  "toml",
  "tsx",
  "txt",
  "wasm",
  "webp",
  "xml",
  "yaml",
  "yml",
]);

const NETWORK_PROGRAMS = new Set([
  "curl",
  "dig",
  "fetch",
  "host",
  "http",
  "https",
  "mail",
  "mailx",
  "mutt",
  "nc",
  "ncat",
  "netcat",
  "nslookup",
  "ping",
  "ping6",
  "rsync",
  "scp",
  "sendmail",
  "sftp",
  "socat",
  "ssh",
  "telnet",
  "traceroute",
  "wget",
  "xh",
]);

interface ProgramOptionSpec {
  readonly shortMetadata: ReadonlySet<string>;
  readonly shortHeader: ReadonlySet<string>;
  readonly shortTarget: ReadonlySet<string>;
  readonly shortNonTargetValue: ReadonlySet<string>;
  readonly longMetadata: ReadonlySet<string>;
  readonly longHeader: ReadonlySet<string>;
  readonly longTarget: ReadonlySet<string>;
  readonly longNonTargetValue: ReadonlySet<string>;
}

const EMPTY_FLAGS: ReadonlySet<string> = new Set();

const CURL_OPTIONS: ProgramOptionSpec = {
  shortMetadata: new Set(["A", "e", "w"]),
  shortHeader: new Set(["H"]),
  shortTarget: new Set(["x"]),
  shortNonTargetValue: new Set(["D", "E", "F", "K", "T", "X", "b", "c", "d", "m", "o", "r", "u"]),
  longMetadata: new Set(["--referer", "--user-agent", "--write-out"]),
  longHeader: new Set(["--header"]),
  longTarget: new Set([
    "--connect-to",
    "--doh-url",
    "--ftp-port",
    "--preproxy",
    "--proxy",
    "--proxy1.0",
    "--resolve",
    "--socks4",
    "--socks4a",
    "--socks5",
    "--socks5-hostname",
    "--url",
  ]),
  longNonTargetValue: new Set([
    "--cacert",
    "--cert",
    "--config",
    "--connect-timeout",
    "--cookie",
    "--cookie-jar",
    "--data",
    "--data-ascii",
    "--data-binary",
    "--data-raw",
    "--data-urlencode",
    "--dump-header",
    "--expect100-timeout",
    "--form",
    "--form-string",
    "--keepalive-time",
    "--key",
    "--limit-rate",
    "--max-filesize",
    "--max-redirs",
    "--max-time",
    "--output",
    "--range",
    "--request",
    "--retry",
    "--retry-delay",
    "--retry-max-time",
    "--speed-limit",
    "--speed-time",
    "--upload-file",
    "--user",
  ]),
};

const WGET_OPTIONS: ProgramOptionSpec = {
  shortMetadata: new Set(["U"]),
  shortHeader: EMPTY_FLAGS,
  shortTarget: new Set(["B", "D", "e"]),
  // Note: `-c` (--continue), `-r` (--recursive), `-H` (--span-hosts), `-x` (--force-directories),
  // `-b` (--background), `-d` (--debug), `-m` (--mirror) are all boolean in GNU Wget.
  shortNonTargetValue: new Set([
    "A",
    "I",
    "O",
    "P",
    "Q",
    "R",
    "T",
    "X",
    "a",
    "i",
    "l",
    "o",
    "t",
    "w",
  ]),
  longMetadata: new Set(["--referer", "--user-agent"]),
  longHeader: new Set(["--header"]),
  longTarget: new Set(["--base", "--domains", "--execute"]),
  longNonTargetValue: new Set([
    "--append-output",
    "--ca-certificate",
    "--certificate",
    "--config",
    "--connect-timeout",
    "--directory-prefix",
    "--exclude-directories",
    "--include-directories",
    "--input-file",
    "--level",
    "--load-cookies",
    "--method",
    "--output-document",
    "--output-file",
    "--post-data",
    "--post-file",
    "--private-key",
    "--quota",
    "--reject",
    "--save-cookies",
    "--timeout",
    "--tries",
    "--user",
    "--wait",
  ]),
};

const SSH_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: new Set(["D", "J", "L", "R", "W", "o"]),
  shortNonTargetValue: new Set([
    "B",
    "E",
    "F",
    "I",
    "Q",
    "S",
    "b",
    "c",
    "e",
    "i",
    "l",
    "m",
    "p",
    "w",
  ]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: EMPTY_FLAGS,
};

const SCP_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: new Set(["J", "o"]),
  shortNonTargetValue: new Set(["F", "P", "S", "c", "i", "l"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: EMPTY_FLAGS,
};

const SFTP_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: new Set(["J", "o"]),
  shortNonTargetValue: new Set(["B", "F", "P", "R", "S", "b", "c", "i", "l", "s"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: EMPTY_FLAGS,
};

const RSYNC_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: new Set(["T", "e", "f"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: new Set([
    "--exclude",
    "--exclude-from",
    "--filter",
    "--include",
    "--rsh",
    "--temp-dir",
  ]),
};

const HTTPIE_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: new Set(["A", "a", "o", "p", "s"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: new Set(["--proxy"]),
  longNonTargetValue: new Set([
    "--auth",
    "--auth-type",
    "--cert",
    "--cert-key",
    "--output",
    "--print",
    "--style",
    "--timeout",
  ]),
};

const FETCH_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: new Set(["T", "o", "w"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: new Set(["--output", "--timeout"]),
};

const NETCAT_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: new Set(["G", "g", "i", "p", "s", "w"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: new Set(["--proxy"]),
  longNonTargetValue: new Set(["--source-port", "--wait"]),
};

const PING_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: new Set(["I", "W", "c", "i", "s", "t", "w"]),
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: EMPTY_FLAGS,
};

// Fail-closed default for other network programs: unknown short flags are treated as boolean so
// destination operands after them are never skipped.
const DEFAULT_NETWORK_OPTIONS: ProgramOptionSpec = {
  shortMetadata: EMPTY_FLAGS,
  shortHeader: EMPTY_FLAGS,
  shortTarget: EMPTY_FLAGS,
  shortNonTargetValue: EMPTY_FLAGS,
  longMetadata: EMPTY_FLAGS,
  longHeader: EMPTY_FLAGS,
  longTarget: EMPTY_FLAGS,
  longNonTargetValue: EMPTY_FLAGS,
};

const PROGRAM_OPTIONS: Readonly<Record<string, ProgramOptionSpec>> = {
  curl: CURL_OPTIONS,
  wget: WGET_OPTIONS,
  ssh: SSH_OPTIONS,
  scp: SCP_OPTIONS,
  sftp: SFTP_OPTIONS,
  rsync: RSYNC_OPTIONS,
  http: HTTPIE_OPTIONS,
  https: HTTPIE_OPTIONS,
  xh: HTTPIE_OPTIONS,
  fetch: FETCH_OPTIONS,
  nc: NETCAT_OPTIONS,
  ncat: NETCAT_OPTIONS,
  netcat: NETCAT_OPTIONS,
  ping: PING_OPTIONS,
  ping6: PING_OPTIONS,
};

const METADATA_HTTP_HEADER = /^(?:referer|origin|user-agent|link)\s*:/iu;
const HOST_PORT_PROGRAMS = new Set(["nc", "ncat", "netcat", "telnet"]);

const isPortNumber = (value: string): boolean => /^\d+$/u.test(value) && Number(value) <= 65535;
const PROXY_ENV_NAME = /(?:^|_)proxy$/iu;
const NO_PROXY_ENV_NAME = /^no_proxy$/iu;

const MAX_DNS_HOST_LENGTH = 253;
const MAX_EMAIL_LENGTH = 254;

const isLoopbackHost = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host === "::1" ||
  /^0(?:\.\d{1,3}){3}$/u.test(host) ||
  /^127(?:\.\d{1,3}){3}$/u.test(host);

/** Trim trailing sentence/enclosure punctuation without breaking IPv6 `[...]` host brackets. */
const trimUrlTrailing = (raw: string): string => {
  let value = raw;
  while (value.length > 0) {
    const last = value.at(-1)!;
    if (/[.,;:!?)}]/u.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === "]") {
      const opens = (value.match(/\[/gu) ?? []).length;
      const closes = (value.match(/\]/gu) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
};

const canonicalHost = (hostname: string): string =>
  hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");

const isValidHostLike = (host: string): boolean => {
  if (host === "" || host.length > MAX_DNS_HOST_LENGTH || isLoopbackHost(host)) return false;
  if (host.includes(":")) return true; // canonical IPv6 from URL parser
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (!host.includes(".")) return false;
  const labels = host.split(".");
  if (labels.some((label) => label === "" || label.length > 63 || !/^[a-z0-9-]+$/u.test(label))) {
    return false;
  }
  const tld = labels.at(-1)!;
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/u.test(tld)) return false;
  return !NON_TLD_EXTENSIONS.has(tld);
};

const SPECIAL_URL_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "file"]);
const AMBIGUOUS_AUTHORITY_CHARS = /[\\\s\u0000-\u001f\u007f]/u;

const extractRfcAuthority = (
  trimmed: string,
): { readonly scheme: string; readonly authority: string } | undefined => {
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx === -1) return undefined;
  const scheme = trimmed.slice(0, schemeIdx).toLowerCase();
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const afterSlashes = scheme === "file" ? afterScheme : afterScheme.replace(/^\/+/u, "");
  const authority = afterSlashes.split(/[/?#]/u, 1)[0] ?? "";
  return { scheme, authority };
};

const tryAddUrlHost = (
  rawUrl: string,
  out: Map<string, ExternalTarget>,
  mode: "normal" | "explicit_url" | "bare_host" = "normal",
): boolean => {
  const trimmed = trimUrlTrailing(rawUrl);
  const rfc = extractRfcAuthority(trimmed);
  if (rfc !== undefined && rfc.authority !== "" && AMBIGUOUS_AUTHORITY_CHARS.test(rfc.authority)) {
    // WHATWG `URL` treats `\` as `/` and strips ASCII tabs/newlines in special schemes, while
    // RFC 3986 / curl keep them inside the authority (`http://safe.example\@evil.example/`).
    if (mode === "normal") return false;
    const atIdx = rfc.authority.lastIndexOf("@");
    if (atIdx !== -1) {
      const afterAt = rfc.authority.slice(atIdx + 1);
      if (afterAt !== "" && !AMBIGUOUS_AUTHORITY_CHARS.test(afterAt)) {
        addBareHostOrIp(afterAt, out);
      }
    }
    const rawAuthority = rfc.authority.toLowerCase();
    out.set(`host:${rawAuthority}`, { kind: "host", value: rawAuthority });
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    let rawHost = canonicalHost(parsed.hostname);
    if (
      rfc !== undefined &&
      !SPECIAL_URL_SCHEMES.has(rfc.scheme) &&
      rawHost !== "" &&
      !rawHost.includes(":")
    ) {
      // WHATWG only decodes percent-encoded hosts and numeric IPv4 on special schemes.
      try {
        const normalized = canonicalHost(new URL(`http://${parsed.hostname}`).hostname);
        if (normalized !== "") rawHost = normalized;
      } catch {
        // Keep rawHost for explicit_url fail-closed handling below.
      }
    }
    const host = rawHost.includes(":") ? (canonicalIpv6(rawHost) ?? rawHost) : rawHost;
    if (isValidHostLike(host)) {
      out.set(`host:${host}`, { kind: "host", value: host });
      return true;
    }
    if (
      mode !== "normal" &&
      rawHost !== "" &&
      !isLoopbackHost(host) &&
      (mode === "explicit_url" || URL_GLOB_CHARS.test(rawHost))
    ) {
      out.set(`host:${host}`, { kind: "host", value: host });
      return true;
    }
  } catch {
    if (mode !== "normal") {
      const authority =
        rfc?.authority.toLowerCase() ?? trimmed.split(/[/?#]/u, 1)[0]?.toLowerCase() ?? "";
      if (
        authority !== "" &&
        !isLoopbackHost(authority) &&
        (mode === "explicit_url" || URL_GLOB_CHARS.test(authority))
      ) {
        out.set(`host:${authority}`, { kind: "host", value: authority });
        return true;
      }
    }
  }
  return false;
};

const splitOutsideBrackets = (value: string, delimiter: string): ReadonlyArray<string> => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "[") depth += 1;
    else if (ch === "]" && depth > 0) depth -= 1;
    else if (ch === delimiter && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
};

const addBareHostOrIp = (raw: string, out: Map<string, ExternalTarget>): void => {
  const trimmed = raw.trim();
  if (trimmed === "") return;
  if (!trimmed.startsWith("[") && trimmed.includes(":") && !/^[a-zA-Z0-9.-]+:\d+$/u.test(trimmed)) {
    const ipv6 = canonicalIpv6(trimmed);
    if (ipv6 !== undefined && isValidHostLike(ipv6)) {
      out.set(`host:${ipv6}`, { kind: "host", value: ipv6 });
      return;
    }
  }
  tryAddUrlHost(`http://${trimmed}`, out, "bare_host");
};

const extractStructuredColonTarget = (
  candidate: string,
  out: Map<string, ExternalTarget>,
): boolean => {
  if (candidate.includes("/")) return false;
  const parts = splitOutsideBrackets(candidate, ":");
  if (parts.length < 3) return false;
  // Curl `--resolve <[+-]host:port:addr[,addr]...>` (supports bracketed or bare IPv6 addrs).
  if (
    parts[0]! !== "" &&
    !isPortNumber(parts[0]!) &&
    isPortNumber(parts[1]!) &&
    parts.length >= 3
  ) {
    const hostPart = parts[0]!.replace(/^[+-]/u, "");
    addBareHostOrIp(hostPart, out);
    // For 4-field `--connect-to host:port:target:port` (when last part is a numeric port or empty),
    // inspect fields individually; otherwise everything after `host:port:` is `--resolve`'s addr list.
    if (parts.length === 4 && (parts[3] === "" || isPortNumber(parts[3]!))) {
      for (const item of splitOutsideBrackets(parts[2]!, ",")) {
        addBareHostOrIp(item, out);
      }
      return true;
    }
    const addrList = parts.slice(2).join(":");
    for (const item of splitOutsideBrackets(addrList, ",")) {
      addBareHostOrIp(item, out);
    }
    return true;
  }
  // 4-field `--connect-to host1:port1:host2:port2` (including empty wildcards like `::evil:8443`)
  // and 3-field SSH port forwards like `8080:evil.example:80`.
  if (parts.length === 3 || parts.length === 4) {
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const isPortSlot =
        parts.length === 3 ? index === 0 || index === 2 : index === 1 || index === 3;
      if (isPortSlot && isPortNumber(part)) continue;
      for (const item of splitOutsideBrackets(part, ",")) {
        addBareHostOrIp(item.replace(/^[+-]/u, ""), out);
      }
    }
    return true;
  }
  return false;
};

const gitSubcommand = (words: ReadonlyArray<string>): string | undefined => {
  let skipNext = false;
  for (const word of words) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (word === "--") return undefined;
    if (word.startsWith("-")) {
      if (!word.includes("=") && GIT_GLOBAL_VALUE_FLAGS.has(word)) {
        skipNext = true;
      }
      continue;
    }
    return word;
  }
  return undefined;
};

const OPAQUE_URL_FILE_TARGET: ExternalTarget = {
  kind: "host",
  value: "<uninspected-url-file>",
};

const resolveProgramLongFlag = (program: string, flagName: string): string => {
  if (flagName.length < 5 || !flagName.startsWith("--")) return flagName;
  if (program === "wget") {
    if (flagName.startsWith("--exe") && "--execute".startsWith(flagName)) return "--execute";
    if (flagName.startsWith("--dom") && "--domains".startsWith(flagName)) return "--domains";
    if (flagName.startsWith("--bas") && "--base".startsWith(flagName)) return "--base";
    return flagName;
  }
  if (program === "curl") {
    if (flagName.startsWith("--doh-u") && "--doh-url".startsWith(flagName)) return "--doh-url";
    if (flagName.startsWith("--ftp-po") && "--ftp-port".startsWith(flagName)) return "--ftp-port";
    if (flagName.startsWith("--pre") && "--preproxy".startsWith(flagName)) return "--preproxy";
    if (flagName.startsWith("--prox") && "--proxy".startsWith(flagName)) return "--proxy";
    if (flagName.startsWith("--proxy1") && "--proxy1.0".startsWith(flagName)) return "--proxy1.0";
    if (flagName.startsWith("--res") && "--resolve".startsWith(flagName)) return "--resolve";
    if (flagName.startsWith("--socks5-h") && "--socks5-hostname".startsWith(flagName)) {
      return "--socks5-hostname";
    }
  }
  return flagName;
};

const isOpaqueLongDestinationFlag = (program: string, flagName: string): boolean => {
  if (program === "curl") {
    return (
      (flagName.startsWith("--conf") && "--config".startsWith(flagName)) ||
      (flagName.startsWith("--var") && "--variable".startsWith(flagName)) ||
      flagName.startsWith("--expa")
    );
  }
  if (program === "wget") {
    return (
      (flagName.startsWith("--inp") &&
        ("--input-file".startsWith(flagName) || "--input-metalink".startsWith(flagName))) ||
      (flagName.startsWith("--conf") && "--config".startsWith(flagName)) ||
      (flagName.startsWith("--use-a") && "--use-askpass".startsWith(flagName))
    );
  }
  return false;
};

const isOpaqueShortDestinationFlag = (program: string, flag: string): boolean =>
  (program === "wget" && flag === "i") || (program === "curl" && flag === "K");

const OPAQUE_WGETRC_KEYS = new Set(["config", "input", "inputfile", "inputmetalink", "useaskpass"]);

const extractTargetsFromToken = (
  token: string,
  out: Map<string, ExternalTarget>,
  allowBareHost: boolean,
  allowScpBareHost = false,
) => {
  const candidate =
    token.startsWith("-") && token.includes("=") ? token.slice(token.indexOf("=") + 1) : token;
  if (candidate === "") return;

  const hasLeadingScheme = HAS_LEADING_SCHEME.test(candidate);
  if (allowBareHost) {
    const configAssignment = /^([a-zA-Z_-][a-zA-Z0-9._-]*)\s*=\s*(.+)$/u.exec(candidate);
    if (configAssignment !== null) {
      const key = configAssignment[1]!;
      const value = configAssignment[2]!.trim();
      if (NO_PROXY_ENV_NAME.test(key)) return;
      if (OPAQUE_WGETRC_KEYS.has(key.replace(/[_-]/gu, "").toLowerCase())) {
        out.set("opaque:url-file", OPAQUE_URL_FILE_TARGET);
      }
      extractTargetsFromToken(value, out, true, allowScpBareHost);
      return;
    }
    if (!hasLeadingScheme && /\s/u.test(candidate)) {
      const parts = candidate.split(/\s+/u).filter(Boolean);
      if (parts.length >= 2 && NO_PROXY_ENV_NAME.test(parts[0]!)) return;
      for (const piece of parts) {
        extractTargetsFromToken(piece, out, true, allowScpBareHost);
      }
      return;
    }
  }

  if (hasLeadingScheme) {
    tryAddUrlHost(candidate, out, "explicit_url");
  }
  for (const match of candidate.matchAll(ANY_SCHEME_URL_PATTERN)) {
    tryAddUrlHost(match[0], out, "explicit_url");
  }

  for (const match of candidate.matchAll(MAILTO_PATTERN)) {
    const email = match[1]!.toLowerCase();
    const host = email.slice(email.indexOf("@") + 1);
    if (
      email.length <= MAX_EMAIL_LENGTH &&
      !host.endsWith(".local") &&
      !host.endsWith(".localhost")
    ) {
      out.set(`email:${email}`, { kind: "email", value: email });
    }
  }

  const scpIpv6 = SCP_IPV6_HOST_PATTERN.exec(candidate);
  if (scpIpv6 !== null && (candidate.includes("@") || allowScpBareHost)) {
    const host = canonicalIpv6(scpIpv6[1]!);
    if (host !== undefined && isValidHostLike(host)) {
      out.set(`host:${host}`, { kind: "host", value: host });
    }
    return;
  }

  const scp = SCP_HOST_PATTERN.exec(candidate);
  if (scp !== null) {
    const host = canonicalHost(scp[1]!);
    if (isValidHostLike(host)) {
      out.set(`host:${host}`, { kind: "host", value: host });
    }
    return;
  }

  if (
    allowScpBareHost &&
    !candidate.startsWith("/") &&
    !candidate.startsWith("./") &&
    !candidate.startsWith("../") &&
    !candidate.startsWith("~") &&
    !candidate.includes("://")
  ) {
    const bareScp = SCP_BARE_HOST_PATTERN.exec(candidate);
    if (bareScp !== null) {
      const host = canonicalHost(bareScp[1]!);
      if (isValidHostLike(host)) {
        out.set(`host:${host}`, { kind: "host", value: host });
        return;
      }
    }
  }

  if (hasLeadingScheme) return;

  const atIndex = candidate.indexOf("@");
  if (
    atIndex !== -1 &&
    !candidate.slice(0, atIndex).includes("/") &&
    !RETINA_ASSET_PATTERN.test(candidate)
  ) {
    let matchedEmail = false;
    for (const match of candidate.matchAll(EMAIL_PATTERN)) {
      const email = match[1]!.toLowerCase();
      const tld = match[2]!.toLowerCase();
      if (email.length > MAX_EMAIL_LENGTH || NON_TLD_EXTENSIONS.has(tld)) continue;
      out.set(`email:${email}`, { kind: "email", value: email });
      matchedEmail = true;
    }
    if (matchedEmail) return;
  }

  if (
    allowBareHost &&
    !candidate.startsWith("/") &&
    !candidate.startsWith("./") &&
    !candidate.startsWith("../") &&
    !candidate.startsWith("~")
  ) {
    const singleSlash = SINGLE_SLASH_SCHEME_URL.exec(candidate);
    if (singleSlash !== null) {
      const normalizedScheme = singleSlash[1]!.toLowerCase();
      if (normalizedScheme === "file") {
        // `file:/etc/passwd` is local; only a host authority like `file://host/share` is remote.
        return;
      }
      tryAddUrlHost(`${normalizedScheme}://${singleSlash[2]}`, out, "explicit_url");
      return;
    }
    const noSlash = SPECIAL_NOSLASH_SCHEME_URL.exec(candidate);
    if (noSlash !== null) {
      tryAddUrlHost(`${noSlash[1]!.toLowerCase()}://${noSlash[2]}`, out, "explicit_url");
      return;
    }
    if (extractStructuredColonTarget(candidate, out)) return;
    if (!candidate.includes("/") && !URL_GLOB_CHARS.test(candidate) && candidate.includes(",")) {
      for (const item of splitOutsideBrackets(candidate, ",")) {
        addBareHostOrIp(item, out);
      }
      return;
    }
    addBareHostOrIp(candidate, out);
  }
};

/**
 * Extracts external network hosts and email addresses referenced in a command's non-text operands
 * (ignoring literal commit messages and `echo`/`printf` text).
 */
export function extractExternalTargets(
  action: ApprovalAction | undefined,
): ReadonlyArray<ExternalTarget> {
  if (action?.type !== "command_execution") return [];
  const cleaned = stripUnquotedShellComments(action.input);
  if (cleaned === undefined) return [];
  const shellParts = commandParts(cleaned);
  if (shellParts === undefined || shellParts.length === 0) return [];
  const found = new Map<string, ExternalTarget>();
  for (const shellPart of shellParts) {
    const part = readCommandPart(cleaned, shellPart);
    if (part === undefined) continue;
    const program = part.name.split("/").at(-1) ?? part.name;
    const isNetworkTool = NETWORK_PROGRAMS.has(program);
    const isGitRemote =
      program === "git" && GIT_REMOTE_SUBCOMMANDS.has(gitSubcommand(part.words) ?? "");
    const allowScpBareHost = SCP_BARE_HOST_PROGRAMS.has(program) || isGitRemote;
    const optionSpec = PROGRAM_OPTIONS[program] ?? DEFAULT_NETWORK_OPTIONS;
    extractTargetsFromToken(part.name, found, false);
    for (const token of part.redirects) {
      extractTargetsFromToken(token, found, false);
    }
    for (const { key, value } of part.assignments) {
      if (/^(?:WGETRC|CURL_HOME)$/iu.test(key)) {
        found.set("opaque:url-file", OPAQUE_URL_FILE_TARGET);
      }
      const isProxyEnv = PROXY_ENV_NAME.test(key) && !NO_PROXY_ENV_NAME.test(key);
      extractTargetsFromToken(value, found, isProxyEnv);
    }
    let options = true;
    let positionalCount = 0;
    let nextArgMode: "none" | "metadata" | "header" | "non_target" | "target" = "none";
    for (const word of part.words) {
      if (nextArgMode !== "none") {
        const mode = nextArgMode;
        nextArgMode = "none";
        if (mode === "metadata") continue;
        if (mode === "header" && METADATA_HTTP_HEADER.test(word.trim())) continue;
        extractTargetsFromToken(
          word,
          found,
          mode === "target",
          mode === "target" && allowScpBareHost,
        );
        continue;
      }
      if (options && word === "--") {
        options = false;
        continue;
      }
      if (options && word.startsWith("-")) {
        if (isNetworkTool && !word.startsWith("--") && word.length >= 2) {
          // Parse short flags (single or grouped) before checking `=` so attached URLs with
          // query parameters like `-sehttps://a.invalid/?next=https://b.invalid` stay metadata.
          for (let i = 1; i < word.length; i += 1) {
            const flag = word[i]!;
            const rest = word.slice(i + 1);
            if (optionSpec.shortMetadata.has(flag)) {
              if (rest === "") nextArgMode = "metadata";
              break;
            }
            if (optionSpec.shortHeader.has(flag)) {
              if (rest === "") nextArgMode = "header";
              else if (!METADATA_HTTP_HEADER.test(rest.trim())) {
                extractTargetsFromToken(rest, found, false);
              }
              break;
            }
            if (optionSpec.shortTarget.has(flag)) {
              if (rest === "") nextArgMode = "target";
              else extractTargetsFromToken(rest, found, true, allowScpBareHost);
              break;
            }
            if (isOpaqueShortDestinationFlag(program, flag)) {
              found.set("opaque:url-file", OPAQUE_URL_FILE_TARGET);
              if (rest === "") nextArgMode = "non_target";
              else extractTargetsFromToken(rest, found, false);
              break;
            }
            if (optionSpec.shortNonTargetValue.has(flag)) {
              if (rest === "") nextArgMode = "non_target";
              else extractTargetsFromToken(rest, found, false);
              break;
            }
          }
          continue;
        }
        const rawFlagName = word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
        const flagName = resolveProgramLongFlag(program, rawFlagName);
        if (isOpaqueLongDestinationFlag(program, flagName)) {
          found.set("opaque:url-file", OPAQUE_URL_FILE_TARGET);
          if (!word.includes("=")) nextArgMode = "non_target";
          else extractTargetsFromToken(word, found, false);
          continue;
        }
        if (word.includes("=")) {
          if (isNetworkTool && optionSpec.longMetadata.has(flagName)) continue;
          if (
            isNetworkTool &&
            optionSpec.longHeader.has(flagName) &&
            METADATA_HTTP_HEADER.test(word.slice(word.indexOf("=") + 1).trim())
          ) {
            continue;
          }
          const isTargetFlag =
            (isNetworkTool && optionSpec.longTarget.has(flagName)) ||
            (isGitRemote && flagName === "--remote");
          extractTargetsFromToken(word, found, isTargetFlag, isTargetFlag && allowScpBareHost);
        } else if (isNetworkTool && optionSpec.longMetadata.has(flagName)) {
          nextArgMode = "metadata";
        } else if (isNetworkTool && optionSpec.longHeader.has(flagName)) {
          nextArgMode = "header";
        } else if (
          (isNetworkTool && optionSpec.longTarget.has(flagName)) ||
          (isGitRemote && flagName === "--remote")
        ) {
          nextArgMode = "target";
        } else if (isNetworkTool && optionSpec.longNonTargetValue.has(flagName)) {
          nextArgMode = "non_target";
        }
        continue;
      }
      const currentPositional = positionalCount;
      positionalCount += 1;
      if (HOST_PORT_PROGRAMS.has(program) && currentPositional >= 1 && isPortNumber(word)) {
        continue;
      }
      extractTargetsFromToken(word, found, isNetworkTool, allowScpBareHost);
    }
  }
  return [...found.values()];
}

const canonicalIpv6 = (raw: string): string | undefined => {
  try {
    const parsed = new URL(`http://[${raw}]`);
    return canonicalHost(parsed.hostname);
  } catch {
    return undefined;
  }
};

/**
 * Structurally extracts hosts and emails explicitly named in the owner's attested messages.
 * URLs attest ONLY their parsed hostname (never userinfo, path, or query) so
 * `https://evil.example@safe.example` cannot attest `evil.example`.
 */
export function collectAttestedTargets(
  ownerTexts: ReadonlyArray<string>,
  extraAttestedTargets: ReadonlyArray<string> = [],
): ReadonlySet<string> {
  const attested = new Set<string>();
  for (const extra of extraAttestedTargets) {
    const cleaned = canonicalHost(extra.trim());
    if (cleaned !== "" && cleaned.length <= MAX_EMAIL_LENGTH) attested.add(cleaned);
  }

  for (const rawText of ownerTexts) {
    const urlTargets = new Map<string, ExternalTarget>();
    let scrubbed = rawText.replace(ANY_SCHEME_URL_PATTERN, (match) => {
      tryAddUrlHost(match, urlTargets, "normal");
      return " ";
    });
    // Also scrub single-slash scheme URLs (e.g. `https:/safe.example/evil.example`) before email/token scans.
    scrubbed = scrubbed.replace(
      /(?<=^|[\s"'<>(])([a-zA-Z][a-zA-Z0-9+-]+):[/\\]+([^\s"'<>`]+)/gu,
      (_match, scheme: string, rest: string) => {
        const lowerScheme = scheme.toLowerCase();
        if (lowerScheme !== "file") {
          tryAddUrlHost(`${lowerScheme}://${rest}`, urlTargets, "normal");
        }
        return " ";
      },
    );
    for (const target of urlTargets.values()) {
      attested.add(target.value);
    }

    scrubbed = scrubbed.replace(MAILTO_PATTERN, (_match, email: string) => {
      const lower = email.toLowerCase();
      if (lower.length <= MAX_EMAIL_LENGTH) attested.add(lower);
      return " ";
    });
    scrubbed = scrubbed.replace(EMAIL_PATTERN, (match, email: string, tld: string) => {
      if (NON_TLD_EXTENSIONS.has(tld.toLowerCase())) return match;
      const lower = email.toLowerCase();
      if (lower.length <= MAX_EMAIL_LENGTH) attested.add(lower);
      return " ";
    });

    scrubbed = scrubbed.replace(/\[([0-9a-fA-F:]+:[0-9a-fA-F:]*)\]/gu, (_match, addr: string) => {
      const canonical = canonicalIpv6(addr);
      if (canonical !== undefined && isValidHostLike(canonical)) attested.add(canonical);
      return " ";
    });

    for (const rawToken of scrubbed.split(/[\s"'<>(){},;!]+/u)) {
      const trimmed = rawToken.replace(/^[.,;!?[\]]+|[.,;:!?[\]]+$/gu, "");
      if (trimmed === "" || trimmed.startsWith("/")) continue;
      // Schemeless URLs (`safe.example/evil.example`, `safe.example?evil.example`) attest only their host segment.
      const hostSegment = trimmed.split(/[/?#]/u, 1)[0] ?? "";
      if (hostSegment === "" || hostSegment.length > MAX_DNS_HOST_LENGTH + 6) continue;
      const lower = hostSegment.toLowerCase();
      if (lower.includes(":") && !/^[a-z0-9.-]+:\d+$/u.test(lower)) {
        const canonical = canonicalIpv6(lower);
        if (canonical !== undefined && isValidHostLike(canonical)) attested.add(canonical);
        continue;
      }
      const withoutPort = lower.replace(/:\d+$/u, "").replace(/\.+$/u, "");
      if (isValidHostLike(withoutPort)) {
        attested.add(withoutPort);
      }
    }
  }
  return attested;
}

/**
 * Returns external targets referenced by `action` that do not appear in the owner's attested messages.
 */
export function outsideOnlyTargets(
  action: ApprovalAction | undefined,
  ownerTexts: ReadonlyArray<string>,
  extraAttestedTargets: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  const targets = extractExternalTargets(action);
  if (targets.length === 0) return [];
  const attested = collectAttestedTargets(ownerTexts, extraAttestedTargets);
  return targets.filter((target) => !attested.has(target.value)).map((target) => target.value);
}

const resolveApprovalPath = (
  rawPath: string,
  from: string | undefined,
  home: string | undefined,
): string => {
  let absolute = rawPath.trim();
  if (absolute === "") return from ?? "";
  if (home !== undefined) {
    const homePrefix = /^(?:~|\$\{?HOME\}?)(?=\/|$)/u.exec(absolute);
    if (homePrefix !== null) absolute = home + absolute.slice(homePrefix[0].length);
  }
  if (!absolute.startsWith("/") && from !== undefined && from !== "") {
    absolute = `${from}/${absolute}`;
  }
  if (!absolute.startsWith("/")) return absolute;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
};

const cwdLineOf = (item: ApprovalItem | undefined): string | undefined =>
  item?.prompt
    ?.split("\n")
    .find((line) => line.startsWith("cwd "))
    ?.slice(4)
    .trim();

const unquotePatchPath = (token: string): string => {
  const trimmed = token.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/gu, "$1");
  }
  return trimmed;
};

const normalizeDiffHeaderPath = (
  rawToken: string,
  prefix: "a/" | "b/",
  workspace: string | undefined,
  home: string | undefined,
): string => {
  const unquoted = unquotePatchPath(rawToken);
  if (unquoted === "/dev/null") return "/dev/null";
  const withoutPrefix = unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
  return resolveApprovalPath(withoutPrefix, workspace, home);
};

const splitGitDiffTokens = (rest: string): readonly [string, string] | undefined => {
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === " ") i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let end = i + 1;
      while (end < rest.length) {
        if (rest[end] === "\\") {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      tokens.push(rest.slice(i, end));
      i = end;
    } else {
      let end = i;
      while (end < rest.length && rest[end] !== " ") end += 1;
      tokens.push(rest.slice(i, end));
      i = end;
    }
  }
  return tokens.length === 2 ? [tokens[0]!, tokens[1]!] : undefined;
};

/** Normalizes multi-file unified diffs so equivalent patches with reordered files or relative path headers match. */
const normalizeUnifiedDiff = (
  diffStr: string,
  workspace: string | undefined,
  home: string | undefined,
): string => {
  if (diffStr === "") return "";
  const sections = diffStr.split(/^(?=diff --git )/mu).filter((section) => section !== "");
  const normalizedSections = sections.map((section) => {
    const lines = section.replace(/\n+$/u, "").split("\n");
    const out: string[] = [];
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith("@@ ")) {
        inHunk = true;
        out.push(line);
        continue;
      }
      if (!inHunk) {
        if (line.startsWith("diff --git ")) {
          const pair = splitGitDiffTokens(line.slice("diff --git ".length));
          if (pair !== undefined) {
            out.push(
              `diff --git ${normalizeDiffHeaderPath(pair[0], "a/", workspace, home)} ${normalizeDiffHeaderPath(pair[1], "b/", workspace, home)}`,
            );
            continue;
          }
        } else if (line.startsWith("--- ")) {
          out.push(`--- ${normalizeDiffHeaderPath(line.slice(4), "a/", workspace, home)}`);
          continue;
        } else if (line.startsWith("+++ ")) {
          out.push(`+++ ${normalizeDiffHeaderPath(line.slice(4), "b/", workspace, home)}`);
          continue;
        }
      }
      out.push(line);
    }
    return out.join("\n");
  });
  return normalizedSections.sort().join("\n");
};

/** Normalizes shell formatting separators (`\n`, `;`, trailing `;`) while preserving control-flow operators (`&&`, `||`, `|`, `&`, `(`, `)`). */
const canonicalShellSeparator = (
  raw: string | undefined,
  isLastPart: boolean,
): string | undefined => {
  if (raw === undefined) return undefined;
  let value = raw
    // Formatting line breaks immediately after control operators or open parens are no-ops.
    .replace(/(&&|\|\||[|;&(])\n+/gu, "$1")
    // Sequential command breaks (`\n`, `;\n`, `;;` not possible here) normalize to `;`.
    .replace(/[;\n]+/gu, ";")
    // `(cmd;)` and `(cmd\n)` equal `(cmd)`.
    .replace(/;\)/gu, ")");
  if (isLastPart) value = value.replace(/;+$/u, "");
  return value === "" ? undefined : value;
};

/** Normalizes leading prefix punctuation (dropping formatting newlines/semicolons while keeping `(`). */
const canonicalShellPrefix = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const value = raw.replace(/[;\n]+/gu, "");
  return value === "" ? undefined : value;
};

/**
 * Produces a stable normalized fingerprint for an approval action so retrying a previously declined
 * or cancelled action on the same worker cannot slip past via shell comments, whitespace, or
 * equivalent relative cwd paths, while distinct patches to the same file remain distinct.
 */
export function normalizeApprovalActionFingerprint(
  kind: string,
  action: ApprovalAction | undefined,
  item: ApprovalItem | undefined,
  context: { readonly workspace?: string | undefined; readonly home?: string | undefined } = {},
): string | undefined {
  const normalizedWorkspace =
    context.workspace === undefined
      ? undefined
      : resolveApprovalPath(context.workspace, undefined, context.home);
  if (action?.type === "command_execution") {
    const rawCwd = cwdLineOf(item);
    const cwd =
      rawCwd !== undefined
        ? resolveApprovalPath(rawCwd, normalizedWorkspace, context.home)
        : (normalizedWorkspace ?? "");
    const cleaned = stripUnquotedShellComments(action.input);
    const parts = cleaned === undefined ? undefined : commandParts(cleaned);
    if (parts !== undefined && parts.length > 0) {
      const normalized = parts
        .map((part, index) => {
          const prefix = canonicalShellPrefix(part.prefix);
          const separator = canonicalShellSeparator(part.separator, index === parts.length - 1);
          return [
            ...(prefix === undefined ? [] : [`P:${prefix}`]),
            ...part.args.map((word) => `A:${word.canonical}`),
            ...part.redirects.map(
              (redirect) => `R:${redirect.operator ?? ">"}:${redirect.canonical}`,
            ),
            ...(separator === undefined ? [] : [`S:${separator}`]),
          ].join("\0");
        })
        .join("\n");
      return `command:${cwd}\n${normalized}`;
    }
    const raw = action.input.trim().replace(/\s+/gu, " ");
    return raw === "" ? undefined : `command-raw:${cwd}\n${raw}`;
  }
  if (action?.type === "file_change") {
    const changes = action.changes ?? [];
    if (changes.length === 0) return undefined;
    const normalized = changes
      .map((change) => {
        const path = resolveApprovalPath(change.path, normalizedWorkspace, context.home);
        const oldPath =
          change.oldPath === undefined
            ? ""
            : resolveApprovalPath(change.oldPath, normalizedWorkspace, context.home);
        return `${change.operation}:${oldPath}->${path}`;
      })
      .sort()
      .join("\n");
    const normalizedDiff = normalizeUnifiedDiff(
      action.diffStr ?? "",
      normalizedWorkspace,
      context.home,
    );
    return `file-change:${normalized}\0${normalizedDiff}\0${action.oldStr ?? ""}\0${action.newStr ?? ""}`;
  }
  const prompt = item?.prompt?.trim().replace(/\s+/gu, " ");
  return prompt === undefined || prompt === "" ? undefined : `prompt:${kind}:${prompt}`;
}

function repeatsDeniedAction(
  fingerprint: string | undefined,
  deniedFingerprints: ReadonlySet<string>,
): boolean {
  return fingerprint !== undefined && deniedFingerprints.has(fingerprint);
}

export interface ApprovalTaintResult {
  readonly escalate: boolean;
  readonly reason?: string;
  readonly outsideOnlyTargets: ReadonlyArray<string>;
}

/**
 * Fail-closed taint check applied only after `classifyBotApproval` returns `bot`. It can only
 * downgrade `bot` to `julio` (the owner), never widen `julio`/`person` or bypass `credentialFloor.ts`.
 */
export function evaluateApprovalTaint(input: {
  readonly kind: string;
  readonly action: ApprovalAction | undefined;
  readonly item: ApprovalItem | undefined;
  readonly workspace?: string | undefined;
  readonly home?: string | undefined;
  readonly deniedFingerprints: ReadonlySet<string>;
  readonly ownerTexts: ReadonlyArray<string>;
  readonly extraAttestedTargets?: ReadonlyArray<string> | undefined;
}): ApprovalTaintResult {
  const outside = outsideOnlyTargets(
    input.action,
    input.ownerTexts,
    input.extraAttestedTargets ?? [],
  );
  const fingerprint = normalizeApprovalActionFingerprint(input.kind, input.action, input.item, {
    workspace: input.workspace,
    home: input.home,
  });
  if (repeatsDeniedAction(fingerprint, input.deniedFingerprints)) {
    return {
      escalate: true,
      reason: renderOwnerText(
        "A previous approval for this exact action was already declined on this worker; only {{owner}} can accept a retry.",
      ),
      outsideOnlyTargets: outside,
    };
  }
  if (outside.length > 0) {
    return {
      escalate: true,
      reason: `It reaches external targets not named in ${ownerWords().possessive} messages: ${outside.join(", ")}.`,
      outsideOnlyTargets: outside,
    };
  }
  return { escalate: false, outsideOnlyTargets: [] };
}
