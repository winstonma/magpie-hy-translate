import { test, expect, describe, mock } from "bun:test";
import { _internal, TxhyTranslateAuthPlugin } from "./index.mjs";

const {
  parseModelRef,
  normalizeOutLang,
  createAuthClient,
  authHeaders,
  parseSseChunk,
  codePointLength,
  packBatches,
  translateSegment,
  translateBatch,
  splitSegments,
  translateAll,
  decodeChatRequest,
  detectTargetLang,
  stripInstructions,
  looksLikeInstruction,
  chatStreamResponse,
  chatJsonResponse,
  errorResponse,
  maskToken,
  SCENES,
  SUPPORTED_LANGS,
} = _internal;

// ---------------------------------------------------------------------------
// Model ref / scenes
// ---------------------------------------------------------------------------

describe("parseModelRef", () => {
  test("defaults to the auto scene", () => {
    expect(parseModelRef("txhy-translate/hy")).toEqual({ scene: SCENES.auto, style: undefined });
    expect(parseModelRef("hy")).toEqual({ scene: SCENES.auto, style: undefined });
    expect(parseModelRef(undefined)).toEqual({ scene: SCENES.auto, style: undefined });
  });

  test("parses scene variants", () => {
    expect(parseModelRef("txhy-translate/hy:selection").scene).toBe(SCENES.selection);
    expect(parseModelRef("hy:word").scene).toBe(SCENES.word);
    expect(parseModelRef("hy:sidebar").scene).toBe(SCENES.sidebar);
    expect(parseModelRef("hy:unknown").scene).toBe(SCENES.auto);
  });

  test("parses style suffixes", () => {
    expect(parseModelRef("hy:selection@academic").style).toBe("academic");
    expect(parseModelRef("hy@legal").style).toBe("legal");
    expect(parseModelRef("hy@bogus").style).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Language mapping
// ---------------------------------------------------------------------------

describe("normalizeOutLang", () => {
  test("passes through upstream codes", () => {
    expect(normalizeOutLang("zh")).toBe("zh");
    expect(normalizeOutLang("zh-TR")).toBe("zh-TR");
    expect(normalizeOutLang("en")).toBe("en");
    expect(normalizeOutLang("auto")).toBe("auto");
    expect(normalizeOutLang("AUTO")).toBe("auto");
  });

  test("maps aliases", () => {
    expect(normalizeOutLang("zh-CN")).toBe("zh");
    expect(normalizeOutLang("zh-Hans")).toBe("zh");
    expect(normalizeOutLang("zh-TW")).toBe("zh-TR");
    expect(normalizeOutLang("zh-Hant")).toBe("zh-TR");
    expect(normalizeOutLang("pt-BR")).toBe("pt");
  });

  test("reduces BCP-47 tags to the base code", () => {
    expect(normalizeOutLang("en-US")).toBe("en");
    expect(normalizeOutLang("ja-JP")).toBe("ja");
  });

  test("keeps unknown codes for upstream to judge", () => {
    expect(normalizeOutLang("xx")).toBe("xx");
    expect(normalizeOutLang("")).toBe("auto");
  });

  test("the supported set matches the extension's language list", () => {
    expect(SUPPORTED_LANGS.size).toBe(38);
    expect(SUPPORTED_LANGS.has("zh-TR")).toBe(true);
    expect(SUPPORTED_LANGS.has("yue")).toBe(true);
    expect(SUPPORTED_LANGS.has("fil")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Auth client
// ---------------------------------------------------------------------------

describe("createAuthClient", () => {
  const okLogin = (extra = {}) => async (url, init) => {
    expect(url).toContain("/api/login/anon");
    expect(JSON.parse(init.body).deviceId).toBeTruthy();
    return new Response(JSON.stringify({ userId: "u1", token: "t1", maxAge: 3600, ...extra }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  test("logs in and caches a valid token", async () => {
    const fetchImpl = mock(okLogin());
    const client = createAuthClient({ fetchImpl });
    const a1 = await client.authorize();
    const a2 = await client.authorize();
    expect(a1.token).toBe("t1");
    expect(a2.token).toBe("t1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a1.expiresAt).toBeGreaterThan(Date.now());
  });

  test("refreshes once concurrently when near expiry", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({ userId: "u1", token: `t${calls}`, maxAge: 1 }), {
        status: 200,
      });
    };
    const client = createAuthClient({ fetchImpl });
    const [a, b] = await Promise.all([client.authorize(), client.authorize()]);
    expect(a.token).toBe("t1");
    expect(b.token).toBe("t1");
    expect(calls).toBe(1);
  });

  test("reauthorize forces a new login under the same device id", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({ userId: "u1", token: `t${calls}`, maxAge: 3600 }), {
        status: 200,
      });
    };
    const client = createAuthClient({ fetchImpl });
    await client.authorize();
    const fresh = await client.reauthorize();
    expect(fresh.token).toBe("t2");
    expect(client.deviceId).toBeTruthy();
  });

  test("treats maxAge=0 as a non-expiring token", async () => {
    const client = createAuthClient({ fetchImpl: okLogin({ maxAge: 0 }) });
    const a = await client.authorize();
    expect(a.expiresAt).toBeUndefined();
  });

  test("rejects a malformed login response", async () => {
    const client = createAuthClient({
      fetchImpl: async () => new Response(JSON.stringify({ foo: 1 }), { status: 200 }),
    });
    await expect(client.authorize()).rejects.toThrow("意外的格式");
  });
});

describe("authHeaders", () => {
  test("carries the extension's identity headers", () => {
    const h = authHeaders({ userId: "u1", token: "t1" });
    expect(h["x-source"]).toBe("pc_plugin");
    expect(h["x-id"]).toBe("u1");
    expect(h["x-token"]).toBe("t1");
  });
});

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

function sseState() {
  return { buffer: "", text: "", detectedLanguage: undefined, error: null, blocked: false, done: false };
}

describe("parseSseChunk", () => {
  test("accumulates delta content across frames", () => {
    const state = sseState();
    parseSseChunk(
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
      state,
    );
    expect(state.text).toBe("你好，世界");
    expect(state.done).toBe(false);
  });

  test("extracts detected_language", () => {
    const state = sseState();
    parseSseChunk(
      'data: {"detected_language":{"code":"en","prob":0.9},"choices":[{"delta":{"content":"hi"}}]}\n\n',
      state,
    );
    expect(state.detectedLanguage).toBe("en");
  });

  test("finishes on [DONE] and finish_reason=stop", () => {
    const s1 = sseState();
    parseSseChunk("data: [DONE]\n\n", s1);
    expect(s1.done).toBe(true);

    const s2 = sseState();
    parseSseChunk('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', s2);
    expect(s2.done).toBe(true);
  });

  test("records upstream errors and content filtering", () => {
    const s1 = sseState();
    parseSseChunk('data: {"error":{"message":"boom"}}\n\n', s1);
    expect(s1.error).toBe("boom");

    const s2 = sseState();
    parseSseChunk('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n', s2);
    expect(s2.blocked).toBe(true);
  });

  test("keeps a partial frame in the buffer", () => {
    const state = sseState();
    parseSseChunk('data: {"choices":[{"delta":{"con', state);
    expect(state.text).toBe("");
    parseSseChunk('tent":"好"}}]}\n\n', state);
    expect(state.text).toBe("好");
  });
});

// ---------------------------------------------------------------------------
// Translate client
// ---------------------------------------------------------------------------

/** Build a fetch impl that answers anon login + streaming translate. */
function makeFetch({ status = 200, frames, login = { userId: "u1", token: "t1", maxAge: 3600 } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, headers: init?.headers });
    if (url.includes("/api/login/anon")) {
      return new Response(JSON.stringify(login), { status: 200 });
    }
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: "nope" } }), { status });
    }
    const body = frames
      .map((f) => `data: ${JSON.stringify(f)}\n\n`)
      .join("") + "data: [DONE]\n\n";
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

describe("translateSegment", () => {
  const clientFor = (fetchImpl) => createAuthClient({ fetchImpl });

  test("sends the documented request shape and returns the text", async () => {
    const fetchImpl = makeFetch({
      frames: [
        { choices: [{ delta: { content: "你好" } }] },
        { choices: [{ delta: { content: "，世界" } }, ] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ],
    });
    const res = await translateSegment({
      text: "hello world",
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.text).toBe("你好，世界");
    const call = fetchImpl.calls.find((c) => c.url.includes("/api/v1/translate"));
    expect(call.init.method).toBe("POST");
    const body = JSON.parse(call.init.body);
    expect(body).toEqual({
      source_text: "hello world",
      source_language: "auto",
      target_language: "zh",
      scene: SCENES.auto,
    });
    expect(call.headers["accept"]).toBe("text/event-stream");
    expect(call.headers["cache-control"]).toBe("no-cache");
    expect(call.headers["x-source"]).toBe("pc_plugin");
    expect(call.headers["x-id"]).toBe("u1");
    expect(call.headers["x-token"]).toBe("t1");
  });

  test("includes style and scene when given", async () => {
    const fetchImpl = makeFetch({ frames: [{ choices: [{ delta: { content: "x" } }] }] });
    await translateSegment({
      text: "hi",
      targetLang: "en",
      scene: SCENES.selection,
      style: "academic",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    const body = JSON.parse(fetchImpl.calls.at(-1).init.body);
    expect(body.scene).toBe(SCENES.selection);
    expect(body.style).toBe("academic_paper"); // upstream style code
  });

  test("re-logins once on 401 and retries", async () => {
    let translateCalls = 0;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t-new", maxAge: 3600 }), {
          status: 200,
        });
      }
      translateCalls++;
      if (translateCalls === 1) {
        // First translate call uses a client whose token must be minted first,
        // so a 401 on this call means the token was rejected upstream.
        return new Response("denied", { status: 401 });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const client = clientFor(fetchImpl);
    const res = await translateSegment({ text: "hi", targetLang: "zh", auth: client, fetchImpl });
    expect(res.text).toBe("ok");
    expect(translateCalls).toBe(2);
  });

  test("raises non-2xx errors with upstream message", async () => {
    const fetchImpl = makeFetch({ status: 429 });
    await expect(
      translateSegment({ text: "hi", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl }),
    ).rejects.toThrow("HTTP 429");
  });

  test("flags an empty successful answer as an expired sign-in", async () => {
    const fetchImpl = makeFetch({ frames: [] });
    await expect(
      translateSegment({ text: "hi", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl }),
    ).rejects.toMatchObject({ signIn: "expired" });
  });

  test("passes blank text through without a request", async () => {
    const fetchImpl = makeFetch({});
    const res = await translateSegment({ text: "  ", targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl });
    expect(res.text).toBe("");
    expect(fetchImpl.calls.some((c) => c.url.includes("/api/v1/translate"))).toBe(false);
  });

  test("understands a non-streaming JSON answer", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ translated_text: "你好", detected_language: "en" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateSegment({
      text: "hello",
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.text).toBe("你好");
    expect(res.detectedLanguage).toBe("en");
  });
});

describe("splitSegments", () => {
  test("keeps short text as one segment", () => {
    expect(splitSegments("hello")).toEqual(["hello"]);
  });

  test("splits long text on blank lines", () => {
    const para = "x".repeat(6000);
    const segs = splitSegments(`${para}\n\n${para}`);
    expect(segs).toHaveLength(2);
  });

  test("normalises CRLF and splits paragraphs", () => {
    expect(splitSegments("a\r\n\r\nb")).toEqual(["a", "b"]);
  });
});

describe("codePointLength", () => {
  test("counts Unicode code points including surrogate pairs", () => {
    expect(codePointLength("")).toBe(0);
    expect(codePointLength("abc")).toBe(3);
    expect(codePointLength("你好")).toBe(2);
    expect(codePointLength("😀🚀")).toBe(2); // 4 UTF-16 code units, 2 code points
  });
});

describe("packBatches", () => {
  const toItems = (arr) => arr.map((text, index) => ({ index, text }));

  test("groups short items into one batch", () => {
    const batches = packBatches(toItems(["a", "b", "c"]));
    expect(batches).toHaveLength(1);
    expect(batches[0].map((x) => x.text)).toEqual(["a", "b", "c"]);
  });

  test("splits batches at 30 items", () => {
    const items = toItems(Array.from({ length: 31 }, (_, i) => `item-${i}`));
    const batches = packBatches(items);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(30);
    expect(batches[1]).toHaveLength(1);
    expect(batches[1][0].index).toBe(30);
  });

  test("allows two 5000-code-point items in one batch and splits on total > 10000", () => {
    const a = "a".repeat(5000);
    const b = "b".repeat(5000);
    const c = "c";
    const batches = packBatches(toItems([a, b, c]));
    expect(batches).toHaveLength(2);
    expect(batches[0].map((x) => x.index)).toEqual([0, 1]);
    expect(batches[1].map((x) => x.index)).toEqual([2]);
  });

  test("isolates items exceeding 5000 code points as solo entries", () => {
    const big = "x".repeat(5001);
    const batches = packBatches(toItems(["a", big, "b", "c"]));
    expect(batches.map((b) => b.map((x) => x.index))).toEqual([[0], [1], [2, 3]]);
  });

  test("measures batch limits in code points, not UTF-16 code units", () => {
    const emoji = "😀".repeat(5000); // 10000 UTF-16 code units, 5000 code points
    const batches = packBatches(toItems([emoji, emoji]));
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });
});

describe("translateBatch", () => {
  const clientFor = (fetchImpl) => createAuthClient({ fetchImpl });

  test("sends documented batch request shape and reorders results by index", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, headers: init?.headers });
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1", maxAge: 3600 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-8f3c1a",
          results: [
            { index: 1, source_length: 39, translated_length: 14, translated_text: "请带上笔记本电脑和充电器。" },
            { index: 0, source_length: 27, translated_length: 10, translated_text: "会议九点开始。" },
            { index: 2, source_length: 23, translated_length: 8, translated_text: "将提供午餐。" },
          ],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await translateBatch({
      texts: [
        "The meeting starts at nine.",
        "Please bring your laptop and a charger.",
        "Lunch will be provided.",
      ],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });

    expect(res.texts).toEqual([
      "会议九点开始。",
      "请带上笔记本电脑和充电器。",
      "将提供午餐。",
    ]);
    expect(res.failed).toEqual([]);

    const call = calls.find((c) => c.url.includes("/api/v1/translate"));
    expect(call.init.method).toBe("POST");
    expect(call.headers["accept"]).toBe("application/json");
    expect(JSON.parse(call.init.body)).toEqual({
      source_language: "auto",
      target_language: "zh",
      style: "default",
      scene: SCENES.auto,
      stream: false,
      source_text_list: [
        "The meeting starts at nine.",
        "Please bring your laptop and a charger.",
        "Lunch will be provided.",
      ],
    });
  });

  test("maps style code when a non-default style is given", async () => {
    let sent;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      sent = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: "r-1",
          results: [{ index: 0, translated_text: "x" }],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await translateBatch({
      texts: ["hello"],
      targetLang: "zh",
      scene: SCENES.selection,
      style: "academic",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(sent.style).toBe("academic_paper");
    expect(sent.scene).toBe(SCENES.selection);
  });

  test("skips blank entries in the request and keeps their positions", async () => {
    let sent;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      sent = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: "r-2",
          results: [
            { index: 1, translated_text: "二" },
            { index: 0, translated_text: "一" },
          ],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await translateBatch({
      texts: ["", "one", "   ", "two"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(sent.source_text_list).toEqual(["one", "two"]);
    expect(res.texts).toEqual(["", "一", "", "二"]);
  });

  test("skips network call when all texts are blank", async () => {
    const fetchImpl = mock(async () => {
      throw new Error("should not be called");
    });
    const res = await translateBatch({
      texts: ["", "  "],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["", ""]);
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  test("re-logins once on 401 and retries", async () => {
    let translateCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t-new" }), { status: 200 });
      }
      translateCalls++;
      if (translateCalls === 1) return new Response("denied", { status: 401 });
      return new Response(
        JSON.stringify({
          id: "r-3",
          results: [{ index: 0, translated_text: "ok" }],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["hi"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["ok"]);
    expect(translateCalls).toBe(2);
  });

  test("flags an empty batch answer as expired sign-in", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ id: "r-empty", results: [], failed: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    await expect(
      translateBatch({ texts: ["hi"], targetLang: "zh", auth: clientFor(fetchImpl), fetchImpl }),
    ).rejects.toMatchObject({ signIn: "expired" });
  });

  test("unwraps web_selection_word envelopes in batch results", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-word",
          results: [
            { index: 0, translated_text: JSON.stringify({ is_word: true, translated_text: "苹果" }) },
          ],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["apple"],
      targetLang: "zh",
      scene: SCENES.word,
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["苹果"]);
  });

  test("reports partial failures as undefined slots", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-partial",
          results: [{ index: 0, translated_text: "一" }],
          failed: [{ index: 1, error: "timeout" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["one", "two"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["一", undefined]);
    expect(res.failed).toEqual([{ index: 1, error: "timeout" }]);
  });

  test("remaps failed indices to the caller's index space when blanks are skipped", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-failed-remap",
          results: [{ index: 0, translated_text: "一" }],
          failed: [{ index: 1, error: "timeout" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["", "one", "   ", "two"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["", "一", "", undefined]);
    expect(res.failed).toEqual([{ index: 3, error: "timeout" }]);
  });

  test("leaves empty, whitespace-only, or null translated_text as undefined", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-empty-items",
          results: [
            { index: 0, translated_text: "" },
            { index: 1, translated_text: "   " },
            { index: 2, translated_text: null },
            { index: 3, translated_text: "ok" },
          ],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["a", "b", "c", "d"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual([undefined, undefined, undefined, "ok"]);
  });

  test("ignores out-of-range, non-integer, and duplicate index values", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "r-bad-idx",
          results: [
            { index: -1, translated_text: "neg" },
            { index: 5, translated_text: "oob" },
            { index: 1.5, translated_text: "float" },
            { index: "0", translated_text: "str" },
            { index: 0, translated_text: "first" },
            { index: 0, translated_text: "second" },
            { index: 1, translated_text: "two" },
          ],
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await translateBatch({
      texts: ["a", "b"],
      targetLang: "zh",
      auth: clientFor(fetchImpl),
      fetchImpl,
    });
    expect(res.texts).toEqual(["first", "two"]);
    expect(Object.keys(res.texts)).toEqual(["0", "1"]);
  });
});

describe("translateAll", () => {
  test("translates multiple segments via a single batch request in order", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-all",
            results: body.source_text_list
              .map((s, index) => ({ index, translated_text: `译:${s}` }))
              .reverse(),
            failed: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"译:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const seen = [];
    const texts = await translateAll({
      segments: ["a", "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
      onSegment: (text, idx) => seen.push([idx, text]),
    });
    expect(texts).toEqual(["译:a", "译:b", "译:c"]);
    expect(translateRequests).toHaveLength(1);
    expect(translateRequests[0].source_text_list).toEqual(["a", "b", "c"]);
    expect(seen).toEqual([[0, "译:a"], [1, "译:b"], [2, "译:c"]]);
  });

  test("uses single-segment request when there is only one segment", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      return new Response(
        'data: {"choices":[{"delta":{"content":"译"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["only"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["译"]);
    expect(translateRequests).toHaveLength(1);
    expect(translateRequests[0].source_text).toBe("only");
  });

  test("retries failed batch items individually via translateSegment", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-partial",
            results: [
              { index: 0, translated_text: "译:a" },
              { index: 2, translated_text: "译:c" },
            ],
            failed: [{ index: 1 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["译:a", "单:b", "译:c"]);
    expect(translateRequests).toHaveLength(2);
    expect(translateRequests[0].source_text_list).toEqual(["a", "b", "c"]);
    expect(translateRequests[1].source_text).toBe("b");
  });

  test("isolates segments exceeding 5000 code points to single requests", async () => {
    const big = "x".repeat(5001);
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-batch",
            results: body.source_text_list.map((s, index) => ({ index, translated_text: `批:${s}` })),
            failed: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text.length}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: [big, "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["单:5001", "批:b", "批:c"]);
    expect(translateRequests).toHaveLength(2);
    expect(translateRequests[0].source_text).toBe(big);
    expect(translateRequests[1].source_text_list).toEqual(["b", "c"]);
  });

  test("falls back to per-segment requests on batch HTTP error", async () => {
    const translateRequests = [];
    const logs = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
      log: (level, message) => logs.push({ level, message }),
    });
    expect(texts).toEqual(["单:a", "单:b", "单:c"]);
    expect(translateRequests).toHaveLength(4);
    expect(Array.isArray(translateRequests[0].source_text_list)).toBe(true);
    expect(logs.some((l) => l.level === "warn" && l.message.includes("falling back"))).toBe(true);
  });

  test("falls back to per-segment requests on malformed batch payload", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["单:a", "单:b"]);
    expect(translateRequests).toHaveLength(3);
  });

  test("propagates signInExpired from batch request without falling back", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      translateRequests.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "r-empty", results: [], failed: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    await expect(
      translateAll({
        segments: ["a", "b"],
        targetLang: "zh",
        auth: createAuthClient({ fetchImpl }),
        fetchImpl,
      }),
    ).rejects.toMatchObject({ signIn: "expired" });
    expect(translateRequests).toHaveLength(1);
  });

  test("propagates HTTP 429 from batch request without falling back", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      translateRequests.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    };
    await expect(
      translateAll({
        segments: ["a", "b"],
        targetLang: "zh",
        auth: createAuthClient({ fetchImpl }),
        fetchImpl,
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(translateRequests).toHaveLength(1);
  });

  test("logs failed[].error when retrying a failed batch item", async () => {
    const logs = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-reason",
            results: [{ index: 0, translated_text: "译:a" }],
            failed: [{ index: 1, error: "upstream timeout" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
      log: (level, message) => logs.push({ level, message }),
    });
    expect(texts).toEqual(["译:a", "单:b"]);
    expect(logs.some((l) => l.level === "info" && l.message.includes("upstream timeout"))).toBe(true);
  });

  test("retries empty or null batch translations individually", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-empty-item",
            results: [
              { index: 0, translated_text: "" },
              { index: 1, translated_text: null },
              { index: 2, translated_text: "译:c" },
            ],
            failed: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const texts = await translateAll({
      segments: ["a", "b", "c"],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(texts).toEqual(["单:a", "单:b", "译:c"]);
    expect(translateRequests).toHaveLength(3);
  });

  test("handles blank segments and calls onSegment for every index", async () => {
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      return new Response(
        JSON.stringify({
          id: "r-blanks",
          results: body.source_text_list.map((s, index) => ({ index, translated_text: `译:${s}` })),
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const seen = [];
    const texts = await translateAll({
      segments: ["", "a", "   ", "b", ""],
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
      onSegment: (text, idx) => seen.push([idx, text]),
    });
    expect(texts).toEqual(["", "译:a", "", "译:b", ""]);
    expect(translateRequests).toHaveLength(1);
    expect(translateRequests[0].source_text_list).toEqual(["a", "b"]);
    expect(seen.sort((a, b) => a[0] - b[0])).toEqual([
      [0, ""],
      [1, "译:a"],
      [2, ""],
      [3, "译:b"],
      [4, ""],
    ]);
  });

  test("splits more than 30 segments into two batch requests in order", async () => {
    const segments = Array.from({ length: 32 }, (_, i) => `seg-${i}`);
    const translateRequests = [];
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      translateRequests.push(body);
      return new Response(
        JSON.stringify({
          id: "r-multi",
          results: body.source_text_list.map((s, index) => ({ index, translated_text: `译:${s}` })),
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const texts = await translateAll({
      segments,
      targetLang: "zh",
      auth: createAuthClient({ fetchImpl }),
      fetchImpl,
    });
    expect(translateRequests).toHaveLength(2);
    expect(translateRequests[0].source_text_list).toHaveLength(30);
    expect(translateRequests[1].source_text_list).toHaveLength(2);
    expect(texts).toEqual(segments.map((s) => `译:${s}`));
  });

  test("aborts between batches when signal is aborted", async () => {
    const ac = new AbortController();
    const segments = Array.from({ length: 32 }, (_, i) => `seg-${i}`);
    let batchCalls = 0;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      batchCalls++;
      const body = JSON.parse(init.body);
      ac.abort();
      return new Response(
        JSON.stringify({
          id: "r-abort-between",
          results: body.source_text_list.map((s, index) => ({ index, translated_text: `译:${s}` })),
          failed: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    await expect(
      translateAll({
        segments,
        targetLang: "zh",
        auth: createAuthClient({ fetchImpl }),
        signal: ac.signal,
        fetchImpl,
      }),
    ).rejects.toThrow("aborted");
    expect(batchCalls).toBe(1);
  });

  test("aborts during the individual-retry loop when signal is aborted", async () => {
    const ac = new AbortController();
    let singleCalls = 0;
    const fetchImpl = async (url, init) => {
      if (url.includes("/api/login/anon")) {
        return new Response(JSON.stringify({ userId: "u1", token: "t1" }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (Array.isArray(body.source_text_list)) {
        return new Response(
          JSON.stringify({
            id: "r-abort-retry",
            results: [],
            failed: [{ index: 0 }, { index: 1 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      singleCalls++;
      ac.abort();
      return new Response(
        `data: {"choices":[{"delta":{"content":"单:${body.source_text}"}}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    await expect(
      translateAll({
        segments: ["a", "b"],
        targetLang: "zh",
        auth: createAuthClient({ fetchImpl }),
        signal: ac.signal,
        fetchImpl,
      }),
    ).rejects.toThrow("aborted");
    expect(singleCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Chat bridge
// ---------------------------------------------------------------------------

describe("decodeChatRequest", () => {
  test("takes the last user message and splits on blank lines", () => {
    const { segments } = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "system", content: "You are a translator." },
        { role: "user", content: "Hello world\n\nSecond paragraph" },
      ],
    });
    expect(segments).toEqual(["Hello world", "Second paragraph"]);
  });

  test("detects the target language from instructions", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "user", content: "Translate into English:\n\n你好世界" },
      ],
    });
    expect(req.targetLang).toBe("en");
    expect(req.segments).toEqual(["你好世界"]);
    expect(req.implicit).toBe(false);
  });

  test("defaults to Simplified Chinese", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(req.targetLang).toBe("zh");
    expect(req.implicit).toBe(true);
  });

  test("supports traditional Chinese wording", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [{ role: "user", content: "翻譯成繁體中文：\n\n简体内容" }],
    });
    expect(req.targetLang).toBe("zh-TR");
  });

  test("reads scene from the model name", () => {
    const req = decodeChatRequest({
      model: "txhy-translate/hy:selection",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(req.scene).toBe(SCENES.selection);
  });

  test("ignores a language merely mentioned in the body", () => {
    const req = decodeChatRequest({
      model: "hy",
      messages: [
        { role: "user", content: "This document is written in English.\n\nПривет мир" },
      ],
    });
    expect(req.targetLang).toBe("zh");
  });
});

describe("instruction stripping", () => {
  test("recognises common instruction lines", () => {
    expect(looksLikeInstruction("翻译成英语：")).toBe(true);
    expect(looksLikeInstruction("Translate to English.")).toBe(true);
    expect(looksLikeInstruction("Only output the translation.")).toBe(true);
    expect(looksLikeInstruction("")).toBe(true);
    expect(looksLikeInstruction("Hello, world! This is real content that goes on.")).toBe(false);
  });

  test("strips an inline instruction prefix", () => {
    const { segments, removed } = stripInstructions(["翻译成日语：こんにちは"]);
    expect(segments).toEqual(["こんにちは"]);
    expect(removed).toContain("翻译成日语：");
  });

  test("never strips everything", () => {
    const { segments } = stripInstructions(["Translate to English:"]);
    expect(segments).toEqual(["Translate to English:"]);
  });
});

describe("detectTargetLang", () => {
  test("finds language words", () => {
    expect(detectTargetLang("translate to French")).toBe("fr");
    expect(detectTargetLang("翻译成日语")).toBe("ja");
    expect(detectTargetLang("target_lang=de")).toBe("de");
    expect(detectTargetLang("nothing here")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

describe("chat responses", () => {
  test("streaming response emits chat-completions chunks", async () => {
    const res = chatStreamResponse({
      id: "c1",
      model: "hy",
      created: 1,
      texts: ["你好", "世界"],
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    const frames = body
      .split("\n\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)));
    expect(frames[0].choices[0].delta.role).toBe("assistant");
    expect(frames[1].choices[0].delta.content).toBe("你好");
    expect(frames[2].choices[0].delta.content).toBe("\n\n世界");
    expect(frames.at(-1).choices[0].finish_reason).toBe("stop");
  });

  test("non-streaming response joins segments", async () => {
    const res = chatJsonResponse({ id: "c2", model: "hy", created: 1, texts: ["a", "b"] });
    const json = await res.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("a\n\nb");
  });

  test("error responses are OpenAI-shaped", async () => {
    const res = errorResponse(502, "boom", "UP");
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.message).toBe("boom");
    expect(json.error.type).toBe("txhy_translate_error");
  });
});

describe("maskToken", () => {
  test("shows only the tail", () => {
    expect(maskToken("abcdefghij")).toBe("…ghij");
    expect(maskToken("")).toBe("(empty)");
  });
});

// ---------------------------------------------------------------------------
// Plugin auth declaration
// ---------------------------------------------------------------------------

describe("auth method", () => {
  test("is keyless and asks no questions", async () => {
    const plugin = await TxhyTranslateAuthPlugin({});
    const method = plugin.auth.methods[0];
    expect(method.type).toBe("api");
    expect(method.keyless).toBe(true);
    expect(method.prompts ?? []).toHaveLength(0);
  });
});
