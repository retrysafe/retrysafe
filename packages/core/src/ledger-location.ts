/**
 * Where a ledger lives when nobody names a file. One ledger per server, in a per-user state
 * folder, so the protection does not depend on the folder a process happened to start in.
 *
 * Only one agent host at a time can use a given server's ledger. Two hosts that start the same
 * server (two coding sessions, or a desktop app and a terminal) get the same file, and the
 * ledger lock lets only one of them run: the other refuses to start with a plain message until
 * the first stops. To run both at once, give one of them its own ledger (--ledger or
 * RETRYSAFE_LEDGER) or its own server id. Different servers never share a default file: the
 * runtime's default server id includes a hash of the whole command (see the CLI's
 * `defaultServerId`).
 *
 *   $XDG_STATE_HOME/retrysafe/<server id>.db   when XDG_STATE_HOME is set to an absolute path
 *   ~/.retrysafe/<server id>.db                 otherwise
 *
 * An explicit path (--ledger, RETRYSAFE_LEDGER) always wins over this default.
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface LedgerLocationOptions {
  /** Default: process.env. Only XDG_STATE_HOME is read. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Default: the user's home folder. */
  readonly home?: string;
}

/** The per-user folder that holds default ledgers. */
export function defaultLedgerDir(options: LedgerLocationOptions = {}): string {
  const env = options.env ?? process.env;
  const xdg = env.XDG_STATE_HOME?.trim();
  // The XDG spec says a relative value is invalid and must be ignored.
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return join(xdg, "retrysafe");
  return join(options.home ?? homedir(), ".retrysafe");
}

/**
 * A file name for a server id. Letters, digits, dot, dash and underscore are kept; every other
 * character is written as %XX, so two different ids never share a file and an id can never
 * name a folder outside the state folder.
 */
export function ledgerFileName(serverId: string): string {
  if (serverId === "") throw new TypeError("A server id is needed to name its ledger file");
  let name = "";
  for (const byte of new TextEncoder().encode(serverId)) {
    const char = String.fromCharCode(byte);
    name += /[A-Za-z0-9._-]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `${name}.db`;
}

/** The default ledger file for a server: `<state folder>/<server id>.db`. */
export function defaultLedgerPath(serverId: string, options: LedgerLocationOptions = {}): string {
  return join(defaultLedgerDir(options), ledgerFileName(serverId));
}
