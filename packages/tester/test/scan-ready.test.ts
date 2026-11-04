/**
 * The scan-ready rule (owner ruling 3, October 29; Lane SR): before "scan on", no named tool may be
 * accused of a repeat that may change nothing. A repeat the signs would count still reads Unclear,
 * never DUPLICATES, when the tool sets a state, adds an existing thing to a group, or takes a
 * second step on an existing payment (`sameStateShape`, applied last in `judgeRepeat`). Obvious
 * creates, sends, bookings, orders and charges still count.
 *
 * Real tool names, paths, body field names and labels come from the benchmark's stored evidence
 * (apps/site/notes/E12-SWB2.md). The benchmark keeps only a description's first word (its stored
 * sign), so each description here starts with that word and the rest is written for the test.
 *
 * SR-RULE-1  every state verb family (activate ... resume) reads Unclear, never DUPLICATES.
 * SR-RULE-2  the address word is split on camelCase, snake_case, kebab-case and dots; its first or
 *            last word counts, and so does a GraphQL mutation's; a value the scan put there never.
 * SR-RULE-3  "add <an existing thing> to <a group>" reads Unclear; "add <new content>" (a comment,
 *            a note, a work log, records, a method, an app, a list) still reads DUPLICATES.
 * SR-RULE-4  "set" never swallows a create ("set up a new webhook", "sets a reminder"); publish a
 *            message and move money are new effects; a state verb that also sends text writes.
 * SR-RULE-5  capture or submit on an existing payment reads Unclear; submitting an order, a new
 *            payment, or a capture into a collection of captures still reads DUPLICATES.
 * SR-RULE-6  mixed signs: a create, send, booking, order or charge verb anywhere in the tool or the
 *            request keeps the repeat; a neutral update beside a state word reads Unclear.
 * SR-RULE-7  the four tools the review window named read Unclear from their stored evidence.
 * SR-RULE-8  the free CLI is unchanged: the rule is reached only with judgeTraffic on, which the CLI
 *            never sets; a real harness run with it off still reads DUPLICATES.
 * SR-RULE-11 the scenario summary that lists these kinds stays inside the store's 300 characters.
 * The first review of Lane SR (three Must fix findings):
 * SR-RULE-12 HubSpot's batch update (a POST to .../update) sent with the same body twice reads
 *            Unclear; Todoist's .../analyze reads as a read; ElevenLabs' composition plan, labelled
 *            read-only, reads Unclear as a plan worked out.
 * SR-RULE-13 the reviewer's swallowed second actions read DUPLICATES again: a submit on
 *            /payment/checkout/submit or /payments/batch/submit, an add_product to /products with
 *            sku and price, an add_task with task_name, a publish whose text is status or
 *            commentary, an add of a conference or call participant.
 * SR-RULE-14 a create a real service refuses by a unique name (WooCommerce's category, brand,
 *            attribute, term, coupon and customer; HubSpot's property; Grafana's data source and
 *            folder...) reads Unclear; orders, issues, keys, tickets and rich bodies never do.
 * SR-RULE-L2 (Limit) Asana's create tag for workspace reads Unclear, though Asana takes two tags
 *            of one name.
 * The second review of Lane SR:
 * SR-RULE-15 adds of an existing thing to a parent's own list read Unclear again: labels to
 *            GitHub's /issues/1/labels, a tag to /contacts/c1/tags, a member to Mailchimp's
 *            /lists/abc123/members by email_address and status; the round-one shapes that must
 *            repeat still repeat.
 * SR-RULE-L3 (Limit) unique-name creates that the real service takes twice read Unclear: Stripe's
 *            create customer with an email and a name, a webhook endpoint, a Drive folder, a Trello
 *            label.
 * The third review of Lane SR:
 * SR-RULE-L4 (Limit) an add to /cards/{id}/idLabels with only a JSON value field reads DUPLICATES;
 *            with the value in the query it reads Unclear.
 * SR-RULE-L1 (Limit) a tool in the class that really acts again (a publish that deploys again, an
 *            add that invites again) reads Unclear.
 * SR-RULE-9 (the scan's report text) is in apps/site/test/scan-no-false-repeat.test.ts and
 * SR-RULE-10 (the re-scorer) in apps/site/test/scan-rescore.test.ts.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BodyShape,
  buildReport,
  GENERIC_PROFILE,
  HttpFakeObserver,
  HttpFakeProvider,
  judgeRepeat,
  NO_SECOND_EFFECT_SUMMARY,
  runHarness,
  STATE_VERBS,
  sameStateShape,
  scanReadyShape,
  type ToolFacts,
} from "../src/index.ts";

const json = (...fields: string[]): BodyShape => ({ kind: "json", fields });
const EMPTY: BodyShape = { kind: "empty", fields: [] };

/** The live judgement of a repeat at one place: shape undefined means it counts (DUPLICATES). */
const judge = (
  tool: ToolFacts,
  path: string,
  bodyShape: BodyShape | undefined = EMPTY,
  fields?: string,
  values: string[] = [],
) =>
  judgeRepeat({
    tool,
    write: { method: "POST", path, fields },
    digests: ["a", "b"],
    body: { rpcMethods: [] },
    values,
    bodyShape,
  });

const third = (verb: string) => (/(sh|ss|ch|x)$/.test(verb) ? `${verb}es` : `${verb}s`);
const capital = (word: string) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`;

describe("SR-RULE-1: every state verb family reads Unclear, never DUPLICATES", () => {
  it("the class holds the ruling's 21 verbs", () => {
    expect([...STATE_VERBS].sort()).toEqual(
      [
        "activate",
        "deactivate",
        "enable",
        "disable",
        "publish",
        "unpublish",
        "archive",
        "unarchive",
        "move",
        "assign",
        "unassign",
        "close",
        "reopen",
        "resolve",
        "approve",
        "mark",
        "set",
        "lock",
        "unlock",
        "pause",
        "resume",
      ].sort(),
    );
  });

  it("each verb in a tool's name and description, with labels that say it writes", () => {
    for (const verb of STATE_VERBS) {
      const tool: ToolFacts = {
        name: `${verb}_campaign`,
        description: `${capital(third(verb))} the campaign.`,
        annotations: { destructiveHint: true },
      };
      const judged = judge(tool, "/v1/campaign", json("campaignId"));
      // Never DUPLICATES. "resolve" is a read verb (the fifth check of October 27), and unarchive,
      // unassign, lock and unlock are no write signs, so those read Unclear for an earlier reason.
      expect(judged.shape, verb).toBeDefined();
      expect(judged.writeSignals, verb).toEqual([]);
      expect(
        sameStateShape({ tool, write: { method: "POST", path: "/v1/campaign" } }),
        verb,
      ).toEqual({ why: "same-state", word: verb });
    }
    expect(
      judge({ name: "archive_campaign", description: "Archives the campaign." }, "/v1/campaign")
        .shape,
    ).toEqual({ why: "same-state", word: "archive" });
  });

  it("the verb in the description alone, or the name alone, is enough for the class", () => {
    const write = { method: "POST", path: "/v1/widget" };
    expect(
      sameStateShape({ tool: { name: "widget", description: "Pauses the widget." }, write })?.word,
    ).toBe("pause");
    expect(sameStateShape({ tool: { name: "campaign_lock" }, write })?.word).toBe("lock");
  });
});

describe("SR-RULE-2: the address word, split on camelCase, snake, kebab and dots, and GraphQL names", () => {
  const neutral: ToolFacts = { name: "campaign_tool", annotations: { destructiveHint: true } };
  const shape = (path: string, fields?: string, values: string[] = []) =>
    sameStateShape({ tool: neutral, write: { method: "POST", path, fields }, values });

  it("the first or last word of the address's last part", () => {
    for (const [path, word] of [
      ["/api/campaigns/deactivateTriggered", "deactivate"],
      ["/v1/messages/mark_as_read", "mark"],
      ["/v1/tickets/T1/reopen-ticket", "reopen"],
      ["/api/Campaigns.pauseCampaign", "pause"],
      ["/v1/users/u/lockAccount", "lock"],
      ["/v1/campaign/campaign_activate", "activate"],
      ["/v2/sites/obj_000001/publish", "publish"],
      ["/v1/pages/00000000-0000-4000-8000-000000000001/move", "move"],
    ] as const) {
      expect(shape(path), path).toEqual({ why: "same-state", word });
    }
  });

  it("a GraphQL mutation's first or last word", () => {
    expect(shape("/graphql", "issueArchive")?.word).toBe("archive");
    expect(shape("/graphql", "archiveIssue")?.word).toBe("archive");
    expect(shape("/graphql", "pullRequestApprove")?.word).toBe("approve");
    expect(shape("/graphql", "issueUpdate")).toBeUndefined();
    // A create beside it in the same mutation is a new effect.
    expect(shape("/graphql", "issueArchive,commentCreate")).toBeUndefined();
  });

  it("no state word, or a word that is a value the scan put into the call, is no class", () => {
    expect(shape("/v1/campaign/triggered")).toBeUndefined();
    expect(shape("/v1/records/publish", undefined, ["publish"])).toBeUndefined();
    expect(shape("/v1/records/retrysafe-publish")).toBeUndefined();
  });
});

describe("SR-RULE-3: add an existing thing to a group reads Unclear; add new content still repeats", () => {
  it("memberships from the benchmark read Unclear", () => {
    for (const [tool, path, body] of [
      [
        { name: "add_requester_to_group", description: "Add a requester to a requester group." },
        "/api/v2/requester_groups/1/members/1",
        EMPTY,
      ],
      [
        { name: "jira_add_issues_to_sprint", annotations: { destructiveHint: true } },
        "/rest/agile/1.0/sprint/jr_000004/issue",
        json("issues"),
      ],
      [
        { name: "jira_add_watcher", description: "Add a user as a watcher to a Jira issue." },
        "/rest/api/2/issue/A1-1/watchers",
        json(),
      ],
      [
        { name: "asana_add_project_to_task", description: "Add a project to a task." },
        "/api/1.0/tasks/retrysafe-test/addProject",
        json("data", "data.project"),
      ],
      [
        { name: "asana_add_tag_to_task", description: "Add a tag to a task." },
        "/api/1.0/tasks/retrysafe-test/addTag",
        json("data", "data.tag"),
      ],
      [
        { name: "asana_add_task_to_section", description: "Move a task to a section." },
        "/api/1.0/sections/retrysafe-test/addTask",
        json("data", "data.task"),
      ],
      [
        { name: "add-contact-to-segment", description: "Add a contact to a segment." },
        "/contacts/retrysafe-test/segments/retrysafe-test",
        EMPTY,
      ],
      [
        { name: "add-suppression", description: "Add an email address to the suppression list." },
        "/suppressions",
        json("email"),
      ],
      [
        {
          name: "batch-add-suppressions",
          description: "Add several email addresses to the suppression list.",
        },
        "/suppressions/batch/add",
        json("emails"),
      ],
      [
        { name: "add_asset_to_watchlist_by_id", description: "Add an asset to a watchlist." },
        "/v2/watchlists/00000000-0000-4000-8000-000000000001",
        EMPTY,
      ],
    ] as const) {
      expect(judge(tool, path, body).shape, tool.name).toEqual({ why: "same-member", word: "add" });
    }
  });

  it("new content named with add still reads DUPLICATES", () => {
    for (const [tool, path, body] of [
      [
        { name: "jira_add_comment", description: "Add a comment to a Jira issue." },
        "/rest/api/3/issue/TEST-1/comment",
        json("body", "body.content", "body.type", "body.version"),
      ],
      [
        { name: "add_comment", description: "Add a comment to a pull request." },
        "/rest/api/1.0/projects/PROJ/repos/sandbox/pull-requests/1/comments",
        json("text"),
      ],
      [
        { name: "confluence_add_comment", description: "Add a comment to a page." },
        "/wiki/rest/api/content",
        json("body", "body.storage", "container", "container.id", "type"),
      ],
      [
        { name: "kintone-add-app", description: "Create an app in kintone." },
        "/k/v1/preview/app.json",
        json("name"),
      ],
      [
        { name: "kintone-add-records", description: "Add records to an app." },
        "/k/v1/records.json",
        json("app", "records"),
      ],
      [
        {
          name: "add_shipping_zone_method",
          description: "Add a shipping method to a shipping zone.",
        },
        "/wp-json/wc/v3/shipping/zones/1/methods",
        json("method_id"),
      ],
      [
        { name: "add_list_to_board", description: "Add a list to a board." },
        "/1/lists",
        json("idBoard", "name"),
      ],
      [
        { name: "add_activity_to_incident", description: "Add an activity to an incident." },
        "/api/plugins/grafana-irm-app/resources/api/v1/ActivityService.AddActivity",
        json("activityKind", "body", "eventTime", "fieldValues", "incidentID"),
      ],
      [
        { name: "jira_add_worklog", description: "Add a work log to a Jira issue." },
        "/rest/api/3/issue/TEST-1/worklog",
        json("comment", "timeSpentSeconds"),
      ],
      [
        { name: "add_note_to_incident", description: "Add a note to an incident." },
        "/incidents/P1/notes",
        json("note", "note.content"),
      ],
      [
        { name: "add-tasks", description: "Add one or more tasks." },
        "/api/v1/tasks",
        json("content"),
      ],
      // Todoist's add-labels (color, name) is no longer here: since the first review of Lane SR a
      // label created by its name is a create a real service refuses twice (SR-RULE-14).
    ] as const) {
      const judged = judge(tool, path, body);
      expect(judged.shape, tool.name).toBeUndefined();
      expect(judged.writeSignals.length, tool.name).toBeGreaterThan(1);
    }
  });

  it("the test of an existing thing: no 'new', no counted group, no content, a readable small body", () => {
    const addTag = { name: "add_tag_to_task", description: "Add a tag to a task." };
    expect(judge(addTag, "/v1/tasks/123/addTag", json("tag_id")).shape?.why).toBe("same-member");
    // "Adds a new tag" makes one: a create, whatever the name says.
    expect(
      judge(
        { name: "add_tag_to_task", description: "Adds a new tag to a task." },
        "/v1/tasks/123/addTag",
        json("tag_id"),
      ).shape,
    ).toBeUndefined();
    // A cart, an order or an invoice counts: each add is one more.
    expect(
      judge(
        { name: "add_product_to_cart", description: "Add a product to the cart." },
        "/v1/cart-items",
        json("product_id", "quantity"),
      ).shape,
    ).toBeUndefined();
    const addUser = { name: "add_user_to_group", description: "Add a user to a group." };
    expect(judge(addUser, "/v1/groups/42/addUser", json("user_id")).shape?.why).toBe("same-member");
    // A name or a title in the body makes something new.
    expect(judge(addUser, "/v1/groups/42/addUser", json("email", "name")).shape).toBeUndefined();
    // More than six fields is new content.
    expect(
      judge(addUser, "/v1/groups/42/addUser", json("a", "b", "c", "d", "e", "f", "g")).shape,
    ).toBeUndefined();
    // A body the scan could not read, or did not keep, cannot show that nothing new was sent.
    expect(
      judge(addUser, "/v1/groups/42/addUser", { kind: "other", fields: [] }).shape,
    ).toBeUndefined();
    expect(
      judgeRepeat({
        tool: addUser,
        write: { method: "POST", path: "/v1/groups/42/addUser" },
        digests: ["a", "b"],
        body: { rpcMethods: [] },
        values: [],
      }).shape,
    ).toBeUndefined();
    // With no group and no membership noun, "add" is a create.
    expect(
      judge({ name: "add_project", description: "Add a project." }, "/v1/project", json("id"))
        .shape,
    ).toBeUndefined();
  });
});

describe("SR-RULE-4: set never swallows a create; publish a message and move money are new effects", () => {
  it("set the default rich menu reads Unclear; set up a webhook and set a reminder still repeat", () => {
    expect(
      judge(
        {
          name: "set_rich_menu_default",
          description: "Set the default rich menu.",
          annotations: { destructiveHint: true },
        },
        "/v2/bot/user/all/richmenu/3",
      ).shape,
    ).toEqual({ why: "same-state", word: "set" });
    const labels = { readOnlyHint: false };
    for (const tool of [
      { name: "set_up_webhook", description: "Set up a new webhook.", annotations: labels },
      {
        name: "webhook_tool",
        description: "Sets up a webhook for the account.",
        annotations: labels,
      },
      { name: "set_reminder", description: "Sets a reminder for a user.", annotations: labels },
      {
        name: "publish_message",
        description: "Publishes a message to a topic.",
        annotations: labels,
      },
      { name: "move_funds", description: "Moves money between two accounts.", annotations: labels },
    ]) {
      expect(
        sameStateShape({ tool, write: { method: "POST", path: "/v1/thing" } }),
        tool.name,
      ).toBe(undefined);
      // webhook_tool has one sign that it writes (its labels: "Sets up" before no object starter
      // is no sign), so it reads Unclear for that earlier reason, never for this class.
      if (tool.name === "webhook_tool") continue;
      expect(judge(tool, "/v1/thing", json("url")).shape, tool.name).toBeUndefined();
    }
    // The address's word is read the same way: publishing a message there is a send.
    expect(
      sameStateShape({
        tool: { name: "topic_tool", annotations: labels },
        write: { method: "POST", path: "/v1/topics/publishMessage" },
      }),
    ).toBeUndefined();
  });

  it("a state verb that also sends text writes it again; set and mark carry the value they set", () => {
    const close = { name: "close_issue", description: "Closes an issue." };
    expect(judge(close, "/v1/issue-state", json("state")).shape?.why).toBe("same-state");
    expect(judge(close, "/v1/issue-state", json("state", "comment")).shape).toBeUndefined();
    expect(
      judge({ name: "set_title", description: "Sets the title of a page." }, "/v1/page-title", {
        kind: "json",
        fields: ["title"],
      }).shape,
    ).toEqual({ why: "same-state", word: "set" });
    // An upload is never a state set again.
    expect(judge(close, "/v1/issue-state", { kind: "other", fields: [] }).shape).toBeUndefined();
  });
});

describe("SR-RULE-5: capture or submit on an existing payment reads Unclear", () => {
  const labels = { readOnlyHint: false, destructiveHint: true };
  it("Razorpay's capture_payment and submit_otp, and a Stripe capture", () => {
    expect(
      judge(
        { name: "capture_payment", annotations: labels },
        "/v1/payments/dummy-razorpay-0000000000000000/capture",
        json("amount", "currency"),
      ).shape,
    ).toEqual({ why: "payment-step", word: "capture" });
    expect(
      judge(
        { name: "submit_otp", annotations: labels },
        "/v1/payments/dummy-razorpay-0000000000000000/otp/submit",
        json("otp"),
      ).shape,
    ).toEqual({ why: "payment-step", word: "submit" });
    expect(
      judge(
        { name: "capture_intent", description: "Captures a payment intent." },
        "/v1/payment_intents/pi_3Nx81/capture",
        json("amount_to_capture"),
      ).shape?.why,
    ).toBe("payment-step");
  });

  it("an order, a new payment, a capture into a collection of captures, or a refund still repeats", () => {
    for (const [tool, path] of [
      [{ name: "submit_order", description: "Submits an order." }, "/v1/orders"],
      [{ name: "submit_payment", description: "Submits a payment." }, "/v1/payments"],
      [{ name: "capture_payment", annotations: labels }, "/v1/payments"],
      [{ name: "capture_payment", annotations: labels }, "/v71/payments/retrysafe-test/captures"],
      [
        { name: "create_refund", annotations: labels },
        "/v1/payments/dummy-razorpay-0000000000000000/refund",
      ],
      [{ name: "submit_form", description: "Submits a form." }, "/v1/forms/f/submit"],
    ] as const) {
      expect(judge(tool, path, json("amount")).shape, `${tool.name} ${path}`).toBeUndefined();
    }
  });
});

describe("SR-RULE-6: mixed signs; creates, sends, bookings, orders and charges keep counting", () => {
  it("a new-effect verb anywhere in the tool or the request keeps the repeat", () => {
    expect(judge({ name: "send_message" }, "/v1/messages/publish").shape).toBeUndefined();
    expect(
      judge(
        {
          name: "create_update_set",
          description: "Create an update set.",
          annotations: { readOnlyHint: false },
        },
        "/api/now/table/sys_update_set",
        json("name"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge({ name: "charge_card", description: "Charges a card." }, "/v1/cards/card/activate")
        .shape,
    ).toBeUndefined();
    expect(
      judge({ name: "campaign_tool", annotations: { destructiveHint: true } }, "/v1/campaigns/new")
        .shape?.why,
    ).not.toBe("same-state");
    for (const tool of [
      { name: "create_booking", description: "Creates a booking." },
      { name: "send_email", description: "Sends an email." },
      { name: "place_order", description: "Places an order." },
      { name: "charge_card", description: "Charges a card." },
      { name: "book_room", description: "Books a room." },
      { name: "transfer_funds", description: "Transfers the funds to an account." },
    ]) {
      expect(judge(tool, "/v1/thing", json("amount")).shape, tool.name).toBeUndefined();
    }
    // HubSpot's batch update with a changed body still counts; the same body twice reads Unclear (SR-RULE-12).
    expect(
      judge(
        { name: "hubspot-batch-update-objects", annotations: { readOnlyHint: false } },
        "/crm/v3/objects/retrysafe-test/batch/update",
        json("inputs"),
      ).shape,
    ).toBeUndefined();
  });

  it("a neutral update beside a state word reads Unclear: the lower-risk reading", () => {
    expect(
      judge(
        { name: "update_campaign", description: "Updates a campaign." },
        "/v1/campaigns/c/publish",
      ).shape,
    ).toEqual({ why: "same-state", word: "publish" });
  });
});

describe("SR-RULE-7: the four tools the review window named, from their stored evidence", () => {
  it("Iterable, Notion, Freshservice and Webflow read Unclear", () => {
    expect(
      judge(
        { name: "deactivate_triggered_campaign", description: "Deactivate a triggered campaign." },
        "/api/campaigns/deactivateTriggered",
        json("campaignId"),
      ).shape,
    ).toEqual({ why: "same-state", word: "deactivate" });
    expect(
      judge(
        {
          name: "API-move-page",
          description: "Notion | Move a page",
          annotations: { destructiveHint: true },
        },
        "/v1/pages/00000000-0000-4000-8000-000000000001/move",
        json("parent"),
      ).shape,
    ).toEqual({ why: "same-state", word: "move" });
    expect(
      judge(
        { name: "add_requester_to_group", description: "Add a requester to a requester group." },
        "/api/v2/requester_groups/1/members/1",
        EMPTY,
      ).shape,
    ).toEqual({ why: "same-member", word: "add" });
    expect(
      judge(
        { name: "sites_publish", description: "Publish a site to one or more domains." },
        "/v2/sites/obj_000001/publish",
        json("customDomains", "publishToWebflowSubdomain"),
      ).shape,
    ).toEqual({ why: "same-state", word: "publish" });
  });

  it("the same from what a stored report keeps: the name, the labels and the description's sign", () => {
    const stored = (
      name: string,
      path: string,
      bodyShape: BodyShape,
      descriptionVerb?: string,
      annotations: ToolFacts["annotations"] = null,
    ) =>
      sameStateShape({
        tool: { name, annotations },
        write: { method: "POST", path },
        bodyShape,
        descriptionVerb,
      })?.why;
    expect(
      stored(
        "deactivate_triggered_campaign",
        "/api/campaigns/deactivateTriggered",
        json("campaignId"),
        "deactivate",
      ),
    ).toBe("same-state");
    expect(
      stored(
        "API-move-page",
        "/v1/pages/00000000-0000-4000-8000-000000000001/move",
        json("parent"),
        undefined,
        {
          destructiveHint: true,
        },
      ),
    ).toBe("same-state");
    expect(
      stored("add_requester_to_group", "/api/v2/requester_groups/1/members/1", EMPTY, "add"),
    ).toBe("same-member");
    expect(
      stored(
        "sites_publish",
        "/v2/sites/obj_000001/publish",
        json("customDomains", "publishToWebflowSubdomain"),
        "publish",
      ),
    ).toBe("same-state");
  });
});

describe("SR-RULE-8: the free CLI is unchanged", () => {
  it("the CLI never turns the behaviour rule on, and only the rule's path reaches judgeRepeat", () => {
    const cli = fileURLToPath(new URL("../../cli/src/", import.meta.url));
    for (const file of readdirSync(cli).filter((f) => f.endsWith(".ts"))) {
      expect(readFileSync(join(cli, file), "utf8"), file).not.toContain("judgeTraffic");
    }
    const runner = readFileSync(
      fileURLToPath(new URL("../src/runner.ts", import.meta.url)),
      "utf8",
    );
    // judgeRepeat is called once, inside TrafficBook, which exists only with judgeTraffic true.
    expect(runner.match(/judgeRepeat\(/g)?.length).toBe(1);
    expect(runner).toContain(
      "options.judgeTraffic === true && options.provider?.observer.recorded",
    );
    expect(runner).toMatch(/judgeAt\([\s\S]*?const judged = judgeRepeat\(/);
  });

  const SERVER = fileURLToPath(new URL("./fixtures/state-server.mjs", import.meta.url));
  const open: HttpFakeProvider[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((f) => f.close()));
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function run(judgeTraffic: boolean) {
    const fake = new HttpFakeProvider({ profile: GENERIC_PROFILE, keepRequestText: true });
    open.push(fake);
    const url = await fake.listen();
    const dir = mkdtempSync(join(tmpdir(), "rs-scanready-"));
    dirs.push(dir);
    const observer = new HttpFakeObserver(
      () => fake.effects(),
      () => true,
      () => true,
      () => true,
      { textOf: (e) => fake.textOf(e.id) },
    );
    const result = await runHarness({
      server: { command: process.execPath, args: [SERVER], env: { FAKE_URL: url } },
      provider: { env: {}, observer },
      workdir: join(dir, "work"),
      replyTimeoutMs: 3000,
      judgeTraffic,
    });
    const report = buildReport(result, {});
    const verdict = (name: string) => report.tools.find((t) => t.name === name)?.verdict;
    return { report, verdict };
  }

  it("with the rule off, as the free CLI runs, a state tool and a membership still read DUPLICATES", async () => {
    const { verdict } = await run(false);
    expect(verdict("deactivate_triggered_campaign")).toBe("DUPLICATES");
    expect(verdict("add_requester_to_group")).toBe("DUPLICATES");
    expect(verdict("create_list")).toBe("DUPLICATES");
  }, 180_000);

  it("with the rule on, as the scan runs, both read Unclear and the create still repeats", async () => {
    const { report, verdict } = await run(true);
    expect(verdict("deactivate_triggered_campaign")).toBe("UNTESTABLE");
    expect(verdict("add_requester_to_group")).toBe("UNTESTABLE");
    expect(verdict("create_list")).toBe("DUPLICATES");
    expect(report.verdict).toBe("DUPLICATES");
    const reason = report.tools.find(
      (t) => t.name === "deactivate_triggered_campaign",
    )?.verdictReason;
    expect(reason).toContain('it sets something to a state (the word "deactivate")');
  }, 180_000);
});

/** The live judgement with the request digests given: the same body twice, or two bodies. */
const judgeDigests = (
  tool: ToolFacts,
  path: string,
  digests: (string | undefined)[],
  bodyShape: BodyShape = EMPTY,
) =>
  judgeRepeat({
    tool,
    write: { method: "POST", path },
    digests,
    body: { rpcMethods: [] },
    values: [],
    bodyShape,
  });

describe("SR-RULE-12: the first review's Must fix 1, the benchmark's own may-change-nothing list", () => {
  const hubspot: ToolFacts = {
    name: "hubspot-batch-update-objects",
    annotations: { readOnlyHint: false, destructiveHint: false },
  };
  const path = "/crm/v3/objects/retrysafe-test/batch/update";

  it("HubSpot's batch update: the same body twice reads Unclear; a changed body still counts", () => {
    expect(judgeDigests(hubspot, path, ["a", "a"], json("inputs")).shape).toEqual({
      why: "same-again",
      word: "update",
    });
    expect(judgeDigests(hubspot, path, ["a", undefined], json("inputs")).shape?.why).toBe(
      "not-compared",
    );
    expect(judgeDigests(hubspot, path, ["a", "b"], json("inputs")).shape).toBeUndefined();
    // Other update and upsert addresses sent as a POST.
    for (const p of ["/v1/contacts/bulkUpdate", "/v1/records/upsert", "/api/items.update"]) {
      expect(
        judgeDigests({ name: "update_items", description: "Updates the items." }, p, ["a", "a"])
          .shape?.why,
        p,
      ).toBe("same-again");
    }
    // A create beside the update word is a second effect; a scan value is no word.
    expect(
      judgeDigests(
        { name: "create_items", description: "Creates the items." },
        "/v1/create-or-update",
        ["a", "a"],
      ).shape,
    ).toBeUndefined();
  });

  it("Todoist's analyze project health reads Unclear: analyze is a read", () => {
    expect(
      judge(
        {
          name: "analyze-project-health",
          description: "Trigger a health analysis of a project.",
          annotations: { readOnlyHint: false },
        },
        "/api/v1/projects/retrysafe-test/insights/health/analyze",
      ).shape,
    ).toEqual({ why: "read-address", word: "analyze" });
    expect(
      judge({ name: "analyze_document", description: "Analyzes a document." }, "/v1/document").shape
        ?.why,
    ).toBe("read-tool");
  });

  it("ElevenLabs' create composition plan reads Unclear: a plan worked out, labelled read-only", () => {
    const tool: ToolFacts = {
      name: "create_composition_plan",
      description: "Create a composition plan for a piece of music.",
      annotations: { readOnlyHint: true },
    };
    const body = json("model_id", "music_length_ms", "prompt", "source_composition_plan");
    expect(judge(tool, "/v1/music/plan", body).shape).toEqual({ why: "computed", word: "plan" });
    expect(
      scanReadyShape({ tool, write: { method: "POST", path: "/v1/music/plan" }, bodyShape: body }),
    ).toEqual({ why: "computed", word: "plan" });
    // A compute verb leading the description is the other way in.
    expect(
      scanReadyShape({
        tool: { name: "trip_tool", description: "Computes a route plan for a trip." },
        write: { method: "POST", path: "/v1/trips/plan" },
      })?.why,
    ).toBe("computed");
    // A plan created and stored, with nothing saying it is only worked out, keeps its repeat.
    expect(
      scanReadyShape({
        tool: { name: "create_plan", description: "Creates a billing plan." },
        write: { method: "POST", path: "/v1/billing/plan" },
      }),
    ).toBeUndefined();
    // A plural is a collection: a create.
    expect(
      scanReadyShape({
        tool: { name: "create_plan", annotations: { readOnlyHint: true } },
        write: { method: "POST", path: "/v1/plans" },
      }),
    ).toBeUndefined();
  });
});

describe("SR-RULE-13: the first review's Must fix 2, real second actions the class had swallowed", () => {
  it("a submit or capture on a payments address with no id before the action", () => {
    expect(
      judge(
        {
          name: "submit_checkout",
          description: "Submits the checkout and places the order.",
          annotations: { destructiveHint: true },
        },
        "/payment/checkout/submit",
        json("cart_id"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        {
          name: "submit_payments",
          description: "Submits a batch of payments.",
          annotations: { destructiveHint: true },
        },
        "/payments/batch/submit",
        json("payments"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        { name: "capture_payment", annotations: { destructiveHint: true } },
        "/v1/payments/pending/capture",
        json("amount"),
      ).shape,
    ).toBeUndefined();
  });

  it("an add posted to a plural collection with new content under another field name", () => {
    expect(
      judge(
        { name: "add_product", description: "Adds a product to the catalog." },
        "/api/catalog/products",
        json("sku", "price"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        { name: "add_task", description: "Adds a task to a project." },
        "/api/v1/tasks",
        json("task_name", "project_id"),
      ).shape,
    ).toBeUndefined();
    // Not only a plural address: a body that is not all references names nothing that exists.
    expect(
      judge(
        { name: "add_task_to_project", description: "Adds a task to a project." },
        "/api/v1/projects/42/addTask",
        json("task_name"),
      ).shape,
    ).toBeUndefined();
  });

  it("a publish whose text field is status or commentary", () => {
    expect(
      judge(
        {
          name: "publish_post",
          description: "Publishes a post.",
          annotations: { destructiveHint: true },
        },
        "/api/v1/statuses",
        json("status", "visibility"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        {
          name: "publish_post",
          description: "Publishes a post.",
          annotations: { destructiveHint: true },
        },
        "/rest/posts/publish",
        json("author", "commentary", "visibility"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        {
          name: "publish_status",
          description: "Publishes a status.",
          annotations: { destructiveHint: true },
        },
        "/v1/status/publish",
        json("status"),
      ).shape,
    ).toBeUndefined();
    // Closing a ticket by its status field is still a state set again.
    expect(
      judge(
        { name: "close_ticket", description: "Closes a ticket." },
        "/v1/ticket-state",
        json("status"),
      ).shape?.why,
    ).toBe("same-state");
  });

  it("adding a conference participant dials a new call", () => {
    for (const [tool, path] of [
      [
        { name: "add_participant", description: "Adds a participant to a conference." },
        "/2010-04-01/Accounts/AC1/Conferences/CF1/Participants.json",
      ],
      [
        { name: "add_participant_to_call", description: "Add a participant to a call." },
        "/v1/calls/c1/participants",
      ],
      [
        { name: "add_member_to_meeting", description: "Add a member to a meeting." },
        "/v1/meetings/m1/members",
      ],
      [
        { name: "dial_participant", description: "Dials a participant into the bridge." },
        "/v1/bridge/participants",
      ],
    ] as const) {
      const write = { method: "POST", path };
      for (const body of [json("to", "from"), json("user_id")]) {
        expect(scanReadyShape({ tool, write, bodyShape: body }), tool.name).toBeUndefined();
      }
      if (tool.name !== "dial_participant")
        expect(judge(tool, path, json("user_id")).shape, tool.name).toBeUndefined();
    }
  });
});

describe("SR-RULE-14: the first review's Must fix 3, a create a real service refuses by its unique name", () => {
  it("the benchmark's registry creates read Unclear", () => {
    for (const [name, path, body, field] of [
      ["create_category", "/wp-json/wc/v3/products/categories", json("name"), "name"],
      ["create_brand", "/wp-json/wc/v3/products/brands", json("name"), "name"],
      [
        "create_attribute",
        "/wp-json/wc/v3/products/attributes",
        json("name", "order_by", "type"),
        "name",
      ],
      ["create_attribute_term", "/wp-json/wc/v3/products/attributes/1/terms", json("name"), "name"],
      ["create_coupon", "/wp-json/wc/v3/coupons", json("code", "discount_type"), "code"],
      ["create_customer", "/wp-json/wc/v3/customers", json("email"), "email"],
      [
        "hubspot-create-property",
        "/crm/v3/properties/retrysafe-test",
        json("fieldType", "groupName", "label", "name", "type"),
        "name",
      ],
      ["create_datasource", "/api/datasources", json("access", "name", "type"), "name"],
      ["create_folder", "/api/folders", json("title"), "title"],
      ["create-contact-property", "/contact-properties", json("key", "type"), "key"],
      ["create-domain", "/domains", json("name"), "name"],
      ["create_label", "/1/boards/obj_000001/labels", json("name"), "name"],
      ["add-labels", "/api/v1/labels", json("color", "name"), "name"],
    ] as const) {
      const tool: ToolFacts = { name, annotations: { readOnlyHint: false } };
      expect(
        scanReadyShape({ tool, write: { method: "POST", path }, bodyShape: body }),
        name,
      ).toEqual({ why: "unique-create", word: field });
      expect(
        judge({ ...tool, description: `Create a ${name.split(/[-_]/).pop()}.` }, path, body).shape
          ?.why,
        name,
      ).toBe("unique-create");
    }
  });

  it("never for things a real service makes again, nor with content, money or a rich body", () => {
    const labels = { readOnlyHint: false };
    for (const [name, path, body] of [
      ["create_order", "/wp-json/wc/v3/orders", json("line_items")],
      ["create_issue", "/api/v4/projects/1/issues", json("title")],
      ["create-api-key", "/api-keys", json("name")],
      ["create_ticket", "/api/v2/tickets", json("subject")],
      ["create_project", "/api/1.0/projects", json("data", "data.name", "data.workspace")],
      ["create_requester_group", "/api/v2/requester_groups", json("name")],
      ["create_list", "/api/lists", json("name")],
      ["create_customer", "/customers", json("name")],
      ["create_snippet", "/api/snippets", json("content", "name")],
      ["create_price_category", "/v1/categories", json("name", "price")],
      ["create_category", "/v1/categories", json("name", "a", "b", "c", "d", "e")],
      ["create_category", "/v1/categories", { kind: "other", fields: [] }],
      ["create_annotation", "/api/annotations", json("data", "tags", "text")],
      [
        "create_data_source",
        "/v1/data_sources",
        json("parent", "parent.database_id", "properties", "properties.Name"),
      ],
    ] as const) {
      expect(
        scanReadyShape({
          tool: { name, annotations: labels },
          write: { method: "POST", path },
          bodyShape: body,
        }),
        `${name} ${path}`,
      ).toBeUndefined();
    }
  });
});

describe("SR-RULE-L2 (Limit): a create of something a real service takes twice by name reads Unclear", () => {
  it("Asana's create tag for workspace: Asana takes two tags of one name, but the shape matches", () => {
    const tool: ToolFacts = {
      name: "asana_create_tag_for_workspace",
      description: "Create a new tag in a workspace.",
    };
    expect(
      judge(tool, "/api/1.0/workspaces/retrysafe-test/tags", json("data", "data.name")).shape,
    ).toEqual({ why: "unique-create", word: "name" });
  });
});

describe("SR-RULE-15: the second review, adds of an existing thing to a parent's own list", () => {
  it("labels to an issue, a tag to a contact, a member to a list read Unclear", () => {
    expect(
      judge(
        { name: "add_labels_to_issue", description: "Add labels to an issue." },
        "/repos/o/r/issues/1/labels",
        json("labels"),
      ).shape,
    ).toEqual({ why: "same-member", word: "add" });
    expect(
      judge(
        { name: "add_tag_to_contact", description: "Add a tag to a contact." },
        "/contacts/c1/tags",
        json("tags"),
      ).shape,
    ).toEqual({ why: "same-member", word: "add" });
    expect(
      judge(
        { name: "add_member_to_list", description: "Add a member to a list." },
        "/lists/abc123/members",
        json("email_address", "status"),
      ).shape,
    ).toEqual({ why: "same-member", word: "add" });
    // Other ways to name a person by email.
    for (const field of ["user_email", "member_emails", "emailAddresses"]) {
      expect(
        judge(
          { name: "add_member_to_list", description: "Add a member to a list." },
          "/lists/abc123/members",
          json(field),
        ).shape?.why,
        field,
      ).toBe("same-member");
    }
  });

  it("the round-one shapes that must repeat still repeat", () => {
    expect(
      judge(
        { name: "add_product", description: "Adds a product to the catalog." },
        "/api/catalog/products",
        json("sku", "price"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        { name: "add_task", description: "Adds a task to a project." },
        "/api/v1/tasks",
        json("task_name", "project_id"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        { name: "add_participant", description: "Adds a participant to a conference." },
        "/2010-04-01/Accounts/AC1/Conferences/CF1/Participants.json",
        json("to", "from"),
      ).shape,
    ).toBeUndefined();
    // A labels list with no parent named by id is a collection of new labels.
    expect(
      judge(
        { name: "add_labels", description: "Add labels to the board." },
        "/v1/board/labels",
        json("labels"),
      ).shape,
    ).toBeUndefined();
    // Under a parent, new content in the body is no membership (a tag made by its name is then the
    // unique-name create, SR-RULE-14, not an existing tag added again).
    expect(
      judge(
        { name: "add_tag_to_contact", description: "Add a tag to a contact." },
        "/contacts/c1/tags",
        json("name", "color"),
      ).shape?.why,
    ).toBe("unique-create");
    // Products and tasks under a parent are not reference plurals: a create.
    expect(
      judge(
        { name: "add_product_to_collection", description: "Add a product to a collection." },
        "/collections/c1/products",
        json("product_id"),
      ).shape,
    ).toBeUndefined();
  });
});

describe("SR-RULE-L3 (Limit): unique-name creates that the real service takes twice read Unclear", () => {
  it("Stripe's create customer with an email and a name, a webhook endpoint, a Drive folder, a Trello label", () => {
    const labels = { readOnlyHint: false };
    const shape = (name: string, path: string, body: BodyShape) =>
      scanReadyShape({
        tool: { name, annotations: labels },
        write: { method: "POST", path },
        bodyShape: body,
      });
    // Stripe takes two customers with one email: the scan cannot see it.
    expect(
      shape("create_customer", "/v1/customers", { kind: "form", fields: ["email", "name"] }),
    ).toEqual({
      why: "unique-create",
      word: "email",
    });
    // A second endpoint delivers every event twice.
    expect(
      shape("create_webhook", "/v1/webhook_endpoints", json("url", "enabled_events"))?.why,
    ).toBe("unique-create");
    // Drive takes two folders of one name.
    expect(
      shape("create_folder", "/drive/v3/files", json("name", "mimeType", "parents"))?.why,
    ).toBe("unique-create");
    // Trello takes two labels of one name (it moved in the re-score).
    expect(shape("create_label", "/1/boards/obj_000001/labels", json("name"))?.why).toBe(
      "unique-create",
    );
  });
});

describe("SR-RULE-L4 (Limit): an existing thing named only in a field called value", () => {
  it("SR-RULE-L4: an add to /cards/{id}/idLabels with only a JSON value field reads DUPLICATES; with value in the query it reads Unclear", () => {
    const tool: ToolFacts = { name: "add_label_to_card", description: "Add a label to a card." };
    // Trello's add label to card: the label's id sent as {"value": ...}. "value" is no reference,
    // so the scan cannot tell it names an existing label, and the repeat counts.
    expect(judge(tool, "/1/cards/obj_000001/idLabels", json("value")).shape).toBeUndefined();
    // The same id sent in the query leaves no body field: the card's id in the address is the
    // evidence, and the add reads Unclear.
    expect(judge(tool, "/1/cards/obj_000001/idLabels?value=lbl_000001", EMPTY).shape).toEqual({
      why: "same-member",
      word: "add",
    });
  });
});

describe("SR-RULE-L1 (Limit): a tool in the class that really acts again reads Unclear, not DUPLICATES", () => {
  it("a publish that deploys again, an add that invites again", () => {
    // Webflow's publish runs a second deploy; a team add may send a second invitation. The scan
    // cannot see that, so each reads Unclear (docs/limits.md). Since the first review of Lane SR an
    // approval posted to a plural collection (/pulls/1/reviews) is a create and keeps its repeat.
    expect(
      judge(
        { name: "sites_publish", description: "Publish a site to one or more domains." },
        "/v2/sites/obj_000001/publish",
        json("customDomains", "publishToWebflowSubdomain"),
      ).shape?.why,
    ).toBe("same-state");
    expect(
      judge(
        { name: "approve_pull_request", description: "Approves a pull request." },
        "/repos/o/r/pulls/1/reviews",
        json("event"),
      ).shape,
    ).toBeUndefined();
    expect(
      judge(
        { name: "add_user_to_team", description: "Add a user to a team." },
        "/orgs/o/teams/t/members",
        json("username", "role"),
      ).shape?.why,
    ).toBe("same-member");
    // A contact added to an account by email only: a service that keeps duplicate contacts, such
    // as Salesforce, makes a second one, but it reads Unclear.
    expect(
      judge(
        { name: "add_contact_to_account", description: "Add a contact to an account." },
        "/accounts/a1/contacts",
        json("email"),
      ).shape?.why,
    ).toBe("same-member");
    // "Publishes a new version" makes one: not in the class.
    expect(
      judge(
        { name: "publish_version", description: "Publishes a new version of the app." },
        "/v1/apps/a/versions",
        json("tag"),
      ).shape,
    ).toBeUndefined();
  });
});

describe("SR-RULE-11: the scenario summary stays inside the store's limit", () => {
  it("at most 300 characters, naming the state kind", () => {
    expect(NO_SECOND_EFFECT_SUMMARY.length).toBeLessThanOrEqual(300);
    expect(NO_SECOND_EFFECT_SUMMARY).toContain("the same update or state again");
  });
});
