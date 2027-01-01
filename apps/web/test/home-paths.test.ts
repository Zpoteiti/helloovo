import { describe, expect, it } from "vitest";
import { skillLabel } from "../src/lib/skills";
import { en } from "../src/lib/i18n-en";
import { homeEntries, homePath, homeDestination, initialDirectory, protectedName, skillsLink } from "../src/components/workspace/homePaths";

describe("personal computer file view", () => {
  const folder = (path: string) => ({ type: "folder", name: path.split("/").at(-1)!, path });
  it("shows the assistant directory once and never mutates the physical listing", () => {
    const raw = [folder("skills"), folder("project"), folder(".ovo")];
    expect(homeEntries(raw, "").map(row => row.name)).toEqual(["skills", "project", ".ovo"]);
    expect(raw.map(row => row.path)).toEqual(["skills", "project", ".ovo"]);
    expect(homeEntries([folder(".ovo")], "").map(row => row.name)).toEqual([".ovo"]);
    expect(homeEntries([], "")).toEqual([]);
    expect(homeEntries([folder("project/skills")], "project")).toEqual([folder("project/skills")]);
    const incoming = { ...folder("skills"), folderId: "fld_example" };
    expect(homeEntries([incoming], "")).toContainEqual(incoming);
  });
  it("keeps namesakes and the real package directory distinct from virtual settings", () => {
    const files = homeEntries([folder(".ovo/skills")], ".ovo");
    expect(files.map(file => file.name)).toEqual(["skills", "settings.json"]);
    expect(files.map(file => file.path)).toEqual([".ovo/skills", "~/.ovo/settings.json"]);
    expect(files.map(file => file.systemEntry)).toEqual(["directory", "settings"]);
    expect(homeEntries([folder("skills")], "")).toEqual([folder("skills")]);
    expect(homeEntries([folder("Recovered/ovo/skills")], "Recovered/ovo")).toEqual([folder("Recovered/ovo/skills")]);
  });
  it("keeps package paths reversible and protects only the reserved entries", () => {
    for (const item of ["skills/报告/data.csv", ".ovo/skills/reader/SKILL.md", "project/skills/test.md"]) {
      expect(homeDestination(homePath(item))).toBe(item);
      expect(homeDestination("/home/ovo/" + item)).toBe(item);
    }
    expect(homePath("")).toBe("~");
    expect(homePath(".ovo/skills/文档")).toBe("~/.ovo/skills/文档");
    expect(homePath("skills/文档")).toBe("~/skills/文档");
    const raw = [".index.json", ".builtin-manifest.json", "custom.md"].map(name => ({ name, type: "file", path: ".ovo/skills/" + name }));
    expect(homeEntries(raw, ".ovo/skills")).toEqual([raw[2]]);
    expect(homeEntries(raw, ".ovo/skills/pkg")).toEqual(raw);
    expect(protectedName(".ovo/skills")).toBe(true);
    expect(protectedName(".ovo/skills/.index.json")).toBe(true);
    expect(protectedName(".ovo/skills/my-project")).toBe(false);
    expect(protectedName("skills")).toBe(false);
    expect(protectedName(".config")).toBe(true);
  });
  it("recognizes only an exact skill link and never treats a link as an arbitrary file path", () => {
    const from = (id?: string) => initialDirectory(new URL(skillsLink(id), "https://example.invalid").searchParams.get("path"));
    expect(from()).toEqual(["", ".ovo", ".ovo/skills"]);
    expect(from("预算")).toEqual(["", ".ovo", ".ovo/skills", ".ovo/skills/预算"]);
    for (const id of ["..", "x/y", "x\\y", ".hidden", "../elsewhere"]) expect(from(id)).toEqual([""]);
    expect(initialDirectory("~/.config")).toEqual([""]);
  });
});

describe("skill labels", () => {
  it("keeps localized labels out of user-authored instructions and custom names", () => {
    const builtin = { id: "self-config", source: "builtin", builtinStatus: "official", name: "Setup", description: "Internal instructions" } as const;
    const t = (key: keyof typeof en) => en[key];
    expect(skillLabel(builtin, t)).toMatchObject({ name: "OvO settings", description: en["mcp.selfDesc"] });
    expect(builtin.description).toBe("Internal instructions");
    for (const edited of [
      { ...builtin, builtinStatus: "customized" as const }, { ...builtin, source: "user" },
      { ...builtin, id: "new-feature" }, { ...builtin, builtinStatus: "customized_outdated" as const },
    ]) expect(skillLabel(edited, t)).toMatchObject({ name: "Setup", description: "Internal instructions" });
  });
});
