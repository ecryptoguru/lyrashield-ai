import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { validateRouting } from "../ci-selection.mjs"

const workflow = readFileSync(new URL("../../workflows/ci.yml", import.meta.url), "utf8")
const lighthouseScript = readFileSync(
  new URL("../lighthouse-production.mjs", import.meta.url),
  "utf8"
)
const mainGapScript = new URL("../classify-main-change-gap.sh", import.meta.url)
const pathClassifier = new URL("../classify-paths.sh", import.meta.url)
const productionRelease = readFileSync(
  new URL("../../workflows/release-production.yml", import.meta.url),
  "utf8"
)
const azureDeploy = readFileSync(
  new URL("../../workflows/deploy-azure.yml", import.meta.url),
  "utf8"
)
const admissionWorkflow = readFileSync(
  new URL("../../workflows/configure-cloud-billing-admission.yml", import.meta.url),
  "utf8"
)
const steps = new Map(
  [...workflow.matchAll(/^      - name: (.+)\n(?:        id: .+\n)?        if: (.+)$/gm)].map(
    (match) => [match[1], match[2]]
  )
)

function runs(name, paths) {
  const output = execFileSync("bash", [".github/scripts/classify-paths.sh"], {
    input: paths.join("\n") + "\n",
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: "" },
  })
  const outputs = Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => line.split("="))
  )
  assert.ok(steps.has(name), `Missing gated step: ${name}`)
  const expression = steps.get(name).replace(/needs\.changes\.outputs\.([\w-]+)/g, (_, key) => {
    assert.ok(key in outputs, `Unknown classifier output: ${key}`)
    return JSON.stringify(outputs[key])
  })
  return runInNewContext(expression, {}, { timeout: 100 })
}

function git(repository, ...args) {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
  }).trim()
}

function writeFile(repository, relativePath, contents) {
  const absolutePath = path.join(repository, relativePath)
  mkdirSync(path.dirname(absolutePath), { recursive: true })
  writeFileSync(absolutePath, contents)
}

function createMainGapFixture({
  pendingFile = "apps/web/src/pending-runtime-change.ts",
  renames = [],
} = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "lyrashield-main-gap-"))
  const repository = path.join(directory, "repo")
  const binaryDirectory = path.join(directory, "bin")
  const ghFixtureDirectory = path.join(directory, "gh-fixtures")
  mkdirSync(repository)
  mkdirSync(binaryDirectory)
  mkdirSync(ghFixtureDirectory)

  git(repository, "init", "-q", "-b", "main")
  git(repository, "config", "user.email", "ci-routing@example.invalid")
  git(repository, "config", "user.name", "CI routing fixture")
  writeFile(repository, "README.md", "Deployed baseline\n")
  for (const rename of renames) writeFile(repository, rename.from, "export const deployed = true\n")
  git(repository, "add", ".")
  git(repository, "commit", "-qm", "deployed baseline")
  const deployedSha = git(repository, "rev-parse", "HEAD")

  if (renames.length > 0) {
    for (const rename of renames) git(repository, "mv", rename.from, rename.to)
  } else {
    writeFile(repository, pendingFile, "export const pending = true\n")
  }
  git(repository, "add", ".")
  git(repository, "commit", "-qm", "runtime change awaiting deployment")
  const pendingSha = git(repository, "rev-parse", "HEAD")

  writeFile(repository, "README.md", "Deployed baseline\nFollow-up docs only\n")
  git(repository, "add", ".")
  git(repository, "commit", "-qm", "docs-only successor")
  const headSha = git(repository, "rev-parse", "HEAD")

  return {
    directory,
    repository,
    binaryDirectory,
    ghFixtureDirectory,
    deployedSha,
    pendingSha,
    headSha,
  }
}

function installCommand(directory, name, contents) {
  const file = path.join(directory, name)
  writeFileSync(file, contents)
  chmodSync(file, 0o755)
}

function runMainGap(
  fixture,
  { cloudflareSha, deployments, statuses, runs: runFixtures, jobs, latestMainSha }
) {
  const outputFile = path.join(fixture.directory, "github-output")
  const repositoryName = "example/lyrashield-ai"
  const writeJson = (name, value) =>
    writeFileSync(path.join(fixture.ghFixtureDirectory, name), JSON.stringify(value))

  writeJson("ref.json", { object: { sha: latestMainSha ?? fixture.headSha } })
  writeJson("deployments.json", deployments ?? [])
  for (const [id, value] of Object.entries(statuses ?? {})) writeJson(`statuses-${id}.json`, value)
  for (const [id, value] of Object.entries(runFixtures ?? {})) writeJson(`run-${id}.json`, value)

  for (const [id, value] of Object.entries(jobs ?? {})) writeJson(`job-${id}.json`, value)

  installCommand(
    fixture.binaryDirectory,
    "gh",
    `#!/usr/bin/env bash
set -euo pipefail
endpoint="\${2:-}"
case "$endpoint" in
  "repos/${repositoryName}/git/ref/heads/main") cat "$GH_FIXTURE_DIR/ref.json" ;;
  "repos/${repositoryName}/deployments?environment=azure-production&ref=main&per_page=100") cat "$GH_FIXTURE_DIR/deployments.json" ;;
  repos/${repositoryName}/deployments/*/statuses?per_page=100)
    id="\${endpoint#repos/${repositoryName}/deployments/}"
    id="\${id%%/*}"
    cat "$GH_FIXTURE_DIR/statuses-$id.json"
    ;;
  repos/${repositoryName}/actions/jobs/*)
    id="\${endpoint##*/}"
    cat "$GH_FIXTURE_DIR/job-$id.json"
    ;;
  repos/${repositoryName}/actions/runs/*)
    id="\${endpoint##*/}"
    cat "$GH_FIXTURE_DIR/run-$id.json"
    ;;
  *) echo "Unexpected GitHub API request: $endpoint" >&2; exit 2 ;;
esac
`
  )
  installCommand(
    fixture.binaryDirectory,
    "curl",
    `#!/usr/bin/env bash
set -euo pipefail
printf '<meta name="lyrashield-build-revision" content="%s">' "$CF_DEPLOYED_SHA"
`
  )

  const result = spawnSync("bash", [mainGapScript.pathname], {
    cwd: fixture.repository,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fixture.binaryDirectory}:${process.env.PATH}`,
      GH_FIXTURE_DIR: fixture.ghFixtureDirectory,
      GH_TOKEN: "fixture-token-must-not-be-printed",
      GITHUB_REPOSITORY: repositoryName,
      GITHUB_WORKSPACE: fixture.repository,
      GITHUB_OUTPUT: outputFile,
      GITHUB_RUN_ID: "12345",
      HEAD_SHA: fixture.headSha,
      CLASSIFIER_SCRIPT: pathClassifier.pathname,
      CF_DEPLOYED_SHA: cloudflareSha,
    },
  })
  const outputs = Object.fromEntries(
    readFileSync(outputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("="))
  )
  validateRouting(outputs)
  return { ...result, outputs }
}

function azureCodeReleaseFixture(id, sha, runId, pathName, conclusion = "success") {
  return {
    deployment: {
      id,
      sha,
      created_at: `2026-10-01T00:00:${String(id).padStart(2, "0")}Z`,
    },
    statuses: [
      {
        state: "success",
        log_url: `https://github.com/example/lyrashield-ai/actions/runs/${runId}/job/${runId * 10}`,
      },
    ],
    run: { path: pathName, head_sha: sha, conclusion },
    job: {
      run_id: runId,
      head_sha: sha,
      status: "completed",
      conclusion,
      name: "deploy-azure / deploy / Deploy Azure Container Apps",
    },
  }
}

function azureFixtures(entries) {
  return {
    deployments: entries.map(({ deployment }) => deployment),
    statuses: Object.fromEntries(
      entries.map(({ deployment, statuses }) => [deployment.id, statuses])
    ),
    runs: Object.fromEntries(
      entries.flatMap(({ statuses, run }) =>
        statuses.map((status) => [status.log_url.match(/\/runs\/(\d+)\//)[1], run])
      )
    ),
    jobs: Object.fromEntries(
      entries.map(({ statuses, job }) => [statuses[0].log_url.match(/\/job\/(\d+)$/)[1], job])
    ),
  }
}

const runtimeSteps = [
  "Migration drift check",
  "Run database migrations",
  "Prove metering and queue invariants with disposable services",
  "Trial integration tests (restricted runtime role)",
  "Agent operation workspace foreign key test",
  "Run required PostgreSQL regression tests",
  "Build app and shared packages",
  "Browser E2E (includes functional mobile shell at 390px)",
  "Portable browser harness",
]

test("independent marketing projects select only their affected tests and browser artifact", () => {
  const cases = [
    [["apps/marketing/src/pages/index.astro"], true, false],
    [["apps/marketing-motion/src/scene.ts"], false, true],
    [["apps/web/src/app/page.tsx"], false, false],
    [[".github/workflows/deploy-azure.yml"], false, false],
    [["ops/worker/run-worker.sh"], false, false],
    [["e2e/dashboard.spec.ts"], false, false],
    [["pnpm-lock.yaml"], true, true],
    [["packages/ui/src/index.ts"], false, false],
    [["packages/security/src/index.ts"], true, false],
    [["packages/evidence-storage/src/index.ts"], true, false],
    [["packages/egress-proxy/package.json"], true, false],
    [["new-runtime-entrypoint.js"], true, true],
    [[".github/workflows/ci.yml", "pnpm-workspace.yaml"], true, true],
    [["apps/marketing/src/pages/index.astro", "apps/marketing-motion/src/scene.ts"], true, true],
  ]
  for (const [paths, marketing, motion] of cases) {
    const output = execFileSync("bash", [".github/scripts/classify-paths.sh"], {
      input: paths.join("\n") + "\n",
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "" },
    })
    const fields = Object.fromEntries(
      output
        .trim()
        .split("\n")
        .map((line) => line.split("="))
    )
    assert.equal(fields["marketing-tests"], String(marketing), String(paths))
    assert.equal(fields["motion-tests"], String(motion), String(paths))
    assert.equal(runs("Marketing browser E2E", paths), marketing, String(paths))
  }
})

test("marketing routing covers its current transitive workspace dependency graph", () => {
  const manifests = new Map(
    readdirSync("packages").flatMap((folder) => {
      try {
        const manifest = JSON.parse(readFileSync(`packages/${folder}/package.json`, "utf8"))
        return [[manifest.name, { folder, manifest }]]
      } catch {
        return []
      }
    })
  )
  const seen = new Set()
  const visit = (manifest) => {
    for (const [name, version] of Object.entries({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    })) {
      if (!version.startsWith("workspace:") || seen.has(name)) continue
      seen.add(name)
      const dependency = manifests.get(name)
      assert.ok(dependency, `Unknown workspace dependency ${name}`)
      assert.equal(
        runs("Marketing browser E2E", [`packages/${dependency.folder}/src/index.ts`]),
        true,
        name
      )
      visit(dependency.manifest)
    }
  }
  visit(JSON.parse(readFileSync("apps/marketing/package.json", "utf8")))
  assert.ok(seen.size > 0)
})

test("motion builds stay selected when app and root dependencies also change", () => {
  for (const paths of [
    ["apps/marketing-motion/src/scene.ts"],
    ["pnpm-lock.yaml"],
    ["apps/marketing-motion/src/scene.ts", "apps/web/src/app/page.tsx"],
  ])
    assert.equal(runs("Build motion", paths), true, String(paths))
  assert.equal(runs("Build motion", ["apps/marketing/src/pages/index.astro"]), false)
})

test("ops and native service tests select their dependency closure without ordinary UI changes", () => {
  for (const [paths, expected] of [
    [[".github/workflows/release-tauri.yml"], true],
    [[".github/scripts/promote-worker-vm.sh"], true],
    [["ops/worker/run-worker.sh"], true],
    [["packages/db/prisma/schema.prisma"], true],
    [["apps/web/package.json"], true],
    [["pnpm-lock.yaml"], true],
    [["run-all-tests.mjs"], true],
    [["apps/web/src/app/page.tsx"], false],
    [["apps/worker/src/index.ts"], false],
    [["apps/marketing/src/pages/index.astro"], false],
    [["e2e/dashboard.spec.ts"], false],
    [["README.md"], false],
    [["apps/web/src/app/page.tsx", "unknown.sh"], true],
  ]) {
    const databaseServices = runs("Start disposable PostgreSQL and Redis", paths)
    assert.equal(
      runs("Test webhook catalog Prisma compatibility", paths),
      expected && databaseServices,
      String(paths)
    )
    assert.equal(runs("Test Azure deployment and alert operations", paths), expected, String(paths))
  }
  assert.match(workflow, /LYRASHIELD_OPS_RUNTIME_ALREADY_VERIFIED: "1"/)
  assert.ok(
    workflow.indexOf("- name: Test webhook catalog Prisma compatibility") <
      workflow.indexOf('LYRASHIELD_OPS_RUNTIME_ALREADY_VERIFIED: "1"')
  )
  const runner = readFileSync("run-all-tests.mjs", "utf8")
  assert.match(runner, /webhook-catalog\.runtime\.test\.mjs/)
  assert.match(runner, /webhook-queue\.runtime\.test\.mjs/)
  assert.match(runner, /: \["\.github\/scripts\/tests\/\*\.test\.mjs"\]/)
})

test("v26 accounting diagnostic changes run their isolated PostgreSQL proof", () => {
  for (const path of [
    ".github/scripts/v26-accounting-diagnostic.mjs",
    ".github/scripts/tests/v26-accounting-diagnostic.test.mjs",
    ".github/scripts/tests/v26-accounting-diagnostic.postgres.test.mjs",
    ".github/scripts/v26-post-migration-readback.mjs",
    ".github/scripts/tests/v26-post-migration-readback.postgres.test.mjs",
    ".github/scripts/v26-schema-classifier.mjs",
  ]) {
    assert.equal(runs("Start disposable PostgreSQL and Redis", [path]), true, path)
    assert.equal(
      runs("Test v26 accounting diagnostic with disposable PostgreSQL", [path]),
      true,
      path
    )
  }
  assert.equal(
    runs("Test v26 accounting diagnostic with disposable PostgreSQL", ["README.md"]),
    false
  )
})

test("ops owns the webhook and Lighthouse assertions without duplicate early invocations", () => {
  const classifierJob = workflow.split("  changes:")[1].split("  app-checks:")[0]
  assert.doesNotMatch(
    classifierJob,
    /webhook-cutover-verification\.workflow\.test|webhook-deploy-dispatch\.test|lighthouse-production\.test/
  )
  assert.match(
    readFileSync(new URL("../../../run-all-tests.mjs", import.meta.url), "utf8"),
    /\.github\/scripts\/tests\/\*\.test\.mjs/
  )
})

test("known tooling retains executable operations checks without runtime suites", () => {
  const paths = [".github/workflows/ci.yml", "run-all-tests.mjs"]
  for (const name of ["Test affected suites", "Test Azure deployment and alert operations"]) {
    assert.equal(runs(name, paths), true, name)
  }
  for (const name of runtimeSteps) assert.equal(runs(name, paths), false, name)
})

test("runtime, mixed, dependency and unknown paths retain production regression gates", () => {
  for (const paths of [
    ["apps/worker/src/index.ts"],
    [".github/workflows/ci.yml", "apps/web/src/app/page.tsx"],
    ["pnpm-lock.yaml"],
    ["new-runtime-entrypoint.js"],
  ]) {
    for (const name of runtimeSteps) assert.equal(runs(name, paths), true, `${paths}: ${name}`)
  }
})

test("PR CI cancels superseded work and releases run independently from protected main", () => {
  const triggers = workflow.match(/^on:\n([\s\S]*?)(?=^permissions:)/m)?.[1] ?? ""
  assert.match(triggers, /^  pull_request:\n    branches: \[main\]$/m)
  // ci.yml is pull_request only: it must never gain a push or
  // pull_request_target trigger. The container-build job's `push: false` build
  // input is not a trigger, so scope the assertion to the trigger block.
  assert.doesNotMatch(triggers, /^  push:/m)
  assert.doesNotMatch(triggers, /^  pull_request_target:/m)
  assert.match(workflow, /^  cancel-in-progress: true$/m)
  assert.doesNotMatch(workflow, /deploy-marketing:|ci-routing:/)
  const classifyStep = workflow
    .split("- name: Classify changed files\n")[1]
    ?.split("\n      - name:")[0]
  assert.ok(classifyStep)
  assert.match(classifyStep, /github\.event\.pull_request\.base\.sha/)
  assert.match(classifyStep, /github\.event\.pull_request\.head\.sha/)
  assert.match(classifyStep, /git diff --no-renames --name-only/)
})

test("the selected PR image-build gate never pushes and feeds the required aggregate", () => {
  const start = workflow.indexOf("\n  container-build:\n")
  assert.notEqual(start, -1, "ci.yml must carry the PR image-build job")
  const nextJob = workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/)
  const job = workflow.slice(start, start + 1 + nextJob)
  assert.match(job, /^    name: Container image build \(no push\)$/m)
  assert.match(
    job,
    /^    if: needs\.changes\.outputs\.web-image == 'true' \|\| needs\.changes\.outputs\.worker-image == 'true' \|\| needs\.changes\.outputs\.egress-image == 'true' \|\| needs\.changes\.outputs\.controller-image == 'true'$/m
  )
  assert.match(job, /^    permissions:\n      contents: read$/m)
  assert.doesNotMatch(job, /id-token|environment:|secrets\.(?!GITHUB_TOKEN)/)
  // Every build step is a no-push build of a release target, including the three
  // control-plane roles whose sources select the same job.
  const targets = [...job.matchAll(/^ {10}target: (.+)$/gm)].map((match) => match[1])
  assert.deepEqual(targets.sort(), [
    "controller",
    "egress-proxy",
    "provider-gateway",
    "runner",
    "supervisor",
    "worker",
  ])
  assert.equal([...job.matchAll(/^ {10}push: false$/gm)].length, 6)
  for (const role of ["controller", "supervisor", "provider-gateway"]) {
    const step = job.split(`target: ${role}`)[0].split("- name: ").pop()
    assert.match(step, /Build [a-z-]+ image \(no push\)\n/)
    assert.match(step, /if: needs\.changes\.outputs\.controller-image == 'true'/)
  }
  assert.doesNotMatch(job, /^ {10}push: true$/m)
  assert.match(
    workflow,
    /needs: \[changes, code-quality, app-checks, marketing-checks, desktop-frontend, container-build\]/
  )
})

test("production Lighthouse remains a real quality gate outside the deployment path", () => {
  const measurement = readFileSync(
    new URL("../../workflows/lighthouse-production.yml", import.meta.url),
    "utf8"
  )
  const marketing = readFileSync(
    new URL("../../workflows/deploy-marketing.yml", import.meta.url),
    "utf8"
  )
  assert.match(measurement, /  schedule:/)
  assert.match(measurement, /timeout-minutes: 20/)
  assert.match(
    measurement,
    /run: node \.github\/scripts\/lighthouse-production\.mjs lighthouse-reports/
  )
  assert.doesNotMatch(marketing, /lighthouse-production|Lighthouse production/)
  assert.match(marketing, /Smoke production routes/)
  assert.match(marketing, /Assert the live homepage/)
  assert.match(lighthouseScript, /if \(evaluation\.failed\) process\.exitCode = 1/)
})

test("Azure deployment and admission serialize traffic mutations on one resource group", () => {
  const deployGroup = azureDeploy.match(/^  group: (.+)$/m)?.[1]
  const admissionGroup = admissionWorkflow.match(/^  group: (.+)$/m)?.[1]
  assert.ok(deployGroup)
  assert.equal(admissionGroup, deployGroup)
  assert.match(azureDeploy, /^  cancel-in-progress: false$/m)
  assert.match(admissionWorkflow, /^  cancel-in-progress: false$/m)
})

test("main change routing carries pending runtime changes across a docs-only successor", (t) => {
  const fixture = createMainGapFixture()
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const operation = azureCodeReleaseFixture(
    3,
    fixture.headSha,
    303,
    ".github/workflows/provision-platform-admins.yml"
  )
  const failedDeploy = azureCodeReleaseFixture(
    2,
    fixture.pendingSha,
    202,
    ".github/workflows/deploy-azure.yml",
    "failure"
  )
  const lastRelease = azureCodeReleaseFixture(
    1,
    fixture.deployedSha,
    101,
    ".github/workflows/release-production.yml"
  )
  const azure = azureFixtures([operation, failedDeploy, lastRelease])
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    ...azure,
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["current-main"], "true")
  assert.equal(result.outputs["docs-only"], "false")
  assert.equal(result.outputs.app, "true")
  assert.equal(result.outputs["azure-deploy"], "true")
  assert.equal(result.outputs["marketing-deploy"], "false")
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fixture-token-must-not-be-printed/)
})

test("renames from app paths into documentation still route affected artifacts", (t) => {
  const fixture = createMainGapFixture({
    renames: [
      { from: "apps/web/src/renamed-out.ts", to: "web-change.md" },
      {
        from: "apps/marketing/src/pages/renamed-out.astro",
        to: "marketing-change.md",
      },
    ],
  })
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const release = azureCodeReleaseFixture(
    1,
    fixture.deployedSha,
    101,
    ".github/workflows/release-production.yml"
  )
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    ...azureFixtures([release]),
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs.app, "true")
  assert.equal(result.outputs.marketing, "true")
  assert.equal(result.outputs["azure-deploy"], "true")
  assert.equal(result.outputs["marketing-deploy"], "true")
})

test("main change routing is target-specific when Azure is current but marketing is behind", (t) => {
  const fixture = createMainGapFixture({
    pendingFile: "apps/marketing/src/pages/pending.astro",
  })
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const latestRelease = azureCodeReleaseFixture(
    1,
    fixture.headSha,
    101,
    ".github/workflows/release-production.yml"
  )
  const azure = azureFixtures([latestRelease])
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    ...azure,
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["azure-deploy"], "false")
  assert.equal(result.outputs["marketing-deploy"], "true")
  assert.equal(result.outputs.app, "false")
  assert.equal(result.outputs.marketing, "true")
})

test("tooling-only changes skip both deployments when both production baselines are current", (t) => {
  const fixture = createMainGapFixture({ pendingFile: ".github/workflows/ci.yml" })
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const currentRelease = azureCodeReleaseFixture(
    1,
    fixture.deployedSha,
    101,
    ".github/workflows/release-production.yml"
  )
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    ...azureFixtures([currentRelease]),
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["current-main"], "true")
  assert.equal(result.outputs["azure-deploy"], "false")
  assert.equal(result.outputs["marketing-deploy"], "false")
  assert.match(
    result.stdout,
    new RegExp(
      `release-routing current-main=true head=${fixture.headSha} azure-base=${fixture.deployedSha} marketing-base=${fixture.deployedSha} validation-base=${fixture.deployedSha} azure=skip marketing=skip reason=classified`
    )
  )
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fixture-token-must-not-be-printed/)
})

test("serial-comma baseline changes skip both production deployments", (t) => {
  const fixture = createMainGapFixture({ pendingFile: "lint/serial-comma-baseline.json" })
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const currentRelease = azureCodeReleaseFixture(
    1,
    fixture.deployedSha,
    101,
    ".github/workflows/release-production.yml"
  )
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    ...azureFixtures([currentRelease]),
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["current-main"], "true")
  assert.equal(result.outputs["azure-deploy"], "false")
  assert.equal(result.outputs["marketing-deploy"], "false")
  assert.match(
    result.stdout,
    new RegExp(
      `release-routing current-main=true head=${fixture.headSha} azure-base=${fixture.deployedSha} marketing-base=${fixture.deployedSha} validation-base=${fixture.deployedSha} azure=skip marketing=skip reason=classified`
    )
  )
})

test("main change routing fails closed when a deployed baseline cannot be proven", (t) => {
  const fixture = createMainGapFixture()
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const operationsOnly = azureCodeReleaseFixture(
    1,
    fixture.headSha,
    101,
    ".github/workflows/configure-cloud-billing-admission.yml"
  )
  const azure = azureFixtures([operationsOnly])
  const result = runMainGap(fixture, {
    cloudflareSha: "a".repeat(40),
    ...azure,
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["current-main"], "true")
  assert.equal(result.outputs["docs-only"], "false")
  assert.equal(result.outputs.app, "true")
  assert.equal(result.outputs.marketing, "true")
  assert.equal(result.outputs.desktop, "true")
  assert.equal(result.outputs.shared, "true")
  assert.equal(result.outputs["azure-deploy"], "true")
  assert.equal(result.outputs["marketing-deploy"], "true")
  assert.match(result.stdout, /release-routing .*reason=azure-baseline-unavailable/)
})

test("stale main runs retain validation but cannot route a production deployment", (t) => {
  const fixture = createMainGapFixture()
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const result = runMainGap(fixture, {
    cloudflareSha: fixture.deployedSha,
    latestMainSha: fixture.pendingSha,
    deployments: [],
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["current-main"], "false")
  assert.equal(result.outputs["docs-only"], "false")
  assert.equal(result.outputs.app, "true")
  assert.equal(result.outputs["azure-deploy"], "true")
  assert.equal(result.outputs["marketing-deploy"], "true")
  assert.match(result.stdout, /release-routing .*reason=superseded-main/)
})

test("Azure and marketing releases route the exact current merged SHA independently", () => {
  assert.match(productionRelease, /  push:\n    branches: \[main\]/)
  assert.doesNotMatch(productionRelease, /workflow_run:|download-artifact|ci-routing/)
  assert.match(productionRelease, /^  cancel-in-progress: false$/m)
  assert.match(productionRelease, /HEAD_SHA: \$\{\{ github\.sha \}\}/)
  assert.match(productionRelease, /classify-main-change-gap\.sh/)
  const routing = productionRelease.split("  routing:\n")[1].split("\n  deploy-azure:")[0]
  assert.match(routing, /timeout-minutes: 10/)
  assert.match(routing, /checks: read/)
  assert.match(routing, /pull-requests: read/)
  assert.ok(
    routing.indexOf("node .github/scripts/qualify-release-source.mjs") <
      routing.indexOf("id: classify")
  )
  assert.doesNotMatch(routing, /continue-on-error:|if:.*always\(/)
  assert.match(
    workflow,
    /name: "Detect changed paths \[source: pr=\$\{\{ github.event.pull_request.number \}\} base=\$\{\{ github.event.pull_request.base.sha \}\} head=\$\{\{ github.event.pull_request.head.sha \}\} merge=\$\{\{ github.sha \}\}\]"/
  )
  for (const route of ["azure", "marketing"]) {
    const release = productionRelease.split(`  deploy-${route}:\n`)[1]?.split(/\n  [a-z-]+:\n/)[0]
    assert.ok(release)
    if (route === "azure") {
      assert.match(release, /needs: \[routing\]/)
      assert.match(release, /if: .*&& vars\.AZURE_RESOURCE_GROUP != ''$/m)
      assert.doesNotMatch(release, /cold_release: true/)
    } else {
      assert.match(release, /needs: routing/)
      assert.doesNotMatch(release, /AZURE_RESOURCE_GROUP/)
    }
    assert.match(release, /needs\.routing\.outputs\.current-main == 'true'/)
    assert.match(release, /source_sha: \$\{\{ github\.sha \}\}/)
    assert.doesNotMatch(release, /needs:.*deploy-/)
  }
})

test("rendered-copy comma ratchet is a blocking CI step", () => {
  const step = workflow.match(
    /      - name: Serial-comma copy ratchet\n([\s\S]*?)(?=      - name:)/
  )?.[0]
  assert.ok(step, "Missing rendered-copy comma ratchet")
  assert.match(step, /run: pnpm lint:copy-comma/)
  assert.doesNotMatch(step, /^        continue-on-error:/m)
})

test("CI tooling gates also run when shared ratchet baselines change", () => {
  const step = workflow.match(/      - name: Lint CI tooling\n        if: ([^\n]+)/)?.[1]
  assert.ok(step, "Missing CI tooling lint gate")
  assert.match(step, /needs\.changes\.outputs\.shared == 'true'/)
})

test("a successful Azure runtime deployment remains current when independent marketing fails", (t) => {
  const f = createMainGapFixture({ pendingFile: "packages/shared/src/pending.ts" })
  t.after(() => rmSync(f.directory, { recursive: true, force: true }))
  const entry = azureCodeReleaseFixture(
    1,
    f.pendingSha,
    404,
    ".github/workflows/release-production.yml",
    "failure"
  )
  entry.job.conclusion = "success"
  const result = runMainGap(f, { cloudflareSha: f.deployedSha, ...azureFixtures([entry]) })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.outputs["azure-deploy"], "false")
  assert.equal(result.outputs["marketing-deploy"], "true")
})

for (const mutation of [
  (job) => {
    job.name = "Check existing webhook writers before image build"
  },
  (job) => {
    job.head_sha = "0".repeat(40)
  },
  (job) => {
    job.run_id = 1
  },
  (job) => {
    job.conclusion = "failure"
  },
]) {
  test("Azure routing rejects an unrelated, mismatched or failed environment job", (t) => {
    const f = createMainGapFixture()
    t.after(() => rmSync(f.directory, { recursive: true, force: true }))
    const entry = azureCodeReleaseFixture(
      1,
      f.pendingSha,
      404,
      ".github/workflows/release-production.yml"
    )
    mutation(entry.job)
    const result = runMainGap(f, { cloudflareSha: f.deployedSha, ...azureFixtures([entry]) })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.outputs["azure-deploy"], "true")
  })
}

for (const current of [true, false]) {
  test(`marketing source check skips superseded work cleanly: current=${current}`, (t) => {
    const workflow = readFileSync(
      new URL("../../workflows/deploy-marketing.yml", import.meta.url),
      "utf8"
    )
    const source = workflow
      .split("        run: |\n")[1]
      .split("\n  deploy-marketing:")[0]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n")
    const directory = mkdtempSync(path.join(tmpdir(), "marketing-current-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const sha = "a".repeat(40)
    installCommand(
      directory,
      "gh",
      `#!/bin/sh\nprintf '%s\n' '${current ? sha : "b".repeat(40)}'\n`
    )
    const output = path.join(directory, "output")
    const result = spawnSync("bash", ["-c", source], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        SOURCE_SHA: sha,
        GITHUB_REPOSITORY: "example/repo",
        GITHUB_OUTPUT: output,
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, "utf8"), `current=${current}\n`)
    assert.match(workflow, /if: needs\.source\.outputs\.current == 'true'/)
  })
}

test("cargo-only desktop harness quality generates its database client before typechecking", () => {
  const quality = workflow.split("\n  code-quality:\n")[1].split("\n  app-checks:\n")[0]
  assert.ok(
    quality.indexOf("Generate Prisma Client for static analysis") <
      quality.indexOf("Typecheck portable browser harness")
  )
  assert.equal(
    runs("Generate Prisma Client for static analysis", ["apps/desktop/src-tauri/Cargo.lock"]),
    true
  )
  assert.equal(
    runs("Typecheck portable browser harness", ["apps/desktop/src-tauri/Cargo.lock"]),
    true
  )
  assert.equal(runs("Typecheck portable browser harness", ["packages/db/src/client.ts"]), true)
})
