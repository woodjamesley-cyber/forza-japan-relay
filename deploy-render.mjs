#!/usr/bin/env node
// One-command Render deploy for the FORZA MOBILE: JAPAN relay.
//
//   RENDER_API_KEY=rnd_xxx node deploy-render.mjs
//
// Needs a Render API key (Render dashboard -> Account Settings -> API Keys, or
// a key provisioned for the user). Optional env:
//   RENDER_SERVICE_NAME  (default forza-japan-relay)
//   RENDER_OWNER_ID      (default: the first workspace of the API key)
//   RENDER_REPO_URL      (default https://github.com/woodjamesley-cyber/forza-japan-relay)
//   RENDER_BRANCH        (default main)
//   RENDER_REGION        (default oregon)
//   SKIP_NET_JSON=1      (do not rewrite iphone/src/data/net.json)
//
// What it does: finds or creates the free Node web service from the public
// relay repo, waits for the deploy to go live, calls https://<host>/health
// until it answers, then writes ../src/data/net.json with the wss:// and
// https:// URLs. No secrets are written to any file.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = 'https://api.render.com/v1';
const KEY = process.env.RENDER_API_KEY;
if (!KEY) {
  console.error('RENDER_API_KEY is not set.');
  console.error('Provision a Render account/key first, then run:  RENDER_API_KEY=rnd_... node iphone/server/deploy-render.mjs');
  process.exit(2);
}
const NAME = process.env.RENDER_SERVICE_NAME || 'forza-japan-relay';
const REPO = process.env.RENDER_REPO_URL || 'https://github.com/woodjamesley-cyber/forza-japan-relay';
const BRANCH = process.env.RENDER_BRANCH || 'main';
const REGION = process.env.RENDER_REGION || 'oregon';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const res = await fetch(API + p, {
    method,
    headers: { authorization: `Bearer ${KEY}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!res.ok) {
    const detail = (json && (json.message || JSON.stringify(json))) || text.slice(0, 400);
    const err = new Error(`${method} ${p} -> HTTP ${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function svcUrl(s) {
  const raw = s?.serviceDetails?.url || s?.url || s?.service?.serviceDetails?.url || '';
  if (!raw) return '';
  return raw.startsWith('http') ? raw : `https://${raw}`;
}

async function main() {
  // 1. workspace (owner) id
  let ownerId = process.env.RENDER_OWNER_ID;
  if (!ownerId) {
    const owners = await api('GET', '/owners?limit=1');
    const o = Array.isArray(owners) ? owners[0] : owners?.items?.[0] || owners;
    ownerId = o?.owner?.id || o?.id;
    if (!ownerId) throw new Error('Could not read an owner id from Render: ' + JSON.stringify(owners).slice(0, 200));
  }
  console.log('workspace:', ownerId);

  // 2. existing service?
  let service = null;
  const list = await api('GET', `/services?name=${encodeURIComponent(NAME)}&limit=20`);
  const arr = Array.isArray(list) ? list : (list?.items || []);
  for (const item of arr) {
    const s = item?.service || item;
    if (s && s.name === NAME) { service = s; break; }
  }

  // 3. create the free Node web service from the public repo
  if (!service) {
    const payload = {
      type: 'web_service',
      name: NAME,
      ownerId,
      repo: REPO,
      branch: BRANCH,
      autoDeployTrigger: 'off', // public-repo services deploy when asked (see step 4)
      envVars: [{ key: 'NODE_VERSION', value: '24' }],
      serviceDetails: {
        runtime: 'node',
        plan: 'free',
        region: REGION,
        healthCheckPath: '/health',
        envSpecificDetails: { buildCommand: 'npm install --omit=dev', startCommand: 'node server.js' },
      },
    };
    const res = await api('POST', '/services', payload);
    service = res?.service || res;
    console.log('created service:', service.id, '(first deploy:', res?.deployId || 'auto)');
    await sleep(3000);
  } else {
    console.log('existing service:', service.id);
  }

  // 4. wait for a live deploy; trigger one if none exists yet
  let url = svcUrl(service);
  let deployId = null;
  for (let i = 0; i < 90; i++) {
    const deploys = await api('GET', `/services/${service.id}/deploys?limit=3`);
    const d = (Array.isArray(deploys) ? deploys : (deploys?.items || [])).map((x) => x.deploy || x)[0];
    if (d) {
      deployId = d.id;
      if (['build_failed', 'update_failed', 'pre_deploy_failed', 'canceled'].includes(d.status)) {
        throw new Error(`Render deploy ${d.id} failed with status "${d.status}". Open the Render dashboard logs.`);
      }
      if (d.status === 'live') break;
    } else if (i >= 2) {
      const nd = await api('POST', `/services/${service.id}/deploys`, {});
      deployId = (nd?.deploy || nd)?.id;
      console.log('triggered deploy:', deployId);
      if (!deployId) break;
      await sleep(4000);
    }
    if (!url) { const s = await api('GET', `/services/${service.id}`); service = s?.service || s; url = svcUrl(service); }
    process.stdout.write('.');
    await sleep(5000);
  }
  console.log('');
  if (!url) { const s = await api('GET', `/services/${service.id}`); service = s?.service || s; url = svcUrl(service); }
  if (!url) throw new Error('Service has no URL yet. Open the Render dashboard and check the deploy.');
  const host = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  console.log('service URL:', url, '(deploy:', deployId + ')');

  // 5. wait for /health (free plan can take 30-60 s to wake after sleep)
  let healthy = false;
  for (let i = 0; i < 36; i++) {
    try {
      const res = await fetch(`https://${host}/health`, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const j = await res.json();
        if (j.ok) { console.log('health:', JSON.stringify(j)); healthy = true; break; }
      }
    } catch { /* still starting */ }
    process.stdout.write('.');
    await sleep(5000);
  }
  console.log('');
  if (!healthy) console.warn('WARNING: /health did not answer yet. The deploy may still be building; check again in a minute.');

  // 6. write net.json
  if (!process.env.SKIP_NET_JSON) {
    const netFile = path.resolve(HERE, '../src/data/net.json');
    const net = { relayUrl: `wss://${host}`, httpUrl: `https://${host}` };
    fs.writeFileSync(netFile, JSON.stringify(net, null, 2) + '\n');
    console.log('wrote', netFile, JSON.stringify(net));
  }
  if (!healthy) process.exit(1);
}

main().catch((err) => { console.error('DEPLOY FAILED:', err.message); process.exit(1); });
