#!/usr/bin/env node

/**
 * SudoMock MCP Server
 *
 * Local stdio MCP server for Claude Desktop, Claude Code, Cursor, and VS Code.
 * Renders photorealistic product mockups from Photoshop PSD templates via the SudoMock API.
 *
 * Auth: SUDOMOCK_API_KEY environment variable
 * Transport: stdio (local process)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { LIBRARY_SIZE } from "./library-size.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE_URL = "https://api.sudomock.com";
const DEFAULT_TIMEOUT = 30_000;
const RENDER_TIMEOUT = 120_000;
const PACKAGE_NAME = "@sudomock/mcp";
const PACKAGE_VERSION = readPackageVersion();
// How this process introduces itself to the API, sent as both User-Agent and
// X-SudoMock-Client. The version comes from package.json so it cannot drift
// from what npm published.
const CLIENT_ID = `mcp-stdio/${PACKAGE_VERSION}`;
// User-Agent keeps the SudoMock-MCP/ prefix: the API attributes stdio renders by that
// prefix (source=stdio_mcp). The version travels in X-SudoMock-Client.
const USER_AGENT = `SudoMock-MCP/${PACKAGE_VERSION} (stdio)`;
function getApiKey(): string {
  const key = process.env.SUDOMOCK_API_KEY;
  if (!key) {
    throw new Error(
      "SUDOMOCK_API_KEY environment variable is not set. " +
        "Get your API key at https://sudomock.com/dashboard/api-keys"
    );
  }
  return key;
}

/**
 * Version of the package this file ships in, read from its package.json.
 *
 * The compiled file lives at dist/index.js in the published package and at
 * .test-build/src/index.js under the test build, so the search climbs from the
 * module's own directory until it meets a package.json that names this package.
 */
function readPackageVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth++) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (parsed.name === PACKAGE_NAME && typeof parsed.version === "string") {
        return parsed.version;
      }
    } catch {
      // No package.json at this level; keep climbing.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "0.0.0";
}

// ---------------------------------------------------------------------------
// HTTP helpers (native fetch)
// ---------------------------------------------------------------------------

/** A failed API request, tagged with a short kind for the tool-call log. */
class ApiRequestError extends Error {
  readonly kind: string;

  constructor(message: string, kind: string) {
    super(message);
    this.name = "ApiRequestError";
    this.kind = kind;
  }
}

interface RequestOptions {
  method: string;
  path: string;
  params?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  timeout?: number;
  /** Hand on the API's own refusal (error_code, message, payment_url) instead of the fixed line. */
  handOnRefusal?: boolean;
}

async function apiRequest({ method, path, params, body, headers: extraHeaders, timeout = DEFAULT_TIMEOUT, handOnRefusal = false }: RequestOptions): Promise<unknown> {
  const apiKey = getApiKey();

  let url = `${BASE_URL}${path}`;
  if (params) {
    const searchParams = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        searchParams.set(k, String(v));
      }
    }
    const qs = searchParams.toString();
    if (qs) url += `?${qs}`;
  }

  const headers: Record<string, string> = {
    "x-api-key": apiKey,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    "X-SudoMock-Client": CLIENT_ID,
    ...extraHeaders,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch {
      throw controller.signal.aborted
        ? new ApiRequestError("SudoMock request timed out. Retry the request.", "timeout")
        : new ApiRequestError("Unable to reach SudoMock. Check your connection and retry.", "network");
    }

    if (!resp.ok) {
      const errorMap: Record<number, string> = {
        401: `Invalid API key. Check your key at https://sudomock.com/dashboard/api-keys`,
        402: `Insufficient credits. Add credits and retry.`,
        403: `Access denied. Check that your API key can access this item.`,
        404: `Requested item was not found.`,
        409: `Request conflicts with the item's current state. Refresh it and retry.`,
        422: `Invalid parameters. Check the tool arguments and retry.`,
        429: `Rate limit exceeded. Wait and retry.`,
        500: `SudoMock server error. Try again in a moment.`,
      };

      const refusal = handOnRefusal
        ? await apiRefusal(resp)
        : resp.status === 402
          ? await outputSizeRefusal(resp)
          : null;
      throw new ApiRequestError(
        refusal ?? errorMap[resp.status] ?? `SudoMock request failed (${resp.status}).`,
        `http_${resp.status}`
      );
    }

    // 204 No Content
    if (resp.status === 204) {
      return { success: true };
    }

    try {
      return await resp.json();
    } catch {
      throw new ApiRequestError("SudoMock returned an unreadable response. Try again.", "bad_response");
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Async job helpers
// ---------------------------------------------------------------------------

/**
 * A queued (202 Accepted) async submission carries a job_id + status_url.
 * Surface that contract plainly so an agent knows to poll instead of hunting
 * for a result_url that does not exist yet. Every async submit endpoint
 * (/renders, /psd/upload, /renders/video, /fix-seams) returns `job_id` in its
 * 202 body.
 */
export function formatJobAccepted(result: unknown): string {
  const r = (result ?? {}) as Record<string, unknown>;
  const jobId = r.job_id ?? null;
  const statusUrl = r.status_url ?? (jobId ? `/api/v1/jobs/${jobId}` : null);
  const summary = {
    accepted: true,
    job_id: jobId,
    kind: r.kind ?? null,
    status: r.status ?? "queued",
    status_url: statusUrl,
    next_step:
      "Poll get_job with this job_id, or call wait_for_job to block until it finishes.",
    estimated_credits: r.estimated_credits ?? null,
    outcome_tier: r.outcome_tier ?? null,
  };
  return JSON.stringify(summary, null, 2);
}

export const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed"]);

/** GET /api/v1/jobs/{job_id} -- owner-scoped job status snapshot. */
async function getJob(jobId: string, timeout = DEFAULT_TIMEOUT): Promise<Record<string, unknown>> {
  const result = (await apiRequest({
    method: "GET",
    path: `/api/v1/jobs/${jobId}`,
    timeout,
  })) as Record<string, unknown>;
  return publicJob(result);
}

// image_size only when the caller named one, so the API's own default applies:
// a size filled in here would reach the API as one the caller asked for.
function sentImageSize(size: number | "original" | undefined): { image_size?: number | "original" } {
  return size === undefined ? {} : { image_size: size };
}

// A trial account that asks for more than its output width has credits, so the
// fixed 402 line is wrong for it. The API answers with the reason and the
// remedy; those two sentences are handed on. Every other 402 keeps the fixed line.
async function outputSizeRefusal(resp: Response): Promise<string | null> {
  try {
    const body = (await resp.json()) as Record<string, unknown>;
    if (body?.error_code !== "OUTPUT_RESOLUTION_LIMIT") return null;
    const details = (body.details ?? {}) as Record<string, unknown>;
    const sentences = [publicText(body.message), publicText(details.suggestion)].filter(Boolean);
    return sentences.length ? sentences.join(" ") : null;
  } catch {
    return null;
  }
}

// An Image to PSD refusal names its own cause and remedy, and a payment refusal
// carries the page where the order can still be paid. The fixed lines would
// tell an account with no card on file to "add credits", which pays for
// nothing here, so the API's words are handed on. A body with no error_code
// and no field errors falls back to the fixed line.
async function apiRefusal(resp: Response): Promise<string | null> {
  let body: Record<string, unknown>;
  try {
    body = asRecord(await resp.json());
  } catch {
    return null;
  }
  const code = publicCode(body.error_code);
  const fields = (Array.isArray(body.errors) ? body.errors : [])
    .map((entry) => {
      const error = asRecord(entry);
      const message = publicText(error.message);
      return message ? `${publicText(error.field, "request")}: ${message}` : null;
    })
    .filter((line): line is string => line !== null);
  if (!code && !fields.length) return null;

  const message = publicText(body.message) ?? publicText(body.detail) ?? "";
  const said = [message, ...fields].filter(Boolean).join(" ") + (code ? ` (error_code ${code})` : "");
  if (resp.status !== 402) return said;

  const paymentUrl = publicText(body.payment_url);
  return paymentUrl
    ? `Not charged. ${said}\nNothing is paid until the user pays on the payment page. Give them this link:\n${paymentUrl}`
    : `Not charged. ${said}`;
}

/**
 * The text the API sent, or the fallback when it sent none.
 *
 * The field is typed as a string but arrives from JSON, where it can be an
 * object, an array or null. Anything that is not a non-empty string becomes
 * the fallback, so the model reading this tool's answer never meets a message
 * of the wrong type.
 */
function publicText(value: unknown, fallback: string | null = null): string | null {
  return typeof value === "string" && value ? value : fallback;
}

/** The error code the API sent, or null when it sent none. */
function publicCode(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function publicWarnings(value: unknown, fallback: string): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.map((warning) => {
        const advisory = (warning ?? {}) as Record<string, unknown>;
        return {
          code: publicCode(advisory.code) ?? "RENDER_WARNING",
          message: publicText(advisory.message, fallback),
        };
      })
    : [];
}

// The one detail a failed job's error hands back: its reason, such as why a
// seam fix could not produce a tile (not_a_pattern_tile or no_clean_result).
// Every other key of the error's details stays out.
function publicErrorDetails(error: Record<string, unknown> | null): Record<string, unknown> | null {
  const details =
    error?.details && typeof error.details === "object"
      ? (error.details as Record<string, unknown>)
      : null;
  const reason = publicText(details?.reason);
  return reason ? { reason } : null;
}

function publicJob(result: unknown): Record<string, unknown> {
  const job = (result ?? {}) as Record<string, unknown>;
  const nestedError =
    job.error && typeof job.error === "object"
      ? (job.error as Record<string, unknown>)
      : null;
  const failed = job.status === "failed";
  const jobWarnings = publicWarnings(job.warnings, "The render completed with an advisory.");
  const payg =
    job.payg && typeof job.payg === "object"
      ? {
          credits: (job.payg as Record<string, unknown>).credits ?? null,
          unit_price: (job.payg as Record<string, unknown>).unit_price ?? null,
          cost: (job.payg as Record<string, unknown>).cost ?? null,
        }
      : job.payg === null
        ? null
        : undefined;
  return {
    job_id: job.job_id ?? null,
    kind: job.kind ?? null,
    status: job.status ?? null,
    status_url: job.status_url ?? null,
    result_url: job.result_url ?? null,
    mockup_uuid: job.mockup_uuid ?? null,
    error: failed
      ? publicText(
          nestedError?.message ?? job.error ?? job.message,
          "Processing failed. Retry or contact support with the job ID.",
        )
      : null,
    error_code: publicCode(nestedError?.error_code ?? job.error_code),
    error_details: failed ? publicErrorDetails(nestedError) : null,
    credits_charged: job.credits_charged ?? null,
    payg,
    created_at: job.created_at ?? null,
    updated_at: job.updated_at ?? null,
    estimated_credits: job.estimated_credits ?? null,
    outcome_tier: job.outcome_tier ?? null,
    duration_seconds: job.duration_seconds ?? null,
    audio: job.audio ?? null,
    mockup_name: job.mockup_name ?? null,
    poster_url: job.poster_url ?? null,
    // Seam fix jobs: the second repaired tile, the seam check of the result,
    // how much of the tile changed, and how far along the job is.
    alternative_url: job.alternative_url ?? null,
    result_status: job.result_status ?? null,
    changes: job.changes ?? null,
    stage: job.stage ?? null,
    // The finished render's advisories, on a job that has any.
    ...(jobWarnings.length ? { warnings: jobWarnings } : {}),
  };
}

function publicWebhookDelivery(result: unknown): Record<string, unknown> {
  const delivery = (result ?? {}) as Record<string, unknown>;
  return {
    id: delivery.id ?? null,
    endpoint_id: delivery.endpoint_id ?? null,
    job_id: delivery.job_id ?? null,
    event_type: delivery.event_type ?? null,
    status: delivery.status ?? null,
    http_status: delivery.http_status ?? null,
    attempt: delivery.attempt ?? 0,
    last_error: publicText(
      delivery.last_error,
      delivery.last_error
        ? "Delivery failed. Retry it or contact support with the delivery ID."
        : null,
    ),
    created_at: delivery.created_at ?? null,
    updated_at: delivery.updated_at ?? null,
  };
}

function publicRenderResult(result: unknown): Record<string, unknown> {
  const envelope = (result ?? {}) as Record<string, unknown>;
  const data =
    envelope.data && typeof envelope.data === "object"
      ? (envelope.data as Record<string, unknown>)
      : envelope;
  const warnings = publicWarnings(
    envelope.warnings,
    "The render completed with an advisory.",
  );
  return {
    success: envelope.success !== false,
    data: {
      print_files: Array.isArray(data.print_files)
        ? data.print_files.map((file) => {
            const value = file as Record<string, unknown>;
            return {
              export_path: value.export_path ?? null,
              smart_object_uuid: value.smart_object_uuid ?? null,
              render_uuid: value.render_uuid ?? null,
            };
          })
        : [],
      render_uuid: data.render_uuid ?? null,
    },
    warnings,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function publicSize(value: unknown): Record<string, unknown> {
  const size = asRecord(value);
  return { width: size.width ?? null, height: size.height ?? null };
}

function publicPosition(value: unknown): Record<string, unknown> {
  const position = asRecord(value);
  return {
    x: position.x ?? null,
    y: position.y ?? null,
    width: position.width ?? null,
    height: position.height ?? null,
  };
}

function publicSmartObject(value: unknown): Record<string, unknown> {
  const smartObject = asRecord(value);
  return {
    uuid: smartObject.uuid ?? null,
    name: smartObject.name ?? null,
    size: publicSize(smartObject.size),
    position: publicPosition(smartObject.position),
    print_area_presets: Array.isArray(smartObject.print_area_presets)
      ? smartObject.print_area_presets.map((rawPreset) => {
          const preset = asRecord(rawPreset);
          return {
            uuid: preset.uuid ?? null,
            name: preset.name ?? null,
            thumbnails: Array.isArray(preset.thumbnails)
              ? preset.thumbnails.map((rawThumbnail) => {
                  const thumbnail = asRecord(rawThumbnail);
                  return {
                    width: thumbnail.width ?? null,
                    url: thumbnail.url ?? null,
                  };
                })
              : [],
            size: publicSize(preset.size),
            position: publicPosition(preset.position),
          };
        })
      : [],
    layer_name: smartObject.layer_name ?? null,
    quad: smartObject.quad ?? null,
    blend_mode: smartObject.blend_mode ?? null,
    instance_count: smartObject.instance_count ?? null,
    ...(Array.isArray(smartObject.smart_objects) &&
      smartObject.smart_objects.length > 0
        ? { smart_objects: smartObject.smart_objects.map(publicSmartObject) }
        : {}),
    ...(Array.isArray(smartObject.text_layers) &&
      smartObject.text_layers.length > 0
        ? { text_layers: smartObject.text_layers.map(publicTextLayer) }
        : {}),
  };
}

function publicTextLayer(value: unknown): Record<string, unknown> {
  const layer = asRecord(value);
  return {
    uuid: layer.uuid ?? null,
    name: layer.name ?? null,
    text_content: layer.text_content ?? null,
    font_postscript_name: layer.font_postscript_name ?? null,
    font_size: layer.font_size ?? null,
    color: layer.color ?? null,
    font_available: layer.font_available ?? null,
    is_editable: layer.is_editable === true,
    segment_count: layer.segment_count ?? 1,
    segments: Array.isArray(layer.segments)
      ? layer.segments.map((rawSegment) => {
          const segment = asRecord(rawSegment);
          return {
            index: segment.index ?? null,
            text: segment.text ?? null,
            font_postscript_name: segment.font_postscript_name ?? null,
            font_size: segment.font_size ?? null,
            color: segment.color ?? null,
          };
        })
      : layer.segments ?? null,
    visible: layer.visible ?? null,
    has_stroke_effect: layer.has_stroke_effect === true,
    stroke_count: layer.stroke_count ?? 0,
    has_color_overlay: layer.has_color_overlay === true,
    has_clipped_artwork: layer.has_clipped_artwork ?? null,
    suggested_edit_together: layer.suggested_edit_together ?? null,
  };
}

function publicMockupData(value: unknown): Record<string, unknown> {
  const mockup = asRecord(value);
  return {
    uuid: mockup.uuid ?? null,
    name: mockup.name ?? null,
    folder_uuid: mockup.folder_uuid ?? null,
    thumbnail: mockup.thumbnail ?? null,
    width: mockup.width ?? null,
    height: mockup.height ?? null,
    smart_objects: Array.isArray(mockup.smart_objects)
      ? mockup.smart_objects.map(publicSmartObject)
      : [],
    text_layers: Array.isArray(mockup.text_layers)
      ? mockup.text_layers.map(publicTextLayer)
      : [],
    thumbnails: Array.isArray(mockup.thumbnails)
      ? mockup.thumbnails.map((rawThumbnail) => {
          const thumbnail = asRecord(rawThumbnail);
          return {
            width: thumbnail.width ?? null,
            url: thumbnail.url ?? null,
          };
        })
      : [],
    ...(Array.isArray(mockup.warnings)
      ? {
          warnings: publicWarnings(
            mockup.warnings,
            "The mockup completed with an advisory.",
          ),
        }
      : {}),
  };
}

/** One node of a template's layer tree, with the fields the API publishes for it. */
function publicLayer(value: unknown): Record<string, unknown> {
  const layer = asRecord(value);
  return {
    uuid: layer.uuid ?? null,
    name: layer.name ?? null,
    kind: layer.kind ?? null,
    visible: layer.visible ?? null,
    children: Array.isArray(layer.children) ? layer.children.map(publicLayer) : [],
  };
}

function publicMockupResult(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  return {
    success: envelope.success !== false,
    data: publicMockupData(envelope.data ?? result),
    ...(Array.isArray(envelope.warnings)
      ? {
          warnings: publicWarnings(
            envelope.warnings,
            "The mockup completed with an advisory.",
          ),
        }
      : {}),
  };
}

function publicMockupList(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const rawData = envelope.data;
  const data = asRecord(rawData);
  const mockups = Array.isArray(data.mockups)
    ? data.mockups
    : Array.isArray(rawData)
      ? rawData
      : [];
  return {
    success: envelope.success !== false,
    data: {
      mockups: mockups.map(publicMockupData),
      total: data.total ?? envelope.total ?? mockups.length,
      limit: data.limit ?? envelope.limit ?? mockups.length,
      offset: data.offset ?? envelope.offset ?? 0,
    },
  };
}

/** One folder, and how much it holds directly. */
function publicFolder(value: unknown): Record<string, unknown> {
  const folder = asRecord(value);
  return {
    uuid: folder.uuid ?? null,
    name: folder.name ?? null,
    parent_uuid: folder.parent_uuid ?? null,
    folder_count: folder.folder_count ?? 0,
    psd_mockup_count: folder.psd_mockup_count ?? 0,
    photo_mockup_count: folder.photo_mockup_count ?? 0,
    created_at: folder.created_at ?? null,
    updated_at: folder.updated_at ?? null,
  };
}

function publicFolderResult(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  return {
    success: envelope.success !== false,
    data: publicFolder(envelope.data ?? result),
  };
}

function publicFolderList(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data);
  const folders = Array.isArray(data.folders) ? data.folders : [];
  return {
    success: envelope.success !== false,
    data: {
      folders: folders.map(publicFolder),
      total: data.total ?? folders.length,
      limit: data.limit ?? folders.length,
      offset: data.offset ?? 0,
    },
  };
}

function publicFolderMove(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  return {
    success: envelope.success !== false,
    data: {
      target_folder_uuid: data.target_folder_uuid ?? null,
      moved_psd_mockups: data.moved_psd_mockups ?? 0,
      moved_photo_mockups: data.moved_photo_mockups ?? 0,
      moved_folders: data.moved_folders ?? 0,
    },
  };
}

function publicBackgroundRemoval(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  return {
    success: envelope.success !== false,
    data: {
      url: data.url ?? null,
      width: data.width ?? null,
      height: data.height ?? null,
      credits_charged: data.credits_charged ?? null,
    },
  };
}

function publicSeamCheck(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  const previousFix = asRecord(data.previous_fix);
  return {
    success: envelope.success !== false,
    data: {
      status: data.status ?? null,
      seams: Array.isArray(data.seams)
        ? data.seams.map((rawSeam) => {
            const seam = asRecord(rawSeam);
            return {
              side: seam.side ?? null,
              status: seam.status ?? null,
              ranges: Array.isArray(seam.ranges) ? seam.ranges : [],
            };
          })
        : [],
      width: data.width ?? null,
      height: data.height ?? null,
      fixable: data.fixable === true,
      unfixable_reason: data.unfixable_reason ?? null,
      previous_fix: data.previous_fix
        ? {
            job_id: previousFix.job_id ?? null,
            result_url: previousFix.result_url ?? null,
            alternative_url: previousFix.alternative_url ?? null,
          }
        : null,
    },
  };
}

function publicPrintArea(value: unknown): Record<string, unknown> {
  const area = asRecord(value);
  return {
    print_area_id: area.print_area_id ?? null,
    points: Array.isArray(area.points) ? area.points : [],
    ...(area.sort_order !== undefined ? { sort_order: area.sort_order } : {}),
    ...(area.name !== undefined ? { name: area.name } : {}),
  };
}

/** A surface's bounding box in source-image pixels, or null when there is none. */
function publicSurfaceBox(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const box = asRecord(value);
  return {
    x: box.x ?? null,
    y: box.y ?? null,
    width: box.width ?? null,
    height: box.height ?? null,
  };
}

/**
 * One printable surface: one per printable product in the photo, or the main
 * wall of a room photo, with `label` naming what the surface is, such as
 * "wall" or "pillow", and `points` plus `bbox` saying where on the source
 * image it sits. The geometry travels because a caller who cannot see where a
 * surface is cannot tell a surface that matches the product from one that does
 * not, and so cannot correct the second with delete_photo_mockup_surface. The
 * fixed "coverage: full" that used to ride along named nothing the caller
 * could act on while reading exactly like a dial they could turn, so it is
 * still left out.
 */
function publicSurface(value: unknown): Record<string, unknown> {
  const surface = asRecord(value);
  return {
    surface_uuid: surface.surface_uuid ?? null,
    label: surface.label ?? null,
    points: Array.isArray(surface.points) ? surface.points : [],
    bbox: publicSurfaceBox(surface.bbox),
  };
}

function publicTwoDMockup(value: unknown): Record<string, unknown> {
  const mockup = asRecord(value);
  const areas = Array.isArray(mockup.print_areas)
    ? mockup.print_areas
    : Array.isArray(mockup.quads)
      ? mockup.quads
      : [];
  return {
    mockup_id: mockup.mockup_id ?? null,
    name: mockup.name ?? null,
    folder_uuid: mockup.folder_uuid ?? null,
    status: mockup.status ?? null,
    customizable: mockup.customizable === true,
    thumbnail_url: mockup.thumbnail_url ?? null,
    watermarked_source_url: mockup.watermarked_source_url ?? null,
    source_width: mockup.source_width ?? null,
    source_height: mockup.source_height ?? null,
    print_areas: areas.map(publicPrintArea),
    surfaces: Array.isArray(mockup.surfaces) ? mockup.surfaces.map(publicSurface) : [],
    version: mockup.version ?? null,
    created_at: mockup.created_at ?? null,
    updated_at: mockup.updated_at ?? null,
  };
}

function publicTwoDList(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const rows = Array.isArray(envelope.data) ? envelope.data : [];
  return {
    success: envelope.success !== false,
    data: rows.map(publicTwoDMockup),
    total: envelope.total ?? rows.length,
    limit: envelope.limit ?? rows.length,
    offset: envelope.offset ?? 0,
  };
}

function publicTwoDResult(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  return {
    success: envelope.success !== false,
    data: publicTwoDMockup(envelope.data ?? result),
  };
}

/** Read a numeric field, treating anything unusable as 0. */
function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Describe how an account is funded, in words, without ever emitting a bare
 * "0 / 0". Credits and balance are separate quantities: an allowance has a
 * denominator and reads as a fraction, a balance does not and must never be
 * expressed as a percentage.
 */
function fundingSummary(usage: Record<string, unknown>): string {
  const limit = asNumber(usage.credits_limit);
  const remaining = asNumber(usage.credits_remaining);
  const balance = asNumber(usage.prepaid_balance);
  const currency = usage.prepaid_balance_currency ?? "USD";

  const parts: string[] = [];
  if (limit > 0) {
    parts.push(`${remaining} of ${limit} credits left`);
  } else if (remaining > 0) {
    parts.push(`${remaining} credits left`);
  }
  if (balance > 0) {
    parts.push(`${balance.toFixed(2)} ${currency} balance`);
  }
  return parts.length > 0 ? parts.join(" and ") : "No credits or balance";
}

function publicAccount(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  const account = asRecord(data.account);
  const organization = asRecord(data.organization);
  const subscription = asRecord(data.subscription);
  const usage = asRecord(data.usage);
  const apiKey = asRecord(data.api_key);
  return {
    success: envelope.success !== false,
    data: {
      account: {
        uuid: account.uuid ?? null,
        email: account.email ?? null,
        name: account.name ?? null,
        created_at: account.created_at ?? null,
      },
      // The plan, the credits and the balance below belong to this
      // organization, not to the person: the API key is the organization's.
      organization: {
        id: organization.id ?? null,
        name: organization.name ?? null,
      },
      subscription: {
        plan: subscription.plan ?? null,
        tier: subscription.tier ?? null,
        status: subscription.status ?? null,
        current_period_end: subscription.current_period_end ?? null,
        cancel_at_period_end: subscription.cancel_at_period_end === true,
        billing_channel: subscription.billing_channel ?? null,
      },
      usage: {
        credits_used_this_month: usage.credits_used_this_month ?? null,
        credits_limit: usage.credits_limit ?? null,
        credits_remaining: usage.credits_remaining ?? null,
        billing_period_start: usage.billing_period_start ?? null,
        billing_period_end: usage.billing_period_end ?? null,
        // An account is funded either by a subscription allowance or by a
        // prepaid balance. The three credits_* fields above only describe the
        // allowance, so an account paying as it goes reports all three as 0
        // while being perfectly able to pay. A model reading only those told
        // the customer they were out of credits.
        prepaid_balance: asNumber(usage.prepaid_balance),
        prepaid_balance_currency: usage.prepaid_balance_currency ?? "USD",
        // Stated outright rather than left to be inferred: the consumer here is
        // a language model, and "0 credits" next to a positive balance is
        // exactly the pair it reads wrong.
        funding_summary: fundingSummary(usage),
      },
      api_key: {
        name: apiKey.name ?? null,
        created_at: apiKey.created_at ?? null,
        last_used_at: apiKey.last_used_at ?? null,
        total_requests: apiKey.total_requests ?? null,
      },
    },
  };
}

function publicWebhookEndpoint(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const endpoint = asRecord(envelope.data ?? result);
  return {
    id: endpoint.id ?? null,
    url: endpoint.url ?? null,
    secret: endpoint.secret ?? null,
    description: endpoint.description ?? null,
    event_types: Array.isArray(endpoint.event_types) ? endpoint.event_types : [],
    // Which spelling of the photo-mockup events this endpoint receives
    // ('legacy' or 'current'); the payload's kind follows the same pin.
    event_naming: endpoint.event_naming ?? null,
    enabled: endpoint.enabled === true,
    created_at: endpoint.created_at ?? null,
    updated_at: endpoint.updated_at ?? null,
  };
}

function publicWebhookAction(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  return {
    success: envelope.success !== false,
    job_id: data.job_id ?? null,
    delivery_id: data.delivery_id ?? null,
    status: data.status ?? null,
  };
}

function publicWebhookBulkReplay(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  return {
    success: envelope.success !== false,
    status: data.status ?? null,
    count: data.count ?? null,
  };
}

function publicFontList(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const rows = Array.isArray(envelope.data) ? envelope.data : [];
  const pagination = asRecord(envelope.pagination);
  return {
    success: envelope.success !== false,
    data: rows.map((row) => {
      const font = asRecord(row);
      return {
        uuid: font.uuid ?? null,
        family: font.family ?? null,
        subfamily: font.subfamily ?? null,
        postscript_name: font.postscript_name ?? null,
        category: font.category ?? null,
        license: font.license ?? null,
        is_premium: font.is_premium === true,
        is_system: font.is_system === true,
        preview_url: font.preview_url ?? null,
        file_url: font.file_url ?? null,
        created_at: font.created_at ?? null,
      };
    }),
    pagination: {
      page: pagination.page ?? null,
      per_page: pagination.per_page ?? null,
      total: pagination.total ?? rows.length,
    },
  };
}

function publicUploadTarget(result: unknown): Record<string, unknown> {
  const envelope = asRecord(result);
  const data = asRecord(envelope.data ?? result);
  return {
    success: envelope.success !== false,
    data: {
      upload_url: data.upload_url ?? null,
      file_url: data.file_url ?? null,
      method: data.method ?? null,
      expires_in: data.expires_in ?? null,
    },
  };
}

/**
 * A job is done when its status is terminal. The poll response (GET
 * /api/v1/jobs/{job_id}) always reports the job state in the `status` field.
 */
export function isTerminalJob(job: Record<string, unknown>): boolean {
  const status = typeof job.status === "string" ? job.status : "";
  return TERMINAL_JOB_STATUSES.has(status);
}

// ---------------------------------------------------------------------------
// Tool-call log (stderr)
// ---------------------------------------------------------------------------
//
// One JSON line per tool call. stdout is the MCP transport, so stderr is the
// only channel this process may write to; MCP hosts keep it in a log file. The
// line names the tool, how long it took and whether it succeeded. It carries no
// arguments, no API key and no response body: a log file is a retained channel.

interface ToolLogLine {
  event: "mcp_tool_call";
  ts: string;
  client: string;
  tool: string;
  duration_ms: number;
  ok: boolean;
  error_type?: string;
}

function errorType(error: unknown): string {
  if (error instanceof ApiRequestError) return error.kind;
  if (error instanceof Error) return error.name || "Error";
  return "unknown";
}

function writeToolLog(line: ToolLogLine): void {
  try {
    process.stderr.write(JSON.stringify(line) + "\n");
  } catch {
    // A closed stderr must not fail the tool call.
  }
}

type ToolCallbackLike = (...args: unknown[]) => unknown;

function withToolLog(tool: string, cb: ToolCallbackLike): ToolCallbackLike {
  return async (...args: unknown[]) => {
    const started = performance.now();
    const base = (): Omit<ToolLogLine, "ok"> => ({
      event: "mcp_tool_call",
      ts: new Date().toISOString(),
      client: CLIENT_ID,
      tool,
      duration_ms: Math.round(performance.now() - started),
    });
    try {
      const result = await cb(...args);
      const failed =
        typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
      writeToolLog(failed ? { ...base(), ok: false, error_type: "tool_error" } : { ...base(), ok: true });
      return result;
    } catch (error) {
      writeToolLog({ ...base(), ok: false, error_type: errorType(error) });
      throw error;
    }
  };
}

/**
 * What each tool was registered with, keyed by the name it was registered
 * under. Replaying an entry under a second name publishes the same tool twice
 * without a second copy of its handler or its input schema, which is how the
 * family spellings at the bottom of this file are added.
 */
const registrations = new Map<string, { method: "tool" | "registerTool"; args: unknown[] }>();

/**
 * Wraps every tool callback registered through `tool()` / `registerTool()` so
 * each call writes one log line, and records the registration on the way past.
 * Both SDK methods take the callback as their last argument; the registration
 * call sites below stay untouched and typed. The copy is taken before the
 * callback is wrapped, so a replay logs under the name it is replayed as
 * rather than under the name it was first registered with.
 */
function instrumentToolCalls(target: McpServer): void {
  for (const method of ["tool", "registerTool"] as const) {
    const original = target[method] as unknown as (...args: unknown[]) => unknown;
    const wrapped = (...args: unknown[]): unknown => {
      const last = args.length - 1;
      if (typeof args[0] === "string" && typeof args[last] === "function") {
        registrations.set(args[0], { method, args: [...args] });
        args[last] = withToolLog(args[0], args[last] as ToolCallbackLike);
      }
      return original.apply(target, args);
    };
    (target as unknown as Record<string, unknown>)[method] = wrapped;
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "SudoMock",
  version: PACKAGE_VERSION,
});
instrumentToolCalls(server);

// ---------------------------------------------------------------------------
// Tool 1: list_mockups
// ---------------------------------------------------------------------------

server.tool(
  "list_mockups",
  "List the mockup templates in your own account with UUIDs, names, and thumbnails. Use returned UUIDs with render_mockup or get_mockup_details. To find a ready-made mockup from SudoMock's free library instead, use search_ready_made_mockups.",
  {
    limit: z.number().min(1).max(100).default(20).describe("Results per page (1-100, default 20)"),
    offset: z.number().min(0).default(0).describe("Pagination offset (default 0)"),
    name: z.string().optional().describe("Filter by name (case-insensitive substring match)"),
    created_after: z.string().optional().describe("Only mockups created after this ISO 8601 timestamp"),
    created_before: z.string().optional().describe("Only mockups created before this ISO 8601 timestamp"),
    sort_by: z.enum(["created_at", "updated_at", "name"]).default("created_at").describe("Sort field"),
    sort_order: z.enum(["asc", "desc"]).default("desc").describe("Sort direction"),
    folder_uuid: z.string().optional().describe("Only mockups in this folder. Send `root` for the ones at the top of the library. Leave it out for every mockup, wherever it is."),
  },
  async ({ limit, offset, name, created_after, created_before, sort_by, sort_order, folder_uuid }) => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/mockups",
      params: { limit, offset, name, created_after, created_before, sort: sort_by, order: sort_order, folder_uuid },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicMockupList(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool 2: get_mockup_details
// ---------------------------------------------------------------------------

server.tool(
  "get_mockup_details",
  "Get full details of a mockup: smart object UUIDs, layer names, dimensions, positions, blend modes, and thumbnail URLs. A smart object whose contents hold smart objects or live text lists them in its own smart_objects and text_layers; fill any of them by UUID in the same render, like a top-level one. Set include_layers to true to also get data.layers: every layer of the template, nested the way Photoshop's Layers panel shows it and listed front-most first, each with uuid, name, kind, visible and children. An artboard has kind artboard; its own layers are listed right before it at the top level, not as its children. A smart object whose contents hold layers you can fill lists those layers as its children; copies of one smart object share their contents, which are listed under one copy. Layers hidden in the file are listed too, with visible false. Pass a layer's uuid in hidden_layers on render_mockup to leave that layer out of a render. Costs 0 credits.",
  {
    mockup_uuid: z.string().describe("The UUID of the mockup to inspect"),
    include_layers: z
      .boolean()
      .default(false)
      .describe("Also return every layer of the template in data.layers, with the uuids hidden_layers takes. Default false."),
  },
  async ({ mockup_uuid, include_layers }) => {
    const details = { method: "GET", path: `/api/v1/mockups/${mockup_uuid}` } as const;
    let output: Record<string, unknown>;
    if (!include_layers) {
      output = publicMockupResult(await apiRequest(details));
    } else {
      // The layer tree is a second read of the same template, so both run at once.
      const [result, tree] = await Promise.all([
        apiRequest(details),
        apiRequest({ method: "GET", path: `/api/v1/psd-mockups/${mockup_uuid}/layers` }),
      ]);
      output = publicMockupResult(result);
      const layers = asRecord(asRecord(tree).data).layers;
      (output.data as Record<string, unknown>).layers = Array.isArray(layers) ? layers.map(publicLayer) : [];
    }
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(output, null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool 3: update_mockup
// ---------------------------------------------------------------------------

server.tool(
  "update_mockup",
  "Rename a mockup template.",
  {
    mockup_uuid: z.string().describe("The UUID of the mockup to rename"),
    name: z.string().describe("New display name for the mockup"),
  },
  async ({ mockup_uuid, name }) => {
    const result = await apiRequest({
      method: "PATCH",
      path: `/api/v1/mockups/${mockup_uuid}`,
      body: { name },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicMockupResult(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool 4: delete_mockup
// ---------------------------------------------------------------------------

server.tool(
  "delete_mockup",
  "Permanently delete a mockup template. Cannot be undone.",
  {
    mockup_uuid: z.string().describe("The UUID of the mockup to delete"),
  },
  async ({ mockup_uuid }) => {
    await apiRequest({
      method: "DELETE",
      path: `/api/v1/mockups/${mockup_uuid}`,
    });
    return { content: [{ type: "text" as const, text: `Mockup ${mockup_uuid} deleted successfully.` }] };
  }
);

// ---------------------------------------------------------------------------
// Tool 5: render_mockup
// ---------------------------------------------------------------------------

// Every name the API takes for how artwork meets its area, on a smart object,
// on a photo mockup print area and on a video's still frame alike: 'fill',
// 'fit' and 'crop', and 'contain' and 'cover', the older names for 'fit' and
// 'crop', which it still accepts. A name is sent as given. On a smart object
// the default is 'fit', the API's own (since 2026-10-05), and the
// package sends it when fit is left out; on a print area nothing is sent and
// the API's own default applies.
const FIT_MODES = ["fill", "fit", "crop", "contain", "cover"] as const;
const SMART_OBJECT_FIT_HELP =
  "'fill' stretches the artwork to the bounds, 'fit' fits it inside keeping its proportions, 'crop' covers the area keeping its proportions and cuts the overflow. 'contain' and 'cover' are the older names for 'fit' and 'crop' and are still accepted. Default 'fit'.";

const smartObjectInputSchema = z
  .object({
    uuid: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .describe("UUID of the smart object layer"),
    asset: z
      .object({
        url: z.string().optional().describe("Public URL or data URL of the artwork image"),
        base64: z.string().optional().describe("Raw base64-encoded artwork bytes without a data URL prefix"),
        content_type: z
          .enum(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"])
          .optional()
          .describe("MIME type for base64 artwork; defaults to image/png"),
        fit: z
          .enum(FIT_MODES)
          .default("fit")
          .describe(`How the artwork meets the smart object area. ${SMART_OBJECT_FIT_HELP}`),
        size: z
          .object({
            width: z.number().min(1).optional().describe("Artwork width in pixels, at least 1. Fractions are accepted."),
            height: z.number().min(1).optional().describe("Artwork height in pixels, at least 1. Fractions are accepted."),
          })
          .optional()
          .describe("Optional custom artwork size"),
        position: z
          .object({
            top: z.number().optional().describe("Top offset in pixels. Fractions are accepted."),
            left: z.number().optional().describe("Left offset in pixels. Fractions are accepted."),
          })
          .optional()
          .describe("Optional custom artwork position"),
        rotate: z.number().min(-360).max(360).default(0).describe("Rotate artwork in degrees"),
        flip_horizontal: z.boolean().default(false).describe("Mirror artwork left-right"),
        flip_vertical: z.boolean().default(false).describe("Mirror artwork top-bottom"),
        remove_background: z
          .boolean()
          .optional()
          .describe("Remove the artwork's background before placing it. Adds 5 credits per artwork."),
        tile: z
          .boolean()
          .optional()
          .describe("Repeat the artwork as a pattern across the whole smart object. size is one tile, fit places the artwork inside each tile, and position sets where the grid starts. Requires size. Check the tile with check_seams first."),
        tile_spacing: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe("Gap between tiles as a percentage of the tile size, 0 to 100. The horizontal gap is that percent of the tile width, the vertical gap that percent of the tile height. Used only when tile is true."),
      })
      .refine((asset) => asset.url || asset.base64, "Provide asset.url or asset.base64")
      .optional(),
    color: z
      .object({
        hex: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .optional()
          .describe("Color overlay as a six-digit hex code, e.g. '#FF5733'. Send this or label."),
        label: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe("The name of a color saved on this mockup, e.g. 'blue jean', matched exactly. Send this instead of hex."),
        blending_mode: z.string().default("normal").describe("Blend mode for the color overlay"),
      })
      .refine((color) => (color.hex === undefined) !== (color.label === undefined), "Provide exactly one of color.hex or color.label")
      .optional(),
    adjustment_layers: z
      .object({
        brightness: z.number().int().min(-150).max(150).default(0),
        contrast: z.number().int().min(-100).max(100).default(0),
        opacity: z.number().int().min(0).max(100).default(100),
        saturation: z.number().int().min(-100).max(100).default(0),
        vibrance: z.number().int().min(-100).max(100).default(0),
        blur: z.number().min(0).max(100).default(0),
      })
      .optional()
      .describe("Optional artwork adjustments"),
  })
  .refine((smartObject) => smartObject.asset || smartObject.color, "Provide asset or color");

const textLayerInputSchema = z
  .object({
    uuid: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .describe("UUID from get_mockup_details text_layers"),
    text: z.string().min(1).max(500).optional().describe("Replacement text for a single-style layer"),
    segments: z
      .array(
        z.object({
          index: z.number().int().min(0).max(31).describe("Zero-based segment index"),
          text: z.string().min(1).max(200).describe("Replacement text for this segment"),
        })
      )
      .min(1)
      .max(32)
      .optional()
      .describe("Styled-segment replacements for a multi-style layer"),
    font: z.string().max(255).optional().describe("Font UUID or PostScript name for a single-style layer"),
    font_size: z.number().positive().max(2000).optional().describe("Font size in pixels at the mockup's native resolution"),
    color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional().describe("Text color as a six-digit hex code"),
    stroke_color: z
      .union([
        z.string().regex(/^#?[0-9a-fA-F]{6}$/),
        z.array(z.string().regex(/^#?[0-9a-fA-F]{6}$/).nullable()).min(1).max(8),
      ])
      .optional()
      .describe("One outline color, or up to eight front-to-back outline colors; null keeps an original color"),
    fit: z
      .enum(["shrink", "clip", "overflow"])
      .default("overflow")
      .describe("Long-text handling for single-style text; default overflow"),
    vertical_align: z
      .enum(["top", "bottom", "center"])
      .optional()
      .describe("Where text that fit 'shrink' scaled down sits in the original area: 'top' (the default), 'center' or 'bottom'. Single-style layers only."),
  })
  .superRefine((layer, ctx) => {
    if ((layer.text === undefined) === (layer.segments === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of text or segments",
      });
    }
    if (
      layer.segments &&
      (layer.font !== undefined ||
        layer.font_size !== undefined ||
        layer.color !== undefined ||
        layer.stroke_color !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "font, font_size, color, and stroke_color apply to single-style layers only",
      });
    }
    if (layer.segments && new Set(layer.segments.map((segment) => segment.index)).size !== layer.segments.length) {
      ctx.addIssue({ code: "custom", message: "Segment indexes must be unique" });
    }
  });

const LAYER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/;

/** One outline color, or up to eight front to back; null keeps an authored color. */
function outlineColors() {
  return z.union([
    z.string().regex(HEX_COLOR),
    z.array(z.string().regex(HEX_COLOR).nullable()).min(1).max(8),
  ]);
}

// One text layer and one group written as flat arguments: the names the hosted
// server publishes on render_mockup. They become a single text_layers entry and
// a single group_layers entry, built by the same rules the hosted server builds
// them with (singleTextLayer and singleGroupLayer below), so the same flat
// arguments put the same text_layers and group_layers entries on the wire from
// either server.
const SINGLE_LAYER_SHORTCUT = {
  text_layer_uuid: z
    .string()
    .regex(LAYER_UUID)
    .optional()
    .describe("UUID of one editable text layer from get_mockup_details text_layers. Send with text or text_segments; it becomes one text_layers entry, placed before any text_layers entries sent with it."),
  text: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe("Replacement text for the text_layer_uuid layer when it has one style (segment_count 1). Use text_segments for a styled layer."),
  text_segments: z
    .array(
      z.object({
        index: z.number().int().min(0).max(31).describe("Zero-based segment index"),
        text: z.string().min(1).max(200).describe("Replacement text for this segment"),
      })
    )
    .min(1)
    .max(32)
    .optional()
    .describe("For a styled text_layer_uuid layer (segment_count above 1): {index, text} entries. Listed segments are replaced, the rest keep their text, and each keeps its own styling. Used instead of text."),
  text_font: z.string().max(255).optional().describe("Font UUID or PostScript name from list_fonts. Single-style layers only. Omit to keep the layer's font."),
  text_font_size: z.number().positive().max(2000).optional().describe("Font size in pixels at the mockup's native resolution. Single-style layers only. Omit to keep the original size."),
  text_color: z.string().regex(HEX_COLOR).optional().describe("Text color as a six-digit hex code, e.g. '#1A1A1A'. Single-style layers only. Omit to keep the original color."),
  text_stroke_color: outlineColors()
    .optional()
    .describe("Colors for the text layer's own outlines: one hex code for the front outline, or up to eight front to back; null keeps an authored color. Single-style layers only."),
  text_fit: z
    .enum(["shrink", "clip", "overflow"])
    .optional()
    .describe("Optional handling for longer single-style text: 'overflow' keeps the designed size, 'shrink' scales it down to fit (point text to its width, box text to its box; text_font_size, when sent, is the largest size), and 'clip' cuts point text at the last character that fits. Box text always wraps in its box and shows the lines that fit. Omit for 'overflow'."),
  text_vertical_align: z
    .enum(["top", "bottom", "center"])
    .optional()
    .describe("Where text that text_fit 'shrink' scaled down sits in the original area: 'top' (the default), 'center' or 'bottom'. Single-style layers only."),
  group_layer_uuid: z
    .string()
    .regex(LAYER_UUID)
    .optional()
    .describe("UUID of an editable group layer from the mockup's group_layers. Send with group_stroke_color."),
  group_stroke_color: outlineColors()
    .optional()
    .describe("Colors for that group's outlines: one hex code for the front outline, or up to eight front to back; null keeps an authored color. The change affects everything inside the group."),
};

type SingleLayerShortcut = {
  text_layer_uuid?: string;
  text?: string;
  text_segments?: Array<{ index: number; text: string }>;
  text_font?: string;
  text_font_size?: number;
  text_color?: string;
  text_stroke_color?: string | Array<string | null>;
  text_fit?: string;
  text_vertical_align?: string;
  group_layer_uuid?: string;
  group_stroke_color?: string | Array<string | null>;
};

/**
 * The text_layers entry the flat text arguments describe, or undefined when
 * they describe none. The hosted server's rules, one for one: the entry needs a
 * layer UUID and either segments or text; segments win when both arrive and
 * then travel without styling, because each segment keeps its own; a styling
 * argument left out is left off the wire.
 */
function singleTextLayer(args: SingleLayerShortcut): Record<string, unknown> | undefined {
  if (!args.text_layer_uuid || (!args.text_segments && !args.text)) return undefined;
  const layer: Record<string, unknown> = { uuid: args.text_layer_uuid };
  if (args.text_segments) {
    layer.segments = args.text_segments;
    return layer;
  }
  layer.text = args.text;
  if (args.text_font) layer.font = args.text_font;
  if (args.text_font_size) layer.font_size = args.text_font_size;
  if (args.text_color) layer.color = args.text_color;
  if (args.text_stroke_color) layer.stroke_color = args.text_stroke_color;
  if (args.text_fit) layer.fit = args.text_fit;
  if (args.text_vertical_align) layer.vertical_align = args.text_vertical_align;
  return layer;
}

/** The group_layers entry the flat group arguments describe; both halves are needed. */
function singleGroupLayer(args: SingleLayerShortcut): Record<string, unknown> | undefined {
  if (!args.group_layer_uuid || args.group_stroke_color === undefined) return undefined;
  return { uuid: args.group_layer_uuid, stroke_color: args.group_stroke_color };
}

server.tool(
  "render_mockup",
  "Render one image from a PSD mockup (a Photoshop template) with new artwork, editable text, or both. Warp and perspective in the template are rendered too, and the same inputs return the same image. Name what to fill with any of these, alone or together: smart_object_uuid + artwork_url for one smart object, smart_objects entries ({uuid, asset or color}) for one or more, text_layers entries ({uuid, text or segments}), or text_layer_uuid + text for one text layer. Sent together they are combined into one render: the smart_object_uuid entry comes before the smart_objects entries, and the text_layer_uuid entry before the text_layers entries. Use text_fit when longer text should overflow, shrink to fit, or clip. A call that names nothing to render returns an error. To leave layers out of one render, pass their uuids in hidden_layers; get_psd_mockup with include_layers lists every layer with its uuid, including the layers inside a smart object's contents. Hiding a group hides every layer inside it, a layer clipped to a hidden layer is hidden with it, as in Photoshop, and a layer hidden inside a smart object's contents is hidden in every copy of that smart object. hidden_layers works on its own. A layer cannot be hidden and edited in the same call, and a smart object that receives artwork cannot have layers inside it hidden. Returns the rendered image URL. Costs 1 credit. Use list_psd_mockups and get_psd_mockup to find target UUIDs.",
  {
    mockup_uuid: z.string().describe("UUID of the mockup template (from list_mockups)"),
    smart_object_uuid: z.string().optional().describe("UUID of one smart object layer (from get_mockup_details). Send with artwork_url, or leave both out and use smart_objects or text_layers. With smart_objects, this entry comes first."),
    artwork_url: z.string().optional().describe("Public artwork URL for smart_object_uuid. Send the two together, or leave both out and use smart_objects or text_layers."),
    // An empty list is accepted and counts as not sent, as on the hosted
    // server: smart_objects: [] beside the single pair renders the pair.
    smart_objects: z
      .array(smartObjectInputSchema)
      .optional()
      .describe("Smart objects to fill, each with a uuid and asset or color. Works on its own; with smart_object_uuid these entries follow that one."),
    text_layers: z
      .array(textLayerInputSchema)
      .max(50)
      .optional()
      .describe("Text layer overrides from get_mockup_details, each with a uuid and exactly one of text or segments. Works on its own; with text_layer_uuid these entries follow that one."),
    // An empty list counts as not sent here too.
    hidden_layers: z
      .array(z.string().regex(LAYER_UUID))
      .max(50)
      .optional()
      .describe("Up to 50 layer UUIDs, from get_mockup_details with include_layers, to leave out of this render, including layers inside a smart object's contents. Hiding a group hides every layer inside it. Works on its own."),
    ...SINGLE_LAYER_SHORTCUT,
    fit: z
      .enum(FIT_MODES)
      .default("fit")
      .describe(`How the singular artwork_url meets its smart object area. ${SMART_OBJECT_FIT_HELP}`),
    image_format: z.enum(["webp", "png", "jpg"]).default("webp").describe("Output format"),
    image_size: z
      .union([z.number().min(100).max(10000), z.literal("original")])
      .optional()
      .describe("Output width in pixels (100-10000), or 'original' for the PSD's own size and resolution (its own width, and the resolution it was saved with unless dpi is set). Leave it out for the default: 2048, or 1024 while the account is in trial."),
    quality: z.number().min(1).max(100).default(90).describe("Compression quality for webp/jpg (default 90)"),
    dpi: z.number().int().min(72).max(2400).optional().describe("Print resolution metadata (72-2400). Does not change pixel size; use image_size. With image_size 'original' and no dpi, the file carries the PSD's own resolution. jpg/png recommended for widest print-tool compatibility."),
    rotate: z.number().min(-360).max(360).default(0).describe("Rotate artwork in degrees"),
    flip_horizontal: z.boolean().default(false).describe("Mirror artwork left-right"),
    flip_vertical: z.boolean().default(false).describe("Mirror artwork top-bottom"),
    remove_background: z.boolean().default(false).describe("Remove the artwork's background before placing it. Adds 5 credits per artwork."),
    color_hex: z.string().optional().describe("Optional color overlay hex code (e.g. '#FF5733')"),
    color_blend_mode: z.string().optional().describe("Blend mode for color overlay (e.g. 'multiply', 'screen', 'overlay')"),
    brightness: z.number().min(-150).max(150).default(0).describe("Brightness adjustment"),
    contrast: z.number().min(-100).max(100).default(0).describe("Contrast adjustment"),
    opacity: z.number().min(0).max(100).default(100).describe("Layer opacity percentage"),
    saturation: z.number().min(-100).max(100).default(0).describe("Saturation adjustment"),
    vibrance: z.number().min(-100).max(100).default(0).describe("Vibrance adjustment (-100 to 100)"),
    blur: z.number().min(0).max(100).default(0).describe("Softens the artwork, 0 for sharp to 100 for the strongest blur"),
    export_label: z.string().optional().describe("Optional label for file naming"),
    is_async: z
      .boolean()
      .default(false)
      .describe(
        "Queue the render instead of waiting for it. When true the API returns 202 with a job_id immediately (no result_url yet) -- poll with get_job, or call wait_for_job to block until it finishes. Use for long renders or when running many in parallel."
      ),
  },
  async (args) => {
    const hasSmartObjectUuid = args.smart_object_uuid !== undefined;
    const hasArtworkUrl = args.artwork_url !== undefined;
    if (hasSmartObjectUuid !== hasArtworkUrl) {
      throw new Error(
        "Provide smart_object_uuid and artwork_url together, or leave both out and use smart_objects or text_layers."
      );
    }
    const shortcutTextLayer = singleTextLayer(args);
    const shortcutGroupLayer = singleGroupLayer(args);
    // An empty list names nothing, so it counts as not sent.
    const listedSmartObjects = args.smart_objects ?? [];
    const listedTextLayers = args.text_layers ?? [];
    const hiddenLayers = args.hidden_layers ?? [];
    if (
      !listedSmartObjects.length &&
      !hasSmartObjectUuid &&
      !listedTextLayers.length &&
      !shortcutTextLayer &&
      !shortcutGroupLayer &&
      !hiddenLayers.length
    ) {
      throw new Error(
        "Nothing to render: provide smart_object_uuid with artwork_url, smart_objects, text_layers, text_layer_uuid with text or text_segments, group_layer_uuid with group_stroke_color, or hidden_layers."
      );
    }

    // The single pair and the lists are combined the way the hosted server
    // combines them: the single entry first, then every list entry as given.
    // An entry that names the same uuid twice reaches the API twice.
    const smartObjects: Array<Record<string, unknown>> = [];
    if (hasSmartObjectUuid && hasArtworkUrl) {
      const smartObject: Record<string, unknown> = {
        uuid: args.smart_object_uuid,
        asset: {
          url: args.artwork_url,
          fit: args.fit,
          rotate: args.rotate,
          flip_horizontal: args.flip_horizontal,
          flip_vertical: args.flip_vertical,
          ...(args.remove_background ? { remove_background: true } : {}),
        },
      };

      if (args.color_hex) {
        smartObject.color = {
          hex: args.color_hex,
          blending_mode: args.color_blend_mode ?? "normal",
        };
      }

      if (
        args.brightness ||
        args.contrast ||
        args.opacity !== 100 ||
        args.saturation ||
        args.vibrance ||
        args.blur
      ) {
        smartObject.adjustment_layers = {
          brightness: args.brightness,
          contrast: args.contrast,
          opacity: args.opacity,
          saturation: args.saturation,
          vibrance: args.vibrance,
          blur: args.blur,
        };
      }
      smartObjects.push(smartObject);
    }
    smartObjects.push(...listedSmartObjects);
    const textLayers: Array<Record<string, unknown>> = [
      ...(shortcutTextLayer ? [shortcutTextLayer] : []),
      ...listedTextLayers,
    ];

    const body: Record<string, unknown> = {
      mockup_uuid: args.mockup_uuid,
      export_options: {
        image_format: args.image_format,
        ...sentImageSize(args.image_size),
        quality: args.quality,
        ...(args.dpi !== undefined ? { dpi: args.dpi } : {}),
      },
    };
    if (smartObjects.length) body.smart_objects = smartObjects;
    if (textLayers.length) body.text_layers = textLayers;
    if (shortcutGroupLayer) body.group_layers = [shortcutGroupLayer];
    if (hiddenLayers.length) body.hidden_layers = hiddenLayers;

    if (args.export_label) {
      body.export_label = args.export_label;
    }

    if (args.is_async) {
      body.is_async = true;
    }

    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/renders",
      body,
      timeout: RENDER_TIMEOUT,
    });

    if (args.is_async) {
      return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(publicRenderResult(result), null, 2),
        },
      ],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool: remove_background
// ---------------------------------------------------------------------------

server.tool(
  "remove_background",
  "Remove the background from any image and return a transparent-PNG cutout with clean, production-ready edges. The returned URL is valid for 7 days and can be used as artwork_url during that window. Costs 5 credits per image; credits are refunded automatically if processing fails.",
  {
    image_url: z.string().url().describe("Public URL of the image (PNG/JPG/WebP) to process"),
  },
  async ({ image_url }) => {
    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/remove-background",
      body: { url: image_url },
      timeout: RENDER_TIMEOUT,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicBackgroundRemoval(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tools: check_seams, fix_seams
// ---------------------------------------------------------------------------

// The same image, cropped the same way, is what a fix repairs after a check
// looked at it, so both tools take one input.
function seamInput(action: "checked" | "fixed") {
  return {
    image_url: z.string().url().describe("Public URL of the pattern tile image (PNG/JPG/WebP)"),
    crop_aspect: z
      .number()
      .positive()
      .optional()
      .describe(
        `Width divided by height of one tile in the render that will use this image, e.g. 1 for square tiles. The image is cropped to that shape the same way fit 'crop' crops it, then ${action}. Omit to use the image as it is.`
      ),
  };
}

function seamBody(image_url: string, crop_aspect: number | undefined): Record<string, unknown> {
  return crop_aspect === undefined ? { url: image_url } : { url: image_url, crop_aspect };
}

server.tool(
  "check_seams",
  "Check whether a repeating pattern tile joins without a visible seam, before you render it with tile. Returns status: seamless, faint_seam or visible_seam. seams lists each side that does not join cleanly (left_right where the right edge meets the left, top_bottom where the bottom edge meets the top) with the pixel ranges along it. When status is visible_seam and fixable is true, suggest fix_seams; when fixable is false, unfixable_reason says why (transparent_edges or too_large). previous_fix holds your latest fix of the same image, if there is one, so it can be reused instead of fixed again. Synchronous. Costs 0 credits.",
  seamInput("checked"),
  async ({ image_url, crop_aspect }) => {
    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/check-seams",
      body: seamBody(image_url, crop_aspect),
      timeout: RENDER_TIMEOUT,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicSeamCheck(result), null, 2),
      }],
    };
  }
);

server.tool(
  "fix_seams",
  "Repair a repeating pattern tile so it repeats without a visible seam. Check the tile with check_seams first: a seamless tile needs no fix, and its previous_fix may already hold one. Always async: returns a job_id at once; read the result with get_job or wait_for_job. The finished job carries result_url, alternative_url (a second repaired version when one is available, otherwise null), result_status (the seam check of the result: seamless, faint_seam or visible_seam) and changes (edges when only the edges changed, whole_tile when the change reaches across the tile, rearranged when motifs were moved so none is cut). A tile with transparent edges, or one too large to fix, is refused without charge. A fix that fails with error_code TILE_NOT_FIXABLE carries error_details.reason (not_a_pattern_tile or no_clean_result), and its credits are refunded. Costs 60 credits; credits are refunded automatically if the fix fails.",
  {
    ...seamInput("fixed"),
    idempotency_key: z.string().min(1).max(255).optional().describe("Optional retry-stable key for this fix request"),
  },
  async ({ image_url, crop_aspect, idempotency_key }) => {
    let result;
    try {
      result = await apiRequest({
        method: "POST",
        path: "/api/v1/fix-seams",
        body: seamBody(image_url, crop_aspect),
        headers: { "Idempotency-Key": idempotency_key ?? randomUUID() },
        timeout: RENDER_TIMEOUT,
      });
    } catch (err) {
      // A 422 here is a tile that cannot be fixed, not a bad argument.
      if (err instanceof ApiRequestError && err.kind === "http_422") {
        throw new ApiRequestError(
          "This tile cannot be fixed; call check_seams to see unfixable_reason (transparent_edges or too_large).",
          err.kind
        );
      }
      throw err;
    }
    return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: list_fonts
// ---------------------------------------------------------------------------

server.tool(
  "list_fonts",
  "List fonts available for text layers: the shared system catalog plus any fonts you have uploaded. Filter by family name (search), by category (serif, sans-serif, display), or by scope ('all', 'system', or 'custom' for your uploads only); results are paginated (per_page up to 100). Use a font's uuid or postscript_name as the font of a text_layers entry when rendering with render_mockup. Costs 0 credits.",
  {
    search: z.string().optional().describe("Filter by family name (case-insensitive contains), e.g. 'sans'"),
    category: z.string().optional().describe("Filter by category, e.g. 'serif', 'sans-serif', 'display'"),
    scope: z
      .enum(["all", "system", "custom"])
      .default("all")
      .describe("Which fonts to return: 'all' (system fonts plus your uploads, the default), 'system', or 'custom' (your uploads only)"),
    page: z.number().int().min(1).default(1).describe("Page number (1-based, default 1)"),
    per_page: z.number().int().min(1).max(100).default(50).describe("Results per page (1-100, default 50)"),
  },
  async ({ search, category, scope, page, per_page }) => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/fonts",
      params: {
        page,
        per_page,
        scope,
        search: search || undefined,
        category: category || undefined,
      },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicFontList(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool: create_2d_mockup
// ---------------------------------------------------------------------------

/**
 * Print areas as the API takes them, wherever they are sent: up to 8
 * four-point quads in source-image pixels. create_2d_mockup seeds them and
 * update_2d_print_areas replaces them, and both read this one schema, so the
 * same payload cannot end up described two ways. Each call gives it its own
 * description.
 */
const TWO_D_PRINT_AREAS = z
  .array(
    z.object({
      points: z
        .array(z.tuple([z.number(), z.number()]))
        .length(4)
        .describe("Four [x, y] points in top-left, top-right, bottom-right, bottom-left order"),
      name: z.string().optional().describe("Optional display name for this print area"),
      print_area_id: z
        .string()
        .optional()
        .describe("Id of an existing print area of this mockup to keep its id. Leave it out for a new area."),
    })
  )
  .min(0)
  .max(8);

server.tool(
  "create_2d_mockup",
  "Turn one product photo, given as an HTTPS URL, into a reusable photo mockup you can render any design onto. This is a one-time setup per photo: 25 credits, refunded automatically if the image is not suitable. Each image after that is one render_photo_mockup call at 5 credits. When the account already holds a PSD template of this product, render that instead; it is the cheaper render. Returns the mockup ID and public render targets synchronously. Set is_async=true to queue instead and receive a job_id to poll with get_job or wait_for_job. Correct a print area with update_2d_print_areas and a surface that does not match the product with delete_photo_mockup_surface; the dashboard is for looking at the result.",
  {
    source_url: z.string().describe("Public HTTPS URL of the product image"),
    name: z.string().optional().describe("Optional display name for the photo mockup"),
    idempotency_key: z.string().min(1).max(255).optional().describe("Optional retry-stable key for this create request"),
    print_areas: TWO_D_PRINT_AREAS
      .describe(
        "Optional print areas to draw on the new mockup, 0 to 8 four-point quads in source-image pixels, each with an optional name. The create call assigns every area its own print_area_id, so leave print_area_id out here. Leave it out to create the mockup with its surfaces alone and draw print areas later with update_2d_print_areas."
      )
      .optional(),
    is_async: z
      .boolean()
      .default(false)
      .describe(
        "Queue creation instead of waiting. When true the API returns 202 with a job_id immediately -- poll with get_job, or call wait_for_job to block until it finishes and returns the mockup. Default false returns the mockup synchronously (201)."
      ),
  },
  async ({ source_url, name, idempotency_key, print_areas, is_async }) => {
    const body: Record<string, unknown> = { source_url: source_url.trim() };
    if (name) body.name = name;
    if (print_areas !== undefined) body.print_areas = print_areas;
    if (is_async) body.is_async = true;

    const result = (await apiRequest({
      method: "POST",
      path: "/api/v1/sudoai/2d-mockups",
      body,
      headers: { "Idempotency-Key": idempotency_key ?? randomUUID() },
    })) as Record<string, unknown>;

    // is_async=true -> 202 + job_id; hand back the poll contract.
    if (is_async) {
      return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
    }

    // Default sync -> 201 {data, success}. Read the mockup directly, no poll.
    const details =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : result;
    const summary = {
      mockup_id: details.mockup_id ?? null,
      name: details.name ?? null,
      status: details.status ?? "ready",
      customizable: details.customizable === true,
      source_width: details.source_width ?? null,
      source_height: details.source_height ?? null,
      print_areas: (Array.isArray(details.quads)
        ? details.quads
        : Array.isArray(details.print_areas)
          ? details.print_areas
          : []).map(publicPrintArea),
      surfaces: Array.isArray(details.surfaces) ? details.surfaces.map(publicSurface) : [],
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// 2D render: one tool per kind of target
// ---------------------------------------------------------------------------

// A render names one target and nothing else. A surface takes a
// coverage percentage; a print area takes a fit or an explicit box. Two tools
// rather than one, because those are two different dials and a single tool
// could only describe in prose what the shape can state outright: whichever
// tool the caller reaches for, every field on it applies.
const TWO_D_SHARED = {
  mockup_uuid: z.string().describe("UUID of the photo mockup template (from list_2d_mockups, returned as mockup_id)."),
  artwork_url: z.string().describe("Public URL of the artwork image (PNG/JPG/WebP) to place on the mockup"),
  remove_background: z.boolean().default(false).describe("Remove the artwork's background before placing it. Adds 5 credits per artwork."),
  tile: z
    .boolean()
    .optional()
    .describe("Repeat the artwork as a pattern across the whole target. The sizing answer (coverage, fit, or width and height) is one tile, and position with offset_x and offset_y sets where the grid starts. Requires a sizing answer. Check the tile with check_seams first."),
  tile_spacing: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Gap between tiles as a percentage of the tile size, 0 to 100. The horizontal gap is that percent of the tile width, the vertical gap that percent of the tile height. Used only when tile is true."),
  opacity: z.number().min(0).max(100).default(100).describe("Artwork opacity percentage (0-100)"),
  brightness: z.number().min(-150).max(150).default(0).describe("Brightness adjustment (-150 to 150)"),
  contrast: z.number().min(-100).max(100).default(0).describe("Contrast adjustment (-100 to 100)"),
  saturation: z.number().min(-100).max(100).default(0).describe("Saturation adjustment (-100 to 100)"),
  // Anchoring. Optional rather than defaulted, and every one of them: a value
  // the caller never typed must not reach the wire. The renderer owns what
  // happens when an option is absent, and a default written down here is a
  // second copy of that answer -- one that keeps sending the old one the day
  // the renderer changes its mind. Same reason `coverage` and `fit` below are
  // optional, and the reason `scale` is gone rather than aliased.
  rotation: z.number().min(-360).max(360).optional().describe("Rotate artwork in degrees (-360 to 360). Omit to leave it unrotated."),
  offset_x: z
    .number()
    .int()
    .optional()
    .describe("Pixel offset along the X axis from the anchored position. Omit to sit exactly on the anchor."),
  offset_y: z
    .number()
    .int()
    .optional()
    .describe("Pixel offset along the Y axis from the anchored position. Omit to sit exactly on the anchor."),
  position: z
    .enum([
      "center",
      "top_left",
      "top_center",
      "top_right",
      "center_left",
      "center_right",
      "bottom_left",
      "bottom_center",
      "bottom_right",
    ])
    .optional()
    .describe("Where the artwork sits within its target. Omit to accept the renderer's anchor, which is the center."),
  image_format: z.enum(["webp", "png", "jpg"]).default("webp").describe("Output format - 'webp' (smaller, recommended), 'png' (lossless), 'jpg'"),
  image_size: z.number().min(100).max(10000).optional().describe("Length of the output's longer side in pixels (100-10000); the other side follows the product photo's proportions. An account in trial renders up to 1024 on the longer side: when image_size is omitted the render comes out at 1024, and a larger image_size that you send is rejected with error_code OUTPUT_RESOLUTION_LIMIT (HTTP 402), never silently downscaled. Add a payment method to render at full size."),
  quality: z.number().min(1).max(100).default(90).describe("Compression quality for webp/jpg (1-100, default 90)"),
  is_async: z
    .boolean()
    .default(false)
    .describe(
      "Queue the render instead of waiting. When true the API returns 202 with a job_id immediately; poll with get_job, or call wait_for_job to block until it finishes and hands back result_url. Default false returns print_files + render_uuid synchronously (200). Use for long renders or when running many in parallel."
    ),
};

type TwoDSharedArgs = {
  mockup_uuid: string;
  artwork_url: string;
  remove_background: boolean;
  tile?: boolean;
  tile_spacing?: number;
  opacity: number;
  brightness: number;
  contrast: number;
  saturation: number;
  rotation?: number;
  offset_x?: number;
  offset_y?: number;
  position?: string;
  image_format: string;
  image_size?: number;
  quality: number;
  is_async: boolean;
  // Offered only by render_photo_mockup and render_2d_mockup; see PHOTO_BLEND_MODE.
  blend_mode?: string;
};

// The option a caller can write on one of these two tools but not the other,
// and the sentence that sends them to the one that works.
//
// An argument a tool never declared is dropped before the handler ever sees it,
// so `coverage` on a print area, `fit` on a surface, and the retired `scale` on
// either used to come back as a successful render with the caller's option
// gone and nothing said about it. The API answers all three with a 422. The
// consumer on this side is a language model: an option it wrote disappearing in
// silence teaches it nothing and it writes the same option again, while one
// named sentence teaches it in a single turn.
//
// The wording is the API's own, so the caller reads the same reason whichever
// side answers first.
const RETIRED_SCALE =
  "scale has been retired and nothing replaces the name. Send width and height together to draw the artwork at an exact size; a single multiplier could not express two independent axes.";

const TWO_D_REFUSED_OPTIONS: Record<"surface" | "print_area", Record<string, string>> = {
  surface: {
    fit: "A surface covers the whole product, so fit has nothing to fit against. Send coverage to choose how much of the surface the artwork spans, or width and height to give it an exact size, or render a print area instead.",
    scale: RETIRED_SCALE,
  },
  print_area: {
    coverage: "A print area is sized by fit, or by an explicit width and height, so coverage has no meaning on one. Send fit or a width and height, or render the surface instead.",
    scale: RETIRED_SCALE,
  },
};

/**
 * Build the arguments one 2D render tool accepts, and refuse the rest by name.
 *
 * Strict on purpose, and only on these two tools: the pair exists precisely
 * because the sizing options are split between them, so an option landing on
 * the wrong one of the two is the mistake most worth catching. Refusing is
 * keyed on the argument being written rather than on the value it holds, so an
 * explicitly written null is caught as well: writing it is the caller naming
 * the option.
 *
 * An option with no sentence of its own still gets refused rather than dropped.
 * A name we never published is either a typo or an option the caller believes
 * exists, and both are worth one line of reply.
 */
function twoDRenderInput<Shape extends z.ZodRawShape>(kind: "surface" | "print_area", shape: Shape) {
  const refused = TWO_D_REFUSED_OPTIONS[kind];
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      return issue.keys
        .map(
          (key) =>
            refused[key] ??
            `${key} is not an option on this tool. Send only the options it lists, and read them from the tool's own arguments rather than from another tool's.`
        )
        .join(" ");
    },
  });
}

/**
 * Refuse a placement that answers the sizing question more than once, or half.
 *
 * The API refuses these too, and refusing them here as well is deliberate. A
 * client that can put a shape on the wire the API is guaranteed to reject has
 * spent the caller's round trip telling them something it already knew.
 *
 * This is not the thing that was taken out of here. A default invents a value
 * the caller never typed and quietly changes the render when it drifts from
 * the renderer's; a refusal invents nothing, and if it ever drifts it drifts
 * into refusing out loud, with the API still refusing behind it. It also
 * cannot drift unnoticed: the contract test reads the shared placement wire
 * fixture and asserts every shape listed there as rejected is still
 * unreachable from every tool, and the wording below is the wording the API
 * answers with, so a caller reads the same reason from either side.
 *
 * `relativeSizing` is whichever proportional option belongs to this kind of
 * target -- `coverage` on a surface, `fit` on a print area.
 */
function assertOneSizingAnswer(
  placement: Record<string, unknown>,
  relativeSizing: "coverage" | "fit"
): void {
  const hasWidth = "width" in placement;
  const hasHeight = "height" in placement;

  if (hasWidth !== hasHeight) {
    throw new Error(
      "width and height must be provided together. Send both to draw the artwork at an exact size, or neither. Half a size is not a size, and guessing the other axis would apply an aspect rule you never asked for."
    );
  }

  if (hasWidth && relativeSizing in placement) {
    throw new Error(
      `${relativeSizing} and an explicit width and height are two different ways to size the same artwork. Send one of them, not both.`
    );
  }
}

/**
 * Send one render and hand back what the caller can act on.
 *
 * `target` carries the address field, `placement` the dials that belong to that
 * kind of target. Neither is inspected here: the dials a caller may turn are
 * settled by which tool they called, so there is nothing left to check.
 */
async function renderTwoD(
  args: TwoDSharedArgs,
  target: Record<string, unknown>,
  placement: Record<string, unknown>
) {
  // Anchoring belongs to both kinds of target; only sizing is split, and the
  // caller's tool already settled which sizing options exist. What the caller
  // did not name is absent, and a placement nobody touched is absent entirely
  // rather than sent as an empty object -- an empty object still claims the
  // caller reached for placement.
  const sent: Record<string, unknown> = {
    ...(args.position === undefined ? {} : { position: args.position }),
    ...(args.offset_x === undefined ? {} : { offset_x: args.offset_x }),
    ...(args.offset_y === undefined ? {} : { offset_y: args.offset_y }),
    ...(args.rotation === undefined ? {} : { rotation: args.rotation }),
    ...(args.tile ? { tile: true } : {}),
    ...(args.tile_spacing === undefined ? {} : { tile_spacing: args.tile_spacing }),
    ...placement,
  };

  const body: Record<string, unknown> = {
    print_areas: [
      {
        ...target,
        artwork_url: args.artwork_url,
        ...(args.remove_background ? { remove_background: true } : {}),
        adjustments: {
          ...(args.blend_mode === undefined ? {} : { blend_mode: args.blend_mode }),
          opacity: args.opacity,
          brightness: args.brightness,
          contrast: args.contrast,
          saturation: args.saturation,
        },
        ...(Object.keys(sent).length > 0 ? { placement: sent } : {}),
      },
    ],
    export_options: {
      image_format: args.image_format,
      ...sentImageSize(args.image_size),
      quality: args.quality,
    },
  };

  if (args.is_async) body.is_async = true;

  const result = await apiRequest({
    method: "POST",
    path: `/api/v1/sudoai/2d-mockups/${args.mockup_uuid}/render`,
    body,
    timeout: RENDER_TIMEOUT,
  });

  // is_async=true -> 202 + job_id (kind "2d_render" on this path; the family
  // spelling is "photo_mockup_render"); hand back the poll contract.
  // Reuse get_job / wait_for_job to reach the terminal job (result_url).
  if (args.is_async) {
    return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
  }

  // Default sync -> 200 {data, success}.
  // Whitelist the render output to WHAT-only fields; never surface pipeline internals.
  const renderData =
    (result as { data?: { render_uuid?: string; print_files?: Array<Record<string, unknown>> } })?.data ?? {};
  // The render's advisories, as the PSD render hands them on; left out when
  // there are none, so a render without any reads as it always did.
  const warnings = publicWarnings(asRecord(result).warnings, "The render completed with an advisory.");
  const rendered = {
    data: {
      render_uuid: renderData.render_uuid,
      print_files: (renderData.print_files ?? []).map((f) => ({
        export_path: f.export_path,
        export_format: f.export_format,
        duration_ms: f.duration_ms,
      })),
    },
    success: true,
    ...(warnings.length ? { warnings } : {}),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(rendered, null, 2) }] };
}

// ---------------------------------------------------------------------------
// Tool: render_2d_surface
// ---------------------------------------------------------------------------

server.registerTool(
  "render_2d_surface",
  {
    description: "Render artwork across a whole surface: an all-over print. Every printable product in the photo, and the main wall of a room photo, is a surface with its own surface_uuid, listed by get_2d_mockup. Returns print_files (each with an export_path) and a render_uuid. Costs 5 credits. Correct a print area with update_2d_print_areas and a surface that does not match the product with delete_photo_mockup_surface; the dashboard is for looking at the result.",
    inputSchema: twoDRenderInput("surface", {
      ...TWO_D_SHARED,
      surface_uuid: z.string().describe("UUID of a surface from get_2d_mockup's surfaces[]: a printable product in the photo, or the main wall of a room photo."),
      coverage: z
        .number()
        .min(10)
        .max(100)
        .optional()
        .describe(
          "How much of the surface the artwork spans, as a percentage (10-100). Omit to span the whole surface, which is what an all-over print usually wants. Send width and height instead to give the artwork an exact size."
        ),
      // A percentage cannot express a box whose proportions differ from the
      // surface's, which is exactly what an artwork resized on a canvas is.
      width: z
        .number()
        .min(1)
        .max(30000)
        .optional()
        .describe(
          "Artwork width in pixels, drawn at that exact size rather than as a percentage of the surface. Send together with height, and without coverage."
        ),
      height: z
        .number()
        .min(1)
        .max(30000)
        .optional()
        .describe(
          "Artwork height in pixels. Send together with width, and without coverage. The two axes are independent, so any aspect ratio is allowed."
        ),
    }),
  },
  async (args) => {
    const sizing = {
      ...(args.coverage === undefined ? {} : { coverage: args.coverage }),
      ...(args.width === undefined ? {} : { width: args.width }),
      ...(args.height === undefined ? {} : { height: args.height }),
    };
    assertOneSizingAnswer(sizing, "coverage");
    return renderTwoD(args, { surface_uuid: args.surface_uuid }, sizing);
  }
);

// ---------------------------------------------------------------------------
// Tool: render_2d_print_area
// ---------------------------------------------------------------------------

server.registerTool(
  "render_2d_print_area",
  {
    description: "Render artwork onto one saved print area, a bounded zone somebody drew on the product, such as a chest logo. Read the print_area_id values from get_2d_mockup. Returns print_files (each with an export_path) and a render_uuid. Costs 5 credits. Correct a print area with update_2d_print_areas and a surface that does not match the product with delete_photo_mockup_surface; the dashboard is for looking at the result.",
    inputSchema: twoDRenderInput("print_area", {
      ...TWO_D_SHARED,
      print_area_uuid: z.string().describe("UUID of a saved print area from get_2d_mockup's print_areas[] (its print_area_id)."),
      fit: z
        .enum(FIT_MODES)
        .optional()
        .describe(
          "How the artwork meets the print area, which it always fills edge to edge: 'fit' keeps the proportions and fits inside (the default), 'fill' stretches to the edges, 'crop' fills and crops the overflow. 'contain' and 'cover' are the older names for 'fit' and 'crop' and are still accepted. Leave it out to get 'fit'. To sit inside the area with room around it, send width and height instead."
        ),
      width: z
        .number()
        .min(1)
        .max(30000)
        .optional()
        .describe(
          "Artwork width in print-area pixels. Send together with height, and without fit. Width and height are independent, so any aspect ratio is allowed - stretching on one axis only is a supported placement."
        ),
      height: z
        .number()
        .min(1)
        .max(30000)
        .optional()
        .describe(
          "Artwork height in print-area pixels. Send together with width. Sending only one of the two is rejected rather than silently completed, so the aspect ratio is never guessed for you."
        ),
    }),
  },
  async (args) => {
    const sizing = {
      ...(args.fit === undefined ? {} : { fit: args.fit }),
      ...(args.width === undefined ? {} : { width: args.width }),
      ...(args.height === undefined ? {} : { height: args.height }),
    };
    // Half a pair, or two answers at once, never reaches the wire. Dropping
    // the half instead would render a size the caller never asked for with no
    // error to notice, and forwarding it spends a round trip to be told what
    // the shape already said.
    assertOneSizingAnswer(sizing, "fit");
    return renderTwoD(args, { uuid: args.print_area_uuid }, sizing);
  }
);

// ---------------------------------------------------------------------------
// Tool: list_2d_mockups
// ---------------------------------------------------------------------------

server.tool(
  "list_2d_mockups",
  "List your saved photo mockup templates (no PSD). Returns each mockup's mockup_id, name, status, thumbnail, dimensions, and print_areas. Use the mockup_id with get_2d_mockup to read the print-area and surface UUIDs a render needs. Costs 0 credits.",
  {
    limit: z.number().min(1).max(100).default(20).describe("Results per page (1-100, default 20)"),
    offset: z.number().min(0).default(0).describe("Pagination offset (default 0)"),
    customizable_only: z.boolean().default(false).describe("Return only mockups ready for shopper customization"),
    folder_uuid: z.string().optional().describe("Only mockups in this folder. Send `root` for the ones at the top of the library. Leave it out for every mockup, wherever it is."),
  },
  async ({ limit, offset, customizable_only, folder_uuid }) => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/sudoai/2d-mockups",
      params: { limit, offset, customizable_only, folder_uuid },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicTwoDList(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool: get_2d_mockup
// ---------------------------------------------------------------------------

server.tool(
  "get_2d_mockup",
  "Get one photo mockup's full details: the saved print_areas[] somebody drew on it, and the surfaces[], one entry per printable product in the photo and one for the main wall of a room photo, each with a label. Pass a print_area_id to render_2d_print_area, or a surfaces[].surface_uuid to render_2d_surface. Costs 0 credits.",
  {
    mockup_id: z.string().describe("UUID of the photo mockup (mockup_id from list_2d_mockups)"),
  },
  async ({ mockup_id }) => {
    const result = await apiRequest({
      method: "GET",
      path: `/api/v1/sudoai/2d-mockups/${mockup_id}`,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicTwoDResult(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool: update_2d_print_areas
// ---------------------------------------------------------------------------

server.tool(
  "update_2d_print_areas",
  "Replace a photo mockup's print areas with up to 8 four-point quads and return the updated geometry. An area sent with print_area_id keeps that id; an area without one gets a new id. An empty list is accepted only for verified full surfaces. Costs 0 credits.",
  {
    mockup_id: z.string().describe("UUID of the photo mockup to update"),
    print_areas: TWO_D_PRINT_AREAS.describe(
      "Replacement print areas (0-8 four-point quads, each with an optional name and print_area_id)"
    ),
  },
  async ({ mockup_id, print_areas }) => {
    const result = await apiRequest({
      method: "PUT",
      path: `/api/v1/sudoai/2d-mockups/${mockup_id}/print-areas`,
      body: { print_areas },
    });
    const envelope = asRecord(result);
    const data = asRecord(envelope.data ?? result);
    const output = {
      success: envelope.success !== false,
      data: {
        mockup_id: data.mockup_id ?? mockup_id,
        print_areas: Array.isArray(data.print_areas)
          ? data.print_areas.map(publicPrintArea)
          : [],
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: delete_2d_mockup
// ---------------------------------------------------------------------------

server.tool(
  "delete_2d_mockup",
  "Permanently delete a photo mockup template and all of its data. Cannot be undone. Costs 0 credits.",
  {
    mockup_id: z.string().describe("UUID of the photo mockup to delete (mockup_id from list_2d_mockups)"),
  },
  async ({ mockup_id }) => {
    const result = await apiRequest({
      method: "DELETE",
      path: `/api/v1/sudoai/2d-mockups/${mockup_id}`,
    });
    const envelope = asRecord(result);
    const data = asRecord(envelope.data ?? result);
    const output = {
      success: envelope.success !== false,
      data: {
        mockup_id,
        deleted: data.deleted !== false,
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: delete_photo_mockup_surface
// ---------------------------------------------------------------------------

server.tool(
  "delete_photo_mockup_surface",
  "Permanently delete one of a photo mockup's surfaces: how a surface that does not match the product gets dropped, so no render can target it. Cannot be undone. Returns the mockup's remaining surfaces and print areas. A photo mockup always keeps at least one surface, so deleting its only one is refused as a conflict (409), and a surface_uuid that is unknown or belongs to another mockup is not found (404). Costs 0 credits.",
  {
    mockup_id: z
      .string()
      .describe("UUID of the photo mockup the surface belongs to (mockup_id from list_photo_mockups)"),
    surface_uuid: z
      .string()
      .describe("UUID of the surface to delete (a surfaces[].surface_uuid from get_photo_mockup)"),
  },
  async ({ mockup_id, surface_uuid }) => {
    const result = await apiRequest({
      method: "DELETE",
      path: `/api/v1/photo-mockups/${mockup_id}/surfaces/${surface_uuid}`,
    });
    const envelope = asRecord(result);
    const data = asRecord(envelope.data ?? result);
    const areas = Array.isArray(data.print_areas)
      ? data.print_areas
      : Array.isArray(data.quads)
        ? data.quads
        : [];
    const output = {
      success: envelope.success !== false,
      data: {
        mockup_id: data.mockup_id ?? mockup_id,
        deleted_surface_uuid: surface_uuid,
        surfaces: Array.isArray(data.surfaces) ? data.surfaces.map(publicSurface) : [],
        print_areas: areas.map(publicPrintArea),
      },
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tools: list_folders, create_folder, move_to_folder
// ---------------------------------------------------------------------------

server.tool(
  "list_folders",
  "List the folders in your mockup library. PSD mockups and photo mockups share one tree, and every mockup sits in exactly one folder or at the top of the library. Each folder returns its uuid, name, parent_uuid (null at the top of the library) and how many folders, PSD mockups and photo mockups it holds directly. Pass a folder's uuid to list_mockups or list_photo_mockups as folder_uuid to see what is inside it. Costs 0 credits.",
  {
    parent_uuid: z
      .string()
      .optional()
      .describe("Folder whose subfolders to list. Send `root` for the folders at the top of the library. Leave it out to list every folder you have."),
    limit: z.number().min(1).max(100).default(20).describe("Results per page (1-100, default 20)"),
    offset: z.number().min(0).default(0).describe("Pagination offset (default 0)"),
  },
  async ({ parent_uuid, limit, offset }) => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/folders",
      params: { parent_uuid, limit, offset },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicFolderList(result), null, 2),
      }],
    };
  }
);

server.tool(
  "create_folder",
  "Create a folder in your mockup library, at the top of it or inside another folder. A name has to be unique among the folders beside it, whatever the capitalisation, so calling it twice never builds a second copy; the second call returns FOLDER_NAME_TAKEN. Returns the new folder's uuid for move_to_folder and for the folder_uuid filter on the mockup lists. Costs 0 credits.",
  {
    name: z.string().min(1).describe("The folder's name"),
    parent_uuid: z
      .string()
      .optional()
      .describe("The folder to create this one in. Leave it out to create it at the top of the library."),
  },
  async ({ name, parent_uuid }) => {
    const body: Record<string, unknown> = { name };
    if (parent_uuid !== undefined) body.parent_uuid = parent_uuid;
    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/folders",
      body,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicFolderResult(result), null, 2),
      }],
    };
  }
);

server.tool(
  "move_to_folder",
  "Move any mix of PSD mockups, photo mockups and folders into one folder, or to the top of the library. Everything named in the call moves together or nothing does, so there is no half finished move to handle. Moving never changes a mockup's id, so renders, webhooks and integrations keep working against the ids they already hold. A folder moves with everything inside it. Costs 0 credits.",
  {
    target_folder_uuid: z
      .string()
      .optional()
      .describe("The folder everything listed moves into. Leave it out to move it all to the top of the library."),
    psd_mockup_uuids: z.array(z.string()).max(500).optional().describe("PSD mockups to move, up to 500"),
    photo_mockup_uuids: z.array(z.string()).max(500).optional().describe("Photo mockups to move, up to 500"),
    folder_uuids: z.array(z.string()).max(500).optional().describe("Folders to move, with everything inside them, up to 500"),
  },
  async ({ target_folder_uuid, psd_mockup_uuids, photo_mockup_uuids, folder_uuids }) => {
    // Nothing to move is a mistake in the call, not a request worth sending.
    const total =
      (psd_mockup_uuids?.length ?? 0) +
      (photo_mockup_uuids?.length ?? 0) +
      (folder_uuids?.length ?? 0);
    if (total === 0) {
      throw new ApiRequestError(
        "Name at least one mockup or folder to move in psd_mockup_uuids, photo_mockup_uuids or folder_uuids.",
        "empty_move"
      );
    }
    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/folders/move",
      body: {
        target_folder_uuid: target_folder_uuid ?? null,
        psd_mockup_uuids: psd_mockup_uuids ?? [],
        photo_mockup_uuids: photo_mockup_uuids ?? [],
        folder_uuids: folder_uuids ?? [],
      },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicFolderMove(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool 7: upload_psd
// ---------------------------------------------------------------------------

server.tool(
  "upload_psd",
  "Upload a Photoshop PSD/PSB file as a new mockup template. The PSD must have at least one Smart Object layer. Processing takes 5-30 seconds.",
  {
    psd_file_url: z.string().describe("Public URL to a .psd or .psb file (up to Adobe's official PSD file size limit)"),
    psd_name: z.string().optional().describe("Display name for the template (auto-generated from filename if omitted)"),
    is_async: z
      .boolean()
      .default(false)
      .describe(
        "Queue the upload instead of blocking. When true the API returns 202 with a job_id immediately -- poll with get_job (or wait_for_job) to learn when processing finishes and get the new mockup_uuid. Always free (0 credits), sync or async."
      ),
  },
  async ({ psd_file_url, psd_name, is_async }) => {
    const body: Record<string, unknown> = { psd_file_url };
    if (psd_name) body.psd_name = psd_name;
    if (is_async) body.is_async = true;

    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/psd/upload",
      body,
      timeout: RENDER_TIMEOUT,
    });

    if (is_async) {
      return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicMockupResult(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Tool: get_job
// ---------------------------------------------------------------------------

server.tool(
  "get_job",
  "Get the current status of any async render, video, upload, photo mockup, or seam fix job by its job_id. Returns status (queued|running|succeeded|failed), completed-result details and credits charged, or an error if failed. A seam fix job also reports stage (queued, fixing, finishing) while it runs. To block until done, use wait_for_job instead.",
  {
    job_id: z.string().describe("The job_id returned by any async submission"),
  },
  async ({ job_id }) => {
    const result = await getJob(job_id);
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: list_jobs
// ---------------------------------------------------------------------------

server.tool(
  "list_jobs",
  "List your async jobs, including PSD renders, videos, uploads, photo mockup creation and renders, and seam fixes, newest first. Use this when you do not already hold a job_id. Pass the returned next_cursor to fetch the next page.",
  {
    kind: z
      .enum(["video", "render", "upload", "2d_create", "2d_render", "photo_mockup_create", "photo_mockup_render", "seam_fix"])
      .optional()
      .describe("Filter by job kind. A photo mockup job has two spellings of its kind (photo_mockup_create / photo_mockup_render, or the legacy 2d_create / 2d_render); either spelling selects both. Omit for all kinds."),
    mockup_uuid: z.string().optional().describe("Filter by source mockup UUID (e.g. one mockup's videos). Raw-image videos are never returned by this filter."),
    limit: z.number().int().min(1).max(50).default(20).describe("Max jobs per page (1-50, default 20)"),
    cursor: z.string().optional().describe("Opaque keyset cursor from a prior page's next_cursor"),
  },
  async ({ kind, mockup_uuid, limit, cursor }) => {
    const result = (await apiRequest({
      method: "GET",
      path: "/api/v1/jobs",
      params: { kind, mockup_uuid, limit, cursor },
    })) as Record<string, unknown>;
    const output = {
      jobs: Array.isArray(result.jobs) ? result.jobs.map(publicJob) : [],
      next_cursor: result.next_cursor ?? null,
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: wait_for_job
// ---------------------------------------------------------------------------

server.tool(
  "wait_for_job",
  "Poll any async render, video, upload, photo mockup, or seam fix job until it succeeds or fails, then return the final result and credits charged. Blocks while polling.",
  {
    job_id: z.string().describe("The job_id to wait on (from an async submission or render_video)"),
    poll_interval_seconds: z
      .number()
      .min(1)
      .max(30)
      .default(3)
      .describe("Seconds between status checks (1-30, default 3)"),
    timeout_seconds: z
      .number()
      .min(5)
      .max(900)
      .default(300)
      .describe("Give up after this many seconds if the job has not finished (5-900, default 300)"),
  },
  async ({ job_id, poll_interval_seconds, timeout_seconds }) => {
    const deadline = Date.now() + timeout_seconds * 1000;
    let job = await getJob(job_id);

    while (!isTerminalJob(job)) {
      if (Date.now() >= deadline) {
        const timedOut = {
          timed_out: true,
          job_id,
          waited_seconds: timeout_seconds,
          last_status: job.status ?? "unknown",
          message:
            "Job did not reach a terminal state within timeout_seconds. It may still be running -- call get_job later to check.",
          last_job: job,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(timedOut, null, 2) }] };
      }
      await new Promise((resolve) => setTimeout(resolve, poll_interval_seconds * 1000));
      job = await getJob(job_id);
    }

    return { content: [{ type: "text" as const, text: JSON.stringify(job, null, 2) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool: render_video
// ---------------------------------------------------------------------------

server.tool(
  "render_video",
  "Create a short AI video from either a mockup with artwork or a public image URL. Supply exactly one input mode. Always async: returns a job_id immediately for get_job or wait_for_job. Credit cost depends on clip length, audio, and the automatically selected quality. Unsupported durations are rejected.",
  {
    mockup_uuid: z.string().optional().describe("RENDER MODE: UUID of the mockup to animate (from list_mockups or upload_psd). Required in render mode. In raw-image mode it is an optional association (groups the clip under that mockup's 'Past clips')."),
    smart_object_uuid: z.string().optional().describe("RENDER MODE: UUID of the smart object layer to place artwork on (from get_mockup_details). Required in render mode; omit in raw-image mode."),
    artwork_url: z.string().optional().describe("RENDER MODE: public URL of the artwork image (PNG/JPG/WebP) to place on the mockup before animating. Provide this OR artwork_base64. Omit in raw-image mode."),
    artwork_base64: z.string().optional().describe("RENDER MODE: raw base64-encoded artwork bytes (no data: prefix). Provide this OR artwork_url."),
    artwork_content_type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]).optional().describe("MIME type for artwork_base64 (defaults to image/png if omitted)."),
    image_url: z.string().optional().describe("RAW-IMAGE MODE: a public https png/jpg URL to animate without a mockup. Supply this OR (mockup_uuid + smart_object_uuid + artwork), never both."),
    fit: z.enum(FIT_MODES).default("fit").describe(`RENDER MODE: how the artwork meets the smart object area in the still frame. ${SMART_OBJECT_FIT_HELP}`),
    asset_width: z.number().int().min(1).optional().describe("RENDER MODE: custom artwork width in pixels (overrides fit sizing)."),
    asset_height: z.number().int().min(1).optional().describe("RENDER MODE: custom artwork height in pixels (overrides fit sizing)."),
    asset_top: z.number().int().optional().describe("RENDER MODE: artwork top offset in pixels within the smart object area."),
    asset_left: z.number().int().optional().describe("RENDER MODE: artwork left offset in pixels within the smart object area."),
    tile: z
      .boolean()
      .optional()
      .describe("RENDER MODE: Repeat the artwork as a pattern across the whole smart object. size is one tile, fit places the artwork inside each tile, and position sets where the grid starts. Requires size. Check the tile with check_seams first."),
    tile_spacing: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("RENDER MODE: Gap between tiles as a percentage of the tile size, 0 to 100. The horizontal gap is that percent of the tile width, the vertical gap that percent of the tile height. Used only when tile is true."),
    duration_seconds: z
      .number()
      .int()
      .min(1)
      .max(15)
      .default(4)
      .describe("Clip length in seconds. Unsupported values are rejected. Longer clips cost more credits."),
    audio: z
      .boolean()
      .default(false)
      .describe("Generate audio. Default off; enabling it may cost more credits."),
    motion: z
      .enum(["ambient", "showcase"])
      .default("ambient")
      .describe("'ambient' = subtle looping hero motion that keeps the print readable; 'showcase' = one deliberate camera/product move."),
    advanced_model: z
      .string()
      .optional()
      .describe("Advanced override for the automatic quality selection. Unsupported values are rejected. Omit for automatic selection (recommended)."),
    image_format: z.enum(["webp", "png", "jpg"]).default("webp").describe("Output format of the still input frame"),
    image_size: z.number().min(100).max(10000).optional().describe("Width in pixels of the still input frame. Leave it out for the default: 2048, or 1024 while the account is in trial."),
    quality: z.number().min(1).max(100).default(90).describe("Compression quality for the still input frame (webp/jpg, default 90)"),
    webhook_url: z
      .string()
      .optional()
      .describe("Optional completion webhook URL. Best-effort push; polling get_job remains the source of truth."),
  },
  async (args) => {
    const video: Record<string, unknown> = {
      duration_seconds: args.duration_seconds,
      audio: args.audio,
      motion: args.motion,
    };
    if (args.advanced_model) video.advanced_model = args.advanced_model;

    const body: Record<string, unknown> = {
      export_options: {
        image_format: args.image_format,
        ...sentImageSize(args.image_size),
        quality: args.quality,
      },
      video,
    };

    if (args.image_url) {
      // RAW-IMAGE mode: animate the URL directly (no render). mockup_uuid, when
      // present, is an optional association only -- the API ignores it as a render
      // input. The two render-vs-raw modes are mutually exclusive (BE enforces XOR).
      body.image_url = args.image_url;
      if (args.mockup_uuid) body.mockup_uuid = args.mockup_uuid;
    } else {
      // RENDER mode: build the i2v input still from the mockup + artwork.
      const asset: Record<string, unknown> = { fit: args.fit };
      if (args.artwork_url) asset.url = args.artwork_url;
      if (args.artwork_base64) {
        asset.base64 = args.artwork_base64;
        if (args.artwork_content_type) asset.content_type = args.artwork_content_type;
      }
      if (args.asset_width !== undefined || args.asset_height !== undefined) {
        asset.size = { width: args.asset_width, height: args.asset_height };
      }
      if (args.asset_top !== undefined || args.asset_left !== undefined) {
        asset.position = { top: args.asset_top, left: args.asset_left };
      }
      // Only when named, so a clip that asks for no pattern sends the body it
      // always sent.
      if (args.tile) asset.tile = true;
      if (args.tile_spacing !== undefined) asset.tile_spacing = args.tile_spacing;
      body.mockup_uuid = args.mockup_uuid;
      body.smart_objects = [{ uuid: args.smart_object_uuid, asset }];
    }

    if (args.webhook_url) {
      body.webhook = { url: args.webhook_url };
    }

    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/renders/video",
      body,
      timeout: RENDER_TIMEOUT,
    });

    return { content: [{ type: "text" as const, text: formatJobAccepted(result) }] };
  }
);

// ---------------------------------------------------------------------------
// Tool 8: get_account
// ---------------------------------------------------------------------------

server.tool(
  "get_account",
  "Check the account's plan, credits or balance left and usage before a batch, so the user knows what the batch will spend. Returns the subscription plan, credits used this month, credits remaining, the prepaid balance, billing period dates and API key metadata. The plan, credits and balance belong to the organization the API key belongs to, so name it when you report them. An account is funded by a subscription allowance or by a prepaid balance, so read both: an account paying as it goes reports 0 credits and pays from its balance. Quote funding_summary rather than reading the credits fields alone.",
  {},
  async () => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/me",
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicAccount(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Webhook endpoints
//
// Manage outbound webhooks so your endpoint is notified when async jobs finish.
// Deliveries are signed with TWO headers: "X-SudoMock-Signature: <hex>" (the
// HMAC-SHA256 over `${timestamp}.${rawBody}` with the endpoint's secret) and
// "X-SudoMock-Timestamp: <unix-seconds>". Verify in constant time and reject if
// |now - timestamp| > 300s (User-Agent SudoMock-Webhook/1.0). Standard job
// events and the typed photo mockup create/render events have separate
// documented bodies.
//
// Event types: render.succeeded, render.failed, upload.succeeded,
// video.succeeded, video.failed, photo_mockup.ready, photo_mockup.rejected,
// photo_mockup.failed, photo_mockup_render.succeeded,
// photo_mockup_render.failed, seam_fix.succeeded, seam_fix.failed,
// webhook.test. A seam fix delivery carries result_url and alternative_url.
//
// The five photo mockup events also have a legacy spelling (2d_mockup.ready,
// 2d_mockup.rejected, 2d_mockup.failed, 2d_render.succeeded,
// 2d_render.failed). Both spellings are subscribable; which one a delivery
// carries is the endpoint's `event_naming` pin ('current' = family names,
// 'legacy' = 2d_* names), and the payload's `kind` follows the same pin.
// Endpoints created before the pin existed are 'legacy'. A create without a pin
// takes 'current' only when event_types names photo mockup events by their
// family names alone, and 'legacy' otherwise. The pin is set at create and
// changed at update; a re-pin sent alone re-spells the stored subscription list
// to match. The list below is in the API's own order.
// ---------------------------------------------------------------------------

const WEBHOOK_EVENT_TYPES = [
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
] as const;

const WEBHOOK_EVENT_NAMINGS = ["legacy", "current"] as const;

server.tool(
  "create_webhook_endpoint",
  "Register a webhook endpoint that SudoMock calls when async jobs finish. The signing secret is returned IN FULL exactly once here -- store it to verify the HMAC carried in the X-SudoMock-Signature header (with X-SudoMock-Timestamp) on incoming deliveries. URL must be https and publicly routable.",
  {
    url: z.string().describe("https endpoint URL to receive POST deliveries (publicly routable; private/loopback hosts are rejected)"),
    event_types: z
      .array(z.enum(WEBHOOK_EVENT_TYPES))
      .default([])
      .describe("Event types to subscribe to. Supports render, upload, video, photo mockup create (photo_mockup.*), photo mockup render (photo_mockup_render.*), seam fix (seam_fix.*), and webhook.test events; the legacy 2d_mockup.* / 2d_render.* spellings of the photo mockup events are accepted too. Pass an empty array (the default) to subscribe to ALL events."),
    event_naming: z
      .enum(WEBHOOK_EVENT_NAMINGS)
      .optional()
      .describe("Which spelling of the photo mockup events this endpoint receives: 'current' (photo_mockup.*, photo_mockup_render.*, kind photo_mockup_create/photo_mockup_render) or 'legacy' (2d_mockup.*, 2d_render.*, kind 2d_create/2d_render). Omit to let event_types decide: 'current' when it names photo mockup events by their family names only, otherwise 'legacy' (an empty list, a list of events spelled the same either way, or any legacy name). Pick 'legacy' only for a receiver written against the old names."),
    description: z.string().max(255).optional().describe("Optional human-readable label for this endpoint"),
  },
  async ({ url, event_types, event_naming, description }) => {
    const body: Record<string, unknown> = { url, event_types };
    if (event_naming !== undefined) body.event_naming = event_naming;
    if (description) body.description = description;

    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/webhook-endpoints",
      body,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookEndpoint(result), null, 2),
      }],
    };
  }
);

server.tool(
  "list_webhook_endpoints",
  "List your registered webhook endpoints (id, url, subscribed event_types, enabled state). Secrets are NOT returned here -- only at creation and rotation.",
  {},
  async () => {
    const result = await apiRequest({
      method: "GET",
      path: "/api/v1/webhook-endpoints",
    });
    const output = Array.isArray(result) ? result.map(publicWebhookEndpoint) : [];
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

server.tool(
  "update_webhook_endpoint",
  "Update a webhook endpoint in place: change its url, description, subscribed event_types, its event_naming pin, or enable/disable it (enabled:false pauses deliveries without losing the signing secret). All fields optional -- only the ones you pass are changed. The secret is NOT rotated or returned here.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint to update (from list_webhook_endpoints)"),
    url: z.string().optional().describe("New https endpoint URL (publicly routable; private/loopback hosts are rejected)"),
    description: z.string().max(255).optional().describe("New human-readable label"),
    event_types: z
      .array(z.enum(WEBHOOK_EVENT_TYPES))
      .optional()
      .describe("Replacement list of subscribed event types. Pass an empty array to subscribe to ALL events."),
    event_naming: z
      .enum(WEBHOOK_EVENT_NAMINGS)
      .optional()
      .describe("Re-pin which spelling of the photo mockup events this endpoint receives: 'current' (photo_mockup.*, photo_mockup_render.*, kind photo_mockup_create/photo_mockup_render) or 'legacy' (2d_mockup.*, 2d_render.*, kind 2d_create/2d_render). Omit to keep the endpoint's current pin. Sent on its own, the re-pin re-spells the stored subscription list to match. Move an endpoint to 'current' only once its receiver handles the new names."),
    enabled: z.boolean().optional().describe("Set false to pause deliveries (secret preserved), true to resume"),
  },
  async ({ endpoint_id, url, description, event_types, event_naming, enabled }) => {
    const body: Record<string, unknown> = {};
    if (url !== undefined) body.url = url;
    if (description !== undefined) body.description = description;
    if (event_types !== undefined) body.event_types = event_types;
    if (event_naming !== undefined) body.event_naming = event_naming;
    if (enabled !== undefined) body.enabled = enabled;

    const result = await apiRequest({
      method: "PATCH",
      path: `/api/v1/webhook-endpoints/${endpoint_id}`,
      body,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookEndpoint(result), null, 2),
      }],
    };
  }
);

server.tool(
  "delete_webhook_endpoint",
  "Permanently delete a webhook endpoint. SudoMock stops delivering to it. Cannot be undone.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint to delete (from list_webhook_endpoints)"),
  },
  async ({ endpoint_id }) => {
    await apiRequest({
      method: "DELETE",
      path: `/api/v1/webhook-endpoints/${endpoint_id}`,
    });
    return { content: [{ type: "text" as const, text: `Webhook endpoint ${endpoint_id} deleted successfully.` }] };
  }
);

server.tool(
  "rotate_webhook_secret",
  "Rotate the signing secret for a webhook endpoint. A new secret is returned IN FULL exactly once -- update your verifier with it. The old secret stops being valid.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint to rotate (from list_webhook_endpoints)"),
  },
  async ({ endpoint_id }) => {
    const result = await apiRequest({
      method: "POST",
      path: `/api/v1/webhook-endpoints/${endpoint_id}/rotate-secret`,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookEndpoint(result), null, 2),
      }],
    };
  }
);

server.tool(
  "test_webhook_endpoint",
  "Send a signed webhook.test event to verify endpoint reachability and signature handling. Returns a test job_id; check the result with list_webhook_deliveries.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint to test (from list_webhook_endpoints)"),
  },
  async ({ endpoint_id }) => {
    const result = await apiRequest({
      method: "POST",
      path: `/api/v1/webhook-endpoints/${endpoint_id}/test`,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookAction(result), null, 2),
      }],
    };
  }
);

server.tool(
  "list_webhook_deliveries",
  "List delivery attempts for a webhook endpoint (status, event_type, response code, timestamps). Use this to debug failed deliveries before replaying them.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint (from list_webhook_endpoints)"),
    status: z.string().optional().describe("Filter by delivery status (e.g. 'failed', 'succeeded')"),
    event_type: z.enum(WEBHOOK_EVENT_TYPES).optional().describe("Filter by event type"),
    limit: z.number().int().min(1).max(200).default(50).describe("Max deliveries to return (1-200, default 50)"),
  },
  async ({ endpoint_id, status, event_type, limit }) => {
    const result = await apiRequest({
      method: "GET",
      path: `/api/v1/webhook-endpoints/${endpoint_id}/deliveries`,
      params: { status, event_type, limit },
    });
    const output = Array.isArray(result)
      ? result.map(publicWebhookDelivery)
      : [];
    return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
  }
);

server.tool(
  "replay_webhook_delivery",
  "Replay a single webhook delivery while preserving its event identity, e.g. after fixing your endpoint. Get delivery_id from list_webhook_deliveries.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint (from list_webhook_endpoints)"),
    delivery_id: z.string().describe("The id of the delivery to replay (from list_webhook_deliveries)"),
  },
  async ({ endpoint_id, delivery_id }) => {
    const result = await apiRequest({
      method: "POST",
      path: `/api/v1/webhook-endpoints/${endpoint_id}/deliveries/${delivery_id}/replay`,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookAction(result), null, 2),
      }],
    };
  }
);

server.tool(
  "replay_failed_webhook_deliveries",
  "Re-send every failed or dead delivery for a webhook endpoint in one call, e.g. after fixing your endpoint. Returns status and count: how many deliveries were queued to be sent again. To re-send a single delivery, use replay_webhook_delivery.",
  {
    endpoint_id: z.string().describe("The id of the webhook endpoint whose failed deliveries are all sent again (from list_webhook_endpoints)"),
  },
  async ({ endpoint_id }) => {
    const result = await apiRequest({
      method: "POST",
      path: `/api/v1/webhook-endpoints/${endpoint_id}/deliveries/replay-failed`,
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicWebhookBulkReplay(result), null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Local file upload
//
// Every other tool takes a URL, because MCP has no way to carry file bytes: the
// three attempts to add one never landed, `roots` only carries paths and is
// deprecated, and elicitation results are scalars. Running on the user's own
// machine is what lets this server close the gap. It reads the file itself and
// PUTs it to a signed URL, so the signed URL is never returned to the model and
// never enters the transcript -- the one thing the hosted equivalent cannot do.
//
// The model chooses the path, so the path is untrusted input. Extension and size
// are checked here for a fast, local refusal (the API enforces them again), and
// SUDOMOCK_UPLOAD_DIR confines reads to one directory tree when set, which is the
// same shape AWS ships for its own local MCP server.
// ---------------------------------------------------------------------------

const UPLOAD_KINDS = {
  psd: { extensions: ["psd", "psb"], maxBytes: 300 * 1024 * 1024 },
  artwork: { extensions: ["png", "jpg", "jpeg", "webp", "gif"], maxBytes: 100 * 1024 * 1024 },
  image_to_psd: {
    extensions: ["png", "jpg", "jpeg", "webp", "gif", "svg", "pdf", "ai", "eps", "psd", "psb", "tif", "tiff"],
    maxBytes: 300 * 1024 * 1024,
  },
} as const;

// What a file is sent as when its type is known; anything else goes up as bytes.
const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  tif: "image/tiff",
  tiff: "image/tiff",
};

type UploadKind = keyof typeof UPLOAD_KINDS;

export async function readLocalUpload(filePath: string, kind: UploadKind): Promise<Buffer> {
  const { readFile, stat, realpath } = await import("node:fs/promises");
  const { resolve, relative, isAbsolute } = await import("node:path");

  const resolved = resolve(filePath);
  const allowed = UPLOAD_KINDS[kind].extensions;
  const extension = resolved.includes(".") ? resolved.split(".").pop()!.toLowerCase() : "";
  if (!allowed.includes(extension as never)) {
    throw new Error(`${kind} uploads accept: ${allowed.join(", ")}. Got "${extension || "no extension"}".`);
  }

  // Resolve symlinks BEFORE the containment check, so a link inside the allowed
  // directory cannot point at a file outside it.
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    throw new Error(`No file at ${resolved}`);
  }

  const confineTo = process.env.SUDOMOCK_UPLOAD_DIR;
  if (confineTo) {
    const root = await realpath(resolve(confineTo));
    const rel = relative(root, real);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`SUDOMOCK_UPLOAD_DIR is set, so only files under ${root} can be uploaded.`);
    }
  }

  const info = await stat(real);
  if (!info.isFile()) throw new Error(`Not a file: ${real}`);
  if (info.size === 0) throw new Error(`File is empty: ${real}`);
  if (info.size > UPLOAD_KINDS[kind].maxBytes) {
    const limitMb = Math.round(UPLOAD_KINDS[kind].maxBytes / 1024 / 1024);
    throw new Error(`File is ${Math.round(info.size / 1024 / 1024)} MB; the limit for ${kind} is ${limitMb} MB.`);
  }

  return readFile(real);
}

server.tool(
  "upload_local_file",
  "Upload a file from this machine and get back a URL for it. Use this when the file exists on disk and a tool needs a URL: pass the returned file_url as psd_file_url to upload_psd, or as artwork_url to any render tool. Set kind to \"psd\" for a .psd/.psb template or \"artwork\" for a .png/.jpg/.webp/.gif image. Set kind to \"image_to_psd\" for a file that goes with an Image to PSD order (png, jpg, jpeg, webp, gif, svg, pdf, ai, eps, psd, psb, tif, tiff): that returns a file_key instead of a file_url, to send as artwork_key or in reference_keys on create_image_to_psd_order, as mask_file_key on request_image_to_psd_image_changes, or in attachment_file_keys on request_image_to_psd_revision. Costs 0 credits.",
  {
    file_path: z.string().describe("Path to the file on this machine. Relative paths resolve against the server's working directory."),
    kind: z
      .enum(["psd", "artwork", "image_to_psd"])
      .default("psd")
      .describe("\"psd\" for a .psd or .psb template, \"artwork\" for an image, \"image_to_psd\" for a file that goes with an Image to PSD order."),
  },
  async ({ file_path, kind }) => {
    let bytes: Buffer;
    try {
      bytes = await readLocalUpload(file_path, kind as UploadKind);
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: (error as Error).message }],
      };
    }

    // An Image to PSD file is kept private to the account, so it is signed by
    // that service and answered with a file_key rather than a readable URL.
    const filename = file_path.split(/[\\/]/).pop() ?? "upload";
    const signed = asRecord(
      asRecord(
        kind === "image_to_psd"
          ? await apiRequest({ method: "POST", path: "/api/v1/image-to-psd/uploads", body: { filename }, handOnRefusal: true })
          : await apiRequest({ method: "POST", path: "/api/v1/uploads/sign", body: { filename, kind } })
      ).data
    );

    const uploadUrl = publicText(signed.upload_url);
    const result = kind === "image_to_psd"
      ? { file_key: publicText(signed.file_key) }
      : { file_url: publicText(signed.file_url) };
    if (!uploadUrl || !Object.values(result)[0]) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: "Could not prepare the upload. Try again." }],
      };
    }

    // The signed URL is used here and discarded. It is deliberately not part of
    // the tool result: it is a bearer capability, and a tool result is a logged,
    // retained channel.
    // The artwork bucket admits image types only, so an image goes up as what
    // it is; a PSD bucket takes any type.
    const extension = (file_path.split(".").pop() ?? "").toLowerCase();
    const contentType =
      kind === "psd" ? "application/octet-stream" : UPLOAD_CONTENT_TYPES[extension] ?? "application/octet-stream";
    const put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: new Uint8Array(bytes),
    });
    if (!put.ok) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Upload failed (${put.status}). Try again.` }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({ ...result, bytes: bytes.length, kind }, null, 2),
      }],
    };
  }
);

// The same signing call as upload_local_file, with the upload itself left to the
// caller: the upload URL comes back in the result instead of being used here.
// It is the tool for a file this process cannot read, and the name the hosted
// server publishes for the same step.
server.tool(
  "create_upload_url",
  "Get a place to send a file that only exists on your machine. Every other tool takes a URL, so a local file has to be uploaded first. Returns an upload_url to PUT the bytes to and the file_url they will have afterwards; pass that file_url as psd_file_url to upload_psd, or as artwork_url to any render tool. Set kind to \"psd\" for a .psd or .psb template, or \"artwork\" for a .png, .jpg, .webp or .gif image. The upload target is scoped to a single file and cannot be overwritten or read back through the same URL. When the file is on the machine running this server, upload_local_file uploads it in one step. Costs 0 credits.",
  {
    filename: z.string().describe("The file's name, e.g. shirt.psd. Only its extension is read, and a type that cannot be processed is refused."),
    kind: z
      .enum(["psd", "artwork"])
      .default("psd")
      .describe("\"psd\" for a .psd or .psb template, \"artwork\" for a .png, .jpg, .webp or .gif image."),
  },
  async ({ filename, kind }) => {
    const result = await apiRequest({
      method: "POST",
      path: "/api/v1/uploads/sign",
      body: { filename, kind },
    });
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify(publicUploadTarget(result), null, 2),
      }],
    };
  }
);

// What the hosted tool appends to its answer, word for word.
const READY_MADE_NEXT_STEP =
  "Send a mockup's source_url to create_photo_mockup: it becomes a reusable " +
  "mockup on your account for 25 credits, and each render of it costs 5.";

// ---------------------------------------------------------------------------
// Tool: search_ready_made_mockups
// ---------------------------------------------------------------------------

// Name, parameters and every description here are the hosted server's own, so
// a setup moved from one to the other reads the same words.
server.tool(
  "search_ready_made_mockups",
  `Find a ready-made product mockup (t-shirt, mug, poster, tote, phone case and more) when the user has no template of their own. Searching is free, and every result carries an address that goes straight into create_photo_mockup. Nothing here needs a Photoshop file or a product photo of your own: ${LIBRARY_SIZE.mockups_floor} ready-made mockups across ${LIBRARY_SIZE.product_types} product types. A mockup is one view of a product scene (front, folded, flat lay, lifestyle, close-up) and a template is the set of views of that scene, ${LIBRARY_SIZE.templates.toLocaleString("en-US")} of them. Search by free text, category, product type or tag and you get templates back with every mockup they hold, each carrying the address to render from, so one call is enough to act on. Pass slug=<a hit's slug> to read one template with its long-form copy. Then send a mockup's source_url to create_photo_mockup: it becomes a reusable mockup on your account for 25 credits, and each render of it costs 5. This search itself reads only and costs 0 credits.`,
  {
    search: z
      .string()
      .optional()
      .describe("Free text matched against a template's title and description, so \"coffee mug\" or \"oversized tee\" both work. Leave it out to list the library."),
    category: z
      .string()
      .optional()
      .describe("Keep only one top category: apparel, home-living, accessories, drinkware, signage-advertising, print-paper, packaging, branding."),
    product_type: z
      .string()
      .optional()
      .describe("Keep only one product type, the narrowest level: crewneck-short-sleeve, classic-ceramic-mug, wall-mural, tote-bag."),
    tag: z
      .string()
      .optional()
      .describe("Keep only templates carrying this tag, such as t-shirt-mockup. Several tags are comma-separated."),
    slug: z
      .string()
      .optional()
      .describe("Read ONE template instead of searching, for its long-form copy and the facets it is listed under. The slug comes from a search hit."),
    limit: z
      .number()
      .min(1)
      .max(50)
      .default(10)
      .describe("How many templates one page of results carries, 1 to 50."),
    page: z
      .number()
      .min(1)
      .default(1)
      .describe("Which page of results to return, counting from 1."),
  },
  async ({ search, category, product_type, tag, slug, limit, page }) => {
    const answer = slug
      ? await apiRequest({ method: "GET", path: `/api/v1/library/templates/${encodeURIComponent(slug)}` })
      : await apiRequest({
          method: "GET",
          path: "/api/v1/library/templates",
          params: { page, limit, search, category, product_type, tags: tag },
        });
    const body = asRecord(asRecord(answer).data ?? answer);
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({ ...body, next_step: READY_MADE_NEXT_STEP }, null, 2),
      }],
    };
  }
);

// ---------------------------------------------------------------------------
// Family names, added beside the names above
// ---------------------------------------------------------------------------

// The product names its two kinds of template PSD mockups and photo mockups,
// and the tools are spelled that way too. Added, not substituted: a name that
// shipped once is answered to forever, because a setup written against it is
// not something we can see from here, and a caller who reached for the family
// spelling in the window it existed is owed the same. Both spellings are
// registered, both are supported, and neither is deprecated.

/**
 * Publish an already-registered tool under a second name.
 *
 * The two names share one handler and one input schema: the registration
 * arguments are replayed with a different name, so there is no second copy to
 * keep in step and no way for the two to drift apart. The original
 * registration is not touched, including its description. `relation` is how
 * the added description names the pairing.
 */
function alsoRegisterAs(existing: string, secondName: string, relation = "Family-name spelling"): void {
  const source = registrations.get(existing);
  if (source === undefined || source.method !== "tool") {
    throw new Error(`Cannot publish ${secondName}: ${existing} has no replayable registration.`);
  }
  const [, description, ...rest] = source.args;
  if (typeof description !== "string") {
    throw new Error(
      `Cannot publish ${secondName}: ${existing} was registered without a description, ` +
        "so replaying its arguments would drop the input schema and take any argument."
    );
  }
  (server.tool as unknown as (...args: unknown[]) => unknown)(
    secondName,
    `${description} ${relation} of ${existing}: one tool under two names, same arguments, same behavior. Either name works.`,
    ...rest
  );
}

for (const [existing, familyName] of [
  // PSD mockups.
  ["list_mockups", "list_psd_mockups"],
  ["get_mockup_details", "get_psd_mockup"],
  ["update_mockup", "update_psd_mockup"],
  ["delete_mockup", "delete_psd_mockup"],
  ["render_mockup", "render_psd_mockup"],
  // Photo mockups.
  ["create_2d_mockup", "create_photo_mockup"],
  ["list_2d_mockups", "list_photo_mockups"],
  ["get_2d_mockup", "get_photo_mockup"],
  ["update_2d_print_areas", "update_photo_mockup_print_areas"],
  ["delete_2d_mockup", "delete_photo_mockup"],
] as const) {
  alsoRegisterAs(existing, familyName);
}

// ---------------------------------------------------------------------------
// Names the hosted server publishes for tools this package already has
// ---------------------------------------------------------------------------

// The hosted server and this package offer one set of tools, so a setup moved
// from one to the other keeps working. Where the hosted server calls a tool
// that exists here by another name, that name is added here the same way the
// family names are: the same handler and the same input schema.
for (const [existing, secondName] of [
  ["get_2d_mockup", "get_2d_mockup_details"],
  ["test_webhook_endpoint", "send_webhook_test_event"],
] as const) {
  alsoRegisterAs(existing, secondName, "Second name");
}

// ---------------------------------------------------------------------------
// Tool: render_photo_mockup
// ---------------------------------------------------------------------------

// The one family name that is not a second name for a single tool. Under the
// 2D spelling a render picks its target by picking a tool; under the family
// spelling one tool takes both kinds and the target is an argument, which is
// the shape this name was published with. It is a dispatcher and nothing more:
// the sizing rules, the refusals and the request itself are the same functions
// `render_2d_surface` and `render_2d_print_area` call, so there is one
// implementation of a 2D render on this side no matter which name reaches it.
// The one field the two single-target tools do not offer is blend_mode, which
// the hosted server publishes on this tool and on render_2d_mockup.

const ONE_TARGET = "Provide exactly one of print_area_uuid or surface_uuid";

// Every shared field belongs to this tool too; only the mockup's own argument
// is spelled differently, as `mockup_id` -- the name this tool was published
// with, and the name the photo mockup tools return the id under. `mockup_uuid`
// is accepted beside it (see renderPhotoMockupInput).
const { mockup_uuid: _twoDMockupUuid, ...PHOTO_RENDER_SHARED } = TWO_D_SHARED;

// The target and the dials that size it. They are the same fields whichever
// name the render is reached by, so they are written down once.
const PHOTO_RENDER_TARGET = {
  print_area_uuid: z
    .string()
    .optional()
    .describe(
      "UUID of a saved print area from get_photo_mockup's print_areas[] (its print_area_id): a bounded zone somebody drew on the product, such as a chest logo. Omit when surface_uuid is used."
    ),
  surface_uuid: z
    .string()
    .optional()
    .describe(
      "UUID of a product surface from get_photo_mockup's surfaces[]: a whole printable product or the main wall of a room photo, for an all-over print. Omit when print_area_uuid is used."
    ),
  coverage: z
    .number()
    .min(10)
    .max(100)
    .optional()
    .describe(
      "How much of the surface the artwork spans, as a percentage (10-100). Belongs to surface_uuid; sending it with print_area_uuid is refused. Omit to span the whole surface, which is what an all-over print usually wants. Send width and height instead to give the artwork an exact size."
    ),
  fit: z
    .enum(FIT_MODES)
    .optional()
    .describe(
      "How the artwork meets the print area, which it always fills edge to edge: 'fit' keeps the proportions and fits inside (the default), 'fill' stretches to the edges, 'crop' fills and crops the overflow. 'contain' and 'cover' are the older names for 'fit' and 'crop' and are still accepted. Belongs to print_area_uuid; sending it with surface_uuid is refused. Leave it out to get 'fit'. To sit inside the area with room around it, send width and height instead."
    ),
  // A percentage cannot express a box whose proportions differ from the
  // target's, which is exactly what an artwork resized on a canvas is, so
  // the exact box belongs to both kinds of target.
  width: z
    .number()
    .min(1)
    .max(30000)
    .optional()
    .describe(
      "Artwork width in pixels, drawn at that exact size instead of by coverage or fit. Send together with height, and without coverage or fit. Width and height are independent, so any aspect ratio is allowed - stretching on one axis only is a supported placement."
    ),
  height: z
    .number()
    .min(1)
    .max(30000)
    .optional()
    .describe(
      "Artwork height in pixels. Send together with width. Sending only one of the two is rejected rather than silently completed, so the aspect ratio is never guessed for you."
    ),
};

/** The strict input of a one-tool photo mockup render, refusing unknown options by name. */
function photoRenderInput<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      return issue.keys
        .map((key) =>
          key === "scale"
            ? RETIRED_SCALE
            : `${key} is not an option on this tool. Send only the options it lists.`
        )
        .join(" ");
    },
  });
}

// The blend the hosted server publishes on its one-tool photo mockup render,
// under both of its names. Left out, nothing is sent and the API's default,
// 'multiply', applies; the values are the ones the API accepts.
const PHOTO_BLEND_MODE = {
  blend_mode: z
    .enum(["multiply", "normal", "screen", "lighten", "soft_light", "overlay", "darken"])
    .optional()
    .describe(
      "How the artwork sits on the product: 'multiply' (the default) keeps the material texture visible, 'normal' reproduces the artwork colors exactly. 'screen', 'lighten', 'soft_light', 'overlay' and 'darken' are also accepted."
    ),
};

// The mockup travels as `mockup_id`, the name this tool was published with, or
// as `mockup_uuid`, the name the hosted server publishes it under. One of the
// two is needed; both are accepted when they agree.
const renderPhotoMockupInput = photoRenderInput({
  mockup_id: z
    .string()
    .optional()
    .describe("UUID of the photo mockup (mockup_id from list_photo_mockups, get_photo_mockup or create_photo_mockup). Send this or mockup_uuid."),
  mockup_uuid: z
    .string()
    .optional()
    .describe("Same as mockup_id, under the name the hosted server uses. Send this or mockup_id; if both are sent they must match."),
  ...PHOTO_RENDER_SHARED,
  ...PHOTO_RENDER_TARGET,
  ...PHOTO_BLEND_MODE,
});

/** The photo mockup a render_photo_mockup call names, by either spelling. */
function photoMockupId(mockupId: string | undefined, mockupUuid: string | undefined): string {
  if (mockupId !== undefined && mockupUuid !== undefined && mockupId !== mockupUuid) {
    throw new Error("mockup_id and mockup_uuid name the same photo mockup but hold different values. Send one of them.");
  }
  const id = mockupId ?? mockupUuid;
  if (id === undefined) {
    throw new Error("Provide mockup_id (or mockup_uuid): the UUID of the photo mockup to render.");
  }
  return id;
}

type PhotoRenderArgs = Omit<TwoDSharedArgs, "mockup_uuid"> & {
  print_area_uuid?: string;
  surface_uuid?: string;
  coverage?: number;
  fit?: string;
  width?: number;
  height?: number;
};

/**
 * Render one photo mockup target named by argument rather than by tool.
 *
 * Shared by every name that takes the target as an argument, so the refusals
 * and the request are one implementation whichever of them is called.
 */
async function renderNamedTarget(args: PhotoRenderArgs, mockupUuid: string) {
  const hasPrintArea = args.print_area_uuid !== undefined;
  const hasSurface = args.surface_uuid !== undefined;
  if (hasPrintArea === hasSurface) throw new Error(ONE_TARGET);
  // The dial of the other kind of target is refused by name, in the words
  // the tool that owns that dial already refuses it with. Refusing is keyed
  // on the argument being written rather than on the value it holds: writing
  // it is the caller naming the option.
  if (hasSurface && args.fit !== undefined) throw new Error(TWO_D_REFUSED_OPTIONS.surface.fit);
  if (hasPrintArea && args.coverage !== undefined) {
    throw new Error(TWO_D_REFUSED_OPTIONS.print_area.coverage);
  }

  const sizing = {
    ...(args.coverage === undefined ? {} : { coverage: args.coverage }),
    ...(args.fit === undefined ? {} : { fit: args.fit }),
    ...(args.width === undefined ? {} : { width: args.width }),
    ...(args.height === undefined ? {} : { height: args.height }),
  };
  assertOneSizingAnswer(sizing, hasSurface ? "coverage" : "fit");
  return renderTwoD(
    { ...args, mockup_uuid: mockupUuid },
    hasSurface ? { surface_uuid: args.surface_uuid } : { uuid: args.print_area_uuid },
    sizing
  );
}

server.registerTool(
  "render_photo_mockup",
  {
    description:
      "Render a design onto a photo mockup set up earlier with create_photo_mockup. Costs 5 credits per render; the photo's setup is not charged again. Name exactly one target: a print_area_uuid (a bounded zone somebody drew on the product, such as a chest logo; sized by fit or by width + height) or a surface_uuid (a whole printable product or the main wall of a room photo, for an all-over print; sized by coverage or by width + height). Read both from get_photo_mockup. (In the dashboard, open Photo Mockups, then your mockup, then the Code tab: it has ready-to-run request code with both UUIDs filled in.) Returns print_files (each with an export_path) and a render_uuid. Family-name spelling of render_2d_surface and render_2d_print_area, which stay available and behave exactly as they did. Correct a print area with update_2d_print_areas and a surface that does not match the product with delete_photo_mockup_surface; the dashboard is for looking at the result.",
    inputSchema: renderPhotoMockupInput,
  },
  async (args) => renderNamedTarget(args, photoMockupId(args.mockup_id, args.mockup_uuid))
);

// ---------------------------------------------------------------------------
// Tool: render_2d_mockup
// ---------------------------------------------------------------------------

// The name the hosted server publishes render_photo_mockup under, and the name
// this package's single render tool had before the render was split in two.
// It is render_photo_mockup under a second name, with one difference in
// spelling: the mockup travels as `mockup_uuid`, as it does on
// render_2d_surface and render_2d_print_area and as that name always took it.
server.registerTool(
  "render_2d_mockup",
  {
    description:
      "Render a design onto a photo mockup set up earlier with create_photo_mockup. Costs 5 credits per render; the photo's setup is not charged again. Name exactly one target: a print_area_uuid (a bounded zone somebody drew on the product, such as a chest logo; sized by fit or by width + height) or a surface_uuid (a whole printable product or the main wall of a room photo, for an all-over print; sized by coverage or by width + height). Read both from get_2d_mockup. (In the dashboard, open Photo Mockups, then your mockup, then the Code tab: it has ready-to-run request code with both UUIDs filled in.) Returns print_files (each with an export_path) and a render_uuid. Second name of render_photo_mockup: the same tool and behavior, with the mockup passed as mockup_uuid. Correct a print area with update_2d_print_areas and a surface that does not match the product with delete_photo_mockup_surface; the dashboard is for looking at the result.",
    inputSchema: photoRenderInput({
      ...TWO_D_SHARED,
      ...PHOTO_RENDER_TARGET,
      ...PHOTO_BLEND_MODE,
    }),
  },
  async (args) => renderNamedTarget(args, args.mockup_uuid)
);

// ---------------------------------------------------------------------------
// Image to PSD: order a PSD made from a photo or from a description
// ---------------------------------------------------------------------------
//
// Ordering is two calls on purpose: a draft that charges nothing, then a
// confirm that charges the card on file. The confirm and a paid revision are
// the only tools in this package that spend money rather than credits, so
// their descriptions say so, say when not to call them, and carry
// destructiveHint for clients that ask before such a call. Every request here
// hands on the API's own refusal, including the payment page a 402 carries.

const IMAGE_TO_PSD = "/api/v1/image-to-psd";
const IMAGE_TO_PSD_PRICE =
  "Image to PSD: $49.50 launch price until January 31, 2027, then $99 per PSD. Usually ready within 24 hours. " +
  "Two free PSD revisions, then $19 each. Image changes before production are free.";
const IMAGE_TO_PSD_FILE_KEY =
  "the file_key from create_image_to_psd_upload_url, or from upload_local_file with kind \"image_to_psd\"";

const NORMALIZED_POINT = z
  .tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
  .describe("[x, y], each from 0 to 1 relative to the image's width and height");

const ORDER_ID = z.string().describe("The order's id, from create_image_to_psd_order or list_image_to_psd_orders.");

function imageToPsdAnswer(result: unknown, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ ...asRecord(result), ...extra }, null, 2) }] };
}

server.registerTool(
  "create_image_to_psd_upload_url",
  {
    title: "Get an Image to PSD upload URL",
    description:
      `Get a URL to upload one file for an Image to PSD order: the photo or artwork to turn into a PSD, a reference file, a mask for image changes, or a file that shows a revision. PUT the file's bytes to upload_url, then send file_key where it is asked for: artwork_key or reference_keys on create_image_to_psd_order, mask_file_key on request_image_to_psd_image_changes, attachment_file_keys on request_image_to_psd_revision. Accepted: png, jpg, jpeg, webp, gif, svg, pdf, ai, eps, psd, psb, tif, tiff. The URL takes one file and expires after expires_in seconds; files stay private to the account. When the file is on the machine running this server, upload_local_file with kind "image_to_psd" uploads it in one step. Costs 0 credits.`,
    inputSchema: {
      filename: z.string().min(1).max(255).describe("The file's name, e.g. tee-front.png. Only its extension is read."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ filename }) =>
    imageToPsdAnswer(await apiRequest({ method: "POST", path: `${IMAGE_TO_PSD}/uploads`, body: { filename }, handOnRefusal: true }))
);

server.registerTool(
  "create_image_to_psd_order",
  {
    title: "Start an Image to PSD order",
    description:
      `Start an Image to PSD order: a layered PSD mockup made from the user's photo or artwork (mode from_photo) or from a description (mode create_image). It lands in the account's PSD mockups, ready to render. This creates an unpaid draft at today's price and charges nothing; confirm_image_to_psd_order pays for it. from_photo needs artwork_key and can carry marks drawn on that photo or on a reference image: colour areas, print areas and notes. create_image needs brief_text; the user reviews an image first, asks for changes as often as they like, and the PSD is made from the image they approve. ${IMAGE_TO_PSD_PRICE} Returns the draft with its id, price_cents and currency. Show the user that price before anything is confirmed.`,
    inputSchema: {
      mode: z
        .enum(["from_photo", "create_image"])
        .describe("from_photo: turn the user's photo or artwork into a PSD. create_image: describe it, and approve an image first."),
      artwork_key: z.string().max(300).optional().describe(`Required for from_photo: the photo or artwork, as ${IMAGE_TO_PSD_FILE_KEY}.`),
      brief_text: z.string().max(5000).optional().describe("Required for create_image: what the PSD should show."),
      marks: z
        .array(
          z.object({
            type: z
              .enum(["color", "print_area", "note"])
              .describe("color: an area whose colour should change. print_area: where artwork goes. note: a remark about an area."),
            label: z.string().max(100).optional().describe("A short name, e.g. \"Body\" or \"Front print\"."),
            file_key: z
              .string()
              .max(300)
              .optional()
              .describe("The image this mark is drawn on: artwork_key or one of reference_keys. Leave it out for artwork_key."),
            shape: z.object({
              kind: z
                .enum(["rect", "polygon", "path", "point"])
                .describe("rect: two opposite corners. polygon: a closed outline, 3 points or more. path: a line of 2 points or more, or a brush stroke when it has a width. point: one spot, e.g. a pinned note."),
              points: z.array(NORMALIZED_POINT).min(1).max(500),
              width: z
                .number()
                .positive()
                .max(1)
                .optional()
                .describe("For a path painted with a brush: the brush width as a fraction of the image width."),
            }),
            color_hex: z
              .string()
              .regex(/^#[0-9A-Fa-f]{6}$/)
              .optional()
              .describe("For a color mark: the colour it should be, as #RRGGBB."),
            size: z
              .object({ width: z.number().positive().max(100000), height: z.number().positive().max(100000), unit: z.enum(["in", "cm", "mm", "px"]) })
              .optional()
              .describe("For a print_area mark: its printed size."),
            note: z.string().max(1000).optional().describe("Anything else about this area."),
          })
        )
        .max(50)
        .optional()
        .describe("from_photo only: areas marked on the photo or on a reference image, up to 50, with up to 5000 points in all."),
      product_type: z.string().max(200).optional().describe("The product, e.g. \"heavyweight t-shirt\"."),
      colors: z
        .array(
          z.object({
            name: z.string().min(1).max(64).describe("What the colour is called, e.g. \"Heather grey\"."),
            hex: z.string().regex(/^#[0-9A-Fa-f]{6}$/).describe("The colour as #RRGGBB."),
          })
        )
        .max(50)
        .optional()
        .describe("Colours the PSD should offer."),
      blank_brand: z.string().max(200).optional().describe("Blank manufacturer and model, e.g. \"Gildan 5000\"."),
      print_area: z
        .object({
          width: z.number().positive().max(100000),
          height: z.number().positive().max(100000),
          unit: z.enum(["in", "cm", "mm", "px"]),
          dpi: z.number().int().min(1).max(2400).optional().describe("Print resolution, when it matters."),
          placement: z.string().max(200).optional().describe("Where the print sits, e.g. \"left chest\"."),
        })
        .optional()
        .describe("The printable area's size, when it is known."),
      reference_keys: z.array(z.string()).max(20).optional().describe(`Reference files, each as ${IMAGE_TO_PSD_FILE_KEY}.`),
      notes: z.string().max(5000).optional().describe("Anything else."),
      source_query: z.string().max(500).optional().describe("What the user searched for before ordering, if anything."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ mode, ...brief }) => {
    // The API refuses these too; saying so here spares a round trip.
    if (mode === "from_photo" && !brief.artwork_key) {
      throw new ApiRequestError("from_photo needs artwork_key: upload the photo or artwork first.", "invalid_brief");
    }
    if (mode === "create_image" && !brief.brief_text?.trim()) {
      throw new ApiRequestError("create_image needs brief_text: describe the PSD the user needs.", "invalid_brief");
    }
    if (mode !== "from_photo" && brief.marks?.length) {
      throw new ApiRequestError("marks are drawn on the user's photo, so they go with mode from_photo.", "invalid_brief");
    }
    const result = asRecord(
      await apiRequest({ method: "POST", path: `${IMAGE_TO_PSD}/orders`, body: { brief: { mode, ...brief } }, handOnRefusal: true })
    );
    const draft = asRecord(result.data);
    const price =
      typeof draft.price_cents === "number"
        ? ` It costs ${(draft.price_cents / 100).toFixed(2)} ${String(draft.currency ?? "usd").toUpperCase()}.`
        : "";
    return imageToPsdAnswer(result, {
      next_step: `Nothing has been charged.${price} Tell the user the price, and call confirm_image_to_psd_order with this id only after they say yes.`,
    });
  }
);

server.registerTool(
  "confirm_image_to_psd_order",
  {
    title: "Pay for an Image to PSD order",
    description:
      `Pay for an Image to PSD draft and start the work. This charges the order's price_cents to the card on file for the account, at once and without a payment page. Call it only after the user has seen the price and said yes in this conversation; never on your own initiative, to test, or for an order the user did not ask for. ${IMAGE_TO_PSD_PRICE} If the PSD is not delivered within 3 business days of working time, the full amount is refunded; time an image waits for the user's review does not count. When the card cannot be charged (an account without a paid plan, no card on file, a declined card, or a payment the bank asks the cardholder to confirm), nothing is charged, the order stays a draft and the answer carries a payment link: give it to the user to pay there. Calling it again on an order that is already paid returns the order unchanged with charged false and charges nothing. Follow the order with get_image_to_psd_order.`,
    inputSchema: {
      order_id: ORDER_ID,
      idempotency_key: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe("Optional. A retried call with the same key gets the first call's result. An order is never charged twice either way."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ order_id, idempotency_key }) =>
    imageToPsdAnswer(
      await apiRequest({
        method: "POST",
        path: `${IMAGE_TO_PSD}/orders/${encodeURIComponent(order_id)}/confirm`,
        headers: { "Idempotency-Key": idempotency_key ?? randomUUID() },
        handOnRefusal: true,
      })
    )
);

server.registerTool(
  "list_image_to_psd_orders",
  {
    title: "List Image to PSD orders",
    description:
      "List the account's Image to PSD orders, newest first, unpaid drafts included. Each carries id, display_id (the short order number to show the user, e.g. IP-1042), mode, status, price_cents, currency, free_revisions_left, refund_by and, once delivered, delivered_mockup_uuid (the PSD mockup to render). status is pending_payment for a draft, then received. awaiting_files means paid with the files not in yet: the order was paid on the website before signing in, the user adds the files on the order page in the dashboard, and the refund clock starts when they arrive. A create_image order passes through image_in_progress, image_ready (an image waits for the user's review), image_changes_requested and image_approved; then in_production, quality_check and delivered. refunded and cancelled end an order. Costs 0 credits.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async () => imageToPsdAnswer(await apiRequest({ method: "GET", path: `${IMAGE_TO_PSD}/orders`, handOnRefusal: true }))
);

server.registerTool(
  "get_image_to_psd_order",
  {
    title: "Get an Image to PSD order",
    description:
      "Read one Image to PSD order: its status, the brief, every image version with the user's answer to it (image_proposals), the download_url of the delivered PSD, its revisions and can_request_revision. When status is image_ready, show the latest image_url to the user and ask whether to approve it or what to change. When status is awaiting_files, the order is paid and waits for its files: the user adds them on the order page in the dashboard. clock_paused is true while an image waits for that review; refund_by is when the full refund falls due if the PSD is not delivered. Links last one hour; read the order again for fresh ones. Costs 0 credits.",
    inputSchema: { order_id: ORDER_ID },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ order_id }) =>
    imageToPsdAnswer(
      await apiRequest({ method: "GET", path: `${IMAGE_TO_PSD}/orders/${encodeURIComponent(order_id)}`, handOnRefusal: true })
    )
);

server.registerTool(
  "approve_image_to_psd_image",
  {
    title: "Approve the Image to PSD image",
    description:
      "Approve the image waiting for review on a create_image order (status image_ready); the PSD is made from that image. Approve only an image the user has seen and accepted. Once approved the image is final; a change after delivery is a PSD revision. Costs 0 credits.",
    inputSchema: { order_id: ORDER_ID },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ order_id }) =>
    imageToPsdAnswer(
      await apiRequest({
        method: "POST",
        path: `${IMAGE_TO_PSD}/orders/${encodeURIComponent(order_id)}/image/approve`,
        handOnRefusal: true,
      })
    )
);

server.registerTool(
  "request_image_to_psd_image_changes",
  {
    title: "Ask for changes to the Image to PSD image",
    description:
      `Ask for changes to the image waiting for review on a create_image order (status image_ready). Say what should change in note, and where with either a mask (a PNG the size of the image, painted where the change goes, sent as ${IMAGE_TO_PSD_FILE_KEY}) or brush strokes over the image. Image changes are free and unlimited, and separate from PSD revisions. A new image version follows; read it with get_image_to_psd_order. Costs 0 credits.`,
    inputSchema: {
      order_id: ORDER_ID,
      note: z.string().min(1).max(5000).describe("What should change."),
      mask_file_key: z.string().max(300).optional().describe("A PNG the size of the image, painted where the change goes."),
      strokes: z
        .array(
          z.object({
            points: z.array(NORMALIZED_POINT).min(1).max(1000),
            width: z.number().positive().max(1).describe("Brush width as a fraction of the image width."),
          })
        )
        .max(100)
        .optional()
        .describe("Brush strokes over the areas to change, as an alternative to a mask. Up to 100 strokes and 10000 points in all."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ order_id, ...changes }) =>
    imageToPsdAnswer(
      await apiRequest({
        method: "POST",
        path: `${IMAGE_TO_PSD}/orders/${encodeURIComponent(order_id)}/image/changes`,
        body: changes,
        handOnRefusal: true,
      })
    )
);

server.registerTool(
  "request_image_to_psd_revision",
  {
    title: "Request an Image to PSD revision",
    description:
      `Ask for a change to a delivered Image to PSD order's PSD, within the original brief; a new product or a new angle is a new order. Two revisions per order are free. After that each revision costs $19, charged to the card on file at once: when free_revisions_left on get_image_to_psd_order is 0, tell the user about the $19 charge and call only after they say yes. One revision runs at a time per order. When the card cannot be charged, nothing is charged and the answer carries a payment link to give the user. Files that show the change go in attachment_file_keys, each as ${IMAGE_TO_PSD_FILE_KEY}.`,
    inputSchema: {
      order_id: ORDER_ID,
      note: z.string().min(1).max(5000).describe("The change needed, within the original brief."),
      attachment_file_keys: z.array(z.string()).max(10).optional().describe("Up to 10 files that show the change."),
      idempotency_key: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe("Optional. A retried call with the same key gets the first call's result and is never charged twice."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ order_id, note, attachment_file_keys, idempotency_key }) =>
    imageToPsdAnswer(
      await apiRequest({
        method: "POST",
        path: `${IMAGE_TO_PSD}/orders/${encodeURIComponent(order_id)}/revisions`,
        body: { note, attachment_file_keys: attachment_file_keys ?? [] },
        headers: { "Idempotency-Key": idempotency_key ?? randomUUID() },
        handOnRefusal: true,
      })
    )
);

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only start the stdio transport when this file is executed directly (the bin
// entrypoint). When imported (e.g. by the test suite) we expose `server` without
// connecting, so tests can introspect it over an in-memory transport.
// npx and global installs run the bin through a symlink, so compare real paths.
function isEntrypointPath(arg: string | undefined): boolean {
  if (arg === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return import.meta.url === pathToFileURL(arg).href;
  }
}
const isEntrypoint = isEntrypointPath(process.argv[1]);

if (isEntrypoint) {
  main().catch(() => {
    console.error("SudoMock MCP server failed to start. Check configuration and retry.");
    process.exit(1);
  });
}

export { server };
