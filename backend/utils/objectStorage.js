const enabled = () => process.env.UPLOAD_STORAGE_DRIVER === 'supabase';

function config() {
  const baseUrl = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !serviceKey) {
    const error = new Error('Supabase Storage is enabled but SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing');
    error.status = 503;
    throw error;
  }
  return {
    baseUrl,
    serviceKey,
    publicBucket: process.env.SUPABASE_PUBLIC_BUCKET || 'volley-public-assets',
    privateBucket: process.env.SUPABASE_PRIVATE_BUCKET || 'volley-private-documents'
  };
}

const encodePath = value => String(value).split('/').map(encodeURIComponent).join('/');

async function request(url, options = {}) {
  const { serviceKey } = config();
  const response = await fetch(url, {
    ...options,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      ...options.headers
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) {
    const message = (await response.text()).slice(0, 500);
    const error = new Error(`Supabase Storage request failed (${response.status}): ${message}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function upload({ bucket, key, buffer, contentType }) {
  const { baseUrl } = config();
  await request(`${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType, 'x-upsert': 'false', 'cache-control': 'public, max-age=31536000, immutable' },
    body: buffer
  });
  return { publicUrl: `${baseUrl}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodePath(key)}` };
}

async function download({ bucket, key }) {
  const { baseUrl } = config();
  const response = await request(`${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(key)}`);
  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get('content-type') || 'application/octet-stream'
  };
}

module.exports = { enabled, config, upload, download };
