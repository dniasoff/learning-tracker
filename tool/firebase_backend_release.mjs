// DNI-490 (Story 1.28) AC-3 / AC-6 — the gated production backend release.
//
// AD-54: `firebase deploy --only firestore:rules,firestore:indexes,functions`
// is a gated CI step that runs once and must pass before the app release that
// depends on it. AD-49: the cutover release also undeploys the callables whose
// source was deleted in Stories 1.16 and 1.26. A callable missing from
// functions/src is NOT evidence that production no longer hosts it, and
// `firebase deploy --only functions` run non-interactively does not delete it.
//
// Order (fail closed at every step; nothing later runs after a failure):
//   1. validate the deploy inputs (firebase.json, rules, indexes, built
//      functions entry) — tool/check_backend_deploy_gate.mjs;
//   2. `firebase functions:list --json` — which retired callables are live;
//   3. `firebase functions:delete <the four> --force` when any of them is live
//      (the exact AC-3 command; firebase-tools deletes the matching ones and
//      only errors when none matches, which step 2 rules out);
//   4. `firebase functions:list --json` again — fail if any of the four is
//      still deployed or the list cannot be read;
//   5. `firebase deploy --only firestore:rules,firestore:indexes,functions`,
//      exactly once, never retried.
//
// Wiring: .github/workflows/deploy-play-store.yml job `backend-deploy` runs
// `node tool/firebase_backend_release.mjs --mode deploy --project
// torah-study-tracker` after `gate-ci-status` (green ci.yml for the release
// SHA) and the AD-54 `perf-gate` job (DNI-490 AC-5; fyh.324 — a red perf
// gate blocks the backend cutover, not just the app); the app `deploy` job
// `needs` both. validateReleaseWorkflow() pins that
// wiring and runs in this file's tests (ci.yml backend-deploy-gate job) and in
// the release workflow itself.
//
// Credential (rulings B5, user decision 2026-10-01): the FIREBASE_TOKEN repo
// secret, read by firebase-tools from the environment. A service-account key
// in GOOGLE_APPLICATION_CREDENTIALS is accepted too. Missing both stops the
// run before any production call.
//
// Run:
//   node tool/firebase_backend_release.mjs --mode dry-run --project torah-study-tracker
//   node tool/firebase_backend_release.mjs --mode deploy  --project torah-study-tracker
//   node --test tool/firebase_backend_release.test.mjs

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractJob, jobNeeds, validateDeployTargets } from './check_backend_deploy_gate.mjs';

/** The callables whose source Stories 1.16 and 1.26 deleted (AC-3). */
export const RETIRED_CALLABLES = Object.freeze([
  'tutorResetCompletion',
  'tutorBulkPriorCompletions',
  'deleteBulkMarkedCompletions',
  'tutorUpsertBookmark',
]);

export const DEPLOY_TARGETS = 'firestore:rules,firestore:indexes,functions';
export const PRODUCTION_PROJECT = 'torah-study-tracker';

export const RELEASE_WORKFLOW = '.github/workflows/deploy-play-store.yml';
export const BACKEND_JOB = 'backend-deploy';
export const APP_JOB = 'deploy';
export const CI_GATE_JOB = 'gate-ci-status';
export const PERF_GATE_JOB = 'perf-gate';

/** `firebase functions:delete <the four> --force` (AC-3, verbatim). */
export function deleteArgs(project) {
  return ['functions:delete', ...RETIRED_CALLABLES, '--force', '--project', project];
}

/** `firebase deploy --only firestore:rules,firestore:indexes,functions`. */
export function deployArgs(project, functionNames = null) {
  const targets = functionNames == null
    ? DEPLOY_TARGETS
    : [
        'firestore:rules',
        'firestore:indexes',
        ...functionNames
          .filter((name) => name !== 'translatePhrases')
          .map((name) => `functions:${name}`),
      ].join(',');
  return ['deploy', '--only', targets, '--project', project];
}

/** A retry changes only the named Cloud Functions; rules and indexes ran already. */
export function retryFunctionDeployArgs(project, functionNames) {
  return ['deploy', '--only', functionNames.map((name) => `functions:${name}`).join(','), '--force', '--project', project];
}

/** Map Firebase's Cloud Run service names back to known exported function names. */
export function failedDeployFunctionNames(output, functionNames) {
  const normalizedExports = new Map(functionNames.map((name) => [name.toLowerCase().replace(/[^a-z0-9]/g, ''), name]));
  const services = [...String(output ?? '').matchAll(/Could not create or update Cloud Run service\s+["'`]?([A-Za-z0-9_-]+)/gi)]
    .map((match) => match[1]);
  if (services.length === 0) return { names: [], unknown: [] };
  const names = new Set();
  const unknown = new Set();
  for (const service of services) {
    const name = normalizedExports.get(service.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (name) names.add(name);
    else unknown.add(service);
  }
  return { names: [...names], unknown: [...unknown] };
}

/** Export names from the built Firebase Functions entry point. */
export function exportedFunctionNames(entryPath) {
  const require = createRequire(import.meta.url);
  const exports = require(resolve(entryPath));
  return Object.entries(exports)
    .filter(([name, value]) => name !== '__esModule' && typeof value === 'function')
    .map(([name]) => name);
}

export function writeProjectEnvironmentFile(functionsDir, project, phraseTranslationEnabled) {
  const path = join(functionsDir, `.env.${project}`);
  writeFileSync(
    path,
    `PHRASE_TRANSLATION_ENABLED=${phraseTranslationEnabled ? 'true' : 'false'}\n`,
  );
  return path;
}

export function listArgs(project) {
  return ['functions:list', '--json', '--project', project];
}

/**
 * The deployed function ids from `firebase functions:list --json` output
 * (`{"status":"success","result":[{"id":...}, ...]}`). Throws on anything
 * else: a list that cannot be read is never treated as "nothing deployed".
 */
export function parseFunctionsList(stdout) {
  const text = String(stdout ?? '');
  const start = text.indexOf('{');
  if (start < 0) throw new Error('functions:list printed no JSON');
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch (e) {
    throw new Error(`functions:list printed invalid JSON: ${e.message}`);
  }
  if (parsed?.status !== 'success') {
    throw new Error(`functions:list did not succeed: ${JSON.stringify(parsed?.error ?? parsed?.status)}`);
  }
  if (!Array.isArray(parsed.result)) {
    throw new Error('functions:list result is not a list');
  }
  return parsed.result.map((endpoint, i) => {
    const id = endpoint?.id;
    if (typeof id !== 'string' || !id) {
      throw new Error(`functions:list entry ${i} has no function id`);
    }
    return id;
  });
}

export class ReleaseError extends Error {
  constructor(step, message) {
    super(`${step}: ${message}`);
    this.step = step;
  }
}

/**
 * Runs the release against [run] (`(args) => {status, stdout, stderr}`, one
 * firebase-tools invocation). Returns the steps it ran; throws ReleaseError
 * (naming the failed step) on the first failure, before any later step.
 */
export function runBackendRelease({
  run,
  project,
  log = () => {},
  phraseTranslationEnabled = true,
  deployFunctionNames,
}) {
  if (!project) throw new ReleaseError('args', '--project is required');
  const steps = [];
  const invoke = (step, args, allowFailure = false) => {
    steps.push({ step, args });
    log(`$ firebase ${args.join(' ')}`);
    const r = run(args);
    if ((!r || r.status !== 0) && !allowFailure) {
      const why = r?.error?.message ?? (r?.stderr || r?.stdout || '').toString().trim();
      throw new ReleaseError(step, `firebase exited ${r?.status ?? 'without a status'}${why ? ` — ${why}` : ''}`);
    }
    return r;
  };
  const listRetired = (step) => {
    const r = invoke(step, listArgs(project));
    let ids;
    try {
      ids = parseFunctionsList(r.stdout);
    } catch (e) {
      throw new ReleaseError(step, e.message);
    }
    return RETIRED_CALLABLES.filter((name) => ids.includes(name));
  };

  const live = listRetired('list-before');
  if (live.length > 0) {
    log(`Retired callables still deployed: ${live.join(', ')}`);
    invoke('undeploy', deleteArgs(project));
  } else {
    log('None of the retired callables is deployed; nothing to delete.');
  }
  const remaining = listRetired('verify-undeploy');
  if (remaining.length > 0) {
    throw new ReleaseError('verify-undeploy', `still deployed after delete: ${remaining.join(', ')}`);
  }
  log(`Verified absent: ${RETIRED_CALLABLES.join(', ')}`);
  let result = invoke(
    'deploy',
    deployArgs(project, phraseTranslationEnabled ? null : deployFunctionNames),
    true,
  );
  for (let retry = 1; (!result || result.status !== 0) && retry <= 2; retry++) {
    if (!Array.isArray(deployFunctionNames) || deployFunctionNames.length === 0) break;
    const { names, unknown } = failedDeployFunctionNames(
      `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
      deployFunctionNames,
    );
    if (names.length === 0 || unknown.length > 0) {
      if (unknown.length > 0) log(`Cannot map failed Cloud Run services to exports: ${unknown.join(', ')}`);
      break;
    }
    log(`Retrying failed functions (attempt ${retry}/2): ${names.join(', ')}`);
    const args = retryFunctionDeployArgs(project, names);
    steps.push({ step: `deploy-retry-${retry}`, args });
    log(`$ firebase ${args.join(' ')}`);
    result = run(args);
  }
  if (!result || result.status !== 0) {
    const why = result?.error?.message ?? (result?.stderr || result?.stdout || '').toString().trim();
    throw new ReleaseError('deploy', `firebase exited ${result?.status ?? 'without a status'}${why ? ` — ${why}` : ''}`);
  }
  return steps;
}

/**
 * Contract for the release workflow (AC-3, AC-6). Returns violations (empty
 * = OK): the backend job runs after the CI gate, blocking and unconditional,
 * through this script in deploy mode; the app job needs it; nothing else in
 * the workflow deploys the backend or deletes functions.
 */
export function validateReleaseWorkflow(text) {
  const errors = [];
  const backend = extractJob(text, BACKEND_JOB);
  const app = extractJob(text, APP_JOB);
  if (extractJob(text, CI_GATE_JOB) == null) errors.push(`no \`${CI_GATE_JOB}\` job`);
  if (backend == null) return [...errors, `no \`${BACKEND_JOB}\` job`];
  if (app == null) return [...errors, `no \`${APP_JOB}\` (app release) job`];
  if (!jobNeeds(backend).includes(CI_GATE_JOB)) {
    errors.push(`\`${BACKEND_JOB}\` must need \`${CI_GATE_JOB}\` (green CI for the release SHA)`);
  }
  if (!jobNeeds(app).includes(BACKEND_JOB)) {
    errors.push(`the app release job \`${APP_JOB}\` must need \`${BACKEND_JOB}\``);
  }
  // AC-5: the AD-54 benchmark gates this release.
  const perf = extractJob(text, PERF_GATE_JOB);
  if (perf == null) {
    errors.push(`no \`${PERF_GATE_JOB}\` job (AD-54 benchmark release gate)`);
  } else {
    if (!jobNeeds(app).includes(PERF_GATE_JOB)) {
      errors.push(`the app release job \`${APP_JOB}\` must need \`${PERF_GATE_JOB}\``);
    }
    // fyh.324: the production backend cutover must not release when the perf
    // gate is red (or skipped) — that would ship the backend without the app.
    // The no-job-level-if rule below keeps GitHub's default: a job runs only
    // when every job in `needs` succeeded.
    if (!jobNeeds(backend).includes(PERF_GATE_JOB)) {
      errors.push(`\`${BACKEND_JOB}\` must need \`${PERF_GATE_JOB}\` (a red perf gate must block the backend cutover too)`);
    }
    if (!jobNeeds(perf).includes(CI_GATE_JOB)) {
      errors.push(`\`${PERF_GATE_JOB}\` must need \`${CI_GATE_JOB}\``);
    }
    if (!/learner_state_engine_benchmark_test\.dart/.test(perf.replace(/^\s*#.*$/gm, ''))) {
      errors.push(`\`${PERF_GATE_JOB}\` must run test/benchmark/learner_state_engine_benchmark_test.dart`);
    }
  }
  const gate = extractJob(text, CI_GATE_JOB) ?? '';
  for (const [name, job] of [[CI_GATE_JOB, gate], [BACKEND_JOB, backend], [APP_JOB, app], [PERF_GATE_JOB, perf ?? '']]) {
    if (/^ {4}continue-on-error:\s*true/m.test(job) || /^ {8}continue-on-error:\s*true/m.test(job)) {
      errors.push(`\`${name}\` must fail closed (no continue-on-error)`);
    }
    if (/^ {4}if:/m.test(job)) errors.push(`\`${name}\` must not be conditional (no job-level if:)`);
  }
  const code = (s) => s.replace(/^\s*#.*$/gm, '');
  const backendCode = code(backend);
  const runs = backendCode.match(/node tool\/firebase_backend_release\.mjs[^\n]*/g) ?? [];
  if (!/PHRASE_TRANSLATION_ENABLED:\s*\$\{\{\s*vars\.PHRASE_TRANSLATION_ENABLED\s*\}\}/.test(backendCode)) {
    errors.push(`\`${BACKEND_JOB}\` must pass vars.PHRASE_TRANSLATION_ENABLED to the release script`);
  }
  if (runs.length !== 1 || !/--mode deploy\b/.test(runs[0]) || !runs[0].includes(`--project ${PRODUCTION_PROJECT}`)) {
    errors.push(`\`${BACKEND_JOB}\` must run \`node tool/firebase_backend_release.mjs --mode deploy --project ${PRODUCTION_PROJECT}\` exactly once`);
  }
  const all = code(text);
  if (/firebase\s+deploy\b/.test(all)) {
    errors.push('the workflow must not call `firebase deploy` directly (only through the release script)');
  }
  if (/functions:delete/.test(all)) {
    errors.push('the workflow must not call `firebase functions:delete` directly (only through the release script)');
  }
  return errors;
}

function parseArgs(argv) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return { mode: get('--mode'), project: get('--project') };
}

function main(argv) {
  const { mode, project } = parseArgs(argv);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const projectDir = join(repoRoot, 'learning_tracker');
  if (mode !== 'dry-run' && mode !== 'deploy') {
    console.error(`::error::--mode must be dry-run or deploy (got ${JSON.stringify(mode)})`);
    return 2;
  }
  if (!project) {
    console.error('::error::--project is required');
    return 2;
  }
  const errors = [
    ...validateReleaseWorkflow(readFileSync(join(repoRoot, RELEASE_WORKFLOW), 'utf8')).map((e) => `${RELEASE_WORKFLOW}: ${e}`),
    ...validateDeployTargets(projectDir),
  ];
  if (errors.length) {
    for (const e of errors) console.error(`::error::${e}`);
    return 1;
  }
  const phraseTranslationEnabled = process.env.PHRASE_TRANSLATION_ENABLED === 'true';
  const deployFunctionNames = exportedFunctionNames(join(projectDir, 'functions', 'lib', 'index.js'));
  const deployTargetArgs = deployArgs(project, phraseTranslationEnabled ? null : deployFunctionNames);
  if (mode === 'dry-run') {
    console.log('DRY-RUN — the release would run, in order:');
    console.log(`  firebase ${listArgs(project).join(' ')}`);
    console.log(`  firebase ${deleteArgs(project).join(' ')}   (only if any is deployed)`);
    console.log(`  firebase ${listArgs(project).join(' ')}   (fail if any remains)`);
    console.log(`  firebase ${deployTargetArgs.join(' ')}   (once)`);
    return 0;
  }
  if (!process.env.FIREBASE_TOKEN && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error('::error::No production deploy credential: set the FIREBASE_TOKEN repo secret (rulings B5) or GOOGLE_APPLICATION_CREDENTIALS.');
    return 1;
  }
  writeProjectEnvironmentFile(
    join(projectDir, 'functions'),
    project,
    phraseTranslationEnabled,
  );
  const run = (args) => spawnSync('firebase', [...args, '--non-interactive'], {
    cwd: projectDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  try {
    runBackendRelease({
      run: (args) => {
        const r = run(args);
        if (r.stdout && !args.includes('--json')) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
        return r;
      },
      project,
      phraseTranslationEnabled,
      deployFunctionNames,
      log: (m) => console.log(m),
    });
  } catch (e) {
    console.error(`::error::Backend release failed at ${e.message}`);
    return 1;
  }
  console.log(`Backend release done: retired callables absent; ${DEPLOY_TARGETS} deployed once to ${project}.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
