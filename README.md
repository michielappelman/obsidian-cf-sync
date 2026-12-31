# CF Sync

![CF Sync](docs/assets/social-preview.png)

English | [日本語](README.ja.md)

An Obsidian plugin that syncs notes and attachments across devices using Cloudflare Workers, Durable Objects, and R2. You host the server in your own Cloudflare account.

https://github.com/user-attachments/assets/b756b66e-3c62-4bcb-9710-f038a03f7667

## Features

- **Concurrent editing**: Edit the same Markdown note on multiple devices, with changes synced while you type.
- **Live cursors**: Share your active editing pane and always see other devices’ cursors, selections, and names in the same note.
- **R2 storage**: Store the latest versions of notes and attachments as regular files in your own R2 bucket.
- **Offline support**: Save changes locally while offline and sync them when you reconnect.
- **Conflict preservation**: Keep attachments and other files that cannot be merged automatically under separate names.
- **Mobile support**: Works with Obsidian on iOS and Android.

For up to five devices, the targets are about 0.5 seconds for text and 0.2 seconds for cursors. These targets have not been measured; the collaboration changes still need testing on desktop, iOS, and Android devices.

## Getting started

1. [Set up the server on Cloudflare](#server-setup).
2. [Install the plugin on each device](#plugin-installation).
3. Sign in and create a remote vault on your first device. Select the same remote vault on your other devices.

## Server setup

Clone this repository and install dependencies with `pnpm install --frozen-lockfile`.

1. Enable R2 in Cloudflare and set the `BUCKET` binding's `name` in `packages/worker/cloudflare.config.ts` to your bucket name. To create a bucket, run `pnpm --filter @cf-sync/worker exec cf r2 buckets create --name <bucket-name>`.
2. Set `domains` in `packages/worker/cloudflare.config.ts` to your HTTPS hostname; it is assigned to the Worker as a custom domain on deploy. Use this origin, without a path, as the server URL in the plugin.
3. Protect the sync API at both `/api` and `/api/*` with an Access self-hosted application, allow only your email address, and enable Managed OAuth. The plugin starts sign-in at `/api`, which `/api/*` alone does not cover.
4. In the application’s OAuth settings, turn on **Allow device authorization**, which the plugin uses to sign in.
5. Set the allowed OAuth redirect URI to `https://<hostname>/oauth/callback`.
6. Set the desired access token lifetime to 15 minutes and the Grant session duration to 30 days.
7. Put the Worker secrets below in `packages/worker/.dev.vars`. `cf dev` reads them locally, and the deploy command below uploads them.

| Variable             | Value                                                                      |
| -------------------- | -------------------------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN` | Your team domain, such as `example.cloudflareaccess.com`, without a scheme |
| `ACCESS_AUD`         | The Application Audience of your Access application                        |

```sh
pnpm --filter @cf-sync/worker exec cf auth login
pnpm --filter @cf-sync/worker exec cf deploy --secrets-file .dev.vars
```

### Search

`GET /api/vaults/:id/search?q=<query>&limit=<1-50>` searches a vault with [AI Search](https://developers.cloudflare.com/ai-search/). It returns `{query, results: [{path, score, text}]}`. The Worker binds an AI Search instance named `obsidian-cf-sync`, so create it before deploying: R2-backed on your bucket, include only `vaults/*/files/**`, similarity cache off. The index refreshes on the instance's sync interval, so recent edits and deletions appear after the next sync. AI Search stores note text in its own index.

### Change webhook

`PUT /api/vaults/:id/webhook` with `{url, secret}` registers one webhook for the calling device, and `DELETE /api/vaults/:id/webhook` removes it. About ten seconds after the vault changes, the Worker sends `POST <url>` with `Authorization: Bearer <secret>` and `{vaultId, revision}`: once per burst of changes, and without saying what changed. The `url` must be `https`, and the `secret` 32 to 200 characters of `A-Z a-z 0-9 _ -`. A delivery is not retried. A `404` or `410` answer removes the webhook, and so does deleting its device.

## Plugin installation

In Obsidian, open **Settings → Community plugins → Browse**, search for **CF Sync**, and install and enable it. If restricted mode is on, turn on community plugins first.

1. Enter your server URL and device name in the CF Sync settings, then sign in.
2. Open the browser link, check that it shows the same code as Obsidian, and approve the login.
3. Create a remote vault on your first device. Select the same remote vault on additional devices.
4. If existing files conflict, review the initial confirmation screen. Files with different contents are kept under separate names.

Each local vault connects to one remote vault. To use a different remote vault, create a separate local vault.

## CLI

Sync a Vault without Obsidian on macOS or Linux with Node.js 24 or later. `login` shows a URL to open in your browser; paste the login code shown after signing in.

```sh
npm install -g obsidian-cf-sync
export CF_SYNC_SERVER_URL=https://sync.example.com
obsidian-cf-sync login

obsidian-cf-sync vault list
obsidian-cf-sync init ./vault --vault REMOTE_VAULT_ID
obsidian-cf-sync sync ./vault
```

For CI and other unattended runs, create an Access [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/), allow it with a **Service Auth** policy, and set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. These variables take precedence over a saved login.

See `obsidian-cf-sync --help` for more options.

## Requirements and costs

CF Sync requires a Cloudflare account and a server that you deploy and maintain in that account, using Workers, Durable Objects, R2, and Cloudflare Access with Managed OAuth. You also need a custom domain for the server and an email address allowed by your Access policy.

Cloudflare charges may apply depending on your plan and usage. Review the pricing for [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), and [R2](https://developers.cloudflare.com/r2/pricing/) before deploying.

## Network access and data

The plugin communicates with your configured server over HTTPS and secure WebSockets. It sends synced file contents and paths, edits and deletion operations, file metadata, remote vault names and identifiers, device names and identifiers, cursor positions and selections in the active note, and sync exclusion settings. Your server processes this data in Cloudflare Workers and Durable Objects and stores files in your R2 bucket. Cursor information is used only for live display and is not stored in files, edit history, or R2. Durable Objects retain the Yjs state of deleted notes to recover edits made concurrently with deletion.

Sign-in uses your server's Cloudflare Access OAuth endpoints and, in your browser, the identity provider configured in Access. OAuth registration, authorization, and token exchange send the information needed to authenticate. Your Access policy controls who can sync, and your server verifies the Access JWT's signature, issuer, audience, and expiration.

CF Sync does not provide end-to-end encryption. Transport is encrypted, but the server can read synced content, and the latest notes and attachments are stored in R2 as regular files.
