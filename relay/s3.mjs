// A small S3 client for the timelapse: PutObject, DeleteObjects and ListObjectsV2 on one bucket, signed with AWS
// Signature Version 4 (https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html).
// Credentials come from AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and, for temporary ones, AWS_SESSION_TOKEN.
import { createHash, createHmac } from 'node:crypto';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
// RFC 3986 percent-encoding, as SigV4 requires; object keys keep their slashes.
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = path => path.split('/').map(encode).join('/');
const xmlEscape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlUnescape = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');
const tag = (xml, name) => { const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return match ? xmlUnescape(match[1]) : null; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function envCredentials(env = process.env) {
  const { AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken } = env;
  if (!accessKeyId || !secretAccessKey) throw new Error('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set');
  return { accessKeyId, secretAccessKey, sessionToken };
}

// Returns the headers to send, Authorization included. path is already the request path ("/key").
export function signRequest({ method, host, path, query = {}, headers = {}, body = '', region, credentials, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const all = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [name, value] of Object.entries(headers)) all[name.toLowerCase()] = String(value);
  if (credentials.sessionToken) all['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map(name => `${name}:${all[name].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.entries(query).map(([key, value]) => [encode(key), encode(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => `${key}=${value}`).join('&');
  const canonical = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region));
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  all.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  delete all.host;
  return all;
}

export class S3Bucket {
  constructor({ bucket, region, credentials = envCredentials(), fetchImpl = globalThis.fetch, retries = 3, timeoutMs = 20000 }) {
    Object.assign(this, { bucket, region, credentials, fetchImpl, retries, timeoutMs });
    this.host = `${bucket}.s3.${region}.amazonaws.com`;
  }

  // Retries network errors, throttling and 5xx answers with backoff; anything else is an error at once.
  async request(method, key, { query = {}, headers = {}, body = '' } = {}) {
    const path = `/${encodePath(key)}`;
    const search = Object.entries(query).map(([name, value]) => (value === '' ? encode(name) : `${encode(name)}=${encode(value)}`)).join('&');
    const url = `https://${this.host}${path}${search ? `?${search}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      let failure;
      try {
        const signed = signRequest({ method, host: this.host, path, query, headers, body, region: this.region, credentials: this.credentials });
        const response = await this.fetchImpl(url, { method, headers: signed, body: method === 'GET' ? undefined : body,
          signal: AbortSignal.timeout(this.timeoutMs) });
        const text = await response.text();
        if (response.ok) return text;
        failure = new Error(`S3 ${method} ${key || '/'}: ${response.status} ${tag(text, 'Code') || ''}`.trim());
        if (response.status < 500 && response.status !== 429) throw Object.assign(failure, { final: true });
      } catch (error) {
        if (error.final) throw error;
        failure = error;
      }
      if (attempt >= this.retries) throw failure;
      await sleep(500 * 2 ** attempt);
    }
  }

  put(key, body, { contentType = 'application/octet-stream', cacheControl } = {}) {
    const headers = { 'content-type': contentType };
    if (cacheControl) headers['cache-control'] = cacheControl;
    return this.request('PUT', key, { headers, body });
  }

  // DeleteObjects takes up to 1000 keys a request; keys that do not exist count as deleted.
  async deleteMany(keys) {
    for (let start = 0; start < keys.length; start += 1000) {
      const batch = keys.slice(start, start + 1000);
      const body = `<Delete><Quiet>true</Quiet>${batch.map(key => `<Object><Key>${xmlEscape(key)}</Key></Object>`).join('')}</Delete>`;
      const md5 = createHash('md5').update(body).digest('base64');
      const text = await this.request('POST', '', { query: { delete: '' }, headers: { 'content-md5': md5, 'content-type': 'application/xml' }, body });
      const error = /<Error>([\s\S]*?)<\/Error>/.exec(text);
      if (error) throw new Error(`S3 delete ${tag(error[1], 'Key')}: ${tag(error[1], 'Code')}`);
    }
  }

  // Every object under prefix: { key, size }.
  async *list(prefix = '') {
    let token = null;
    do {
      const query = { 'list-type': '2', prefix, 'max-keys': '1000' };
      if (token) query['continuation-token'] = token;
      const text = await this.request('GET', '', { query });
      for (const match of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        yield { key: tag(match[1], 'Key'), size: Number(tag(match[1], 'Size') || 0) };
      }
      token = tag(text, 'IsTruncated') === 'true' ? tag(text, 'NextContinuationToken') : null;
    } while (token);
  }
}
