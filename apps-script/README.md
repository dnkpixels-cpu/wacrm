# SutraAPI Google Sheets connector

The Apps Script source is in `sutraapi-google-sheets.gs`.

Before deployment, configure:
- `SUTRA_API_URL`: your SutraAPI base URL.
- `CONNECTION_ID`: the ID returned when you create a connection.
- `SHEET_SECRET`: the one-time secret returned by SutraAPI.

Deploy the Apps Script as a Web App. Run `installFiveMinuteSync` once to install the five-minute trigger.

Keep a `phone` column in the first row. Other columns are treated as shared contact custom fields.
