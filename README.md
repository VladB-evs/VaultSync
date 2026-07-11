# VaultSync

An Obsidian plugin that syncs your vault between devices (Mac + iPhone) using your own free [Supabase](https://supabase.com) project. Text notes are stored as rows in Postgres, binary attachments (images, PDFs, audio) in a private Storage bucket, and Supabase Realtime pushes changes to your other device within seconds.

No subscription, no third-party sync service — your notes live in your own Supabase project, protected by your login and row-level security.

## How it works

- The plugin keeps a local index (path, content hash, mtime) of the state at the last successful sync, and diffs it against the current vault and the remote `files` table (a three-way diff).
- Deletes propagate as tombstones, so a file deleted on one device is deleted on the other instead of reappearing.
- Conflicts (same file edited on both devices between syncs) are resolved last-write-wins; the losing version is kept next to the winner as `Name (conflict YYYY-MM-DD HH-mm).md` so nothing is lost.
- Sync runs on startup, on a configurable interval, shortly after you edit files, when the other device pushes a change (Realtime), and manually via the ribbon icon or the "VaultSync: Sync now" command.
- The `.obsidian` config folder is intentionally not synced (syncing plugin/config state between devices, including this plugin's own credentials, causes more problems than it solves).

## 1. Supabase setup (one time)

1. Create a free project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. In the **SQL Editor**, run the migration in [`supabase/setup.sql`](supabase/setup.sql) (creates the `files` table with RLS, the private `attachments` bucket with policies, and enables Realtime).
3. In **Authentication → Users**, add a user (your email + password, check "Auto Confirm User").
4. From **Project Settings → Data API** copy the Project URL; from **Project Settings → API Keys** copy the **anon/publishable** key (never the service_role key).

## 2. Build

```bash
npm install
npm run build   # produces main.js
```

## 3. Install on Mac

Copy `main.js` and `manifest.json` into your vault:

```bash
mkdir -p "/path/to/YourVault/.obsidian/plugins/vaultsync"
cp main.js manifest.json "/path/to/YourVault/.obsidian/plugins/vaultsync/"
```

Then in Obsidian: **Settings → Community plugins → enable "VaultSync"**, open its settings, paste the Supabase URL, anon key, email and password, and hit **Test**. The first sync uploads your whole vault.

## 4. Install on iPhone (via BRAT)

Obsidian mobile can't load a plugin from a folder you copy in, so the easiest route for an unpublished plugin is [BRAT](https://github.com/TfTHacker/obsidian42-brat):

1. Push this repo to GitHub and create a release with `main.js` and `manifest.json` attached:

   ```bash
   gh repo create VaultSync --public --source . --push
   npm run build
   gh release create 1.0.0 main.js manifest.json --title "1.0.0" --notes "Initial release"
   ```

2. On the iPhone, in Obsidian: **Settings → Community plugins → Browse**, install and enable **BRAT**.
3. In BRAT settings: **Add Beta plugin**, enter `<your-github-username>/VaultSync`, and enable VaultSync.
4. Open VaultSync settings on the phone and enter the same Supabase URL, anon key, email and password. The first sync downloads your vault.

When you update the plugin later, bump `version` in `manifest.json`, rebuild, create a new GitHub release with the new `main.js`/`manifest.json`, and BRAT will pick it up.

## Notes and limits

- **Free tier**: 500 MB Postgres (text notes) + 1 GB Storage (attachments) — plenty for a personal vault.
- **Project pausing**: Supabase pauses free projects after ~7 days without API activity. Daily syncing counts as activity. If it ever pauses, open the Supabase dashboard and click **Restore project** — no data is lost.
- **iOS background sync**: iOS doesn't let apps sync in the background. Open Obsidian on the phone and it catches up within seconds.
- **Safety**: files deleted by sync go to Obsidian's local `.trash` folder in the vault, not straight to oblivion.
