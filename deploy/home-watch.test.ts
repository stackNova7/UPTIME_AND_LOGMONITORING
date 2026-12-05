import { describe as group, expect, it } from "vitest";
// @ts-expect-error plain ES module without type declarations; the workflow imports it as is
import { describe, recordHomeState } from "./home-watch.mjs";

type Call = [string, Record<string, unknown>];

/** A stand-in for the Octokit client actions/github-script provides, recording each call. */
function fakeGitHub(opts: { openIssue?: number; labelExists?: boolean; assignFails?: boolean } = {}) {
  const calls: Call[] = [];
  const rec = (name: string, result: unknown = {}) => async (args: Record<string, unknown>) => {
    calls.push([name, args]);
    return result;
  };
  const github = {
    rest: {
      issues: {
        listForRepo: rec("listForRepo", { data: opts.openIssue ? [{ number: opts.openIssue }] : [] }),
        getLabel: async (args: Record<string, unknown>) => {
          calls.push(["getLabel", args]);
          if (!opts.labelExists) throw Object.assign(new Error("Not Found"), { status: 404 });
          return {};
        },
        createLabel: rec("createLabel"),
        create: async (args: Record<string, unknown>) => {
          calls.push(["create", args]);
          if (opts.assignFails && args.assignees) throw Object.assign(new Error("Validation Failed"), { status: 422 });
          return {};
        },
        createComment: rec("createComment"),
        update: rec("update"),
      },
    },
  };
  return { github, calls, names: () => calls.map((c) => c[0]) };
}

const base = { owner: "me", repo: "monitor", assignee: "me", now: new Date("2026-12-02T08:30:00Z") };

group("home watch", () => {
  it("opens one assigned issue when the server goes down, without its address", async () => {
    const gh = fakeGitHub();
    expect(await recordHomeState({ ...base, github: gh.github, probe: { status: "000" } })).toBe("opened");
    expect(gh.names()).toEqual(["listForRepo", "getLabel", "createLabel", "create"]);
    const issue = gh.calls.at(-1)![1] as { title: string; body: string; labels: string[]; assignees: string[] };
    expect(issue).toMatchObject({ title: "Home monitor is down", labels: ["home-down"], assignees: ["me"] });
    expect(issue.body).toContain("2026-12-02 08:30 UTC");
    expect(issue.body).toContain("No answer");
    expect(issue.body).not.toMatch(/https?:\/\//);
  });

  it("does nothing more while it stays down, and closes the issue with a comment when it is back", async () => {
    const down = fakeGitHub({ openIssue: 7 });
    expect(await recordHomeState({ ...base, github: down.github, probe: { status: "503", reason: "scheduler" } })).toBe("still down");
    expect(down.names()).toEqual(["listForRepo"]);

    const back = fakeGitHub({ openIssue: 7 });
    expect(await recordHomeState({ ...base, github: back.github, probe: { status: "200" } })).toBe("closed");
    expect(back.names()).toEqual(["listForRepo", "createComment", "update"]);
    expect(back.calls[2]![1]).toMatchObject({ issue_number: 7, state: "closed" });

    const fine = fakeGitHub();
    expect(await recordHomeState({ ...base, github: fine.github, probe: { status: "200" } })).toBe("up");
    expect(fine.names()).toEqual(["listForRepo"]);
  });

  it("still opens the issue when the owner cannot be assigned", async () => {
    const gh = fakeGitHub({ labelExists: true, assignFails: true });
    expect(await recordHomeState({ ...base, github: gh.github, probe: { status: "502" } })).toBe("opened");
    expect(gh.names()).toEqual(["listForRepo", "getLabel", "create", "create"]);
    expect(gh.calls.at(-1)![1]).not.toHaveProperty("assignees");
  });

  it("explains each kind of failure, and never repeats an unknown reason from the server", () => {
    expect(describe({ status: "000" })).toMatch(/No answer/);
    expect(describe({ status: "503", reason: "database" })).toMatch(/database/);
    expect(describe({ status: "503", reason: "scheduler" })).toMatch(/worker/);
    expect(describe({ status: "502" })).toMatch(/app behind it did not/);
    expect(describe({ status: "503", reason: "<script>x</script>" })).not.toContain("script");
    expect(describe({ status: "404" })).toBe("HTTP 404 instead of 200.");
  });
});
