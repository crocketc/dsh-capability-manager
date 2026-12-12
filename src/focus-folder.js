import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./focus-folder.ps1', import.meta.url))

// Reuse the compiled window APIs for a short burst of clicks.
function createHelper() {
  const child = spawn(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-File', script], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
  const lines = createInterface({ input: child.stdout })
  const stop = () => {
    lines.close()
    child.kill()
  }
  child.once('error', stop)
  child.stdin.on('error', stop)
  return { child, stop, replies: lines[Symbol.asyncIterator]() }
}

let helper
let idle
let queue = Promise.resolve()

// Only DSH validates and opens new paths. The helper locates existing windows.
async function activate(directory, controller, signal) {
  signal.throwIfAborted()
  clearTimeout(idle)
  if (!helper || helper.child.exitCode !== null || helper.child.killed) helper = createHelper()
  const { child, stop, replies } = helper
  const timer = setTimeout(stop, 5500)
  signal.addEventListener('abort', stop, { once: true })
  try {
    child.stdin.write(Buffer.from(directory).toString('base64') + '\n')
    let { value } = await replies.next()
    if (value === 'missing') {
      await controller.openWorkspacePath({ path: directory }, signal)
      value = (await replies.next()).value
    } else if (!value) {
      stop()
      return { fallback: true }
    }
    return { focused: value === 'focused' }
  } catch (error) {
    stop()
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    idle = setTimeout(stop, 30000).unref()
  }
}

export function showFolder(directory, controller, signal) {
  if (!controller?.canOpenWorkspacePath?.()) return { fallback: true }
  const result = queue.then(() => activate(directory, controller, signal))
  queue = result.catch(() => {})
  return result
}
