# Obsidian Vault Image Organizer

A single-page, client-side tool for reviewing and cleaning up supported image references in an [Obsidian](https://obsidian.md) vault. No plugin install is needed. Vault files are read and changed only through your browser's folder permission; they are not uploaded. The app uses system fonts and makes no external font requests.

It reads your vault directly from disk using the browser File System Access API.

## Features

- **Audit** - read-only scan of supported image embeds in Markdown notes. Reports clean, needing organization, broken, ambiguous same-name matches, or online links. Inaccessible notes and folders are called out as an incomplete scan.
- **Repair** - proposes relinks for unique filename matches and path syntax issues. When more than one same-name file exists, you must choose the intended file. Fuzzy suggestions are optional and never preselected.
- **Organize** - copies every resolved image into an `attachments/` folder next to its note and rewrites its link to point there. Originals are copied, not moved.
- **Cleanup** - three tools for what's left over:
  - **Orphans** - images no note references anymore.
  - **Duplicates** - identical images (by SHA-256 hash) living at more than one path.
  - **Empty folders** - folders left empty after cleanup.

Supported extensions are `.webp`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.bmp`, `.avif`, `.tif`, `.tiff`, `.heic`, `.heif`, and `.ico`.

Original images are optionally removed as part of Organize, after a fresh reference scan and byte-for-byte copy verification. The plan count is the number of copied originals eligible for review; the final removal count can be lower if another reference still uses a file.

### Safety

- Every note is backed up to `.vault-organizer-backups/` before it's rewritten.
- A write is refused outright if it would shrink or empty a note.
- Repair uses exact filenames; same-name matches require your explicit choice, and fuzzy suggestions are never applied automatically.
- `.git` and `.obsidian` are skipped. The organizer backup folder is excluded from scans and stores note backups and run logs.

Recommended order: **Audit -> Repair -> Organize -> Audit -> Cleanup**. Resolve same-name choices and incomplete scans before cleanup. Cleanup is blocked when notes or folders could not be read.

## Requirements

A recent desktop version of **Chrome, Edge, or Brave**. The File System Access API isn't supported in Firefox or Safari, and the vault picker won't work inside an embedded frame.

> **Note:** Chrome refuses to grant a website access to a few specific folders even if you pick them - your whole Home directory, Desktop, or Documents folder (any *subfolder* inside them is fine, only those exact folders are blocked). If you select your vault and nothing seems to happen, this is almost always why: either move the vault out of one of those folders, or select a subfolder one level in instead.

## Running it

The app is just static files (`index.html`, `styles.css`, `core.js`, `features.js`), but it needs to be served over `http://` (not opened directly as a `file://` URL) for the vault picker to work reliably.

**Windows:** double-click `start-server.bat`. It starts a local-only web server and opens the app in your browser.

The included server listens only on this computer and sends no-cache headers, so refreshing the app checks the latest HTML, CSS, and JavaScript automatically. You should not need to clear the browser cache or use a private window after an update.

**Manually (any OS):** run a static file server bound to localhost from the project folder, e.g.:

```bash
python -m http.server 8000 --bind 127.0.0.1
```

Then open `http://localhost:8000/`.

The included launcher binds only to localhost. Open the app on the computer that contains the vault.

## License

MIT - see [LICENSE](LICENSE).
