'use strict';
// Guards against drift in the Docker deployment, where the same values are spelled out in several files
// that cannot import each other. Two ways they rot silently:
//   • the port: lib/constants.js DEFAULT_PORT is the single source the healthcheck derives from, but the
//     Dockerfile (EXPOSE, CMD --port) and compose (command --port, ports mapping) repeat it as literals.
//     If DEFAULT_PORT changes and a literal doesn't, the healthcheck probes a port nothing listens on and
//     the container restart-loops as "unhealthy". Dockerfile/compose syntax can't reference the constant,
//     so this test is the backstop.
//   • the security flags: compose's `command` fully overrides the Dockerfile CMD, so --bind and
//     --enforce-host-guard are declared independently in both. A hardening flag added to only one would
//     silently not reach the other (compose is the documented entry path). Assert both carry both flags.
// Run: `npm run test:unit`.

const fs = require('fs'), path = require('path'), assert = require('assert');
const PROJECT = path.resolve(__dirname, '..', '..', '..');
const dockerfile = fs.readFileSync(path.join(PROJECT, 'docker', 'Dockerfile'), 'utf-8');
const compose = fs.readFileSync(path.join(PROJECT, 'docker', 'docker-compose.yml'), 'utf-8');
const workflow = fs.readFileSync(path.join(PROJECT, '.github', 'workflows', 'docker.yml'), 'utf-8');
const { DEFAULT_PORT } = require(path.join(PROJECT, 'lib', 'constants'));

let checks = 0;
const ok = (c, m) => { checks++; assert.ok(c, m); };
const P = String(DEFAULT_PORT);

try {
  // ── every Docker port literal equals DEFAULT_PORT ──
  const expose = (dockerfile.match(/^EXPOSE\s+(\d+)/m) || [])[1];
  ok(expose === P, `Dockerfile EXPOSE (${expose}) matches DEFAULT_PORT (${P})`);
  const cmdPort = (dockerfile.match(/--port"?,?\s*"?(\d+)/) || [])[1];
  ok(cmdPort === P, `Dockerfile CMD --port (${cmdPort}) matches DEFAULT_PORT (${P})`);
  const composeCmdPort = (compose.match(/--port"?,\s*"?(\d+)/) || [])[1];
  ok(composeCmdPort === P, `compose command --port (${composeCmdPort}) matches DEFAULT_PORT (${P})`);
  // The published mapping is "127.0.0.1:<host>:<container>"; both sides must be DEFAULT_PORT.
  const mapping = (compose.match(/"127\.0\.0\.1:(\d+):(\d+)"/) || []);
  ok(mapping[1] === P && mapping[2] === P, `compose ports mapping (${mapping[1]}:${mapping[2]}) is DEFAULT_PORT on both sides`);

  // ── the DNS-rebinding / bind security flags are present in BOTH launch commands ──
  const dockerCmd = (dockerfile.match(/^CMD\s+\[.*\]/m) || [''])[0];
  const composeCmd = (compose.match(/command:\s*\[.*\]/) || [''])[0];
  for (const [label, cmd] of [['Dockerfile CMD', dockerCmd], ['compose command', composeCmd]]) {
    ok(/--bind"?,?\s*"?0\.0\.0\.0/.test(cmd), `${label} binds 0.0.0.0 (required for the published port)`);
    ok(/--enforce-host-guard/.test(cmd), `${label} keeps the DNS-rebinding host guard active despite the 0.0.0.0 bind`);
  }

  // ── the builder install is CPU-only and resilient ──
  // onnxruntime-node downloads CUDA EP binaries from NuGet on linux/x64 unless told to skip; the image
  // never uses CUDA, and that download is the fragile part of the build. A registry blip must not fail
  // the build either, so the install carries retry flags.
  const installAt = dockerfile.indexOf('npm install');
  const skipAt = dockerfile.indexOf('ONNXRUNTIME_NODE_INSTALL=skip');
  ok(skipAt > 0 && skipAt < installAt, 'the image build skips the unused onnxruntime CUDA download');
  ok(/^ENV PUPPETEER_SKIP_DOWNLOAD=1$/m.test(dockerfile), 'the image build skips the bundled browser download');
  ok(/npm install[\s\S]{0,300}?--fetch-retries=5/.test(dockerfile), 'the dependency install retries a transient registry failure');

  // ── the container build is gated on the same unit suite as the desktop build ──
  ok(/needs: test/.test(workflow) && /npm run test:unit/.test(workflow),
    'the container build depends on a job that runs the unit suite');

  // ── the native-module smoke probe runs where the app's dependencies resolve ──
  // docker exec inherits WORKDIR /state, where bare requires cannot see /app/node_modules; the probe
  // must opt into /app and resolve onnxruntime-node from its real consumer (hoisted or nested).
  ok(/docker exec --workdir \/app lokyni-ci node -e/.test(workflow) && /require\('faiss-node'\)/.test(workflow),
    'the native-module probe runs from /app so Node resolves the image dependencies');
  ok(/createRequire\(require\.resolve\('@huggingface\/transformers'\)\)/.test(workflow) && /req\('onnxruntime-node'\)/.test(workflow),
    'the probe resolves onnxruntime-node from the package that depends on it');

  // ── the Docker ignore file lives beside the Dockerfile (BuildKit pairing), not at the context root ──
  // Compose sets context: .. and dockerfile: docker/Dockerfile, so BuildKit reads
  // docker/Dockerfile.dockerignore. A second root .dockerignore would be dead weight and could drift.
  const ignorePath = path.join(PROJECT, 'docker', 'Dockerfile.dockerignore');
  ok(fs.existsSync(ignorePath), 'the Docker ignore file sits beside the Dockerfile');
  ok(!fs.existsSync(path.join(PROJECT, '.dockerignore')), 'there is no second context-root Docker ignore file');
  const ignores = fs.readFileSync(ignorePath, 'utf-8');
  ok(/^node_modules$/m.test(ignores) && /^\*\*\/node_modules$/m.test(ignores), 'the ignore file excludes host dependencies');
  ok(/^\.git$/m.test(ignores) && /^package-lock\.json$/m.test(ignores), 'the ignore file excludes git data and any stale lockfile');
  ok(/context:\s*\.\./.test(compose) && /dockerfile:\s*docker\/Dockerfile/.test(compose), 'Compose builds from the root with the docker/ Dockerfile, so BuildKit pairs the ignore file');

  console.log('✓ docker-config-drift: port literals track DEFAULT_PORT and both launch commands carry the security flags');
  console.log(`\nALL DOCKER-CONFIG-DRIFT UNIT TESTS PASSED (${checks} checks)`);
  process.exit(0);
} catch (e) {
  console.error('\n✗ DOCKER-CONFIG-DRIFT UNIT TEST FAILED:', e.message);
  process.exit(1);
}
