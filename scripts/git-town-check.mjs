// Only for the inspected Git Town Action fixture in docs/bundle.md.
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
if (pkg.name !== '@git-town/action' || pkg.version !== '1.3.4')
  throw Error('Use git-town/action at the pinned revision.')
const env = {
  ...process.env,
  CI: 'true',
  NO_COLOR: '1',
  npm_config_offline: 'true',
  npm_config_update_notifier: 'false',
}
for (const command of [
  'npm run build',
  'npm run typecheck',
  'npm run test:ci -- --maxWorkers=2 --minWorkers=1',
])
  execSync(command, { stdio: 'inherit', env, windowsHide: true })
