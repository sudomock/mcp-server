/**
 * Basic test suite for the SudoMock MCP server.
 *
 * Covers:
 *   - tool list (the server registers the expected tools, introspected over an
 *     in-memory MCP transport),
 *   - a happy-path tool-call shape (the async 202 envelope produced by
 *     formatJobAccepted, which is exactly what the async render/upload/video tools
 *     return as text), and
 *   - terminal-job detection (isTerminalJob over the `status` field).
 *
 * Runs on Node's built-in test runner (`node --test`) -- no extra dependencies.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  server,
  formatJobAccepted,
  isTerminalJob,
  TERMINAL_JOB_STATUSES,
} from "../src/index.js";

/** Connect a fresh in-memory client to the server and return both for the test. */
async function connectClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

const EXPECTED_TOOLS = [
  "search_ready_made_mockups",
  "list_mockups",
  "get_mockup_details",
  "update_mockup",
  "delete_mockup",
  "create_2d_mockup",
  "render_mockup",
  "remove_background",
  "render_2d_surface",
  "render_2d_print_area",
  "list_2d_mockups",
  "get_2d_mockup",
  "update_2d_print_areas",
  "delete_2d_mockup",
  "delete_photo_mockup_surface",
  "upload_psd",
  "get_job",
  "list_jobs",
  "wait_for_job",
  "render_video",
  "get_account",
  "create_webhook_endpoint",
  "list_webhook_endpoints",
  "update_webhook_endpoint",
  "delete_webhook_endpoint",
  "rotate_webhook_secret",
  "test_webhook_endpoint",
  "list_webhook_deliveries",
  "replay_webhook_delivery",
  "upload_local_file",
  "check_seams",
  "fix_seams",
  "list_folders",
  "create_folder",
  "move_to_folder",
  // The names the hosted server publishes, so both offer one set of tools.
  "list_fonts",
  "create_upload_url",
  "render_2d_mockup",
  "get_2d_mockup_details",
  "send_webhook_test_event",
  "replay_failed_webhook_deliveries",
  // Image to PSD.
  "create_image_to_psd_upload_url",
  "create_image_to_psd_order",
  "confirm_image_to_psd_order",
  "list_image_to_psd_orders",
  "get_image_to_psd_order",
  "approve_image_to_psd_image",
  "request_image_to_psd_image_changes",
  "request_image_to_psd_revision",
];

test("registers every expected tool with a description + object input schema", async () => {
  const client = await connectClient();
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    for (const expected of EXPECTED_TOOLS) {
      assert.ok(names.includes(expected), `missing tool: ${expected}`);
    }
    assert.ok(!names.includes("create_studio_session"));

    for (const tool of tools) {
      assert.equal(typeof tool.description, "string", `${tool.name} has no description`);
      assert.ok((tool.description ?? "").length > 0, `${tool.name} description is empty`);
      assert.equal(tool.inputSchema.type, "object", `${tool.name} input schema is not an object`);
    }

    const create2D = tools.find((tool) => tool.name === "create_2d_mockup");
    const create2DProps = create2D?.inputSchema.properties ?? {};
    assert.ok("idempotency_key" in create2DProps);
    assert.ok(!("source_base64" in create2DProps));
    assert.ok(!("source_content_type" in create2DProps));
    // A create can seed the print areas the REST endpoint accepts, rather than
    // leaving a caller to create the mockup and then replace them.
    assert.ok("print_areas" in create2DProps);
  } finally {
    await client.close();
    await server.close();
  }
});

test("render_video exposes raw-image mode + asset base64 + asset size/position", async () => {
  const client = await connectClient();
  try {
    const { tools } = await client.listTools();
    const video = tools.find((t) => t.name === "render_video");
    assert.ok(video, "render_video tool not found");

    const props = (video!.inputSchema.properties ?? {}) as Record<string, unknown>;
    for (const key of [
      "image_url",
      "artwork_base64",
      "artwork_content_type",
      "asset_width",
      "asset_height",
      "asset_top",
      "asset_left",
    ]) {
      assert.ok(key in props, `render_video missing param: ${key}`);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("exposes the deployed render, Studio, webhook, and job contracts", async () => {
  type Schema = {
    default?: unknown;
    enum?: string[];
    items?: Schema;
    properties?: Record<string, Schema>;
    required?: string[];
  };

  const client = await connectClient();
  try {
    const { tools } = await client.listTools();
    const schema = (name: string) => {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} tool not found`);
      return tool.inputSchema as Schema;
    };

    const render = schema("render_mockup");
    const renderProps = render.properties ?? {};
    assert.ok("smart_objects" in renderProps);
    assert.ok("text_layers" in renderProps);
    assert.ok(!("group_layers" in renderProps));
    assert.equal(renderProps.text_layers.items?.properties?.fit.default, "overflow");
    assert.deepEqual(render.required, ["mockup_uuid"]);

    const webhook = schema("create_webhook_endpoint");
    // The five photo-mockup events carry two spellings (ADR 2026-09-18): the
    // family names and the legacy 2d_* names. Both stay subscribable; the
    // endpoint's event_naming pin decides which one a delivery carries. The
    // order is the API's own (webhook_schemas.EVENT_TYPES).
    assert.deepEqual(webhook.properties?.event_types.items?.enum, [
      "render.succeeded",
      "render.failed",
      "upload.succeeded",
      "video.succeeded",
      "video.failed",
      "2d_mockup.ready",
      "2d_mockup.rejected",
      "2d_mockup.failed",
      "2d_render.succeeded",
      "2d_render.failed",
      "photo_mockup.ready",
      "photo_mockup.rejected",
      "photo_mockup.failed",
      "photo_mockup_render.succeeded",
      "photo_mockup_render.failed",
      "seam_fix.succeeded",
      "seam_fix.failed",
      "webhook.test",
    ]);
    assert.deepEqual(webhook.properties?.event_naming.enum, ["legacy", "current"]);
    assert.ok(!(webhook.required ?? []).includes("event_naming"));
    // The same enum feeds update_webhook_endpoint and the deliveries filter.
    assert.deepEqual(
      schema("update_webhook_endpoint").properties?.event_types.items?.enum,
      webhook.properties?.event_types.items?.enum
    );
    assert.deepEqual(
      schema("list_webhook_deliveries").properties?.event_type.enum,
      webhook.properties?.event_types.items?.enum
    );
    // The pin is not frozen at registration: update_webhook_endpoint takes the
    // same optional event_naming, so an endpoint registered before the family
    // names existed can be moved to them once its receiver is ready.
    const update = schema("update_webhook_endpoint");
    assert.deepEqual(update.properties?.event_naming?.enum, ["legacy", "current"]);
    assert.deepEqual(update.required, ["endpoint_id"]);

    const jobs = schema("list_jobs");
    assert.deepEqual(jobs.properties?.kind.enum, [
      "video",
      "render",
      "upload",
      "2d_create",
      "2d_render",
      "photo_mockup_create",
      "photo_mockup_render",
      "seam_fix",
    ]);
    for (const name of ["render_2d_surface", "render_2d_print_area"]) {
      assert.ok(!("blend_mode" in (schema(name).properties ?? {})));
    }
    // The RELATIVE dials do not cross, and only those. A surface is sized
    // relative to itself by a percentage, a print area relative to its bounds
    // by a fit, and neither reads on the other -- which is the whole reason
    // there are two tools.
    //
    // An exact box in pixels is not relative to anything, so it belongs to
    // both. It used to be listed here as print-area-only; the shared placement
    // wire fixture accepts `surface_explicit_box` and says why: a percentage
    // cannot express a box whose proportions differ from the surface, and
    // refusing it made every all-over print somebody had resized on a canvas
    // unsendable. See test/placement-wire.test.ts, which reads that fixture.
    const surfaceProps = schema("render_2d_surface").properties ?? {};
    const areaProps = schema("render_2d_print_area").properties ?? {};
    assert.ok("coverage" in surfaceProps);
    for (const absent of ["fit", "print_area_uuid"]) {
      assert.ok(!(absent in surfaceProps), `render_2d_surface offers ${absent}`);
    }
    for (const present of ["fit", "width", "height"]) {
      assert.ok(present in areaProps, `render_2d_print_area is missing ${present}`);
    }
    for (const present of ["width", "height"]) {
      assert.ok(present in surfaceProps, `render_2d_surface is missing ${present}`);
    }
    for (const absent of ["coverage", "surface_uuid"]) {
      assert.ok(!(absent in areaProps), `render_2d_print_area offers ${absent}`);
    }
    // Anchoring is shared and, like sizing, carries no client-side default:
    // an option the caller never names must not reach the wire.
    for (const props of [surfaceProps, areaProps]) {
      for (const anchor of ["position", "offset_x", "offset_y", "rotation"]) {
        assert.ok(anchor in props, `a render tool is missing ${anchor}`);
        assert.equal(props[anchor].default, undefined, `${anchor} carries a client-side default`);
      }
    }
    // advanced_model is offered now: the hosted server and this package take
    // the same arguments, and the API publishes the field itself. What stays
    // out of the copy is the names behind it, listed below.

    const publicToolCopy = JSON.stringify(tools).toLowerCase();
    // The terms are encoded: this repository is PUBLIC, and a list gathering
    // in one place every name it tries to hide had become the leak itself.
    // The assert behaviour is the same.
    const FORBIDDEN = Buffer.from(
      "dmVvLGtsaW5nLHNlZWRhbmNlLGJpcmVmbmV0LGZhbC5haSxpZGVvZ3JhbSxzZXJ2ZXItc2lkZSBkb3dubG9hZCxhdXRvLXJvdXRlcixjZG4gdXJsLG1hc2tfdXVpZCxyZWdpb25faW5kZXgsc2VnbWVudGF0aW9uLGRpc3BsYWNlbWVudCxzaGFkaW5n",
      "base64",
    ).toString().split(",");
    for (const forbidden of FORBIDDEN) {
      assert.ok(!publicToolCopy.includes(forbidden), `public tool copy contains ${forbidden}`);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("render tools pass the new inputs without adding group_layers", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json({ success: true });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        smart_objects: [
          {
            uuid: "223e4567-e89b-12d3-a456-426614174001",
            asset: { url: "https://example.com/front.png" },
          },
          {
            uuid: "323e4567-e89b-12d3-a456-426614174002",
            color: { hex: "#112233" },
          },
        ],
        text_layers: [
          {
            uuid: "423e4567-e89b-12d3-a456-426614174003",
            text: "New headline",
          },
        ],
      },
    });
    await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        text_layers: [
          {
            uuid: "423e4567-e89b-12d3-a456-426614174003",
            segments: [{ index: 1, text: "Styled replacement" }],
          },
        ],
      },
    });
    await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
        artwork_url: "https://example.com/legacy.png",
      },
    });
    const firstRender = requests[0].body;
    assert.equal((firstRender.smart_objects as unknown[]).length, 2);
    assert.equal((firstRender.text_layers as Array<{ fit: string }>)[0].fit, "overflow");
    assert.ok(!("group_layers" in firstRender));

    const textOnlyRender = requests[1].body;
    assert.ok(!("smart_objects" in textOnlyRender));
    assert.deepEqual(
      (textOnlyRender.text_layers as Array<{ segments: unknown[] }>)[0].segments,
      [{ index: 1, text: "Styled replacement" }]
    );

    const legacyRender = requests[2].body;
    assert.equal((legacyRender.smart_objects as Array<{ uuid: string }>)[0].uuid, "223e4567-e89b-12d3-a456-426614174001");

  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("render_mockup treats an empty list as not sent: the pair beside one sends the pair's body, empty lists alone send nothing", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json({ success: true });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const pair = {
    mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
    smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
    artwork_url: "https://example.com/front.png",
  };

  const client = await connectClient();
  try {
    await client.callTool({ name: "render_mockup", arguments: pair });
    await client.callTool({ name: "render_mockup", arguments: { ...pair, smart_objects: [] } });

    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, requests[0].url);
    assert.deepEqual(requests[1].body, requests[0].body);

    const result = await client.callTool({
      name: "render_mockup",
      arguments: { mockup_uuid: pair.mockup_uuid, smart_objects: [], text_layers: [] },
    });

    assert.equal(result.isError, true);
    assert.match((result.content as Array<{ type: "text"; text: string }>)[0].text, /Nothing to render/);
    assert.equal(requests.length, 2);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});


test("render_mockup returns only public output fields and safe warnings", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;

  globalThis.fetch = async () =>
    Response.json({
      success: true,
      data: {
        print_files: [
          {
            export_path: "https://cdn.sudomock.com/render.webp",
            smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
            render_uuid: "render-123",
            x_field_e: "value-e1",
          },
        ],
        render_uuid: "render-123",
        text_layers: [{ resolved_font: { postscript_name: "PlaceholderFont" } }],
        x_field_g: "value-g",
      },
      warnings: [
        {
          code: "ADVISORY_X",
          message: "internal diagnostic",
          x_field_h: "value-h",
        },
      ],
    });
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const result = await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
        artwork_url: "https://example.com/artwork.png",
      },
    });
    const output = JSON.parse(
      (result.content as Array<{ type: "text"; text: string }>)[0].text
    );

    assert.deepEqual(output, {
      success: true,
      data: {
        print_files: [
          {
            export_path: "https://cdn.sudomock.com/render.webp",
            smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
            render_uuid: "render-123",
          },
        ],
        render_uuid: "render-123",
      },
      warnings: [
        {
          code: "ADVISORY_X",
          message: "internal diagnostic",
        },
      ],
    });
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("read tools project undocumented backend fields out of public results", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const mockup = {
    uuid: "mockup-123",
    name: "Template",
    thumbnail: "https://cdn.sudomock.com/thumb.webp",
    width: 1200,
    height: 900,
    smart_objects: [
      {
        uuid: "smart-1",
        name: "Front",
        size: { width: 800, height: 600 },
        position: { x: 0, y: 0, width: 800, height: 600 },
        print_area_presets: [],
        x_field_a: "value-a",
      },
    ],
    text_layers: [],
    thumbnails: [],
    x_field_g: "value-g",
  };

  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/v1/mockups") {
      return Response.json({
        success: true,
        data: { mockups: [mockup], total: 1, limit: 20, offset: 0 },
      });
    }
    if (path === "/api/v1/mockups/mockup-123") {
      return Response.json({ success: true, data: mockup });
    }
    if (path === "/api/v1/remove-background") {
      return Response.json({
        success: true,
        data: {
          url: "https://cdn.sudomock.com/cutout.png",
          width: 100,
          height: 200,
          credits_charged: 25,
          private_storage_key: "cutouts/private.png",
        },
      });
    }
    if (path === "/api/v1/me") {
      return Response.json({
        success: true,
        data: {
          account: {
            uuid: "account-1",
            email: "test@example.com",
            name: "Test",
            created_at: "2026-07-26T00:00:00Z",
            private_state: "internal",
          },
          subscription: {
            plan: "pro",
            tier: "pro",
            status: "active",
            cancel_at_period_end: false,
          },
          usage: {
            credits_used_this_month: 1,
            credits_limit: 100,
            credits_remaining: 99,
          },
          api_key: { name: "Production", total_requests: 3 },
        },
      });
    }
    if (path === "/api/v1/webhook-endpoints") {
      return Response.json([
        {
          id: "endpoint-1",
          url: "https://example.com/hook",
          event_types: ["render.succeeded"],
          event_naming: "legacy",
          enabled: true,
          private_endpoint_state: "internal",
        },
      ]);
    }
    throw new Error(`unexpected path: ${path}`);
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse(
        (result.content as Array<{ type: "text"; text: string }>)[0].text
      );
    };

    const list = await call("list_mockups");
    assert.equal(list.data.mockups[0].uuid, "mockup-123");
    assert.ok(!("model" in list.data.mockups[0]));
    assert.ok(!("x_field_a" in list.data.mockups[0].smart_objects[0]));

    const detail = await call("get_mockup_details", {
      mockup_uuid: "mockup-123",
    });
    assert.ok(!("model" in detail.data));

    const cutout = await call("remove_background", {
      image_url: "https://example.com/photo.jpg",
    });
    assert.ok(!("private_storage_key" in cutout.data));

    const account = await call("get_account");
    assert.ok(!("private_state" in account.data.account));

    const endpoints = await call("list_webhook_endpoints");
    assert.ok(!("private_endpoint_state" in endpoints[0]));
    // The pin is public: it is what tells the caller which spelling of the
    // photo-mockup events this endpoint receives.
    assert.equal(endpoints[0].event_naming, "legacy");
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("create_webhook_endpoint forwards the event_naming pin and the photo-mockup event names", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const posts: Array<Record<string, unknown>> = [];

  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    assert.equal(path, "/api/v1/webhook-endpoints");
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    posts.push(body);
    return Response.json({
      id: "endpoint-9",
      url: body.url,
      secret: "whsec_once",
      description: body.description ?? null,
      event_types: body.event_types,
      // The API answers with the pin it stored (its default is 'current').
      event_naming: body.event_naming ?? "current",
      enabled: true,
      created_at: "2026-09-18T00:00:00Z",
      updated_at: "2026-09-18T00:00:00Z",
      private_endpoint_state: "internal",
    });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "create_webhook_endpoint", arguments: args });
      return JSON.parse(
        (result.content as Array<{ type: "text"; text: string }>)[0].text
      );
    };

    // Explicit pin + family names travel as-is.
    const pinned = await call({
      url: "https://example.com/hook",
      event_types: ["photo_mockup.ready", "photo_mockup_render.succeeded"],
      event_naming: "current",
    });
    assert.deepEqual(posts[0], {
      url: "https://example.com/hook",
      event_types: ["photo_mockup.ready", "photo_mockup_render.succeeded"],
      event_naming: "current",
    });
    assert.equal(pinned.event_naming, "current");
    assert.deepEqual(pinned.event_types, ["photo_mockup.ready", "photo_mockup_render.succeeded"]);
    assert.ok(!("private_endpoint_state" in pinned));

    // A legacy pin is an explicit choice, and the legacy names still pass.
    await call({
      url: "https://example.com/hook",
      event_types: ["2d_render.succeeded"],
      event_naming: "legacy",
    });
    assert.equal(posts[1].event_naming, "legacy");
    assert.deepEqual(posts[1].event_types, ["2d_render.succeeded"]);

    // Omitted = not sent, so the API's own default ('current') applies rather
    // than a default this server would have to keep in step with it.
    const defaulted = await call({ url: "https://example.com/hook" });
    assert.ok(!("event_naming" in posts[2]));
    assert.deepEqual(posts[2].event_types, []);
    assert.equal(defaulted.event_naming, "current");
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("update_webhook_endpoint forwards the event_naming re-pin and leaves it out when not given", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const patches: Array<Record<string, unknown>> = [];
  // What the API holds for the endpoint; a PATCH without event_naming leaves
  // the stored pin alone, so the response keeps echoing it.
  let storedNaming = "legacy";

  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    assert.equal(path, "/api/v1/webhook-endpoints/endpoint-9");
    assert.equal(init?.method, "PATCH");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    patches.push(body);
    if (typeof body.event_naming === "string") storedNaming = body.event_naming;
    return Response.json({
      id: "endpoint-9",
      url: body.url ?? "https://example.com/hook",
      secret: "whsec_****ab12",
      description: body.description ?? null,
      event_types: body.event_types ?? ["2d_render.succeeded"],
      event_naming: storedNaming,
      enabled: body.enabled ?? true,
      created_at: "2026-09-18T00:00:00Z",
      updated_at: "2026-09-18T00:00:00Z",
      private_endpoint_state: "internal",
    });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "update_webhook_endpoint", arguments: args });
      return JSON.parse(
        (result.content as Array<{ type: "text"; text: string }>)[0].text
      );
    };

    // A re-pin on its own is a valid patch: the body carries only the pin.
    const repinned = await call({ endpoint_id: "endpoint-9", event_naming: "current" });
    assert.deepEqual(patches[0], { event_naming: "current" });
    assert.equal(repinned.event_naming, "current");
    assert.ok(!("private_endpoint_state" in repinned));

    // Pin and subscription list travel together, spelled as given.
    await call({
      endpoint_id: "endpoint-9",
      event_naming: "legacy",
      event_types: ["2d_render.succeeded", "render.failed"],
    });
    assert.deepEqual(patches[1], {
      event_naming: "legacy",
      event_types: ["2d_render.succeeded", "render.failed"],
    });

    // Omitted = not sent: a patch that only pauses the endpoint must not
    // touch the pin, and the stored pin comes back unchanged.
    const paused = await call({ endpoint_id: "endpoint-9", enabled: false });
    assert.deepEqual(patches[2], { enabled: false });
    assert.equal(paused.event_naming, "legacy");
    assert.equal(paused.enabled, false);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("background removal: standalone tool + opt-in flag at the right body level", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json({ success: true });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    await client.callTool({
      name: "remove_background",
      arguments: { image_url: "https://example.com/photo.jpg" },
    });
    await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
        artwork_url: "https://example.com/photo.jpg",
        remove_background: true,
      },
    });
    await client.callTool({
      name: "render_mockup",
      arguments: {
        mockup_uuid: "123e4567-e89b-12d3-a456-426614174000",
        smart_object_uuid: "223e4567-e89b-12d3-a456-426614174001",
        artwork_url: "https://example.com/photo.jpg",
      },
    });
    await client.callTool({
      name: "render_2d_print_area",
      arguments: {
        mockup_uuid: "mockup-123",
        print_area_uuid: "area-1",
        artwork_url: "https://example.com/photo.jpg",
        remove_background: true,
      },
    });
    await client.callTool({
      name: "render_2d_print_area",
      arguments: {
        mockup_uuid: "mockup-123",
        print_area_uuid: "area-1",
        artwork_url: "https://example.com/photo.jpg",
      },
    });

    // Standalone tool posts the single image source as `url`.
    assert.ok(requests[0].url.endsWith("/api/v1/remove-background"));
    assert.deepEqual(requests[0].body, { url: "https://example.com/photo.jpg" });

    // PSD render: the flag rides on the ASSET, not the smart object.
    const asset = (requests[1].body.smart_objects as Array<{ asset: Record<string, unknown> }>)[0]
      .asset;
    assert.equal(asset.remove_background, true);
    // Opt-in only: an omitted flag must not put the key on the wire.
    const defaultAsset = (
      requests[2].body.smart_objects as Array<{ asset: Record<string, unknown> }>
    )[0].asset;
    assert.ok(!("remove_background" in defaultAsset));

    // 2D render: the flag rides on the PRINT AREA, not adjustments/placement.
    const printArea = (
      requests[3].body.print_areas as Array<{
        remove_background?: boolean;
        adjustments: Record<string, unknown>;
        placement?: Record<string, unknown>;
      }>
    )[0];
    assert.equal(printArea.remove_background, true);
    assert.ok(!("remove_background" in printArea.adjustments));
    // This caller named no placement option at all, so there is no placement
    // on the wire to hide the flag in -- which is itself the stronger check.
    assert.equal(printArea.placement, undefined);
    const defaultPrintArea = (
      requests[4].body.print_areas as Array<Record<string, unknown>>
    )[0];
    assert.ok(!("remove_background" in defaultPrintArea));

    // A non-URL image source fails validation before any request is sent.
    const badUrl = await client.callTool({
      name: "remove_background",
      arguments: { image_url: "not-a-url" },
    });
    assert.equal(badUrl.isError, true);
    assert.equal(requests.length, 5);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("seam tools: the check is sync and projected, the fix is an async job read with get_job", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const requests: Array<{ path: string; body: unknown }> = [];
  const fixKeys: string[] = [];

  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/v1/check-seams") {
      return Response.json({
        success: true,
        data: {
          status: "visible_seam",
          seams: [{ side: "left_right", status: "visible_seam", ranges: [[10, 40]], score: 0.9 }],
          width: 1024,
          height: 1024,
          fixable: true,
          unfixable_reason: null,
          previous_fix: null,
          undocumented: "dropped",
        },
      });
    }
    if (path === "/api/v1/fix-seams") {
      fixKeys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
      return Response.json({ job_id: "job-seam", kind: "seam_fix", status: "queued" }, { status: 202 });
    }
    return Response.json({
      job_id: "job-seam",
      kind: "seam_fix",
      status: "succeeded",
      result_url: "https://cdn.example.com/result.png",
      alternative_url: null,
      result_status: "seamless",
      changes: "edges",
      stage: "finishing",
      undocumented: "dropped",
    });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  try {
    const check = text(
      await client.callTool({
        name: "check_seams",
        arguments: { image_url: "https://example.com/tile.png", crop_aspect: 1 },
      })
    );
    assert.deepEqual(check, {
      success: true,
      data: {
        status: "visible_seam",
        seams: [{ side: "left_right", status: "visible_seam", ranges: [[10, 40]] }],
        width: 1024,
        height: 1024,
        fixable: true,
        unfixable_reason: null,
        previous_fix: null,
      },
    });

    const accepted = text(
      await client.callTool({ name: "fix_seams", arguments: { image_url: "https://example.com/tile.png" } })
    );
    assert.equal(accepted.job_id, "job-seam");
    assert.equal(accepted.kind, "seam_fix");

    const job = text(await client.callTool({ name: "get_job", arguments: { job_id: "job-seam" } }));
    assert.equal(job.result_url, "https://cdn.example.com/result.png");
    assert.equal(job.alternative_url, null);
    assert.equal(job.result_status, "seamless");
    assert.equal(job.changes, "edges");
    assert.equal(job.stage, "finishing");
    assert.ok(!("undocumented" in job));

    // A crop is sent only when named; a shape that is not positive is refused
    // before any request.
    const bad = await client.callTool({
      name: "check_seams",
      arguments: { image_url: "https://example.com/tile.png", crop_aspect: 0 },
    });
    assert.equal(bad.isError, true);
    assert.deepEqual(
      requests.map((request) => [request.path, request.body]),
      [
        ["/api/v1/check-seams", { url: "https://example.com/tile.png", crop_aspect: 1 }],
        ["/api/v1/fix-seams", { url: "https://example.com/tile.png" }],
        ["/api/v1/jobs/job-seam", undefined],
      ]
    );

    // A paid submit always carries a key; the caller's own one makes a retry safe.
    await client.callTool({
      name: "fix_seams",
      arguments: { image_url: "https://example.com/tile.png", idempotency_key: "tile-42" },
    });
    assert.match(fixKeys[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(fixKeys[1], "tile-42");

    // Every tile parameter, on every tool, points at the check.
    const { tools } = await client.listTools();
    const tileDescriptions: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const properties = (node as { properties?: Record<string, { description?: string }> }).properties;
      if (properties?.tile) tileDescriptions.push(properties.tile.description ?? "");
      Object.values(node).forEach(walk);
    };
    tools.forEach((tool) => walk(tool.inputSchema));
    assert.ok(tileDescriptions.length >= 3);
    for (const description of tileDescriptions) {
      assert.ok(description.endsWith("Check the tile with check_seams first."), description);
    }
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("2D create is sync-default (201) and every 2D path is plural + black-box", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const quad = [[10, 20], [110, 20], [110, 120], [10, 120]];
  const box = { x: 10, y: 20, width: 100, height: 100 };
  const idempotencyKeys = new Set<string>();
  const renderBodies: Array<Record<string, unknown>> = [];
  const createBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (method === "POST" && url.endsWith("/api/v1/sudoai/2d-mockups")) {
      const body = JSON.parse(String(init?.body));
      createBodies.push(body);
      const headers = new Headers(init?.headers);
      const idempotencyKey = headers.get("Idempotency-Key") ?? "";
      if (body.is_async === true) {
        assert.equal(idempotencyKey, "catalog-import-42");
      } else {
        assert.match(idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      }
      assert.ok(!idempotencyKeys.has(idempotencyKey), "create calls must use unique idempotency keys");
      idempotencyKeys.add(idempotencyKey);

      // is_async=true -> 202 + job_id (poll path preserved).
      if (body.is_async === true) {
        return new Response(
          JSON.stringify({
            job_id: "job-async",
            kind: "2d_create",
            status: "queued",
            status_url: "/api/v1/jobs/job-async",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }

      // Unsuitable image -> BE rejects with an error body (credits refunded),
      // no async job in the sync-default flow.
      if (body.source_url.includes("unsuitable")) {
        return Response.json(
          { detail: "The image is not suitable for mockup generation." },
          { status: 422 }
        );
      }

      return Response.json(
        {
          data: {
            mockup_id: "mockup-123",
            name: body.name ?? null,
            status: "ready",
            customizable: true,
            source_width: 1200,
            source_height: 900,
            quads: [{ print_area_id: "area-1", points: quad }],
            surfaces: [{ surface_uuid: "surface-1", points: quad, bbox: box, coverage: "full" }],
          },
          success: true,
        },
        { status: 201 }
      );
    }

    if (method === "GET" && url.endsWith("/api/v1/sudoai/2d-mockups/mockup-123")) {
      return Response.json({
        data: {
          mockup_id: "mockup-123",
          status: "ready",
          customizable: true,
          source_width: 1200,
          source_height: 900,
          quads: [{ print_area_id: "area-1", points: quad }],
          surfaces: [{ surface_uuid: "surface-1", label: "pillow", points: quad, bbox: box }],
        },
        success: true,
      });
    }

    if (method === "GET" && new URL(url).pathname === "/api/v1/sudoai/2d-mockups") {
      assert.equal(new URL(url).searchParams.get("customizable_only"), "true");
      return Response.json({
        data: [{
          mockup_id: "mockup-123",
          status: "ready",
          customizable: true,
          print_areas: [{ print_area_id: "area-1", points: quad }],
        }],
        total: 1,
        limit: 20,
        offset: 0,
        success: true,
      });
    }

    if (method === "DELETE" && url.endsWith("/api/v1/photo-mockups/mockup-123/surfaces/surface-2")) {
      return Response.json({
        data: {
          mockup_id: "mockup-123",
          surfaces: [{ surface_uuid: "surface-1", label: "pillow", points: quad, bbox: box, coverage: "full" }],
          quads: [{ print_area_id: "area-1", points: quad }],
        },
        success: true,
      });
    }

    if (method === "POST" && url.endsWith("/api/v1/sudoai/2d-mockups/mockup-123/render")) {
      const body = JSON.parse(String(init?.body));
      renderBodies.push(body);
      // render carries the mockup id in the PATH, never in the body.
      assert.ok(!("mockup_uuid" in body), "render body must not carry mockup_uuid");
      assert.ok(
        body.print_areas[0].uuid === "area-1"
        || body.print_areas[0].surface_uuid === "surface-1"
      );
      assert.ok(!("mockup_uuid" in body.print_areas[0]));
      // is_async=true -> 202 + job_id (kind "2d_render"), poll path preserved.
      if (body.is_async === true) {
        return new Response(
          JSON.stringify({
            job_id: "render-job-async",
            kind: "2d_render",
            status: "queued",
            status_url: "/api/v1/jobs/render-job-async",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      return Response.json({
        data: {
          print_files: [{ export_path: "/renders/out.webp" }],
          render_uuid: "render-1",
        },
        success: true,
      });
    }

    if (method === "PUT" && url.endsWith("/api/v1/sudoai/2d-mockups/mockup-123/print-areas")) {
      const body = JSON.parse(String(init?.body));
      if (body.print_areas.length > 0) {
        assert.deepEqual(body.print_areas, [{ points: quad, name: "Front" }]);
      }
      return Response.json({
        data: {
          print_areas: body.print_areas.length === 0
            ? []
            : [{ print_area_id: "area-2", points: quad, name: "Front" }],
        },
        success: true,
      });
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    // Sync-default create returns the mockup directly (201), no poll.
    const createdResult = await client.callTool({
      name: "create_2d_mockup",
      arguments: {
        source_url: "https://example.com/product.jpg",
        name: "Product",
      },
    });
    const created = JSON.parse(
      (createdResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(created.mockup_id, "mockup-123");
    assert.equal(created.name, "Product");
    assert.equal(created.status, "ready");
    assert.equal(created.customizable, true);
    assert.equal(created.source_width, 1200);
    assert.deepEqual(created.print_areas, [{ print_area_id: "area-1", points: quad }]);
    // A surface says where it is, so a caller can see a surface that does not
    // match the product and delete it. The retired `coverage: "full"` the stub
    // still sends, the way a server one deploy behind would, does not reach
    // the caller: this reply is a whitelist, so a field we stopped publishing
    // cannot come back through a stale upstream.
    assert.deepEqual(created.surfaces, [
      { surface_uuid: "surface-1", label: null, points: quad, bbox: box },
    ]);
    assert.equal(createBodies.at(-1)?.print_areas, undefined);

    // Print areas sent with the create reach the body as they were written.
    await client.callTool({
      name: "create_2d_mockup",
      arguments: {
        source_url: "https://example.com/seeded.jpg",
        print_areas: [{ points: quad, name: "Front" }],
      },
    });
    assert.deepEqual(createBodies.at(-1)?.print_areas, [{ points: quad, name: "Front" }]);

    const detailsResult = await client.callTool({
      name: "get_2d_mockup",
      arguments: { mockup_id: "mockup-123" },
    });
    const details = JSON.parse(
      (detailsResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.deepEqual(details.data.print_areas, [{ print_area_id: "area-1", points: quad }]);
    assert.deepEqual(details.data.surfaces, [
      { surface_uuid: "surface-1", label: "pillow", points: quad, bbox: box },
    ]);
    assert.ok(!("quads" in details.data));

    const listResult = await client.callTool({
      name: "list_2d_mockups",
      arguments: { customizable_only: true },
    });
    const listing = JSON.parse(
      (listResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(listing.data[0].customizable, true);

    // Unsuitable image -> error body -> tool surfaces an error result.
    const rejectedResult = await client.callTool({
      name: "create_2d_mockup",
      arguments: { source_url: "https://example.com/unsuitable.jpg" },
    });
    assert.equal(rejectedResult.isError, true);
    const rejectedText = (rejectedResult.content as Array<{ type: "text"; text: string }>)[0].text;
    assert.match(rejectedText, /Invalid parameters/);
    assert.doesNotMatch(rejectedText, /not suitable for mockup generation/);

    const missingSource = await client.callTool({
      name: "create_2d_mockup",
      arguments: {},
    });
    assert.equal(missingSource.isError, true);

    // is_async=true still returns the job-accepted contract.
    const asyncResult = await client.callTool({
      name: "create_2d_mockup",
      arguments: {
        source_url: "https://example.com/async.jpg",
        idempotency_key: "catalog-import-42",
        is_async: true,
      },
    });
    const asyncJob = JSON.parse(
      (asyncResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(asyncJob.accepted, true);
    assert.equal(asyncJob.job_id, "job-async");
    assert.equal(asyncJob.status_url, "/api/v1/jobs/job-async");

    // render posts to the plural path with the id in the path + print_files/render_uuid back.
    const renderResult = await client.callTool({
      name: "render_2d_print_area",
      arguments: {
        mockup_uuid: "mockup-123",
        print_area_uuid: "area-1",
        artwork_url: "https://example.com/art.png",
      },
    });
    const rendered = JSON.parse(
      (renderResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(rendered.data.render_uuid, "render-1");
    assert.equal(rendered.data.print_files[0].export_path, "/renders/out.webp");

    await client.callTool({
      name: "render_2d_surface",
      arguments: {
        mockup_uuid: "mockup-123",
        surface_uuid: "surface-1",
        artwork_url: "https://example.com/art.png",
      },
    });
    assert.equal(
      (renderBodies.at(-1)?.print_areas as Array<Record<string, unknown>>)[0]?.surface_uuid,
      "surface-1"
    );
    assert.ok(
      !("uuid" in (renderBodies.at(-1)?.print_areas as Array<Record<string, unknown>>)[0])
    );
    // Naming two targets at once is no longer something a caller can express:
    // there is no tool that takes both fields. What is still refusable is
    // naming none, and each tool refuses that on its own behalf.
    assert.equal((await client.callTool({
      name: "render_2d_print_area",
      arguments: {
        mockup_uuid: "mockup-123",
        artwork_url: "https://example.com/art.png",
      },
    })).isError, true);
    assert.equal((await client.callTool({
      name: "render_2d_surface",
      arguments: {
        mockup_uuid: "mockup-123",
        artwork_url: "https://example.com/art.png",
      },
    })).isError, true);

    // render is_async=true returns the job-accepted contract (mirrors create).
    const asyncRenderResult = await client.callTool({
      name: "render_2d_print_area",
      arguments: {
        mockup_uuid: "mockup-123",
        print_area_uuid: "area-1",
        artwork_url: "https://example.com/art.png",
        is_async: true,
      },
    });
    const asyncRender = JSON.parse(
      (asyncRenderResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(asyncRender.accepted, true);
    assert.equal(asyncRender.job_id, "render-job-async");
    assert.equal(asyncRender.kind, "2d_render");
    assert.equal(asyncRender.status_url, "/api/v1/jobs/render-job-async");

    const updatedResult = await client.callTool({
      name: "update_2d_print_areas",
      arguments: { mockup_id: "mockup-123", print_areas: [{ points: quad, name: "Front" }] },
    });
    const updated = JSON.parse(
      (updatedResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(updated.data.print_areas[0].print_area_id, "area-2");
    assert.equal(updated.data.print_areas[0].name, "Front");

    const emptiedResult = await client.callTool({
      name: "update_2d_print_areas",
      arguments: { mockup_id: "mockup-123", print_areas: [] },
    });
    const emptied = JSON.parse(
      (emptiedResult.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.deepEqual(emptied.data.print_areas, []);

    // Deleting one surface hands back what the mockup has left, in the same
    // shape every other reply gives a surface.
    const surfaceDeleted = JSON.parse(
      ((await client.callTool({
        name: "delete_photo_mockup_surface",
        arguments: { mockup_id: "mockup-123", surface_uuid: "surface-2" },
      })).content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(surfaceDeleted.success, true);
    assert.equal(surfaceDeleted.data.mockup_id, "mockup-123");
    assert.equal(surfaceDeleted.data.deleted_surface_uuid, "surface-2");
    assert.deepEqual(surfaceDeleted.data.surfaces, [
      { surface_uuid: "surface-1", label: "pillow", points: quad, bbox: box },
    ]);
    assert.deepEqual(surfaceDeleted.data.print_areas, [{ print_area_id: "area-1", points: quad }]);

    // Four creates reached the POST (sync, seeded print areas, unsuitable,
    // async); missing source fails schema validation before any request.
    assert.equal(idempotencyKeys.size, 4);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("formatJobAccepted surfaces the async 202 job contract", () => {
  const out = JSON.parse(
    formatJobAccepted({
      job_id: "job-123",
      kind: "render",
      status: "queued",
      x_field_g: "value-g",
      x_field_f: "value-f",
    })
  );
  assert.equal(out.accepted, true);
  assert.equal(out.job_id, "job-123");
  assert.equal(out.kind, "render");
  assert.equal(out.status, "queued");
  assert.equal(out.status_url, "/api/v1/jobs/job-123");
  assert.ok(!("raw" in out));
  assert.ok(!("x_field_g" in out));
  assert.ok(!("x_field_f" in out));
});

test("job tools return only the documented outcome fields", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  globalThis.fetch = async () =>
    Response.json({
      job_id: "job-123",
      kind: "2d_render",
      status: "failed",
      error: {
        error_code: "ASSET_VALIDATION_FAILED",
        message: "One or more artwork inputs are invalid.",
      },
      x_field_g: "value-g",
      x_field_f: "value-f",
      x_field_a: "value-a",
    });
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const result = await client.callTool({
      name: "get_job",
      arguments: { job_id: "job-123" },
    });
    const job = JSON.parse(
      (result.content as Array<{ type: "text"; text: string }>)[0].text
    );
    assert.equal(job.error_code, "ASSET_VALIDATION_FAILED");
    assert.equal(job.error, "One or more artwork inputs are invalid.");
    assert.ok(!("x_field_g" in job));
    assert.ok(!("x_field_f" in job));
    assert.ok(!("x_field_a" in job));
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("job tools hand back a failed job's error reason and nothing else from its details", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const failedFix = (job_id: string, reason: string) => ({
    job_id,
    kind: "seam_fix",
    status: "failed",
    credits_charged: 0,
    error: {
      error_code: "TILE_NOT_FIXABLE",
      message: "This image could not be made into a seamless tile.",
      details: { reason, score: 0.42, attempts: 3 },
    },
  });
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/v1/jobs") {
      return Response.json({
        jobs: [
          failedFix("job-a", "no_clean_result"),
          failedFix("job-b", "some_other_reason"),
          { job_id: "job-c", kind: "seam_fix", status: "succeeded", error: { details: { reason: "not_a_pattern_tile" } } },
        ],
        next_cursor: null,
      });
    }
    return Response.json(failedFix("job-seam", "not_a_pattern_tile"));
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  try {
    const job = text(await client.callTool({ name: "get_job", arguments: { job_id: "job-seam" } }));
    assert.equal(job.error_code, "TILE_NOT_FIXABLE");
    assert.deepEqual(job.error_details, { reason: "not_a_pattern_tile" });
    assert.equal(job.credits_charged, 0);

    const waited = text(await client.callTool({ name: "wait_for_job", arguments: { job_id: "job-seam" } }));
    assert.deepEqual(waited.error_details, { reason: "not_a_pattern_tile" });

    // Only the reason travels out of the error's details, and only on a job
    // that actually failed. The score and the attempt count stay out.
    const { jobs } = text(await client.callTool({ name: "list_jobs", arguments: {} }));
    assert.deepEqual(
      jobs.map((listed: Record<string, unknown>) => listed.error_details),
      [{ reason: "no_clean_result" }, { reason: "some_other_reason" }, null]
    );

    const { tools } = await client.listTools();
    const fix = tools.find((tool) => tool.name === "fix_seams");
    assert.match(fix?.description ?? "", /TILE_NOT_FIXABLE carries error_details\.reason \(not_a_pattern_tile or no_clean_result\), and its credits are refunded\./);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("formatJobAccepted does NOT fall back to mockup_uuid for the job id", () => {
  // Every async submit endpoint returns job_id; a payload without one must not
  // borrow mockup_uuid as the id (the removed dead fallback).
  const out = JSON.parse(formatJobAccepted({ mockup_uuid: "mock-999", status: "queued" }));
  assert.equal(out.job_id, null);
  assert.equal(out.status_url, null);
});

test("isTerminalJob detects terminal statuses via the `status` field", () => {
  assert.equal(isTerminalJob({ status: "succeeded" }), true);
  assert.equal(isTerminalJob({ status: "failed" }), true);
  assert.equal(isTerminalJob({ status: "queued" }), false);
  assert.equal(isTerminalJob({ status: "running" }), false);
  assert.equal(isTerminalJob({}), false);
});

test("isTerminalJob ignores the legacy `state` key (the API returns `status`)", () => {
  // The poll endpoint (GET /api/v1/jobs/{id}) only ever returns `status`; a stray
  // legacy `state` key must not be read.
  assert.equal(isTerminalJob({ state: "succeeded" }), false);
  assert.deepEqual([...TERMINAL_JOB_STATUSES].sort(), ["failed", "succeeded"]);
});

// ---------------------------------------------------------------------------
// Client identity + tool-call log
// ---------------------------------------------------------------------------

/** The version npm publishes; the test build sits two levels below the package root. */
const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

interface ToolLogLine {
  event: string;
  ts: string;
  client: string;
  tool: string;
  duration_ms: number;
  ok: boolean;
  error_type?: string;
}

/** Capture what the server writes to stderr; only the tool-log lines are parsed. */
function captureStderr(): { raw: () => string; lines: () => ToolLogLine[]; restore: () => void } {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as unknown as typeof process.stderr.write;
  return {
    raw: () => chunks.join(""),
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line.startsWith('{"event":"mcp_tool_call"'))
        .map((line) => JSON.parse(line) as ToolLogLine),
    restore: () => {
      process.stderr.write = original;
    },
  };
}

test("every API request carries X-SudoMock-Client mcp-stdio/<version> and User-Agent SudoMock-MCP/<version> (stdio)", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const seen: Headers[] = [];

  globalThis.fetch = async (_input, init) => {
    seen.push(new Headers(init?.headers));
    return Response.json({ data: [], total: 0 });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    assert.match(PACKAGE_VERSION, /^\d+\.\d+\.\d+/);
    const expected = `mcp-stdio/${PACKAGE_VERSION}`;
    const expectedUa = `SudoMock-MCP/${PACKAGE_VERSION} (stdio)`;

    // The MCP handshake reports the same version the API sees.
    assert.equal(client.getServerVersion()?.version, PACKAGE_VERSION);

    await client.callTool({ name: "list_mockups", arguments: { limit: 1 } });
    await client.callTool({ name: "get_account", arguments: {} });

    assert.equal(seen.length, 2);
    for (const headers of seen) {
      assert.equal(headers.get("X-SudoMock-Client"), expected);
      assert.equal(headers.get("User-Agent"), expectedUa);
      assert.equal(headers.get("x-api-key"), "sm_test");
    }
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("each tool call writes one JSON line to stderr that names the tool and outcome, never the key", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  let nextStatus = 200;

  globalThis.fetch = async () => {
    if (nextStatus !== 200) return new Response("", { status: nextStatus });
    return Response.json({ data: [{ uuid: "m-1", name: "Tote bag" }], total: 1 });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test_secret_value";

  const stderr = captureStderr();
  const client = await connectClient();
  try {
    // Success.
    const okResult = await client.callTool({ name: "list_mockups", arguments: { limit: 1, name: "tote" } });
    assert.notEqual(okResult.isError, true);

    // API failure surfaces as a tool error and is logged with the HTTP status.
    nextStatus = 401;
    const failed = await client.callTool({ name: "get_account", arguments: {} });
    assert.equal(failed.isError, true);

    // A tool that reports its own error result (no API call) is logged as tool_error.
    const local = await client.callTool({
      name: "upload_local_file",
      arguments: { file_path: join(tmpdir(), "sudomock-does-not-exist.psd"), kind: "psd" },
    });
    assert.equal(local.isError, true);

    const lines = stderr.lines();
    assert.equal(lines.length, 3, `expected three log lines, got: ${stderr.raw()}`);

    const [ok, http, tool] = lines;
    assert.equal(ok.tool, "list_mockups");
    assert.equal(ok.ok, true);
    assert.equal(ok.error_type, undefined);
    assert.equal(ok.client, `mcp-stdio/${PACKAGE_VERSION}`);
    assert.equal(typeof ok.duration_ms, "number");
    assert.ok(ok.duration_ms >= 0);
    assert.ok(!Number.isNaN(Date.parse(ok.ts)));

    assert.equal(http.tool, "get_account");
    assert.equal(http.ok, false);
    assert.equal(http.error_type, "http_401");

    assert.equal(tool.tool, "upload_local_file");
    assert.equal(tool.ok, false);
    assert.equal(tool.error_type, "tool_error");

    // A log file is a retained channel: no key, no arguments, no response body.
    const raw = stderr.raw();
    assert.ok(!raw.includes("sm_test_secret_value"));
    assert.ok(!raw.includes("tote"));
    assert.ok(!raw.includes("Tote bag"));
    assert.ok(!raw.includes("m-1"));
    assert.ok(!raw.includes("sudomock-does-not-exist"));
  } finally {
    stderr.restore();
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("the signed upload PUT carries no API identity headers", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const dir = await mkdtemp(join(tmpdir(), "sudomock-client-header-"));
  const file = join(dir, "template.psd");
  await writeFile(file, Buffer.concat([Buffer.from("8BPS"), Buffer.alloc(60)]));
  const calls: Array<{ url: string; method: string; headers: Headers }> = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    if (url.endsWith("/api/v1/uploads/sign")) {
      return Response.json({
        data: { upload_url: "https://uploads.example/put?sig=abc", file_url: "https://files.example/template.psd" },
      });
    }
    return new Response(null, { status: 200 });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  try {
    const result = await client.callTool({ name: "upload_local_file", arguments: { file_path: file, kind: "psd" } });
    assert.notEqual(result.isError, true);

    const sign = calls.find((c) => c.url.endsWith("/api/v1/uploads/sign"));
    const put = calls.find((c) => c.method === "PUT");
    assert.ok(sign && put, "expected a sign request and a PUT");
    assert.equal(sign.headers.get("X-SudoMock-Client"), `mcp-stdio/${PACKAGE_VERSION}`);
    assert.equal(put.headers.get("X-SudoMock-Client"), null);
    assert.equal(put.headers.get("x-api-key"), null);
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
    await rm(dir, { recursive: true, force: true });
  }
});

test("folder tools: list is projected, create sends only what was given, move is all or nothing", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const calls: Array<{ path: string; query: string; body: unknown }> = [];

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({
      path: url.pathname,
      query: url.search,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.pathname === "/api/v1/folders" && (init?.method ?? "GET") === "GET") {
      return Response.json({
        success: true,
        data: {
          folders: [
            {
              uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
              name: "Frames",
              parent_uuid: null,
              folder_count: 1,
              psd_mockup_count: 12,
              photo_mockup_count: 4,
              created_at: "2026-11-08T10:00:00Z",
              updated_at: "2026-11-08T10:00:00Z",
              undocumented: "dropped",
            },
          ],
          total: 1,
          limit: 20,
          offset: 0,
        },
      });
    }
    if (url.pathname === "/api/v1/folders/move") {
      return Response.json({
        success: true,
        data: {
          target_folder_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
          moved_psd_mockups: 1,
          moved_photo_mockups: 0,
          moved_folders: 0,
          undocumented: "dropped",
        },
      });
    }
    return Response.json(
      {
        success: true,
        data: {
          uuid: "2f8b4a17-5c93-4e21-b7d0-61a3c8e5f920",
          name: "8x10",
          parent_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
          folder_count: 0,
          psd_mockup_count: 0,
          photo_mockup_count: 0,
          undocumented: "dropped",
        },
      },
      { status: 201 },
    );
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  try {
    const list = text(await client.callTool({ name: "list_folders", arguments: { parent_uuid: "root" } }));
    assert.equal(calls[0].path, "/api/v1/folders");
    assert.ok(calls[0].query.includes("parent_uuid=root"));
    assert.ok(calls[0].query.includes("limit=20"));
    assert.equal(list.data.total, 1);
    assert.equal(list.data.folders[0].psd_mockup_count, 12);
    assert.equal(list.data.folders[0].parent_uuid, null);
    assert.ok(!("undocumented" in list.data.folders[0]));

    text(await client.callTool({ name: "create_folder", arguments: { name: "8x10" } }));
    assert.deepEqual(calls[1].body, { name: "8x10" });

    const created = text(
      await client.callTool({
        name: "create_folder",
        arguments: { name: "8x10", parent_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061" },
      }),
    );
    assert.deepEqual(calls[2].body, {
      name: "8x10",
      parent_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
    });
    assert.equal(created.data.name, "8x10");
    assert.ok(!("undocumented" in created.data));

    const moved = text(
      await client.callTool({
        name: "move_to_folder",
        arguments: {
          target_folder_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
          psd_mockup_uuids: ["8f2c1d90-6b4e-4a37-9e55-0d1c7a3f21b8"],
        },
      }),
    );
    assert.deepEqual(calls[3].body, {
      target_folder_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
      psd_mockup_uuids: ["8f2c1d90-6b4e-4a37-9e55-0d1c7a3f21b8"],
      photo_mockup_uuids: [],
      folder_uuids: [],
    });
    assert.equal(moved.data.moved_psd_mockups, 1);
    assert.ok(!("undocumented" in moved.data));

    // No target means the top of the library, which the API reads as null.
    text(await client.callTool({ name: "move_to_folder", arguments: { folder_uuids: ["2f8b4a17-5c93-4e21-b7d0-61a3c8e5f920"] } }));
    assert.equal((calls[4].body as Record<string, unknown>).target_folder_uuid, null);

    const empty = await client.callTool({ name: "move_to_folder", arguments: {} });
    assert.equal(empty.isError, true);
    assert.equal(calls.length, 5, "an empty move is not sent to the API");
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("both mockup lists filter by folder_uuid and report where each mockup sits", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const queries: string[] = [];

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    queries.push(url.search);
    if (url.pathname === "/api/v1/mockups") {
      return Response.json({
        success: true,
        data: {
          mockups: [
            {
              uuid: "8f2c1d90-6b4e-4a37-9e55-0d1c7a3f21b8",
              name: "Oak frame 8x10",
              folder_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061",
            },
          ],
          total: 1,
          limit: 20,
          offset: 0,
        },
      });
    }
    return Response.json({
      success: true,
      data: [
        {
          mockup_id: "7d1e4c09-2a68-4f35-9b4e-3c0f8a2d6517",
          name: "Oak frame on a wall",
          folder_uuid: null,
          status: "ready",
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  try {
    const psd = text(
      await client.callTool({
        name: "list_mockups",
        arguments: { folder_uuid: "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061" },
      }),
    );
    assert.ok(queries[0].includes("folder_uuid=c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061"));
    assert.equal(psd.data.mockups[0].folder_uuid, "c4f1a7d2-3b85-4e60-9a1f-7d2c5e8b4061");

    const photo = text(await client.callTool({ name: "list_photo_mockups", arguments: { folder_uuid: "root" } }));
    assert.ok(queries[1].includes("folder_uuid=root"));
    assert.equal(photo.data[0].folder_uuid, null);

    // Left out, the filter never reaches the query string.
    text(await client.callTool({ name: "list_psd_mockups", arguments: {} }));
    assert.ok(!queries[2].includes("folder_uuid"));
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("render tools send image_size only when it is given", async () => {
  // The API answers an account by the size it was asked for: a trial account
  // that names none gets a render, one that names 2048 gets a refusal. A size
  // filled in here would turn every plain call into the second kind.
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const sent: Array<Record<string, unknown>> = [];

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body.export_options as Record<string, unknown>);
    return Response.json({ success: true, data: {} });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const art = "https://example.com/art.png";
  const calls: Array<[tool: string, args: Record<string, unknown>]> = [
    ["render_mockup", { mockup_uuid: "m1", smart_object_uuid: "s1", artwork_url: art }],
    ["render_psd_mockup", { mockup_uuid: "m1", smart_object_uuid: "s1", artwork_url: art }],
    ["render_2d_surface", { mockup_uuid: "p1", surface_uuid: "s1", artwork_url: art }],
    ["render_2d_print_area", { mockup_uuid: "p1", print_area_uuid: "a1", artwork_url: art }],
    ["render_photo_mockup", { mockup_id: "p1", print_area_uuid: "a1", artwork_url: art }],
    ["render_video", { mockup_uuid: "m1", smart_object_uuid: "s1", artwork_url: art }],
  ];

  const client = await connectClient();
  try {
    for (const [name, args] of calls) {
      sent.length = 0;
      const plain = await client.callTool({ name, arguments: args });
      assert.notEqual(plain.isError, true, `${name} refused a plain call`);
      assert.deepEqual(sent[0], { image_format: "webp", quality: 90 }, `${name} named a size nobody asked for`);

      sent.length = 0;
      await client.callTool({ name, arguments: { ...args, image_size: 1500 } });
      const named: Record<string, unknown> = sent[0];
      assert.equal(named.image_size, 1500, `${name} dropped the size it was given`);
    }
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("a render's warnings reach the agent on PSD and photo renders, and a render without any reads as before", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const trialLine = {
    code: "TRIAL_RENDER_LIMITS",
    message:
      "Your account is in trial: renders are watermarked and capped at 1024px. " +
      "Add a payment method to lift both: https://sudomock.com/dashboard/billing?action=payg-checkout",
  };
  let warnings: unknown;

  globalThis.fetch = async () =>
    Response.json({
      success: true,
      data: { render_uuid: "r1", print_files: [{ export_path: "https://cdn.sudomock.com/r.webp" }] },
      ...(warnings === undefined ? {} : { warnings }),
    });
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const art = "https://example.com/art.png";
  const client = await connectClient();
  const output = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  };
  try {
    warnings = [trialLine];
    const psd = await output("render_mockup", { mockup_uuid: "m1", smart_object_uuid: "s1", artwork_url: art });
    assert.deepEqual(psd.warnings, [trialLine]);
    for (const [name, args] of [
      ["render_2d_surface", { mockup_uuid: "p1", surface_uuid: "s1", artwork_url: art }],
      ["render_2d_print_area", { mockup_uuid: "p1", print_area_uuid: "a1", artwork_url: art }],
      ["render_photo_mockup", { mockup_id: "p1", print_area_uuid: "a1", artwork_url: art }],
    ] as Array<[string, Record<string, unknown>]>) {
      assert.deepEqual((await output(name, args)).warnings, [trialLine], `${name} dropped the render's warnings`);
    }

    // A queued render is read back as a job, and its warnings come with it.
    const job = await output("get_job", { job_id: "5f1c0b2a-7d43-4e9a-8c16-0b5d3f7a2e94" });
    assert.deepEqual(job.warnings, [trialLine]);

    warnings = undefined;
    const quiet = await output("render_2d_print_area", { mockup_uuid: "p1", print_area_uuid: "a1", artwork_url: art });
    assert.ok(!("warnings" in quiet));
    const quietJob = await output("get_job", { job_id: "5f1c0b2a-7d43-4e9a-8c16-0b5d3f7a2e94" });
    assert.ok(!("warnings" in quietJob));
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("a trial size refusal reaches the agent with its reason and remedy; any other 402 keeps the fixed line", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const reason = "Your account is in trial, so output is capped at 1024px.";
  const remedy =
    "Add a payment method to render at full width: " +
    "https://sudomock.com/dashboard/billing?action=payg-checkout. " +
    "Or lower image_size to 1024 or below to keep testing.";
  let answer: Record<string, unknown> = {};

  globalThis.fetch = async () => Response.json(answer, { status: 402 });
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const render = { mockup_uuid: "m1", smart_object_uuid: "s1", artwork_url: "https://example.com/art.png", image_size: 2048 };
  const client = await connectClient();
  const refusal = async () => {
    const result = await client.callTool({ name: "render_mockup", arguments: render });
    assert.equal(result.isError, true);
    return (result.content as Array<{ type: "text"; text: string }>)[0].text;
  };
  try {
    answer = {
      error_code: "OUTPUT_RESOLUTION_LIMIT",
      message: reason,
      detail: reason,
      details: { requested_width: 2048, limit: 1024, suggestion: remedy },
      success: false,
    };
    const sizeRefusal = await refusal();
    assert.ok(sizeRefusal.includes(`${reason} ${remedy}`), sizeRefusal);
    assert.ok(!sizeRefusal.includes("Insufficient credits"));

    answer = { error: "insufficient_credits", message: "You have used all 500 trial credits." };
    assert.ok((await refusal()).includes("Insufficient credits. Add credits and retry."));
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("search_ready_made_mockups reads the catalogue and points at the next step", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.SUDOMOCK_API_KEY;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname.endsWith("/library/templates")) {
      return Response.json({
        templates: [
          {
            slug: "accent-coffee-mug-11-15oz-mockup-5afc",
            title: "Accent Coffee Mug (11, 15oz) Mockup",
            category: "drinkware",
            mockup_count: 9,
            mockups: [
              {
                name: "Lifestyle Scene",
                view: "lifestyle-scene",
                source_url: "https://assets.example.invalid/a.png",
              },
            ],
          },
        ],
        total_templates: 12,
        total_mockups: 97,
        page: 1,
        limit: 10,
        pages: 2,
      });
    }
    return Response.json({
      slug: "accent-coffee-mug-11-15oz-mockup-5afc",
      title: "Accent Coffee Mug (11, 15oz) Mockup",
      category: "drinkware",
      mockup_count: 9,
      long_description: "The scene described at length.",
      mockups: [],
    });
  };
  process.env.SUDOMOCK_API_KEY = "sm_test";

  const client = await connectClient();
  const read = (result: Awaited<ReturnType<Client["callTool"]>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0].text);
  try {
    const page = read(
      await client.callTool({
        name: "search_ready_made_mockups",
        arguments: { search: "coffee mug", category: "drinkware", tag: "coffee-mug-mockup", limit: 10 },
      })
    );
    assert.equal(page.total_mockups, 97);
    assert.equal(page.templates[0].mockups[0].source_url, "https://assets.example.invalid/a.png");
    assert.match(page.next_step, /create_photo_mockup/);

    // The tag filter travels under the name the API reads, and the free text
    // and the facets travel beside it.
    const listed = new URLSearchParams(calls[0].split("?")[1]);
    assert.equal(listed.get("search"), "coffee mug");
    assert.equal(listed.get("category"), "drinkware");
    assert.equal(listed.get("tags"), "coffee-mug-mockup");
    assert.equal(listed.get("limit"), "10");
    assert.equal(listed.get("page"), "1");

    // A slug reads ONE template instead of searching, on its own path.
    const one = read(
      await client.callTool({
        name: "search_ready_made_mockups",
        arguments: { slug: "accent-coffee-mug-11-15oz-mockup-5afc" },
      })
    );
    assert.equal(one.long_description, "The scene described at length.");
    assert.equal(
      calls[1],
      "/api/v1/library/templates/accent-coffee-mug-11-15oz-mockup-5afc"
    );

    // The one tool the account's own listing points at for the catalogue.
    const { tools } = await client.listTools();
    const own = tools.find((tool) => tool.name === "list_mockups");
    assert.match(own?.description ?? "", /use search_ready_made_mockups\.$/);
    const search = tools.find((tool) => tool.name === "search_ready_made_mockups");
    assert.match(search?.description ?? "", /^Find a ready-made product mockup \(t-shirt, mug, poster, tote, phone case and more\) when the user has no template of their own\./);
    assert.deepEqual(
      Object.keys(search?.inputSchema.properties ?? {}).sort(),
      ["category", "limit", "page", "product_type", "search", "slug", "tag"]
    );
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.SUDOMOCK_API_KEY;
    else process.env.SUDOMOCK_API_KEY = originalApiKey;
  }
});

test("image_size says longer side for photo and 2D renders, width for PSD renders", async () => {
  const client = await connectClient();
  try {
    const { tools } = await client.listTools();
    const sizeText = (name: string): string => {
      const props = (tools.find((t) => t.name === name)?.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      return props.image_size?.description ?? "";
    };
    for (const name of ["render_photo_mockup", "render_2d_mockup"]) {
      assert.match(sizeText(name), /longer side/, `${name} image_size must describe the longer side`);
      assert.doesNotMatch(sizeText(name), /Output width/, `${name} image_size must not say width`);
    }
    assert.match(sizeText("render_psd_mockup"), /Output width/);
  } finally {
    await client.close();
  }
});
