// The stand-ins for providers whose address is written into a server's code: the reply shapes the
// servers' clients read, how each provider's writes are recorded (so the counting rule works
// unchanged), and https with a certificate from a test authority, trusted by the client in the test.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AWS_PROFILE,
  CLOUDFLARE_PROFILE,
  FIXED_HOST_PROFILES,
  NOTION_PROFILE,
  PAYPAL_PROFILE,
  SENDGRID_PROFILE,
  SLACK_PROFILE,
  TWILIO_PROFILE,
} from "../src/providers/fixed-host-profiles.ts";
import { type HttpFakeProfile, HttpFakeProvider } from "../src/providers/http-fake.ts";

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

const json = { "content-type": "application/json" };
const form = { "content-type": "application/x-www-form-urlencoded" };

describe("every fixed-host stand-in is registered by name", () => {
  it("has a profile for each provider the report maps", () => {
    for (const name of [
      "sendgrid",
      "twilio",
      "mailgun",
      "paypal",
      "cloudflare",
      "notion",
      "slack",
      "aws",
    ]) {
      expect(FIXED_HOST_PROFILES[name]?.name).toBe(name);
    }
  });
});

describe("SendGrid stand-in", () => {
  it("answers a send with 202, an empty body and a message id, and records one write", async () => {
    const { fake, url } = await start(SENDGRID_PROFILE);
    const res = await fetch(`${url}/v3/mail/send`, { method: "POST", headers: json, body: "{}" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(res.headers.get("x-message-id")).toBeTruthy();
    expect(fake.effects()).toHaveLength(1);
  });

  it("answers template and list creates with the documented fields, and a contact upsert with a job id", async () => {
    const { fake, url } = await start(SENDGRID_PROFILE);
    const t = await (
      await fetch(`${url}/v3/templates`, {
        method: "POST",
        headers: json,
        body: '{"name":"a","generation":"dynamic"}',
      })
    ).json();
    expect(t.id).toMatch(/^d-/);
    expect(t.name).toBe("a");
    expect(t.generation).toBe("dynamic");
    const l = await (
      await fetch(`${url}/v3/marketing/lists`, {
        method: "POST",
        headers: json,
        body: '{"name":"b"}',
      })
    ).json();
    expect(l.name).toBe("b");
    expect(l.contact_count).toBe(0);
    const c = await fetch(`${url}/v3/marketing/contacts`, {
      method: "PUT",
      headers: json,
      body: '{"contacts":[]}',
    });
    expect(c.status).toBe(202);
    expect((await c.json()).job_id).toBeTruthy();
    expect(fake.effects()).toHaveLength(3);
  });

  it("records a repeated send as a second effect (SendGrid documents no idempotency key)", async () => {
    const { fake, url } = await start(SENDGRID_PROFILE);
    for (let i = 0; i < 2; i += 1) {
      await fetch(`${url}/v3/mail/send`, { method: "POST", headers: json, body: '{"a":1}' });
    }
    expect(fake.effects()).toHaveLength(2);
  });
});

describe("Twilio stand-in", () => {
  it("answers a form-encoded message create with a sid, queued status and the To and Body", async () => {
    const { fake, url } = await start(TWILIO_PROFILE);
    const res = await fetch(`${url}/2010-04-01/Accounts/AC1/Messages.json`, {
      method: "POST",
      headers: form,
      body: "To=%2B15005550001&Body=hi&From=%2B15005550006",
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.sid).toMatch(/^SM[0-9]{32}$/);
    expect(body.status).toBe("queued");
    expect(body.to).toBe("+15005550001");
    expect(body.body).toBe("hi");
    expect(fake.effects()).toHaveLength(1);
  });

  it("answers Verify, Conversations and Calls creates with the right sid prefixes", async () => {
    const { fake, url } = await start(TWILIO_PROFILE);
    const post = async (path: string, body: string) =>
      (await fetch(`${url}${path}`, { method: "POST", headers: form, body })).json();
    expect((await post("/v2/Services", "FriendlyName=x")).sid).toMatch(/^VA/);
    const v = await post("/v2/Services/VA1/Verifications", "To=%2B1&Channel=sms");
    expect(v.sid).toMatch(/^VE/);
    expect(v.status).toBe("pending");
    expect((await post("/v1/Conversations", "FriendlyName=c")).sid).toMatch(/^CH/);
    expect((await post("/v1/Conversations/CH1/Messages", "Body=m")).sid).toMatch(/^IM/);
    expect(
      (await post("/2010-04-01/Accounts/AC1/Calls.json", "To=%2B1&From=%2B2&Url=http%3A%2F%2Fx"))
        .sid,
    ).toMatch(/^CA/);
    expect(fake.effects()).toHaveLength(5);
  });
});

describe("PayPal stand-in", () => {
  it("answers the token call first, and does not count it as a write", async () => {
    const { fake, url } = await start(PAYPAL_PROFILE);
    const res = await fetch(`${url}/v1/oauth2/token`, {
      method: "POST",
      headers: form,
      body: "grant_type=client_credentials",
    });
    const body = await res.json();
    expect(body.token_type).toBe("Bearer");
    expect(body.access_token).toBeTruthy();
    expect(typeof body.expires_in).toBe("number");
    expect(fake.effects()).toHaveLength(0);
  });

  it("answers an order create with an id, CREATED and an approve link; a repeat is a second write", async () => {
    const { fake, url } = await start(PAYPAL_PROFILE);
    const a = await (
      await fetch(`${url}/v2/checkout/orders`, {
        method: "POST",
        headers: json,
        body: '{"intent":"CAPTURE"}',
      })
    ).json();
    expect(a.status).toBe("CREATED");
    expect(a.links.map((l: Loose) => l.rel)).toContain("approve");
    await fetch(`${url}/v2/checkout/orders`, {
      method: "POST",
      headers: json,
      body: '{"intent":"CAPTURE"}',
    });
    expect(fake.effects()).toHaveLength(2);
  });

  it("answers product, invoice-number, invoice and refund calls; the invoice number call only reads", async () => {
    const { fake, url } = await start(PAYPAL_PROFILE);
    const p = await (
      await fetch(`${url}/v1/catalogs/products`, {
        method: "POST",
        headers: json,
        body: '{"name":"n","type":"SERVICE"}',
      })
    ).json();
    expect(p.id).toMatch(/^PROD-/);
    const n = await (
      await fetch(`${url}/v2/invoicing/generate-next-invoice-number`, {
        method: "POST",
        headers: json,
        body: "{}",
      })
    ).json();
    expect(n.invoice_number).toBeTruthy();
    const i = await (
      await fetch(`${url}/v2/invoicing/invoices`, { method: "POST", headers: json, body: "{}" })
    ).json();
    expect(i.href).toContain("/v2/invoicing/invoices/");
    const r = await (
      await fetch(`${url}/v2/payments/captures/CAP1/refund`, {
        method: "POST",
        headers: json,
        body: "{}",
      })
    ).json();
    expect(r.status).toBe("COMPLETED");
    expect(fake.effects()).toHaveLength(3);
  });
});

describe("Cloudflare stand-in", () => {
  it("wraps every answer in the API envelope and records writes", async () => {
    const { fake, url } = await start(CLOUDFLARE_PROFILE);
    const created = await (
      await fetch(`${url}/client/v4/accounts/A/r2/buckets`, {
        method: "POST",
        headers: json,
        body: '{"name":"b"}',
      })
    ).json();
    expect(created.success).toBe(true);
    expect(created.errors).toEqual([]);
    expect(created.result.name).toBe("b");
    expect(created.result.id).toBeTruthy();
    const list = await (await fetch(`${url}/client/v4/accounts/A/r2/buckets`)).json();
    expect(list.success).toBe(true);
    expect(list.result).toEqual([]);
    expect(list.result_info.total_count).toBe(0);
    expect(fake.effects()).toHaveLength(1);
  });
});

describe("Notion stand-in", () => {
  it("answers page, comment and block-children writes with 200 and the documented objects", async () => {
    const { fake, url } = await start(NOTION_PROFILE);
    const page = await fetch(`${url}/v1/pages`, {
      method: "POST",
      headers: json,
      body: '{"parent":{"page_id":"p"},"properties":{}}',
    });
    expect(page.status).toBe(200);
    const p = await page.json();
    expect(p.object).toBe("page");
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
    const c = await (
      await fetch(`${url}/v1/comments`, {
        method: "POST",
        headers: json,
        body: '{"parent":{"page_id":"p"},"rich_text":[]}',
      })
    ).json();
    expect(c.object).toBe("comment");
    const b = await (
      await fetch(`${url}/v1/blocks/b1/children`, {
        method: "PATCH",
        headers: json,
        body: '{"children":[{"type":"paragraph"}]}',
      })
    ).json();
    expect(b.object).toBe("list");
    expect(b.results[0].object).toBe("block");
    expect(fake.effects()).toHaveLength(3);
  });

  it("answers a read of a page without recording anything", async () => {
    const { fake, url } = await start(NOTION_PROFILE);
    const p = await (await fetch(`${url}/v1/pages/abc`)).json();
    expect(p.object).toBe("page");
    expect(fake.effects()).toHaveLength(0);
  });
});

describe("Slack stand-in", () => {
  it("answers chat.postMessage with ok, the channel, a ts and the message; a repeat is a second write", async () => {
    const { fake, url } = await start(SLACK_PROFILE);
    const body = '{"channel":"C1","text":"hi"}';
    const a = await (
      await fetch(`${url}/api/chat.postMessage`, { method: "POST", headers: json, body })
    ).json();
    expect(a.ok).toBe(true);
    expect(a.channel).toBe("C1");
    expect(a.ts).toMatch(/^\d+\.\d{6}$/);
    expect(a.message.text).toBe("hi");
    await fetch(`${url}/api/chat.postMessage`, { method: "POST", headers: json, body });
    expect(fake.effects()).toHaveLength(2);
  });

  it("lists channels on a GET without recording a write", async () => {
    const { fake, url } = await start(SLACK_PROFILE);
    const r = await (await fetch(`${url}/api/conversations.list?limit=10`)).json();
    expect(r.ok).toBe(true);
    expect(r.channels.length).toBeGreaterThan(0);
    expect(fake.effects()).toHaveLength(0);
  });
});

describe("AWS stand-in", () => {
  const run = (url: string, id: string) =>
    fetch(`${url}/`, {
      method: "POST",
      headers: form,
      body: `Action=RunInstances&Version=2016-11-15&ImageId=ami-1&MinCount=1&MaxCount=1&Id=${id}`,
    });

  it("answers RunInstances with XML holding an instance id, records one write, and a repeat is a second write", async () => {
    const { fake, url } = await start(AWS_PROFILE);
    const res = await run(url, "tok-1");
    expect(res.headers.get("content-type")).toContain("xml");
    const text = await res.text();
    expect(text).toContain("<RunInstancesResponse");
    expect(text).toMatch(/<instanceId>i-[0-9a-f]{17}<\/instanceId>/);
    expect(fake.effects()).toHaveLength(1);
    await run(url, "tok-2");
    expect(fake.effects()).toHaveLength(2);
  });

  it("records an SQS SendMessage and treats Describe and GetCallerIdentity as reads", async () => {
    const { fake, url } = await start(AWS_PROFILE);
    const sent = await (
      await fetch(`${url}/`, {
        method: "POST",
        headers: {
          "content-type": "application/x-amz-json-1.0",
          "x-amz-target": "AmazonSQS.SendMessage",
        },
        body: '{"QueueUrl":"q","MessageBody":"x"}',
      })
    ).json();
    expect(sent.MessageId).toBeTruthy();
    expect(sent.MD5OfMessageBody).toBeTruthy();
    expect(fake.effects()).toHaveLength(1);
    const who = await (
      await fetch(`${url}/`, {
        method: "POST",
        headers: form,
        body: "Action=GetCallerIdentity&Version=2011-06-15",
      })
    ).text();
    expect(who).toContain("<Account>");
    await fetch(`${url}/`, {
      method: "POST",
      headers: form,
      body: "Action=DescribeInstances&Version=2016-11-15",
    });
    expect(fake.effects()).toHaveLength(1);
  });

  it("answers a per-service reference file with an empty list of read-only actions", async () => {
    const { url } = await start(AWS_PROFILE);
    const doc = await (await fetch(`${url}/v1/ec2/ec2.json`)).json();
    expect(doc.Actions).toEqual([]);
  });
});

describe("https with a certificate from a test authority", () => {
  it("is served for the named host and trusted by a client that is given that authority", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rs-fixed-tls-"));
    try {
      const sh = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      sh([
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-days",
        "1",
        "-subj",
        "/CN=test authority",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign",
      ]);
      sh([
        "req",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.csr",
        "-subj",
        "/CN=api.sendgrid.com",
      ]);
      execFileSync(
        "sh",
        [
          "-c",
          "printf 'subjectAltName=DNS:api.sendgrid.com\\n' > ext && openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 1 -extfile ext",
        ],
        { cwd: dir, stdio: "pipe" },
      );
      const fake = new HttpFakeProvider({ profile: SENDGRID_PROFILE });
      open.push(fake);
      const url = await fake.listenTls(0, "127.0.0.1", {
        cert: readFileSync(join(dir, "leaf.pem"), "utf8"),
        key: readFileSync(join(dir, "leaf.key"), "utf8"),
      });
      const port = Number(new URL(url).port);
      const get = (ca: string | undefined) =>
        new Promise<{ status?: number | undefined; error?: string }>((done) => {
          const req = httpsRequest(
            {
              host: "127.0.0.1",
              port,
              servername: "api.sendgrid.com",
              path: "/__retrysafe/health",
              ...(ca === undefined ? {} : { ca }),
            },
            (res) => {
              res.resume();
              res.on("end", () => done({ status: res.statusCode }));
            },
          );
          req.on("error", (e) => done({ error: (e as NodeJS.ErrnoException).code ?? e.message }));
          req.end();
        });
      expect(await get(readFileSync(join(dir, "ca.pem"), "utf8"))).toEqual({ status: 200 });
      // Without the authority, the same connection is refused.
      expect((await get(undefined)).error).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
