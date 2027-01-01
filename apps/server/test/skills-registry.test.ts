import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SKILLS,
  SKILLS_INDEX_REL,
  SkillEncodingError,
  clearSkillsCacheForTests,
  decodeSkillUtf8,
  ensureUserBuiltinSkills,
  filterSkillsForPrompt,
  formatAvailableSkillsBlock,
  formatSkillMarkdown,
  invalidateSkillsIndex,
  listWorkspaceSkills,
  parseSkillDocument,
  parseSkillFrontmatter,
  resetBuiltinSkill,
  slugifySkillId,
  updateSkillDocument,
} from "../src/skills/registry.js";
import { isValidSkillId } from "@helloovo/shared";
import { FROZEN_TOOL_NAMES, executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  const { workspaces } = await import("../src/db/schema.js");
  return { db: createSimpleSelectDb(table => table === workspaces ? [{ storagePrefix: "users/u1/workspace" }] : []) };
});

afterEach(() => {
  clearSkillsCacheForTests();
});

function toolCtx(storage: InMemoryWorkspaceStorage): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "build",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "users/user-1/workspace",
    storage,
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("unused");
      },
    },
    getSandbox: async () => {
      throw new Error("unused");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => ({ approved: true })),
  };
}

describe("workspace-backed skills registry", () => {
  it("guides repository imports to preserve resources and resolves a skill while compute is disabled", async () => {
    const selfConfig = BUILTIN_SKILLS.find(s => s.id === "self-config")!.content;
    for (const term of ["mktemp -d", "templates/", "assets/", "relative paths", "lockfiles"]) {
      expect(selfConfig).toContain(term);
    }
    const storage = new InMemoryWorkspaceStorage();
    const ctx = toolCtx(storage);
    const prefix = ctx.workspacePrefix + "/.ovo/skills/report/";
    await storage.write(prefix + "SKILL.md", "Prepare report using templates/report.docx");
    await storage.write(prefix + "templates/report.docx", Buffer.from([0x50, 0x4b, 0x03, 0xff]));
    await storage.write(prefix + "assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await storage.write(prefix + "scripts/render.py", "print(42)");
    const list = await listWorkspaceSkills(ctx.userId, storage, ctx.workspacePrefix);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      supportingFileCount: 3, supportingFiles: ["assets/logo.png", "scripts/render.py", "templates/report.docx"],
    });
    const block = formatAvailableSkillsBlock(list);
    expect(block).toContain('ovo_target_device="cloud"');
    expect(block).not.toContain("scripts/render.py");
    const content = await executeFrozenTool(ctx, "read_file", {
      ovo_target_device: "cloud", path: list[0]!.path,
    }, "read-skill");
    expect(JSON.stringify(content)).toContain("Prepare report using templates/report.docx");
  });

  it("removes a whole package across pages and leaves its entry point on partial failure", async () => {
    const { purgeStoragePrefix } = await import("../src/workspaces/service.js");
    const storage = new InMemoryWorkspaceStorage();
    const folder = "users/user-1/workspace/.ovo/skills/report";
    const entry = folder + "/SKILL.md";
    const neighbor = folder + "-other/SKILL.md";
    await storage.write(entry, "# Report");
    await storage.write(neighbor, "# Other");
    for (let i = 0; i < 2050; i++) await storage.write(folder + "/references/" + i + ".md", "reference");
    const del = vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("storage unavailable"));
    const first = await purgeStoragePrefix(folder, storage, entry);
    expect(first).toEqual({ deleted: 2049, failed: 1 });
    expect(await storage.exists(entry)).toBe(true);
    expect(await purgeStoragePrefix(folder, storage, entry)).toEqual({ deleted: 2, failed: 0 });
    expect(del).toHaveBeenLastCalledWith(entry);
    expect(await storage.list(folder)).toEqual([]);
    expect(await storage.exists(neighbor)).toBe(true);
  });

  it("parses YAML frontmatter and degrades gracefully when missing", () => {
    const parsed = parseSkillFrontmatter(
      '---\nname: "Blender Vector"\ndescription: "Stylized NPR"\ncategory: "3D"\ndisabled: true\n---\n\n# Body\nSteps here',
      "vector-style",
    );
    expect(parsed).toMatchObject({
      name: "Blender Vector",
      description: "Stylized NPR",
      category: "3D",
      disabled: true,
    });
    expect(parsed.body).toContain("Steps here");

    const fallback = parseSkillFrontmatter("# Heading\nPlain description line\nMore text", "my-skill");
    expect(fallback.name).toBe("my-skill");
    expect(fallback.description).toBe("Plain description line");
    expect(fallback.disabled).toBe(false);
  });

  it("provisions built-ins, auto-upgrades untouched copies, preserves customized copies, and resets on demand", async () => {
    const storage = new InMemoryWorkspaceStorage();
    const prefix = "users/u1/workspace";

    await ensureUserBuiltinSkills("u1", storage, prefix);
    expect(await storage.exists(`${prefix}/.ovo/skills/co-browser/SKILL.md`)).toBe(true);
    expect(await storage.exists(`${prefix}/.ovo/skills/self-config/SKILL.md`)).toBe(true);

    const list1 = await listWorkspaceSkills("u1", storage, prefix);
    expect(list1.length).toBe(BUILTIN_SKILLS.length);
    expect(await storage.exists(`${prefix}/${SKILLS_INDEX_REL}`)).toBe(true);

    // Simulate untouched file matching previous shipped hash -> auto-upgrades.
    const manifestKey = `${prefix}/.ovo/skills/.builtin-manifest.json`;
    const webSearchKey = `${prefix}/.ovo/skills/web-search/SKILL.md`;
    const oldContent = "---\nname: \"Old\"\ndescription: \"Old\"\n---\nold body\n";
    const { createHash } = await import("node:crypto");
    const oldHash = createHash("sha256").update(oldContent).digest("hex");
    await storage.write(webSearchKey, oldContent);
    const manifest = JSON.parse((await storage.read(manifestKey))!.toString("utf8"));
    manifest.entries["web-search"] = { sha256: oldHash };
    await storage.write(manifestKey, JSON.stringify(manifest));

    // Simulate user-customized file (differs by >0 bytes from manifest hash) -> NEVER overwritten.
    const docKey = `${prefix}/.ovo/skills/documents/SKILL.md`;
    await storage.write(docKey, "---\nname: \"Documents\"\ndescription: \"Custom\"\n---\nmy edits\n");

    clearSkillsCacheForTests();
    await ensureUserBuiltinSkills("u1", storage, prefix, { force: true });

    const upgradedWeb = (await storage.read(webSearchKey))!.toString("utf8");
    expect(upgradedWeb).not.toContain("old body");
    const preservedDoc = (await storage.read(docKey))!.toString("utf8");
    expect(preservedDoc).toContain("my edits");

    // Reset restores official default.
    expect(await resetBuiltinSkill("u1", "documents", storage, prefix)).toBe(true);
    const resetDoc = (await storage.read(docKey))!.toString("utf8");
    expect(resetDoc).not.toContain("my edits");
  });

  it("does not provision on read, resurrect a removed built-in, or hide entries beyond the prompt budget", async () => {
    const storage = new InMemoryWorkspaceStorage(), prefix = "users/many/workspace";
    expect(await listWorkspaceSkills("many", storage, prefix)).toEqual([]);
    expect(await storage.list(prefix)).toEqual([]);
    await ensureUserBuiltinSkills("many", storage, prefix);
    const key = `${prefix}/.ovo/skills/documents/SKILL.md`;
    await storage.delete(key);
    clearSkillsCacheForTests();
    await ensureUserBuiltinSkills("many", storage, prefix, { force: true });
    expect(await storage.exists(key)).toBe(false);
    await resetBuiltinSkill("many", "documents", storage, prefix);
    expect(await storage.exists(key)).toBe(true);
    for (let n = 0; n < 205; n++) {
      await storage.write(`${prefix}/.ovo/skills/000-${n}/SKILL.md`, "Content");
    }
    const { invalidateWorkspaceArchive } = await import("../src/agent/workspace-archive-cache.js");
    const alias = prefix + "/.ovo/skills/000-10";
    await invalidateWorkspaceArchive(alias);
    const write = vi.spyOn(storage, "write"), del = vi.spyOn(storage, "delete");
    const list = await listWorkspaceSkills("many", storage, prefix);
    expect(list).toHaveLength(205 + BUILTIN_SKILLS.length);
    expect(list.filter(s => s.builtinStatus === "official")).toHaveLength(BUILTIN_SKILLS.length);
    expect(write).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    await storage.write(alias + "/SKILL.md", "---\nname: Shared edit\n---\n");
    await invalidateWorkspaceArchive(alias);
    expect((await listWorkspaceSkills("many", storage, prefix)).find(s => s.id === "000-10")?.name).toBe("Shared edit");
    clearSkillsCacheForTests();
    expect((await listWorkspaceSkills("many", storage, prefix)).find(s => s.id === "000-10")?.name).toBe("Shared edit");
  });

  it("scans one level deep, ignores .ovo/skills/ in default glob/grep, and removes top-level skill tool", async () => {
    expect(FROZEN_TOOL_NAMES).not.toContain("skill");

    const storage = new InMemoryWorkspaceStorage();
    const prefix = "users/user-1/workspace";
    await storage.write(`${prefix}/notes.md`, "hello blender world");
    await storage.write(`${prefix}/.ovo/skills/blender/SKILL.md`, "---\nname: blender\ndescription: 3D\n---\nhello blender skill");
    await storage.write(`${prefix}/.ovo/skills/blender/nested/SKILL.md`, "---\nname: nested\ndescription: skip\n---\nnested");
    await storage.write(`${prefix}/.ovo/skills/blender/scripts/render.py`, "print('hi')");

    const found = await listWorkspaceSkills("user-1", storage, prefix);
    expect(found.map((s) => s.id)).toEqual(["blender"]);
    expect(found[0]?.supportingFiles).toEqual(["nested/SKILL.md", "scripts/render.py"]);

    const block = formatAvailableSkillsBlock(found);
    expect(block).toContain("<path>.ovo/skills/blender/SKILL.md</path>");
    expect(block).toContain("read_file");

    const groupFiltered = filterSkillsForPrompt({
      skills: [
        ...found,
        { id: "web-search", name: "Web Search", description: "s", path: ".ovo/skills/web-search/SKILL.md", source: "builtin" },
        { id: "self-config", name: "Self-Config", description: "c", path: ".ovo/skills/self-config/SKILL.md", source: "builtin" },
      ],
      hasCobrowser: false,
      isGroupChannel: true,
    });
    expect(groupFiltered.map((s) => s.id)).toEqual(["web-search"]);

    const ctx = toolCtx(storage);
    const defaultGlob = (await executeFrozenTool(ctx, "glob", { ovo_target_device: "cloud", pattern: "**/*" }, "t1")) as { files: Array<{ path: string }> };
    expect(defaultGlob.files.map((f) => f.path)).toEqual(["notes.md"]);

    const skillsGlob = (await executeFrozenTool(ctx, "glob", { ovo_target_device: "cloud", pattern: "**/*", path: "~/.ovo/skills" }, "t2")) as { files: Array<{ path: string }> };
    expect(skillsGlob.files.some((f) => f.path === ".ovo/skills/blender/SKILL.md")).toBe(true);

    const defaultGrep = (await executeFrozenTool(ctx, "grep", { ovo_target_device: "cloud", pattern: "hello" }, "t3")) as { matches: Array<{ path: string }> };
    expect(defaultGrep.matches.map((m) => m.path)).toEqual(["notes.md"]);

    const skillsGrep = (await executeFrozenTool(ctx, "grep", { ovo_target_device: "cloud", pattern: "hello", path: "/home/ovo/.ovo/skills" }, "t4")) as { matches: Array<{ path: string }> };
    expect(skillsGrep.matches.some((m) => m.path === ".ovo/skills/blender/SKILL.md")).toBe(true);

    await invalidateSkillsIndex("user-1", storage, prefix);
    expect(await storage.exists(`${prefix}/${SKILLS_INDEX_REL}`)).toBe(false);
  });

  it("fails fast when S3 configuration is missing outside test mode", async () => {
    const { createWorkspaceStorage } = await import("../src/storage/index.js");
    expect(() =>
      createWorkspaceStorage({
        nodeEnv: "production",
        s3: { region: "auto", forcePathStyle: false },
      }),
    ).toThrow(/S3_BUCKET/);
  });

  it("generates stable Unicode-safe skill IDs and rejects traversal or invalid IDs", () => {
    expect(slugifySkillId("每周报告")).toBe("每周报告");
    expect(slugifySkillId("每周报告 v2.0")).toBe("每周报告-v2-0");
    expect(slugifySkillId("日本語 スキル")).toBe("日本語-スキル");
    expect(slugifySkillId("cafe\u0301")).toBe("café");
    expect(slugifySkillId("café")).toBe("café");
    expect(slugifySkillId("../../../etc/passwd")).toBe("etc-passwd");
    expect(slugifySkillId(".hidden")).toBe("hidden");
    expect(slugifySkillId("   --  ")).toBe("custom-skill");
    // 4-byte astral CJK ideographs stay within 255 UTF-8 bytes without splitting surrogate pairs.
    const astral = slugifySkillId("𠀀".repeat(70));
    expect(Buffer.byteLength(astral, "utf8")).toBeLessThanOrEqual(255);
    expect(isValidSkillId(astral)).toBe(true);
    expect(Array.from(astral).length).toBe(63);

    expect(isValidSkillId("每周报告")).toBe(true);
    expect(isValidSkillId("v1.2-tool")).toBe(true);
    for (const bad of ["", ".", "..", ".hidden", ".index.json", "a/b", "a\\b", " a", "a ", "a\x00b", "a\uD800b", "中".repeat(90)]) {
      expect(isValidSkillId(bad)).toBe(false);
    }
  });

  it("parses YAML comments, nested fields, block scalars, BOM, CRLF, and rejects malformed metadata or invalid UTF-8", () => {
    const bomCrlf = [
      "\uFEFF---",
      "# top comment",
      'name: "中文技能" # inline name',
      "license: Apache-2.0",
      "metadata:",
      "  author: alice # nested comment",
      "  tags:",
      "    - alpha",
      "    - beta",
      "description: |",
      "  第一行",
      "  第二行",
      "disabled: true # paused for review",
      "---",
      "",
      "# 正文标题",
      "",
      "  keep indent",
      "",
    ].join("\r\n");

    const parsed = parseSkillDocument(bomCrlf, "fallback");
    expect(parsed.frontmatterError).toBeUndefined();
    expect(parsed.name).toBe("中文技能");
    expect(parsed.description).toBe("第一行\n第二行\n");
    expect(parsed.disabled).toBe(true);
    expect(parsed.body).toBe("# 正文标题\r\n\r\n  keep indent\r\n");

    // Toggle off -> on keeps the inline comment on disabled and preserves everything else.
    const reenabled = updateSkillDocument(bomCrlf, "fallback", { enabled: true });
    expect("error" in reenabled).toBe(false);
    if ("error" in reenabled) throw new Error(reenabled.error);
    expect(reenabled.markdown.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(reenabled.markdown).toContain("# top comment\r\n");
    expect(reenabled.markdown).toContain('name: "中文技能" # inline name\r\n');
    expect(reenabled.markdown).toContain("license: Apache-2.0\r\n");
    expect(reenabled.markdown).toContain("author: alice # nested comment\r\n");
    expect(reenabled.markdown).toContain("description: |\r\n  第一行\r\n  第二行\r\n");
    expect(reenabled.markdown).toContain("disabled: false # paused for review\r\n");
    expect(reenabled.markdown.endsWith("\r\n---\r\n\r\n# 正文标题\r\n\r\n  keep indent\r\n")).toBe(true);

    // Updating only name preserves the untouched body and block scalar byte-for-byte.
    const renamed = updateSkillDocument(bomCrlf, "fallback", { name: "新名称" });
    expect("error" in renamed).toBe(false);
    if ("error" in renamed) throw new Error(renamed.error);
    expect(renamed.markdown).toContain('name: "新名称" # inline name\r\n');
    expect(renamed.markdown).toContain("description: |\r\n  第一行\r\n  第二行\r\n");
    expect(renamed.markdown).toContain("# 正文标题\r\n\r\n  keep indent\r\n");

    // Updating a block scalar description keeps block literal style.
    const descUpdated = updateSkillDocument(bomCrlf, "fallback", { description: "Line A\nLine B\nLine C\n" });
    expect("error" in descUpdated).toBe(false);
    if ("error" in descUpdated) throw new Error(descUpdated.error);
    expect(descUpdated.markdown).toContain("description: |\r\n  Line A\r\n  Line B\r\n  Line C\r\n");

    // Updating body on a CRLF file with LF text (like a browser textarea) preserves CRLF.
    const bodyUpdated = updateSkillDocument(bomCrlf, "fallback", { body: "New line 1\nNew line 2\n" });
    expect("error" in bodyUpdated).toBe(false);
    if ("error" in bodyUpdated) throw new Error(bodyUpdated.error);
    expect(bodyUpdated.markdown.endsWith("\r\n---\r\n\r\nNew line 1\r\nNew line 2\r\n")).toBe(true);
    expect(bodyUpdated.markdown).toContain("# top comment\r\n");

    // Unclosed, invalid YAML, duplicate keys, non-mapping, oversized, and wrong scalar types all report errors.
    for (const invalid of [
      "---\nname: unclosed\nbody",
      "---\nname: [broken\n---\nbody",
      "---\nname: a\nname: b\n---\nbody",
      "---\nname: a\nName: b\n---\nbody",
      "---\n- item\n---\nbody",
      `---\nname: ok\nextra: "${"x".repeat(17 * 1024)}"\n---\nbody`,
      "---\nname: { nested: true }\n---\nbody",
      "---\ndisabled: maybe\n---\nbody",
    ]) {
      const bad = parseSkillFrontmatter(invalid, "fallback");
      expect(bad.frontmatterError).toBeTruthy();
      expect(bad.description).toBe("");
      expect("error" in updateSkillDocument(invalid, "fallback", { name: "Overwrite" })).toBe(true);
      expect("error" in updateSkillDocument(invalid, "fallback", { body: "Overwrite" })).toBe(true);
    }

    // Empty and comment-only frontmatter remain valid and editable.
    const fromEmpty = updateSkillDocument("---\n---\n\nBody\n", "empty", { name: "Added" });
    expect("error" in fromEmpty).toBe(false);
    if (!("error" in fromEmpty)) {
      expect(fromEmpty.markdown).toBe("---\nname: Added\n---\n\nBody\n");
    }
    const fromCommentOnly = updateSkillDocument("---\n# keep me\n---\nBody\n", "c", { name: "Added" });
    expect("error" in fromCommentOnly).toBe(false);
    if (!("error" in fromCommentOnly)) {
      expect(fromCommentOnly.markdown).toContain("# keep me");
      expect(fromCommentOnly.markdown).toContain("name: Added");
    }

    // Removing an uncommented disabled flag deletes it cleanly.
    const created = formatSkillMarkdown({ name: "Disabled", description: "line1\nline2", category: "Custom", disabled: true, body: "hi" });
    const enabledAgain = updateSkillDocument(created, "disabled", { enabled: true });
    expect("error" in enabledAgain).toBe(false);
    if (!("error" in enabledAgain)) {
      expect(enabledAgain.markdown).not.toContain("disabled:");
      expect(enabledAgain.description).toBe("line1\nline2");
    }

    // Invalid UTF-8 throws instead of substituting U+FFFD; valid BOM is preserved.
    expect(() => decodeSkillUtf8(Buffer.from([0x61, 0xff, 0x62]))).toThrow(SkillEncodingError);
    expect(decodeSkillUtf8(Buffer.from("\uFEFF你好", "utf8"))).toBe("\uFEFF你好");
  });
});
