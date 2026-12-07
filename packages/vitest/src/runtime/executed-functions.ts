import type { ExecutedFunction } from './runner/types'
import { hash } from 'node:crypto'
import { decodedMappings, encodedMappings, TraceMap } from '@jridgewell/trace-mapping'
import { DecodedMap } from '@vitest/utils/source-map'
import { parse } from 'acorn'

const MARKS = '__vitest_executed_functions__'

interface DeclaredFunction {
  declaration: string
  start: number
  end: number
  children: DeclaredFunction[]
  hash?: string
}

interface ProbedModule {
  source: string
  comments: [start: number, end: number][]
  code: string
  functions: DeclaredFunction[]
  insertions: [position: number, length: number][]
}

interface Evaluation {
  file: string
  module: ProbedModule
  marks: Uint8Array
}

interface ProbedEvaluation {
  code: string
  argumentName: string
  marks: Uint8Array
  mapSourceMap: (sourceMap: string) => DecodedMap
}

export class ExecutedFunctionsRecorder {
  private modules = new Map<string, ProbedModule>()
  private evaluations: Evaluation[] = []

  public probe(code: string, file: string): ProbedEvaluation {
    let module = this.modules.get(code)
    if (!module) {
      module = probeModule(code)
      this.modules.set(code, module)
    }
    const marks = new Uint8Array(module.functions.length)
    this.evaluations.push({ file, module, marks })
    return {
      code: module.code,
      argumentName: MARKS,
      marks,
      mapSourceMap: (sourceMap) => shiftSourceMap(sourceMap, file, code, module.insertions),
    }
  }

  public take(): ExecutedFunction[] {
    const functions = new Map<string, ExecutedFunction>()
    for (const { file, module, marks } of this.evaluations) {
      for (let index = marks.indexOf(1); index !== -1; index = marks.indexOf(1, index + 1)) {
        marks[index] = 0
        const fn = module.functions[index]
        const hash = (fn.hash ??= hashFunction(module, fn))
        functions.set(`${file}\0${fn.declaration}\0${hash}`, {
          file,
          declaration: fn.declaration,
          hash,
        })
      }
    }
    return [...functions.values()]
  }
}

function probeModule(source: string): ProbedModule {
  const moduleScope: DeclaredFunction = {
    declaration: '',
    start: 0,
    end: source.length,
    children: [],
  }
  const functions = [moduleScope]
  const edits: [position: number, text: string][] = [[0, `${mark(0)};`]]

  const comments: [start: number, end: number][] = []
  let program: any
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      onComment: (_block, _text, start, end) => comments.push([start, end]),
    })
  } catch {
    program = { body: [] }
  }

  interface Scope {
    path: string
    siblings: Map<string, number>
    owner: DeclaredFunction
  }

  function enter(node: any, parent: any, scope: Scope) {
    const label = declarationLabel(node, parent)
    if (label === undefined) {
      visitChildren(node, scope)
      return
    }
    if (isExportGetter(node, parent)) {
      return
    }
    const ordinal = scope.siblings.get(label) ?? 0
    scope.siblings.set(label, ordinal + 1)
    const declaration = `${scope.path ? `${scope.path} > ` : ''}${label}#${ordinal}`
    let owner = scope.owner
    if (!isClass(node)) {
      const fn: DeclaredFunction = { declaration, start: node.start, end: node.end, children: [] }
      const index = functions.push(fn) - 1
      owner.children.push(fn)
      owner = fn
      if (node.body.type === 'BlockStatement') {
        edits.push([node.body.start + 1, `${mark(index)};`])
      } else {
        edits.push([node.body.start, `(${mark(index)},`])
        edits.push([node.body.end, ')'])
      }
    }
    visitChildren(node, { path: declaration, siblings: new Map(), owner })
  }

  function visitChildren(node: any, scope: Scope) {
    for (const key in node) {
      const value = node[key]
      if (Array.isArray(value)) {
        for (const child of value) {
          if (isNode(child)) {
            enter(child, node, scope)
          }
        }
      } else if (isNode(value)) {
        enter(value, node, scope)
      }
    }
  }

  visitChildren(program, { path: '', siblings: new Map(), owner: moduleScope })

  edits.sort((a, b) => a[0] - b[0])
  let code = ''
  let position = 0
  for (const [at, text] of edits) {
    code += source.slice(position, at) + text
    position = at
  }
  code += source.slice(position)

  return {
    source,
    comments,
    code,
    functions,
    insertions: edits.map(([at, text]) => [at, text.length]),
  }
}

function mark(index: number) {
  return `${MARKS}[${index}]=1`
}

function isNode(value: unknown): value is { type: string } {
  return value != null && typeof (value as any).type === 'string'
}

function isClass(node: any) {
  return node.type === 'ClassDeclaration' || node.type === 'ClassExpression'
}

function declarationLabel(node: any, parent: any): string | undefined {
  switch (node.type) {
    case 'FunctionDeclaration':
      return `function ${node.id.name}`
    case 'FunctionExpression':
      if (
        parent.type === 'MethodDefinition' ||
        (parent.type === 'Property' &&
          parent.value === node &&
          (parent.method || parent.kind !== 'init'))
      ) {
        const kind = parent.kind === 'init' ? 'method' : parent.kind
        return `${kind} ${propertyName(parent)}`
      }
      return `function ${node.id?.name ?? assignedName(parent, node)}`
    case 'ArrowFunctionExpression':
      return `arrow ${assignedName(parent, node)}`
    case 'ClassDeclaration':
    case 'ClassExpression':
      return `class ${node.id?.name ?? assignedName(parent, node)}`
  }
}

function assignedName(parent: any, node: any): string {
  if (
    parent.type === 'VariableDeclarator' &&
    parent.init === node &&
    parent.id.type === 'Identifier'
  ) {
    return parent.id.name
  }
  if (
    (parent.type === 'Property' || parent.type === 'PropertyDefinition') &&
    parent.value === node
  ) {
    return propertyName(parent)
  }
  return ''
}

function propertyName(property: any): string {
  const key = property.key
  if (property.computed) {
    return ''
  }
  if (key.type === 'Identifier') {
    return key.name
  }
  if (key.type === 'PrivateIdentifier') {
    return `#${key.name}`
  }
  return String(key.value)
}

// Vite defines every export as a getter that only reads the exported binding
function isExportGetter(node: any, parent: any) {
  return (
    node.type === 'ArrowFunctionExpression' &&
    parent.type === 'CallExpression' &&
    parent.callee.type === 'Identifier' &&
    parent.callee.name === '__vite_ssr_exportName__'
  )
}

function hashFunction({ source, comments }: ProbedModule, fn: DeclaredFunction): string {
  const replacements: [start: number, end: number, text: string][] = [
    ...fn.children.map(({ start, end, declaration }): [number, number, string] => [
      start,
      end,
      `\0${declaration}\0`,
    ]),
    ...comments
      .filter(([start, end]) => start >= fn.start && end <= fn.end)
      .map(([start, end]): [number, number, string] => [start, end, '']),
  ].sort((a, b) => a[0] - b[0])
  let text = ''
  let position = fn.start
  for (const [start, end, replacement] of replacements) {
    if (start >= position) {
      text += `${source.slice(position, start)}${replacement}`
      position = end
    }
  }
  text += source.slice(position, fn.end)
  return hash('sha1', text, 'hex')
}

function shiftSourceMap(
  sourceMap: string,
  file: string,
  code: string,
  insertions: [position: number, length: number][],
): DecodedMap {
  const map = JSON.parse(sourceMap)
  const lines = decodedMappings(new TraceMap(map)).map((line) =>
    line.map((segment) => [...segment]),
  )
  const insertedByLine = new Map<number, [column: number, length: number][]>()
  let line = 0
  let lineStart = 0
  for (const [position, length] of insertions) {
    let next = code.indexOf('\n', lineStart)
    while (next !== -1 && next < position) {
      line++
      lineStart = next + 1
      next = code.indexOf('\n', lineStart)
    }
    const inserted = insertedByLine.get(line) ?? []
    inserted.push([position - lineStart, length])
    insertedByLine.set(line, inserted)
  }
  for (const [line, inserted] of insertedByLine) {
    for (const segment of lines[line] ?? []) {
      const column = segment[0]
      for (const [at, length] of inserted) {
        if (at <= column) {
          segment[0] += length
        }
      }
    }
  }
  const mappings = encodedMappings(new TraceMap({ ...map, mappings: lines }))
  return new DecodedMap({ ...map, mappings }, file)
}
