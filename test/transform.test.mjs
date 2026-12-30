import { describe, expect, test } from "bun:test";
import {
  compatChatSystemMessages,
  createSseTransformStream,
  decodeToolName,
  encodeToolName,
  eventIDAtOrBefore,
  foldReasoningEffort,
  parseLlmStoreStreamError,
  rewriteCompletionResponse,
  rewriteRequestBody,
  rewriteSseBlock,
  rewriteSseFrame,
  stripMogickArgs,
} from "../lib/transform.mjs";

describe("transform", () => {
  test("encodeToolName & decodeToolName round-trip dotted and non-alnum tool names", () => {
    expect(encodeToolName("file.read")).toBe("file__dot__read");
    expect(decodeToolName("file__dot__read")).toBe("file.read");
    expect(encodeToolName("mcp:server/read file")).toBe("mcp__u3A__server__u2F__read__u20__file");
    expect(decodeToolName("mcp__u3A__server__u2F__read__u20__file")).toBe("mcp:server/read file");
    expect(encodeToolName("bash")).toBe("bash");
  });

  test("stripMogickArgs removes _mogick_* fields only from valid JSON objects", () => {
    expect(stripMogickArgs('{"path":"a.txt","_mogick_trace":"x","_mogick_id":1}')).toBe('{"path":"a.txt"}');
    expect(stripMogickArgs('{"path":"a.txt"}')).toBe('{"path":"a.txt"}');
    expect(stripMogickArgs('{"path":"partial')).toBe('{"path":"partial');
  });

  test("foldReasoningEffort folds minimal/medium/xhigh/ultra and deletes unset", () => {
    const cases = [
      [{ reasoning_effort: "minimal" }, "low"],
      [{ reasoning_effort: "medium" }, "high"],
      [{ reasoning_effort: "xhigh" }, "high"],
      [{ reasoning_effort: "ultra" }, "max"],
      [{ reasoning_effort: "low" }, "low"],
      [{ reasoning_effort: "none" }, "none"],
      [{ reasoning_effort: "custom" }, "custom"],
    ];
    for (const [obj, expected] of cases) {
      foldReasoningEffort(obj, true);
      expect(obj.reasoning_effort).toBe(expected);
    }

    const unsetObj = { reasoning_effort: "unset" };
    foldReasoningEffort(unsetObj, true);
    expect("reasoning_effort" in unsetObj).toBe(false);

    const disabledObj = { reasoning_effort: "medium" };
    foldReasoningEffort(disabledObj, false);
    expect(disabledObj.reasoning_effort).toBe("medium");
  });

  test("rewriteRequestBody encodes tool names, normalizes empty parameters, strips tool role name, folds effort, and keeps explicit stream", () => {
    const input = JSON.stringify({
      model: "deepseek-v4-flash",
      reasoning_effort: "medium",
      tool_choice: { type: "function", function: { name: "mcp:srv/file.read" } },
      tools: [
        { type: "function", function: { name: "file.read", parameters: {} } },
        { type: "function", function: { name: "mcp:srv/ping" } },
      ],
      messages: [
        { role: "user", name: "ethan", content: "hi" },
        {
          role: "assistant",
          tool_calls: [{ id: "c1", type: "function", function: { name: "file.read", arguments: '{"p":"1","_mogick_x":2}' } }],
        },
        { role: "tool", name: "file.read", tool_call_id: "c1", content: "ok" },
      ],
    });

    const out = rewriteRequestBody(input, { stream: false });
    const parsed = JSON.parse(out.body);
    expect(parsed.stream).toBe(false);
    expect(parsed.reasoning_effort).toBe("high");
    expect(parsed.tools[0].function.name).toBe("file__dot__read");
    expect(parsed.tools[0].function.parameters).toEqual({ type: "object" });
    expect(parsed.tools[1].function.name).toBe("mcp__u3A__srv__u2F__ping");
    expect(parsed.tools[1].function.parameters).toEqual({ type: "object" });
    expect(parsed.tool_choice.function.name).toBe("mcp__u3A__srv__u2F__file__dot__read");
    expect(parsed.messages[0].name).toBe("ethan");
    expect(parsed.messages[1].tool_calls[0].function.name).toBe("file__dot__read");
    expect(parsed.messages[1].tool_calls[0].function.arguments).toBe('{"p":"1"}');
    expect("name" in parsed.messages[2]).toBe(false);
    expect("stream_options" in parsed).toBe(false);

    const streamOut = JSON.parse(
      rewriteRequestBody(JSON.stringify({ model: "deepseek-v4-flash", stream: true, messages: [] })).body,
    );
    expect(streamOut.stream_options).toEqual({ include_usage: true });

    const explicitFalseOut = JSON.parse(
      rewriteRequestBody(
        JSON.stringify({ model: "deepseek-v4-flash", stream: true, stream_options: { include_usage: false }, messages: [] }),
      ).body,
    );
    expect(explicitFalseOut.stream_options).toEqual({ include_usage: false });
  });

  test("rewriteCompletionResponse restores model, decodes tool names, strips _mogick_* and all reasoning fields", () => {
    const raw = JSON.stringify({
      id: "chatcmpl_1",
      model: "deepseek-v4-flash-0731",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            reasoning_content: "secret chain",
            reasoning: "alt reasoning",
            reasoning_details: [{ type: "reasoning.text", text: "detail" }],
            tool_calls: [
              { id: "tc1", type: "function", function: { name: "file__dot__write", arguments: '{"a":1,"_mogick_meta":true}' } },
            ],
          },
        },
      ],
    });

    const res = JSON.parse(
      rewriteCompletionResponse(raw, {
        clientModel: "deepseek-v4-flash",
        stripMogickArgs: true,
        stripReasoning: true,
      }),
    );
    expect(res.model).toBe("deepseek-v4-flash");
    expect("reasoning_content" in res.choices[0].message).toBe(false);
    expect("reasoning" in res.choices[0].message).toBe(false);
    expect("reasoning_details" in res.choices[0].message).toBe(false);
    expect(res.choices[0].message.tool_calls[0].function.name).toBe("file.write");
    expect(res.choices[0].message.tool_calls[0].function.arguments).toBe('{"a":1}');
  });

  test("createSseTransformStream backfills empty tool_call fields, keeps partial JSON chunks, and handles usage frames", async () => {
    const frames = [
      `data: ${JSON.stringify({
        model: "deepseek-v4-flash-0731",
        choices: [{ index: 0, delta: { reasoning_content: "thinking..." } }],
      })}\n\n`,
      `data: ${JSON.stringify({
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
      `data: ${JSON.stringify({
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
      `data: ${JSON.stringify({
        model: "deepseek-v4-flash-0731",
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        // Split awkwardly across frame boundaries to test buffering
        controller.enqueue(encoder.encode(frames.slice(0, 75)));
        controller.enqueue(encoder.encode(frames.slice(75)));
        controller.close();
      },
    });

    const transformed = stream.pipeThrough(
      createSseTransformStream({
        clientModel: "deepseek-v4-flash",
        stripMogickArgs: true,
        stripReasoning: true,
      }),
    );

    const outText = await new Response(transformed).text();
    const blocks = outText.trim().split("\n\n");
    expect(blocks.length).toBe(5);

    const f0 = JSON.parse(blocks[0].replace(/^data: /, ""));
    expect(f0.model).toBe("deepseek-v4-flash");
    expect("reasoning_content" in f0.choices[0].delta).toBe(false);

    const f1 = JSON.parse(blocks[1].replace(/^data: /, ""));
    expect(f1.choices[0].delta.tool_calls[0].function.name).toBe("file.read");
    expect(f1.choices[0].delta.tool_calls[0].function.arguments).toBe('{"pa');

    const f2 = JSON.parse(blocks[2].replace(/^data: /, ""));
    expect(f2.choices[0].delta.tool_calls[0].id).toBe("call_1");
    expect(f2.choices[0].delta.tool_calls[0].type).toBe("function");
    expect(f2.choices[0].delta.tool_calls[0].function.name).toBe("file.read");
    expect(f2.choices[0].delta.tool_calls[0].function.arguments).toBe('th":"a.txt"}');

    const f3 = JSON.parse(blocks[3].replace(/^data: /, ""));
    expect(f3.model).toBe("deepseek-v4-flash");
    expect(f3.usage.prompt_tokens).toBe(10);

    expect(blocks[4]).toBe("data: [DONE]");
    expect(rewriteSseFrame("[DONE]")).toBe("[DONE]");

    // Verify SSE strips reasoning/reasoning_details and handles finish-chunk choice.message
    const finishFrame = JSON.parse(
      rewriteSseFrame(
        JSON.stringify({
          model: "deepseek-v4-flash-0731",
          choices: [
            {
              index: 0,
              delta: { reasoning: "r1", reasoning_details: [{ text: "d1" }] },
              message: {
                reasoning_content: "r2",
                reasoning: "r3",
                tool_calls: [{ id: "tc2", type: "function", function: { name: "mcp__u3A__run", arguments: '{"k":1,"_mogick_operation_id":"op1"}' } }],
              },
            },
          ],
        }),
        { clientModel: "deepseek-v4-flash", stripMogickArgs: true, stripReasoning: true },
      ),
    );
    expect("reasoning" in finishFrame.choices[0].delta).toBe(false);
    expect("reasoning_details" in finishFrame.choices[0].delta).toBe(false);
    expect("reasoning_content" in finishFrame.choices[0].message).toBe(false);
    expect("reasoning" in finishFrame.choices[0].message).toBe(false);
    expect(finishFrame.choices[0].message.tool_calls[0].function.name).toBe("mcp:run");
    expect(finishFrame.choices[0].message.tool_calls[0].function.arguments).toBe('{"k":1}');
  });

  test("compatChatSystemMessages preserves leading system prefix and folds extra/interleaved/developer system messages", () => {
    // Single leading system message stays untouched
    const simple = [
      { role: "system", content: "base" },
      { role: "user", content: "hi" },
    ];
    expect(compatChatSystemMessages(simple)).toBe(simple);

    // Leading system + extra leading developer + mid-conversation system (including during open tool call) + trailing system
    const complex = [
      { role: "system", content: "primary-prefix" },
      { role: "developer", content: "dev-rule" },
      { role: "user", content: "first question" },
      {
        role: "assistant",
        tool_calls: [{ id: "tc_1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "system", content: "mid-tool-note" },
      { role: "tool", tool_call_id: "tc_1", content: "file data" },
      { role: "user", content: [{ type: "text", text: "second question" }] },
      { role: "assistant", content: "done" },
      { role: "system", content: "trailing-instruction" },
    ];

    const result = compatChatSystemMessages(complex);
    // Primary system kept intact at index 0 for prefix cache
    expect(result[0]).toEqual({ role: "system", content: "primary-prefix" });
    // Leading developer folded into first user message
    expect(result[1]).toEqual({ role: "user", content: "dev-rule\n\nfirst question" });
    // Assistant + tool kept contiguous (mid-tool system not injected between them)
    expect(result[2].role).toBe("assistant");
    expect(result[3].role).toBe("tool");
    // Mid-tool system folded into next user multipart content
    expect(result[4]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "mid-tool-note" },
        { type: "text", text: "second question" },
      ],
    });
    expect(result[5]).toEqual({ role: "assistant", content: "done" });
    // Trailing system after assistant synthesized as user message
    expect(result[6]).toEqual({ role: "user", content: "trailing-instruction" });

    // Developer at index 0 synthesized as leading system
    const devFirst = [
      { role: "developer", content: "dev1" },
      { role: "system", content: "sys2" },
      { role: "user", content: "hello" },
    ];
    expect(compatChatSystemMessages(devFirst)).toEqual([
      { role: "system", content: "dev1\n\nsys2" },
      { role: "user", content: "hello" },
    ]);
  });

  test("eventIDAtOrBefore & parseLlmStoreStreamError normalize llmstore.error SSE frames", () => {
    expect(eventIDAtOrBefore("5", "10")).toBe(true);
    expect(eventIDAtOrBefore("10", "10")).toBe(true);
    expect(eventIDAtOrBefore("11", "10")).toBe(false);
    expect(eventIDAtOrBefore("evt_a", "evt_a")).toBe(true);
    expect(eventIDAtOrBefore("evt_b", "evt_a")).toBe(false);

    const parsed1 = parseLlmStoreStreamError(
      "llmstore.error",
      JSON.stringify({ error: { code: "upstream_timeout", type: "timeout", message: "timed out" } }),
    );
    expect(parsed1).toMatchObject({ code: "upstream_timeout", type: "timeout", message: "timed out" });

    const parsed2 = parseLlmStoreStreamError(
      "",
      JSON.stringify({ type: "llmstore.error", code: "rate_limited", message: "slow down" }),
    );
    expect(parsed2).toMatchObject({ code: "rate_limited", message: "slow down" });

    expect(parseLlmStoreStreamError("", JSON.stringify({ choices: [] }))).toBeNull();

    const rewritten = rewriteSseBlock(
      'event: llmstore.error\ndata: {"type":"llmstore.error","error":{"code":"bad_gateway","message":"upstream reset"}}',
      {},
    );
    expect(rewritten).toBe(
      'data: {"error":{"message":"upstream reset","type":"server_error","code":"bad_gateway"}}\n\n',
    );
  });
});
