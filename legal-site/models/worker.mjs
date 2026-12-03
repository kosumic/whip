import { bytes, partBytes, partName, path, sha256 } from './model.mjs';

const etag = `"${sha256}"`;

function byteRange(value) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, bytes - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), bytes - 1) : bytes - 1;
  return start <= end ? { start, end } : null;
}

async function streamParts(assets, url, start, end, writable) {
  try {
    for (let offset = start; offset <= end;) {
      const index = Math.floor(offset / partBytes);
      const partStart = index * partBytes;
      const partLength = Math.min(partBytes, bytes - partStart);
      const limit = Math.min(partStart + partLength, end + 1);
      const response = await assets.fetch(new URL('/' + partName(index), url));
      if (response.status !== 200) throw new Error(`Missing model part ${index}`);
      if (offset === partStart && limit === partStart + partLength) {
        await response.body.pipeTo(writable, { preventClose: true });
      } else {
        const data = new Uint8Array(await response.arrayBuffer());
        const writer = writable.getWriter();
        try {
          await writer.write(data.subarray(offset - partStart, limit - partStart));
        } finally {
          writer.releaseLock();
        }
      }
      offset = limit;
    }
    await writable.close();
  } catch (error) {
    await writable.abort(error);
    throw error;
  }
}

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const headers = new Headers({
      'Content-Type': 'application/zip',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: etag,
    });
    const range = request.headers.get('Range');
    const ifRange = request.headers.get('If-Range');
    const partial = request.method === 'GET' && range && (!ifRange || ifRange === etag);
    const bounds = partial ? byteRange(range) : { start: 0, end: bytes - 1 };
    if (!bounds) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes}` } });
    const { start, end } = bounds;
    const length = end - start + 1;
    headers.set('Content-Length', String(length));
    if (request.method === 'HEAD') return new Response(null, { headers });
    if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${bytes}`);
    const { readable, writable } = new FixedLengthStream(length);
    ctx.waitUntil(streamParts(env.ASSETS, request.url, start, end, writable));
    return new Response(readable, { status: partial ? 206 : 200, headers });
  },
};
