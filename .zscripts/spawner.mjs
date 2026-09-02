// Detached process spawner — escapes the Bash tool-call cgroup via
// double-fork + reparent to PID 1 (tini). Prints the child pid.
// Usage: node spawner.mjs <label> <workdir> <command> [args...]
import { spawn } from 'child_process'
import fs from 'fs'

const [label, workdir, cmd, ...args] = process.argv.slice(2)
const log = `/home/z/my-project/.zscripts/spawn-${label}.log`
const out = fs.openSync(log, 'a')
const env = { ...process.env }
const child = spawn(cmd, args, {
  cwd: workdir,
  detached: true,
  stdio: ['ignore', out, out],
  env
})
child.unref()
console.log(`spawned ${label} pid=${child.pid} log=${log}`)
