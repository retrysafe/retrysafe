/**
 * Stand-ins for providers whose address is written into a server's code. The report runs map the
 * real provider names to the stand-in on a network with no way out and serve https for them with a
 * certificate from a test authority made for that run. These profiles hold only the reply shapes
 * the servers' clients read. Reply shapes come from each provider's published API reference.
 */
import type { FakeReply, FakeRequest, HttpFakeProfile } from "./http-fake.ts";

interface Shape {
  readonly method: string;
  readonly path: RegExp;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: (request: FakeRequest, id: string, nowMs: number) => unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numberOf(id: string): number {
  return Number(id.replace(/\D/g, "")) || 1;
}

function isoOf(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

/** The value of `name` in a JSON body or a form body, as text. */
function sent(request: FakeRequest, name: string): string | undefined {
  const fromForm = request.form?.get(name);
  if (fromForm !== null && fromForm !== undefined) return fromForm;
  const fromJson = asRecord(request.json)[name];
  return typeof fromJson === "string" ? fromJson : undefined;
}

function shaped(
  name: string,
  idPrefix: string,
  shapes: readonly Shape[],
  fallback?: (request: FakeRequest, mutation: boolean, id: string) => FakeReply | undefined,
): HttpFakeProfile {
  return {
    name,
    idPrefix,
    respond: (request, context) => {
      for (const shape of shapes) {
        if (shape.method === request.method && shape.path.test(request.path)) {
          return {
            status: shape.status ?? (request.method === "POST" ? 201 : 200),
            body: shape.body(request, context.id, context.nowMs),
            ...(shape.headers === undefined ? {} : { headers: shape.headers }),
          };
        }
      }
      return fallback?.(request, context.mutation, context.id);
    },
  };
}

function hex32(n: number): string {
  return n.toString(16).padStart(32, "0");
}

/** An id in the form a provider uses: a letter prefix and a counter padded with zeros. */
function padded(prefix: string, n: number, width = 32): string {
  return `${prefix}${String(n).padStart(width, "0")}`;
}

const ok = (body: unknown, status = 200): FakeReply => ({ status, body });

/**
 * SendGrid v3. Sources: the "Mail Send" reference (https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send):
 * a successful send answers 202 with an empty body and an `X-Message-Id` header. "Create a transactional template": 201 with
 * `id`, `name`, `generation`, `updated_at` and `versions`. "Create List" (Marketing Campaigns): 201 with `id`, `name`,
 * `contact_count` and `_metadata`. "Add or Update a Contact": 202 with a `job_id`.
 */
export const SENDGRID_PROFILE = shaped(
  "sendgrid",
  "sg",
  [
    {
      method: "POST",
      path: /^\/v3\/mail\/send\/?$/,
      status: 202,
      body: () => "",
      headers: { "x-message-id": "retrysafe-message" },
    },
    {
      method: "POST",
      path: /^\/v3\/templates\/?$/,
      body: (request, id, nowMs) => ({
        id: padded("d-", numberOf(id), 32),
        name: sent(request, "name") ?? "",
        generation: sent(request, "generation") ?? "legacy",
        updated_at: isoOf(nowMs).replace("T", " ").slice(0, 19),
        versions: [],
        warnings: [],
      }),
    },
    {
      method: "POST",
      path: /^\/v3\/marketing\/lists\/?$/,
      body: (request, id) => ({
        id: `00000000-0000-4000-8000-${String(numberOf(id)).padStart(12, "0")}`,
        name: sent(request, "name") ?? "",
        contact_count: 0,
        _metadata: { self: `https://api.sendgrid.com/v3/marketing/lists/${id}` },
      }),
    },
    {
      method: "PUT",
      path: /^\/v3\/marketing\/contacts\/?$/,
      status: 202,
      body: (_request, id) => ({ job_id: `job-${id}` }),
    },
  ],
  (request, mutation) => (mutation ? undefined : request.method === "GET" ? ok([]) : undefined),
);

/**
 * Twilio. Sources: the REST API references for "Message resource" (create: 201 with `sid` "SM" and 32 hex digits, `status`
 * "queued", the To, From and Body), "Call resource" (`sid` "CA"), Verify "Service" (`sid` "VA") and "Verification" (`sid` "VE",
 * `status` "pending"), Conversations "Conversation" (`sid` "CH") and "Message" (`sid` "IM"), and "Application" (`sid` "AP").
 * Requests are form encoded; the reply is JSON.
 */
export const TWILIO_PROFILE = (() => {
  const created =
    (prefix: string, extra: (request: FakeRequest) => Record<string, unknown> = () => ({})) =>
    (request: FakeRequest, id: string, nowMs: number): Record<string, unknown> => ({
      sid: padded(prefix, numberOf(id)),
      account_sid: "AC00000000000000000000000000000000",
      date_created: new Date(nowMs).toUTCString().replace("GMT", "+0000"),
      date_updated: new Date(nowMs).toUTCString().replace("GMT", "+0000"),
      ...extra(request),
    });
  const form = (request: FakeRequest, name: string): string | null =>
    request.form?.get(name) ??
    (typeof asRecord(request.json)[name] === "string"
      ? (asRecord(request.json)[name] as string)
      : null);
  return shaped("twilio", "tw", [
    {
      method: "POST",
      path: /\/Accounts\/[^/]+\/Messages(\.json)?\/?$/,
      body: created("SM", (r) => ({
        to: form(r, "To"),
        from: form(r, "From") ?? "+15005550006",
        body: form(r, "Body"),
        status: "queued",
        num_segments: "1",
        num_media: "0",
        direction: "outbound-api",
        api_version: "2010-04-01",
        error_code: null,
        error_message: null,
        messaging_service_sid: form(r, "MessagingServiceSid"),
        uri: "/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json",
      })),
    },
    {
      method: "POST",
      path: /\/Accounts\/[^/]+\/Calls(\.json)?\/?$/,
      body: created("CA", (r) => ({
        to: form(r, "To"),
        from: form(r, "From"),
        status: "queued",
        direction: "outbound-api",
        api_version: "2010-04-01",
        duration: null,
      })),
    },
    {
      method: "POST",
      path: /\/Accounts\/[^/]+\/Applications(\.json)?\/?$/,
      body: created("AP", (r) => ({
        friendly_name: form(r, "FriendlyName"),
        api_version: "2010-04-01",
      })),
    },
    {
      method: "POST",
      path: /^\/v2\/Services\/?$/,
      body: created("VA", (r) => ({
        friendly_name: form(r, "FriendlyName"),
        code_length: Number(form(r, "CodeLength") ?? "6"),
        lookup_enabled: false,
        psd2_enabled: false,
        skip_sms_to_landlines: false,
        do_not_share_warning_enabled: false,
      })),
    },
    {
      method: "POST",
      path: /^\/v2\/Services\/[^/]+\/Verifications\/?$/,
      body: created("VE", (r) => ({
        service_sid: "VA00000000000000000000000000000001",
        to: form(r, "To"),
        channel: form(r, "Channel"),
        status: "pending",
        valid: false,
        lookup: {},
        send_code_attempts: [],
      })),
    },
    {
      method: "POST",
      path: /^\/v1\/Conversations\/?$/,
      body: created("CH", (r) => ({
        chat_service_sid: "IS00000000000000000000000000000001",
        friendly_name: form(r, "FriendlyName"),
        unique_name: form(r, "UniqueName"),
        state: "active",
        attributes: form(r, "Attributes") ?? "{}",
      })),
    },
    {
      method: "POST",
      path: /^\/v1\/Conversations\/[^/]+\/Messages\/?$/,
      body: created("IM", (r) => ({
        conversation_sid: "CH00000000000000000000000000000001",
        index: 0,
        author: form(r, "Author") ?? "system",
        body: form(r, "Body"),
        attributes: "{}",
      })),
    },
  ]);
})();

/** Mailgun has no write tool in the tested version, so its stand-in only answers reads. */
export const MAILGUN_PROFILE = shaped("mailgun", "mg", []);

/**
 * PayPal. Sources: the REST API reference for "Create order" (201: `id`, `status` CREATED, `links` with `self` and `approve`),
 * "Create product" (201: `id`, `name`, `type`, `create_time`), "Create draft invoice" (201: `rel`, `href`, `method`), "Generate
 * invoice number" (200: `invoice_number`), "Refund captured payment" (201: `id`, `status`), and "Get access token" (`access_token`,
 * `token_type`, `expires_in`).
 */
export const PAYPAL_PROFILE: HttpFakeProfile = (() => {
  const link = (href: string, rel: string, method = "GET") => ({ href, rel, method });
  const base = "https://api-m.sandbox.paypal.com";
  const paypalId = (id: string, prefix = ""): string =>
    `${prefix}${numberOf(id).toString(36).toUpperCase().padStart(16, "0")}`;
  const profile = shaped("paypal", "pp", [
    {
      method: "POST",
      path: /^\/v1\/oauth2\/token\/?$/,
      status: 200,
      body: () => ({
        scope: "https://uri.paypal.com/services/payments/payment",
        access_token: "A21AA0000000000000000000000000000000000000000",
        token_type: "Bearer",
        app_id: "APP-00000000000000000",
        expires_in: 32400,
        nonce: "retrysafe",
      }),
    },
    {
      method: "POST",
      path: /^\/v2\/checkout\/orders\/?$/,
      body: (_r, id) => ({
        id: paypalId(id),
        status: "CREATED",
        links: [
          link(`${base}/v2/checkout/orders/${paypalId(id)}`, "self"),
          link(`https://www.sandbox.paypal.com/checkoutnow?token=${paypalId(id)}`, "approve"),
          link(`${base}/v2/checkout/orders/${paypalId(id)}`, "update", "PATCH"),
          link(`${base}/v2/checkout/orders/${paypalId(id)}/capture`, "capture", "POST"),
        ],
      }),
    },
    {
      method: "POST",
      path: /^\/v1\/catalogs\/products\/?$/,
      body: (request, id, nowMs) => ({
        id: paypalId(id, "PROD-"),
        name: sent(request, "name") ?? "",
        description: sent(request, "description") ?? "",
        type: sent(request, "type") ?? "SERVICE",
        category: sent(request, "category") ?? null,
        create_time: isoOf(nowMs),
        links: [link(`${base}/v1/catalogs/products/${paypalId(id, "PROD-")}`, "self")],
      }),
    },
    {
      method: "POST",
      path: /^\/v2\/invoicing\/generate-next-invoice-number\/?$/,
      status: 200,
      body: () => ({ invoice_number: "0001" }),
    },
    {
      method: "POST",
      path: /^\/v2\/invoicing\/invoices\/?$/,
      body: (_r, id) => link(`${base}/v2/invoicing/invoices/INV2-${paypalId(id)}`, "self"),
    },
    {
      method: "POST",
      path: /^\/v2\/payments\/captures\/[^/]+\/refund\/?$/,
      body: (_r, id) => ({
        id: paypalId(id),
        status: "COMPLETED",
        links: [link(`${base}/v2/payments/refunds/${paypalId(id)}`, "self")],
      }),
    },
    {
      method: "POST",
      path: /^\/v1\/billing\/plans\/?$/,
      body: (request, id, nowMs) => ({
        id: paypalId(id, "P-"),
        product_id: sent(request, "product_id") ?? "",
        name: sent(request, "name") ?? "",
        status: "ACTIVE",
        create_time: isoOf(nowMs),
        links: [link(`${base}/v1/billing/plans/${paypalId(id, "P-")}`, "self")],
      }),
    },
  ]);
  return {
    ...profile,
    readPaths: [/^\/v2\/invoicing\/generate-next-invoice-number\/?$/],
  };
})();

/**
 * Cloudflare API v4. Source: the API reference's response envelope, the same on every endpoint: `success`, `errors`,
 * `messages` and `result` (an object for one item, a list for a collection, with `result_info` holding the page counts).
 */
export const CLOUDFLARE_PROFILE = shaped("cloudflare", "cf", [], (request, mutation, id) => {
  if (mutation) {
    const echoed = asRecord(request.json);
    if (request.method === "DELETE")
      return ok({ success: true, errors: [], messages: [], result: { id: "0".repeat(32) } });
    return ok({
      success: true,
      errors: [],
      messages: [],
      result: { ...echoed, id: hex32(numberOf(id)), created_on: new Date(0).toISOString() },
    });
  }
  if (request.method !== "GET") return undefined;
  const collection = !/\/[0-9a-f]{32}\/?$/.test(request.path);
  return ok({
    success: true,
    errors: [],
    messages: [],
    result: collection ? [] : { id: "00000000000000000000000000000001" },
    ...(collection ? { result_info: { page: 1, per_page: 20, count: 0, total_count: 0 } } : {}),
  });
});

/**
 * Notion API. Source: the reference pages for "Create a page", "Create a comment", "Append block children" and "Create a
 * database": each answers 200 with an object that has `object`, `id` and times.
 */
export const NOTION_PROFILE = (() => {
  const when = (nowMs: number) => isoOf(nowMs);
  const richText = (text: string) => [
    { type: "text", text: { content: text, link: null }, plain_text: text },
  ];
  const uuid = (id: string): string =>
    `00000000-0000-4000-8000-${String(numberOf(id)).padStart(12, "0")}`;
  return shaped(
    "notion",
    "nt",
    [
      {
        method: "POST",
        path: /^\/v1\/pages\/?$/,
        status: 200,
        body: (request, id, nowMs) => ({
          object: "page",
          id: uuid(id),
          created_time: when(nowMs),
          last_edited_time: when(nowMs),
          archived: false,
          in_trash: false,
          parent: asRecord(request.json).parent ?? { type: "workspace", workspace: true },
          properties: asRecord(request.json).properties ?? {},
          url: `https://www.notion.so/${uuid(id).replaceAll("-", "")}`,
        }),
      },
      {
        method: "POST",
        path: /^\/v1\/comments\/?$/,
        status: 200,
        body: (request, id, nowMs) => ({
          object: "comment",
          id: uuid(id),
          parent: asRecord(request.json).parent ?? {},
          discussion_id: uuid(id),
          created_time: when(nowMs),
          last_edited_time: when(nowMs),
          created_by: { object: "user", id: "00000000-0000-4000-8000-0000000000aa" },
          rich_text: asRecord(request.json).rich_text ?? richText(""),
        }),
      },
      {
        method: "PATCH",
        path: /^\/v1\/blocks\/[^/]+\/children\/?$/,
        status: 200,
        body: (request, id, nowMs) => ({
          object: "list",
          type: "block",
          block: {},
          has_more: false,
          next_cursor: null,
          results: (Array.isArray(asRecord(request.json).children)
            ? (asRecord(request.json).children as unknown[])
            : []
          ).map((child, i) => ({
            ...asRecord(child),
            object: "block",
            id: `${uuid(id).slice(0, -2)}${String(i).padStart(2, "0")}`,
            created_time: when(nowMs),
            last_edited_time: when(nowMs),
            archived: false,
            has_children: false,
          })),
        }),
      },
      {
        method: "POST",
        path: /^\/v1\/(databases|data_sources)\/?$/,
        status: 200,
        body: (request, id, nowMs) => ({
          object: /data_sources/.test(request.path) ? "data_source" : "database",
          id: uuid(id),
          created_time: when(nowMs),
          last_edited_time: when(nowMs),
          title: asRecord(request.json).title ?? [],
          properties: asRecord(request.json).properties ?? {},
        }),
      },
    ],
    (request, mutation) => {
      if (mutation || request.method !== "GET") return undefined;
      const object = /\/pages\//.test(request.path)
        ? "page"
        : /\/blocks\//.test(request.path)
          ? "block"
          : /\/users/.test(request.path)
            ? "user"
            : /\/databases\/|\/data_sources\//.test(request.path)
              ? "database"
              : "list";
      return ok(
        object === "list"
          ? { object, results: [], has_more: false, next_cursor: null }
          : {
              object,
              id: "00000000-0000-4000-8000-000000000001",
              archived: false,
              parent: { type: "workspace", workspace: true },
              properties: {},
            },
      );
    },
  );
})();

/**
 * Slack Web API. Source: the method reference pages for chat.postMessage, chat.update and reactions.add: HTTP 200 with
 * `ok: true`. chat.postMessage returns the `channel`, the message `ts` ("seconds.microseconds") and the `message`.
 */
export const SLACK_PROFILE = (() => {
  const stamp = (id: string, nowMs: number): string =>
    `${Math.floor(nowMs / 1000)}.${String(numberOf(id)).padStart(6, "0")}`;
  return shaped(
    "slack",
    "sl",
    [
      {
        method: "POST",
        path: /^\/api\/chat\.postMessage\/?$/,
        status: 200,
        body: (request, id, nowMs) => {
          const text = sent(request, "text") ?? "";
          const ts = stamp(id, nowMs);
          return {
            ok: true,
            channel: sent(request, "channel") ?? "C00000000",
            ts,
            message: {
              type: "message",
              subtype: "bot_message",
              text,
              ts,
              bot_id: "B00000000",
              ...(sent(request, "thread_ts") === undefined
                ? {}
                : { thread_ts: sent(request, "thread_ts") }),
            },
          };
        },
      },
      {
        method: "POST",
        path: /^\/api\/chat\.update\/?$/,
        status: 200,
        body: (request) => ({
          ok: true,
          channel: sent(request, "channel") ?? "C00000000",
          ts: sent(request, "ts") ?? "0.000001",
          text: sent(request, "text") ?? "",
          message: {
            type: "message",
            text: sent(request, "text") ?? "",
            ts: sent(request, "ts") ?? "0.000001",
          },
        }),
      },
      {
        method: "POST",
        path: /^\/api\/reactions\.add\/?$/,
        status: 200,
        body: () => ({ ok: true }),
      },
    ],
    (request) => {
      if (request.method === "GET" && /conversations\.list/.test(request.path)) {
        return ok({
          ok: true,
          channels: [{ id: "C00000000", name: "general" }],
          response_metadata: { next_cursor: "" },
        });
      }
      return ok({ ok: true });
    },
  );
})();

/**
 * AWS. Sources: the EC2 API reference for RunInstances (query protocol, XML reply with `reservationId` and an `instancesSet`) and
 * the SQS API reference for SendMessage (JSON protocol, reply `MD5OfMessageBody` and `MessageId`). Every write is recorded; the
 * stand-in models no repeat-protection for AWS. Calls that only read (Describe, Get, List) are not effects.
 */
export const AWS_PROFILE: HttpFakeProfile = (() => {
  const xml = (body: string, id: string): FakeReply => ({
    status: 200,
    headers: { "content-type": "text/xml;charset=UTF-8" },
    body: `<?xml version="1.0" encoding="UTF-8"?>\n${body.replaceAll("{REQUEST}", `req-${id}`)}`,
  });
  const action = (request: FakeRequest): string => request.form?.get("Action") ?? "";
  const target = (request: FakeRequest): string => request.headers["x-amz-target"] ?? "";
  const instance = (id: string, request: FakeRequest, nowMs: number): string => {
    const n = numberOf(id);
    return `<item><instanceId>i-${n.toString(16).padStart(17, "0")}</instanceId><imageId>${request.form?.get("ImageId") ?? "ami-00000000"}</imageId><instanceState><code>0</code><name>pending</name></instanceState><privateDnsName/><dnsName/><reason/><amiLaunchIndex>0</amiLaunchIndex><instanceType>${request.form?.get("InstanceType") ?? "t3.micro"}</instanceType><launchTime>${isoOf(nowMs)}</launchTime><placement><availabilityZone>us-east-1a</availabilityZone><groupName/><tenancy>default</tenancy></placement><monitoring><state>disabled</state></monitoring><architecture>x86_64</architecture><rootDeviceType>ebs</rootDeviceType><virtualizationType>hvm</virtualizationType><hypervisor>xen</hypervisor></item>`;
  };
  return {
    name: "aws",
    idPrefix: "aws",
    isMutation: (request) => {
      if (request.method === "GET") return false;
      const a = action(request);
      if (a !== "") return !/^(Describe|Get|List)/.test(a);
      const t = target(request);
      if (t !== "") return !/\.(Describe|Get|List|Receive)/.test(t);
      return undefined;
    },
    respond: (request, context) => {
      if (request.method === "GET") {
        const service = /^\/v1\/([^/]+)\/\1\.json$/.exec(request.path);
        if (service !== null) {
          return ok({ Name: service[1], Version: "v1", Actions: [] });
        }
        return undefined;
      }
      const a = action(request);
      if (a === "RunInstances") {
        const body = `<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>{REQUEST}</requestId><reservationId>r-${numberOf(context.id).toString(16).padStart(17, "0")}</reservationId><ownerId>000000000000</ownerId><groupSet/><instancesSet>${instance(context.id, request, context.nowMs)}</instancesSet></RunInstancesResponse>`;
        return xml(body, context.id);
      }
      if (a === "GetCallerIdentity") {
        return xml(
          '<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::000000000000:user/retrysafe-test</Arn><UserId>AIDA00000000000000000</UserId><Account>000000000000</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>{REQUEST}</RequestId></ResponseMetadata></GetCallerIdentityResponse>',
          context.id,
        );
      }
      if (a.startsWith("Describe") && a.endsWith("s")) {
        return xml(
          `<${a}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>{REQUEST}</requestId></${a}Response>`,
          context.id,
        );
      }
      if (/SendMessage$/.test(target(request))) {
        return {
          status: 200,
          headers: { "content-type": "application/x-amz-json-1.0" },
          body: {
            MD5OfMessageBody: "5d41402abc4b2a76b9719d911017c592",
            MessageId: `00000000-0000-4000-8000-${String(numberOf(context.id)).padStart(12, "0")}`,
          },
        };
      }
      return undefined;
    },
  };
})();

export const FIXED_HOST_PROFILES: Record<string, HttpFakeProfile> = {
  sendgrid: SENDGRID_PROFILE,
  twilio: TWILIO_PROFILE,
  mailgun: MAILGUN_PROFILE,
  paypal: PAYPAL_PROFILE,
  cloudflare: CLOUDFLARE_PROFILE,
  notion: NOTION_PROFILE,
  slack: SLACK_PROFILE,
  aws: AWS_PROFILE,
};

export { asRecord, isoOf, numberOf, sent };
