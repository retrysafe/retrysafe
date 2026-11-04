import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { startStdioProxy } from "@retrysafe/proxy";
import { environmentFor, type LineSession, type SessionLauncher } from "@retrysafe/tester";

export interface RuntimeLauncherOptions {
  /** How long the runtime waits for the server before it treats a reply as lost. Default 500. */
  readonly callTimeoutMs?: number;
  readonly cwd?: string;
}

const DEFAULT_CALL_TIMEOUT_MS = 500;

/**
 * Starts the RetrySafe runtime (the stdio proxy) around a command and gives the harness the
 * client side of it. This is what `retrysafe test --through-runtime` uses: the same scenarios,
 * with the runtime between the client and the (fault-injecting) server.
 *
 * A kill of this session stops the runtime's input, which makes it shut the server down and
 * settle any call still waiting as uncertain. It is not a SIGKILL of the runtime process; the
 * runtime's own crash recovery is covered by its own tests.
 */
export function createRuntimeLauncher(options: RuntimeLauncherOptions = {}): SessionLauncher {
  return async (spec): Promise<LineSession> => {
    const input = new PassThrough();
    const output = new PassThrough();
    const proxy = await startStdioProxy({
      command: spec.server.command,
      args: spec.server.args,
      ledgerPath: spec.ledgerPath,
      serverId: spec.serverId,
      callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      input,
      output,
      cwd: spec.server.cwd ?? options.cwd ?? process.cwd(),
      env: environmentFor(spec.server),
      childStderr: "ignore",
      shutdownGraceMs: 2000,
    });
    const listeners: Array<(message: unknown) => void> = [];
    createInterface({ input: output, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (text) => {
      if (text.trim() === "") return;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      for (const listener of listeners) listener(message);
    });
    const closed = proxy.done.then(() => undefined);
    return {
      send(message) {
        if (!input.writableEnded) input.write(`${JSON.stringify(message)}\n`);
      },
      onMessage(listener) {
        listeners.push(listener);
      },
      closed,
      async close() {
        if (!input.writableEnded) input.end();
        await closed;
      },
      kill() {
        proxy.stop();
      },
    };
  };
}
