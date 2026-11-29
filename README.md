# Apni Kheti

Apni Kheti tracks farm work events, labourers, picking entries, and wages.

## Free GitHub Pages version

The hosted static app saves records in the browser's local storage. Records stay
on that browser and do not sync to another device or automatically upload to
GitHub. Clearing the browser's site data will remove them.

To enable the public app, open this repository's **Settings → Pages**, choose
**Deploy from a branch**, select `main` and `/(root)`, then save. GitHub Pages
will publish `index.html` at the URL shown in those settings.

Use **Date-wise records → Export JSON** to download a full backup, and
**Import JSON** to restore one. Importing replaces all records currently stored
in that browser. Backups contain labourer names and wage records; keep them
private and do not commit them to this public repository.

GitHub Pages only serves static files. It does not run the Node.js API in
`server.js` or provide a shared writable database.

## Optional local server

For a local SQLite-backed server, install Node.js 20 or newer, run `npm install`,
then `npm start` and open <http://localhost:3000>. The SQLite database is created
at `data/apni-kheti.sqlite`; set `DB_PATH` to change its location or `PORT` to
change the listening port. Keep the database and `.env` files private; `.gitignore`
excludes them from Git.
