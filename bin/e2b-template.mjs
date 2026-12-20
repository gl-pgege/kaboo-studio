#!/usr/bin/env node
// Builds the E2B template design sandboxes start from (STUDIO_WORKSPACES=e2b): the tools of the Docker sandbox image,
// plus the storefront template's node_modules for its lockfile, so a new sandbox needs no install.
//
//   kaboo-studio-e2b-template <template dir>
//
// Reads E2B_API_URL / E2B_API_KEY (and E2B_SANDBOX_URL), STUDIO_E2B_TEMPLATE (the name, default kaboo-studio-sandbox),
// STUDIO_NPM_REGISTRY, STUDIO_REGISTRY_SCOPES and, for CodeArtifact, STUDIO_CODEARTIFACT_DOMAIN / _OWNER / _REGION.
// Rebuild it when the template's lockfile changes; sandboxes with another lockfile still install as before.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { Template } from 'e2b';

const dir = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) {
  console.error('usage: kaboo-studio-e2b-template <template dir>');
  process.exit(1);
}
const name = process.env.STUDIO_E2B_TEMPLATE ?? 'kaboo-studio-sandbox';
const registry = process.env.STUDIO_NPM_REGISTRY ?? 'https://registry.npmjs.org/';
const scopes = (process.env.STUDIO_REGISTRY_SCOPES ?? '').split(',').map(scope => scope.trim()).filter(Boolean);
const ROOT = '/workspace/design';

async function registryToken() {
  const domain = process.env.STUDIO_CODEARTIFACT_DOMAIN;
  if (!domain) return null;
  const { CodeartifactClient, GetAuthorizationTokenCommand } = await import('@aws-sdk/client-codeartifact');
  const client = new CodeartifactClient({ region: process.env.STUDIO_CODEARTIFACT_REGION ?? process.env.AWS_REGION ?? 'us-east-1' });
  const result = await client.send(new GetAuthorizationTokenCommand({ domain, domainOwner: process.env.STUDIO_CODEARTIFACT_OWNER || undefined, durationSeconds: 900 }));
  return result.authorizationToken;
}

const lockfile = await readFile(path.join(dir, 'package-lock.json'));
const marker = createHash('sha256').update(lockfile).digest('hex');
const token = await registryToken();
const npmrc = [
  `registry=${registry}`,
  ...scopes.map(scope => `${scope}:registry=${registry}`),
  ...(token ? [`${registry.replace(/^https?:/, '')}:_authToken=${token}`] : []),
  'replace-registry-host=always',
  'audit=false',
  'fund=false',
].join('\n');

// The two files go in inline (gzipped, in chunks), not through the template file upload, which a self-hosted
// E2B reached through a tunnel can't take.
const bundle = gzipSync(
  Buffer.from(JSON.stringify({ 'package.json': (await readFile(path.join(dir, 'package.json'))).toString('base64'), 'package-lock.json': lockfile.toString('base64') })),
).toString('base64');
const chunks = bundle.match(/.{1,24000}/g) ?? [];

let template = Template()
  .fromImage('node:24-slim')
  .aptInstall(['git', 'ripgrep', 'ca-certificates', 'curl', 'procps'])
  .runCmd('npm install -g @ast-grep/cli@0.51.0 prettier@3.9.10 && npm cache clean --force', { user: 'root' })
  .runCmd(`mkdir -p ${ROOT}/.studio/state && chown -R user:user /workspace`, { user: 'root' })
  .runCmd(`rm -f ${ROOT}/.studio/bundle.b64`, { user: 'user' });
for (const chunk of chunks) template = template.runCmd(`printf '%s' '${chunk}' >> ${ROOT}/.studio/bundle.b64`, { user: 'user' });
template = template
  .runCmd(
    `cd ${ROOT} && base64 -d ${ROOT}/.studio/bundle.b64 | gunzip | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{for(const [f,b] of Object.entries(JSON.parse(s)))require('fs').writeFileSync(f,Buffer.from(b,'base64'))})" && rm ${ROOT}/.studio/bundle.b64`,
    { user: 'user' },
  )
  // The registry token (15 minutes) exists only for this step and never stays in the template.
  .runCmd(
    `cd ${ROOT} && printf '%s\\n' ${JSON.stringify(Buffer.from(npmrc).toString('base64'))} | base64 -d > .npmrc && npm ci --loglevel=error; code=$?; rm -f .npmrc; exit $code`,
    { user: 'user' },
  )
  .runCmd(`echo ${marker} > ${ROOT}/.studio/state/lockfile.sha && rm -f ${ROOT}/package.json ${ROOT}/package-lock.json`, { user: 'user' })
  .setWorkdir(ROOT);

const started = Date.now();
console.log(`Building the E2B template ${name} for lockfile ${marker.slice(0, 12)}…`);
await Template.build(template, name, { cpuCount: 2, memoryMB: 4096, onBuildLogs: entry => process.stdout.write(`${String(entry?.message ?? entry).trimEnd()}\n`) });
console.log(`Built ${name} in ${Math.round((Date.now() - started) / 1000)} s`);
