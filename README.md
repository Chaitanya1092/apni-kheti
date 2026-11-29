# Apni Kheti

Apni Kheti tracks farm work events, labourers, picking entries, and wages.

## Automatic sync between devices

GitHub Pages is a static host: its copy of the app saves to the current
browser only. For shared records, deploy this same repository to Cloudflare
Pages and connect a Cloudflare D1 database. The database is private to each
farm account; farm names, passwords, labourer details, and wages are not stored
in this public GitHub repository.

Cloudflare's Workers Free plan currently includes 100,000 function requests per
day. D1 Free includes 5 million rows read per day, 100,000 rows written per day,
and 5 GB storage across the account, with a 500 MB maximum per database. Limits
can change; queries stop working after a free quota is reached until it resets.
The app checks for changes on other devices every 30 seconds and saves each
change to D1. A single farm's synced data is limited to 1.5 MB.

### Set up Cloudflare

1. Sign in to Cloudflare and create a **Pages** project from this GitHub
   repository. Choose **None** as the framework, leave the build command empty,
   and set the output directory to `.`.
2. In **Workers & Pages → D1 SQL Database**, create a database named
   `apni-kheti`.
3. Open its SQL console and run the contents of [`schema.sql`](./schema.sql).
   This creates empty tables only; it does not upload the local SQLite database
   or browser records.
4. In the Pages project, open **Settings → Functions → D1 database bindings**.
   Add a binding named `DB`, select `apni-kheti`, save, and redeploy the project.
5. Use the Cloudflare Pages URL for automatic sync. The GitHub Pages URL remains
   a local-browser-only version.

Create a farm account in the deployed app, then sign in with that same account
on each device. Keep the password safe: password reset is not available in this
initial version. Export JSON backups from **Date-wise records** periodically;
backups contain private farm data and must not be committed to this public repo.

## Local development

For the local SQLite server, install Node.js 20 or newer, run `npm install`,
then `npm start` and open <http://localhost:3000>. Set `DB_PATH` to change the
database location or `PORT` to change the listening port. Keep the database
and `.env` files private; `.gitignore` excludes them from Git.
