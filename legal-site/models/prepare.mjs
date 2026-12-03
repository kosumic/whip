import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { bytes, partBytes, partName, sha256 } from './model.mjs';

const zip = await readFile(process.argv[2]);
if (zip.length !== bytes || createHash('sha256').update(zip).digest('hex') !== sha256) {
  throw new Error('The supplied model ZIP does not match the release pin.');
}
const assets = new URL('./build/', import.meta.url);
await mkdir(assets, { recursive: true });
for (let start = 0; start < bytes; start += partBytes) {
  await writeFile(new URL(partName(start / partBytes), assets), zip.subarray(start, start + partBytes));
}
