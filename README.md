# vimeOpen

vimeOpen is a self-hosted, Vimeo-URL-compatible adaptive video service for Cloudflare. It imports a Vimeo library, preserves numeric video IDs, creates multi-bitrate HLS renditions, and serves iframe URLs that can replace `player.vimeo.com` by changing only the hostname.

```html
<!-- Before -->
<iframe
  src="https://player.vimeo.com/video/123456789?background=1&autoplay=1"
  allow="autoplay; fullscreen; picture-in-picture"
></iframe>

<!-- After -->
<iframe
  src="https://vimeopen.<your-workers-subdomain>.workers.dev/video/123456789?background=1&autoplay=1"
  allow="autoplay; fullscreen; picture-in-picture"
></iframe>
```

The project is intended for people who want to move owned videos away from a recurring hosted-video subscription while retaining adaptive streaming and existing iframe IDs. Cloudflare usage and storage are still billed according to the resources consumed.

## What it provides

- Vimeo-compatible `/video/<id>` iframe URLs.
- Adaptive HLS playback using native HLS on Safari/iOS and pinned `hls.js` elsewhere.
- Aspect-ratio-safe square, portrait, landscape, rotated, and unusual-size transcoding.
- Durable, resumable Vimeo library imports and manual uploads.
- Retained originals, versioned renditions, rollback, publish/unpublish, retry, and deletion.
- A Cloudflare Access-protected admin interface.
- Vimeo metadata, privacy state, captions, and numeric video ID preservation.
- No Vimeo requests after a video has been successfully imported and published.

## Architecture

```mermaid
flowchart LR
    Vimeo["Vimeo API / source media"] --> Import["Import Workflow"]
    Admin["Access-protected admin"] --> Import
    Admin --> Upload["Resumable upload"]
    Import --> R2["R2 originals"]
    Upload --> R2
    R2 --> Container["FFmpeg Container"]
    Container --> Streams["R2 adaptive HLS"]
    Import --> D1["D1 metadata and job state"]
    Container --> D1
    Player["Public Worker player"] --> D1
    Player --> Streams
```

Cloudflare resources:

| Resource | Purpose |
|---|---|
| Workers | Public player, admin API, media responses, and static assets |
| D1 | Videos, versions, imports, upload state, and current-version pointers |
| R2 | Original sources, HLS playlists, fMP4 segments, captions, and posters |
| Workflows | Durable Vimeo scans, imports, retries, and transcode orchestration |
| Containers | FFmpeg/ffprobe processing with at most two `standard-2` instances; needed only while importing, uploading, or re-encoding |
| Browser Rendering | Public Vimeo HLS source discovery when direct API files are unavailable |
| Cloudflare Access | Account-member-only authentication for `/admin/*` |

Versioned media receives immutable caching, ETags, range support, and appropriate HLS MIME types. A replacement becomes current only after its complete playlist and segment graph exists in R2.

## Requirements

- Node.js 22 or newer.
- Docker running locally so Wrangler can build the FFmpeg container image.
- A Cloudflare account with Workers Paid during setup and whenever importing, uploading, or re-encoding video. After encoding, the service can be switched to its playback-only deployment and the account can return to Workers Free.
- Permission to create Workers, D1, R2, Workflows, Containers, Browser Rendering, and secrets.
- A Cloudflare Zero Trust organization.
- A Vimeo API app and authenticated personal access token with `public`, `private`, and `video_files` scopes.

The `video_files` scope and direct source/download links can depend on the Vimeo account plan. Publicly playable videos can fall back to the public player's HLS source. Videos Vimeo does not expose remain listed as individual failures and can be uploaded manually.

## Automated setup

Install dependencies and authenticate Wrangler:

```sh
npm ci
npx wrangler login
```

Complete the two short dashboard prerequisites below, load the resulting Cloudflare API token without placing the value in shell history, and run setup:

```sh
read -s CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
npm run setup
```

If Wrangler can access more than one account, select the target account:

```sh
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
read -s CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
npm run setup
```

The setup command:

1. Verifies the Wrangler login and selected account.
2. Builds the clients, generates binding types, type-checks, and runs all tests.
3. Deploys the Worker, Workflows, Browser binding, and FFmpeg Container.
4. Lets Wrangler automatically provision D1 and R2.
5. Detects the resulting `workers.dev` origin.
6. Generates a random 256-bit Vimeo-token encryption key and installs it as a Worker secret.
7. Stores the public Worker origin as a secret for background source discovery.
8. Applies all D1 migrations.
9. Configures Cloudflare Access for `/admin/*`.
10. Installs the Access issuer and audience secrets used for defense-in-depth JWT validation.
11. Runs a production health check and prints the player and admin URLs.

The generated encryption key is never printed. Rerunning setup preserves an existing encryption key rather than rotating it.

To use a custom domain instead of the emitted `workers.dev` URL:

```sh
export VIMEOPEN_PUBLIC_ORIGIN="https://video.example.com"
read -s CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
npm run setup
```

The custom domain must already route to this Worker before the final health check.

### What still requires dashboard setup

Wrangler provisions and deploys the application resources, but it does not currently create Cloudflare Access applications or policies. The setup script handles Access through Cloudflare's API; creating the narrowly scoped API token itself remains a dashboard action.

#### 1. Activate Cloudflare Zero Trust

If the account has never used Zero Trust:

1. Open the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/).
2. Select the target account.
3. Complete onboarding and choose a unique team name. This creates a domain such as `your-team.cloudflareaccess.com`.
4. Leave the Cloudflare identity provider enabled. New Zero Trust organizations normally add it by default.

The setup script discovers the team domain through the API. You do not need to copy it into a configuration file.

#### 2. Create the Access configuration token

1. Open [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens).
2. Select **Create Token**, then **Create Custom Token**.
3. Add these account permissions with **Edit** access:
   - **Access: Apps and Policies**
   - **Access: Organizations, Identity Providers, and Groups**
   - **Access: Service Tokens** (only needed for [scripted uploads](#scripted-uploads))
4. Under account resources, include only the account that will host vimeOpen.
5. Create and copy the token.
6. Read it into `CLOUDFLARE_API_TOKEN` with hidden input, as shown above. Do not put it in `.dev.vars`, `wrangler.jsonc`, source control, or shell history.

The token is used only by the local setup script. It is never installed in the Worker.

If setup is run without this token, the public service is still deployed, but `/admin/*` deliberately remains locked. Finish Access later using the exact account ID and hostname printed by setup:

```sh
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
export VIMEOPEN_HOSTNAME="vimeopen.your-subdomain.workers.dev"
read -s CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
npm run setup:access
```

#### Manual Access fallback

If the API script cannot configure an older or organization-managed Zero Trust account:

1. In **Zero Trust → Integrations → Identity providers**, add or edit **Cloudflare**.
2. Enable **Restrict to account members**.
3. In **Zero Trust → Access controls → Applications**, create a self-hosted application.
4. Set its public hostname to `your-vimeopen-host/admin/*`.
5. Select only the Cloudflare identity provider and enable automatic redirect.
6. Create an Allow policy whose Include selector is **Cloudflare Account Member** for the current account.
7. Copy the application's audience tag and the Zero Trust team domain.
8. Install both values interactively:

```sh
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
```

Do not add One-time PIN as an allowed login method. Admin handlers independently verify the Access JWT issuer, audience, signature, and expiry.

Cloudflare's [identity provider documentation](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/) and [Access policy selector reference](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) contain the current dashboard names and screenshots.

## Create the Vimeo credentials

This step belongs to Vimeo and cannot be performed by Wrangler:

1. Sign in as the primary owner of the Vimeo library.
2. Open [Vimeo My Apps](https://developer.vimeo.com/apps) and select **Create an app**.
3. Give the app a name and description. A personal migration can be limited to your own account.
4. Open the created app and copy its **Client ID**. This is the app ID requested by vimeOpen; the client secret is not needed.
5. Under **Authentication → Generate Access Token**, choose **Authenticated (you)**.
6. Select the `public`, `private`, and `video_files` scopes.
7. Generate and copy the personal access token.

Vimeo's [API app walkthrough](https://help.vimeo.com/hc/en-us/articles/12427832381457-How-to-create-an-API-app) and [personal access token walkthrough](https://help.vimeo.com/hc/en-us/articles/12427789081745-How-to-generate-a-personal-access-token) include screenshots of these controls.

Treat the Vimeo token like a password. vimeOpen sends it only to the protected admin endpoint, verifies that it belongs to the supplied app, encrypts it with AES-256-GCM, and deletes the encrypted copy when the import finishes or after seven days.

## Import a Vimeo library

1. Open the admin URL printed by setup.
2. Authenticate with the normal Cloudflare account login and MFA.
3. Open **Imports**, enter the Vimeo app ID and personal access token, and select **Scan library**.
4. Wait for the durable scan to finish. The page may be closed safely.
5. Review video count, source bytes, duration, projected adaptive storage, and warnings.
6. Confirm the import.

The importer paginates the entire uploaded-video library, retains every numeric Vimeo ID, imports metadata/privacy/captions, and creates deterministic child transcode jobs. Publicly viewable and embeddable videos publish automatically; private, password-protected, members-only, or restricted videos remain unpublished.

Source preference is:

1. Original/source download.
2. Highest-quality progressive download.
3. Authenticated Vimeo HLS.
4. Public player HLS for publicly playable videos.

If Cloudflare Browser Rendering cannot resolve a public player because Vimeo presents a challenge, the import stays visible with per-video errors. The admin can attach validated `vimeocdn.com` HLS URLs or the files can be uploaded manually. Transfer, remuxing, encoding, R2 upload, verification, and publishing all run on Cloudflare and continue after the browser closes.

## Replace existing embeds

Keep the iframe path, numeric ID, query parameters, and iframe attributes. Change only the hostname:

```text
https://player.vimeo.com/video/123456789
```

becomes:

```text
https://vimeopen.<your-workers-subdomain>.workers.dev/video/123456789
```

If the parent website has a Content Security Policy, add the exact deployed hostname to `frame-src`:

```text
frame-src 'self' https://vimeopen.<your-workers-subdomain>.workers.dev https://player.vimeo.com;
```

Keep Vimeo in the policy while testing. Remove it only after every embed has migrated.

## Adaptive streaming and aspect ratios

FFmpeg creates four-second fragmented-MP4 HLS segments with aligned closed GOPs and shared AAC-LC audio. The normal ladder uses 360p, 540p, 720p, and 1080p envelopes, omitting levels larger than the source.

For every input, the transcoder:

1. Reads coded dimensions, sample/display aspect ratio, frame rate, and rotation.
2. Physically normalizes rotation and square pixels.
3. Fits the video into orientation-appropriate rendition boxes without cropping, stretching, or upscaling.
4. Rounds dimensions to even H.264 sizes.
5. Adds an exact source-sized top rendition when useful.

Examples include `360×360` square, `360×640` portrait, `640×360` landscape, `480×360` 4:3, and `360×450` 4:5 outputs. The player defaults to `object-fit: contain`; use `fit=cover` explicitly when cropping is desired.

## Query compatibility

The iframe URL accepts Vimeo-style booleans as either `1`/`0` or `true`/`false`. With `background=1`, autoplay, mute, loop, and hidden controls become defaults; explicit values override them.

| Parameter | Support |
|---|---|
| `background`, `autoplay`, `muted`, `loop`, `controls` | Supported |
| `autopause` | Supported; defaults on. Use `autopause=0` for simultaneous playback |
| `playsinline` | Supported; defaults on |
| `keyboard` | Space/K playback, arrow seeking, M mute, F fullscreen, P picture-in-picture |
| `pip`, `fullscreen` | Supported through native browser capabilities and controls |
| `airplay`, `chromecast` | Native remote-playback capability flags where supported |
| `quality`, `initial_quality` | Selects an initial hls.js rendition and then returns to adaptive streaming |
| `min_quality`, `max_quality` | Constrains hls.js adaptive selection to available renditions |
| `cc` | Disables HLS text tracks when false |
| `texttrack`, `defaultTextTrack` | Selects an available language such as `en`, `en-US`, or `en.captions` |
| `preload` | Supports `none`, `metadata`, `auto`, and the `_on_hover` variants |
| `transparent` | `transparent=0` uses a black canvas |
| `#t=1m2s`, `t`, `startTime` | Starts at the requested timecode |
| `poster` | Overrides the imported poster URL |
| `fit=cover` | vimeOpen extension; the default is `contain` |
| `dnt` | Always satisfied: no viewer analytics, advertising, or tracking cookies |

Quality constraints apply to the hls.js path. Safari/iOS uses native HLS and lets the operating system choose adaptive renditions.

Harmless no-ops because vimeOpen has no Vimeo branding or decorative chrome: `badge`, `byline`, `color`, `colors`, `play_button_position`, `portrait`, `title`, `unmute_button`, and `vimeo_logo`. Width and height belong on the parent iframe or CSS.

Not implemented: multiple audio-track selection, chapters, custom Chromecast/AirPlay buttons, interactive-video features, granular native-control visibility, `skipping_forward`, transcripts, thumbnail selection, Ask AI, and segmented-playback controls. Those require additional imported data or a custom control layer.

## Storage layout

```text
sources/<video-id>/<version-id>/original
streams/<video-id>/<version-id>/master.m3u8
streams/<video-id>/<version-id>/<rendition>/*
streams/<video-id>/<version-id>/captions/*
streams/<video-id>/<version-id>/poster.jpg
```

Originals and old versions are retained for rollback and re-encoding until deleted in admin.

## Operations

Run the complete validation suite:

```sh
npm run check
```

Deploy later changes and apply pending migrations:

```sh
npm run deploy
```

Develop locally:

```sh
npm run dev
```

Inspect production logs:

```sh
npx wrangler tail
```

The admin supports listing, filtering, publishing, unpublishing, resumable manual upload, replacement, retry, rollback, and deletion. Manual uploads are limited to 2 GiB and 15 minutes; Vimeo imports stream without that manual-upload ceiling.

### Scripted uploads

Scripts, CI jobs, and agents can upload without a browser by using a Cloudflare Access [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/). Access validates the token at the edge and issues the same signed JWT a person receives, so the Worker's admin JWT check is unchanged.

Create the token and its Service Auth policy by setting `VIMEOPEN_SERVICE_TOKEN_NAME` when running `npm run setup` or `npm run setup:access` (the Access configuration token needs the **Access: Service Tokens** permission):

```sh
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
export VIMEOPEN_HOSTNAME="video.example.com"
export VIMEOPEN_SERVICE_TOKEN_NAME="vimeopen-uploader"
read -s CLOUDFLARE_API_TOKEN
export CLOUDFLARE_API_TOKEN
npm run setup:access
```

Cloudflare reveals a service token's secret only once, so setup writes the new credentials to `.vimeopen-service-token.json` (mode 600, gitignored; override with `VIMEOPEN_SERVICE_TOKEN_FILE`) and never prints them. Move them into a secret manager and delete the file. Rerunning setup reuses the existing token and only ensures it is admitted; to rotate, refresh or delete the token in **Zero Trust → Access controls → Service credentials**. The token expires after one year by default (`VIMEOPEN_SERVICE_TOKEN_DURATION`, for example `17520h`).

The account-member browser policy stays in place. Setup accepts only that policy and Service Auth policies that name specific service tokens; any other policy on the admin application stops setup for review.

Upload a file, wait for the transcode, and publish it:

```sh
export VIMEOPEN_CREDENTIALS_FILE=.vimeopen-service-token.json   # or set the three variables below
# export VIMEOPEN_ORIGIN=https://video.example.com
# export CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=...
npm run upload -- ./launch.mp4 --id launch-2026 --title "Launch video" --publish
```

The command reads the duration with `ffprobe` (pass `--duration` if FFmpeg is not installed), uploads 16 MiB parts with retries, polls until the version is `ready` or `failed`, and prints JSON with the video ID, version ID, status, published state, and iframe URL. Use `--replace` to upload a new version of an existing ID and `--no-wait` to return as soon as the upload is complete. The full deployment (`npm run deploy`) must be active; playback-only mode has no upload API.

## Paid encoding and Free playback

Workers Paid is required while vimeOpen imports, uploads, replaces, retries, or re-encodes video because those operations run FFmpeg in Cloudflare Containers. Containers are not used to serve an already encoded video. Normal playback reads metadata from D1 and streams HLS playlists and segments from R2 through the Worker.

Each transcode gets its own Container instance. The application force-destroys that instance as soon as FFmpeg succeeds or fails; it does not keep an encoder warm for future work. A second, durable Workflow cleanup request independently destroys the instance, and a 10-second idle watchdog force-destroys it if an interrupted request bypasses both normal cleanup paths. Cold starts are an intentional tradeoff for avoiding idle Container compute.

After every upload, import, and transcode has completed, replace the full deployment with the playback-only Worker:

```sh
npm run deploy:playback
```

The command runs the test suite, validates the playback-only build, discovers the exact D1 and R2 resources on the active deployment, refuses to continue while D1 reports active work, and then deploys `wrangler.playback.jsonc` to the same Worker. The public `/video/*` and `/media/*` URLs, D1 database, R2 bucket, videos, and scheduled credential-expiry cleanup remain unchanged. The deployment removes the Container, Durable Object, Workflow, and Browser Rendering bindings, then deletes vimeOpen's Container application so it no longer leaves a paid-only resource behind. Cloudflare requires the historical Durable Object class export to remain in the Worker, but it has no playback binding and cannot start a Container. `/admin/*`, imports, uploads, and encoding are disabled. The Container application is recreated automatically the next time `npm run deploy` runs on Workers Paid.

Verify several public player URLs after this deployment. Then downgrade the Workers subscription in the Cloudflare dashboard:

1. Open **Manage Account → Billing → Subscriptions**.
2. Find the Workers subscription under **Active Subscriptions**.
3. Select **Change** or **Cancel**, choose **Free**, and confirm.

Cloudflare says downgrades take effect at the end of the current billing period and do not refund unused time. Make the change at least 24 hours before the billing date if the next renewal should be avoided.

To import or upload more video later:

1. Upgrade the account to Workers Paid.
2. Restore the complete application with `npm run deploy`.
3. Import, upload, replace, or retry video and wait until all work finishes.
4. Run `npm run deploy:playback` again and verify playback.
5. Return the Workers subscription to Free if desired.

Do not downgrade the account while the full `wrangler.jsonc` deployment is active. It contains a paid-only Container binding. Deploy playback-only mode first.

The Workers subscription is account-wide. If the same Cloudflare account runs other projects that require Workers Paid or Containers, keep the paid subscription; playback-only mode only removes vimeOpen's Container application.

## Cost model

There are two distinct cost phases:

| Phase | Required plan | Main costs |
|---|---|---|
| Import, upload, replace, retry, or re-encode | Workers Paid, currently a $5 USD monthly minimum | Container compute plus R2 storage and operations; usage beyond included allowances is billed |
| Playback-only after `npm run deploy:playback` | Workers Free is sufficient within its limits | No Workers subscription; R2 storage/operations above the R2 free tier can still be billed |

Current published Cloudflare allowances and rates:

- **Containers:** unavailable on Workers Free. The $5 Workers Paid minimum currently includes 375 vCPU-minutes, 25 GiB-hours of memory, and 200 GB-hours of disk per month. Additional usage is $0.000020 per vCPU-second, $0.0000025 per GiB-second, and $0.00000007 per GB-second. A `standard-2` instance provisions 1 vCPU, 6 GiB memory, and 12 GB disk. Charges start when an instance receives a request or is manually started. vimeOpen destroys each encoder immediately when its transcode ends, with a 10-second force-destroy watchdog as a last resort; it does not retain warm encoders between jobs.
- **Workers Free playback:** 100,000 dynamic Worker requests per day and 10 ms CPU time per invocation. Each player request, playlist, and HLS segment routed through `/video/*` or `/media/*` counts toward Worker usage, so video playback creates many requests. Static player assets are free and unlimited, but Free-plan dynamic requests stop working after the daily limit is exceeded.
- **D1 Free:** 5 million rows read per day, 100,000 rows written per day, and 5 GB total storage.
- **R2 Standard free tier:** 10 GB-month of storage, 1 million Class A operations, and 10 million Class B operations per month, with free Internet egress. Above that tier, current Standard rates are $0.015 per GB-month, $4.50 per million Class A operations, and $0.36 per million Class B operations.

Retained originals and all adaptive renditions count toward R2 storage. Encoding also creates many segment writes; playback creates segment reads. Consequently, downgrading Workers to Free removes the $5 Workers subscription but does not guarantee a $0 Cloudflare bill if the library or view volume exceeds R2's free tier.

Pricing and included allowances change. Review the current [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Containers pricing](https://developers.cloudflare.com/containers/pricing/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), and [Cloudflare subscription cancellation guide](https://developers.cloudflare.com/billing/manage/cancel-subscription/) before importing a large library or changing plans. The admin estimate is intentionally conservative and is not a Cloudflare quote.

## Security notes

- `/admin/*` is protected both by Cloudflare Access and Worker-side JWT verification.
- Optional Access service tokens grant full admin API access, including deletion. Keep them in a secret manager and scope one token per caller so each can be revoked independently.
- Vimeo credentials are encrypted with AES-256-GCM and never sent to Containers.
- Workflow payloads contain internal IDs, not plaintext Vimeo credentials.
- Containers receive time-limited source access and may write only beneath the assigned version prefix.
- Private Vimeo videos are imported but remain unpublished unless an administrator explicitly publishes them.
- Published media URLs are public. Do not publish content that must remain access-controlled.

## License

[MIT](LICENSE)
