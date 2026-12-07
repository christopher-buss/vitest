import type { TestUserConfig } from 'vitest/node'
import { expect, test } from 'vitest'
import { runInlineTests, ts } from '#test-utils'

async function runWithExecutedFunctions(
  structure: Parameters<typeof runInlineTests>[0],
  config: TestUserConfig = {},
) {
  const records: Record<string, { file: string; declaration: string; hash: string }[]> = {}
  const result = await runInlineTests(structure, {
    ...config,
    experimental: { recordExecutedFunctions: true },
    reporters: [
      {
        onTestRunEnd(testModules) {
          for (const testModule of testModules) {
            for (const testCase of testModule.children.allTests()) {
              const root = testCase.project.config.root
              records[testCase.fullName] = testCase
                .executedFunctions()
                .map((fn) => ({ ...fn, file: fn.file.replace(root, '<root>') }))
            }
          }
        },
      },
    ],
  })
  const declarations = (name: string, file?: string) =>
    records[name]
      .filter((fn) => !file || fn.file === `<root>/${file}`)
      .map((fn) => `${fn.file.replace('<root>/', '')} ${fn.declaration}`)
      .sort()
  return { ...result, records, declarations }
}

test.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
  'records the functions a test runs behind a barrel in %s',
  async (pool) => {
    const { stderr, declarations } = await runWithExecutedFunctions(
      {
        'a.ts': ts`export function a() { return 'a' }`,
        'b.ts': ts`export function b() { return 'b' }`,
        'index.ts': ts`
      export { a } from './a'
      export { b } from './b'
    `,
        'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { a, b } from './index'

      test('calls a', () => {
        expect(a()).toBe('a')
      })

      test('calls b', () => {
        expect(b()).toBe('b')
      })
    `,
      },
      { pool },
    )

    expect(stderr).toBe('')
    expect(declarations('calls a')).toMatchInlineSnapshot(`
    [
      "a.ts ",
      "a.ts function a#0",
      "b.ts ",
      "basic.test.ts ",
      "basic.test.ts arrow #0",
      "index.ts ",
    ]
  `)
    expect(declarations('calls b')).toMatchInlineSnapshot(`
    [
      "a.ts ",
      "b.ts ",
      "b.ts function b#0",
      "basic.test.ts ",
      "basic.test.ts arrow #1",
      "index.ts ",
    ]
  `)
  },
)

test('gives twin functions different declarations', async () => {
  const { stderr, declarations } = await runWithExecutedFunctions({
    'twins.ts': ts`
      export class Used {
        guard() { return 1 }
      }
      export class Spare {
        guard() { return 1 }
      }
      export const pair = [() => 2, () => 2]
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { pair, Used } from './twins'

      test('calls one twin of each', () => {
        expect(new Used().guard() + pair[1]()).toBe(3)
      })
    `,
  })

  expect(stderr).toBe('')
  expect(declarations('calls one twin of each', 'twins.ts')).toMatchInlineSnapshot(`
    [
      "twins.ts ",
      "twins.ts arrow #1",
      "twins.ts class Used#0 > method guard#0",
    ]
  `)
})

test('records the text of each evaluation of a module', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`export function value() { return 1 }`,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(new URL('./dep.ts', import.meta.url), 'export function value() { return 2 }')
      const second = await import('./dep.ts?second')

      test('first', () => {
        expect(first.value()).toBe(1)
      })

      test('second', () => {
        expect(second.value()).toBe(2)
      })
    `,
  })

  expect(result.stderr).toBe('')
  expect(result.testTree()).toEqual({ 'basic.test.ts': { first: 'passed', second: 'passed' } })
  const value = (name: string) =>
    result.records[name].filter((fn) => fn.declaration === 'function value#0').map((fn) => fn.hash)
  expect(value('first')).toHaveLength(1)
  expect(value('second')).toHaveLength(1)
  expect(value('first')).not.toEqual(value('second'))
})

test('records the hooks and suite callbacks of each test, not of other suites', async () => {
  const { stderr, declarations } = await runWithExecutedFunctions({
    'helpers.ts': ts`
      export const fromFirstSuite = () => 1
      export const fromSecondSuite = () => 2
      export const fromBeforeAll = () => 3
      export const fromBeforeEach = () => 4
      export const fromOtherTest = () => 5
      export const fromAfterAll = () => 6
      export const fromLastAfterAll = () => 7
    `,
    'basic.test.ts': ts`
      import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
      import * as helpers from './helpers'

      describe('first', () => {
        helpers.fromFirstSuite()
        beforeAll(() => {
          helpers.fromBeforeAll()
        })
        beforeEach(() => {
          helpers.fromBeforeEach()
        })
        afterAll(() => {
          helpers.fromAfterAll()
        })
        test('test', () => {
          expect(1).toBe(1)
        })
        test('other test', () => {
          helpers.fromOtherTest()
        })
      })

      describe('second', () => {
        helpers.fromSecondSuite()
        afterAll(() => {
          helpers.fromLastAfterAll()
        })
        test('test', () => {
          expect(1).toBe(1)
        })
      })
    `,
  })

  expect(stderr).toBe('')
  expect(declarations('first > test', 'helpers.ts')).toMatchInlineSnapshot(`
    [
      "helpers.ts ",
      "helpers.ts arrow fromAfterAll#0",
      "helpers.ts arrow fromBeforeAll#0",
      "helpers.ts arrow fromBeforeEach#0",
      "helpers.ts arrow fromFirstSuite#0",
    ]
  `)
  expect(declarations('second > test', 'helpers.ts')).toMatchInlineSnapshot(`
    [
      "helpers.ts ",
      "helpers.ts arrow fromLastAfterAll#0",
      "helpers.ts arrow fromSecondSuite#0",
    ]
  `)
})

test('keeps stack trace locations in recorded modules', async () => {
  const result = await runWithExecutedFunctions(
    {
      'basic.test.ts': ts`
        import { expect, inject, test } from 'vitest'

        const create = (value: number) => () => new Error('failed with ' + value)

        test('throws', () => {
          let stack = ''
          stack = create(1)().stack!
          expect(stack.split('\n')[1].match(/basic\.test\.ts:(\d+:\d+)/)?.[1]).toBe(inject('location'))
        })
      `,
    },
    { provide: { location: '4:49' } },
  )

  expect(result.stderr).toBe('')
  expect(result.testTree()).toEqual({ 'basic.test.ts': { throws: 'passed' } })
})

test('throws an error with the v8 coverage provider', async () => {
  const { stderr } = await runInlineTests(
    { 'basic.test.ts': ts`` },
    {
      experimental: { recordExecutedFunctions: true },
      coverage: { enabled: true, provider: 'v8' },
    },
  )

  expect(stderr).toContain(
    'Error: "V8" coverage provider is not compatible with "experimental.recordExecutedFunctions". Please, disable "recordExecutedFunctions" or switch to "istanbul" coverage provider.',
  )
})

test('names each kind of declaration', async () => {
  const { stderr, declarations } = await runWithExecutedFunctions({
    'kinds.ts': ts`
      export class Store {
        #secret() { return 1 }
        field = () => this.#secret()
        constructor() { this.field() }
        get value() { return 2 }
        set value(next) {}
        ['computed']() { return 3 }
      }
      export const object = { method() { return 4 } }
      export const assigned = function () { return 5 }
      export const named = function inner() { return 6 }
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { assigned, named, object, Store } from './kinds'

      test('calls every kind', () => {
        const store = new Store()
        store.value = store.value
        expect(store.computed() + object.method() + assigned() + named()).toBe(18)
      })
    `,
  })

  expect(stderr).toBe('')
  expect(declarations('calls every kind', 'kinds.ts')).toMatchInlineSnapshot(`
    [
      "kinds.ts ",
      "kinds.ts class Store#0 > arrow field#0",
      "kinds.ts class Store#0 > constructor constructor#0",
      "kinds.ts class Store#0 > get value#0",
      "kinds.ts class Store#0 > method #0",
      "kinds.ts class Store#0 > method #secret#0",
      "kinds.ts class Store#0 > set value#0",
      "kinds.ts function assigned#0",
      "kinds.ts function inner#0",
      "kinds.ts method method#0",
    ]
  `)
})

test('keeps the hash of a function when only a nested function changes', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`export function outer() { return () => 1 }`,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(new URL('./dep.ts', import.meta.url), 'export function outer() { return () => 2 }')
      const second = await import('./dep.ts?second')

      test('calls both', () => {
        expect(first.outer()() + second.outer()()).toBe(3)
      })
    `,
  })

  expect(result.stderr).toBe('')
  const hashes = (declaration: string) =>
    result.records['calls both'].filter((fn) => fn.declaration === declaration).map((fn) => fn.hash)
  expect(new Set(hashes('function outer#0')).size).toBe(1)
  expect(new Set(hashes('function outer#0 > arrow #0')).size).toBe(2)
})

test('leaves comments out of the hash', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`export function outer() { /* first */ return 1 }`,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(new URL('./dep.ts', import.meta.url), 'export function outer() { /* second */ return 1 }')
      const second = await import('./dep.ts?second')

      test('calls both', () => {
        expect(first.outer() + second.outer()).toBe(2)
      })
    `,
  })

  expect(result.stderr).toBe('')
  const hashes = (declaration: string) =>
    result.records['calls both']
      .filter((fn) => fn.file === '<root>/dep.ts' && fn.declaration === declaration)
      .map((fn) => fn.hash)
  expect(hashes('function outer#0')).toHaveLength(1)
  expect(hashes('')).toHaveLength(1)
})

test('records nothing without the option', async () => {
  const records: unknown[] = []
  const { stderr } = await runInlineTests(
    {
      'basic.test.ts': ts`
        import { test } from 'vitest'
        test('runs', () => {})
      `,
    },
    {
      reporters: [
        {
          onTestCaseResult(testCase) {
            records.push(testCase.executedFunctions())
          },
        },
      ],
    },
  )

  expect(stderr).toBe('')
  expect(records).toEqual([[]])
})

test('records modules that cannot be instrumented as a whole', async () => {
  const { stderr, declarations } = await runWithExecutedFunctions(
    {
      'groups.js': ts`
        export function matches(value) {
          return /(?<a>x)|(?<a>y)/.test(value)
        }
      `,
      'note.js': ts`// only a comment`,
      'setup.js': ts`
        import { setup } from './setup-helper.js'
        setup()
      `,
      'setup-helper.js': ts`export function setup() {}`,
      'basic.test.ts': ts`
        import { expect, test } from 'vitest'
        import { matches } from './groups.js'
        import './note.js'

        test('calls a function of each', () => {
          expect(matches('y')).toBe(true)
        })
      `,
    },
    { setupFiles: ['./setup.js'] },
  )

  expect(stderr).toBe('')
  expect(declarations('calls a function of each').filter((fn) => !fn.startsWith('basic.test.ts')))
    .toMatchInlineSnapshot(`
    [
      "groups.js ",
      "note.js ",
      "setup-helper.js ",
      "setup-helper.js function setup#0",
      "setup.js ",
    ]
  `)
})
