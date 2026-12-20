const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export async function loadImage(body, cfg, fetchImpl = fetch) {
  let buffer;
  let declared = null;

  if (body.imageBase64) {
    let raw = String(body.imageBase64).trim();
    const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(raw);
    if (dataUrl) {
      declared = dataUrl[1];
      raw = dataUrl[2];
    }
    raw = raw.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw bad('imageBase64 is not valid base64');
    buffer = Buffer.from(raw, 'base64');
  } else if (body.imageUrl) {
    const url = String(body.imageUrl);
    if (!/^https?:\/\//i.test(url)) throw bad('imageUrl must start with http(s)://');
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
    if (!res.ok) throw bad(`imageUrl returned HTTP ${res.status}`, 422);
    declared = res.headers.get('content-type')?.split(';')[0]?.trim() || null;
    if (declared && !declared.startsWith('image/')) throw bad(`imageUrl is ${declared}, not an image`, 422);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > cfg.maxImageBytes) throw bad('image is too large', 413);
    buffer = buf;
  } else {
    throw bad('send imageBase64 or imageUrl');
  }

  if (!buffer || buffer.length === 0) throw bad('image is empty');
  if (buffer.length > cfg.maxImageBytes) throw bad('image is too large', 413);

  const mimetype = sniff(buffer);
  if (!mimetype) throw bad('only JPEG, PNG or WebP images are supported');
  return { buffer, mimetype };
}
