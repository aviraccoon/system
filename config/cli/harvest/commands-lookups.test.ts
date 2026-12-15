import { describe, expect, test } from "bun:test";
import { aliasList, aliasRemove, aliasSet, cmdProjects, cmdTasks, cmdWhoami } from "./commands";
import type { HarvestConfig } from "./config";
import { apiStub, assignment, makeDeps } from "./test-support";

describe("alias commands", () => {
  test("set stores ids + names; remove deletes", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [[assignment({ id: 10, name: "Website" }, null, [{ id: 20, name: "Development" }])]],
    });
    const { deps, configs } = makeDeps(api);
    const set = await aliasSet(deps, "web", "site", "dev");
    expect(set.text).toBe("alias web → Website / Development");
    expect(configs.at(-1)?.aliases.web?.taskId).toBe(20);
    const removed = aliasRemove(deps, "WEB");
    expect(removed.text).toBe("removed alias web");
    expect(() => aliasRemove(deps, "web")).toThrow('no alias "web"');
  });

  test("list shows the stored ids", () => {
    const cfg: HarvestConfig = {
      aliases: { web: { projectId: 10, projectName: "Website", taskId: 20, taskName: "Development" } },
    };
    const { deps } = makeDeps(apiStub({}), cfg);
    expect(aliasList(deps).text).toBe("  web → 10  Website / 20  Development");
  });

  test("empty list shows the set hint", () => {
    const { deps } = makeDeps(apiStub({}));
    expect(aliasList(deps).text).toBe(
      "no aliases (set with: harvest alias <name> --project <project> [--task <task>])",
    );
  });
});

describe("cmdTasks", () => {
  test("aliases resolve wherever a project is passed", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [assignment({ id: 10, name: "Website", code: "WEB" }, "Acme", [{ id: 20, name: "Development" }])],
      ],
    });
    const cfg: HarvestConfig = {
      aliases: { web: { projectId: 10, projectName: "Website", taskId: null, taskName: null } },
    };
    const { deps } = makeDeps(api, cfg);
    const r = await cmdTasks(deps, "web");
    expect(r.text).toContain("20  Development");
    const json = r.json as { project: { id: number; name: string; code: string | null } };
    expect(json.project.id).toBe(10);
    expect(json.project.code).toBe("WEB");
  });

  test("client-qualified project arg resolves", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [assignment({ id: 10, name: "Website", code: "WEB" }, "Acme Corp", [{ id: 20, name: "Development" }])],
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdTasks(deps, "Acme Corp / Website");
    expect(r.text).toContain("20  Development");
    const json = r.json as { project: { id: number } };
    expect(json.project.id).toBe(10);
  });

  test("numeric project arg matches by id", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      projectAssignments: [
        [assignment({ id: 10, name: "Website", code: "WEB" }, "Acme", [{ id: 20, name: "Development" }])],
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdTasks(deps, "10");
    expect(r.text).toContain("20  Development");
    const json = r.json as { project: { id: number } };
    expect(json.project.id).toBe(10);
  });
});

describe("cmdProjects and cmdWhoami", () => {
  test("projects print client, name, and code", async () => {
    const api = apiStub({
      projectAssignments: [
        [
          assignment({ id: 10, name: "Website", code: "WEB" }, "Acme", [{ id: 20, name: "Development" }]),
          assignment({ id: 11, name: "Internal" }, null, [{ id: 21, name: "Admin" }]),
        ],
      ],
    });
    const { deps } = makeDeps(api);
    const r = await cmdProjects(deps);
    expect(r.text).toBe("10  Acme / Website (WEB)\n11  Internal");
    const json = r.json as { projects: { id: number }[] };
    expect(json.projects.map((p) => p.id)).toEqual([10, 11]);
  });

  test("whoami shows user, timer mode, and cached projects", async () => {
    const api = apiStub({
      me: [{ id: 7, first_name: "A", last_name: "B", email: "a@b.c" }],
      company: [{ wants_timestamp_timers: true }],
    });
    const { deps } = makeDeps(api);
    deps.cache.projects = [{ id: 10, name: "Website", code: null, client: null }];
    const r = await cmdWhoami(deps);
    expect(r.text).toBe("A B <a@b.c> (user id 7)\ntimer mode: start/end times\ncached projects: 1");
    const json = r.json as { user: { id: number }; timestampTimers: boolean };
    expect(json.user.id).toBe(7);
    expect(json.timestampTimers).toBe(true);
  });
});
