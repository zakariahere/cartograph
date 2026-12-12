/** The `data:` payloads of a server-sent event stream, one per event, until `[DONE]` or the end. */
export async function* sseData(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw abortError();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + (buffer[nl] === "\r" ? 2 : 1));
        if (line === "") {
          if (data.length) {
            const payload = data.join("\n");
            data = [];
            if (payload.trim() === "[DONE]") return;
            yield payload;
          }
        } else if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
        // comments (": keep-alive"), event:, id: and retry: lines carry nothing we use
      }
    }
    if (data.length && data.join("\n").trim() !== "[DONE]") yield data.join("\n");
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // already released by a cancel
    }
  }
}

export const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" });
