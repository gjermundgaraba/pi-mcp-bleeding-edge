import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { McpClient, McpRequestOptions } from "@earendil-works/pi-mcp";
import { parse } from "yaml";

/** The MCP Skills extension (SEP-2640) as a server declares it under `capabilities.extensions`. */
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

const MAX_PAGES = 64;
const NAME = /^[\da-z]+(?:-[\da-z]+)*$/u;
const DIGEST = /^sha256:[\da-f]{64}$/u;
const MANIFEST = "SKILL.md";

/** A file of a skill, with the size and digest its reads are checked against. */
export interface SkillResource {
  readonly uri: string;
  readonly digest: string;
  readonly size: number;
}

/** A skill as the server lists it: its `SKILL.md` URI, frontmatter, and files. */
export interface Skill {
  readonly uri: string;
  readonly frontmatter: {
    readonly name: string;
    readonly description: string;
  } & Readonly<Record<string, unknown>>;
  /** Every file of the skill, or `"dynamic"` when the server generates them. */
  readonly resources: readonly SkillResource[] | "dynamic";
}

/** A file of a skill as read, checked against the skill's entry. */
export interface SkillFile {
  /** The URI requested: the entry's spelling of the file, or the resolved ref of a `"dynamic"` skill. */
  readonly uri: string;
  readonly mimeType?: string;
  /** Exactly the bytes the entry's digest covers. */
  readonly bytes: Uint8Array;
  readonly text?: string;
  /** Size and digest were checked; `false` only for `"dynamic"` skills. */
  readonly verified: boolean;
  /** The skill's own `SKILL.md` only: its frontmatter, equal to the entry's. */
  readonly frontmatter?: Record<string, unknown>;
  /** The skill's own `SKILL.md` only: the markdown after the frontmatter. */
  readonly body?: string;
}

/** Why a read did not match the skill's entry. */
export type SkillVerificationReason =
  | "unlisted"
  | "size"
  | "digest"
  | "frontmatter";

/** A skill file is not what the server's entry for the skill says. */
export class SkillVerificationError extends Error {
  readonly reason: SkillVerificationReason;
  readonly uri: string;

  constructor(reason: SkillVerificationReason, uri: string, message: string) {
    super(message);
    this.name = "SkillVerificationError";
    this.reason = reason;
    this.uri = uri;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One spelling per file: the parsed URI with each path segment percent-encoded the same way, so
 * `Q&A.md` and `Q%26A.md` name one file. A segment that decodes to `/`, NUL, `.` or `..` has no key.
 */
const fileKey = (uri: string): string | undefined => {
  let url: URL;

  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }

  url.hash = "";

  const segments: string[] = [];

  for (const segment of url.pathname.split("/")) {
    let decoded: string;

    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return undefined;
    }

    if (/[/\0]/u.test(decoded)) {
      return undefined;
    }

    segments.push(encodeURIComponent(decoded));
  }

  return `${url.protocol}//${url.host}${segments.join("/")}${url.search}`;
};

/** The directory of a `SKILL.md` URI's key, without the trailing slash. */
const rootOf = (skillUri: string): string | undefined => {
  const key = fileKey(skillUri);

  if (key?.endsWith(`/${MANIFEST}`) !== true) {
    return undefined;
  }

  const root = key.slice(0, -MANIFEST.length - 1);

  return root.endsWith("/") ? undefined : root;
};

const within = (root: string, key: string): boolean =>
  key.startsWith(`${root}/`) &&
  !key.includes("?") &&
  key
    .slice(root.length + 1)
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");

const folderName = (root: string): string => {
  const url = new URL(root);

  const last = url.pathname.split("/").at(-1) ?? "";

  return decodeURIComponent(last === "" ? url.host : last);
};

const resourceProblems = (
  skillUri: string,
  root: string,
  resources: unknown
): string[] => {
  if (!Array.isArray(resources)) {
    return ['resources must be a list or "dynamic"'];
  }

  const problems: string[] = [];
  const seen = new Set<string>();

  for (const resource of resources) {
    const key =
      isObject(resource) && typeof resource["uri"] === "string"
        ? fileKey(resource["uri"])
        : undefined;

    if (
      key === undefined ||
      !isObject(resource) ||
      typeof resource["digest"] !== "string" ||
      !DIGEST.test(resource["digest"]) ||
      !Number.isSafeInteger(resource["size"]) ||
      Number(resource["size"]) < 0
    ) {
      problems.push(
        `resource ${JSON.stringify(resource)} needs a uri, a sha256 digest and a size`
      );
    } else if (seen.has(key)) {
      problems.push(`resource ${key} is listed twice`);
    } else if (key !== fileKey(skillUri) && !within(root, key)) {
      problems.push(`resource ${key} is outside ${root}`);
    }

    if (key !== undefined) {
      seen.add(key);
    }
  }

  if (!seen.has(fileKey(skillUri) ?? "")) {
    problems.push(`resources must include ${skillUri}`);
  }

  return problems;
};

/** Why `value` is not a skill entry a host may load; empty when it is. */
const entryProblems = (value: unknown): string[] => {
  if (
    !isObject(value) ||
    typeof value["uri"] !== "string" ||
    !isObject(value["frontmatter"])
  ) {
    return ["not an object with uri and frontmatter"];
  }

  const { uri, frontmatter, resources } = value;
  const root = rootOf(uri);

  if (root === undefined) {
    return [`uri ${uri} must end in /${MANIFEST} inside a named directory`];
  }

  const problems: string[] = [];
  const { name, description } = frontmatter;
  const folder = folderName(root);

  if (
    typeof name !== "string" ||
    name.length > 64 ||
    !NAME.test(name) ||
    name !== folder
  ) {
    problems.push(
      `name ${String(name)} must be 1-64 lowercase letters, digits and hyphens, matching ${folder}`
    );
  }

  if (
    typeof description !== "string" ||
    description === "" ||
    [...description].length > 1024
  ) {
    problems.push("description must be 1-1024 characters");
  }

  return resources === "dynamic"
    ? problems
    : [...problems, ...resourceProblems(uri, root, resources)];
};

const isSkill = (value: unknown): value is Skill =>
  entryProblems(value).length === 0;

/** Whether the server declares the Skills extension. */
export const offersSkills = (client: McpClient): boolean =>
  isObject(client.serverCapabilities?.extensions?.[SKILLS_EXTENSION_ID]);

/**
 * Every skill the server lists, walking its pages; none when it does not declare the extension.
 * Entries that are invalid, or whose URI is listed more than once, are left out.
 */
export const listSkills = async (
  client: McpClient,
  options: McpRequestOptions
): Promise<Skill[]> => {
  if (!offersSkills(client)) {
    return [];
  }

  const entries: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await client.request(
      "skills/list",
      cursor === undefined ? {} : { cursor },
      options
    );

    if (!isObject(result) || !Array.isArray(result["skills"])) {
      throw new Error("Invalid skills/list result");
    }

    const listed: unknown[] = result["skills"];

    entries.push(...listed);

    const next = result["nextCursor"];

    if (next === undefined || next === null || next === "") {
      const keys = entries.map((entry) =>
        isObject(entry) && typeof entry["uri"] === "string"
          ? fileKey(entry["uri"])
          : undefined
      );

      return entries.flatMap((entry, index) => {
        const key = keys[index];

        return isSkill(entry) && keys.indexOf(key) === keys.lastIndexOf(key)
          ? [entry]
          : [];
      });
    }

    if (typeof next !== "string" || cursors.has(next)) {
      throw new Error(
        `skills/list returned a bad or repeated cursor: ${JSON.stringify(next)}`
      );
    }

    cursors.add(next);
    cursor = next;
  }

  throw new Error(`skills/list exceeded ${MAX_PAGES} pages`);
};

/** One skill's entry, by its `SKILL.md` URI. */
export const getSkill = async (
  client: McpClient,
  uri: string,
  options: McpRequestOptions
): Promise<Skill> => {
  const result = await client.request("skills/get", { uri }, options);
  const entry = isObject(result) ? result["skill"] : undefined;

  if (!isSkill(entry)) {
    throw new Error(
      `skills/get returned an invalid entry for ${uri}: ${entryProblems(entry).join("; ")}`
    );
  }

  if (fileKey(entry.uri) !== fileKey(uri)) {
    throw new Error(`skills/get for ${uri} returned another skill`);
  }

  return entry;
};

const sha256 = (bytes: Uint8Array): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const splitFrontmatter = (
  markdown: string
): { yaml: string; body: string } | undefined => {
  const text = markdown.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");

  const match =
    /^---\n(?<yaml>[\s\S]*?)\n?^---[\t ]*$\n?(?<body>[\s\S]*)$/mu.exec(text);

  return match?.index === 0
    ? { yaml: match.groups?.["yaml"] ?? "", body: match.groups?.["body"] ?? "" }
    : undefined;
};

/** Check a `SKILL.md`'s frontmatter against the entry's. */
const manifestOf = (
  skill: Skill,
  file: SkillFile
): { frontmatter: Record<string, unknown>; body: string; text: string } => {
  let markdown: string;

  try {
    markdown =
      file.text ?? new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  } catch {
    throw new SkillVerificationError(
      "frontmatter",
      file.uri,
      `${file.uri} is not UTF-8`
    );
  }

  const split = splitFrontmatter(markdown);
  let frontmatter: unknown;

  try {
    frontmatter =
      split === undefined
        ? undefined
        : parse(split.yaml, { schema: "core", uniqueKeys: true });
  } catch (error) {
    throw new SkillVerificationError(
      "frontmatter",
      file.uri,
      `the frontmatter of ${file.uri} cannot be read: ${String(error)}`
    );
  }

  if (
    split === undefined ||
    !isObject(frontmatter) ||
    !isDeepStrictEqual(frontmatter, { ...skill.frontmatter })
  ) {
    throw new SkillVerificationError(
      "frontmatter",
      file.uri,
      `the frontmatter of ${file.uri} differs from the skill entry`
    );
  }

  return { frontmatter, body: split.body, text: markdown };
};

/**
 * Read the skill's `SKILL.md`, or the file at `ref` (a path under the skill's root or a URI the
 * entry lists), and check it against `skill`: listed, size and digest, and for `SKILL.md` the
 * frontmatter. A check that fails throws {@link SkillVerificationError}.
 */
export const readSkillFile = async (
  client: McpClient,
  skill: Skill,
  ref: string | undefined,
  options: McpRequestOptions
): Promise<SkillFile> => {
  const root = rootOf(skill.uri);

  if (root === undefined) {
    throw new TypeError(`${skill.uri} is not a ${MANIFEST} URI`);
  }

  const target = fileKey(new URL(ref ?? MANIFEST, `${root}/`).href) ?? "";
  const manifest = target === fileKey(skill.uri);

  const listed =
    skill.resources === "dynamic"
      ? undefined
      : skill.resources.find((resource) => fileKey(resource.uri) === target);

  if (
    skill.resources === "dynamic"
      ? !manifest && !within(root, target)
      : listed === undefined
  ) {
    throw new SkillVerificationError(
      "unlisted",
      target,
      `${target} is not a file of the skill ${skill.uri}`
    );
  }

  const uri = listed?.uri ?? (manifest ? skill.uri : target);
  const { contents } = await client.readResource(uri, options);
  const content = contents.find((item) => fileKey(item.uri) === target);

  if (content === undefined) {
    throw new Error(`resources/read returned no contents for ${uri}`);
  }

  const text = "text" in content ? content.text : undefined;

  const bytes =
    "text" in content
      ? new TextEncoder().encode(content.text)
      : Buffer.from(content.blob, "base64");

  if (listed !== undefined && bytes.byteLength !== listed.size) {
    throw new SkillVerificationError(
      "size",
      uri,
      `${uri} is ${bytes.byteLength} bytes; the entry lists ${listed.size}`
    );
  }

  if (listed !== undefined && sha256(bytes) !== listed.digest) {
    throw new SkillVerificationError(
      "digest",
      uri,
      `${uri} has digest ${sha256(bytes)}; the entry lists ${listed.digest}`
    );
  }

  const file: SkillFile = {
    uri,
    ...(content.mimeType === undefined ? {} : { mimeType: content.mimeType }),
    bytes,
    ...(text === undefined ? {} : { text }),
    verified: listed !== undefined,
  };

  return manifest ? { ...file, ...manifestOf(skill, file) } : file;
};
