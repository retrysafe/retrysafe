/**
 * Paced terminal output, and an optional recording of it in asciicast v2 format.
 *
 * The asciicast v2 format is plain text: a JSON header line, then one JSON array per output
 * event: `[seconds, "o", text]`. Writing it here means no recording tool is needed, and the
 * recording is the same on every machine, because its clock is virtual: it advances by the
 * pauses the script asks for, never by how fast the machine happened to be.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const ESC = String.fromCharCode(27);
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI escape sequences.
const ANSI = /\u001b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const wrap = (code: string) => (text: string) => `${ESC}[${code}m${text}${ESC}[0m`;

/** Colour helpers. They always add escape codes; the stage removes them when colour is off. */
export const paint = {
  bold: wrap("1"),
  dim: wrap("2"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  cyan: wrap("36"),
  boldRed: wrap("1;31"),
  boldGreen: wrap("1;32"),
};

export interface AsciicastHeader {
  readonly version: 2;
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
  readonly title: string;
  readonly env: Readonly<Record<string, string>>;
}

export type AsciicastEvent = readonly [number, "o", string];

/** Collects output events with a virtual clock. */
export class CastRecorder {
  readonly #header: AsciicastHeader;
  readonly #events: AsciicastEvent[] = [];
  #seconds = 0;

  constructor(options: { width: number; height: number; title: string; timestamp?: number }) {
    this.#header = {
      version: 2,
      width: options.width,
      height: options.height,
      timestamp: options.timestamp ?? Math.floor(Date.now() / 1000),
      title: options.title,
      env: { TERM: "xterm-256color", SHELL: "/bin/zsh" },
    };
  }

  /** Seconds on the virtual clock. */
  get seconds(): number {
    return this.#seconds;
  }

  advance(ms: number): void {
    this.#seconds += ms / 1000;
  }

  output(text: string): void {
    // A terminal needs a carriage return as well as a line feed.
    const data = text.replace(/\r?\n/g, "\r\n");
    this.#events.push([Math.round(this.#seconds * 1e6) / 1e6, "o", data]);
  }

  /** The recording as asciicast v2 text: one JSON value per line. */
  toString(): string {
    return `${[JSON.stringify(this.#header), ...this.#events.map((e) => JSON.stringify(e))].join("\n")}\n`;
  }

  save(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.toString());
  }
}

export interface StageOptions {
  /** Skip the real pauses. The recording's virtual clock still advances. */
  readonly fast: boolean;
  /** Keep colour codes in what is written to `write`. */
  readonly color: boolean;
  readonly write: (text: string) => void;
  readonly recorder?: CastRecorder;
  /** Virtual time each printed line takes, so a block of lines does not appear all at once. */
  readonly lineMs?: number;
}

export class Stage {
  readonly #options: StageOptions;
  readonly #lineMs: number;

  constructor(options: StageOptions) {
    this.#options = options;
    this.#lineMs = options.lineMs ?? 60;
  }

  /** Print one line (or several, if `text` contains line breaks). */
  line(text = ""): void {
    const full = `${text}\n`;
    this.#options.write(this.#options.color ? full : stripAnsi(full));
    const recorder = this.#options.recorder;
    if (recorder !== undefined) {
      recorder.output(full);
      recorder.advance(this.#lineMs);
    }
  }

  /** Wait. The recording's clock always advances; the real wait is skipped in fast mode. */
  async pause(ms: number): Promise<void> {
    this.#options.recorder?.advance(ms);
    if (this.#options.fast || ms <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }
}

/** Break `text` into lines of at most `width` characters, at spaces. */
export function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let current = "";
    for (const word of paragraph.split(/\s+/).filter((w) => w !== "")) {
      if (current !== "" && current.length + 1 + word.length > width) {
        lines.push(current);
        current = word;
      } else {
        current = current === "" ? word : `${current} ${word}`;
      }
    }
    lines.push(current);
  }
  return lines;
}
