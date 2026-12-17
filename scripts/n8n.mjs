#!/usr/bin/env node
// n8n workflows as code: validate, push, pull, inspect.
// No dependencies (Node >= 20). Usage: node scripts/n8n.mjs help
//
// Environment:
//   N8N_URL      base URL of the instance (default https://n8n.167.86.124.136.nip.io)
//   N8N_API_KEY  public API key (n8n UI > Settings > n8n API). Never printed.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WF_DIR = join(ROOT, 'workflows');
const CACHE_DIR = join(ROOT, '.cache');
const MANIFEST = join(ROOT, 'deploy/k3s/n8n.yaml');
const MANAGED_TAG = 'git';
const N8N_URL = (process.env.N8N_URL || 'https://n8n.167.86.124.136.nip.io').replace(/\/+$/, '');

// Keys the public API accepts on POST/PUT /workflows (anything else is a 400).
const SETTINGS_KEYS = [
  'executionOrder', 'timezone', 'saveDataErrorExecution', 'saveDataSuccessExecution',
  'saveManualExecutions', 'saveExecutionProgress', 'executionTimeout', 'errorWorkflow', 'callerPolicy',
];
const NODE_KEYS = [
  'id', 'name', 'type', 'typeVersion', 'position', 'parameters', 'credentials', 'webhookId',
  'disabled', 'notes', 'notesInFlow', 'retryOnFail', 'maxTries', 'waitBetweenTries',
  'alwaysOutputData', 'executeOnce', 'onError', 'continueOnFail',
];

// ---------------------------------------------------------------- helpers
const die = (msg) => { console.error(`erreur : ${msg}`); process.exit(1); };
const slug = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

function parseArgs(argv) {
  const flags = {}; const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && ['version', 'limit', 'out'].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

function workflowFiles(args) {
  if (args.length) return args.map((f) => resolve(f));
  if (!existsSync(WF_DIR)) return [];
  return readdirSync(WF_DIR).filter((f) => f.endsWith('.json')).sort().map((f) => join(WF_DIR, f));
}

function load(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { die(`${file} : JSON invalide (${e.message})`); }
}

function pinnedVersion() {
  const m = existsSync(MANIFEST) && readFileSync(MANIFEST, 'utf8').match(/image:\s*n8nio\/n8n:([\w.\-]+)/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- API
async function api(method, path, body) {
  const key = process.env.N8N_API_KEY;
  if (!key) die('N8N_API_KEY absent (clé de l\'API publique : n8n > Settings > n8n API)');
  const res = await fetch(`${N8N_URL}/api/v1${path}`, {
    method,
    headers: { 'X-N8N-API-KEY': key, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && data.message) || text.slice(0, 300);
    const err = new Error(`${method} ${path} -> ${res.status} ${msg}`); err.status = res.status; throw err;
  }
  return data;
}

async function listAll(path) {
  const out = []; let cursor = null;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const page = await api('GET', `${path}${sep}limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...page.data); cursor = page.nextCursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------- validate
const SECRET_PATTERNS = [
  [/\bsk-(ant-)?[A-Za-z0-9_-]{20,}/, 'clé d\'API de type sk-…'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'jeton GitHub'],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, 'jeton Slack'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'clé AWS'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'clé privée'],
  [/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./, 'JWT'],
  [/Bearer\s+[A-Za-z0-9._-]{20,}/, 'en-tête Bearer en clair'],
  [/\b[0-9a-f]{64}\b/i, 'chaîne hexadécimale de 64 caractères (secret HMAC ?)'],
];
const SENSITIVE_PARAM = /(password|passwd|secret|token|apikey|api_key|privatekey)$/i;

function scanSecrets(value, path, problems) {
  if (typeof value === 'string') {
    if (value.startsWith('=')) return; // expression: references, not literals
    for (const [re, label] of SECRET_PATTERNS) if (re.test(value)) problems.push(`${path} : ${label} en clair`);
  } else if (Array.isArray(value)) value.forEach((v, i) => scanSecrets(v, `${path}[${i}]`, problems));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_PARAM.test(k) && typeof v === 'string' && v && !v.startsWith('=')) problems.push(`${path}.${k} : valeur sensible en clair`);
      scanSecrets(v, `${path}.${k}`, problems);
    }
  }
}

function validateOne(file, wf) {
  const errors = []; const warnings = [];
  const where = basename(file);
  if (typeof wf.name !== 'string' || !wf.name.trim()) errors.push('champ "name" manquant');
  else if (basename(file) !== `${slug(wf.name)}.json`) errors.push(`le fichier doit s'appeler ${slug(wf.name)}.json`);
  if (!Array.isArray(wf.nodes) || !wf.nodes.length) errors.push('"nodes" doit être un tableau non vide');
  if (!wf.connections || typeof wf.connections !== 'object') errors.push('"connections" manquant');
  if (wf.active !== undefined && typeof wf.active !== 'boolean') errors.push('"active" doit être un booléen');
  if (wf.tags !== undefined && (!Array.isArray(wf.tags) || wf.tags.some((t) => typeof t !== 'string'))) errors.push('"tags" doit être une liste de noms');
  for (const k of ['id', 'versionId', 'createdAt', 'updatedAt', 'shared', 'pinData']) {
    if (wf[k] !== undefined) warnings.push(`champ "${k}" ignoré (propre à une instance)`);
  }
  if (wf.settings) {
    const extra = Object.keys(wf.settings).filter((k) => !SETTINGS_KEYS.includes(k));
    if (extra.length) errors.push(`settings non acceptés par l'API : ${extra.join(', ')}`);
  }
  const names = new Set(); const ids = new Set();
  let triggers = 0;
  for (const [i, n] of (wf.nodes || []).entries()) {
    const at = `nodes[${i}]${n && n.name ? ` "${n.name}"` : ''}`;
    if (!n || typeof n !== 'object') { errors.push(`${at} : nœud invalide`); continue; }
    if (!n.name) errors.push(`${at} : "name" manquant`);
    else if (names.has(n.name)) errors.push(`${at} : nom en double`);
    names.add(n.name);
    if (n.id) { if (ids.has(n.id)) errors.push(`${at} : id en double`); ids.add(n.id); }
    if (typeof n.type !== 'string' || !n.type.includes('.')) errors.push(`${at} : "type" invalide`);
    if (typeof n.typeVersion !== 'number') errors.push(`${at} : "typeVersion" numérique obligatoire`);
    if (!Array.isArray(n.position) || n.position.length !== 2) errors.push(`${at} : "position" [x, y] obligatoire`);
    if (!n.parameters || typeof n.parameters !== 'object') errors.push(`${at} : "parameters" obligatoire (objet, éventuellement vide)`);
    const extra = Object.keys(n).filter((k) => !NODE_KEYS.includes(k));
    if (extra.length) warnings.push(`${at} : clés inconnues ${extra.join(', ')}`);
    if (/trigger$|\.webhook$|\.formTrigger$|\.cron$|\.interval$/i.test(n.type || '')) triggers++;
    for (const [ctype, ref] of Object.entries(n.credentials || {})) {
      if (!ref || typeof ref.name !== 'string') errors.push(`${at} : credential "${ctype}" sans "name"`);
      if (ref && ref.id) warnings.push(`${at} : id de credential ignoré, résolu par nom au push`);
    }
    if (n.type === 'n8n-nodes-base.webhook' && !n.parameters?.path) errors.push(`${at} : webhook sans "path"`);
    scanSecrets(n.parameters, `${at}.parameters`, errors);
  }
  for (const [src, outputs] of Object.entries(wf.connections || {})) {
    if (!names.has(src)) errors.push(`connections : nœud source inconnu "${src}"`);
    for (const branches of Object.values(outputs || {})) {
      for (const branch of branches || []) {
        for (const c of branch || []) if (!names.has(c.node)) errors.push(`connections : "${src}" -> nœud inconnu "${c.node}"`);
      }
    }
  }
  if (wf.active && triggers === 0) errors.push('"active": true sans nœud déclencheur');
  return { where, errors, warnings };
}

function validateAll(files) {
  let failed = false; const paths = new Map();
  for (const f of files) {
    const wf = load(f);
    const { where, errors, warnings } = validateOne(f, wf);
    for (const n of wf.nodes || []) {
      if (n.type === 'n8n-nodes-base.webhook' && n.parameters?.path) {
        const key = `${(n.parameters.httpMethod || 'GET').toUpperCase()} ${n.parameters.path}`;
        if (paths.has(key)) errors.push(`webhook "${key}" déjà utilisé par ${paths.get(key)}`);
        paths.set(key, where);
      }
    }
    warnings.forEach((w) => console.log(`  ! ${where} : ${w}`));
    errors.forEach((e) => console.log(`  ✗ ${where} : ${e}`));
    if (errors.length) failed = true; else console.log(`  ✓ ${where}`);
  }
  return !failed;
}

// ---------------------------------------------------------------- push
// A missing credential blocks the push only where it would run: an enabled node of an
// active workflow. Elsewhere (disabled node, inactive workflow) the node is sent without
// it and a warning is printed; the next push binds it once it exists under that name.
function toApiBody(wf, credIndex) {
  const missing = []; const deferred = [];
  const nodes = wf.nodes.map((n) => {
    const node = pick(n, NODE_KEYS);
    if (node.credentials) {
      const kept = {};
      for (const [ctype, ref] of Object.entries(node.credentials)) {
        const found = credIndex.get(`${ctype}\u0000${ref.name}`);
        const label = `${ctype} « ${ref.name} » (nœud ${n.name})`;
        if (found) kept[ctype] = { id: found.id, name: ref.name };
        else if (n.disabled || wf.active !== true) deferred.push(label);
        else missing.push(label);
      }
      if (Object.keys(kept).length) node.credentials = kept; else delete node.credentials;
    }
    return node;
  });
  const body = {
    name: wf.name,
    nodes,
    connections: wf.connections,
    settings: pick({ executionOrder: 'v1', ...(wf.settings || {}) }, SETTINGS_KEYS),
  };
  return { body, missing, deferred };
}

async function ensureTags(names, cache) {
  const ids = [];
  for (const name of names) {
    let tag = cache.find((t) => t.name === name);
    if (!tag) { tag = await api('POST', '/tags', { name }); cache.push(tag); }
    ids.push({ id: tag.id });
  }
  return ids;
}

async function push(files, flags) {
  if (!validateAll(files)) die('validation en échec, rien n\'a été envoyé');
  const dry = !!flags['dry-run'];
  const [remote, creds, tags] = await Promise.all([
    listAll('/workflows'),
    listAll('/credentials').catch((e) => { console.log(`  ! liste des credentials indisponible (${e.status}) : ids du fichier conservés`); return []; }),
    listAll('/tags'),
  ]);
  const credIndex = new Map(creds.map((c) => [`${c.type}\u0000${c.name}`, c]));
  const byName = new Map();
  for (const w of remote) {
    if (byName.has(w.name)) die(`deux workflows s'appellent « ${w.name} » sur l'instance : renommer ou supprimer l'un d'eux`);
    byName.set(w.name, w);
  }
  let failed = false;
  for (const f of files) {
    const wf = load(f);
    const { body, missing, deferred } = toApiBody(wf, credIndex);
    deferred.forEach((d) => console.log(`  ! ${wf.name} : credential absent, nœud envoyé sans : ${d}`));
    if (missing.length) {
      console.log(`  ✗ ${wf.name} : credentials à créer d'abord dans n8n (même nom, même type) :`);
      missing.forEach((m) => console.log(`      - ${m}`));
      failed = true; continue;
    }
    const existing = byName.get(wf.name);
    const wantActive = wf.active === true;
    const tagNames = [...new Set([...(wf.tags || []), MANAGED_TAG])];
    if (dry) {
      console.log(`  ~ ${wf.name} : ${existing ? `mise à jour de ${existing.id}` : 'création'}${wantActive ? ', activé' : ', inactif'}`);
      continue;
    }
    try {
      let id;
      if (existing) {
        id = existing.id;
        // An active workflow must be deactivated before its webhooks can change.
        if (existing.active) await api('POST', `/workflows/${id}/deactivate`);
        await api('PUT', `/workflows/${id}`, body);
      } else {
        id = (await api('POST', '/workflows', body)).id;
      }
      await api('PUT', `/workflows/${id}/tags`, await ensureTags(tagNames, tags));
      if (wantActive) await api('POST', `/workflows/${id}/activate`);
      console.log(`  ✓ ${wf.name} (${id}) ${existing ? 'mis à jour' : 'créé'}, ${wantActive ? 'actif' : 'inactif'}`);
    } catch (e) {
      console.log(`  ✗ ${wf.name} : ${e.message}`); failed = true;
    }
  }
  if (flags.prune) {
    const local = new Set(files.map((f) => load(f).name));
    for (const w of remote) {
      const managed = (w.tags || []).some((t) => t.name === MANAGED_TAG);
      if (managed && !local.has(w.name) && w.active) {
        if (dry) console.log(`  ~ ${w.name} : serait désactivé (absent du dépôt)`);
        else { await api('POST', `/workflows/${w.id}/deactivate`); console.log(`  - ${w.name} désactivé (absent du dépôt)`); }
      }
    }
  }
  if (failed) process.exit(1);
}

// ---------------------------------------------------------------- pull
function normalize(w) {
  const nodes = w.nodes.map((n) => {
    const node = pick(n, NODE_KEYS);
    if (node.credentials) {
      node.credentials = Object.fromEntries(Object.entries(node.credentials).map(([k, v]) => [k, { name: v.name }]));
    }
    return node;
  });
  return {
    name: w.name,
    active: !!w.active,
    tags: (w.tags || []).map((t) => t.name).filter((t) => t !== MANAGED_TAG).sort(),
    settings: pick(w.settings || {}, SETTINGS_KEYS),
    nodes,
    connections: w.connections,
  };
}

async function pull(names, flags) {
  const remote = await listAll('/workflows');
  const chosen = flags.all ? remote : remote.filter((w) => names.includes(w.name) || names.includes(w.id));
  if (!chosen.length) die('aucun workflow trouvé (donner le nom exact, l\'id, ou --all)');
  mkdirSync(WF_DIR, { recursive: true });
  for (const w of chosen) {
    const full = await api('GET', `/workflows/${w.id}`);
    const out = join(WF_DIR, `${slug(w.name)}.json`);
    writeFileSync(out, `${JSON.stringify(normalize(full), null, 2)}\n`);
    console.log(`  ↓ ${w.name} -> workflows/${basename(out)}`);
  }
  console.log('Relire le diff : un pull peut ramener des secrets saisis en clair dans l\'interface. Lancer validate.');
}

// ---------------------------------------------------------------- list / executions
async function list() {
  const remote = await listAll('/workflows');
  for (const w of remote.sort((a, b) => a.name.localeCompare(b.name))) {
    const managed = (w.tags || []).some((t) => t.name === MANAGED_TAG) ? 'git ' : '    ';
    console.log(`${w.active ? '●' : '○'} ${managed}${w.id}  ${w.name}`);
  }
}

async function executions(name, flags) {
  const remote = await listAll('/workflows');
  const w = remote.find((x) => x.name === name || x.id === name);
  if (!w) die(`workflow introuvable : ${name}`);
  const limit = Number(flags.limit || 5);
  const page = await api('GET', `/executions?workflowId=${w.id}&limit=${limit}&includeData=${flags.data ? 'true' : 'false'}`);
  for (const e of page.data) {
    console.log(`${e.id}  ${e.status.padEnd(8)} ${e.mode.padEnd(8)} ${e.startedAt}  ${e.stoppedAt || ''}`);
    if (flags.data && e.data?.resultData) {
      const rd = e.data.resultData;
      if (rd.error) console.log(`   erreur : ${rd.error.message} (nœud ${rd.error.node?.name || rd.lastNodeExecuted})`);
      for (const [node, runs] of Object.entries(rd.runData || {})) {
        const r = runs[runs.length - 1];
        const items = r.data?.main?.flatMap((o) => o || []) || [];
        console.log(`   ${node} : ${r.executionStatus || ''} ${items.length} item(s)${r.error ? ` erreur : ${r.error.message}` : ''}`);
        if (flags.data === 'full' || flags.items) items.slice(0, 3).forEach((it) => console.log(`      ${JSON.stringify(it.json).slice(0, 400)}`));
      }
    }
  }
}

// ---------------------------------------------------------------- node catalogue
function catalogPath(version) { return join(CACHE_DIR, `nodes-${version}.json`); }

function catalog(flags) {
  const version = flags.version || pinnedVersion();
  if (!version) die('version introuvable (deploy/k3s/n8n.yaml) : passer --version');
  mkdirSync(CACHE_DIR, { recursive: true });
  const image = `n8nio/n8n:${version}`;
  console.log(`Extraction du catalogue des nœuds de ${image} (docker)…`);
  // One JSON file per package; names inside are unprefixed ("slack"), the editor's are not.
  const script = 'for f in $(find /usr/local/lib/node_modules/n8n/node_modules/.pnpm -path "*/dist/types/nodes.json" '
    + '\\( -path "*n8n-nodes-base@*" -o -path "*nodes-langchain@*" \\)); do '
    + 'case "$f" in *nodes-langchain*) echo "@@@@n8n/n8n-nodes-langchain" ;; *) echo "@@@n8n-nodes-base" ;; esac; cat "$f"; echo; done';
  let raw;
  try {
    raw = execFileSync('docker', ['run', '--rm', '--entrypoint', 'sh', image, '-c', script], { maxBuffer: 512 * 1024 * 1024 }).toString();
  } catch (e) { die(`docker indisponible ou image absente (${e.message.split('\n')[0]}). Sur le master : kubectl -n n8n exec deploy/n8n -- cat /home/node/.cache/n8n/public/types/nodes.json > ${catalogPath(version)}`); }
  const nodes = raw.split('@@@').map((s) => s.trim()).filter(Boolean).flatMap((chunk) => {
    const nl = chunk.indexOf('\n');
    const pkg = chunk.slice(0, nl).trim();
    return JSON.parse(chunk.slice(nl + 1)).map((d) => ({ ...d, name: d.name.includes('.') ? d.name : `${pkg}.${d.name}` }));
  });
  writeFileSync(catalogPath(version), JSON.stringify(nodes));
  console.log(`${nodes.length} descriptions de nœuds -> .cache/nodes-${version}.json`);
}

function loadCatalog() {
  const version = pinnedVersion();
  const p = catalogPath(version);
  if (!existsSync(p)) die(`catalogue absent : lancer d'abord « node scripts/n8n.mjs catalog » (version ${version})`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

function versionsOf(d) { return Array.isArray(d.version) ? d.version : [d.version]; }

function describeProps(props, indent = '  ') {
  for (const p of props || []) {
    if (p.type === 'notice') continue;
    const show = p.displayOptions?.show ? ` si ${JSON.stringify(p.displayOptions.show)}` : '';
    const hide = p.displayOptions?.hide ? ` sauf ${JSON.stringify(p.displayOptions.hide)}` : '';
    const def = p.default === undefined || p.default === '' ? '' : ` = ${JSON.stringify(p.default)}`;
    const req = p.required ? ' (obligatoire)' : '';
    console.log(`${indent}${p.name}: ${p.type}${def}${req}${show}${hide}`);
    if (p.options && p.type !== 'collection' && p.type !== 'fixedCollection') {
      const vals = p.options.map((o) => (o.value !== undefined ? JSON.stringify(o.value) : o.name)).join(' | ');
      console.log(`${indent}    valeurs : ${vals.slice(0, 600)}`);
    }
    if (p.type === 'collection') describeProps(p.options, `${indent}    `);
    if (p.type === 'fixedCollection') for (const o of p.options || []) { console.log(`${indent}    [${o.name}]`); describeProps(o.values, `${indent}      `); }
  }
}

function nodeInfo(query, flags) {
  const all = loadCatalog();
  if (!query) die('donner un type (ex. n8n-nodes-base.httpRequest) ou un mot à chercher');
  const exact = all.filter((d) => d.name === query || d.name === `n8n-nodes-base.${query}`);
  if (!exact.length) {
    const q = query.toLowerCase();
    const hits = all.filter((d) => d.name.toLowerCase().includes(q) || (d.displayName || '').toLowerCase().includes(q));
    const seen = new Set();
    for (const d of hits) {
      if (seen.has(d.name)) continue; seen.add(d.name);
      console.log(`${d.name}  « ${d.displayName} »  v${Math.max(...hits.filter((h) => h.name === d.name).flatMap(versionsOf))}`);
    }
    if (!hits.length) console.log('aucun nœud ne correspond');
    return;
  }
  const latest = Math.max(...exact.flatMap(versionsOf));
  const want = flags.version ? Number(flags.version) : latest;
  const d = exact.find((x) => versionsOf(x).includes(want));
  if (!d) die(`version ${want} inconnue ; disponibles : ${exact.flatMap(versionsOf).join(', ')}`);
  console.log(`${d.name}  « ${d.displayName} »  typeVersion ${want} (dernière : ${latest}, toutes : ${exact.flatMap(versionsOf).join(', ')})`);
  if (d.description) console.log(d.description);
  if (d.credentials?.length) console.log(`credentials : ${d.credentials.map((c) => c.name).join(', ')}`);
  const io = (v) => (typeof v === 'string' ? 'dynamiques (selon version et paramètres)' : JSON.stringify(v));
  console.log(`entrées : ${io(d.inputs)}  sorties : ${io(d.outputs)}`);
  console.log('paramètres :');
  describeProps(d.properties);
}

// ---------------------------------------------------------------- main
const HELP = `node scripts/n8n.mjs <commande>

  validate [fichiers…]            contrôle hors ligne de workflows/*.json
  push [fichiers…] [--dry-run]    crée ou met à jour sur l'instance (par nom), tags, activation
       [--prune]                  désactive aussi les workflows "git" absents du dépôt
  pull <nom|id>… | --all          exporte depuis l'instance vers workflows/
  list                            workflows de l'instance (● actif, "git" = géré par ce dépôt)
  executions <nom|id> [--limit N] [--data] [--items]
                                  dernières exécutions, avec le détail par nœud si --data
  catalog [--version X]           extrait le catalogue des nœuds de l'image n8n (docker)
  node <type|mot> [--version V]   paramètres d'un nœud, ou recherche par mot

  N8N_URL=${N8N_URL}  N8N_API_KEY=${process.env.N8N_API_KEY ? '(défini)' : '(absent)'}`;

const [cmd, ...argv] = process.argv.slice(2);
const { flags, rest } = parseArgs(argv);
switch (cmd) {
  case 'validate': process.exit(validateAll(workflowFiles(rest)) ? 0 : 1); break;
  case 'push': await push(workflowFiles(rest), flags); break;
  case 'pull': await pull(rest, flags); break;
  case 'list': await list(); break;
  case 'executions': await executions(rest[0], flags); break;
  case 'catalog': catalog(flags); break;
  case 'node': nodeInfo(rest[0], flags); break;
  default: console.log(HELP); if (cmd && cmd !== 'help') process.exit(1);
}
