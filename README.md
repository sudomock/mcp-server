<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://sudomock.com/Logo_Files/PNG/2x/logo-horizontal-light-icon-light-text@2x.png">
    <img src="https://sudomock.com/Logo_Files/PNG/2x/logo-horizontal@2x.png" alt="SudoMock" width="320">
  </picture>
</p>

# SudoMock MCP Server

> Generate photorealistic product mockups from Claude, Cursor, Windsurf, and VS Code.

[![sudomock/mcp-server MCP server](https://glama.ai/mcp/servers/sudomock/mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/sudomock/mcp-server)

[Model Context Protocol](https://modelcontextprotocol.io/introduction) server for the [SudoMock](https://sudomock.com) mockup generator and rendering API. Start from a free library of 6,900+ ready-made mockups or upload your own PSD template, place artwork onto smart objects, edit supported text layers, and get rendered image URLs, all through natural language.

## Quick Start

This is a local **stdio** server: your MCP client launches it as a child process
via `npx` and authenticates with your `SUDOMOCK_API_KEY`.

```bash
claude mcp add sudomock \
  -e SUDOMOCK_API_KEY=sm_your_key_here \
  -- npx -y @sudomock/mcp
```

Get your API key at [sudomock.com/dashboard/api-keys](https://sudomock.com/dashboard/api-keys).

<details>
<summary>JSON config for other clients (Cursor, Windsurf, VS Code)</summary>

```json
{
  "mcpServers": {
    "sudomock": {
      "command": "npx",
      "args": ["-y", "@sudomock/mcp"],
      "env": {
        "SUDOMOCK_API_KEY": "sm_your_key_here"
      }
    }
  }
}
```

</details>

## Hosted remote server

SudoMock also runs a hosted MCP server, so a client that supports remote servers
over HTTP needs nothing installed:

```bash
claude mcp add --transport http sudomock https://mcp.sudomock.com
```

The client opens a browser window where you sign in to SudoMock and approve
access, so no API key goes into the configuration. For any other client, point
its own remote HTTP MCP configuration with OAuth at the same address. Per-client
instructions: [Connect an agent](https://sudomock.com/docs/connect-an-agent).

Both connections serve the same tools and bill the same account. This package
adds one the hosted server cannot: an upload for a file that exists only on the
machine running the server.

## Tools

| Tool | Description | Credits |
|------|-------------|---------|
| `search_ready_made_mockups` | Search SudoMock's free library of ready-made mockups, or read one template by its `slug` | 0 |
| `list_mockups` | List the mockup templates in your own account; `folder_uuid` narrows them to one folder | 0 |
| `get_mockup_details` | Get smart object UUIDs, dimensions, blend modes; with `include_layers`, every layer and its UUID, including the layers inside smart objects | 0 |
| `render_mockup` | Render a mockup with artwork and/or editable text; `hidden_layers` leaves chosen layers out | 1 |
| `remove_background` | Get a transparent-PNG cutout at a public URL that stays available for 7 days | 5 |
| `check_seams` | Check whether a repeating pattern tile joins without a visible seam | 0 |
| `fix_seams` | Repair a pattern tile's seams so it repeats cleanly (always async) | 60 |
| `list_fonts` | List the fonts available for text layers, including your uploads | 0 |
| `create_upload_url` | Get an upload URL for a local file and the file URL it will have | 0 |
| `create_2d_mockup` | Create a photo mockup with its printable surfaces ready to render, with optional `print_areas` drawn on it from the start | 25 |
| `render_2d_surface` | Print artwork across a whole surface (all-over) | 5 |
| `render_2d_print_area` | Print artwork into one saved print area (a drawn zone) | 5 |
| `render_video` | Animate a mockup into a video clip (always async) | cost-based (one per account at no charge, then cost-based) |
| `upload_psd` | Upload a Photoshop PSD/PSB template (sync or async) | 0 |
| `list_2d_mockups` | List saved photo mockup templates; use `customizable_only` for shopper-ready items, `folder_uuid` for one folder | 0 |
| `get_2d_mockup` | Get one photo mockup's saved print areas and its surfaces, each with the geometry that says where it sits | 0 |
| `update_2d_print_areas` | Replace a photo mockup's print-area geometry | 0 |
| `delete_2d_mockup` | Delete a photo mockup template | 0 |
| `delete_photo_mockup_surface` | Delete one surface of a photo mockup, for a surface that does not match the product | 0 |
| `list_folders` | List the folders in your mockup library | 0 |
| `create_folder` | Create a folder, at the top of the library or inside another one | 0 |
| `move_to_folder` | Move mockups and folders into one folder, or to the top of the library | 0 |
| `create_image_to_psd_upload_url` | Get an upload URL and a `file_key` for a file that goes with an Image to PSD order | 0 |
| `create_image_to_psd_order` | Start an Image to PSD order as an unpaid draft, from a photo (`from_photo`) or a description (`create_image`) | 0, nothing is charged |
| `confirm_image_to_psd_order` | Pay for a draft with the card on file and start the work | $49.50 launch price until January 31, 2027, then $99 per PSD |
| `list_image_to_psd_orders` | List Image to PSD orders, drafts included | 0 |
| `get_image_to_psd_order` | Read one order: status, image versions, the delivered PSD and its revisions | 0 |
| `approve_image_to_psd_image` | Approve the image under review on a `create_image` order | 0 |
| `request_image_to_psd_image_changes` | Ask for changes to the image under review, with a note and a mask or brush strokes | 0 |
| `request_image_to_psd_revision` | Ask for a change to the delivered PSD | two free per order, then $19 each |
| `get_job` | Check the status of an async job by job_id | 0 |
| `wait_for_job` | Poll an async job until it succeeds or fails | 0 |
| `list_jobs` | List async render, video, upload, and photo mockup jobs | 0 |
| `get_account` | Check plan, credits, prepaid balance, and usage | 0 |
| `update_mockup` | Rename a mockup template | 0 |
| `delete_mockup` | Delete a mockup template | 0 |
| `create_webhook_endpoint` | Register a webhook for async job completion, pinned to an event naming | 0 |
| `list_webhook_endpoints` | List your webhook endpoints | 0 |
| `update_webhook_endpoint` | Edit or enable/disable a webhook endpoint | 0 |
| `delete_webhook_endpoint` | Delete a webhook endpoint | 0 |
| `rotate_webhook_secret` | Rotate a webhook signing secret | 0 |
| `test_webhook_endpoint` | Send a signed `webhook.test` event | 0 |
| `list_webhook_deliveries` | List delivery attempts for an endpoint | 0 |
| `replay_webhook_delivery` | Replay a single failed delivery | 0 |
| `replay_failed_webhook_deliveries` | Replay every failed delivery for an endpoint | 0 |

### Both spellings work

The product calls its two kinds of template PSD mockups and photo mockups, and
the tools answer to those names too. Nothing above was renamed: every name in
the table keeps working exactly as it always has, and the spelling beside it is
the same tool with the same arguments. Reach for either.

| Name in the table | Also answers to |
|------|------|
| `list_mockups` | `list_psd_mockups` |
| `get_mockup_details` | `get_psd_mockup` |
| `update_mockup` | `update_psd_mockup` |
| `delete_mockup` | `delete_psd_mockup` |
| `render_mockup` | `render_psd_mockup` |
| `create_2d_mockup` | `create_photo_mockup` |
| `list_2d_mockups` | `list_photo_mockups` |
| `get_2d_mockup` | `get_photo_mockup` |
| `update_2d_print_areas` | `update_photo_mockup_print_areas` |
| `delete_2d_mockup` | `delete_photo_mockup` |
| `render_2d_surface`, `render_2d_print_area` | `render_photo_mockup` |
| `get_2d_mockup` | `get_2d_mockup_details` |
| `test_webhook_endpoint` | `send_webhook_test_event` |
| `render_photo_mockup` | `render_2d_mockup` |

`render_photo_mockup` is the one that is not simply a second name for a single
tool. It renders either kind of target from one tool: pass the mockup as
`mockup_id` and name exactly one of `surface_uuid` (sized by `coverage` or an
explicit `width` + `height`) or `print_area_uuid` (sized by `fit` or an
explicit `width` + `height`). Picking the target by picking a tool, with
`mockup_uuid`, is what `render_2d_surface` and `render_2d_print_area` still do.
`render_2d_mockup` is `render_photo_mockup` under a second name, with the
mockup passed as `mockup_uuid`.

### Async jobs

`render_mockup`, `upload_psd`, `create_2d_mockup`, and both photo mockup render tools
accept `is_async: true`, and `render_video` and `fix_seams` are always async. These return a
`job_id` immediately (HTTP 202) instead of a final result. (`create_2d_mockup`
and the photo mockup render tools are synchronous by default and return the mockup /
render directly.) Poll it with `get_job`, or let `wait_for_job` block until the job
reaches a terminal status and hands back `result_url`, `mockup_uuid`,
`credits_charged`, and `payg` (`{credits, unit_price, cost}` for pay-as-you-go
jobs, otherwise `null`).

For a photo mockup render, pick the tool that matches the target you read from
`get_2d_mockup`. Every printable product in the photo, and the main wall of a
room photo, is a surface with its own `surface_uuid`: `render_2d_surface`
prints across the whole of one, and takes either a `coverage` percentage or an
explicit `width` + `height`. A print area
is a bounded zone somebody drew on a product, such as a chest logo:
`render_2d_print_area` takes its `print_area_uuid`, and either a `fit` or an
explicit `width` + `height`. A product can have both, and they are separate
targets, and a saved print area does not close off the surface it sits on.

Sizing has one answer per render: send the relative option or the exact box,
never both, and send `width` and `height` together. `position`, `offset_x`,
`offset_y` and `rotation` place the artwork on either kind of target. Anything
you leave out is left out of the request, so the renderer's own default
applies rather than a copy of it kept here.

Each entry in a photo mockup's `surfaces` carries a `label`, what the surface
is, such as `pillow` or `wall`, and the geometry that says where it sits on the
source image: `points`, its four `[x, y]` corners, and `bbox`, its
`{x, y, width, height}` box, both in source-image pixels. That is what lets you
see a surface before you render onto it, and tell a surface that matches the
product from one that does not. Drop the second with
`delete_photo_mockup_surface`, which takes the mockup's `mockup_id` and that
`surface_uuid`, cannot be undone, and hands back the surfaces and print areas
the mockup has left. A mockup always keeps at least one surface, so deleting
its only one is refused with a conflict.

`update_2d_print_areas` replaces a mockup's print areas, and takes an optional
`print_area_id` on each area: an area that sends one of the mockup's ids keeps
it, and an area without one gets a new id. `create_2d_mockup` takes the same
`print_areas` list, so a mockup can be created with its areas already drawn
instead of created and then updated.

### Patterns

`tile` repeats the artwork as a pattern across the whole target, and
`tile_spacing` leaves a gap between the tiles: a percentage of the tile size,
0 to 100, so the horizontal gap is that percent of the tile width and the
vertical gap that percent of the tile height. It is used only when `tile` is
true.

- On a PSD template both go in a `smart_objects` entry's `asset` on
  `render_mockup`. `size` is one tile, `fit` places the artwork inside each
  tile, and `position` sets where the grid starts.
- `render_video` takes them as parameters for the smart object it fills, with
  `asset_width` and `asset_height` as the size of one tile.
- The photo mockup render tools take them as parameters. The sizing answer
  (`coverage`, `fit`, or `width` and `height`) is one tile, and `position` with
  `offset_x` and `offset_y` sets where the grid starts.

A tile needs a size; without one the API answers 422.

Check the tile with `check_seams` before you render it. It answers at once, at
no charge, with `status`: `seamless`, `faint_seam` or `visible_seam`. `seams`
lists each side that does not join cleanly, `left_right` (where the right edge
meets the left) or `top_bottom` (where the bottom edge meets the top), with the
pixel ranges along it. `fixable` and `unfixable_reason` (`transparent_edges` or
`too_large`) say whether the tile can be repaired, and `previous_fix` holds your
latest fix of the same image, if there is one. Pass `crop_aspect`, the width
divided by the height of one tile in your render, to check the image cropped to
that shape the way `fit: "crop"` crops it.

`fix_seams` takes the same input and repairs the tile so it repeats without a
visible seam. It is always async: read the job with `get_job` or
`wait_for_job`. The finished job carries `result_url`, `alternative_url` (a
second repaired version when one is available, otherwise `null`),
`result_status` (the seam check of the result), `changes` (`edges`,
`whole_tile` or `rearranged`) and `fine_detail` (`unchanged` or `softer`); while
it runs, `stage` reads `queued`, `fixing` or `finishing`.
A fix that fails with `error_code` `TILE_NOT_FIXABLE` carries
`error_details.reason`: `not_a_pattern_tile` or `no_clean_result`.
Seam fix: 60 credits, refunded automatically if the fix fails; seam check: free.

### Background removal

`remove_background` returns a transparent-PNG URL valid for 7 days. You can
pass that URL straight back as `artwork_url` during that window. To clean
artwork inline during a single render instead, pass
`remove_background: true` to `render_mockup` or either photo mockup render tool. Either way it
costs 5 credits per artwork, refunded automatically if processing fails.

### Image to PSD

Image to PSD is a layered PSD mockup made for you, from your photo or artwork or
from a description. It lands in your PSD mockups, ready to render. Image to PSD:
$49.50 launch price until January 31, 2027, then $99 per PSD. Usually ready
within 24 hours. Two free PSD revisions, then $19 each. Image changes before
production are free. If the PSD is not delivered within 3 business days, the
full amount is refunded; time an image waits for your review does not count.

Ordering takes two calls. `create_image_to_psd_order` opens an unpaid draft and
charges nothing; `confirm_image_to_psd_order` charges the card on file for the
account. Both tool descriptions tell the agent to confirm only after you have
seen the price and said yes, and the two tools that can charge
(`confirm_image_to_psd_order` and `request_image_to_psd_revision`) carry
`destructiveHint`, so a client that asks before such a call asks here. When the
card cannot be charged, nothing is charged, the order stays a draft and the
answer carries a payment link to pay it on.

A photo or a file for the order goes up with `upload_local_file` and
`kind: "image_to_psd"`, which answers a `file_key`, or with
`create_image_to_psd_upload_url` when the file is not on this machine.

### Webhooks

Register an endpoint with `create_webhook_endpoint` to be notified when async
jobs finish. Deliveries are signed with TWO headers: `X-SudoMock-Signature`
(a hex HMAC-SHA256 over `${timestamp}.${rawBody}` using the secret returned at
creation/rotation) and `X-SudoMock-Timestamp` (unix seconds). Verify in constant
time and reject if `|now - timestamp| > 300s`.

Render, upload, and video job deliveries use
`{event, job_id, kind, status, result_url, error, created_at}`. The typed photo
mockup creation events add `version`, `mockup_id`, `name`, and either
`print_areas` (`ready`) or `reason` (`rejected`). The typed photo mockup render
events carry `mockup_id`, `result_url`, a public `{error_code, message}` failure
when applicable, and optional `export_format` / `duration_ms`. Event types:
`render.succeeded`, `render.failed`, `upload.succeeded`, `video.succeeded`,
`video.failed`, `photo_mockup.ready`, `photo_mockup.rejected`,
`photo_mockup.failed`, `photo_mockup_render.succeeded`,
`photo_mockup_render.failed`, `seam_fix.succeeded`, `seam_fix.failed`,
`webhook.test`. Seam fix deliveries carry `result_url` and `alternative_url`.

The five photo mockup events also have a legacy spelling: `2d_mockup.ready`,
`2d_mockup.rejected`, `2d_mockup.failed`, `2d_render.succeeded`,
`2d_render.failed` (with `kind` `2d_create` / `2d_render` in the payload).
Which spelling an endpoint receives is its `event_naming` pin, set at
`create_webhook_endpoint` and returned on every endpoint: `current` (the names
above) or `legacy`. A create without a pin takes `current` only when
`event_types` names photo mockup events by their family names alone, and
`legacy` otherwise, including an empty list. Endpoints registered before the pin
existed stay on `legacy`, so a receiver written against the old names keeps
working unchanged. Once that receiver handles the new names, move it with
`update_webhook_endpoint` and `event_naming: "current"`; sent on its own, the
re-pin re-spells the endpoint's stored subscription list to match.

### Logs

Each tool call writes one JSON line to stderr, which your MCP host keeps in its
log file: the tool name, how long the call took, and whether it succeeded, for
example `{"event":"mcp_tool_call","tool":"list_mockups","duration_ms":312,"ok":true}`.
Arguments, API keys, file contents and API responses are never logged. Every
API request identifies this package as `mcp-stdio/<version>` in its
`User-Agent` and `X-SudoMock-Client` headers.

## Pricing and account limits

Subscriptions from **$0.002** per render. Without one, from **$0.05** per render, the same
rate standalone mockup APIs charge on a paid plan. Funding the balance takes a **$5**
minimum first payment. Video is priced separately. Without a subscription, a
photo mockup render is a flat **$0.15**. Turning a product photo into a
photo mockup is a one-time **$0.10** setup per photo, not a render price.

A new account starts with **500 credits, granted once**, and needs no card to spend
them. Until a card is verified and the $5 minimum is funded, that account is in
trial, and every render it makes is watermarked and capped at **1,024 px**. It can
keep **5** PSD templates, run **one** render at a time, and a template that has gone
13 days without a render is removed.

Funding the balance gives full-size output without a watermark, room for **500**
stored templates, **25** renders at a time alongside **10** concurrent uploads, and
templates that stay until you delete them.

Trial is not a separate plan. It is the unfunded state of the pay-as-you-go tier, so
`get_account` reports the same tier before and after funding; the balance is what
changes.

Because of that, an account paying as it goes has no monthly allowance, and
`get_account` reports `credits_limit` and `credits_remaining` as `0` while the
account is perfectly able to pay. Read `prepaid_balance` alongside them, or read
`funding_summary`, which states both in one line and never reports a funded account
as `0 / 0`.

## Example requests

- "List my mockup templates"
- "Render the t-shirt mockup with this design: https://example.com/logo.png"
- "Replace the editable headline text, then render the mockup"
- "Cut out the background from this product photo, then render it on the tote bag"
- "List my photo mockups, then render the first one with this artwork: https://example.com/logo.png"
- "Render this design asynchronously and wait for it to finish"
- "Queue that photo mockup render async and give me the job id to track"
- "Check this pattern tile for seams, fix it if needed, then render it on the leggings mockup"
- "Animate the hoodie mockup into a 5-second video clip"
- "Upload this PSD as a new template: https://example.com/mockup.psd"
- "Set up a webhook at https://example.com/hooks so I get notified when renders finish"
- "How many credits do I have left?"

## Links

- [Dashboard](https://sudomock.com/dashboard): manage mockups and API keys
- [API Docs](https://sudomock.com/docs): the full REST API reference
- [Pricing](https://sudomock.com/pricing)
- [Status](https://sudomock.statuspage.io): service uptime

## License

MIT
