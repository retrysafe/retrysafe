/**
 * The 60-second duplicate-charge demo.
 *
 * One agent, one lost reply, three setups. Each setup gets its own fake Stripe, so the count of
 * charges at the end is what Stripe really holds, not what any server says it did.
 *
 *   1. A plain MCP server: no idempotency key, no record. The agent asks again, so it is charged twice.
 *   2. The same plain server with the RetrySafe runtime in front. The retry is stopped.
 *   3. The hardened Stripe server (packages/servers/stripe). The retry gets the first answer back.
 *
 * Everything is local. The "agent" is a few lines that do what MCP tells a client to do when a
 * reply never arrives: ask again.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  launchDirect,
  relayCommand,
  type ServerCommand,
  type SessionLauncher,
} from "@retrysafe/tester";
import { createRuntimeLauncher } from "retrysafe";
import { Agent, type AgentReply } from "./agent.ts";
import { type FakeStripe, startFakeStripe } from "./fake-stripe.ts";
import { CastRecorder, paint, Stage, wrapText } from "./stage.ts";

export const TOOL = "create-payment-intent";
const AMOUNT_CENTS = 2000;
const WIDTH = 92;
const LABEL_WIDTH = 10;

export interface DemoCommands {
  /** Starts the plain MCP server. Environment is added by the demo. */
  readonly plainServer: { readonly command: string; readonly args: readonly string[] };
  /** Starts the hardened Stripe MCP server. Environment is added by the demo. */
  readonly hardenedServer: { readonly command: string; readonly args: readonly string[] };
}

export interface DemoOptions {
  /** Skip the real pauses. Default false. */
  readonly fast?: boolean;
  /** Keep colour in what is written. Default false. */
  readonly color?: boolean;
  /** Where the demo's text goes. */
  readonly write: (text: string) => void;
  /** Also write an asciicast v2 recording to this path. */
  readonly recordPath?: string;
  /** How to start the two servers. Default: the built files next to this one. */
  readonly commands?: DemoCommands;
}

export interface SetupResult {
  readonly name: string;
  /** How many charges Stripe really holds after the retry. */
  readonly charges: number;
}

export interface DemoResult {
  readonly plain: SetupResult;
  readonly runtime: SetupResult;
  readonly hardened: SetupResult;
  /** Charges made with no protection. */
  readonly unprotected: number;
  /** Charges made with protection, one number per protected setup. */
  readonly protected: readonly number[];
  /** True if the demo showed what it says it shows: more than one unprotected, exactly one protected. */
  readonly ok: boolean;
  /** Length of the recording's clock in seconds, whether or not the pauses were really waited. */
  readonly seconds: number;
}

/** Where the servers are, found from this file's own location. */
export function defaultCommands(): DemoCommands {
  const fromSource = import.meta.url.endsWith(".ts");
  const plain = fileURLToPath(
    new URL(fromSource ? "./plain-server.ts" : "./plain-server.js", import.meta.url),
  );
  let stripeEntry: string;
  try {
    stripeEntry = fileURLToPath(import.meta.resolve("@retrysafe/server-stripe"));
  } catch {
    throw new Error("The hardened Stripe server is not built. Run: pnpm install && pnpm build");
  }
  return {
    plainServer: {
      command: process.execPath,
      args: fromSource ? ["--experimental-strip-types", "--no-warnings", plain] : [plain],
    },
    hardenedServer: {
      command: process.execPath,
      args: [join(dirname(stripeEntry), "bin.js")],
    },
  };
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

interface Narrator {
  say(label: string, text: string, color?: (text: string) => string): void;
  /** Long text, wrapped under the label column. */
  paragraph(label: string, text: string, color?: (text: string) => string): void;
  pause(ms: number): Promise<void>;
}

interface Setup {
  readonly title: string;
  readonly intro: readonly string[];
  readonly launcher: SessionLauncher;
  readonly server: { readonly command: string; readonly args: readonly string[] };
  /** Arguments to the tool. The hardened server needs an operation_id. */
  readonly toolArgs: Readonly<Record<string, unknown>>;
  /** The runtime answers for the lost reply, so the agent never sees the wire fail. */
  readonly runtimeInFront?: boolean;
  /** What each step looks like on screen. */
  readonly script: {
    readonly firstTry: string;
    readonly afterLost: readonly string[];
    readonly retryTry: string;
    /** Said after the retry, whatever came back. */
    readonly closing: (charges: number) => { readonly text: string; readonly good: boolean };
  };
}

export async function runDemo(options: DemoOptions): Promise<DemoResult> {
  const recorder =
    options.recordPath === undefined
      ? undefined
      : new CastRecorder({
          width: WIDTH + 6,
          height: 44,
          title: "RetrySafe: the duplicate charge, in 60 seconds",
        });
  const stage = new Stage({
    fast: options.fast ?? false,
    color: options.color ?? false,
    write: options.write,
    ...(recorder === undefined ? {} : { recorder }),
  });
  const commands = options.commands ?? defaultCommands();
  const workdir = mkdtempSync(join(tmpdir(), "retrysafe-demo-"));

  const narrator: Narrator = {
    say(label, text, color = (t) => t) {
      stage.line(`  ${paint.bold(label.padEnd(LABEL_WIDTH))}${color(text)}`);
    },
    paragraph(label, text, color = (t) => t) {
      const lines = wrapText(text, WIDTH - LABEL_WIDTH - 4);
      lines.forEach((line, index) => {
        const head = index === 0 ? label.padEnd(LABEL_WIDTH) : " ".repeat(LABEL_WIDTH);
        stage.line(`  ${paint.bold(head)}${color(line)}`);
      });
    },
    pause: (ms) => stage.pause(ms),
  };

  const rule = (title: string): string => {
    const head = `── ${title} `;
    return paint.cyan(head + "─".repeat(Math.max(0, WIDTH - head.length)));
  };

  async function play(setup: Setup, number: number): Promise<SetupResult> {
    const stripe: FakeStripe = await startFakeStripe();
    const ledger = join(workdir, `setup-${number}`);
    let seen = 0;
    stripe.onRequest((event) => {
      seen += 1;
      if (event.replayed) {
        narrator.say(
          "stripe",
          `already charged under this key: sent back ${event.id}, no new charge`,
          paint.yellow,
        );
      } else {
        const key = event.keyed ? " (with an idempotency key)" : "";
        narrator.say(
          "stripe",
          `charged ${dollars(event.amount)}: ${event.id} created${key}`,
          paint.green,
        );
      }
    });
    let agent: Agent | undefined;
    try {
      stage.line();
      stage.line(rule(`${number}. ${setup.title}`));
      for (const line of setup.intro) stage.line(`   ${paint.dim(line)}`);
      await narrator.pause(3000);

      const wrapped = relayCommand([{ tool: TOOL, call: 1, fault: "drop-response" }], {
        command: setup.server.command,
        args: setup.server.args,
        env: {
          STRIPE_BASE_URL: stripe.url,
          STRIPE_SECRET_KEY: stripe.apiKey,
          RETRYSAFE_LEDGER: join(ledger, "server.db"),
          RETRYSAFE_HTTP_TIMEOUT_MS: "3000",
        },
      } satisfies ServerCommand);
      const session = await setup.launcher({
        server: wrapped,
        ledgerPath: join(ledger, "runtime.db"),
        serverId: "plain-stripe-mcp",
      });
      agent = new Agent(session);
      await agent.initialize();

      const call = async (label: string): Promise<AgentReply> => {
        narrator.say("agent", `${label}`, paint.cyan);
        const before = seen;
        const reply = await (agent as Agent).callTool(TOOL, setup.toolArgs);
        if (seen === before && reply.kind === "answer") {
          narrator.say("stripe", "nothing new reached Stripe", paint.dim);
        }
        return reply;
      };
      const showReply = (reply: AgentReply): void => {
        if (reply.kind === "lost") {
          narrator.say("wire", "the reply was lost on the way back", paint.red);
          return;
        }
        const first = reply.text.split(/\n\s*\n/)[0] ?? reply.text;
        narrator.paragraph(
          "answer",
          first.replace(/\s+/g, " ").trim(),
          reply.isError ? paint.yellow : (t) => t,
        );
      };

      await narrator.pause(1200);
      const firstReply = await call(setup.script.firstTry);
      if (setup.runtimeInFront === true) {
        narrator.say("wire", "the server's reply was lost before it reached RetrySafe", paint.red);
      }
      showReply(firstReply);
      await narrator.pause(2200);
      for (const line of setup.script.afterLost) {
        narrator.paragraph("agent", line);
        await narrator.pause(3000);
      }
      showReply(await call(setup.script.retryTry));
      await narrator.pause(2200);

      const charges = stripe.charges();
      const closing = setup.script.closing(charges);
      narrator.paragraph(
        "result",
        `Stripe holds ${charges} ${plural(charges, "charge", "charges")}. ${closing.text}`,
        closing.good ? paint.boldGreen : paint.boldRed,
      );
      await narrator.pause(4000);
      return { name: setup.title, charges };
    } finally {
      try {
        await agent?.close();
      } catch {
        // The demo is over; a server that will not stop politely is not worth a stack trace.
      }
      await stripe.close();
    }
  }

  const baseArgs = { amount: AMOUNT_CENTS, currency: "usd" } as const;
  const lostWords =
    "Nothing came back. Did the charge happen? The agent cannot tell. MCP says to ask again.";

  try {
    stage.line();
    stage.line(paint.bold("RetrySafe demo: the duplicate charge"));
    stage.line(paint.dim("A fake Stripe on this machine. Nothing real is charged. No network."));
    stage.line();
    stage.line(`An AI agent has one job: charge a customer ${dollars(AMOUNT_CENTS)}.`);
    stage.line("The charge goes through. Then the reply is lost on the way back to the agent.");
    stage.line("So the agent does what MCP tells a client to do: it asks again.");
    stage.line(paint.dim("Same agent, same lost reply, three setups."));
    await stage.pause(7000);

    const plain = await play(
      {
        title: "A plain MCP server",
        intro: [
          "Sends the charge to Stripe. No idempotency key, no record of what it sent.",
          "Most MCP servers that change something work like this today.",
        ],
        launcher: launchDirect,
        server: commands.plainServer,
        toolArgs: baseArgs,
        script: {
          firstTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}`,
          afterLost: [lostWords],
          retryTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}  (second try)`,
          closing: (charges) => ({
            text: `The customer paid ${dollars(charges * AMOUNT_CENTS)} for a ${dollars(AMOUNT_CENTS)} order.`,
            good: charges === 1,
          }),
        },
      },
      1,
    );

    const runtime = await play(
      {
        title: "The same plain server, with RetrySafe in front",
        intro: [
          "The RetrySafe runtime sits between the agent and the server.",
          "It writes each action down before it goes out. It does not trust a lost reply.",
        ],
        launcher: createRuntimeLauncher({ cwd: workdir }),
        runtimeInFront: true,
        server: commands.plainServer,
        toolArgs: baseArgs,
        script: {
          firstTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}`,
          afterLost: [
            "RetrySafe told the agent the truth: it cannot tell. The agent asks again anyway.",
          ],
          retryTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}  (second try)`,
          closing: (charges) => ({
            text:
              charges === 1
                ? "The second try was stopped. A person checks with Stripe."
                : "The second try went through.",
            good: charges === 1,
          }),
        },
      },
      2,
    );

    const hardened = await play(
      {
        title: "The hardened Stripe server",
        intro: [
          "Built with RetrySafe. The agent names the action (an operation ID).",
          "The server sends that name to Stripe as the idempotency key and keeps the result.",
        ],
        launcher: launchDirect,
        server: commands.hardenedServer,
        toolArgs: { ...baseArgs, operation_id: "charge-order-1042" },
        script: {
          firstTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}  operation_id charge-order-1042`,
          afterLost: [`${lostWords.split(" Did")[0]} It asks again with the same operation ID.`],
          retryTry: `${TOOL}  ${dollars(AMOUNT_CENTS)}  operation_id charge-order-1042`,
          closing: (charges) => ({
            text:
              charges === 1
                ? "The agent got the first result back. Nothing was charged twice."
                : "The second try went through.",
            good: charges === 1,
          }),
        },
      },
      3,
    );

    const protectedCharges = [runtime.charges, hardened.charges];
    const ok = plain.charges > 1 && protectedCharges.every((n) => n === 1);

    stage.line();
    stage.line(rule("Result"));
    const row = (name: string, charges: number, good: boolean): void => {
      const text = `${charges} ${plural(charges, "charge", "charges")}`;
      stage.line(`   ${name.padEnd(46)}${(good ? paint.boldGreen : paint.boldRed)(text)}`);
    };
    row("Plain MCP server", plain.charges, plain.charges === 1);
    row("Same server, RetrySafe in front", runtime.charges, runtime.charges === 1);
    row("Hardened Stripe server", hardened.charges, hardened.charges === 1);
    stage.line();
    const protectedText = protectedCharges.every((n) => n === protectedCharges[0])
      ? `${protectedCharges[0]} ${plural(protectedCharges[0] ?? 0, "charge", "charges")}`
      : protectedCharges.join(" and ");
    stage.line(
      paint.bold(
        `Unprotected: ${plain.charges} ${plural(plain.charges, "charge", "charges")}. Protected: ${protectedText}.`,
      ),
    );
    stage.line();
    stage.line(
      paint.dim(
        "Run it yourself: pnpm demo   (--fast skips the pauses, --record <file> saves a recording)",
      ),
    );
    await stage.pause(5000);

    recorder?.save(options.recordPath as string);
    return {
      plain,
      runtime,
      hardened,
      unprotected: plain.charges,
      protected: protectedCharges,
      ok,
      seconds: recorder?.seconds ?? 0,
    };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}
