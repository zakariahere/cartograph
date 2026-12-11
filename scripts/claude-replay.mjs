// A scripted stand-in for the Claude API, to see "Claude in the room" without an API key and to
// test the page end to end. It is not Claude: it plays one recorded design session (add a refunds
// flow to the shop example), streaming each tool call's JSON in small pieces the way the real
// API does with eager input streaming, whatever you ask.
//
//   node scripts/claude-replay.mjs [--port 7467] [--speed 1] [--whole]
//   then start Cartograph with ANTHROPIC_BASE_URL=http://127.0.0.1:7467 ANTHROPIC_API_KEY=replay
//
// It also speaks the OpenAI-compatible chat completions API on /v1/chat/completions, as Ollama,
// LM Studio or llama.cpp would, for the provider plugin: CARTOGRAPH_ASSISTANT_PROVIDER=openai
// CARTOGRAPH_ASSISTANT_BASE_URL=http://127.0.0.1:7467/v1. Tool arguments stream in fragments, as
// llama.cpp sends them, or arrive whole in one chunk with --whole, as Ollama sends them.
//
// Each request answers with the next turn of the script, counted from the last prompt in it.
import { createServer } from "node:http";

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const port = Number(opt("--port", 7467));
const speed = Number(opt("--speed", 1));
const whole = argv.includes("--whole");

const topic = (extra) => ({ cluster: "main", partitions: 6, "replication.factor": 3, "min.insync.replicas": 2, ...extra });

/** The session, one entry per model turn: thinking, text, and tool calls. */
const SCRIPT = [
  {
    thinking: "Refunds hang off payments. Let me read the outline first to see the groups and naming.",
    text: "Let me look at what is there first.",
    calls: [{ name: "model_outline", input: { model: "shop" } }],
  },
  {
    thinking: "Payments live in payments-domain. A refund is its own bounded context: new group, a consumer that reacts to payments, a producer that publishes refund events, and a DLQ so a poison payment does not block refunds.",
    calls: [
      {
        name: "model_upsert",
        input: {
          model: "shop",
          items: [
            { id: "refunds-domain", kind: "group", name: "Refunds" },
            { id: "refund-svc", kind: "producer", name: "Refund service", group: "refunds-domain", props: { "key.strategy": "paymentId", "reliability:instances": 2 } },
            { id: "refunds", kind: "topic", name: "refunds", group: "refunds-domain", props: topic({ key: "paymentId", ordering: "per-key", retention: "14d" }) },
          ],
        },
      },
    ],
  },
  {
    calls: [
      {
        name: "model_upsert",
        input: {
          model: "shop",
          items: [
            { id: "refund-handler", kind: "consumer_group", name: "refund-handler", group: "refunds-domain", props: { members: 2, "commit.strategy": "sync" } },
            { id: "refunds.dlq", kind: "topic", name: "refunds.dlq", group: "refunds-domain", props: topic({ partitions: 1, retention: "30d" }) },
          ],
        },
      },
    ],
  },
  {
    calls: [
      {
        name: "model_link",
        input: {
          model: "shop",
          items: [
            { from: "refund-handler", kind: "consumes", to: "payments", props: { "reliability:idempotent": true } },
            { from: "refund-svc", kind: "produces", to: "refunds" },
            { from: "refunds.dlq", kind: "dlq_for", to: "refund-handler" },
          ],
        },
      },
    ],
  },
  {
    text: "Checking the rules on what I added.",
    calls: [{ name: "model_validate", input: { model: "shop", scope: "refunds-domain" } }],
  },
  {
    calls: [{ name: "model_highlight", input: { model: "shop", ids: ["refund-handler", "refund-svc", "refunds", "refunds.dlq"] } }],
  },
  {
    text:
      "Added a **Refunds** context: `refund-handler` consumes `payments` idempotently and parks poison messages on `refunds.dlq`, " +
      "and `refund-svc` publishes to `refunds`, keyed by paymentId so a payment's refunds stay in order.\n\n" +
      "One thing I would push on: refunds move money, so `refunds` deserves `critical=true` and a transactional producer like `payment-svc` has. Say the word and I will add both.",
  },
];

let toolSeq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));

const turnIndex = (messages) => {
  let i = messages.length - 1;
  while (i >= 0 && !(messages[i].role === "user" && (typeof messages[i].content === "string" || messages[i].content.some?.((b) => b.type === "text")))) i--;
  return messages.slice(i + 1).filter((m) => m.role === "assistant").length;
};

const server = createServer(async (req, res) => {
  if (req.method === "POST" && req.url.startsWith("/v1/chat/completions")) return openai(req, res);
  if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "replay only serves /v1/messages and /v1/chat/completions" } }));
  }
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  const turn = SCRIPT[Math.min(turnIndex(body.messages), SCRIPT.length - 1)];
  let aborted = false;
  res.on("close", () => (aborted = true));
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const send = (e) => !aborted && res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  const id = `msg_replay_${Date.now()}`;
  send({
    type: "message_start",
    message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: 9800, cache_creation_input_tokens: 0 } },
  });
  let index = 0;
  const pieces = (s, n) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")) ?? [];
  if (turn.thinking) {
    send({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
    for (const p of pieces(turn.thinking, 12)) {
      send({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: p } });
      await sleep(25);
    }
    send({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "replay" } });
    send({ type: "content_block_stop", index: index++ });
  }
  if (turn.text) {
    send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    for (const p of pieces(turn.text, 5)) {
      send({ type: "content_block_delta", index, delta: { type: "text_delta", text: p } });
      await sleep(18);
    }
    send({ type: "content_block_stop", index: index++ });
  }
  for (const call of turn.calls ?? []) {
    send({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_replay_${++toolSeq}`, name: call.name, input: {} } });
    for (const p of pieces(JSON.stringify(call.input), 4)) {
      send({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: p } });
      await sleep(22);
    }
    send({ type: "content_block_stop", index: index++ });
  }
  send({ type: "message_delta", delta: { stop_reason: turn.calls?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 240 } });
  send({ type: "message_stop" });
  res.end();
});

/** The same session in the OpenAI-compatible wire format: reasoning, content, tool_calls by index. */
async function openai(req, res) {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  const turn = SCRIPT[Math.min(turnIndex(body.messages), SCRIPT.length - 1)];
  let aborted = false;
  res.on("close", () => (aborted = true));
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const id = `chatcmpl-replay-${Date.now()}`;
  const send = (delta, finish = null, extra = {}) =>
    !aborted && res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  const pieces = (s, n) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")) ?? [];
  for (const p of pieces(turn.thinking ?? "", 12)) {
    send({ reasoning_content: p });
    await sleep(25);
  }
  for (const p of pieces(turn.text ?? "", 5)) {
    send({ content: p });
    await sleep(18);
  }
  for (const [index, call] of (turn.calls ?? []).entries()) {
    const args = JSON.stringify(call.input);
    const callId = `call_replay_${++toolSeq}`;
    if (whole) {
      await sleep(400);
      send({ tool_calls: [{ index, id: callId, type: "function", function: { name: call.name, arguments: args } }] });
      continue;
    }
    send({ tool_calls: [{ index, id: callId, type: "function", function: { name: call.name, arguments: "" } }] });
    for (const p of pieces(args, 4)) {
      send({ tool_calls: [{ index, function: { arguments: p } }] });
      await sleep(22);
    }
  }
  send({}, turn.calls?.length ? "tool_calls" : "stop");
  if (!aborted) res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: body.model, choices: [], usage: { prompt_tokens: 14_000, completion_tokens: 240 } })}\n\ndata: [DONE]\n\n`);
  res.end();
}

server.listen(port, "127.0.0.1", () => process.stderr.write(`[claude-replay] scripted Claude API on http://127.0.0.1:${port} (not Claude: a recorded session)\n`));
