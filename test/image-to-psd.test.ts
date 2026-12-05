/**
 * Image to PSD: the eight tools, the request each one puts on the wire, and
 * the refusals an agent has to read correctly. The money path matters most:
 * a draft never charges, the two tools that can charge say so in their hints,
 * and a card that cannot be charged reaches the agent as a payment link.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { server } from "../src/index.js";

type Sent = { method: string; path: string; body: unknown; idempotencyKey: string | null };
type Answer = { status?: number; body: unknown };

const BASE = "/api/v1/image-to-psd";
const ORDER = "6f1c2a9e-0b7d-4c1e-9a52-3e8d2f4b7c10";
const TOOLS = [
  "create_image_to_psd_upload_url",
  "create_image_to_psd_order",
  "confirm_image_to_psd_order",
  "list_image_to_psd_orders",
  "get_image_to_psd_order",
  "approve_image_to_psd_image",
  "request_image_to_psd_image_changes",
  "request_image_to_psd_revision",
];

/** Run `body` with every request captured and answered by `answer`. */
async function withApi(
  answer: (sent: Sent) => Answer,
  body: (call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>, sent: Sent[]) => Promise<void>
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const sent: Sent[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const request: Sent = {
      method: String(init?.method),
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      idempotencyKey: new Headers(init?.headers).get("Idempotency-Key"),
    };
    sent.push(request);
    const { status = 200, body: payload } = answer(request);
    return payload === null ? new Response(null, { status }) : Response.json(payload, { status });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    await body(async (name, args = {}) => {
      sent.length = 0;
      const result = await client.callTool({ name, arguments: args });
      const content = (result.content as Array<{ text?: string }>) ?? [];
      return { isError: result.isError === true, text: content.map((c) => c.text ?? "").join("\n") };
    }, sent);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
}

test("the eight tools are listed, and only the two that can charge are marked destructive", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "list", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of TOOLS) assert.ok(byName.has(name), `missing tool: ${name}`);

    const destructive = TOOLS.filter((name) => byName.get(name)?.annotations?.destructiveHint === true);
    assert.deepEqual(destructive.sort(), ["confirm_image_to_psd_order", "request_image_to_psd_revision"]);
    for (const name of ["list_image_to_psd_orders", "get_image_to_psd_order"]) {
      assert.equal(byName.get(name)?.annotations?.readOnlyHint, true, name);
    }
    for (const name of ["confirm_image_to_psd_order", "request_image_to_psd_revision"]) {
      const description = byName.get(name)?.description ?? "";
      assert.match(description, /card on file/, name);
      assert.match(description, /only after they say yes|said yes/, name);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("a draft sends only the brief it was given, charges nothing, and names the price", async () => {
  const draft = { id: ORDER, status: "pending_payment", price_cents: 4950, currency: "usd" };
  await withApi(() => ({ status: 201, body: { success: true, data: draft } }), async (call, sent) => {
    const answer = await call("create_image_to_psd_order", {
      mode: "from_photo",
      artwork_key: "org/1.png",
      reference_keys: ["org/ref.png"],
      marks: [
        { type: "print_area", shape: { kind: "rect", points: [[0.3, 0.2], [0.7, 0.6]] }, size: { width: 12, height: 16, unit: "in" } },
        { type: "color", file_key: "org/ref.png", color_hex: "#111111", shape: { kind: "point", points: [[0.5, 0.5]] } },
      ],
    });
    assert.equal(answer.isError, false, answer.text);
    assert.deepEqual(sent, [{
      method: "POST",
      path: `${BASE}/orders`,
      body: {
        brief: {
          mode: "from_photo",
          artwork_key: "org/1.png",
          reference_keys: ["org/ref.png"],
          marks: [
            { type: "print_area", shape: { kind: "rect", points: [[0.3, 0.2], [0.7, 0.6]] }, size: { width: 12, height: 16, unit: "in" } },
            { type: "color", file_key: "org/ref.png", color_hex: "#111111", shape: { kind: "point", points: [[0.5, 0.5]] } },
          ],
        },
      },
      idempotencyKey: null,
    }]);
    const result = JSON.parse(answer.text);
    assert.equal(result.data.id, ORDER);
    assert.match(result.next_step, /Nothing has been charged\. It costs 49\.50 USD\./);
    assert.match(result.next_step, /confirm_image_to_psd_order/);
  });
});

test("a brief that cannot be right is refused before any request", async () => {
  await withApi(() => ({ body: {} }), async (call, sent) => {
    for (const args of [
      { mode: "from_photo" },
      { mode: "create_image", brief_text: "  " },
      {
        mode: "create_image",
        brief_text: "A tote bag",
        marks: [{ type: "note", shape: { kind: "path", points: [[0, 0], [1, 1]] } }],
      },
    ]) {
      const answer = await call("create_image_to_psd_order", args);
      assert.equal(answer.isError, true, JSON.stringify(args));
      assert.equal(sent.length, 0, JSON.stringify(args));
    }
  });
});

test("confirm posts to the order with an Idempotency-Key, the caller's when given", async () => {
  const paid = { order: { id: ORDER, status: "received" }, charged: true };
  await withApi(() => ({ body: { success: true, data: paid } }), async (call, sent) => {
    const answer = await call("confirm_image_to_psd_order", { order_id: ORDER, idempotency_key: "retry-1" });
    assert.equal(answer.isError, false, answer.text);
    assert.deepEqual(sent, [{ method: "POST", path: `${BASE}/orders/${ORDER}/confirm`, body: undefined, idempotencyKey: "retry-1" }]);
    assert.equal(JSON.parse(answer.text).data.charged, true);

    await call("confirm_image_to_psd_order", { order_id: ORDER });
    assert.ok(sent[0].idempotencyKey && sent[0].idempotencyKey !== "retry-1");
  });
});

test("a card that cannot be charged reaches the agent as a payment link, not as 'add credits'", async () => {
  const link = "https://pay.example.com/orders/1";
  let answer: Answer = { body: {} };
  await withApi(() => answer, async (call) => {
    answer = {
      status: 402,
      body: {
        error_code: "CUSTOM_PSD_CARD_REQUIRED",
        message: "There is no card on file for this account. Pay on the payment page.",
        payment_url: link,
        success: false,
      },
    };
    const refusal = await call("confirm_image_to_psd_order", { order_id: ORDER });
    assert.equal(refusal.isError, true);
    assert.ok(refusal.text.startsWith("Not charged. There is no card on file for this account."), refusal.text);
    assert.ok(refusal.text.includes("(error_code CUSTOM_PSD_CARD_REQUIRED)"));
    assert.ok(refusal.text.endsWith(`\n${link}`), refusal.text);
    assert.ok(!refusal.text.includes("Insufficient credits"));

    answer = {
      status: 402,
      body: { error_code: "CUSTOM_PSD_PAYMENT_FAILED", message: "The card on file was declined.", payment_url: null },
    };
    const revision = await call("request_image_to_psd_revision", { order_id: ORDER, note: "Darker shadow" });
    assert.equal(revision.text, "Not charged. The card on file was declined. (error_code CUSTOM_PSD_PAYMENT_FAILED)");

    answer = {
      status: 409,
      body: { error_code: "CUSTOM_PSD_PAYMENT_IN_PROGRESS", message: "A payment for this order is in progress." },
    };
    const busy = await call("confirm_image_to_psd_order", { order_id: ORDER });
    assert.equal(busy.text, "A payment for this order is in progress. (error_code CUSTOM_PSD_PAYMENT_IN_PROGRESS)");

    answer = {
      status: 422,
      body: { detail: "Request validation failed (1 field).", errors: [{ field: "body -> note", message: "Field required" }] },
    };
    const invalid = await call("request_image_to_psd_image_changes", { order_id: ORDER, note: "Bluer sky" });
    assert.equal(invalid.text, "Request validation failed (1 field). body -> note: Field required");

    answer = { status: 401, body: { detail: "Invalid API key" } };
    const unauthorised = await call("list_image_to_psd_orders");
    assert.ok(unauthorised.text.startsWith("Invalid API key. Check your key at"), unauthorised.text);
  });
});

test("reads, image answers and revisions go to their own paths with their own bodies", async () => {
  await withApi(() => ({ body: { success: true, data: {} } }), async (call, sent) => {
    await call("list_image_to_psd_orders");
    assert.deepEqual(sent.map((s) => [s.method, s.path]), [["GET", `${BASE}/orders`]]);

    await call("get_image_to_psd_order", { order_id: ORDER });
    assert.deepEqual(sent.map((s) => [s.method, s.path]), [["GET", `${BASE}/orders/${ORDER}`]]);

    await call("approve_image_to_psd_image", { order_id: ORDER });
    assert.deepEqual(sent.map((s) => [s.method, s.path, s.body]), [["POST", `${BASE}/orders/${ORDER}/image/approve`, undefined]]);

    const strokes = [{ points: [[0.1, 0.1], [0.2, 0.2]], width: 0.05 }];
    await call("request_image_to_psd_image_changes", { order_id: ORDER, note: "Bluer sky", strokes });
    assert.deepEqual(sent.map((s) => [s.method, s.path, s.body]), [
      ["POST", `${BASE}/orders/${ORDER}/image/changes`, { note: "Bluer sky", strokes }],
    ]);

    await call("request_image_to_psd_revision", { order_id: ORDER, note: "Darker shadow" });
    assert.deepEqual(sent.map((s) => [s.method, s.path, s.body]), [
      ["POST", `${BASE}/orders/${ORDER}/revisions`, { note: "Darker shadow", attachment_file_keys: [] }],
    ]);
    assert.ok(sent[0].idempotencyKey);

    await call("create_image_to_psd_upload_url", { filename: "tee.png" });
    assert.deepEqual(sent.map((s) => [s.method, s.path, s.body]), [["POST", `${BASE}/uploads`, { filename: "tee.png" }]]);
  });
});

test("upload_local_file with kind image_to_psd signs with Image to PSD and answers a file_key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sudomock-image-to-psd-"));
  const file = join(dir, "tee-front.pdf");
  await writeFile(file, Buffer.from("%PDF-1.7"));
  const puts: Array<{ contentType: string | null }> = [];
  const originalFetch = globalThis.fetch;
  try {
    await withApi(
      (request) =>
        request.path === `${BASE}/uploads`
          ? { body: { success: true, data: { upload_url: "https://uploads.example/put?sig=1", file_key: "org/2.pdf", method: "PUT", expires_in: 7200 } } }
          : { body: null },
      async (call, sent) => {
        const capture = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          if (init?.method === "PUT") puts.push({ contentType: new Headers(init.headers).get("Content-Type") });
          return capture(input, init);
        };
        const answer = await call("upload_local_file", { file_path: file, kind: "image_to_psd" });
        globalThis.fetch = capture;
        assert.equal(answer.isError, false, answer.text);
        assert.deepEqual(sent[0], { method: "POST", path: `${BASE}/uploads`, body: { filename: "tee-front.pdf" }, idempotencyKey: null });
        assert.deepEqual(JSON.parse(answer.text), { file_key: "org/2.pdf", bytes: 8, kind: "image_to_psd" });
        assert.deepEqual(puts, [{ contentType: "application/pdf" }]);
        assert.ok(!answer.text.includes("uploads.example"), "the signed upload URL stays out of the result");
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
