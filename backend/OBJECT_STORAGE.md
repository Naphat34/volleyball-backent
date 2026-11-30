# Durable upload storage

Public images and private player documents use Supabase Storage when
`UPLOAD_STORAGE_DRIVER=supabase`. If that setting is omitted, local filesystem
storage remains available for development only.

## Supabase setup

Create two buckets in the Supabase project used by the Render API:

- `volley-public-assets` with **Public bucket** enabled. Team logos, player
  photos and competition logos are served directly from this bucket.
- `volley-private-documents` with **Public bucket** disabled. Identity,
  student and guardian documents are downloaded through the API after the
  existing team ownership check.

Set these environment variables in the Render API service, then redeploy:

```env
UPLOAD_STORAGE_DRIVER=supabase
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<server-only-secret-key>
SUPABASE_PUBLIC_BUCKET=volley-public-assets
SUPABASE_PRIVATE_BUCKET=volley-private-documents
```

Use a Supabase secret/service-role key only in the backend environment. Never
put it in Vite variables or client code. The buckets should restrict image
uploads to the image content types supported by the app; public uploads are
limited to 2 MiB and private documents to 5 MiB by the API.

## Existing files

The database stores URLs and metadata, while the old implementation stored the
file bytes under `backend/uploads` and `backend/private_player_documents`.
Switching storage does not recover files already removed by Render. If any old
files remain on the running service, copy them to the matching bucket before
redeploying. Otherwise, re-upload the affected images and documents so their
database references point to durable storage. The authenticated
`/api/debug/uploads` endpoint can help an administrator check which public
files remain on the current service instance.
