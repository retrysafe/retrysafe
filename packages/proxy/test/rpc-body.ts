/**
 * What an MCP client reads from one HTTP reply: the JSON body, or, for an event stream, the last
 * JSON-RPC message on it. The HTTP runtime answers a guarded call
 * whose upstream replied with a stream as a stream too (its messages forwarded, RetrySafe's own
 * answer last), so tests that used to read one JSON body read the reply through this.
 */
export function rpcBodyText(contentType: string, text: string): unknown {
  if (!contentType.includes("text/event-stream")) return text === "" ? {} : JSON.parse(text);
  const messages: unknown[] = [];
  for (const block of text.split(/\r\n\r\n|\n\n|\r\r/)) {
    const data = block
      .split(/\r\n|\n|\r/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data !== "") messages.push(JSON.parse(data));
  }
  return messages.at(-1) ?? {};
}

export async function rpcBody(response: Response): Promise<unknown> {
  return rpcBodyText(response.headers.get("content-type") ?? "", await response.text());
}
