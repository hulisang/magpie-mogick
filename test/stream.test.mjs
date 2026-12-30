import { describe, expect, test } from "bun:test";
import { createResumableSseStream } from "../lib/stream.mjs";

function makeStream(chunks, { errorAfter = null } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
        return;
      }
      if (errorAfter) {
        controller.error(errorAfter);
      } else {
        controller.close();
      }
    },
  });
}

describe("resumable SSE stream", () => {
  test("reconnects with Last-Event-ID and X-LLM-Store-Request-Id, deduplicates replayed events, preserves tool_calls, and sends finish ACK", async () => {
    const reqs = [];

    const initialBody = makeStream(
      [
        `id: 1\ndata: ${JSON.stringify({
          model: "deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: { content: "Hel" } }],
        })}\n\n`,
        `id: 2\ndata: ${JSON.stringify({
          model: "deepseek-v4-flash-0731",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "file__dot__read", arguments: '{"pa' } }],
              },
            },
          ],
        })}\n\n`,
      ],
      { errorAfter: new Error("socket reset") },
    );

    const initialResponse = new Response(initialBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-llm-store-resumable": "true",
        "x-llm-store-request-id": "req_abc_123",
      },
    });

    const fetchFn = async (url, init = {}) => {
      const hdrs = new Headers(init.headers);
      reqs.push({ url, method: init.method, headers: hdrs, body: init.body });

      if (hdrs.get("x-llm-store-resume-control") === "finish") {
        return new Response(null, { status: 204 });
      }

      // Replay event 2 (duplicate, should be skipped) then emit event 3 and [DONE]
      const resumedBody = makeStream([
        `id: 2\ndata: ${JSON.stringify({
          model: "deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: { content: "DUPLICATE" } }],
        })}\n\n`,
        `id: 3\ndata: ${JSON.stringify({
          model: "deepseek-v4-flash-0731",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "", type: "", function: { name: "", arguments: 'th":"a.txt"}' } }],
              },
            },
          ],
        })}\n\n`,
        `id: 4\ndata: [DONE]\n\n`,
      ]);

      return new Response(resumedBody, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-llm-store-resumable": "true",
          "x-llm-store-request-id": "req_abc_123",
        },
      });
    };

    const stream = createResumableSseStream({
      initialResponse,
      targetUrl: "https://copilot.tongyuan.cc/api/v1/chat/completions",
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        authorization: "Bearer tok_1",
        "x-llm-store-idempotency-key": "mc_01",
      }),
      body: '{"model":"deepseek-v4-flash","stream":true,"messages":[]}',
      fetchFn,
      sleepFn: async () => {},
      frameOptions: { clientModel: "deepseek-v4-flash", stripMogickArgs: true, stripReasoning: true },
    });

    const outText = await new Response(stream).text();
    // Wait a microtask tick for best-effort finish ACK
    await new Promise((r) => setTimeout(r, 10));

    const blocks = outText.trim().split("\n\n");
    expect(blocks.length).toBe(4);
    expect(outText).not.toContain("DUPLICATE");

    // Verify tool_call backfill survived across reconnect
    const frame3Data = blocks[2].split("\n").find((l) => l.startsWith("data: ")).slice(6);
    const parsed3 = JSON.parse(frame3Data);
    expect(parsed3.model).toBe("deepseek-v4-flash");
    expect(parsed3.choices[0].delta.tool_calls[0]).toEqual({
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "file.read", arguments: 'th":"a.txt"}' },
    });
    expect(blocks[3]).toContain("data: [DONE]");

    // Verify reconnect request headers
    const resumeReq = reqs.find((r) => !r.headers.get("x-llm-store-resume-control"));
    expect(resumeReq.headers.get("x-llm-store-request-id")).toBe("req_abc_123");
    expect(resumeReq.headers.get("last-event-id")).toBe("2");
    expect(resumeReq.headers.get("x-llm-store-idempotency-key")).toBe("mc_01");

    // Verify finish ACK was sent with clean finish headers (no resumable/stream-error/last-event-id)
    const ackReq = reqs.find((r) => r.headers.get("x-llm-store-resume-control") === "finish");
    expect(ackReq).toBeDefined();
    expect(ackReq.headers.get("x-llm-store-request-id")).toBe("req_abc_123");
    expect(ackReq.headers.get("x-llm-store-idempotency-key")).toBe("mc_01");
    expect(ackReq.headers.get("x-llm-store-resumable")).toBeNull();
    expect(ackReq.headers.get("x-llm-store-stream-error-events")).toBeNull();
    expect(ackReq.headers.get("last-event-id")).toBeNull();
  });

  test("sends finish ACK on completed keyed stream even without X-LLM-Store-Resumable: true", async () => {
    const acks = [];
    const initialBody = makeStream([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const initialResponse = new Response(initialBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-llm-store-request-id": "req_keyed_only",
      },
    });

    const stream = createResumableSseStream({
      initialResponse,
      targetUrl: "https://copilot.tongyuan.cc/api/v1/chat/completions",
      headers: new Headers({
        "x-llm-store-idempotency-key": "mc_keyed_1",
        "x-llm-store-resumable": "true",
        "x-llm-store-stream-error-events": "true",
      }),
      body: '{"stream":true}',
      fetchFn: async (_url, init) => {
        acks.push(new Headers(init.headers));
        return new Response(null, { status: 204 });
      },
    });

    await new Response(stream).text();
    await new Promise((r) => setTimeout(r, 10));

    expect(acks.length).toBe(1);
    expect(acks[0].get("x-llm-store-resume-control")).toBe("finish");
    expect(acks[0].get("x-llm-store-request-id")).toBe("req_keyed_only");
    expect(acks[0].get("x-llm-store-idempotency-key")).toBe("mc_keyed_1");
    expect(acks[0].get("x-llm-store-resumable")).toBeNull();
  });

  test("normalizes llmstore.error mid-stream without reconnecting or sending finish ACK", async () => {
    let fetchCalls = 0;

    const body = makeStream([
      `id: 1\ndata: ${JSON.stringify({
        model: "deepseek-v4-flash-0731",
        choices: [{ index: 0, delta: { content: "part1" } }],
      })}\n\n`,
      `id: 2\nevent: llmstore.error\ndata: ${JSON.stringify({
        type: "llmstore.error",
        error: { code: "provider_overloaded", type: "server_error", message: "upstream busy" },
      })}\n\n`,
    ]);

    const initialResponse = new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-llm-store-resumable": "true",
        "x-llm-store-request-id": "req_err_1",
      },
    });

    const stream = createResumableSseStream({
      initialResponse,
      targetUrl: "https://copilot.tongyuan.cc/api/v1/chat/completions",
      headers: new Headers(),
      body: "{}",
      fetchFn: async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      },
      sleepFn: async () => {},
      frameOptions: { clientModel: "deepseek-v4-flash" },
    });

    const outText = await new Response(stream).text();
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchCalls).toBe(0);
    const blocks = outText.trim().split("\n\n");
    expect(blocks.length).toBe(2);
    expect(blocks[1]).toBe(
      'data: {"error":{"message":"upstream busy","type":"server_error","code":"provider_overloaded"}}',
    );
  });

  test("refreshes token on 401 during stream reconnect", async () => {
    let resumeAttempt = 0;
    const seenAuths = [];

    const initialBody = makeStream([
      `id: 10\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "A" } }] })}\n\n`,
    ]); // premature EOF without [DONE]

    const initialResponse = new Response(initialBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-llm-store-resumable": "true",
        "x-llm-store-request-id": "req_401",
      },
    });

    const fetchFn = async (_url, init = {}) => {
      const hdrs = new Headers(init.headers);
      if (hdrs.get("x-llm-store-resume-control") === "finish") {
        return new Response(null, { status: 204 });
      }
      resumeAttempt++;
      seenAuths.push(hdrs.get("authorization"));
      if (resumeAttempt === 1) {
        return new Response('{"error":{"message":"expired"}}', { status: 401 });
      }
      return new Response(
        makeStream([
          `id: 11\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "B" } }] })}\n\n`,
          `id: 12\ndata: [DONE]\n\n`,
        ]),
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-llm-store-resumable": "true", "x-llm-store-request-id": "req_401" },
        },
      );
    };

    const stream = createResumableSseStream({
      initialResponse,
      targetUrl: "https://copilot.tongyuan.cc/api/v1/chat/completions",
      headers: new Headers({ authorization: "Bearer old_tok" }),
      body: "{}",
      fetchFn,
      sleepFn: async () => {},
      refreshAuthFn: async () => "new_tok",
    });

    const outText = await new Response(stream).text();
    expect(seenAuths).toEqual(["Bearer old_tok", "Bearer new_tok"]);
    expect(outText).toContain('"content":"A"');
    expect(outText).toContain('"content":"B"');
    expect(outText).toContain("data: [DONE]");
  });

  test("emits OpenAI error frame when resume returns non-retryable error (e.g. 410 resume_unavailable)", async () => {
    const initialBody = makeStream([
      `id: 1\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`,
    ]);

    const initialResponse = new Response(initialBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-llm-store-resumable": "true",
        "x-llm-store-request-id": "req_gone",
      },
    });

    const stream = createResumableSseStream({
      initialResponse,
      targetUrl: "https://copilot.tongyuan.cc/api/v1/chat/completions",
      headers: new Headers(),
      body: "{}",
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { code: "resume_unavailable", message: "buffer expired" } }), { status: 410 }),
      sleepFn: async () => {},
    });

    const outText = await new Response(stream).text();
    const blocks = outText.trim().split("\n\n");
    expect(blocks.length).toBe(2);
    expect(blocks[1]).toBe(
      'data: {"error":{"message":"buffer expired","type":"server_error","code":"resume_unavailable"}}',
    );
  });
});
