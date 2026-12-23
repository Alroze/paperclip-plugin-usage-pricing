import fs from 'node:fs';
import { pluginManifestV1Schema } from '@paperclipai/shared';

const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
pluginManifestV1Schema.parse(manifest);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (manifest.id !== 'mzaferyahsi.usage-pricing') throw new Error('Unexpected plugin id');
if (manifest.version !== pkg.version) throw new Error('manifest.json and package.json versions differ');
if (!fs.existsSync('migrations/001_init.sql')) throw new Error('Missing 001_init.sql');
console.log('manifest valid');
