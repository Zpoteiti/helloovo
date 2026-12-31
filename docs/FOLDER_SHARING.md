# Sharing a folder

Open **My computer**, choose a folder, then use its context menu or actions menu to share it. Choose a person, organization, or organization group and grant view or edit access. The recipient can open it under **Shared with me** or add an entry at a free location under **My files**. Removing this entry leaves the grant and the owner's files intact.

For example, if a designer shares `Projects/Artwork` and the recipient places it at `Clients/Art`, an edit to `Clients/Art/banner.svg` changes the designer's file. The recipient can rename the shortcut. The designer can move the source using the folder move action without asking everyone to add it again.

## Ownership and access

- The existing default drive remains private. Each stored file has one owner. The owner pays for edits, including uploads and deletions made by recipients. Copying a file outside the share creates a separately charged copy.
- A folder ID (`fld_…`) identifies the source, including an empty directory. Grants refer to the ID. Each recipient can add a separate entry. Permissions follow the source. Re-sharing an ancestor never forwards an incoming entry.
- Viewers can read the granted subtree. Editors can create subdirectories and change files. The owner controls moving the source, deleting an empty source and changing its grants. Moving across an existing grant boundary requires an explicit copy and review. Deleting an empty source removes its grants.
- Effective access combines direct, organization and group grants. Reduced access invalidates the old mount version even if permission is later restored. Affected runtime instances are retired, since a process may still hold a copy in memory. Other users' computers remain available. Already downloaded copies cannot be recalled.
- Access rights are checked at resolution and again when writing. The default folder has the canonical mount `/workspaces/default`. Additional mounts are siblings at `/workspaces/<slug>`. A recipient shortcut inside the default directory points to the corresponding mount. Uploads do not follow these links when scanning the recipient's drive.

## Consistency and quotas

The object store holds canonical files. The API can view or edit them while the owner's computer sleeps. The [file routes](../apps/server/src/routes/workspaces.ts) accept conditional writes and deletes. Use the returned ETag to avoid overwriting a newer revision. A stale condition returns HTTP 412. Keep the edited text, reload the file and compare or save a copy.

On activation the coordinator uses an archive for the authorized prefix when available. Cold reconstruction of a new archive reads the source files once. A warm cache can serve the manifest and compressed data. An invalidated archive stays available as a baseline for ETag comparisons. Source and subtree generations advance together, but cache names and archive contents are specific to the authorized prefix. Shared-folder downloads pass through the API, including a final access check. A recipient cannot issue presigned download links for a received folder.

The [shared archive builder](../apps/server/src/agent/shared-archive.ts) packs files into separate gzip tar archives with a target size of 24 MiB of source data. A single file or existing part can use up to 64 MiB. Larger files use the normal file sync path with its own transfer limits. Each part is verified and extracted independently. A cache hit for N parts normally reads the manifest and N archives, with no recursive listing. Inserting files preserves earlier groups where possible. A changed file normally invalidates only its own part and the manifest. A generation or permission change during transfer causes the coordinator to discard a partially initialized computer. Existing cache readers can proceed in parallel.

The [synchronizer](../apps/server/src/agent/sandbox-sync.ts) limits each activation to 10,000 files per mount and a total byte budget. A single file can be limited to 25 MiB when a direct transfer is unavailable. Generated caches, dependency directories and internal metadata have special sync rules. The default 2 GiB disk limit covers owned files, skills and the latest saved environment together. Editing a shared folder charges its owner. Archive caches, previous checkpoint blocks and sleep snapshots are excluded.

When an external editor changes a file, a running computer compares the remote ETag and local baseline before updating. Concurrent changes can lead to a conflict copy or a reported synchronization failure. Source moves copy first, conditionally delete originals and keep the stable folder identity. Multi-object moves are not a single S3 transaction. Check both locations if a storage operation was interrupted.

## Directory listing

The browser requests metadata for direct children. The S3 adapter uses a delimiter to avoid scanning nested subtrees, then merges the results with empty directories and received entries. The next page starts after the last visible name, including the slash for a directory. A shared listing never returns a backend continuation token. Recursive API searches inspect relative paths. Sorting and name filters in the Web app cover all fetched pages, while each view renders at most 200 items.

## Integration tests

For a disposable run, use the [repository verification commands](../README.md#verification). Run `node e2e/local-folders.mjs` to isolate the shared-folder and settings tests after building packages and pulling the fixture images.

### Supplying an existing local test stack

Run from the repository root with Node 26 LTS or Node 24.15+ on 24.x, `redis-server`, a disposable local PostgreSQL with pgvector and a local S3-compatible service. The database role must be able to create temporary databases. The S3 identity must be able to create and delete test buckets. Both services must use IPv4 loopback. Use synthetic credentials in a private file such as `.local/folder-test.json`.

```json
{
  "DATABASE_URL": "postgres://<user>:<password>@127.0.0.1:<port>/<database>",
  "S3_ENDPOINT": "http://127.0.0.1:<port>",
  "S3_ACCESS_KEY_ID": "<fixture-access-key>",
  "S3_SECRET_ACCESS_KEY": "<fixture-secret>",
  "S3_REGION": "us-east-1"
}
```

```bash
npm run build:packages
node --import tsx e2e/folder-sharing.mjs .local/folder-test.json
```

The test creates its own randomly named database, object bucket and Redis socket. It checks membership changes, path boundaries, simultaneous edits, quota contention, failed moves and recipient links. It also streams a simulated model response through the normal agent runtime, submits a Web approval and checks organization ownership and secret isolation. No live model provider is required.
