import { afterEach, describe, expect, it } from "vitest";
import {
  CIRCLECI_PROFILE,
  GITLAB_PROFILE,
  GRAFANA_PROFILE,
  type HttpFakeProfile,
  HttpFakeProvider,
  HUBSPOT_PROFILE,
  JIRA_PROFILE,
  KUBERNETES_PROFILE,
  NEON_PROFILE,
  PAGERDUTY_PROFILE,
  SENTRY_PROFILE,
} from "../src/index.ts";

// The tests below read loose JSON replies, so `json()` answers with an untyped object here.
// biome-ignore lint/suspicious/noExplicitAny: loose JSON in tests
type Loose = any;
declare global {
  interface Response {
    json(): Promise<Loose>;
  }
}

const open: HttpFakeProvider[] = [];

async function start(profile: HttpFakeProfile) {
  const fake = new HttpFakeProvider({ profile });
  open.push(fake);
  return { fake, url: await fake.listen() };
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
});

describe("Kubernetes profile (API conventions)", () => {
  const json = { "content-type": "application/json" };

  it("serves discovery and an empty list", async () => {
    const { url } = await start(KUBERNETES_PROFILE);
    expect(await (await fetch(`${url}/api`)).json()).toMatchObject({ kind: "APIVersions" });
    const pods = await fetch(`${url}/api/v1/namespaces/default/pods`);
    expect(await pods.json()).toMatchObject({ kind: "PodList", items: [] });
  });

  it("creates a named object once and refuses the second create as AlreadyExists", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    const body = JSON.stringify({ metadata: { name: "web" }, spec: {} });
    const a = await fetch(`${url}/api/v1/namespaces/default/pods`, {
      method: "POST",
      headers: json,
      body,
    });
    const b = await fetch(`${url}/api/v1/namespaces/default/pods`, {
      method: "POST",
      headers: json,
      body,
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(409);
    expect(await b.json()).toMatchObject({ reason: "AlreadyExists" });
    expect(fake.effects()).toHaveLength(1);
    const got = await fetch(`${url}/api/v1/namespaces/default/pods/web`);
    expect(got.status).toBe(200);
  });

  it("makes a new object each time when the name is generated", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    const body = JSON.stringify({ metadata: { generateName: "job-" } });
    await fetch(`${url}/api/v1/namespaces/default/pods`, { method: "POST", headers: json, body });
    await fetch(`${url}/api/v1/namespaces/default/pods`, { method: "POST", headers: json, body });
    expect(fake.effects()).toHaveLength(2);
  });

  it("refuses to delete or update what does not exist, without an effect", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    const del = await fetch(`${url}/api/v1/namespaces/default/pods/ghost`, { method: "DELETE" });
    expect(del.status).toBe(404);
    const put = await fetch(`${url}/api/v1/namespaces/default/pods/ghost`, {
      method: "PUT",
      headers: json,
      body: "{}",
    });
    expect(put.status).toBe(404);
    expect(fake.effects()).toHaveLength(0);
  });

  it("does not count an apply that leaves the object unchanged", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    const apply = (body: unknown) =>
      fetch(`${url}/api/v1/namespaces/default/configmaps/cfg?fieldManager=x`, {
        method: "PATCH",
        headers: { "content-type": "application/apply-patch+yaml" },
        body: JSON.stringify(body),
      });
    const first = await apply({ metadata: { name: "cfg" }, data: { a: "1" } });
    const same = await apply({ metadata: { name: "cfg" }, data: { a: "1" } });
    const changed = await apply({ metadata: { name: "cfg" }, data: { a: "2" } });
    expect([first.status, same.status, changed.status]).toEqual([201, 200, 200]);
    expect(fake.effects()).toHaveLength(2);
  });

  it("starts from an empty provider after a reset, and keeps the recorded effects", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    const body = JSON.stringify({ metadata: { name: "web" } });
    const create = () =>
      fetch(`${url}/api/v1/namespaces/default/pods`, { method: "POST", headers: json, body });
    expect((await create()).status).toBe(201);
    expect((await create()).status).toBe(409);
    await fetch(`${url}/__retrysafe/reset`, { method: "POST" });
    expect((await create()).status).toBe(201);
    expect(fake.effects()).toHaveLength(2);
  });

  it("deletes an existing object once; the second delete is refused", async () => {
    const { fake, url } = await start(KUBERNETES_PROFILE);
    await fetch(`${url}/api/v1/namespaces`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ metadata: { name: "team" } }),
    });
    const first = await fetch(`${url}/api/v1/namespaces/team`, { method: "DELETE" });
    const second = await fetch(`${url}/api/v1/namespaces/team`, { method: "DELETE" });
    expect([first.status, second.status]).toEqual([200, 404]);
    expect(fake.effects()).toHaveLength(2);
  });
});

describe("Documented reply shapes (GitLab, Sentry, Jira, HubSpot)", () => {
  const json = { "content-type": "application/json" };
  const post = (url: string, body: unknown) =>
    fetch(url, { method: "POST", headers: json, body: JSON.stringify(body) });

  it("GitLab: a new issue and a new merge request carry the fields the API documents", async () => {
    const { fake, url } = await start(GITLAB_PROFILE);
    const issue = await (
      await post(`${url}/api/v4/projects/group%2Frepo/issues`, { title: "t", description: "d" })
    ).json();
    expect(issue).toMatchObject({
      iid: 1,
      state: "opened",
      title: "t",
      description: "d",
      assignees: [],
      milestone: null,
      closed_at: null,
    });
    expect(issue.author).toMatchObject({ username: "retrysafe-test" });
    const mr = await (
      await post(`${url}/api/v4/projects/group%2Frepo/merge_requests`, {
        title: "m",
        source_branch: "a",
        target_branch: "b",
      })
    ).json();
    expect(mr).toMatchObject({ source_branch: "a", target_branch: "b", merged_at: null });
    // A note is not shaped: it falls back to the generic reply. Nothing is deduplicated.
    await post(`${url}/api/v4/projects/group%2Frepo/issues/1/notes`, { body: "x" });
    await post(`${url}/api/v4/projects/group%2Frepo/issues`, { title: "t" });
    expect(fake.effects()).toHaveLength(4);
  });

  it("Sentry: a new team has an id, a slug made from the name, and the name", async () => {
    const { url } = await start(SENTRY_PROFILE);
    const team = await (
      await post(`${url}/api/0/organizations/acme/teams/`, { name: "Retrysafe Test" })
    ).json();
    expect(team).toMatchObject({ slug: "retrysafe-test", name: "Retrysafe Test" });
    expect(typeof team.id).toBe("string");
    const project = await (
      await post(`${url}/api/0/teams/acme/core/projects/`, { name: "App", slug: "my-app" })
    ).json();
    expect(project).toMatchObject({ slug: "my-app", name: "App" });
  });

  it("Sentry: a new client key has an id, a name, a public DSN and a creation time", async () => {
    const { fake, url } = await start(SENTRY_PROFILE);
    const make = () => post(`${url}/api/0/projects/acme/app/keys/`, { name: "Production" });
    const first = await (await make()).json();
    const second = await (await make()).json();
    expect(first).toMatchObject({ name: "Production", isActive: true });
    expect(first.dsn.public).toContain("@");
    expect(Number.isNaN(Date.parse(first.dateCreated))).toBe(false);
    expect(second.id).not.toBe(first.id);
    expect(fake.effects()).toHaveLength(2);
  });

  it("PagerDuty: a new incident and a new note carry the documented fields", async () => {
    const { url } = await start(PAGERDUTY_PROFILE);
    const incident = await (
      await post(`${url}/incidents`, {
        incident: { title: "down", service: { id: "P1", type: "service_reference" } },
      })
    ).json();
    expect(incident.incident).toMatchObject({
      type: "incident",
      title: "down",
      status: "triggered",
      urgency: "high",
      service: { id: "P1" },
    });
    expect(typeof incident.incident.incident_number).toBe("number");
    const note = await (
      await post(`${url}/incidents/P1/notes`, { note: { content: "looking" } })
    ).json();
    expect(note.note).toMatchObject({ content: "looking", user: { type: "user_reference" } });
    expect(Number.isNaN(Date.parse(note.note.created_at))).toBe(false);
  });

  it("CircleCI: project, pipeline definitions, a pipeline run and a workflow re-run", async () => {
    const { fake, url } = await start(CIRCLECI_PROFILE);
    const project = await (await fetch(`${url}/api/v2/project/gh/acme/app`)).json();
    expect(project).toMatchObject({ slug: "gh/acme/app", name: "app" });
    expect(project.id).toMatch(/^[0-9a-f-]{36}$/);
    const defs = await (
      await fetch(`${url}/api/v2/projects/${project.id}/pipeline-definitions`)
    ).json();
    expect(defs.items[0]).toMatchObject({ name: "build" });
    const run = await (await post(`${url}/api/v2/project/gh/acme/app/pipeline/run`, {})).json();
    expect(run).toMatchObject({ state: "created", number: 1 });
    const flow = await (await fetch(`${url}/api/v2/workflow/abc`)).json();
    expect(flow).toMatchObject({ id: "abc", name: "build", pipeline_number: 1 });
    const again = await (await post(`${url}/api/v2/workflow/abc/rerun`, {})).json();
    expect(again.workflow_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.effects()).toHaveLength(2);
  });

  it("Neon: who the key belongs to, a new project with its default branch and database", async () => {
    const { fake, url } = await start(NEON_PROFILE);
    expect(await (await fetch(`${url}/api/v2/auth`)).json()).toMatchObject({
      auth_method: "api_key_user",
    });
    const me = await (await fetch(`${url}/api/v2/users/me`)).json();
    expect(typeof me.id).toBe("string");
    const made = await (await post(`${url}/api/v2/projects`, { project: { name: "demo" } })).json();
    expect(made.project.name).toBe("demo");
    expect(made.branch.project_id).toBe(made.project.id);
    expect(made.databases[0]).toMatchObject({ name: "neondb", owner_name: "neondb_owner" });
    const uri = await (
      await fetch(`${url}/api/v2/projects/${made.project.id}/connection_uri`)
    ).json();
    expect(uri.uri).toContain("postgresql://");
    await post(`${url}/api/v2/projects`, { project: { name: "demo" } });
    expect(fake.effects()).toHaveLength(2);
  });

  it("Grafana: an annotation answers 200 with its id; an incident answers with the incident", async () => {
    const { fake, url } = await start(GRAFANA_PROFILE);
    const note = await post(`${url}/api/annotations`, { text: "x" });
    expect(note.status).toBe(200);
    expect(await note.json()).toMatchObject({ message: "Annotation added", id: 1 });
    const incident = await (
      await post(
        `${url}/api/plugins/grafana-irm-app/resources/api/v1/IncidentsService.CreateIncident`,
        { title: "down", severity: "major" },
      )
    ).json();
    expect(incident.incident).toMatchObject({ title: "down", severity: "major", status: "active" });
    expect(fake.effects()).toHaveLength(2);
  });

  it("Jira: a new issue has an id, a key built from the project key, and a self link", async () => {
    const { fake, url } = await start(JIRA_PROFILE);
    const make = () =>
      post(`${url}/rest/api/2/issue`, { fields: { project: { key: "ABC" }, summary: "s" } });
    const first = await (await make()).json();
    const second = await (await make()).json();
    expect(first.key).toBe("ABC-1");
    expect(second.key).toBe("ABC-2");
    expect(first.self).toContain("/rest/api/2/issue/");
    expect(fake.effects()).toHaveLength(2);
  });

  it("HubSpot: a batch create answers with one result per input", async () => {
    const { url } = await start(HUBSPOT_PROFILE);
    const reply = await (
      await post(`${url}/crm/v3/objects/contacts/batch/create`, {
        inputs: [{ properties: { firstname: "A" } }, { properties: { firstname: "B" } }],
      })
    ).json();
    expect(reply.status).toBe("COMPLETE");
    expect(reply.results).toHaveLength(2);
    expect(reply.results[0].properties).toEqual({ firstname: "A" });
  });
});
