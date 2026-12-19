import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import vm from 'node:vm'
import { gunzipSync } from 'node:zlib'
import ts from 'typescript'
import { H } from '@highlight-run/node'

// In a separate directory with this script and the PR's sveltekit.tsx:
// npm install --ignore-scripts --legacy-peer-deps @highlight-run/node@3.12.1 @sveltejs/kit@2.70.3 @types/node@24.19.2 typescript@5.9.3
// node --experimental-vm-modules validate.mjs
const sourcePath = process.argv[2] ?? 'sveltekit.tsx'
const source = await readFile(sourcePath, 'utf8')
const ast = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declaration = ast.statements.flatMap((s) => ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])
  .find((d) => d.name.getText(ast) === 'svelteKitServerHooks')
assert.ok(declaration && ts.isNoSubstitutionTemplateLiteral(declaration.initializer))
const snippet = declaration.initializer.text
const virtual = path.resolve('hooks.server.ts')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
const host = ts.createCompilerHost(options)
const originalRead = host.readFile.bind(host)
const originalExists = host.fileExists.bind(host)
host.readFile = (file) => path.resolve(file) === virtual ? snippet : originalRead(file)
host.fileExists = (file) => path.resolve(file) === virtual || originalExists(file)
const program = ts.createProgram([virtual], options, host)
const diagnostics = ts.getPreEmitDiagnostics(program)
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (f) => f, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n',
  }))
  process.exit(1)
}
console.log('PASS: documented hooks typecheck against real SvelteKit and Highlight SDK declarations')

const payloads = []
const receiver = createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const data = Buffer.concat(chunks)
    const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(data) : data)
    if (req.url === '/v1/traces') payloads.push(body)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
})
await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${receiver.address().port}`
const context = vm.createContext({ Error })
const code = ts.transpileModule(snippet, { compilerOptions: { module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022 } }).outputText
const hooksModule = new vm.SourceTextModule(code, { context })
const sdk = { ...H, init: (opts) => H.init({ ...opts, projectID: '1', otlpEndpoint: endpoint }) }
try {
  await hooksModule.link(() => new vm.SyntheticModule(['H'], function () { this.setExport('H', sdk) }, { context }))
  await hooksModule.evaluate()
  const event = { request: { headers: new Headers({ 'x-highlight-request': 'local-session/local-request' }) } }
  const parsed = H.parseHeaders(event.request.headers)
  assert.equal(parsed.secureSessionId, 'local-session')
  assert.equal(parsed.requestId, 'local-request')
  const expected = new Response('ok', { status: 202 })
  assert.equal(await hooksModule.namespace.handle({ event, resolve: async () => expected }), expected)
  const failure = new Response('Internal server error', { status: 500 })
  const failedEvent = { request: { headers: new Headers({ 'x-highlight-request': 'failed-session/failed-request' }) } }
  assert.equal(await hooksModule.namespace.handle({ event: failedEvent, resolve: async () => {
    assert.equal(hooksModule.namespace.handleError({ event: failedEvent, error: new Error('local validation only') }).message,
      'Internal server error')
    return failure
  } }), failure)
  await H.flush()
  const spans = payloads.flatMap(p => p.resourceSpans ?? [])
    .flatMap(resource => resource.scopeSpans).flatMap(scope => scope.spans)
  const requests = spans.filter(s => s.name === 'sveltekit.request')
  const attr = (record, key) => record.attributes.find(a => a.key === key)?.value.stringValue
  assert.equal(requests.length, 2)
  const success = requests.find(s => attr(s, 'highlight.session_id') === 'local-session')
  const failed = requests.find(s => attr(s, 'highlight.session_id') === 'failed-session')
  assert.ok(success && failed)
  assert.notEqual(success.spanId, failed.spanId)
  assert.equal(success.events.length, 0)
  const exceptions = failed.events.filter(e => e.name === 'exception')
  assert.equal(exceptions.length, 1)
  assert.equal(attr(exceptions[0], 'exception.message'), 'local validation only')
  console.log('PASS: decoded OTLP; only the failing request span contains the exception')
} finally {
  await H.stop()
  await new Promise((resolve) => receiver.close(resolve))
}
