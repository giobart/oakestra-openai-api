// Installs @oakestra/* from the tarballs `pnpm pack:local` writes in a dashboard-v2 checkout, to
// build against unreleased dashboard changes. Only `pnpm deps:local` loads this file, without a
// lockfile, so pnpm-workspace.yaml and pnpm-lock.yaml never see the local paths.
// `pnpm deps:published` goes back to the locked versions.
//
// DASHBOARD_DIR picks the checkout. By default it's dashboard-v2 next to this repository's main
// checkout, which also works from a git worktree.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function dashboardDir() {
  if (process.env.DASHBOARD_DIR) return path.resolve(process.env.DASHBOARD_DIR)
  const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
  }).trim()
  return path.resolve(gitDir, '..', '..', 'dashboard-v2')
}

const dir = path.join(dashboardDir(), '.local-packages')
const tarballs = {}
for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
  const match = /^oakestra-(.+)-\d+\.\d+\.\d+.*\.tgz$/.exec(file)
  if (match) tarballs[`@oakestra/${match[1]}`] = path.join(dir, file)
}
if (Object.keys(tarballs).length === 0) {
  throw new Error(`no tarballs in ${dir}: run pnpm pack:local in the dashboard, or set DASHBOARD_DIR`)
}

export const hooks = {
  // Runs for every package, so the packages' dependencies on each other (the SDK on
  // @oakestra/api) come from the tarballs too.
  readPackage(pkg) {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        if (tarballs[name]) pkg[field][name] = `file:${tarballs[name]}`
      }
    }
    return pkg
  },
}
