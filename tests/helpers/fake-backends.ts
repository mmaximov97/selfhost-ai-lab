type Fetch = typeof globalThis.fetch;
type FetchInput = Parameters<Fetch>[0];
type FetchInit = Parameters<Fetch>[1];
type FetchInterceptor = (input: FetchInput, init: FetchInit) => Promise<Response | undefined>;

const fetchInterceptors: FetchInterceptor[] = [];
let nativeFetch: Fetch | undefined;

function fetchUrl(input: FetchInput): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function installFetchInterceptor(interceptor: FetchInterceptor) {
  if (!nativeFetch) {
    nativeFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      for (const current of [...fetchInterceptors].reverse()) {
        const response = await current(input, init);
        if (response) return response;
      }
      return nativeFetch!(input, init);
    }) as Fetch;
  }

  fetchInterceptors.push(interceptor);
  return () => {
    const index = fetchInterceptors.indexOf(interceptor);
    if (index >= 0) fetchInterceptors.splice(index, 1);
    if (fetchInterceptors.length === 0 && nativeFetch) {
      globalThis.fetch = nativeFetch;
      nativeFetch = undefined;
    }
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export async function makeFakeLlamaServer() {
  const baseUrl = "http://fake-llama.local";

  const restoreFetch = installFetchInterceptor(async (input, init) => {
    const url = fetchUrl(input);
    if (url !== `${baseUrl}/v1/chat/completions`) {
      return undefined;
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as {
      model: string;
      stream?: boolean;
      tools?: unknown[];
      tool_choice?: unknown;
      response_format?: unknown;
      force_status?: number;
      force_invalid_json?: boolean;
      force_network_error?: boolean;
      force_stream_error?: boolean;
    };

    if (body.force_network_error) {
      throw new TypeError("forced network failure");
    }

    if (body.force_status) {
      return new Response(JSON.stringify({ error: "forced failure" }), {
        status: body.force_status,
        headers: { "content-type": "application/json" },
      });
    }

    if (body.force_invalid_json) {
      return new Response("{not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (body.stream) {
      if (body.force_stream_error) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({
                    id: "chatcmpl_fake",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: body.model,
                    choices: [
                      { index: 0, delta: { content: "before-error" }, finish_reason: null },
                    ],
                  })}\n\n`,
                ),
              );
              controller.error(new Error("forced stream failure"));
            },
          }),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        );
      }

      return new Response(
        [
          `data: ${JSON.stringify({
            id: "chatcmpl_fake",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { content: `streamed mention ${body.model}` },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      );
    }

    if (body.tools?.length && body.tool_choice) {
      return jsonResponse({
        id: "chatcmpl_fake",
        object: "chat.completion",
        created: 1,
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_fake",
                  type: "function",
                  function: { name: "submit_result", arguments: "{\"ok\":true}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      });
    }

    return jsonResponse({
      id: "chatcmpl_fake",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "{\"ok\":true}" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
  });

  return {
    app: {
      async close() {
        restoreFetch();
      },
    },
    baseUrl,
  };
}

interface FakeS1MiniRequest {
  model: string;
  temperature?: number;
  messages: Array<{ role: string; content: string }>;
}

interface FakeS1MiniOptions {
  status?: number;
  networkError?: boolean;
  reply?: (rawText: string) => string;
}

export async function makeFakeS1MiniServer(options: FakeS1MiniOptions = {}) {
  const baseUrl = "http://fake-s1mini.local";
  const requests: FakeS1MiniRequest[] = [];

  const restoreFetch = installFetchInterceptor(async (input, init) => {
    const url = fetchUrl(input);
    if (url !== `${baseUrl}/v1/chat/completions`) {
      return undefined;
    }

    if (options.networkError) {
      throw new TypeError("forced network failure");
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as FakeS1MiniRequest;
    requests.push(body);

    if (options.status) {
      return new Response(JSON.stringify({ error: "forced failure" }), {
        status: options.status,
        headers: { "content-type": "application/json" },
      });
    }

    const rawText = body.messages[body.messages.length - 1]?.content ?? "";
    const cleaned = options.reply ? options.reply(rawText) : rawText;

    return jsonResponse({
      id: "chatcmpl_fake",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: cleaned }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
  });

  return {
    app: {
      async close() {
        restoreFetch();
      },
    },
    baseUrl,
    requests,
  };
}

interface FakeWhisperFile {
  filename: string;
  type: string;
  bytes: number[];
}

interface FakeWhisperRequest {
  model: string;
  responseFormat: string;
  files: FakeWhisperFile[];
  hints: string[];
}

interface FakeWhisperOptions {
  status?: number;
}

export async function makeFakeWhisperServer(options: FakeWhisperOptions = {}) {
  const baseUrl = "http://fake-whisper.local";
  const requests: FakeWhisperRequest[] = [];
  const diarizationRequests: Array<{ filename: string }> = [];

  const restoreFetch = installFetchInterceptor(async (input, init) => {
    const url = fetchUrl(input);

    if (url === `${baseUrl}/v1/audio/diarization`) {
      const form = init?.body;
      if (form instanceof FormData) {
        const file = form.get("file");
        diarizationRequests.push({ filename: file instanceof File ? file.name : "" });
      }
      if (options.status) {
        return new Response(JSON.stringify({ error: "forced failure" }), {
          status: options.status,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({
        segments: [
          { start: 0.0, end: 2.5, speaker: "SPEAKER_00" },
          { start: 2.5, end: 5.0, speaker: "SPEAKER_01" },
        ],
      });
    }

    if (url !== `${baseUrl}/v1/audio/transcriptions`) {
      return undefined;
    }

    const form = init?.body;
    if (!(form instanceof FormData) || !form.has("file")) {
      return new Response(JSON.stringify({ error: "missing file" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const files = await Promise.all(
      form.getAll("file").map(async (entry) => {
        if (typeof entry === "string") {
          return { filename: "", type: "text/plain", bytes: Array.from(Buffer.from(entry)) };
        }

        return {
          filename: entry.name,
          type: entry.type,
          bytes: Array.from(new Uint8Array(await entry.arrayBuffer())),
        };
      }),
    );
    requests.push({
      model: String(form.get("model") ?? ""),
      responseFormat: String(form.get("response_format") ?? ""),
      files,
      hints: form.getAll("hint").map(String),
    });

    if (options.status) {
      return new Response(JSON.stringify({ error: "forced failure" }), {
        status: options.status,
        headers: { "content-type": "application/json" },
      });
    }

    return jsonResponse({
      text: "recognized speech",
      segments: [{ start: 0.0, end: 2.5, text: "recognized speech" }],
    });
  });

  return {
    app: {
      async close() {
        restoreFetch();
      },
    },
    baseUrl,
    requests,
    diarizationRequests,
  };
}

interface FakePiperRequest {
  model?: unknown;
  voice?: unknown;
  input?: unknown;
  response_format?: unknown;
}

interface FakePiperOptions {
  status?: number;
}

export async function makeFakePiperServer(options: FakePiperOptions = {}) {
  const baseUrl = "http://fake-piper.local";
  const requests: FakePiperRequest[] = [];

  const restoreFetch = installFetchInterceptor(async (input, init) => {
    const url = fetchUrl(input);
    if (url !== `${baseUrl}/v1/audio/speech`) {
      return undefined;
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as FakePiperRequest;
    requests.push(body);

    if (options.status) {
      return new Response(JSON.stringify({ error: "forced failure" }), {
        status: options.status,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(Buffer.from("RIFFfakewav"), {
      status: 200,
      headers: { "content-type": body.response_format === "mp3" ? "audio/mpeg" : "audio/wav" },
    });
  });

  return {
    app: {
      async close() {
        restoreFetch();
      },
    },
    baseUrl,
    requests,
  };
}

