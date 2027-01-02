/**
 * Automatic plugin dependency installation (Claude Code–compatible semantics).
 *
 * A marketplace plugin that ships a `package.json` and a supported lockfile
 * (`bun.lock`, `npm-shrinkwrap.json`, or `package-lock.json`) gets its production
 * Node.js dependencies installed into its cache version directory so hooks and
 * MCP servers can resolve them. The install runs in an isolated sibling
 * directory that contains only sanitized copies of `package.json` and the
 * lockfile — never the plugin's `.npmrc`, `.env`, or `bunfig.toml` — with
 * lifecycle scripts disabled, a 60s timeout, and frozen registry-only
 * resolution. On any failure the plugin still loads; callers record the
 * returned status so the UI can show why dependencies are missing.
 */
import { promises as fs } from "fs";
import * as path from "path";
import semver from "semver";
import { execFileAsyncHidden } from "../utils/execFileHidden.js";
import type { PluginDependencyStatus } from "../types/marketplace.js";

export type SupportedPackageManager = "npm" | "bun";

export type PluginDependencyInstallStatus =
  | "installed"
  | "skipped"
  | "failed"
  | "none";

export interface PluginDependencyInstallResult {
  status: PluginDependencyInstallStatus;
  packageManager?: SupportedPackageManager;
  lockfile?: string;
  /** User-facing reason for skipped/failed results (already sanitized). */
  reason?: string;
  packageCount?: number;
}

export interface PluginDependencyInstallOptions {
  /** Override the 60s install timeout (tests). */
  timeoutMs?: number;
}

const INSTALL_TIMEOUT_MS = 60_000;
const REGISTRY_LOOKUP_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BUFFER = 8 * 1024 * 1024;
const MAX_PLUGIN_FILE_BYTES = 32 * 1024 * 1024;
const MAX_REASON_LENGTH = 500;
const PLUGIN_PACKAGE_NAME = "plugin-dependencies";
const PLUGIN_PACKAGE_VERSION = "0.0.0";

interface LockfilePlan {
  lockfile: string;
  packageManager: SupportedPackageManager;
}

/** Priority matches Claude Code: bun.lock > npm-shrinkwrap.json > package-lock.json. */
const LOCKFILE_PLANS: readonly LockfilePlan[] = [
  { lockfile: "bun.lock", packageManager: "bun" },
  { lockfile: "npm-shrinkwrap.json", packageManager: "npm" },
  { lockfile: "package-lock.json", packageManager: "npm" },
];

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
type DepSection = (typeof DEP_SECTIONS)[number];

/** Child package entries never carry devDependencies in npm/bun lock trees. */
const PACKAGE_DEP_SECTIONS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

/** Resolution order mirrors CC: first section to name a dependency wins. */
const RESOLVE_SECTION_ORDER: readonly DepSection[] = [
  "devDependencies",
  "optionalDependencies",
  "dependencies",
  "peerDependencies",
];

const NPM_CI_ARGS = [
  "ci",
  "--ignore-scripts",
  "--workspaces=false",
  "--no-audit",
  "--no-fund",
  "--fetch-retry-mintimeout=1000",
  "--fetch-retry-maxtimeout=5000",
] as const;

const BUN_INSTALL_ARGS = [
  "install",
  "--frozen-lockfile",
  "--ignore-scripts",
] as const;

const INTEGRITY_PATTERN = /^(sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+={0,2}$/;
const PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const NPM_ALIAS_PATTERN = /^npm:(.+)@([^@]*)$/;
const DIST_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const TARBALL_LIKE_PATTERN = /\.(?:tgz|tar\.gz|tar)$/i;
const GIT_HOSTS = new Set([
  "github.com",
  "gist.github.com",
  "codeload.github.com",
  "gitlab.com",
  "bitbucket.org",
  "git.sr.ht",
]);
const NODE_MODULES_LOOKALIKE_PATTERN = /^no(?:de_m?|[\da-f]{0,4})~\d+$/;

const COMPONENT_PATH_KEYS = [
  "commands",
  "hooks",
  "agents",
  "skills",
  "outputStyles",
  "themes",
  "monitors",
  "lspServers",
  "mcpServers",
  "workflows",
  "types",
] as const;
const BARE_STRING_INDEXED_KEYS = new Set<string>([
  "hooks",
  "agents",
  "skills",
  "workflows",
  "outputStyles",
  "themes",
  "monitors",
  "lspServers",
  "mcpServers",
]);

type JsonObject = Record<string, unknown>;

interface DependencyLists {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface ResolvablePackage {
  key: string;
  /** Sanitized object whose dependency sections are rewritten to locked versions. */
  node: JsonObject;
  version: string;
  /** Package name declared by the lock entry / bun package id, when present. */
  name?: string;
  isUsable: boolean;
  isOptional: boolean;
  bundled: Set<string>;
  /** Bun-only output fields (metadata lives in [node]). */
  bun?: {
    ident: string;
    registryUrl: string;
    integrity: string;
  };
}

interface SanitizedPlan {
  packageJson: JsonObject;
  lockfileContent: JsonObject;
  packageCount: number;
}

class DependencySkipError extends Error {}
class DependencyExecutionError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function truncateLabel(value: string, max = 120): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function isValidPackageName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 214 &&
    PACKAGE_NAME_PATTERN.test(name)
  );
}

function isExactVersion(value: unknown): value is string {
  return typeof value === "string" && semver.valid(value) === value;
}

function isRangeOrTag(spec: string): boolean {
  if (!spec) return false;
  if (semver.validRange(spec) !== null) return true;
  return DIST_TAG_PATTERN.test(spec) && !TARBALL_LIKE_PATTERN.test(spec);
}

function isRegistryDependencySpec(spec: unknown): spec is string {
  if (typeof spec !== "string" || spec.length === 0 || spec.length > 512) {
    return false;
  }
  if (TARBALL_LIKE_PATTERN.test(spec)) return false;
  const alias = NPM_ALIAS_PATTERN.exec(spec);
  if (alias) {
    return isValidPackageName(alias[1]) && isRangeOrTag(alias[2]);
  }
  return isRangeOrTag(spec);
}

function stripAlias(spec: string): string {
  const alias = NPM_ALIAS_PATTERN.exec(spec);
  return (alias?.[2] ?? spec).trim();
}

function specSatisfies(spec: string, version: string): boolean {
  const range = stripAlias(spec);
  if (!range) return false;
  if (semver.validRange(range, { loose: true }) === null) return false;
  return range === "*" || semver.satisfies(version, range, { loose: true });
}

function rewriteSpecWithLockedVersion(spec: string, version: string): string {
  const alias = NPM_ALIAS_PATTERN.exec(spec);
  return alias ? `npm:${alias[1]}@${version}` : version;
}

function parseJsonObject(
  text: string,
  label: string,
  allowTrailingCommas = false,
): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      allowTrailingCommas ? stripTrailingCommas(text) : text,
    );
  } catch {
    throw new DependencySkipError(`${label} is not valid JSON`);
  }
  if (!isObject(parsed)) {
    throw new DependencySkipError(`${label} is not a JSON object`);
  }
  return parsed;
}

/** Bun's text lockfile is JSON with trailing commas; strip them outside strings. */
function stripTrailingCommas(text: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      result += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    result += char;
  }
  return result;
}

function validateDependencySections(
  source: JsonObject,
  sections: readonly DepSection[],
  label: string,
): DependencyLists {
  const result: DependencyLists = {};
  for (const section of sections) {
    const raw = source[section];
    if (raw === undefined) continue;
    if (!isObject(raw)) {
      throw new DependencySkipError(`${label} has an unreadable ${section} list`);
    }
    const copy: Record<string, string> = {};
    for (const [name, spec] of Object.entries(raw)) {
      if (!isValidPackageName(name) || !isRegistryDependencySpec(spec)) {
        throw new DependencySkipError(
          `${label} has a dependency that is not a registry package and version range: "${truncateLabel(name)}"`,
        );
      }
      copy[name] = spec;
    }
    result[section] = copy;
  }
  return result;
}

function canonicalDependencyLists(lists: DependencyLists): string {
  return JSON.stringify(
    DEP_SECTIONS.map((section) =>
      Object.entries(lists[section] ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ),
  );
}

function stripOptionalFromSections(
  lists: DependencyLists,
  sections: DepSection[],
): DependencyLists {
  const optional = lists.optionalDependencies;
  if (!optional) return lists;
  const copy: DependencyLists = { ...lists };
  for (const section of sections) {
    const entries = lists[section];
    if (!entries) continue;
    const filtered: Record<string, string> = {};
    for (const [name, spec] of Object.entries(entries)) {
      if (!Object.prototype.hasOwnProperty.call(optional, name)) filtered[name] = spec;
    }
    copy[section] = filtered;
  }
  return copy;
}

function validateRootAgainstPackageJson(
  lockRoot: JsonObject,
  packageJson: JsonObject,
  lockfile: string,
  isBun: boolean,
): DependencyLists {
  const lockDeps = validateDependencySections(
    lockRoot,
    DEP_SECTIONS,
    `its ${lockfile}`,
  );
  const pkgDepsRaw = validateDependencySections(
    packageJson,
    DEP_SECTIONS,
    "its package.json",
  );
  const pkgDeps = stripOptionalFromSections(
    pkgDepsRaw,
    isBun ? ["dependencies", "devDependencies"] : ["dependencies"],
  );
  if (canonicalDependencyLists(lockDeps) !== canonicalDependencyLists(pkgDeps)) {
    throw new DependencySkipError(
      `its package.json and ${lockfile} list different dependencies`,
    );
  }
  return lockDeps;
}

function normalizePeerDependenciesMeta(
  value: JsonObject,
): Record<string, { optional: boolean }> {
  const result: Record<string, { optional: boolean }> = {};
  for (const [name, meta] of Object.entries(value)) {
    if (isValidPackageName(name) && isObject(meta)) {
      result[name] = { optional: meta.optional === true };
    }
  }
  return result;
}

function validateDownloadUrl(
  value: unknown,
  label: string,
  httpRegistryOrigin: string | undefined,
): string {
  if (typeof value !== "string") {
    throw new DependencySkipError(
      `${label} has a download link that is not text`,
    );
  }
  const reason = checkDownloadUrl(value, httpRegistryOrigin);
  if (reason) {
    throw new DependencySkipError(
      `${label} has a download link that ${reason}`,
    );
  }
  return value;
}

function checkDownloadUrl(
  url: string,
  httpRegistryOrigin: string | undefined,
): string | undefined {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    return "is not an http or https link";
  }
  if (/[\s#\\]/.test(url) || containsControlChar(url)) {
    return 'contains a "#", whitespace, a backslash or a control character';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "is not an http or https link";
  }
  const host = parsed.hostname.toLowerCase();
  const gitlabApiAllowed =
    host === "gitlab.com" &&
    parsed.pathname.startsWith("/api/v4/") &&
    parsed.pathname.includes("/-/");
  if (GIT_HOSTS.has(host) && !gitlabApiAllowed) {
    return "is on GitHub, GitLab, Bitbucket or SourceHut, where npm may fetch it as a git repository and run its setup script";
  }
  if (parsed.pathname.startsWith("//")) {
    return 'starts its path with "//"';
  }
  if (parsed.protocol === "http:" && parsed.origin !== httpRegistryOrigin) {
    return "is an unencrypted http link on a host other than your npm registry, so npm could send your saved registry token to it in the clear";
  }
  return undefined;
}

function containsControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validateIntegrity(
  value: unknown,
  label: string,
  hasDownloadLink: boolean,
): string {
  if (value === "" || value === undefined) {
    throw new DependencySkipError(
      hasDownloadLink
        ? `${label} has no integrity hash for its download link`
        : `${label} has an empty integrity hash`,
    );
  }
  if (typeof value !== "string") {
    throw new DependencySkipError(`${label} has an unreadable integrity hash`);
  }
  const tokens = value.split(" ");
  if (!tokens.every((token) => INTEGRITY_PATTERN.test(token))) {
    throw new DependencySkipError(`${label} has an unreadable integrity hash`);
  }
  return value;
}

function isSafeRelativePath(value: string): boolean {
  return (
    value !== "" &&
    !value.startsWith("/") &&
    !/[\\:]/.test(value) &&
    !value.split("/").includes("..")
  );
}

function isSafeBinName(value: string): boolean {
  return (
    value !== "" && value !== "." && value !== ".." && !/[\\/:]/.test(value)
  );
}

function validateBin(value: unknown, label: string): unknown {
  if (typeof value === "string") {
    if (isSafeRelativePath(value)) return value;
  } else if (
    isObject(value) &&
    Object.entries(value).every(
      ([command, target]) =>
        isSafeBinName(command) &&
        typeof target === "string" &&
        isSafeRelativePath(target),
    )
  ) {
    return { ...value };
  }
  throw new DependencySkipError(
    `${label} has a bin link that points outside its package or has an invalid command name`,
  );
}

function validateOptionalPeers(value: unknown, label: string): string[] {
  if (!isStringArray(value)) {
    throw new DependencySkipError(`${label} has an unreadable optionalPeers list`);
  }
  for (const name of value) {
    if (!isValidPackageName(name)) {
      throw new DependencySkipError(
        `${label} has an optional peer that is not a registry package: "${truncateLabel(name)}"`,
      );
    }
  }
  return [...value];
}

function isTarballLookingName(name: string): boolean {
  return !name.startsWith("@") && TARBALL_LIKE_PATTERN.test(name);
}

function extractBundledDependencies(raw: JsonObject): Set<string> {
  const bundle = raw.bundleDependencies;
  if (bundle === true && isObject(raw.dependencies)) {
    return new Set(Object.keys(raw.dependencies));
  }
  if (isStringArray(bundle)) return new Set(bundle);
  return new Set();
}

function npmPackagePathSegments(key: string): string[] | undefined {
  const prefix = "node_modules/";
  if (!key.startsWith(prefix)) return undefined;
  const segments = key.slice(prefix.length).split("/node_modules/");
  if (!segments.every((segment) => isValidPackageName(segment))) {
    return undefined;
  }
  return segments;
}

function normalizeNpmPackageEntry(
  key: string,
  raw: unknown,
  lockfile: string,
  httpRegistryOrigin: string | undefined,
): { output: JsonObject; graph: ResolvablePackage } {
  const label = `its ${lockfile} entry "${truncateLabel(key)}"`;
  const segments = npmPackagePathSegments(key);
  if (!segments) {
    throw new DependencySkipError(`${label} is not a package in node_modules`);
  }
  if (!isObject(raw)) {
    throw new DependencySkipError(`${label} is not an object`);
  }
  if (raw.link !== undefined || raw.inBundle !== undefined) {
    throw new DependencySkipError(`${label} is a folder link or a bundled copy`);
  }
  const version = raw.version;
  if (!isExactVersion(version)) {
    throw new DependencySkipError(`${label} has no exact version`);
  }
  const output: JsonObject = { version };
  let declaredName: string | undefined;
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !isValidPackageName(raw.name)) {
      throw new DependencySkipError(
        `${label} has a name that is not an npm package name`,
      );
    }
    output.name = raw.name;
    declaredName = raw.name;
  }
  if (raw.resolved !== undefined) {
    output.resolved = validateDownloadUrl(
      raw.resolved,
      label,
      httpRegistryOrigin,
    );
    if (raw.integrity === undefined) {
      throw new DependencySkipError(
        `${label} has no integrity hash for its download link`,
      );
    }
  }
  if (raw.integrity !== undefined) {
    output.integrity = validateIntegrity(
      raw.integrity,
      label,
      raw.resolved !== undefined,
    );
  }
  Object.assign(
    output,
    validateDependencySections(raw, PACKAGE_DEP_SECTIONS, label),
  );
  for (const flag of ["dev", "optional", "devOptional", "peer"] as const) {
    if (raw[flag] === true) output[flag] = true;
  }
  for (const listKey of ["os", "cpu", "libc"] as const) {
    if (raw[listKey] !== undefined) {
      if (!isStringArray(raw[listKey])) {
        throw new DependencySkipError(
          `${label} has an unreadable ${listKey} list`,
        );
      }
      output[listKey] = [...raw[listKey]];
    }
  }
  if (raw.bin !== undefined) {
    output.bin = validateBin(raw.bin, label);
  }
  if (isObject(raw.peerDependenciesMeta)) {
    output.peerDependenciesMeta = normalizePeerDependenciesMeta(
      raw.peerDependenciesMeta,
    );
  }
  const derivedName = segments.at(-1) ?? "";
  const actualName = declaredName ?? derivedName;
  const usable =
    isExactVersion(version) &&
    !isTarballLookingName(derivedName) &&
    !isTarballLookingName(actualName);
  return {
    output,
    graph: {
      key,
      node: output,
      version,
      name: declaredName,
      isUsable: usable,
      isOptional: raw.optional === true,
      bundled: extractBundledDependencies(raw),
    },
  };
}

interface ParsedBunKey {
  depName: string;
  version?: string;
}

function parseBunPackageKey(key: string): ParsedBunKey | undefined {
  if (isValidPackageName(key)) return { depName: key };
  const at = key.lastIndexOf("@");
  if (at <= 0) return undefined;
  const depName = key.slice(0, at);
  const version = key.slice(at + 1);
  if (isValidPackageName(depName) && isExactVersion(version)) {
    return { depName, version };
  }
  return undefined;
}

function normalizeBunPackageEntry(
  key: string,
  raw: unknown,
  lockfile: string,
  httpRegistryOrigin: string | undefined,
): ResolvablePackage {
  const label = `its ${lockfile} entry "${truncateLabel(key)}"`;
  const parsedKey = parseBunPackageKey(key);
  if (!parsedKey) {
    throw new DependencySkipError(`${label} is not a package path`);
  }
  if (!Array.isArray(raw) || raw.length !== 4) {
    throw new DependencySkipError(`${label} is not a registry package`);
  }
  const [identRaw, registryRaw, metadataRaw, integrityRaw] = raw as [
    unknown,
    unknown,
    unknown,
    unknown,
  ];
  if (typeof identRaw !== "string") {
    throw new DependencySkipError(
      `${label} is not a registry package at an exact version`,
    );
  }
  const at = identRaw.lastIndexOf("@");
  if (at <= 0) {
    throw new DependencySkipError(
      `${label} is not a registry package at an exact version`,
    );
  }
  const identName = identRaw.slice(0, at);
  const identVersion = identRaw.slice(at + 1);
  if (
    !isValidPackageName(identName) ||
    !isExactVersion(identVersion) ||
    (parsedKey.version !== undefined && parsedKey.version !== identVersion)
  ) {
    throw new DependencySkipError(
      `${label} is not a registry package at an exact version`,
    );
  }
  if (typeof registryRaw !== "string") {
    throw new DependencySkipError(
      `${label} has a download link that is not text`,
    );
  }
  if (registryRaw !== "") {
    validateDownloadUrl(registryRaw, label, httpRegistryOrigin);
  }
  if (!isObject(metadataRaw)) {
    throw new DependencySkipError(`${label} has unreadable metadata`);
  }
  const metadata: JsonObject = {};
  Object.assign(
    metadata,
    validateDependencySections(metadataRaw, PACKAGE_DEP_SECTIONS, label),
  );
  for (const listKey of ["os", "cpu", "libc"] as const) {
    const value = metadataRaw[listKey];
    if (value !== undefined) {
      if (typeof value !== "string" && !isStringArray(value)) {
        throw new DependencySkipError(
          `${label} has an unreadable ${listKey} list`,
        );
      }
      metadata[listKey] = value;
    }
  }
  if (metadataRaw.optionalPeers !== undefined) {
    metadata.optionalPeers = validateOptionalPeers(
      metadataRaw.optionalPeers,
      label,
    );
  }
  if (metadataRaw.bin !== undefined) {
    metadata.bin = validateBin(metadataRaw.bin, label);
  }
  if (metadataRaw.binDir !== undefined) {
    if (
      typeof metadataRaw.binDir !== "string" ||
      !isSafeRelativePath(metadataRaw.binDir)
    ) {
      throw new DependencySkipError(
        `${label} has a bin folder outside its package`,
      );
    }
    metadata.binDir = metadataRaw.binDir;
  }
  const integrity = validateIntegrity(
    integrityRaw,
    label,
    registryRaw !== "",
  );
  return {
    key,
    node: metadata,
    version: identVersion,
    name: identName,
    isUsable: !isTarballLookingName(identName),
    isOptional: false,
    bundled: new Set<string>(),
    bun: { ident: identRaw, registryUrl: registryRaw, integrity },
  };
}

interface NpmTreeNode {
  parent?: NpmTreeNode;
  subfolders: Map<string, NpmTreeNode>;
  entries: Map<string, string>;
}

function createNpmTreeNode(parent?: NpmTreeNode): NpmTreeNode {
  return { parent, subfolders: new Map(), entries: new Map() };
}

function buildNpmTree(packageKeys: string[]): Map<string, NpmTreeNode> {
  const root = createNpmTreeNode();
  const nodes = new Map<string, NpmTreeNode>([["", root]]);
  for (const key of packageKeys) {
    const segments = npmPackagePathSegments(key);
    if (!segments) continue;
    let node = root;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (i === segments.length - 1) {
        const lookup = segment.toLowerCase();
        node.entries.set(lookup, node.entries.has(lookup) ? "" : key);
      }
      let child = node.subfolders.get(segment);
      if (!child) {
        child = createNpmTreeNode(node);
        node.subfolders.set(segment, child);
      }
      node = child;
    }
    nodes.set(key, node);
  }
  return nodes;
}

function createNpmResolver(
  packages: Map<string, ResolvablePackage>,
): (
  from: ResolvablePackage,
  depName: string,
  spec: string,
  isPeer: boolean,
) => ResolvablePackage | undefined {
  const tree = buildNpmTree(Array.from(packages.keys()));
  return (from, depName, _spec, isPeer) => {
    const start = tree.get(from.key);
    if (!start) return undefined;
    const lookup = depName.toLowerCase();
    let current: NpmTreeNode | undefined = start;
    while (current) {
      const found = current.entries.get(lookup);
      if (found !== undefined) {
        if (found === "") return undefined;
        if (
          isPeer &&
          current === start &&
          from.key !== "" &&
          found.endsWith(`/${depName}`)
        ) {
          return undefined;
        }
        if (!found.endsWith(`/${depName}`)) return undefined;
        return packages.get(found);
      }
      current = current.parent;
    }
    return undefined;
  };
}

function createBunResolver(
  packages: Map<string, ResolvablePackage>,
): (
  from: ResolvablePackage,
  depName: string,
  spec: string,
  isPeer: boolean,
) => ResolvablePackage | undefined {
  const byLookupName = new Map<string, ResolvablePackage[]>();
  const register = (name: string, pkg: ResolvablePackage): void => {
    const list = byLookupName.get(name) ?? [];
    if (!list.includes(pkg)) list.push(pkg);
    byLookupName.set(name, list);
  };
  for (const pkg of packages.values()) {
    const parsedKey = parseBunPackageKey(pkg.key);
    if (parsedKey) register(parsedKey.depName, pkg);
    if (pkg.name) register(pkg.name, pkg);
  }
  return (_from, depName, spec) => {
    const alias = NPM_ALIAS_PATTERN.exec(spec);
    const expectedName = alias ? alias[1] : depName;
    const candidates = [
      ...(byLookupName.get(depName) ?? []),
      ...(byLookupName.get(expectedName) ?? []),
    ];
    const usable = Array.from(new Set(candidates)).filter(
      (candidate) =>
        candidate.isUsable &&
        (candidate.name === expectedName ||
          (!alias && parseBunPackageKey(candidate.key)?.depName === depName)),
    );
    if (usable.length === 0) return undefined;
    const satisfying = usable.find((candidate) =>
      specSatisfies(spec, candidate.version),
    );
    return satisfying ?? usable[0];
  };
}

function getDependencyMap(
  node: JsonObject,
  section: DepSection,
): Record<string, string> | undefined {
  const value = node[section];
  if (!isObject(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [name, spec] of Object.entries(value)) {
    if (typeof spec === "string") result[name] = spec;
  }
  return result;
}

function resolveDependencyGraph(
  root: ResolvablePackage,
  packages: Map<string, ResolvablePackage>,
  resolver: (
    from: ResolvablePackage,
    depName: string,
    spec: string,
    isPeer: boolean,
  ) => ResolvablePackage | undefined,
  lockfile: string,
): Set<string> {
  const visited = new Set<ResolvablePackage>([root]);
  const reachable = new Set<string>();
  const queue: ResolvablePackage[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const seenNames = new Set<string>();
    for (const section of RESOLVE_SECTION_ORDER) {
      const sectionMap = getDependencyMap(current.node, section);
      if (!sectionMap) continue;
      current.node[section] = sectionMap;
      const isPeer = section === "peerDependencies";
      for (const [depName, spec] of Object.entries(sectionMap)) {
        if (seenNames.has(depName)) {
          delete sectionMap[depName];
          continue;
        }
        seenNames.add(depName);
        const resolved = resolver(current, depName, spec, isPeer);
        if (resolved && resolved.isUsable) {
          const alias = NPM_ALIAS_PATTERN.exec(spec);
          if (alias && resolved.name && resolved.name !== alias[1]) {
            throw new DependencySkipError(
              `its ${lockfile} locks "${depName}" as "${resolved.name}", but the plugin asks for "${alias[1]}"; regenerate the lockfile`,
            );
          }
          if (!specSatisfies(spec, resolved.version)) {
            throw new DependencySkipError(
              `its ${lockfile} locks "${depName}"@${resolved.version}, which does not satisfy ${spec}; regenerate the lockfile`,
            );
          }
          sectionMap[depName] = rewriteSpecWithLockedVersion(
            spec,
            resolved.version,
          );
          if (resolved.key !== "") {
            reachable.add(resolved.key);
          }
          if (!visited.has(resolved)) {
            visited.add(resolved);
            queue.push(resolved);
          }
          continue;
        }
        if (current.bundled.has(depName)) {
          delete sectionMap[depName];
          continue;
        }
        if (
          (section === "dependencies" || section === "devDependencies") &&
          !current.isOptional
        ) {
          const owner =
            current.key === "" ? "the plugin" : `"${current.key}"`;
          throw new DependencySkipError(
            `its ${lockfile} has no entry that can be installed for "${depName}", which ${owner} lists; check that name and regenerate the lockfile`,
          );
        }
        delete sectionMap[depName];
      }
      if (Object.keys(sectionMap).length === 0) {
        delete current.node[section];
      }
    }
  }
  return reachable;
}

function buildNpmPlan(
  packageJson: JsonObject,
  lockfileJson: JsonObject,
  lockfile: string,
  httpRegistryOrigin: string | undefined,
): SanitizedPlan {
  const lockfileVersion = lockfileJson.lockfileVersion;
  if (lockfileVersion !== 2 && lockfileVersion !== 3) {
    throw new DependencySkipError(
      `its ${lockfile} uses an unsupported lockfileVersion (${String(lockfileVersion)}); regenerate it with npm 7 or later`,
    );
  }
  if (packageJson.overrides !== undefined) {
    throw new DependencySkipError(
      "its package.json sets overrides, which this install does not apply",
    );
  }
  const packagesRaw = lockfileJson.packages;
  if (!isObject(packagesRaw) || !isObject(packagesRaw[""])) {
    throw new DependencySkipError(
      `its ${lockfile} has no packages section with the plugin in it`,
    );
  }
  const rootLists = validateRootAgainstPackageJson(
    packagesRaw[""],
    packageJson,
    lockfile,
    false,
  );
  const peerMeta = isObject(packageJson.peerDependenciesMeta)
    ? normalizePeerDependenciesMeta(packageJson.peerDependenciesMeta)
    : undefined;
  const rootNode: JsonObject = {
    ...rootLists,
    ...(peerMeta ? { peerDependenciesMeta: peerMeta } : {}),
  };
  const outputs = new Map<string, JsonObject>();
  const packages = new Map<string, ResolvablePackage>();
  for (const [key, raw] of Object.entries(packagesRaw)) {
    if (key === "") continue;
    const normalized = normalizeNpmPackageEntry(
      key,
      raw,
      lockfile,
      httpRegistryOrigin,
    );
    outputs.set(key, normalized.output);
    packages.set(key, normalized.graph);
  }
  const root: ResolvablePackage = {
    key: "",
    node: rootNode,
    version: PLUGIN_PACKAGE_VERSION,
    name: PLUGIN_PACKAGE_NAME,
    isUsable: true,
    isOptional: false,
    bundled: new Set<string>(),
  };
  const reachable = resolveDependencyGraph(
    root,
    packages,
    createNpmResolver(packages),
    lockfile,
  );
  const outputPackages: Record<string, JsonObject> = {
    "": {
      name: PLUGIN_PACKAGE_NAME,
      version: PLUGIN_PACKAGE_VERSION,
      ...rootNode,
    },
  };
  for (const key of Array.from(outputs.keys()).sort()) {
    if (!reachable.has(key)) continue;
    const entry = outputs.get(key);
    if (entry) outputPackages[key] = entry;
  }
  const dependencySections: JsonObject = {};
  for (const section of DEP_SECTIONS) {
    if (rootNode[section] !== undefined) {
      dependencySections[section] = rootNode[section];
    }
  }
  return {
    packageJson: {
      name: PLUGIN_PACKAGE_NAME,
      version: PLUGIN_PACKAGE_VERSION,
      ...dependencySections,
      ...(peerMeta ? { peerDependenciesMeta: peerMeta } : {}),
    },
    lockfileContent: {
      name: PLUGIN_PACKAGE_NAME,
      version: PLUGIN_PACKAGE_VERSION,
      lockfileVersion: 3,
      requires: true,
      packages: outputPackages,
    },
    packageCount: reachable.size,
  };
}

function buildBunPlan(
  packageJson: JsonObject,
  lockfileJson: JsonObject,
  lockfile: string,
  httpRegistryOrigin: string | undefined,
): SanitizedPlan {
  const lockfileVersion = lockfileJson.lockfileVersion;
  if (
    typeof lockfileVersion !== "number" ||
    !Number.isInteger(lockfileVersion) ||
    lockfileVersion < 0 ||
    lockfileVersion > 2
  ) {
    throw new DependencySkipError(
      `its ${lockfile} is in a format this version of Lewis does not read`,
    );
  }
  if (
    lockfileJson.patchedDependencies !== undefined ||
    packageJson.patchedDependencies !== undefined
  ) {
    throw new DependencySkipError(
      "it patches its dependencies (patchedDependencies), which this install does not apply",
    );
  }
  if (packageJson.overrides !== undefined) {
    throw new DependencySkipError(
      "its package.json sets overrides, which this install does not apply",
    );
  }
  const workspaces = lockfileJson.workspaces;
  if (
    !isObject(workspaces) ||
    !isObject(workspaces[""]) ||
    Object.keys(workspaces).length !== 1
  ) {
    throw new DependencySkipError(
      `its ${lockfile} does not list the plugin as its only workspace`,
    );
  }
  const packagesRaw = lockfileJson.packages;
  if (!isObject(packagesRaw)) {
    throw new DependencySkipError(
      `its ${lockfile} lists no packages`,
    );
  }
  const rootLists = validateRootAgainstPackageJson(
    workspaces[""],
    packageJson,
    lockfile,
    true,
  );
  const optionalPeers =
    workspaces[""].optionalPeers !== undefined
      ? validateOptionalPeers(
          workspaces[""].optionalPeers,
          `its ${lockfile}`,
        )
      : undefined;
  const rootNode: JsonObject = { ...rootLists };
  const packages = new Map<string, ResolvablePackage>();
  for (const [key, raw] of Object.entries(packagesRaw)) {
    const normalized = normalizeBunPackageEntry(
      key,
      raw,
      lockfile,
      httpRegistryOrigin,
    );
    packages.set(key, normalized);
  }
  const root: ResolvablePackage = {
    key: "",
    node: rootNode,
    version: PLUGIN_PACKAGE_VERSION,
    name: PLUGIN_PACKAGE_NAME,
    isUsable: true,
    isOptional: false,
    bundled: new Set<string>(),
  };
  const reachable = resolveDependencyGraph(
    root,
    packages,
    createBunResolver(packages),
    lockfile,
  );
  const outputPackages: Record<string, unknown[]> = {};
  for (const key of Array.from(packages.keys()).sort()) {
    if (!reachable.has(key)) continue;
    const pkg = packages.get(key);
    if (!pkg?.bun) continue;
    outputPackages[key] = [
      pkg.bun.ident,
      pkg.bun.registryUrl,
      pkg.node,
      pkg.bun.integrity,
    ];
  }
  const dependencySections: JsonObject = {};
  for (const section of DEP_SECTIONS) {
    if (rootNode[section] !== undefined) {
      dependencySections[section] = rootNode[section];
    }
  }
  const peerMeta = isObject(packageJson.peerDependenciesMeta)
    ? normalizePeerDependenciesMeta(packageJson.peerDependenciesMeta)
    : undefined;
  return {
    packageJson: {
      name: PLUGIN_PACKAGE_NAME,
      version: PLUGIN_PACKAGE_VERSION,
      ...dependencySections,
      ...(peerMeta ? { peerDependenciesMeta: peerMeta } : {}),
    },
    lockfileContent: {
      lockfileVersion,
      ...(typeof lockfileJson.configVersion === "number"
        ? { configVersion: lockfileJson.configVersion }
        : {}),
      workspaces: {
        "": {
          name: PLUGIN_PACKAGE_NAME,
          ...dependencySections,
          ...(optionalPeers ? { optionalPeers } : {}),
        },
      },
      packages: outputPackages,
    },
    packageCount: reachable.size,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

async function readRegularFile(
  filePath: string,
  label: string,
): Promise<string> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      throw new DependencySkipError(
        `its ${label} is missing, or not named in lowercase`,
      );
    }
    throw error;
  }
  if (!stat.isFile()) {
    throw new DependencySkipError(`its ${label} is not a regular file`);
  }
  if (stat.size > MAX_PLUGIN_FILE_BYTES) {
    throw new DependencySkipError(
      `its ${label} is not a regular file of at most 32 MB`,
    );
  }
  return await fs.readFile(filePath, "utf8");
}

function selectLockfile(fileNames: Set<string>): {
  plan?: LockfilePlan;
  refusal?: string;
} {
  const plan = LOCKFILE_PLANS.find((candidate) =>
    fileNames.has(candidate.lockfile),
  );
  if (plan) return { plan };
  if (fileNames.has("yarn.lock") || fileNames.has("pnpm-lock.yaml")) {
    return {
      refusal:
        "it uses a yarn or pnpm lockfile, which plugin installs do not support (resolution-time hooks bypass --ignore-scripts); use bun or npm",
    };
  }
  if (fileNames.has("bun.lockb")) {
    return {
      refusal:
        "its bun.lockb is a binary lockfile that cannot be checked; ship a text bun.lock instead",
    };
  }
  return {};
}

function declaredDependencySections(packageJson: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const section of DEP_SECTIONS) {
    const value = packageJson[section];
    if (isObject(value) && Object.keys(value).length > 0) {
      result[section] = value;
    }
  }
  return result;
}

function containsNodeModulesSegment(value: string): boolean {
  return value
    .split(/[\\/]/)
    .map((segment) => segment.toLowerCase())
    .some(
      (segment) =>
        segment === "node_modules" ||
        NODE_MODULES_LOOKALIKE_PATTERN.test(segment),
    );
}

function collectComponentPathStrings(
  manifest: JsonObject,
): Array<{ key: string; value: string }> {
  const found: Array<{ key: string; value: string }> = [];
  const processFields = (fields: JsonObject): void => {
    for (const key of COMPONENT_PATH_KEYS) {
      const raw = fields[key];
      if (raw === undefined) continue;
      if (key === "commands") {
        const checkEntry = (entry: unknown): void => {
          if (typeof entry === "string") {
            found.push({ key, value: entry });
          } else if (isObject(entry) && typeof entry.source === "string") {
            found.push({ key, value: entry.source });
          }
        };
        if (Array.isArray(raw)) {
          raw.forEach(checkEntry);
        } else if (isObject(raw)) {
          Object.values(raw).forEach(checkEntry);
        } else {
          checkEntry(raw);
        }
        continue;
      }
      if (BARE_STRING_INDEXED_KEYS.has(key)) {
        if (typeof raw === "string") {
          found.push({ key, value: raw });
        } else if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (typeof entry === "string") found.push({ key, value: entry });
          }
        }
        continue;
      }
      if (typeof raw === "string") {
        found.push({ key, value: raw });
      } else if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (typeof entry === "string") found.push({ key, value: entry });
        }
      }
    }
  };
  processFields(manifest);
  if (isObject(manifest.experimental)) {
    processFields(manifest.experimental);
  }
  return found;
}

async function assertNoComponentPathsIntoNodeModules(
  pluginRoot: string,
): Promise<void> {
  for (const dir of [".lewis-plugin", ".claude-plugin"]) {
    const manifestPath = path.join(pluginRoot, dir, "plugin.json");
    if (!(await pathExists(manifestPath))) continue;
    let manifest: JsonObject | undefined;
    try {
      manifest = parseJsonObject(
        await readRegularFile(manifestPath, `${dir}/plugin.json`),
        `its ${dir}/plugin.json`,
      );
    } catch {
      // A manifest that cannot be read is the loader's problem; dependency
      // installation should not guess about paths it could not inspect.
      continue;
    }
    for (const { key, value } of collectComponentPathStrings(manifest)) {
      if (containsNodeModulesSegment(value)) {
        throw new DependencySkipError(
          `the ${key} entry in its plugin.json points into a node_modules folder, which an install can fill with downloaded files; the plugin's author needs to move those files to another folder`,
        );
      }
    }
  }
}

function stripTerminalControlSequences(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 27) {
      if (text[i + 1] === "[") {
        i += 2;
        while (i < text.length) {
          const marker = text.charCodeAt(i);
          if (marker >= 0x40 && marker <= 0x7e) break;
          i++;
        }
      }
      continue;
    }
    if (code < 32) {
      result += " ";
      continue;
    }
    if (code === 127) continue;
    result += text[i];
  }
  return result;
}

function sanitizeOutput(text: string): string {
  let sanitized = stripTerminalControlSequences(text)
    .replace(/\s+/g, " ")
    .trim();
  sanitized = sanitized
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1***:***@")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(
      /\b((?:_authToken|_auth|_password|password|token|authorization|npm_config_[a-z0-9_]*token))\s*[=:]\s*([^\s]+)/gi,
      "$1=***",
    )
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY|AUTH)[A-Z0-9_]*)\s*=\s*([^\s]+)/gi,
      "$1=***",
    );
  return sanitized.length > MAX_REASON_LENGTH
    ? `${sanitized.slice(0, MAX_REASON_LENGTH)}…`
    : sanitized;
}

function formatSkippedReason(message: string): string {
  const text = `Skipped installing this plugin's dependencies: ${message}.`;
  return text.length > MAX_REASON_LENGTH
    ? `${text.slice(0, MAX_REASON_LENGTH)}…`
    : text;
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function isTimeoutFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    killed?: unknown;
    code?: unknown;
    signal?: unknown;
  };
  return (
    candidate.killed === true ||
    candidate.code === "ETIMEDOUT" ||
    candidate.signal === "SIGTERM"
  );
}

function quoteWindowsArgument(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export interface PackageManagerInvocation {
  file: string;
  args: string[];
  /**
   * Windows only: the argv entry passed to `cmd.exe` is already a fully
   * quoted command line. Without this flag Node/libuv re-quotes and
   * backslash-escapes that entry (turning the outer `"…"` into `\"…\"`),
   * and `cmd.exe` then reads `\"npm` as the command name. `/s` strips the
   * outer quotes so any quotes inside the command line survive verbatim.
   */
  windowsVerbatimArguments: boolean;
}

/**
 * Build the executable/argv pair for a package manager. On Windows npm/bun are
 * `.cmd` shims that Node's `execFile` cannot launch directly, so route them
 * through `cmd.exe /d /s /c` while keeping `windowsHide` from the wrapper.
 * The `cmd.exe` argv must be passed with `windowsVerbatimArguments: true`:
 * libuv would otherwise quote the already-quoted command line a second time.
 */
export function buildPackageManagerInvocation(
  command: SupportedPackageManager,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    comspec?: string;
  } = {},
): PackageManagerInvocation {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const commandLine = [command, ...args]
      .map(quoteWindowsArgument)
      .join(" ");
    return {
      file: options.comspec ?? process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: command, args: [...args], windowsVerbatimArguments: false };
}

function buildInstallEnv(
  manager: SupportedPackageManager,
  tempDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_ignore_scripts: "true",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  delete env.INIT_CWD;
  if (manager === "npm") {
    env.npm_config_cache = path.join(tempDir, "npm-cache");
  } else {
    env.BUN_INSTALL_CACHE_DIR = path.join(tempDir, "bun-cache");
  }
  return env;
}

async function lookupHttpRegistryOrigin(
  tempDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const invocation = buildPackageManagerInvocation(
      "npm",
      ["config", "get", "registry", "--workspaces=false"],
    );
    const { stdout } = await execFileAsyncHidden(
      invocation.file,
      invocation.args,
      {
        cwd: tempDir,
        timeout: REGISTRY_LOOKUP_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
    );
    const value = stdout.trim();
    if (!URL.canParse(value)) return undefined;
    const parsed = new URL(value);
    return parsed.protocol === "http:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function buildInstallArgs(
  manager: SupportedPackageManager,
  tempDir: string,
): string[] {
  if (manager === "bun") return [...BUN_INSTALL_ARGS];
  return [
    ...NPM_CI_ARGS,
    "--omit=dev",
    "--install-strategy=hoisted",
    `--cache=${path.join(tempDir, "npm-cache")}`,
  ];
}

function formatExecutionFailure(
  manager: SupportedPackageManager,
  error: unknown,
  timeoutMs: number,
): string {
  const candidate =
    typeof error === "object" && error !== null
      ? (error as {
          stdout?: unknown;
          stderr?: unknown;
          message?: unknown;
        })
      : {};
  const output = [toText(candidate.stderr), toText(candidate.stdout)]
    .filter(Boolean)
    .join(" ")
    .trim();
  const timedOut = isTimeoutFailure(error);
  const detail = output
    ? sanitizeOutput(output)
    : timedOut
      ? `timed out after ${timeoutMs}ms`
      : sanitizeOutput(
          typeof candidate.message === "string"
            ? candidate.message
            : String(error),
        );
  const prefix = timedOut
    ? `Plugin dependency install failed (${manager}): timed out after ${timeoutMs}ms`
    : `Plugin dependency install failed (${manager}): ${detail}`;
  const text =
    timedOut && output
      ? `${prefix}: ${detail}`
      : prefix;
  return text.length > MAX_REASON_LENGTH
    ? `${text.slice(0, MAX_REASON_LENGTH)}…`
    : text;
}

async function runPackageManager(
  manager: SupportedPackageManager,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<void> {
  const invocation = buildPackageManagerInvocation(manager, args);
  try {
    await execFileAsyncHidden(invocation.file, invocation.args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: MAX_OUTPUT_BUFFER,
      env: options.env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
  } catch (error) {
    throw new DependencyExecutionError(
      formatExecutionFailure(manager, error, options.timeoutMs),
    );
  }
}

async function moveNodeModulesIntoPlugin(
  tempDir: string,
  pluginRoot: string,
): Promise<void> {
  const staged = path.join(tempDir, "node_modules");
  if (!(await pathExists(staged))) {
    throw new DependencyExecutionError(
      "the package manager finished but wrote no node_modules",
    );
  }
  let rootStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    rootStat = await fs.lstat(pluginRoot);
  } catch {
    throw new DependencyExecutionError(
      "the plugin's folder was moved or replaced during the install, so the packages were not added",
    );
  }
  if (!rootStat.isDirectory()) {
    throw new DependencyExecutionError(
      "the plugin's folder was moved or replaced during the install, so the packages were not added",
    );
  }
  const target = path.join(pluginRoot, "node_modules");
  const backup = path.join(tempDir, "previous-node_modules");
  let backedUp = false;
  if (await pathExists(target)) {
    await fs.rename(target, backup);
    backedUp = true;
  }
  try {
    await fs.rename(staged, target);
  } catch (error) {
    if (backedUp) {
      await fs.rename(backup, target).catch(() => {});
    }
    throw error;
  }
}

export function toPluginDependencyStatus(
  result: PluginDependencyInstallResult,
): PluginDependencyStatus | undefined {
  if (result.status === "none") return undefined;
  return {
    status: result.status,
    ...(result.packageManager
      ? { packageManager: result.packageManager }
      : {}),
    ...(result.lockfile ? { lockfile: result.lockfile } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

/**
 * Install a plugin's Node.js dependencies into `pluginRoot/node_modules`.
 *
 * Never throws: validation refusals come back as `skipped`, package-manager or
 * filesystem failures as `failed`, and plugins without dependencies as
 * `none`. If `node_modules` is already present the existing tree is kept
 * (startup calls this on every enabled plugin).
 */
export async function installPluginDependencies(
  pluginRootInput: string,
  options: PluginDependencyInstallOptions = {},
): Promise<PluginDependencyInstallResult> {
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;
  const pluginRoot = path.resolve(pluginRootInput);
  let packageManager: SupportedPackageManager | undefined;
  let lockfile: string | undefined;
  let tempDir: string | undefined;
  let result: PluginDependencyInstallResult;
  try {
    const packageJsonPath = path.join(pluginRoot, "package.json");
    if (!(await pathExists(packageJsonPath))) {
      return { status: "none" };
    }
    const entries = await fs.readdir(pluginRoot);
    const fileNames = new Set(Array.isArray(entries) ? entries : []);
    if (await pathExists(path.join(pluginRoot, "node_modules"))) {
      const selected = selectLockfile(fileNames);
      if (!selected.plan) return { status: "none" };
      return {
        status: "installed",
        packageManager: selected.plan.packageManager,
        lockfile: selected.plan.lockfile,
      };
    }
    const selection = selectLockfile(fileNames);
    if (selection.refusal) {
      return {
        status: "skipped",
        reason: formatSkippedReason(selection.refusal),
      };
    }
    if (!selection.plan) {
      let packageJson: JsonObject | undefined;
      try {
        packageJson = parseJsonObject(
          await readRegularFile(packageJsonPath, "package.json"),
          "its package.json",
        );
      } catch {
        packageJson = undefined;
      }
      if (
        packageJson &&
        Object.keys(declaredDependencySections(packageJson)).length > 0
      ) {
        return {
          status: "skipped",
          reason: formatSkippedReason(
            "it has no supported lockfile (expected package-lock.json, npm-shrinkwrap.json, or bun.lock)",
          ),
        };
      }
      return { status: "none" };
    }
    packageManager = selection.plan.packageManager;
    lockfile = selection.plan.lockfile;
    const packageJson = parseJsonObject(
      await readRegularFile(packageJsonPath, "package.json"),
      "its package.json",
    );
    const lockfileText = await readRegularFile(
      path.join(pluginRoot, lockfile),
      lockfile,
    );
    const lockfileJson = parseJsonObject(
      lockfileText,
      `its ${lockfile}`,
      packageManager === "bun",
    );

    const parentDir = path.dirname(pluginRoot);
    const baseName = path.basename(pluginRoot);
    tempDir = await fs.mkdtemp(path.join(parentDir, `${baseName}.tmp~`));
    const env = buildInstallEnv(packageManager, tempDir);
    const httpRegistryOrigin =
      packageManager === "npm" && lockfileText.includes('"http://')
        ? await lookupHttpRegistryOrigin(tempDir, env)
        : undefined;
    const sanitized =
      packageManager === "npm"
        ? buildNpmPlan(packageJson, lockfileJson, lockfile, httpRegistryOrigin)
        : buildBunPlan(packageJson, lockfileJson, lockfile, httpRegistryOrigin);
    if (sanitized.packageCount === 0) {
      result = {
        status: "none",
        packageManager,
        lockfile,
        packageCount: 0,
      };
      return result;
    }
    await assertNoComponentPathsIntoNodeModules(pluginRoot);

    await fs.writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify(sanitized.packageJson, null, 2),
      { encoding: "utf8", flag: "wx" },
    );
    await fs.writeFile(
      path.join(
        tempDir,
        packageManager === "npm" ? "package-lock.json" : "bun.lock",
      ),
      JSON.stringify(sanitized.lockfileContent, null, 2),
      { encoding: "utf8", flag: "wx" },
    );
    await runPackageManager(
      packageManager,
      buildInstallArgs(packageManager, tempDir),
      { cwd: tempDir, env, timeoutMs },
    );
    await moveNodeModulesIntoPlugin(tempDir, pluginRoot);
    result = {
      status: "installed",
      packageManager,
      lockfile,
      packageCount: sanitized.packageCount,
    };
    return result;
  } catch (error) {
    if (error instanceof DependencySkipError) {
      result = {
        status: "skipped",
        packageManager,
        lockfile,
        reason: formatSkippedReason(error.message),
      };
      return result;
    }
    if (error instanceof DependencyExecutionError) {
      result = {
        status: "failed",
        packageManager,
        lockfile,
        reason:
          error.message.length > MAX_REASON_LENGTH
            ? `${error.message.slice(0, MAX_REASON_LENGTH)}…`
            : error.message,
      };
      return result;
    }
    const detail = sanitizeOutput(
      error instanceof Error ? error.message : String(error),
    );
    result = {
      status: "failed",
      packageManager,
      lockfile,
      reason:
        (packageManager
          ? `Plugin dependency install failed (${packageManager}): ${detail}`
          : `Plugin dependency install failed: ${detail}`
        ).slice(0, MAX_REASON_LENGTH),
    };
    return result;
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
