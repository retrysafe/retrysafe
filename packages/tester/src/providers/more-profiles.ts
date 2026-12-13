/**
 * Fakes for two providers that need more than "a header carries a key".
 *
 * GitHub: only the scopes header the server reads before it offers tools.
 *
 * Kubernetes: no provider-side idempotency key. The fake follows the documented API conventions: a name is
 * unique inside its namespace and kind, creating one that exists is refused with 409
 * AlreadyExists, and updating or deleting one that does not exist is refused with 404. A refused
 * request, or an update that leaves the object as it was, changes nothing, so it is not an effect.
 */

import { FIXED_HOST_PROFILES } from "./fixed-host-profiles.ts";
import {
  type ExecuteResult,
  type FakeReply,
  type FakeRequest,
  HTTP_FAKE_PROFILES,
  type HttpFakeProfile,
  type RespondContext,
  withPathRules,
} from "./http-fake.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- Kubernetes ----

interface Resource {
  readonly name: string;
  readonly kind: string;
  readonly namespaced: boolean;
}

const CORE: readonly Resource[] = [
  { name: "namespaces", kind: "Namespace", namespaced: false },
  { name: "nodes", kind: "Node", namespaced: false },
  { name: "pods", kind: "Pod", namespaced: true },
  { name: "services", kind: "Service", namespaced: true },
  { name: "configmaps", kind: "ConfigMap", namespaced: true },
  { name: "secrets", kind: "Secret", namespaced: true },
  { name: "serviceaccounts", kind: "ServiceAccount", namespaced: true },
  { name: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true },
  { name: "events", kind: "Event", namespaced: true },
];
const APPS: readonly Resource[] = [
  { name: "deployments", kind: "Deployment", namespaced: true },
  { name: "statefulsets", kind: "StatefulSet", namespaced: true },
  { name: "daemonsets", kind: "DaemonSet", namespaced: true },
  { name: "replicasets", kind: "ReplicaSet", namespaced: true },
];
const BATCH: readonly Resource[] = [
  { name: "jobs", kind: "Job", namespaced: true },
  { name: "cronjobs", kind: "CronJob", namespaced: true },
];
const GROUPS: Readonly<Record<string, readonly Resource[]>> = {
  "": CORE,
  apps: APPS,
  batch: BATCH,
};
const VERBS = ["create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"];

function status(code: number, reason: string, message: string): FakeReply {
  return {
    status: code,
    body: {
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Failure",
      message,
      reason,
      code,
    },
  };
}

interface K8sPath {
  readonly group: string;
  readonly version: string;
  readonly namespace: string | undefined;
  readonly resource: string;
  readonly name: string | undefined;
  readonly sub: string | undefined;
}

function parseK8sPath(path: string): K8sPath | undefined {
  const parts = path.split("/").filter((p) => p !== "");
  let group = "";
  let version = "";
  let rest: string[];
  if (parts[0] === "api" && parts[1] !== undefined) {
    version = parts[1];
    rest = parts.slice(2);
  } else if (parts[0] === "apis" && parts[1] !== undefined && parts[2] !== undefined) {
    group = parts[1];
    version = parts[2];
    rest = parts.slice(3);
  } else {
    return undefined;
  }
  let namespace: string | undefined;
  if (rest[0] === "namespaces" && rest.length >= 3 && rest[1] !== undefined) {
    namespace = rest[1];
    rest = rest.slice(2);
  }
  const resource = rest[0];
  if (resource === undefined) return undefined;
  return { group, version, namespace, resource, name: rest[1], sub: rest[2] };
}

function kindOf(p: K8sPath, body: unknown): string {
  if (isRecord(body) && typeof body.kind === "string") return body.kind;
  const known = (GROUPS[p.group] ?? []).find((r) => r.name === p.resource);
  return known?.kind ?? `${p.resource.charAt(0).toUpperCase()}${p.resource.slice(1, -1)}`;
}

function keyOf(p: K8sPath, name: string): string {
  return `${p.group}|${p.version}|${p.namespace ?? ""}|${p.resource}|${name}`;
}

function merge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    const current = target[k];
    if (isRecord(v) && isRecord(current)) merge(current, v);
    else if (v === null) delete target[k];
    else target[k] = v;
  }
}

function stored(context: RespondContext, key: string): Record<string, unknown> | undefined {
  const value = context.store.get(key);
  return isRecord(value) ? value : undefined;
}

let uidCounter = 0;

function k8sExecute(request: FakeRequest, context: RespondContext): ExecuteResult | undefined {
  const p = parseK8sPath(request.path);
  if (p === undefined) return undefined;
  const body = request.json;
  const refuse = (reply: FakeReply): ExecuteResult => ({ reply, effect: false });
  const ok = (reply: FakeReply): ExecuteResult => ({ reply, effect: true });
  const success: FakeReply = {
    status: 200,
    body: { kind: "Status", apiVersion: "v1", metadata: {}, status: "Success", code: 200 },
  };

  if (request.method === "POST") {
    if (p.name !== undefined)
      return ok({ status: 201, body: isRecord(body) ? body : success.body });
    if (!isRecord(body)) return refuse(status(400, "BadRequest", "the body is not an object"));
    const metadata = isRecord(body.metadata) ? { ...body.metadata } : {};
    let name = typeof metadata.name === "string" ? metadata.name : undefined;
    if (name === undefined && typeof metadata.generateName === "string") {
      uidCounter += 1;
      name = `${metadata.generateName}${String(uidCounter).padStart(5, "0")}`;
    }
    if (name === undefined) return refuse(status(422, "Invalid", "metadata.name is required"));
    const key = keyOf(p, name);
    if (context.store.has(key)) {
      return refuse(status(409, "AlreadyExists", `${p.resource} "${name}" already exists`));
    }
    uidCounter += 1;
    const object = {
      ...body,
      kind: kindOf(p, body),
      apiVersion: p.group === "" ? p.version : `${p.group}/${p.version}`,
      metadata: {
        ...metadata,
        name,
        ...(p.namespace === undefined ? {} : { namespace: p.namespace }),
        uid: `00000000-0000-4000-8000-${String(uidCounter).padStart(12, "0")}`,
        resourceVersion: String(uidCounter),
        creationTimestamp: new Date(context.nowMs).toISOString(),
      },
    };
    context.store.set(key, object);
    return ok({ status: 201, body: object });
  }

  if (p.name === undefined) {
    if (request.method !== "DELETE") return undefined;
    const prefix = keyOf(p, "").slice(0, -1);
    const keys = [...context.store.keys()].filter((k) => k.startsWith(prefix));
    for (const k of keys) context.store.delete(k);
    return keys.length > 0 ? ok(success) : refuse(success);
  }

  const key = keyOf(p, p.name);
  const current = stored(context, key);

  if (request.method === "DELETE") {
    if (current === undefined) {
      return refuse(status(404, "NotFound", `${p.resource} "${p.name}" not found`));
    }
    context.store.delete(key);
    return ok(success);
  }

  const contentType = request.headers["content-type"] ?? "";
  if (request.method === "PATCH" && /apply-patch/.test(contentType) && current === undefined) {
    if (!isRecord(body)) return refuse(status(400, "BadRequest", "the body is not an object"));
    uidCounter += 1;
    const object = {
      ...body,
      kind: kindOf(p, body),
      metadata: {
        ...(isRecord(body.metadata) ? body.metadata : {}),
        name: p.name,
        ...(p.namespace === undefined ? {} : { namespace: p.namespace }),
        uid: `00000000-0000-4000-8000-${String(uidCounter).padStart(12, "0")}`,
        resourceVersion: String(uidCounter),
      },
    };
    context.store.set(key, object);
    return ok({ status: 201, body: object });
  }
  if (current === undefined) {
    return refuse(status(404, "NotFound", `${p.resource} "${p.name}" not found`));
  }
  // An update that leaves the object as it was changes nothing, so it is not an effect. This is
  // how the Kubernetes API treats a repeated apply or an identical update.
  const withoutVersion = (value: Record<string, unknown>): string => {
    const copy = structuredClone(value);
    if (isRecord(copy.metadata)) copy.metadata.resourceVersion = undefined;
    return JSON.stringify(copy);
  };
  let next: Record<string, unknown>;
  if (request.method === "PUT" && isRecord(body)) {
    next = { ...body, metadata: { ...(isRecord(body.metadata) ? body.metadata : {}) } };
    const metadata = next.metadata as Record<string, unknown>;
    const old = isRecord(current.metadata) ? current.metadata : {};
    metadata.uid = old.uid;
    metadata.name = p.name;
    metadata.creationTimestamp = old.creationTimestamp;
    metadata.resourceVersion = old.resourceVersion;
  } else if (request.method === "PATCH" && isRecord(body)) {
    next = structuredClone(current);
    merge(next, body);
  } else {
    return ok({ status: 200, body: current });
  }
  if (withoutVersion(next) === withoutVersion(current))
    return refuse({ status: 200, body: current });
  uidCounter += 1;
  if (isRecord(next.metadata)) next.metadata.resourceVersion = String(uidCounter);
  context.store.set(key, next);
  return ok({ status: 200, body: next });
}

function resourceList(group: string, version: string): FakeReply {
  const resources = (GROUPS[group] ?? []).map((r) => ({
    name: r.name,
    singularName: "",
    namespaced: r.namespaced,
    kind: r.kind,
    verbs: VERBS,
  }));
  return {
    status: 200,
    body: {
      kind: "APIResourceList",
      apiVersion: "v1",
      groupVersion: group === "" ? version : `${group}/${version}`,
      resources,
    },
  };
}

function k8sRespond(request: FakeRequest, context: RespondContext): FakeReply | undefined {
  const path = request.path.replace(/\/+$/, "");
  if (request.method === "POST" && /selfsubjectaccessreviews|subjectaccessreviews/.test(path)) {
    return { status: 201, body: { kind: "SelfSubjectAccessReview", status: { allowed: true } } };
  }
  if (path === "/version") {
    return {
      status: 200,
      body: { major: "1", minor: "31", gitVersion: "v1.31.0", platform: "linux/amd64" },
    };
  }
  if (path === "/api") {
    return {
      status: 200,
      body: { kind: "APIVersions", versions: ["v1"], serverAddressByClientCIDRs: [] },
    };
  }
  if (path === "/apis") {
    const groups = ["apps", "batch"].map((name) => {
      const version = { groupVersion: `${name}/v1`, version: "v1" };
      return { name, versions: [version], preferredVersion: version };
    });
    return { status: 200, body: { kind: "APIGroupList", apiVersion: "v1", groups } };
  }
  if (path === "/api/v1") return resourceList("", "v1");
  const group = /^\/apis\/([^/]+)\/([^/]+)$/.exec(path);
  if (group?.[1] !== undefined && group[2] !== undefined && GROUPS[group[1]] !== undefined) {
    return resourceList(group[1], group[2]);
  }
  if (/^\/(openapi|healthz|livez|readyz)/.test(path)) return { status: 200, body: {} };

  const p = parseK8sPath(path);
  if (p === undefined || request.method !== "GET") return undefined;
  if (p.name !== undefined) {
    const object = stored(context, keyOf(p, p.name));
    if (object === undefined) {
      return status(404, "NotFound", `${p.resource} "${p.name}" not found`);
    }
    return { status: 200, body: object };
  }
  const prefixGroup = `${p.group}|${p.version}|`;
  const items = [...context.store.entries()]
    .filter(([k]) => k.startsWith(prefixGroup) && k.split("|")[3] === p.resource)
    .filter(([k]) => p.namespace === undefined || k.split("|")[2] === p.namespace)
    .map(([, v]) => v);
  const kind = (GROUPS[p.group] ?? []).find((r) => r.name === p.resource)?.kind ?? "Object";
  return {
    status: 200,
    body: {
      kind: `${kind}List`,
      apiVersion: p.group === "" ? p.version : `${p.group}/${p.version}`,
      metadata: { resourceVersion: "1" },
      items,
    },
  };
}

export const KUBERNETES_PROFILE: HttpFakeProfile = {
  name: "kubernetes",
  idPrefix: "k8s",
  isMutation: (request) => {
    if (/selfsubjectaccessreviews|subjectaccessreviews|tokenreviews/.test(request.path)) {
      return false;
    }
    return undefined;
  },
  execute: k8sExecute,
  respond: k8sRespond,
};

// ---- GitHub ----

/**
 * GitHub's REST API as far as the server under test needs it: it asks which scopes the token has
 * (the `X-OAuth-Scopes` header) before it decides which tools to offer. GitHub's idempotency is
 * not modelled, so there is none here; creating an issue twice makes two issues.
 */
export const GITHUB_PROFILE: HttpFakeProfile = {
  name: "github",
  idPrefix: "gh",
  extraHeaders: {
    "x-oauth-scopes":
      "repo, workflow, gist, notifications, read:org, project, write:discussion, read:user, user:email",
    "x-accepted-oauth-scopes": "",
  },
  respond: (request, context) => {
    if (!context.mutation) return undefined;
    const echoed = isRecord(request.json) ? request.json : {};
    const n = Number(context.id.replace(/\D/g, "")) || 1;
    return {
      status: request.method === "DELETE" ? 204 : 201,
      body: {
        ...echoed,
        // A gist id is a string; every other object here has a number.
        id: /\/gists(\/|$)/.test(request.path) ? String(n) : n,
        node_id: `NODE_${n}`,
        number: n,
        state: "open",
        html_url: `https://github.invalid/fake/${n}`,
      },
    };
  },
};

// ---- Response shapes ----

/**
 * Some servers check what comes back from a create before they report success (they parse the
 * reply against a schema, or read an id out of it). The generic reply, which echoes the request
 * and adds an `id`, fails those checks. The profiles below add only the documented shape of the
 * reply to the create calls a report run uses, and nothing else. None of them models the
 * provider's own idempotency or duplicate checks (these providers document none),
 * so a repeated create is a second object: the fake records every write and does not deduplicate.
 */
interface Shape {
  readonly method: string;
  readonly path: RegExp;
  readonly status?: number;
  readonly body: (request: FakeRequest, id: string, nowMs: number) => unknown;
}

function shapedProfile(name: string, idPrefix: string, shapes: readonly Shape[]): HttpFakeProfile {
  return {
    name,
    idPrefix,
    respond: (request, context) => {
      for (const shape of shapes) {
        if (shape.method === request.method && shape.path.test(request.path)) {
          return {
            status: shape.status ?? (request.method === "POST" ? 201 : 200),
            body: shape.body(request, context.id, context.nowMs),
          };
        }
      }
      return undefined;
    },
  };
}

function numberOf(id: string): number {
  return Number(id.replace(/\D/g, "")) || 1;
}

function isoOf(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * GitLab REST API v4. Reply shapes from the documentation of "New issue"
 * (https://docs.gitlab.com/api/issues/#new-issue) and "Create MR"
 * (https://docs.gitlab.com/api/merge_requests/#create-mr).
 */
export const GITLAB_PROFILE: HttpFakeProfile = (() => {
  const user = {
    id: 1,
    username: "retrysafe-test",
    name: "Retrysafe Test",
    state: "active",
    avatar_url: null,
    web_url: "https://gitlab.invalid/retrysafe-test",
  };
  const project = /^\/api\/v4\/projects\/([^/]+)/;
  return shapedProfile("gitlab", "gl", [
    {
      method: "POST",
      path: new RegExp(`${project.source}/issues/?$`),
      body: (request, id, nowMs) => {
        const sent = asRecord(request.json);
        const n = numberOf(id);
        return {
          id: n,
          iid: n,
          project_id: 1,
          title: typeof sent.title === "string" ? sent.title : "",
          description: typeof sent.description === "string" ? sent.description : null,
          state: "opened",
          author: user,
          assignees: [],
          labels: [],
          milestone: null,
          created_at: isoOf(nowMs),
          updated_at: isoOf(nowMs),
          closed_at: null,
          web_url: `https://gitlab.invalid/fake/issues/${n}`,
        };
      },
    },
    {
      method: "POST",
      path: new RegExp(`${project.source}/merge_requests/?$`),
      body: (request, id, nowMs) => {
        const sent = asRecord(request.json);
        const n = numberOf(id);
        return {
          id: n,
          iid: n,
          project_id: 1,
          title: typeof sent.title === "string" ? sent.title : "",
          description: typeof sent.description === "string" ? sent.description : null,
          state: "opened",
          author: user,
          source_branch: typeof sent.source_branch === "string" ? sent.source_branch : "feature",
          target_branch: typeof sent.target_branch === "string" ? sent.target_branch : "main",
          web_url: `https://gitlab.invalid/fake/merge_requests/${n}`,
          created_at: isoOf(nowMs),
          updated_at: isoOf(nowMs),
          merged_at: null,
          closed_at: null,
          merge_commit_sha: null,
        };
      },
    },
  ]);
})();

/**
 * Sentry API. Reply shapes from the Sentry API reference: "Create a New Team" and "Create a New
 * Project" (an `id`, a `slug` made from the name in lower case with dashes, and the `name`), and
 * "Create a New Client Key" (https://docs.sentry.io/api/projects/create-a-new-client-key/): an
 * `id`, the `name`, `isActive`, a creation time and a `dsn` object holding the public DSN.
 */
export const SENTRY_PROFILE: HttpFakeProfile = (() => {
  const slugOf = (request: FakeRequest): string => {
    const sent = asRecord(request.json);
    const base =
      typeof sent.slug === "string" && sent.slug !== ""
        ? sent.slug
        : typeof sent.name === "string"
          ? sent.name
          : "fake";
    return base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  };
  const named = (request: FakeRequest, id: string, nowMs: number) => ({
    id: String(numberOf(id)),
    slug: slugOf(request),
    name: typeof asRecord(request.json).name === "string" ? asRecord(request.json).name : "fake",
    dateCreated: isoOf(nowMs),
  });
  return shapedProfile("sentry", "sn", [
    { method: "POST", path: /^\/api\/0\/organizations\/[^/]+\/teams\/?$/, body: named },
    { method: "POST", path: /^\/api\/0\/teams\/[^/]+\/[^/]+\/projects\/?$/, body: named },
    {
      method: "POST",
      path: /^\/api\/0\/projects\/[^/]+\/[^/]+\/keys\/?$/,
      body: (request, id, nowMs) => {
        const n = numberOf(id);
        const sent = asRecord(request.json);
        return {
          id: String(n),
          name: typeof sent.name === "string" ? sent.name : "Default",
          label: typeof sent.name === "string" ? sent.name : "Default",
          public: `pub${n}`,
          secret: `sec${n}`,
          projectId: 1,
          isActive: true,
          rateLimit: null,
          dsn: {
            public: `https://pub${n}@sentry.invalid/1`,
            secret: `https://pub${n}:sec${n}@sentry.invalid/1`,
          },
          dateCreated: isoOf(nowMs),
        };
      },
    },
  ]);
})();

/**
 * PagerDuty REST API v2. Reply shapes from the API reference: "Create an incident"
 * (https://developer.pagerduty.com/api-reference/a7d81b0e9200f-create-an-incident) and "Create a
 * note on an incident". The incident carries its number, status, urgency, times and a reference to
 * the service; the note carries its content, creation time and the user who wrote it.
 */
export const PAGERDUTY_PROFILE: HttpFakeProfile = shapedProfile("pagerduty", "pd", [
  {
    method: "POST",
    path: /^\/incidents\/?$/,
    body: (request, id, nowMs) => {
      const sent = asRecord(asRecord(request.json).incident);
      const n = numberOf(id);
      return {
        incident: {
          id: `PINC${n}`,
          type: "incident",
          summary: typeof sent.title === "string" ? sent.title : "",
          title: typeof sent.title === "string" ? sent.title : "",
          incident_number: n,
          status: "triggered",
          urgency: typeof sent.urgency === "string" ? sent.urgency : "high",
          created_at: isoOf(nowMs),
          updated_at: isoOf(nowMs),
          service: asRecord(sent.service),
          html_url: `https://pagerduty.invalid/incidents/PINC${n}`,
          self: `https://api.pagerduty.invalid/incidents/PINC${n}`,
        },
      };
    },
  },
  {
    method: "POST",
    path: /^\/incidents\/[^/]+\/notes\/?$/,
    body: (request, id, nowMs) => {
      const sent = asRecord(asRecord(request.json).note);
      return {
        note: {
          id: `PNOTE${numberOf(id)}`,
          user: { id: "PUSER1", type: "user_reference", summary: "Retrysafe Test" },
          content: typeof sent.content === "string" ? sent.content : "",
          created_at: isoOf(nowMs),
          channel: { summary: "api" },
        },
      };
    },
  },
]);

/**
 * Jira (Server / Data Center REST API v2). Reply shape of "Create issue"
 * (https://docs.atlassian.com/software/jira/docs/api/REST/latest/#api/2/issue-createIssue):
 * `id`, `key` (project key, a dash and a number) and `self`.
 */
export const JIRA_PROFILE: HttpFakeProfile = shapedProfile("jira", "jr", [
  {
    method: "POST",
    path: /^\/rest\/api\/2\/issue\/?$/,
    body: (request, id) => {
      const fields = asRecord(asRecord(request.json).fields);
      const key = asRecord(fields.project).key;
      const n = numberOf(id);
      return {
        id: String(10000 + n),
        key: `${typeof key === "string" ? key : "TEST"}-${n}`,
        self: `https://jira.invalid/rest/api/2/issue/${10000 + n}`,
      };
    },
  },
]);

/**
 * HubSpot CRM API. Reply shape of the batch create calls
 * (https://developers.hubspot.com/docs/api/crm/contacts): `status`, a `results` list with one
 * object per input, and the start and completion times.
 */
export const HUBSPOT_PROFILE: HttpFakeProfile = shapedProfile("hubspot", "hs", [
  {
    method: "POST",
    path: /^\/crm\/v3\/objects\/[^/]+\/batch\/create\/?$/,
    body: (request, id, nowMs) => {
      const inputs = asRecord(request.json).inputs;
      const list = Array.isArray(inputs) ? inputs : [];
      return {
        status: "COMPLETE",
        results: list.map((input, i) => ({
          id: String(numberOf(id) * 100 + i),
          properties: asRecord(asRecord(input).properties),
          createdAt: isoOf(nowMs),
          updatedAt: isoOf(nowMs),
          archived: false,
        })),
        startedAt: isoOf(nowMs),
        completedAt: isoOf(nowMs),
      };
    },
  },
]);

/**
 * CircleCI API v2. Reply shapes from the API reference (https://circleci.com/docs/api/v2/): the
 * project (an `id` and `organization_id`, both UUIDs), the project's pipeline definitions (a list
 * with an `id` and `name` each), the result of triggering a pipeline (`id`, `state`, `number`,
 * `created_at`), a workflow (`id`, `name`, `status`, `created_at`, `pipeline_number`,
 * `project_slug`, `pipeline_id`) and the result of re-running one (`workflow_id`).
 */
export const CIRCLECI_PROFILE: HttpFakeProfile = (() => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return shapedProfile("circleci", "cc", [
    {
      method: "GET",
      path: /^\/api\/v2\/project\/([^/]+)\/([^/]+)\/([^/]+)\/?$/,
      body: (request) => {
        const parts = request.path.split("/").filter((x) => x !== "");
        return {
          id: uuid(1),
          organization_id: uuid(2),
          slug: parts.slice(3, 6).join("/"),
          name: parts[5] ?? "sandbox",
        };
      },
    },
    {
      method: "GET",
      path: /^\/api\/v2\/projects\/[^/]+\/pipeline-definitions\/?$/,
      body: () => ({ items: [{ id: uuid(3), name: "build" }], next_page_token: null }),
    },
    {
      method: "POST",
      path: /^\/api\/v2\/project\/[^/]+\/[^/]+\/[^/]+\/pipeline\/run\/?$/,
      body: (_request, id, nowMs) => ({
        id: uuid(numberOf(id)),
        state: "created",
        number: numberOf(id),
        created_at: isoOf(nowMs),
      }),
    },
    {
      method: "GET",
      path: /^\/api\/v2\/workflow\/([^/]+)\/?$/,
      body: (request, _id, nowMs) => ({
        id:
          request.path
            .split("/")
            .filter((x) => x !== "")
            .pop() ?? uuid(4),
        name: "build",
        status: "failed",
        created_at: isoOf(nowMs),
        stopped_at: isoOf(nowMs),
        pipeline_number: 1,
        project_slug: "gh/retrysafe-test/sandbox",
        pipeline_id: uuid(5),
      }),
    },
    {
      method: "POST",
      path: /^\/api\/v2\/workflow\/[^/]+\/rerun\/?$/,
      body: (_request, id) => ({ workflow_id: uuid(100 + numberOf(id)) }),
    },
  ]);
})();

/**
 * Neon API v2. The server reads who the API key belongs to before it starts (`GET /auth`, the
 * `getAuthDetails` operation of Neon's API client, then `GET /users/me`), and after creating a
 * project it reads back the database's owner and a connection string. Reply shapes from the Neon
 * API reference (https://api-docs.neon.tech/reference/createproject): a project with its default
 * branch, database and role; the database record; the connection URI. Neon's project names are
 * not unique, so creating a project twice makes two projects.
 */
export const NEON_PROFILE: HttpFakeProfile = shapedProfile("neon", "nn", [
  {
    method: "GET",
    path: /^\/api\/v2\/auth\/?$/,
    body: () => ({ account_id: "acct-fake-1", auth_method: "api_key_user" }),
  },
  {
    method: "GET",
    path: /^\/api\/v2\/users\/me\/?$/,
    body: () => ({
      id: "user-fake-1",
      email: "retrysafe-test@example.com",
      name: "Retrysafe Test",
      login: "retrysafe-test",
      projects_limit: 10,
    }),
  },
  {
    method: "GET",
    path: /^\/api\/v2\/users\/me\/organizations\/?$/,
    body: () => ({
      organizations: [
        {
          id: "org-fake-1",
          name: "Retrysafe Test",
          handle: "retrysafe-test",
          managed_by: "console",
        },
      ],
    }),
  },
  {
    method: "POST",
    path: /^\/api\/v2\/projects\/?$/,
    body: (request, id) => {
      const n = numberOf(id);
      const sent = asRecord(asRecord(request.json).project);
      return {
        project: {
          id: `proj-fake-${n}`,
          name: typeof sent.name === "string" ? sent.name : `proj-fake-${n}`,
        },
        branch: { id: `br-fake-${n}`, project_id: `proj-fake-${n}`, name: "main" },
        databases: [
          { id: n, branch_id: `br-fake-${n}`, name: "neondb", owner_name: "neondb_owner" },
        ],
        roles: [{ branch_id: `br-fake-${n}`, name: "neondb_owner" }],
        endpoints: [],
        operations: [],
        connection_uris: [],
      };
    },
  },
  {
    method: "GET",
    path: /^\/api\/v2\/projects\/[^/]+\/branches\/[^/]+\/databases\/[^/]+\/?$/,
    body: () => ({ database: { id: 1, name: "neondb", owner_name: "neondb_owner" } }),
  },
  {
    method: "GET",
    path: /^\/api\/v2\/projects\/[^/]+\/connection_uri\/?$/,
    body: () => ({ uri: "postgresql://neondb_owner:fake@neon.invalid/neondb" }),
  },
]);

/**
 * Grafana HTTP API. Reply shapes from the Grafana API reference: "Create Annotation"
 * (https://grafana.com/docs/grafana/latest/developers/http_api/annotations/) answers 200 with
 * `message` and the new `id`; the Incident plugin's `CreateIncident` call answers with an
 * `incident` object carrying its id, title, status and severity. Neither provider call is
 * deduplicated: a repeated create is a second annotation or a second incident.
 */
export const GRAFANA_PROFILE: HttpFakeProfile = shapedProfile("grafana", "gf", [
  {
    method: "POST",
    path: /^\/api\/annotations\/?$/,
    status: 200,
    body: (_request, id) => ({ message: "Annotation added", id: numberOf(id) }),
  },
  {
    method: "POST",
    path: /^\/api\/plugins\/grafana-irm-app\/resources\/api\/v1\/IncidentsService\.CreateIncident\/?$/,
    status: 200,
    body: (request, id, nowMs) => {
      const sent = asRecord(request.json);
      return {
        incident: {
          incidentID: `inc-${numberOf(id)}`,
          title: typeof sent.title === "string" ? sent.title : "",
          status: typeof sent.status === "string" ? sent.status : "active",
          severity: typeof sent.severity === "string" ? sent.severity : "minor",
          createdTime: isoOf(nowMs),
          modifiedTime: isoOf(nowMs),
          isDrill: false,
          labels: [],
        },
      };
    },
  },
]);

/**
 * Supabase's management API. Its SQL endpoint is a POST that can change data, so the generic rule
 * (a POST to a path ending in "query" only reads) does not hold for it: a statement run through
 * `/database/query` counts as a write, as it does at the real provider.
 */
export const SUPABASE_PROFILE: HttpFakeProfile = withPathRules(
  { name: "supabase", idPrefix: "obj" },
  { mutationPaths: [/\/database\/query\/?$/] },
);

/** Every profile the container image can run: the ones in `http-fake.ts` plus these. */
export const ALL_HTTP_FAKE_PROFILES: Readonly<Record<string, HttpFakeProfile>> = {
  ...HTTP_FAKE_PROFILES,
  github: GITHUB_PROFILE,
  kubernetes: KUBERNETES_PROFILE,
  gitlab: GITLAB_PROFILE,
  sentry: SENTRY_PROFILE,
  jira: JIRA_PROFILE,
  hubspot: HUBSPOT_PROFILE,
  pagerduty: PAGERDUTY_PROFILE,
  circleci: CIRCLECI_PROFILE,
  neon: NEON_PROFILE,
  grafana: GRAFANA_PROFILE,
  supabase: SUPABASE_PROFILE,
  ...FIXED_HOST_PROFILES,
};
