# Apni Kheti

Apni Kheti is a farm picking and wage tracker. This version serves the existing
tracker through a Node.js backend and stores farm accounts, labourers, work
events, and picking records in SQLite.

## Run locally

1. Install Node.js 20 or newer.
2. From this folder, run `npm install`.
3. Run `npm start`.
4. Open <http://localhost:3000> and create a farm account.

Each account has its own farm records. Sign in to the same account on another
device connected to this server to use the same database. Use a unique email address
for each farm account. Password reset is not available in this initial version,
so keep the account credentials safe. Add labourers directly from the Labourers
section; each one receives an automatically generated ID that can be edited before saving.

## Data and deployment

The SQLite database is created at `data/apni-kheti.sqlite`. Set `DB_PATH` to
choose another database file, or `PORT` to change the listening port. Back up
the database regularly; it contains the farm records and password hashes. Stop
the server before copying the file so SQLite can checkpoint its write-ahead log.
For internet-facing use, put the server behind HTTPS and set `NODE_ENV=production`
so session cookies are marked secure. Keep the database file private and do not
serve the `data` directory as static content.

### Deploy with an always-on server

The included `render.yaml` deploys the Node app as an always-on Render Starter
web service and mounts a 1 GB persistent disk for SQLite. Render currently lists
the Starter service at about US$7/month and disk storage at US$0.25/GB/month
(about US$7.25/month total before taxes or any pricing changes). Billing is
handled by Render. Connect this public GitHub repository in Render using
**New → Blueprint**; the service will then deploy and automatically redeploy
when changes are pushed to the repository. Render provides the public HTTPS URL.

Do not commit the SQLite database or environment secrets. The `.gitignore` file
keeps local databases, dependencies, and `.env` files out of the public
repository. A newly deployed service starts with an empty database; local
records are not copied automatically.

The browser-only version's existing records can be imported into a new account
when signing in on the browser where those records were saved. The import is
offered only when the account database has no records.

If two devices save changes based on different versions of the same farm data,
the later save is rejected rather than overwriting the first device's changes.
Reload the page to receive the latest data before continuing.
