import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SKILLS,
  SKILLS_INDEX_REL,
  clearSkillsCacheForTests,
  ensureUserBuiltinSkills,
  filterSkillsForPrompt,
  formatAvailableSkillsBlock,
  invalidateSkillsIndex,
  listWorkspaceSkills,
  parseSkillFrontmatter,
  resetBuiltinSkill,
} from "../src/skills/registry.js";
import { FROZEN_TOOL_NAMES, executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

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
    expect(await storage.exists(`${prefix}/skills/co-browser/SKILL.md`)).toBe(true);
    expect(await storage.exists(`${prefix}/skills/self-config/SKILL.md`)).toBe(true);

    const list1 = await listWorkspaceSkills("u1", storage, prefix, { ensureBuiltins: false });
    expect(list1.length).toBe(BUILTIN_SKILLS.length);
    expect(await storage.exists(`${prefix}/${SKILLS_INDEX_REL}`)).toBe(true);

    // Simulate untouched file matching previous shipped hash -> auto-upgrades.
    const manifestKey = `${prefix}/skills/.builtin-manifest.json`;
    const webSearchKey = `${prefix}/skills/web-search/SKILL.md`;
    const oldContent = "---\nname: \"Old\"\ndescription: \"Old\"\n---\nold body\n";
    const { createHash } = await import("node:crypto");
    const oldHash = createHash("sha256").update(oldContent).digest("hex");
    await storage.write(webSearchKey, oldContent);
    const manifest = JSON.parse((await storage.read(manifestKey))!.toString("utf8"));
    manifest.entries["web-search"] = { sha256: oldHash };
    await storage.write(manifestKey, JSON.stringify(manifest));

    // Simulate user-customized file (differs by >0 bytes from manifest hash) -> NEVER overwritten.
    const docKey = `${prefix}/skills/documents/SKILL.md`;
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

  it("scans one level deep, ignores skills/ in default glob/grep, and removes top-level skill tool", async () => {
    expect(FROZEN_TOOL_NAMES).not.toContain("skill");

    const storage = new InMemoryWorkspaceStorage();
    const prefix = "users/user-1/workspace";
    await storage.write(`${prefix}/notes.md`, "hello blender world");
    await storage.write(`${prefix}/skills/blender/SKILL.md`, "---\nname: blender\ndescription: 3D\n---\nhello blender skill");
    await storage.write(`${prefix}/skills/blender/nested/SKILL.md`, "---\nname: nested\ndescription: skip\n---\nnested");
    await storage.write(`${prefix}/skills/blender/scripts/render.py`, "print('hi')");

    const found = await listWorkspaceSkills("user-1", storage, prefix, { ensureBuiltins: false });
    expect(found.map((s) => s.id)).toEqual(["blender"]);
    expect(found[0]?.supportingFiles).toEqual(["nested/SKILL.md", "scripts/render.py"]);

    const block = formatAvailableSkillsBlock(found);
    expect(block).toContain("<path>skills/blender/SKILL.md</path>");
    expect(block).toContain("read_file");

    const groupFiltered = filterSkillsForPrompt({
      skills: [
        ...found,
        { id: "web-search", name: "Web Search", description: "s", path: "skills/web-search/SKILL.md", source: "builtin" },
        { id: "self-config", name: "Self-Config", description: "c", path: "skills/self-config/SKILL.md", source: "builtin" },
      ],
      hasCobrowser: false,
      isGroupChannel: true,
    });
    expect(groupFiltered.map((s) => s.id)).toEqual(["web-search"]);

    const ctx = toolCtx(storage);
    const defaultGlob = (await executeFrozenTool(ctx, "glob", { pattern: "**/*" }, "t1")) as { files: Array<{ path: string }> };
    expect(defaultGlob.files.map((f) => f.path)).toEqual(["notes.md"]);

    const skillsGlob = (await executeFrozenTool(ctx, "glob", { pattern: "**/*", path: "skills" }, "t2")) as { files: Array<{ path: string }> };
    expect(skillsGlob.files.some((f) => f.path === "skills/blender/SKILL.md")).toBe(true);

    const defaultGrep = (await executeFrozenTool(ctx, "grep", { pattern: "hello" }, "t3")) as { matches: Array<{ path: string }> };
    expect(defaultGrep.matches.map((m) => m.path)).toEqual(["notes.md"]);

    const skillsGrep = (await executeFrozenTool(ctx, "grep", { pattern: "hello", path: "skills" }, "t4")) as { matches: Array<{ path: string }> };
    expect(skillsGrep.matches.some((m) => m.path === "skills/blender/SKILL.md")).toBe(true);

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
});
