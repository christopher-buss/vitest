import type { ExecutedFunction, Task } from './runner/types'
import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  decodedMappings,
  encodedMappings,
  originalPositionFor,
  TraceMap,
} from '@jridgewell/trace-mapping'
import { DecodedMap } from '@vitest/utils/source-map'
import { parse } from 'acorn'
import { dirname, resolve } from 'pathe'
import { getDuplicateIndex } from './runner/seed'

const MARKS = '__vitest_executed_functions_'
const MARKS_IN_TEXT = new RegExp(`${MARKS}(\\d+)__\\[`)

const probedModules: ProbedModule[] = []
const recorderOfRealm = new WeakMap<object, ExecutedFunctionsRecorder>()

interface Code {
  text: string
  comments: [start: number, end: number][]
  names?: NameArgument[]
}

interface NameArgument {
  call: string
  start: number
  end: number
}

interface DeclaredFunction {
  declaration: string
  start: number
  bodyStart: number
  end: number
  children: DeclaredFunction[]
  code: Code
  metadata?: string[]
  hashes?: Map<string, string>
}

interface FunctionNode {
  declaration: string
  node: any
  owner: FunctionNode | undefined
}

interface ParsedCode extends Code {
  parsed: boolean
  functions: FunctionNode[]
  metadata: { text: string; owner: FunctionNode | undefined }[]
  calls: any[]
  resumes: Resume[]
}

interface Resume {
  node: any
  statement: any
  owner: FunctionNode | undefined
}

interface OriginalSource {
  declarations: DeclaredFunction[]
  parents: number[]
  ownerAt: (position: string) => number | undefined
  startingAfter: (position: string) => number | undefined
}

interface ProbedModule {
  id: number
  code: string
  unprobedCode: string
  edits: [position: number, text: string][]
  functions: { start: number; end: number; slot: number }[]
  declarations: DeclaredFunction[]
  map: DecodedMap | undefined
}

interface Evaluation {
  file: string
  module: ProbedModule
  marks: Uint8Array
}

interface Load {
  functions: FunctionSet
  evaluations: Set<Evaluation>
}

export interface ProbedEvaluation {
  code: string
  argumentName: string
  marks: Uint8Array
  map: DecodedMap | undefined
  loaded: (module: object) => void
}

class FunctionSet {
  private slots = new Map<Evaluation, Uint8Array>()

  public add(evaluation: Evaluation, slot: number): void {
    let slots = this.slots.get(evaluation)
    if (!slots) {
      slots = new Uint8Array(evaluation.marks.length)
      this.slots.set(evaluation, slots)
    }
    slots[slot] = 1
  }

  public addAll(other: FunctionSet): void {
    for (const [evaluation, slots] of other.slots) {
      for (let slot = slots.indexOf(1); slot !== -1; slot = slots.indexOf(1, slot + 1)) {
        this.add(evaluation, slot)
      }
    }
  }

  public functions(registrations: Set<string>): ExecutedFunction[] {
    const functions = new Map<string, ExecutedFunction>()
    for (const [{ file, module }, slots] of this.slots) {
      for (let slot = slots.indexOf(1); slot !== -1; slot = slots.indexOf(1, slot + 1)) {
        addFunction(functions, file, module.declarations[slot], registrations)
      }
    }
    return [...functions.values()]
  }
}

export class ExecutedFunctionsRecorder {
  private modules = new Map<string, Promise<ProbedModule>>()
  private originals = new Map<string, Promise<OriginalSource | undefined>>()
  private evaluations = new Map<ProbedModule, Evaluation>()
  private registrations = new Set<string>()
  private executed = new FunctionSet()
  private history = new FunctionSet()
  private declared = new Set<Evaluation>()
  private loading = new Set<Load>()
  private loads = new WeakMap<object, Load>()

  public recordRegistration(file: string, location: { line: number; column: number }): void {
    this.registrations.add(`${file}:${location.line}:${location.column}`)
  }

  public async probe(
    code: string,
    file: string,
    sourceMap: string | undefined,
    realm: typeof globalThis,
  ): Promise<ProbedEvaluation> {
    if (!recorderOfRealm.has(realm.Function.prototype)) {
      instrumentRealm(realm.Function.prototype)
    }
    recorderOfRealm.set(realm.Function.prototype, this)
    const key = `${file}\0${sourceMap}\0${code}`
    let probed = this.modules.get(key)
    if (!probed) {
      probed = this.probeModule(code, file, sourceMap)
      this.modules.set(key, probed)
    }
    const module = await probed
    let evaluation = this.evaluations.get(module)
    if (!evaluation) {
      evaluation = { file, module, marks: new Uint8Array(module.declarations.length) }
      this.evaluations.set(module, evaluation)
    }
    this.collect()
    const load: Load = { functions: new FunctionSet(), evaluations: new Set() }
    this.loading.add(load)
    this.declare(evaluation)
    return {
      code: module.code,
      argumentName: marksName(module.id),
      marks: evaluation.marks,
      map: module.map,
      loaded: (node) => {
        this.collect()
        this.loading.delete(load)
        this.loads.set(node, load)
      },
    }
  }

  public imported(node: { evaluated: boolean }): void {
    const load = this.loads.get(node)
    if (!load || !node.evaluated) {
      return
    }
    for (const functions of this.targets()) {
      functions.addAll(load.functions)
    }
    for (const evaluation of load.evaluations) {
      this.declare(evaluation)
    }
  }

  public markRange(module: ProbedModule, start: number, end: number): void {
    const evaluation = this.evaluations.get(module)
    if (!evaluation) {
      return
    }
    for (const fn of module.functions) {
      if (fn.start >= start && fn.end <= end) {
        evaluation.marks[fn.slot] = 1
      }
    }
  }

  public nameOf(task: Task): ExecutedFunction {
    return {
      file: task.file.filepath,
      declaration: `name ${task.id}`,
      hash: hash('sha1', `${getDuplicateIndex(task)} ${task.name}`, 'hex'),
    }
  }

  public take(): ExecutedFunction[] {
    this.collect()
    const functions = this.executed.functions(this.registrations)
    this.executed = new FunctionSet()
    return functions
  }

  public ran(): ExecutedFunction[] {
    this.collect()
    return this.history.functions(this.registrations)
  }

  public resetModules(): void {
    this.collect()
    this.history = new FunctionSet()
  }

  public takeDeclared(): ExecutedFunction[] {
    const functions = new Map<string, ExecutedFunction>()
    for (const { file, module } of this.declared) {
      for (const fn of module.declarations) {
        addFunction(functions, file, fn, this.registrations)
      }
    }
    this.declared = new Set()
    return [...functions.values()]
  }

  private collect(): void {
    const targets = this.targets()
    for (const evaluation of this.evaluations.values()) {
      const marks = evaluation.marks
      for (let slot = marks.indexOf(1); slot !== -1; slot = marks.indexOf(1, slot + 1)) {
        marks[slot] = 0
        for (const functions of targets) {
          functions.add(evaluation, slot)
        }
      }
    }
  }

  private targets(): FunctionSet[] {
    return [this.executed, this.history, ...[...this.loading].map((load) => load.functions)]
  }

  private declare(evaluation: Evaluation): void {
    this.declared.add(evaluation)
    for (const load of this.loading) {
      load.evaluations.add(evaluation)
    }
  }

  private async probeModule(
    code: string,
    file: string,
    sourceMap: string | undefined,
  ): Promise<ProbedModule> {
    const evaluated = parseCode(code)
    const map = sourceMap ? JSON.parse(sourceMap) : undefined
    const original = map && evaluated.parsed ? await this.originalSource(map, file) : undefined
    const slots = original && slotsInOriginal(evaluated, new TraceMap(map), original)
    const declarations = slots ? [...original.declarations] : declarationsOf(evaluated)
    if (slots) {
      for (const { text, owner } of evaluated.metadata) {
        const slot = owner ? slots[evaluated.functions.indexOf(owner)] : 0
        if (slot !== -1) {
          const declared = declarations[slot]
          declarations[slot] = {
            ...declared,
            metadata: [...(declared.metadata ?? []), text],
            hashes: undefined,
          }
        }
      }
      const evaluatedDeclarations = declarationsOf(evaluated)
      slots.forEach((slot, index) => {
        if (slot === -1) {
          slots[index] = declarations.push(evaluatedDeclarations[index + 1]) - 1
        }
      })
    }
    const id = probedModules.length
    const insertions = new Insertions()
    insertions.statement(0, `${mark(id, 0)};`)
    const slotOf = new Map<FunctionNode | undefined, number>([[undefined, 0]])
    evaluated.functions.forEach((fn, index) => slotOf.set(fn, slots ? slots[index] : index + 1))
    const functions = evaluated.functions.map((fn) => {
      const slot = slotOf.get(fn)!
      for (const expression of [...parameterExpressions(fn.node.params), fn.node.body]) {
        if (expression.type === 'BlockStatement') {
          insertions.statement(expression.start + 1, `${mark(id, slot)};`)
        } else {
          insertions.wrap(expression, `(${mark(id, slot)},`, ')')
        }
      }
      return { start: fn.node.start, end: fn.node.end, slot }
    })
    for (const { node, statement, owner } of evaluated.resumes) {
      const probe = mark(id, slotOf.get(owner)!)
      if (node.type === 'BlockStatement') {
        insertions.statement(node.start + 1, `${probe};`)
      } else if (node.type === 'ForOfStatement') {
        if (node.body.type === 'BlockStatement') {
          insertions.statement(node.body.start + 1, `${probe};`)
        } else {
          insertions.wrap(node.body, `{${probe};`, '}')
        }
        insertions.wrap(statement, 'try{', `}finally{${probe}}`)
      } else {
        insertions.wrap(node, '[', `,${probe}][0]`)
      }
    }
    const edits = insertions.sorted()
    let probed = ''
    let position = 0
    for (const [at, text] of edits) {
      probed += code.slice(position, at) + text
      position = at
    }
    probed += code.slice(position)
    const module: ProbedModule = {
      id,
      code: probed,
      unprobedCode: code,
      edits,
      functions,
      declarations,
      map: map && shiftSourceMap(map, file, code, edits),
    }
    probedModules.push(module)
    return module
  }

  private async originalSource(map: any, file: string): Promise<OriginalSource | undefined> {
    if (map.sources?.length !== 1) {
      return undefined
    }
    const sourceFile = resolve(dirname(file), map.sourceRoot ?? '', map.sources[0])
    let text: string | undefined = map.sourcesContent?.[0] ?? undefined
    if (text === undefined) {
      try {
        text = await readFile(sourceFile, 'utf8')
      } catch {
        return undefined
      }
    }
    const key = `${sourceFile}\0${text}`
    let original = this.originals.get(key)
    if (!original) {
      original = eraseTypes(text, sourceFile).then(
        (erased) => originalSourceOf(erased, sourceFile),
        () => undefined,
      )
      this.originals.set(key, original)
    }
    return original
  }
}

async function eraseTypes(text: string, file: string): Promise<{ code: string; map: any }> {
  const vite: any = await import('vite')
  const { code, map } = vite.transformWithOxc
    ? await vite.transformWithOxc(text, file, { sourcemap: true })
    : await vite.transformWithEsbuild(text, file, { sourcemap: true })
  return { code, map }
}

function originalSourceOf(
  erased: { code: string; map: any },
  file: string,
): OriginalSource | undefined {
  const code = parseCode(erased.code)
  if (!code.parsed || !erased.map) {
    return undefined
  }
  code.names = nameArguments(code, new TraceMap(erased.map), file)
  const owners = new Map<string, number>()
  const starts = new Map<number, string>()
  const functions = [undefined, ...code.functions]
  for (const { offset, position } of mappedPositions(erased.code, new TraceMap(erased.map))) {
    const owner = functions.indexOf(innermostAt(code.functions, offset))
    owners.set(position, owners.has(position) && owners.get(position) !== owner ? -1 : owner)
    if (!starts.has(owner)) {
      starts.set(owner, position)
    }
  }
  const lines = new Map<string, number[]>()
  for (const position of owners.keys()) {
    const [source, line, column] = position.split(':')
    const columns = lines.get(`${source}:${line}`) ?? []
    columns.push(Number(column))
    lines.set(`${source}:${line}`, columns)
  }
  for (const columns of lines.values()) {
    columns.sort((a, b) => a - b)
  }
  return {
    declarations: declarationsOf(code),
    parents: [-1, ...code.functions.map((fn) => functions.indexOf(fn.owner))],
    ownerAt(position) {
      const owner = owners.get(position)
      if (owner !== undefined) {
        return owner === -1 ? undefined : owner
      }
    },
    startingAfter(position) {
      const [source, line, column] = position.split(':')
      const next = lines.get(`${source}:${line}`)?.find((other) => other > Number(column))
      const nextPosition = `${source}:${line}:${next}`
      const owner = owners.get(nextPosition)
      return owner !== undefined && owner > 0 && starts.get(owner) === nextPosition
        ? owner
        : undefined
    },
  }
}

function slotsInOriginal(
  evaluated: ParsedCode,
  map: TraceMap,
  original: OriginalSource,
): number[] | undefined {
  const slots: number[] = evaluated.functions.map(() => -1)
  const firstPositions = new Map<FunctionNode, string>()
  for (const { offset, position } of mappedPositions(evaluated.text, map)) {
    const fn = innermostAt(evaluated.functions, offset)
    if (!fn) {
      continue
    }
    if (!firstPositions.has(fn)) {
      firstPositions.set(fn, position)
    }
    const index = evaluated.functions.indexOf(fn)
    const owner = original.ownerAt(position)
    if (
      owner !== undefined &&
      (slots[index] === -1 || isNestedIn(owner, slots[index], original.parents))
    ) {
      slots[index] = owner
    }
  }
  for (const [index, fn] of evaluated.functions.entries()) {
    if (slots[index] !== -1) {
      continue
    }
    const first = firstPositions.get(fn)
    if (first === undefined) {
      continue
    }
    const owner = original.startingAfter(first)
    if (owner === undefined) {
      return undefined
    }
    slots[index] = owner
  }
  for (const [index, fn] of evaluated.functions.entries()) {
    let parent = fn.owner
    while (parent && slots[evaluated.functions.indexOf(parent)] === -1) {
      parent = parent.owner
    }
    const parentSlot = parent ? slots[evaluated.functions.indexOf(parent)] : 0
    if (slots[index] !== -1 && !isNestedIn(slots[index], parentSlot, original.parents)) {
      slots[index] = -1
    }
  }
  return slots
}

function isNestedIn(slot: number, ancestor: number, parents: number[]): boolean {
  for (let parent = parents[slot]; parent !== -1; parent = parents[parent]) {
    if (parent === ancestor) {
      return true
    }
  }
  return false
}

function innermostAt(functions: FunctionNode[], offset: number): FunctionNode | undefined {
  let innermost: FunctionNode | undefined
  for (const fn of functions) {
    if (fn.node.start <= offset && offset < fn.node.end) {
      innermost = fn
    }
  }
  return innermost
}

function mappedPositions(code: string, map: TraceMap): { offset: number; position: string }[] {
  const lineStarts = lineStartsOf(code)
  return decodedMappings(map).flatMap((segments, line) =>
    segments
      .filter((segment) => segment.length >= 4)
      .map((segment) => ({
        offset: lineStarts[line] + segment[0],
        position: `${segment[1]}:${segment[2]}:${segment[3]}`,
      })),
  )
}

function lineStartsOf(code: string): number[] {
  const starts = [0]
  for (let index = code.indexOf('\n'); index !== -1; index = code.indexOf('\n', index + 1)) {
    starts.push(index + 1)
  }
  return starts
}

function lineAt(lineStarts: number[], offset: number): number {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (lineStarts[middle] <= offset) {
      low = middle
    } else {
      high = middle - 1
    }
  }
  return low
}

function parseCode(text: string): ParsedCode {
  const comments: [start: number, end: number][] = []
  const functions: FunctionNode[] = []
  const metadata: ParsedCode['metadata'] = []
  const calls: any[] = []
  const resumes: Resume[] = []
  const labels = new Map<any, any>()
  let program: any
  try {
    program = parse(text, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      onComment: (_block, _text, start, end) => comments.push([start, end]),
    })
  } catch {
    return { text, comments, functions, metadata, calls, resumes, parsed: false }
  }

  interface Scope {
    path: string
    siblings: Map<string, number>
    owner: FunctionNode | undefined
  }

  function enter(node: any, parent: any, scope: Scope) {
    if (isDecoratorMetadata(node)) {
      const value = node.arguments[1]
      metadata.push({ text: text.slice(value.start, value.end), owner: scope.owner })
    }
    if (node.type === 'CallExpression') {
      calls.push(node)
    }
    if (node.type === 'LabeledStatement') {
      labels.set(node.body, labels.get(node) ?? node)
    }
    if (
      node.type === 'AwaitExpression' ||
      node.type === 'YieldExpression' ||
      (node.type === 'ForOfStatement' && node.await)
    ) {
      resumes.push({ node, statement: labels.get(node) ?? node, owner: scope.owner })
    }
    if (
      node.type === 'TryStatement' &&
      (!scope.owner || scope.owner.node.async || scope.owner.node.generator)
    ) {
      for (const block of [node.handler?.body, node.finalizer]) {
        if (block) {
          resumes.push({ node: block, statement: block, owner: scope.owner })
        }
      }
    }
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
      const fn: FunctionNode = { declaration, node, owner }
      functions.push(fn)
      owner = fn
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

  visitChildren(program, { path: '', siblings: new Map(), owner: undefined })
  return { text, comments, functions, metadata, calls, resumes, parsed: true }
}

function nameArguments(code: ParsedCode, map: TraceMap, file: string): NameArgument[] {
  const lineStarts = lineStartsOf(code.text)
  return code.calls.flatMap((call) => {
    const name = call.arguments[0]
    if (
      !(name?.type === 'Literal' && typeof name.value === 'string') &&
      !(name?.type === 'TemplateLiteral' && name.expressions.length === 0)
    ) {
      return []
    }
    const callee = call.callee
    const offset =
      callee.type === 'Identifier'
        ? callee.start
        : callee.type === 'MemberExpression' && !callee.computed
          ? callee.property.start
          : code.text.indexOf('(', callee.end)
    const line = lineAt(lineStarts, offset)
    const original = originalPositionFor(map, { line: line + 1, column: offset - lineStarts[line] })
    if (original.line == null) {
      return []
    }
    return [
      { call: `${file}:${original.line}:${original.column + 1}`, start: name.start, end: name.end },
    ]
  })
}

function declarationsOf(code: ParsedCode): DeclaredFunction[] {
  const moduleScope: DeclaredFunction = {
    declaration: '',
    start: 0,
    bodyStart: 0,
    end: code.text.length,
    children: [],
    code,
  }
  const declarations = [moduleScope]
  for (const fn of code.functions) {
    const declared: DeclaredFunction = {
      declaration: fn.declaration,
      start: fn.node.start,
      bodyStart: fn.node.body.start,
      end: fn.node.end,
      children: [],
      code,
    }
    declarations.push(declared)
    const owner = fn.owner ? declarations[code.functions.indexOf(fn.owner) + 1] : moduleScope
    owner.children.push(declared)
  }
  return declarations
}

const CLOSING = 0
const STATEMENT = 1
const OPENING = 2

class Insertions {
  private list: { position: number; text: string; order: number[] }[] = []

  public statement(position: number, text: string): void {
    this.list.push({ position, text, order: [STATEMENT, 0, this.list.length] })
  }

  public wrap(node: { start: number; end: number }, before: string, after: string): void {
    const span = node.end - node.start
    this.list.push({
      position: node.start,
      text: before,
      order: [OPENING, -span, this.list.length],
    })
    this.list.push({ position: node.end, text: after, order: [CLOSING, span, -this.list.length] })
  }

  public sorted(): [position: number, text: string][] {
    return this.list
      .sort(
        (a, b) =>
          a.position - b.position ||
          a.order[0] - b.order[0] ||
          a.order[1] - b.order[1] ||
          a.order[2] - b.order[2],
      )
      .map(({ position, text }) => [position, text])
  }
}

function marksName(module: number) {
  return `${MARKS}${module}__`
}

function mark(module: number, index: number) {
  return `${marksName(module)}[${index}]=1`
}

function parameterExpressions(node: any): any[] {
  if (Array.isArray(node)) {
    return node.flatMap(parameterExpressions)
  }
  switch (node?.type) {
    case 'AssignmentPattern':
      return [
        ...parameterExpressions(node.left),
        ...(isAnonymousDefinition(node.right) ? [] : [node.right]),
      ]
    case 'ArrayPattern':
      return parameterExpressions(node.elements)
    case 'ObjectPattern':
      return parameterExpressions(node.properties)
    case 'Property':
      return [...(node.computed ? [node.key] : []), ...parameterExpressions(node.value)]
    case 'RestElement':
      return parameterExpressions(node.argument)
    default:
      return []
  }
}

function isAnonymousDefinition(node: any) {
  return (
    (node.type === 'ArrowFunctionExpression' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ClassExpression') &&
    !node.id
  )
}

function instrumentRealm(prototype: typeof Function.prototype) {
  const toString = prototype.toString
  const wrapper = {
    toString(this: unknown) {
      if (this === wrapper) {
        return Reflect.apply(toString, toString, [])
      }
      return readAsText(Reflect.apply(toString, this, []), recorderOfRealm.get(prototype))
    },
  }.toString
  Object.setPrototypeOf(wrapper, prototype)
  prototype.toString = wrapper
}

function readAsText(text: string, recorder: ExecutedFunctionsRecorder | undefined): string {
  const module = probedModules[Number(MARKS_IN_TEXT.exec(text)?.[1])]
  const probedStart = module?.code.indexOf(text) ?? -1
  if (probedStart === -1) {
    return text
  }
  const start = unprobedOffset(module, probedStart)
  const end = unprobedOffset(module, probedStart + text.length)
  recorder?.markRange(module, start, end)
  return module.unprobedCode.slice(start, end)
}

function unprobedOffset(module: ProbedModule, probedOffset: number): number {
  let inserted = 0
  for (const [position, text] of module.edits) {
    if (position + inserted + text.length > probedOffset) {
      break
    }
    inserted += text.length
  }
  return probedOffset - inserted
}

function isNode(value: unknown): value is { type: string } {
  return value != null && typeof (value as any).type === 'string'
}

function isDecoratorMetadata(node: any) {
  return (
    node.type === 'CallExpression' &&
    node.arguments.length === 2 &&
    node.arguments[0].type === 'Literal' &&
    typeof node.arguments[0].value === 'string' &&
    node.arguments[0].value.startsWith('design:')
  )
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

function addFunction(
  functions: Map<string, ExecutedFunction>,
  file: string,
  fn: DeclaredFunction,
  registrations: Set<string>,
) {
  const names = (fn.code.names ?? []).filter(
    (name) => name.start >= fn.start && name.end <= fn.end && registrations.has(name.call),
  )
  const key = names.map((name) => name.start).join()
  fn.hashes ??= new Map()
  let hash = fn.hashes.get(key)
  if (hash === undefined) {
    hash = hashFunction(fn, names)
    fn.hashes.set(key, hash)
  }
  functions.set(`${file}\0${fn.declaration}\0${hash}`, { file, declaration: fn.declaration, hash })
}

function hashFunction(fn: DeclaredFunction, names: NameArgument[]): string {
  const { text: source, comments } = fn.code
  const replacements: [start: number, end: number, text: string][] = [
    ...names.map(({ start, end }): [number, number, string] => [start, end, '']),
    ...fn.children.map(({ bodyStart, end, declaration }): [number, number, string] => [
      bodyStart,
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
  for (const value of fn.metadata ?? []) {
    text += `\0${value}`
  }
  return hash('sha1', text, 'hex')
}

function shiftSourceMap(
  map: any,
  file: string,
  code: string,
  edits: [position: number, text: string][],
): DecodedMap {
  const lines = decodedMappings(new TraceMap(map)).map((line) =>
    line.map((segment) => [...segment]),
  )
  const lineStarts = lineStartsOf(code)
  const insertedByLine = new Map<number, [column: number, length: number][]>()
  for (const [position, text] of edits) {
    const line = lineAt(lineStarts, position)
    const inserted = insertedByLine.get(line) ?? []
    inserted.push([position - lineStarts[line], text.length])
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
