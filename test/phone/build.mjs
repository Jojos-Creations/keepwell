// Bundles the real-phone test into one self-contained page, so a web view can load it from the app with no server.
import { build } from 'esbuild';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'dist');

// A stale page from an earlier build must not pass for this one.
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const result = await build({
  entryPoints: [join(here, 'harness.ts')],
  bundle: true,
  format: 'iife',
  target: ['safari17', 'chrome120'],
  platform: 'browser',
  write: false,
  minify: false,
});
const script = result.outputFiles[0]?.text;
if (!script) throw new Error('the bundle is empty');

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>keepwell phone test: running</title>
<style>body{font:14px/1.4 -apple-system,system-ui,sans-serif;margin:16px}pre{white-space:pre-wrap;word-break:break-word}</style>
</head>
<body>
<h1>keepwell phone test</h1>
<pre id="report">Running. This takes up to a minute.</pre>
<script>
${script.replaceAll('</script', '<\\/script')}
</script>
</body>
</html>
`;
await writeFile(join(out, 'index.html'), page);
console.log(`wrote ${join(out, 'index.html')} (${page.length} bytes)`);
