import { build } from 'esbuild';
import { mkdir, readFile, rm } from 'node:fs/promises';

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
await rm('dist', { recursive: true, force: true });
await mkdir('dist/ui', { recursive: true });
const common = { bundle: true, format: 'esm', logLevel: 'warning' };
await build({ ...common, stdin: { contents: `export default ${JSON.stringify(manifest)};`, resolveDir: process.cwd(), loader: 'js' }, platform: 'node', outfile: 'dist/manifest.js' });
await build({ ...common, entryPoints: ['src/worker.ts'], platform: 'node', target: 'node24', outfile: 'dist/worker.js' });
await build({ ...common, entryPoints: ['src/ui/index.tsx'], platform: 'browser', target: 'es2022', jsx: 'automatic', outfile: 'dist/ui/index.js', external: ['react', 'react-dom', 'react/jsx-runtime'] });
