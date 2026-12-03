import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.join(here, '..', 'package.json');
const patchPath = path.join(here, '..', 'cordis.patch.yml');

const p = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
p.name = '@xinhailaopo/dsh-download-router-go';
p.publishConfig = { access: 'public', registry: 'https://registry.npmjs.org/' };
fs.writeFileSync(pkgPath, JSON.stringify(p, null, 2) + '\n', 'utf8');

fs.writeFileSync(
  patchPath,
  "- insert:\n    - id: dsh-download-router-go\n      name: '@xinhailaopo/dsh-download-router-go'\n",
  'utf8',
);

console.log('name       :', p.name);
console.log('publishCfg :', JSON.stringify(p.publishConfig));
