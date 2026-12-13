import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.argv[2];
if (!root) throw new Error('Pass the extracted production web root');
const files = readdirSync(root, { recursive: true })
  .filter((name) => /\.(?:html|css|js)$/.test(name))
  .sort();
for (const name of files) {
  const contents = readFileSync(join(root, name));
  console.log(
    JSON.stringify({ name, bytes: contents.length, gzipBytes: gzipSync(contents).length }),
  );
}
