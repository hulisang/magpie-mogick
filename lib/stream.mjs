import {
  FINISH_ACK_TIMEOUT_MS,
  STREAM_RESUME_BASE_DELAY_MS,
  STREAM_RESUME_MAX_RECONNECTS,
} from "./constants.mjs";
import { abortableSleep } from "./oauth.mjs";
import {
  ToolCallAccumulator,
  eventIDAtOrBefore,
  formatOpenAiSseError,
  parseLlmStoreStreamError,
  parseSseBlock,
  rewriteSseFrame,
} from "./transform.mjs";

export function extractStoreRequestId(headers) {
  if (!headers) return "";
  return (
    headers.get("x-llm-store-request-id") ||
    headers.get("x-request-id") ||
    headers.get("request-id") ||
    ""
  ).trim();
}

export function isResumableAccepted(headers) {
  if (!headers) return false;
  const val = (headers.get("x-llm-store-resumable") || "").trim().toLowerCase();
  return val === "true" && extractStoreRequestId(headers) !== "";
}

async function parseErrorResponse(res) {
  const status = res.status;
  let text = "";
  try {
    text = await res.text();
  } catch {
    text = "";
  }
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      if (errObj && typeof errObj === "object") {
        return {
          code: String(errObj.code || `http_${status}`),
          type: String(errObj.type || "server_error"),
          message: String(errObj.message || text.slice(0, 300)),
        };
      }
    } catch {
      // fall through to plain text
    }
  }
  return {
    code: status === 404 || status === 410 ? "resume_unavailable" : `http_${status}`,
    type: "server_error",
    message: text ? text.slice(0, 300) : `Stream resume failed with HTTP ${status}`,
  };
}

export async function acknowledgeKeyedFinish({
  targetUrl,
  method = "POST",
  headers,
  body,
  requestId,
  fetchFn = fetch,
  timeoutMs = FINISH_ACK_TIMEOUT_MS,
} = {}) {
  const idempotencyKey = headers ? new Headers(headers).get("x-llm-store-idempotency-key") : "";
  if (!requestId || !idempotencyKey || !targetUrl) return;
  const ackHeaders = new Headers(headers);
  ackHeaders.set("x-llm-store-request-id", requestId);
  ackHeaders.set("x-llm-store-resume-control", "finish");
  ackHeaders.set("accept", "application/json");
  ackHeaders.delete("last-event-id");
  ackHeaders.delete("x-llm-store-resumable");
  ackHeaders.delete("x-llm-store-stream-error-events");

  const ackSignal = timeoutMs > 0 && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  try {
    const res = await fetchFn(targetUrl, {
      method,
      headers: ackHeaders,
      body,
      signal: ackSignal,
    });
    // Drain/cancel body to release socket cleanly
    await res?.body?.cancel?.().catch(() => {});
  } catch {
    // Best-effort finish acknowledgment: never disrupt completed stream
  }
}

export function createResumableSseStream({
  initialResponse,
  targetUrl,
  method = "POST",
  headers,
  body,
  fetchFn = fetch,
  signal,
  sleepFn = abortableSleep,
  refreshAuthFn,
  logFn,
  maxReconnects = STREAM_RESUME_MAX_RECONNECTS,
  baseDelayMs = STREAM_RESUME_BASE_DELAY_MS,
  frameOptions = {},
}) {
  const encoder = new TextEncoder();
  const accumulator = new ToolCallAccumulator();
  const mergedFrameOptions = { ...frameOptions, accumulator };

  let requestId = extractStoreRequestId(initialResponse.headers);
  const resumable = isResumableAccepted(initialResponse.headers);
  const currentHeaders = new Headers(headers);

  let lastEventId = "";
  let consumedTerminal = false;
  let sawStreamError = false;
  let activeReader = null;
  let cancelled = false;

  const emitBlock = (controller, blockText, deduplicate) => {
    const parsed = parseSseBlock(blockText);

    if (parsed.eventId) {
      if (deduplicate && lastEventId && eventIDAtOrBefore(parsed.eventId, lastEventId)) {
        return;
      }
      lastEventId = parsed.eventId;
    }

    if (parsed.dataLines.length === 0) {
      controller.enqueue(encoder.encode(`${blockText}\n\n`));
      return;
    }

    const rawPayload = parsed.rawPayload;
    if (rawPayload.trim() === "[DONE]") {
      consumedTerminal = true;
      const outLines = [...parsed.passthrough, "data: [DONE]"];
      controller.enqueue(encoder.encode(`${outLines.join("\n")}\n\n`));
      return;
    }

    const streamErr = parseLlmStoreStreamError(parsed.eventType, rawPayload);
    if (streamErr) {
      sawStreamError = true;
      consumedTerminal = true;
      controller.enqueue(encoder.encode(formatOpenAiSseError(streamErr)));
      return;
    }

    const rewritten = rewriteSseFrame(rawPayload, mergedFrameOptions);
    const outLines = [...parsed.passthrough];
    for (const dl of rewritten.split("\n")) {
      outLines.push(`data: ${dl}`);
    }
    controller.enqueue(encoder.encode(`${outLines.join("\n")}\n\n`));
  };

  const pumpResponseBody = async (responseBody, controller, deduplicate) => {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const reader = responseBody.getReader();
    activeReader = reader;
    let buffer = "";

    try {
      while (!cancelled) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

        let sepIndex;
        while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          if (!block) continue;
          emitBlock(controller, block, deduplicate);
          if (sawStreamError) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
      }

      if (!cancelled) {
        buffer += decoder.decode();
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        if (buffer.trim()) {
          emitBlock(controller, buffer.replace(/\n+$/, ""), deduplicate);
        }
      }
    } finally {
      if (activeReader === reader) activeReader = null;
      reader.releaseLock();
    }
  };

  return new ReadableStream({
    async start(controller) {
      let currentRes = initialResponse;
      let reconnectAttempt = 0;

      try {
        while (!cancelled) {
          let readErr = null;
          if (currentRes.body) {
            try {
              await pumpResponseBody(currentRes.body, controller, reconnectAttempt > 0);
            } catch (err) {
              readErr = err;
            }
          }

          if (cancelled || signal?.aborted) {
            controller.close();
            return;
          }

          if (consumedTerminal || sawStreamError) {
            if (requestId && !sawStreamError && currentHeaders.get("x-llm-store-idempotency-key")) {
              // Best-effort finish acknowledgment matching Mogick's shouldAcknowledgeFinish + acknowledgeKeyedFinish
              void acknowledgeKeyedFinish({
                targetUrl,
                method,
                headers: currentHeaders,
                body,
                requestId,
                fetchFn,
              });
            }
            controller.close();
            return;
          }

          // Not resumable or exhausted reconnect budget
          if (!resumable || !requestId || reconnectAttempt >= maxReconnects) {
            if (readErr) {
              controller.error(readErr);
            } else {
              controller.close();
            }
            return;
          }

          reconnectAttempt++;
          const delayMs = baseDelayMs > 0 ? baseDelayMs * 2 ** (reconnectAttempt - 1) : 0;
          await logFn?.(
            "warn",
            `Mogick 流式连接中断，正在尝试第 ${reconnectAttempt}/${maxReconnects} 次断点续传 (requestId=${requestId}, lastEventId=${lastEventId || "none"})`,
          );

          if (delayMs > 0) {
            try {
              await sleepFn(delayMs, signal);
            } catch {
              controller.close();
              return;
            }
          }
          if (cancelled || signal?.aborted) {
            controller.close();
            return;
          }

          const resumeHeaders = new Headers(currentHeaders);
          resumeHeaders.set("x-llm-store-request-id", requestId);
          resumeHeaders.set("x-llm-store-resumable", "true");
          resumeHeaders.set("x-llm-store-stream-error-events", "true");
          if (lastEventId) {
            resumeHeaders.set("last-event-id", lastEventId);
          } else {
            resumeHeaders.delete("last-event-id");
          }

          let nextRes;
          try {
            nextRes = await fetchFn(targetUrl, {
              method,
              headers: resumeHeaders,
              body,
              signal,
            });
            if (nextRes.status === 401 && typeof refreshAuthFn === "function") {
              const newAccess = await refreshAuthFn();
              if (newAccess) {
                currentHeaders.set("authorization", `Bearer ${newAccess}`);
                resumeHeaders.set("authorization", `Bearer ${newAccess}`);
                nextRes = await fetchFn(targetUrl, {
                  method,
                  headers: resumeHeaders,
                  body,
                  signal,
                });
              }
            }
          } catch (err) {
            if (reconnectAttempt >= maxReconnects) {
              controller.error(err);
              return;
            }
            currentRes = { body: null };
            continue;
          }

          if (!nextRes.ok) {
            const errInfo = await parseErrorResponse(nextRes);
            // Retryable 5xx/429 during resume if budget remains, otherwise emit OpenAI error frame
            if ((nextRes.status === 429 || nextRes.status >= 500) && reconnectAttempt < maxReconnects) {
              currentRes = { body: null };
              continue;
            }
            controller.enqueue(encoder.encode(formatOpenAiSseError(errInfo)));
            controller.close();
            return;
          }

          const nextReqId = extractStoreRequestId(nextRes.headers);
          if (nextReqId) requestId = nextReqId;
          currentRes = nextRes;
        }
      } catch (err) {
        if (!cancelled) {
          controller.error(err);
        }
      }
    },

    async cancel(reason) {
      cancelled = true;
      if (activeReader) {
        await activeReader.cancel(reason).catch(() => {});
      }
    },
  });
}
