import { appendFile, readFile } from 'node:fs/promises'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

const controlFile = process.env.MCP_FIXTURE_CONTROL_FILE
if (!controlFile) throw new Error('MCP_FIXTURE_CONTROL_FILE is required')
const callsFile = process.env.MCP_FIXTURE_CALLS_FILE
if (!callsFile) throw new Error('MCP_FIXTURE_CALLS_FILE is required')

const registrations = new Map()
let server

function addTool(name) {
  if (registrations.has(name)) return
  registrations.set(name, server.registerTool(name, {
    description: `Isolated MCP fixture tool ${name}`,
    inputSchema: {},
  }, async () => {
    await appendFile(callsFile, `${name}\n`)
    return { content: [{ type: 'text', text: `called:${name}` }] }
  }))
}

serveStdio(() => {
  server = new McpServer({ name: 'dsh-capability-manager-fixture', version: '1.0.0' }, {
    capabilities: { tools: { listChanged: true } },
  })
  addTool('search')
  addTool('lookup')
  return server
})

let lastContent = ''
const pollControl = async () => {
  try {
    const content = await readFile(controlFile, 'utf8')
    if (content === lastContent) return
    lastContent = content
    const command = JSON.parse(content)
    if (typeof command.add === 'string') addTool(command.add)
    if (typeof command.remove === 'string') {
      registrations.get(command.remove)?.remove()
      registrations.delete(command.remove)
    }
  } catch {
    // The parent may be atomically replacing the control file.
  }
}
setInterval(pollControl, 25).unref()
